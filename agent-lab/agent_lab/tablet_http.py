"""Private tablet transport. Only the CLI displays the fragment-bearing owner URL."""

import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from secrets import compare_digest, token_urlsafe
from threading import Lock
from time import monotonic

_STATIC = Path(__file__).with_name("tablet")
_FILES = {
    "/": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
}
_ID = r"[a-zA-Z0-9_-]{1,128}"
_ROUTES = {
    "GET": re.compile(rf"/session|/runs/{_ID}"),
    "POST": re.compile(rf"/session|/starts|/runs|/runs/(?!current/){_ID}/(?:commands|refresh)"),
}
_POLICY = (
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _invalid(_):
    raise ValueError


def _matches(candidate, secret):
    return isinstance(candidate, str) and candidate.isascii() and compare_digest(candidate, secret)


class _Sessions:
    def __init__(self):
        self.lock = Lock()
        self.entries = {}

    def resolve(self, cookie, *, login=False):
        with self.lock:
            now = monotonic()
            for key, (_, time) in list(self.entries.items()):
                if now - time >= 3600:
                    del self.entries[key]
            if cookie in self.entries:
                session, _ = self.entries[cookie]
            elif login and len(self.entries) < 64:
                # Keep the internal session ID separate from the cookie and CSRF credentials.
                cookie = token_urlsafe(32)
                session = cookie, token_urlsafe(24), token_urlsafe(32)
            else:
                return None
            self.entries[cookie] = session, now
            return session


class _Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *_):
        # Never log a path, headers, body, or parser exception.
        pass

    def _send(self, status, data, mime, cookie=None):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", _POLICY)
        if cookie:
            value = f"{self.server.cookie_name}={cookie}; Path=/; HttpOnly; SameSite=Strict"
            self.send_header("Set-Cookie", value)
        if status != 204:
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if status != 204 and self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, status, payload, cookie=None):
        data = json.dumps(payload, allow_nan=False).encode()
        self._send(status, data, "application/json", cookie)

    def send_error(self, code, message=None, explain=None):
        self._json(code, {"error": "request_failed"})

    def _body(self):
        if self.command == "GET":
            if self.headers.get_all("Content-Length", []) not in ([], ["0"]):
                raise ValueError
            return None
        if not re.fullmatch(
            r"application/json(?:\s*;\s*charset=utf-8)?",
            self._header("Content-Type"),
            re.IGNORECASE,
        ):
            raise ValueError
        length = self._header("Content-Length")
        if not re.fullmatch("[0-9]{1,4}", length) or not 0 < int(length) <= 4096:
            raise ValueError
        raw = self.rfile.read(int(length))
        if len(raw) != int(length):
            raise ValueError
        obj = json.loads(
            raw.decode(), object_pairs_hook=_unique, parse_constant=_invalid, parse_float=_invalid
        )
        if not isinstance(obj, dict):
            raise TypeError
        return obj

    def _header(self, name):
        values = self.headers.get_all(name, [])
        return values[0] if len(values) == 1 else ""

    def _allowed(self):
        origins = self.headers.get_all("Origin", [])
        return (
            self._header("Host") == self.server.host
            and (origins == [self.server.origin] or (self.command == "GET" and not origins))
            and self.headers.get_all("Sec-Fetch-Site", []) in ([], ["same-origin"], ["none"])
            and "Transfer-Encoding" not in self.headers
            and "Content-Encoding" not in self.headers
        )

    def _dispatch(self):
        if not self._allowed():
            return self.send_error(403)
        # BaseHTTPRequestHandler normalizes a leading double slash. Reject the original too.
        if self.requestline.split()[1] != self.path:
            return self.send_error(404)
        if self.command == "GET" and self.path in _FILES:
            file, mime = _FILES[self.path]
            return self._send(200, (_STATIC / file).read_bytes(), mime)
        if not _ROUTES[self.command].fullmatch(self.path):
            return self.send_error(404)
        try:
            body = self._body()
        except (TypeError, ValueError, RecursionError):
            return self.send_error(400)
        login = self.path == "/session" and self.command == "POST"
        if login and (body.keys() != {"token"} or not _matches(body["token"], self.server.token)):
            return self.send_error(401)
        cookies = [
            value
            for part in self._header("Cookie").split(";")
            for name, _, value in [part.strip().partition("=")]
            if name == self.server.cookie_name
        ]
        session = self.server.sessions.resolve(cookies[0] if len(cookies) == 1 else "", login=login)
        if session is None:
            return self.send_error(429 if login else 401)
        cookie, owner, csrf = session
        if self.path == "/session":
            live = getattr(self.server.api, "live", None)
            data = {"csrf": csrf}
            if live:
                data["live"] = live
            return self._json(200, data, cookie if login else None)
        if self.command == "POST" and not _matches(self._header("X-CSRF-Token"), csrf):
            return self.send_error(403)
        status, payload = self.server.api.request(owner, self.command, self.path, body)
        self._json(status, payload)

    def do_GET(self):
        try:
            self._dispatch()
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception:  # noqa: BLE001 - no exception details in the response
            self.send_error(500)

    do_POST = do_GET


class _LoopbackServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # A disconnected peer must not dump a request traceback to the owner's console.
        pass


def server(api, port=0):
    """Bind only loopback. Each new process has a fresh URL and empty session table."""
    httpd = _LoopbackServer(("127.0.0.1", port), _Handler)
    httpd.api = api
    httpd.sessions = _Sessions()
    httpd.token = token_urlsafe(32)
    httpd.host = f"127.0.0.1:{httpd.server_port}"
    httpd.origin = "http://" + httpd.host
    httpd.login_url = f"{httpd.origin}/#{httpd.token}"
    httpd.cookie_name = f"agent_lab_{httpd.server_port}"
    return httpd
