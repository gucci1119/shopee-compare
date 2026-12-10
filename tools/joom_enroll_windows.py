"""Connect the Joom app to the Windows account running Shopee OS."""

import argparse
import os
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from secrets import token_urlsafe
from time import monotonic
from urllib.parse import parse_qs

from .joom_callback import LOOPBACK, _LocalServer, authorize_local
from .joom_oauth import JoomOAuthError
from .joom_windows_vault import read, save


def receive_credentials():
    path = "/joom/enroll/" + token_urlsafe(32)
    fields = None
    page = b'''<!doctype html><html lang="en"><title>Joom API connection</title>
<form method="post" autocomplete="off">
<label>Client ID <input name="client_id" required></label>
<label>Client secret <input name="client_secret" type="password" required></label>
<button type="submit">Continue locally</button></form></html>'''

    class Enrollment(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body):
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "same-origin")
            self.end_headers()
            self.wfile.write(body)

        def valid_path(self):
            return self.path == path and self.headers.get_all("Host") == [host]

        def do_GET(self):
            if self.valid_path():
                self.reply(200, page)
            else:
                self.reply(404, b"Unknown local setup page.")

        def do_POST(self):
            nonlocal fields
            origin = self.headers.get("Origin")
            same_origin = origin == f"http://{host}" or (
                origin in (None, "null") and self.headers.get("Sec-Fetch-Site") == "same-origin"
            )
            if not self.valid_path() or not same_origin:
                self.reply(403, b"Invalid local setup request.")
                return
            try:
                size = int(self.headers["Content-Length"])
                if not 0 < size <= 4096 or self.headers.get_content_type() != "application/x-www-form-urlencoded":
                    raise ValueError
                posted = parse_qs(self.rfile.read(size).decode("utf-8"), strict_parsing=True, max_num_fields=2)
                if set(posted) != {"client_id", "client_secret"} or any(len(v) != 1 or not v[0].strip() for v in posted.values()):
                    raise ValueError
            except (KeyError, TypeError, ValueError):
                self.reply(400, b"Missing or invalid app details.")
                return
            fields = {key: value[0].strip() for key, value in posted.items()}
            self.reply(200, b"<p>Joom app details received locally.</p>")

    with _LocalServer((LOOPBACK, 0), Enrollment) as listener:
        host = f"{LOOPBACK}:{listener.server_port}"
        print(f"Open the local setup page: http://{host}{path}", flush=True)
        deadline = monotonic() + 300
        while fields is None:
            listener.timeout = deadline - monotonic()
            if listener.timeout <= 0:
                raise JoomOAuthError("Local Joom setup timed out.")
            listener.handle_request()
    return fields


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config-dir", type=Path, default=Path(os.environ["LOCALAPPDATA"]) / "ShopeeWindows" / "Joom")
    args = parser.parse_args()
    vault = args.config_dir / "credentials.dpapi"
    try:
        redirect_uri = (args.config_dir / "redirect-uri.txt").read_text(encoding="ascii").strip()
        if vault.exists():
            credentials = read(vault)
        else:
            credentials = receive_credentials()
            save(vault, credentials)

        def ready(_url):
            # The browser already has the Client ID from the Joom app details.
            print("Joom callback is listening. Continue authorization in GCS Chrome.", flush=True)

        tokens = authorize_local(credentials["client_id"], credentials["client_secret"], redirect_uri,
                                 open_authorization=ready)
        save(vault, {**credentials, "tokens": asdict(tokens)})
        print("Joom authorization tokens saved to the Windows user vault.", flush=True)
    except JoomOAuthError as exc:
        parser.exit(1, f"{exc}\n")
    except (OSError, KeyError, ValueError):
        parser.exit(1, "Joom Windows setup could not read or save its local settings.\n")


if __name__ == "__main__":
    main()
