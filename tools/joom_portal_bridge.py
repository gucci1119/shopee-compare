"""Serve Joom order and product summaries to the GCS portal on this Windows PC."""

import argparse
import json
import os
import re
import sqlite3
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from time import monotonic, time

from .joom_oauth import JoomOAuthError, refresh
from .joom_order_sync import read_order_snapshot, sync_orders
from .joom_orders import (
    JoomLabelUnavailable, JoomReadError, read_order_for_allocation,
    read_front_product, read_product_diagnostics, read_products, read_shipping_label,
)
from .joom_order_work import JoomWorkConflict, read_dispatch_plans, read_purchases, save_dispatch_plan, save_purchase
from .joom_traffic import read_traffic, record_traffic_error, sync_traffic
from .joom_windows_vault import read, save


HOST = "127.0.0.1"
PORT = 8766
ORIGIN = "https://gucci1119.github.io"
SNAPSHOT_ROUTE = "/joom-snapshot"
ORDER_SNAPSHOT_ROUTE = "/joom-order-snapshot"
PRODUCT_SNAPSHOT_ROUTE = "/joom-products"
LABEL_ROUTE = "/joom-label"
STOCK_CHECK_ROUTE = "/joom-stock-check"
FRONT_CHECK_ROUTE = "/joom-front-check"
DIAGNOSTICS_ROUTE = "/joom-diagnostics"
TRAFFIC_ROUTE = "/joom-analytics"
READ_ROUTES = (SNAPSHOT_ROUTE, ORDER_SNAPSHOT_ROUTE, PRODUCT_SNAPSHOT_ROUTE, DIAGNOSTICS_ROUTE, TRAFFIC_ROUTE)
TRAFFIC_REFRESH_SECONDS = 60 * 60
WRITE_ROUTES = {
    "/joom-purchase": ("purchase", save_purchase),
    "/joom-dispatch": ("dispatch", save_dispatch_plan),
}
REQUEST_LIMIT = 4096
MIN_REFRESH_SECONDS = 30
SHIPPING_WINDOW_REFRESH_SECONDS = 30 * 60
SHIPPING_WINDOW_RETRY_SECONDS = 2 * 60


