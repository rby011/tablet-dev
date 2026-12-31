"""T06/T07. Real HTTP requests, controller, isolated tools and SDK. No DB required."""

import json
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from threading import Barrier, Event, Thread
from time import monotonic, sleep

import pytest

from agent_lab.tablet_http import server
from agent_lab.tablet_runs import Lesson, Runs


class Observer:
    def __init__(self):
        self.finished = []

    def collect(self, tel, publish, *, delay):
        self.finished.append(tel.run_id)
        publish({"collection": "confirmed", "evaluation": "ineligible"})


@pytest.fixture
def api():
    observer = Observer()
    with Runs(observer) as runs, server(runs) as web:
        thread = Thread(target=web.serve_forever, args=(0.01,))
        thread.start()
        headers = {"Content-Type": "application/json", "Origin": web.origin}

        def call(path="/runs/current", body=None):
            conn = HTTPConnection(*web.server_address, timeout=3)
            try:
                if body is None:
                    conn.request("GET", path, headers=headers)
                else:
                    conn.request("POST", path, json.dumps(body), headers)
                res = conn.getresponse()
                data = json.loads(res.read())
                if path == "/session":
                    headers["Cookie"] = res.getheader("Set-Cookie").split(";", 1)[0]
                    headers["X-CSRF-Token"] = data["csrf"]
                return res.status, data
            finally:
                conn.close()

        try:
            assert call("/session", {"token": web.token})[0] == 200
            config = {"mode": "mock", "pace": "step", "scenario": "normal"}
            yield call, call("/starts", config)[1], observer
        finally:
            web.shutdown()
            thread.join()


def race(call, path, *bodies):
    gate = Barrier(len(bodies), timeout=3)

    def send(body):
        gate.wait()
        return call(path, body)

    with ThreadPoolExecutor(len(bodies)) as threads:
        return list(threads.map(send, bodies))


def command(key, action, revision=0):
    return {"command_id": key, "action": action, "expected_revision": revision}


def settled(call):
    deadline = monotonic() + 10
    while monotonic() < deadline:
        status, state = call()
        assert status == 200
        if state["phase"] == "waiting" or "reset" in state["allowed"]:
            return state
        sleep(0.02)
    pytest.fail("Run did not settle")


def test_racing_starts_and_commands_produce_one_effect_per_version(api):
    call, start, observer = api
    first, duplicate = race(call, "/runs", start, start)
    assert first == duplicate and first[0] == 202
    assert call("/runs", {**start, "pace": "continuous"})[0] == 409
    rid = first[1]["run_id"]
    assert call()[1]["run_id"] == rid
    path = f"/runs/{rid}/commands"
    step = command("step", "next")
    receipt, repeated = race(call, path, step, step)
    assert receipt == repeated and receipt[0] == 202
    state = settled(call)
    assert state["llm_call_count"] == state["tool_call_count"] == 1
    assert call(path, step) == receipt
    assert call(path, command("step", "continue", state["revision"]))[0] == 409
    a, b = race(
        call,
        path,
        command("a", "next", state["revision"]),
        command("b", "continue", state["revision"]),
    )
    assert sorted([a[0], b[0]]) == [202, 409]
    state = settled(call)
    assert state["llm_call_count"] == (2 if a[0] == 202 else 5)
    if a[0] == 202:
        assert call(path, command("stop", "cancel"))[0] == 202
        settled(call)
    assert observer.finished == [rid]


@pytest.mark.parametrize("blocked, cancel_first", [(4, True), (5, True), (5, False)])
def test_stale_cancel_and_final_adoption(api, monkeypatch, blocked, cancel_first):
    call, start, observer = api
    entered, release = Event(), Event()
    original = Lesson.complete

    def hold(self, request, *, timeout):
        reply = original(self, request, timeout=timeout)
        if self.calls == blocked:
            entered.set()
            assert release.wait(10)
        return reply

    monkeypatch.setattr(Lesson, "complete", hold)
    rid = call("/runs", start)[1]["run_id"]
    path = f"/runs/{rid}/commands"
    cancel = command("stop", "cancel")
    try:
        assert call(path, command("go", "continue"))[0] == 202
        assert entered.wait(10) and call()[1]["revision"] > 0
        if cancel_first:
            receipt = call(path, cancel)
            assert receipt[0] == 202 and call()[1]["phase"] == "stopping"
    finally:
        release.set()
    final = settled(call)
    assert final["stop_reason"] == ("user_cancelled" if cancel_first else "stop")
    assert final["llm_call_count"] == blocked and final["tool_call_count"] == blocked - 1
    assert final["external_requests"] == 0
    signals = final["signals"]
    assert sum(s["parent_span_id"] is None for s in signals["spans"]) == 1
    assert sum(log["event_name"] == "lab.report" for log in signals["logs"]) == int(
        not cancel_first
    )
    if cancel_first:
        assert call(path, cancel) == receipt
    assert call(path, command("new", "cancel"))[0] == 409
    assert call()[1]["revision"] == final["revision"] and observer.finished == [rid]
