"""Stage E. Expiration, session recovery and separation of analysis from collection."""

import json
from time import monotonic, sleep

import pytest

from agent_lab.tablet_runs import Runs

CONFIG = {"mode": "mock", "pace": "step", "scenario": "normal"}


class Store:
    def __init__(self):
        self.sent = self.reads = 0

    def collect(self, tel, publish, *, delay):
        self.sent += 1
        raise RuntimeError("PRIVATE")

    def refresh(self, tel, publish):
        self.reads += 1
        publish({"collection": "confirmed", "evaluation": "ineligible"})


@pytest.fixture
def api():
    clock = [0]
    with Runs(Store(), clock=lambda: clock[0]) as runs:

        def call(path="/runs/current", body=None, owner="one"):
            return runs.request(owner, "GET" if body is None else "POST", path, body)

        yield runs.store, call, clock


def settled(call):
    until = monotonic() + 10
    while monotonic() < until:
        row = call()[1]
        if row["phase"] == "waiting" or "reset" in row["allowed"]:
            return row
        sleep(0.01)
    pytest.fail("run did not settle")


def test_reject_unregistered_modes_and_stale_ticket(api):
    _, call, clock = api
    for bad in [{"mode": "live"}, {"scenario": "shell"}, {"extra": 1}, {"pace": []}]:
        assert call("/starts", {**CONFIG, **bad})[0] == 400
    ticket = call("/starts", CONFIG)[1]
    assert call("/runs", {**ticket, "source_revision": "other"})[0] == 409
    assert call("/runs", ticket, owner="two")[0] == 410
    clock[0] += 300
    assert call("/runs", ticket)[0] == 410
    assert call() == (204, None)


def test_lost_start_response_owner_only_and_timeout_before_resume(api):
    store, call, clock = api
    ticket = call("/starts", CONFIG)[1]
    assert call("/runs", ticket)[0] == 202
    initial = call()[1]
    rid = initial["run_id"]
    path = "/runs/" + rid
    assert initial["phase"] == "waiting" and initial["llm_call_count"] == 0
    assert call(path)[1] == initial
    assert call(path, owner="two")[0] == 404
    assert call(owner="two") == (204, None)
    assert call("/runs", call("/starts", CONFIG, "two")[1], "two")[0] == 409
    step = {"action": "next", "expected_revision": 0, "command_id": "test"}
    assert call(path + "/commands", step, "two")[0] == 404
    assert call(path + "/refresh", {}, "two")[0] == 404
    assert call(path + "/commands", {**step, "expected_revision": False})[0] == 400
    clock[0] += 899
    assert call()[1]["revision"] == initial["revision"]
    assert call("/runs", ticket) == (202, {"run_id": rid})
    clock[0] += 1
    assert call(path + "/commands", step)[0] == 409
    expired = settled(call)
    assert expired["stop_reason"] == "idle_timeout" and expired["llm_call_count"] == 0
    assert store.sent == 1
    clock[0] += 900
    assert call() == (204, None)
    assert call("/runs", ticket)[0] == 410
    assert call(path)[0] == 404


def test_three_steps_sanitized_memory_and_read_only_recovery(api):
    store, call, _ = api
    rid = call("/runs", call("/starts", CONFIG)[1])[1]["run_id"]
    path = "/runs/" + rid
    row = call()[1]
    for i in range(3):
        cmd = {"action": "next", "command_id": str(i), "expected_revision": row["revision"]}
        assert call(path + "/commands", cmd)[0] == 202
        row = settled(call)
        assert row["message_count"] == len(row["memory"]) == 4 + i * 2
        assert "content" not in json.dumps(row)
    assert row["memory"][6]["arguments"] == {"name": "review_wait_time"}
    assert row["memory"][7] == {"id": "M08", "role": "tool", "evidence_id": "E03"}
    cancel = {"action": "cancel", "command_id": "cancel", "expected_revision": 0}
    receipt = call(path + "/commands", cancel)
    end = settled(call)
    assert end["observation"]["collection"] == "unconfirmed" and end["memory"] is None
    assert "PRIVATE" not in json.dumps(end)
    assert call(path + "/refresh", {})[0] == 202
    refreshed = settled(call)
    assert refreshed["revision"] > end["revision"]
    assert refreshed["llm_call_count"] == 3
    assert refreshed["observation"]["collection"] == "confirmed"
    assert call(path + "/commands", cancel) == receipt
    assert call(path + "/refresh", {})[0] == 409
    assert store.sent == store.reads == 1