class StoreSnapshot:
    def __init__(self, directory, store_id):
        self.vault = directory / "credentials.dpapi"
        self.database = directory / "orders.sqlite3"
        self.traffic_database = directory / "traffic.sqlite3"
        self.store_id = store_id
        self.credentials_lock = Lock()
        self.snapshot_lock = Lock()
        self.products_lock = Lock()
        self.next_read = 0
        self.next_products_read = 0
        self.next_shipping_window_read = 0
        self.last_orders = {"last_success_at": None, "orders": []}
        self.last_products = {"last_success_at": None, "products": []}
        self.result = None
        self.products_result = None
        self.diagnostics_lock = Lock()
        self.next_diagnostics_read = 0
        self.last_diagnostics = {"last_success_at": None, "findings": {}, "error": False}

    def _access_token(self):
        credentials = read(self.vault)
        tokens = credentials["tokens"]
        if tokens["expiry_time"] <= time() + 60:
            tokens = asdict(refresh(
                credentials["client_id"], credentials["client_secret"], tokens["refresh_token"]
            ))
            save(self.vault, {**credentials, "tokens": tokens})
        return tokens["access_token"]

    def collect_traffic(self, stop):
        while not stop.is_set():
            try:
                with self.credentials_lock:
                    access_token = self._access_token()
                sync_traffic(self.traffic_database, self.store_id, access_token)
            except (JoomOAuthError, JoomReadError, OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                try:
                    record_traffic_error(self.traffic_database, self.store_id)
                except (OSError, sqlite3.Error):
                    pass
            stop.wait(TRAFFIC_REFRESH_SECONDS)

    def _read_authorization(self):
        try:
            with self.credentials_lock:
                return self._access_token(), "authorized"
        except FileNotFoundError:
            return None, "unconfigured"
        except (JoomOAuthError, OSError, ValueError, KeyError, TypeError):
            return None, "unavailable"

    def shipping_label(self, data):
        if not isinstance(data, dict) or data.keys() != {"store_id", "order_id"}:
            raise ValueError("Invalid label request")
        if data["store_id"] != self.store_id:
            raise JoomLabelUnavailable("Order belongs to another store.")
        order_id = data["order_id"]
        with self.credentials_lock:
            access_token = self._access_token()
        return read_shipping_label(self.store_id, order_id, access_token)

    def order_for_allocation(self, data):
        if not isinstance(data, dict) or data.keys() != {"store_id", "order_id"}:
            raise ValueError("Invalid stock check request")
        if data["store_id"] != self.store_id:
            raise LookupError("Order belongs to another store.")
        with self.credentials_lock:
            access_token = self._access_token()
        return read_order_for_allocation(self.store_id, data["order_id"], access_token)

    def front_product(self, data):
        if not isinstance(data, dict) or data.keys() != {"sku", "product_id"}:
            raise ValueError("Invalid front-product check.")
        with self.credentials_lock:
            access_token = self._access_token()
        return read_front_product(self.store_id, data["sku"], data["product_id"], access_token)

    def product_diagnostics(self):
        with self.diagnostics_lock:
            if monotonic() < self.next_diagnostics_read:
                return self.last_diagnostics
            try:
                with self.credentials_lock:
                    access_token = self._access_token()
                findings = read_product_diagnostics(self.store_id, access_token)
            except (JoomOAuthError, JoomReadError, OSError, ValueError, KeyError, TypeError):
                self.last_diagnostics = {**self.last_diagnostics, "error": True}
                self.next_diagnostics_read = monotonic() + MIN_REFRESH_SECONDS
            else:
                self.last_diagnostics = {
                    "last_success_at": datetime.now(timezone.utc).isoformat(),
                    "findings": findings,
                    "error": False,
                }
                self.next_diagnostics_read = monotonic() + MIN_REFRESH_SECONDS
            return self.last_diagnostics

    def orders_snapshot(self):
        with self.snapshot_lock:
            if self.result is not None and monotonic() < self.next_read:
                return self.result

            token, auth_status = self._read_authorization()
            order_error = not token
            if token:
                try:
                    now = monotonic()
                    refresh_shipping_windows = now >= self.next_shipping_window_read
                    if refresh_shipping_windows:
                        self.next_shipping_window_read = now + SHIPPING_WINDOW_RETRY_SECONDS
                    result = sync_orders(self.database, self.store_id, token,
                                         refresh_shipping_windows=refresh_shipping_windows)
                    order_error = result["partial"]
                    if refresh_shipping_windows and result["unfulfilled_ok"]:
                        self.next_shipping_window_read = now + SHIPPING_WINDOW_REFRESH_SECONDS
                except (JoomReadError, OSError, sqlite3.Error):
                    order_error = True
            try:
                self.last_orders = read_order_snapshot(self.database, self.store_id)
            except (OSError, sqlite3.Error, ValueError):
                order_error = True
            self.result = {
                "store_id": self.store_id,
                "auth_status": auth_status,
                "shipping_label_pdf": True,
                "orders": {**self.last_orders, "error": order_error},
            }
            self.next_read = monotonic() + MIN_REFRESH_SECONDS
            return self.result

    def products_snapshot(self):
        with self.products_lock:
            if self.products_result is not None and monotonic() < self.next_products_read:
                return self.products_result

            token, auth_status = self._read_authorization()
            product_error = not token
            if token:
                try:
                    products = read_products(self.store_id, token)
                    self.last_products = {
                        "last_success_at": datetime.now(timezone.utc).isoformat(),
                        "products": products,
                    }
                except JoomReadError:
                    product_error = True
            self.products_result = {
                "store_id": self.store_id,
                "auth_status": auth_status,
                "products": {**self.last_products, "error": product_error},
            }
            self.next_products_read = monotonic() + MIN_REFRESH_SECONDS
            return self.products_result


class PortalHandler(BaseHTTPRequestHandler):
    def _accept(self):
        self.route = self.path.partition("?")[0] if self.path.startswith(TRAFFIC_ROUTE + "?") else self.path
        if self.route not in READ_ROUTES and self.route not in (LABEL_ROUTE, STOCK_CHECK_ROUTE, FRONT_CHECK_ROUTE) and self.route not in WRITE_ROUTES:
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
        self._response(status, "application/json; charset=utf-8", body)

    def _response(self, status, mime, body):
        self.send_response(status)
        self._cors()
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", mime)
        if mime == "application/pdf":
            self.send_header("Content-Disposition", 'attachment; filename="joom-shipping-label.pdf"')
            self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_OPTIONS(self):
        if not self._accept():
            return
        method = "GET" if self.route in READ_ROUTES else "POST"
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
        store = self.server.store
        if self.route == TRAFFIC_ROUTE:
            period, product_param, product_id = self.path.partition("?")[2].partition("&product_id=")
            days = {"": 30, "days=7": 7, "days=30": 30, "days=90": 90}.get(period)
            if days is None:
                self._json(400, {"error": "invalid_period"})
                return
            if product_param and not re.fullmatch(r"[a-fA-F0-9]{24}", product_id):
                self._json(400, {"error": "invalid_product"})
                return
            try:
                result = read_traffic(store.traffic_database, store.store_id, days, product_id=product_id or None)
            except (OSError, sqlite3.Error):
                self._json(503, {"error": "storage"})
            else:
                self._json(200, result)
            return
        if self.path == DIAGNOSTICS_ROUTE:
            self._json(200, {"store_id": store.store_id, **store.product_diagnostics()})
            return
        if self.path == PRODUCT_SNAPSHOT_ROUTE:
            self._json(200, store.products_snapshot())
            return
        if self.path not in (SNAPSHOT_ROUTE, ORDER_SNAPSHOT_ROUTE):
            self._json(405, {"error": "method"})
            return
        if self.path == SNAPSHOT_ROUTE:
            products = store.products_snapshot()
            snapshot = {**store.orders_snapshot(), "products": products["products"]}
        else:
            snapshot = store.orders_snapshot()
        work = {}
        for name, fetch in (("purchases", read_purchases), ("dispatch", read_dispatch_plans)):
            try:
                work[name] = {"records": fetch(store.database, store.store_id), "error": False}
            except (OSError, sqlite3.Error):
                work[name] = {"records": [], "error": True}
        work["dispatch"]["hub_tracking_supported"] = True
        self._json(200, {**snapshot, **work})

    def do_POST(self):
        if not self._accept():
            return
        route = WRITE_ROUTES.get(self.path)
        if self.path == LABEL_ROUTE:
            route = ("shipping-label", None)
        elif self.path == STOCK_CHECK_ROUTE:
            route = ("stock-check", None)
        elif self.path == FRONT_CHECK_ROUTE:
            route = ("front-check", None)
        if route is None:
            self._json(405, {"error": "method"})
            return
        marker, save_record = route
        if self.headers.get("X-GCS-Joom") != marker or self.headers.get_content_type() != "application/json":
            self._json(415, {"error": "request_type"})
            return
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= REQUEST_LIMIT:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            store = self.server.store
            if self.path == LABEL_ROUTE:
                result = store.shipping_label(data)
            elif self.path == STOCK_CHECK_ROUTE:
                result = store.order_for_allocation(data)
            elif self.path == FRONT_CHECK_ROUTE:
                result = store.front_product(data)
            else:
                result = save_record(store.database, store.store_id, data)
        except JoomLabelUnavailable:
            self._json(409, {"error": "label_unavailable"})
        except (JoomReadError, JoomOAuthError):
            errors = {STOCK_CHECK_ROUTE: "stock_check", FRONT_CHECK_ROUTE: "front_check"}
            self._json(502, {"error": errors.get(self.path, "label_fetch")})
        except JoomWorkConflict:
            self._json(409, {"error": "conflict"})
        except LookupError:
            self._json(404, {"error": "product" if self.path == FRONT_CHECK_ROUTE else "order"})
        except (TypeError, ValueError):
            self._json(400, {"error": "record"})
        except (OSError, sqlite3.Error):
            self._json(503, {"error": "storage"})
        else:
            if self.path == LABEL_ROUTE:
                self._response(200, "application/pdf", result)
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
        stop = Event()
        Thread(target=server.store.collect_traffic, args=(stop,), daemon=True).start()
        try:
            server.serve_forever()
        finally:
            stop.set()


if __name__ == "__main__":
    main()
