"""Run against the actual container and fail if the map only replays final data."""

import json
from time import monotonic, sleep
from urllib.parse import urlencode
from urllib.request import Request, urlopen

BASE = "http://127.0.0.1:8765"


def call(path, agent=None):
    request = Request(BASE + path)
    if agent:
        request.add_header("Content-Type", "application/json")
        request.add_header("X-Lab-Request", "run")
        request.add_header("Origin", BASE)
        request.data = json.dumps({"agent": agent}).encode()
    with urlopen(request, timeout=10) as response:
        return json.load(response)


def check(agent, expected):
    started = call("/api/run", agent)
    seen, early = set(), False
    until = monotonic() + 100
    while monotonic() < until:
        state = call("/api/state")
        assert state["run_id"] == started["run_id"]
        seen.update(s["round"] for s in state["steps"] if s["kind"] == "model")
        if state["phase"] != "running":
            break
        if any(s["kind"] == "tool" and s["status"] == "verified" for s in state["steps"]):
            early = True
        sleep(.2)
    print(agent, state["phase"], state["storage"], "rounds", len(seen),
          "test fixture", state["fixture"], "early read", early,
          "unverified", [s["kind"] for s in state["steps"] if s["status"] != "verified"])
    assert state["phase"] == "completed" and state["storage"] == "verified" and early
    assert len(seen) == expected
    assert not state.pop("live_available") and state.pop("nonce") is None
    assert call("/api/history/" + started["run_id"]) == state
    for row in state["steps"]:
        query = urlencode(dict(run_id=state["run_id"], trace_id=row["trace_id"],
                               span_id=row["span_id"]))
        stored = call("/api/document?" + query)
        assert stored["span"]["span_id"] == row["span_id"]
        if row["kind"] == "decision":
            assert any(e["attributes"]["lab.round"] == row["round"] for e in stored["span"]["events"])
        else:
            assert len(stored["logs"]) == len(row["logs"])
    assert state["steps"][-1]["kind"] == ("evaluation" if agent == "A" else "root")


if __name__ == "__main__":
    assert call("/healthz") == {"ready": True}
    with urlopen(BASE, timeout=5) as page:
        assert "실행 지도" in page.read().decode()
    check("A", 5)
    check("B", 6)
    assert len(call("/api/history")) >= 2
