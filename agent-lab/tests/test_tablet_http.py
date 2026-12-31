"""Exercise the loopback adapter over real HTTP, without a model, OTLP or database."""

import json
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from threading import Thread

import pytest

from agent_lab import tablet_http as http


class FakeAPI:
    def __init__(self):
        self.calls = []

    def request(self, owner, method, path, body):
        self.calls.append((owner, method, path, body))
        if path == "/runs/current":
            return 204, None
        if path == "/runs/error":
            raise RuntimeError("PRIVATE")
        return (202 if method == "POST" else 200), {"status": "대기"}


@pytest.fixture
def web():
    with http.server(FakeAPI()) as app:
        thread = Thread(target=app.serve_forever, args=(0.01,))
        thread.start()
        try:
            yield app
        finally:
            app.shutdown()
            thread.join()


def request(web, method, path, body=None, **headers):
    conn = HTTPConnection(*web.server_address, timeout=3)
    if isinstance(body, dict):
        headers.setdefault("Content-Type", "application/json")
        body = json.dumps(body)
    try:
        conn.request(method, path, body, headers)
        res = conn.getresponse()
        data = res.read()
        assert res.headers["Cache-Control"] == "no-store"
        assert res.headers["Referrer-Policy"] == "no-referrer"
        assert res.headers["X-Content-Type-Options"] == "nosniff"
        assert "frame-ancestors 'none'" in res.headers["Content-Security-Policy"]
        assert "Access-Control-Allow-Origin" not in res.headers
        assert web.token.encode() not in data
        return res.status, res.headers, data
    finally:
        conn.close()


def login(web, **headers):
    status, fields, data = request(
        web, "POST", "/session", {"token": web.token}, Origin=web.origin, **headers
    )
    cookie = fields["Set-Cookie"]
    assert status == 200 and "HttpOnly" in cookie and "SameSite=Strict" in cookie
    return cookie.split(";", 1)[0], json.loads(data)["csrf"]


def test_static_and_parser_allowlist(web, tmp_path, monkeypatch):
    assert web.server_address == ("127.0.0.1", web.server_port)
    assert web.login_url == f"http://127.0.0.1:{web.server_port}/#{web.token}"
    monkeypatch.setattr(http, "_STATIC", tmp_path)
    for path, (name, mime) in http._FILES.items():
        (tmp_path / name).write_text("태블릿")
        code, headers, data = request(web, "GET", path)
        assert code == 200 and data.decode() == "태블릿"
        assert headers["Content-Type"].startswith(mime)
        assert "Set-Cookie" not in headers
    for path in ("/../../AGENTS.md", "//app.js", "/runs/current?x", "/runs/a%2Fb", "/app.js#x"):
        assert request(web, "GET", path)[0] == 404
    assert request(web, "HEAD", "/session")[0] == 501
    assert request(web, "OPTIONS", "/runs")[0] == 501
    assert not web.api.calls


def test_session_reuse_isolation_and_routing(web):
    assert request(web, "GET", "/session")[0] == 401
    assert request(web, "GET", "/runs/current")[0] == 401
    assert request(web, "POST", "/starts", {}, Origin=web.origin)[0] == 401
    a, csrf = login(web)
    b, other = login(web)
    assert a != b and csrf != other
    with ThreadPoolExecutor(4) as pool:
        assert list(pool.map(lambda _: login(web, Cookie=a), range(4))) == [(a, csrf)] * 4
    assert json.loads(request(web, "GET", "/session", Cookie=a)[2]) == {"csrf": csrf}
    code, _, data = request(web, "GET", "/runs/current", Cookie=a)
    assert code == 204 and not data
    owner = web.api.calls[-1][0]
    assert owner not in a and web.api.calls[-1][1:] == ("GET", "/runs/current", None)
    assert request(web, "GET", "/runs/abc", Cookie=b)[0] == 200
    assert web.api.calls[-1][0] != owner
    for path in ("/starts", "/runs", "/runs/r_1-a/commands", "/runs/abc/refresh"):
        headers = {"Cookie": a, "Origin": web.origin, "X-CSRF-Token": csrf}
        code, _, data = request(web, "POST", path, {"x": 1}, **headers)
        assert code == 202 and json.loads(data) == {"status": "대기"}
        assert web.api.calls[-1] == (owner, "POST", path, {"x": 1})


def test_host_origin_csrf_and_malformed_input_never_invoke_api(web):
    a, csrf = login(web)
    _, other = login(web)
    headers = {"Cookie": a, "Origin": web.origin, "X-CSRF-Token": csrf}
    for changes in [
        {"Host": "localhost"},
        {"Origin": "null"},
        {"Origin": web.origin + ".invalid"},
        {"Sec-Fetch-Site": "same-site"},
        {"Sec-Fetch-Site": "cross-site"},
        {"X-CSRF-Token": other},
        {"X-CSRF-Token": ""},
        {"Content-Encoding": "gzip"},
        {"Transfer-Encoding": "chunked"},
    ]:
        assert request(web, "POST", "/runs", {}, **(headers | changes))[0] == 403
    assert request(web, "POST", "/session", {"token": web.token})[0] == 403
    assert request(web, "GET", "/session", Cookie=a, Origin="null")[0] == 403
    assert request(web, "POST", "/runs/current/commands", {}, **headers)[0] == 404
    assert request(web, "POST", "/runs", "{}", **headers)[0] == 400
    for token in ["", "한글", 42, None, [web.token]]:
        assert request(web, "POST", "/session", {"token": token}, Origin=web.origin)[0] == 401
    headers["Content-Type"] = "application/json"
    for body in [
        b"null",
        b"[]",
        b'{"x":1,"x":2}',
        b"{}" + b" " * 4096,
        b'{"x":NaN}',
        b'{"x":1e999}',
        b"\xff",
        b"[" * 2000,
    ]:
        assert request(web, "POST", "/runs", body, **headers)[0] == 400
    assert not web.api.calls


def test_expiry_capacity_and_no_leaking_errors(web, monkeypatch, capsys):
    now = 0
    monkeypatch.setattr(http, "monotonic", lambda: now)
    cookie, _ = login(web)
    status, _, data = request(web, "GET", "/runs/error", Cookie=cookie)
    assert status == 500 and b"PRIVATE" not in data
    assert request(web, "GET", "/?" + web.token)[0] == 404
    assert capsys.readouterr() == ("", "")
    for _ in range(63):
        assert web.sessions.resolve("", login=True)
    assert request(web, "POST", "/session", {"token": web.token}, Origin=web.origin)[0] == 429
    now = 3599
    assert request(web, "GET", "/session", Cookie=cookie)[0] == 200
    now += 3600
    assert request(web, "GET", "/session", Cookie=cookie)[0] == 401
    assert login(web)[0] != cookie
