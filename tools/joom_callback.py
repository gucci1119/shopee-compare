"""Receive one Joom OAuth response on the same Windows machine as Chrome."""

import re
import socket
from http.server import BaseHTTPRequestHandler, HTTPServer
from secrets import token_urlsafe
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from .joom_oauth import JoomOAuthError, authorization_url, exchange_code


LOOPBACK = "127.0.0.1"
CALLBACK_PREFIX = "/joom/oauth/"


def new_redirect_uri(port):
    if type(port) is not int or not 1024 <= port <= 65535:
        raise JoomOAuthError("Choose a local Joom callback port between 1024 and 65535.")
    return f"http://{LOOPBACK}:{port}{CALLBACK_PREFIX}{token_urlsafe(32)}"


def authorize_local(client_id, client_secret, redirect_uri, *, open_authorization):
    """Collect the registered callback and exchange its code in this process."""
    url = authorization_url(client_id)
    code = receive_code(redirect_uri, on_listening=lambda: open_authorization(url))
    return exchange_code(client_id, client_secret, code, redirect_uri)


class _LocalServer(HTTPServer):
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def get_request(self):
        connection, peer = super().get_request()
        connection.settimeout(2)
        return connection, peer


def receive_code(redirect_uri, *, on_listening, timeout=300):
    """Bind before starting authorization and stop after one matching response."""
    try:
        target = urlsplit(redirect_uri)
        port = target.port
        if (
            target.scheme != "http" or not port or not 1024 <= port <= 65535
            or target.netloc != f"{LOOPBACK}:{port}" or target.query or target.fragment
            or not re.fullmatch(CALLBACK_PREFIX + r"[A-Za-z0-9_-]{43}", target.path)
        ):
            raise ValueError
    except (TypeError, ValueError):
        raise JoomOAuthError("Use a Joom callback URL generated for this Windows machine.") from None

    code = None

    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _reply(self, status, message):
            body = message.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            nonlocal code
            if self.headers.get_all("Host") != [target.netloc]:
                self._reply(400, "Invalid callback host.")
                return
            try:
                request = urlsplit(self.path)
                if request.scheme or request.netloc or request.fragment or request.path != target.path:
                    self._reply(404, "Unknown callback.")
                    return
                query = parse_qs(request.query, keep_blank_values=True, strict_parsing=True, max_num_fields=8)
                codes = query.get("code", [])
                if "error" in query or len(codes) != 1 or not 1 <= len(codes[0]) <= 4096:
                    raise ValueError
                if any(not char.isprintable() or char.isspace() for char in codes[0]):
                    raise ValueError
            except ValueError:
                self._reply(400, "Invalid authorization response.")
                return
            code = codes[0]
            self._reply(200, "Joom authorization response received. You can close this tab.")

    try:
        with _LocalServer((LOOPBACK, port), Callback) as listener:
            on_listening()
            deadline = monotonic() + timeout
            while code is None:
                listener.timeout = deadline - monotonic()
                if listener.timeout <= 0:
                    raise JoomOAuthError("No Joom authorization response was received in time.")
                listener.handle_request()
    except OSError:
        raise JoomOAuthError("The local Joom callback could not be opened or read.") from None
    return code
