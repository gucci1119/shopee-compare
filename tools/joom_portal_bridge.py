"""Serve Joom order and product summaries to the GCS portal on this Windows PC."""

import argparse
import json
import os
import sqlite3
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from time import monotonic, time

from .joom_oauth import JoomOAuthError, refresh
from .joom_order_sync import read_order_snapshot, sync_orders
from .joom_orders import JoomReadError, read_products
from .joom_purchase_records import PurchaseRecordConflict, read_purchases, save_purchase
from .joom_windows_vault import read, save


HOST = "127.0.0.1"
PORT = 8766
ORIGIN = "https://gucci1119.github.io"
SNAPSHOT_ROUTE = "/joom-snapshot"
PURCHASE_ROUTE = "/joom-purchase"
REQUEST_LIMIT = 4096
MIN_REFRESH_SECONDS = 30


class StoreSnapshot:
    def __init__(self, directory, store_id):
        self.vault = directory / "credentials.dpapi"
        self.database = directory / "orders.sqlite3"
        self.store_id = store_id
        self.lock = Lock()
        self.next_read = 0
        self.last_orders = {"last_success_at": None, "orders": []}
        self.last_products = {"last_success_at": None, "products": []}
        self.result = None

    def _access_token(self):
        credentials = read(self.vault)
        tokens = credentials["tokens"]
        if tokens["expiry_time"] <= time() + 60:
            tokens = asdict(refresh(
                credentials["client_id"], credentials["client_secret"], tokens["refresh_token"]
            ))
            save(self.vault, {**credentials, "tokens": tokens})
        return tokens["access_token"]

    def snapshot(self):
        with self.lock:
            if self.result is not None and monotonic() < self.next_read:
                return self.result

            try:
                token = self._access_token()
                auth_status = "authorized"
            except FileNotFoundError:
                token = None
                auth_status = "unconfigured"
            except (JoomOAuthError, OSError, ValueError, KeyError, TypeError):
                token = None
                auth_status = "unavailable"

            order_error = product_error = not token
            if token:
                try:
                    sync_orders(self.database, self.store_id, token)
                except (JoomReadError, OSError, sqlite3.Error):
                    order_error = True
                try:
                    products = read_products(self.store_id, token)
                    self.last_products = {
                        "last_success_at": datetime.now(timezone.utc).isoformat(),
                        "products": products,
                    }
                except JoomReadError:
                    product_error = True
            try:
                self.last_orders = read_order_snapshot(self.database, self.store_id)
            except (OSError, sqlite3.Error, ValueError):
                order_error = True
            self.result = {
                "store_id": self.store_id,
                "auth_status": auth_status,
                "orders": {**self.last_orders, "error": order_error},
                "products": {**self.last_products, "error": product_error},
            }
            self.next_read = monotonic() + MIN_REFRESH_SECONDS
            return self.result


class PortalHandler(BaseHTTPRequestHandler):
    def _accept(self):
        if self.path not in (SNAPSHOT_ROUTE, PURCHASE_ROUTE):
            self.send_error(404)
            return False
        if self.headers.get("Host") != f"{HOST}:{PORT}" or self.headers.get("Origin") != ORIGIN:
            self.send_error(403)
            return False
        return True

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin")

    def _json(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors()
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_OPTIONS(self):
        if not self._accept():
            return
        method = "GET" if self.path == SNAPSHOT_ROUTE else "POST"
        if self.headers.get("Access-Control-Request-Method") != method:
            self.send_error(405)
            return
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", method)
        if method == "POST":
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-GCS-Joom")
        self.end_headers()

    def do_GET(self):
        if not self._accept():
            return
        if self.path != SNAPSHOT_ROUTE:
            self._json(405, {"error": "method"})
            return
        store = self.server.store
        snapshot = store.snapshot()
        try:
            purchases = {"records": read_purchases(store.database, store.store_id), "error": False}
        except (OSError, sqlite3.Error):
            purchases = {"records": [], "error": True}
        self._json(200, {**snapshot, "purchases": purchases})

    def do_POST(self):
        if not self._accept():
            return
        if self.path != PURCHASE_ROUTE:
            self._json(405, {"error": "method"})
            return
        if self.headers.get("X-GCS-Joom") != "purchase" or self.headers.get_content_type() != "application/json":
            self._json(415, {"error": "request_type"})
            return
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= REQUEST_LIMIT:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            store = self.server.store
            result = save_purchase(store.database, store.store_id, data)
        except PurchaseRecordConflict:
            self._json(409, {"error": "conflict"})
        except LookupError:
            self._json(404, {"error": "order"})
        except (TypeError, ValueError):
            self._json(400, {"error": "record"})
        except (OSError, sqlite3.Error):
            self._json(503, {"error": "storage"})
        else:
            self._json(200, result)

    def log_message(self, format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True)
    args = parser.parse_args()
    directory = Path(os.environ["LOCALAPPDATA"]) / "ShopeeWindows" / "Joom"
    with ThreadingHTTPServer((HOST, PORT), PortalHandler) as server:
        server.store = StoreSnapshot(directory, args.store)
        server.serve_forever()


if __name__ == "__main__":
    main()
