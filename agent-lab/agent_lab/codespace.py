"""Private, single-owner Codespace. Mock by default, per-run consent for OpenAI."""

import json
import os
from .memory import _unique
import re
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .codespace_run import DailyLimit, Lab, requires_fixture
from .codespace_store import Store

PUBLIC = Path(__file__).resolve().parents[1] / "hosted/public"
FILES = {"/": ("codespace.html", "text/html"),
         "/codespace.css": ("codespace.css", "text/css"),
         "/codespace.mjs": ("codespace.mjs", "text/javascript"),
         "/codespace-map.mjs": ("codespace-map.mjs", "text/javascript")}


def _addresses(port):
    local = {f"127.0.0.1:{port}", f"localhost:{port}"}
    hosts = set(local)
    origins = {"http://" + host for host in local}
    name = os.environ.get("CODESPACE_NAME")
    if name:
        domain = os.environ.get("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.github.dev")
        if not re.fullmatch("[a-z0-9-]+", name) or not re.fullmatch("[a-z0-9.-]+", domain):
            raise ValueError("unexpected forwarding address")
        remote = f"{name}-{port}.{domain}"
        hosts.add(remote)
        origins.add("https://" + remote)
        # A forwarding proxy may preserve TLS while rewriting the hostname.
        origins.add(f"https://localhost:{port}")
    return hosts, origins


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def reply(self, status, data=None, content_type="application/json"):
        payload = data if isinstance(data, bytes) else json.dumps(
            data, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        ).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; object-src 'none'; "
                         "base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(payload)

    def allowed(self, write=False):
        hosts = self.headers.get_all("Host", [])
        origins = self.headers.get_all("Origin", [])
        if len(hosts) != 1 or hosts[0] not in self.server.hosts:
            return False
        if self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
            # A first navigation from github.com can be cross-site.
            if write or self.path != "/":
                return False
        return (not write and not origins) or (
            len(origins) == 1 and origins[0] in self.server.origins
        )

    def do_GET(self):
        if not self.allowed():
            return self.reply(403)
        lab = self.server.lab
        try:
            if self.path in FILES:
                filename, mime = FILES[self.path]
                return self.reply(200, (PUBLIC / filename).read_bytes(), mime)
            if self.path == "/healthz":
                lab.store.ping()
                return self.reply(200, {"ready": True})
            if self.path == "/api/state":
                return self.reply(200, lab.view())
            if self.path == "/api/history":
                return self.reply(200, lab.store.history())
            if match := re.fullmatch("/api/history/([0-9a-f]{32})", self.path):
                record = lab.store.history(match[1])
                return self.reply(200 if record else 404, record)
            if self.path.startswith("/api/document?"):
                params = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
                if set(params) != {"run_id", "trace_id", "span_id"} or any(len(v) != 1 for v in params.values()):
                    return self.reply(400)
                trace, span = params["trace_id"][0], params["span_id"][0]
                if not re.fullmatch("[0-9a-f]{32}", trace) or not re.fullmatch("[0-9a-f]{16}", span):
                    return self.reply(400)
                run_id = params["run_id"][0]
                if not re.fullmatch("[0-9a-f]{32}", run_id):
                    return self.reply(400)
                current = lab.snapshot()
                if current["run_id"] != run_id:
                    current = lab.store.history(run_id)
                if not current or not any(
                    step["trace_id"] == trace and step["span_id"] == span
                    and step["status"] == "verified" and step["span"] is not None
                    for step in current["steps"]
                ):
                    return self.reply(404)
                return self.reply(200, lab.store.read(trace, span))
            return self.reply(404)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            return self.reply(503, {"ready": False})

    def do_POST(self):
        if not self.allowed(True) or self.headers.get_all("X-Lab-Request") != ["run"]:
            return self.reply(403)
        if self.path != "/api/run":
            return self.reply(404)
        lengths = self.headers.get_all("Content-Length", [])
        if (self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1
                or not re.fullmatch(r"[1-9][0-9]?", lengths[0])
                or self.headers.get_content_type() != "application/json"):
            return self.reply(400)
        try:
            body = json.loads(self.rfile.read(int(lengths[0])), object_pairs_hook=_unique)
        except (ValueError, TimeoutError):
            return self.reply(400)
        if not isinstance(body, dict) or body.get("agent") not in ("A", "B"):
            return self.reply(400)
        live = body.get("mode") == "live"
        if set(body) != ({"agent", "mode", "consent", "nonce"} if live else {"agent"}):
            return self.reply(400)
        lab = self.server.lab
        try:
            lab.store.ping()
            state = lab.start(**body)
        except PermissionError:
            return self.reply(403)
        except DailyLimit:
            return self.reply(429)
        except Exception:
            return self.reply(503)
        return self.reply(202 if state else 409, lab.view() if state else None)


def server(lab, port=8765):
    httpd = ThreadingHTTPServer(("127.0.0.1", port), _Handler)
    httpd.hosts, httpd.origins = _addresses(httpd.server_port)
    httpd.lab = lab
    return httpd


def main():
    key = os.environ.pop("OPENAI_API_KEY", "").strip()
    with closing(Store()) as store:
        store.ping()
        fixture = requires_fixture()
        if fixture:
            from .codespace_run import _recorded_test
            _recorded_test()
        with server(Lab(store, fixture, key=key)) as httpd:
            httpd.serve_forever()


if __name__ == "__main__":
    main()
