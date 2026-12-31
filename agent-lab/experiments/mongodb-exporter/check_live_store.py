"""Stage F offline test or replay of one sanitized Live record. No provider calls."""

import argparse
import json
import re
from contextlib import closing
from pathlib import Path
from time import monotonic

import verify as legacy
from mongo_run import query
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from stage_d_cases import attrs, traces
from tablet_store import WINDOW, storage

from agent_lab.controller import Controller
from agent_lab.evaluation import assess
from agent_lab.memory import compact
from agent_lab.mock import ServiceUnavailable, _call, _insufficient, _reply
from agent_lab.otlp import capture, send
from agent_lab.telemetry import Telemetry
from agent_lab.tools import REGISTRY

USAGE = ("usage_coverage_pct", "input_tokens", "output_tokens", "cache_read_pct")


def call(number, tool):
    key, value = REGISTRY[tool]
    reply = _call(number, tool, **{key: value})
    reply["choices"][0]["message"]["tool_calls"][0]["id"] = f"call_private{number}"
    return reply


class FakeAdapter:
    """Count simulated sends independently of decisions, including the 503."""

    def __init__(self, attempts):
        self.attempts = iter(attempts)
        self.external_requests = 0

    def complete(self, request, *, timeout):
        self.external_requests += 1
        reply, tokens = next(self.attempts)
        if reply is None:
            raise ServiceUnavailable
        if tokens:
            prompt, completion, cached = tokens
            usage = {"prompt_tokens": prompt, "completion_tokens": completion}
            if cached is not None:
                usage["prompt_tokens_details"] = {"cached_tokens": cached}
            reply["usage"] = usage
        return reply


def collect(store, model=None):
    mode = "live" if model else "mock"
    with closing(Telemetry(mode=mode)) as tel:
        Controller(telemetry=tel, model=model).command("go", "continue", 0)
        seen = []
        store.collect(tel, seen.append)
        final = seen[-1]
        assert final["collection"] == "confirmed", final["missing"]
        row = final["kpis"]
        assert row["ready"] and row["mode"] == mode and row["synthetic"] is True
        assert row["external_requests"] == (model.external_requests if model else 0)
        signals = tel.snapshot()
        assert "call_private" not in json.dumps(signals)
        for span in signals["spans"]:
            if span["name"].startswith("chat "):
                assert span["kind"] == ("CLIENT" if model else "INTERNAL")
        store.refresh(tel, seen.append)
        assert seen[-1] == final
        return row


def cohorts(store):
    assert collect(store)["grade"] == "correct"
    attempts = [
        (call(1, "run_test"), (100, 20, 0)),
        (call(2, "read_file"), (300, 60, 100)),
        (_insufficient(), None),
    ]
    row = collect(store, FakeAdapter(attempts))
    assert row["grade"] == "incorrect" and row["usage_pairs"] == 2
    assert row["measures"]["cache_sample_count"] == 2
    # Only the disposable OTLP copy becomes the operational comparison group.
    with closing(Telemetry(mode="live", evaluation=False)) as tel:
        control = FakeAdapter([(_insufficient(), (500, 10, 400))])
        Controller(telemetry=tel, model=control).command("go", "continue", 0)
        spans, logs = capture(tel)
        (root,) = (s for s in traces(spans) if s.name.startswith("invoke_agent "))
        attrs(root)["lab.synthetic"].bool_value = False
        send(store._channel, spans)
        send(store._channel, logs)
    totals = {
        (r["_id"]["mode"], r["_id"]["synthetic"]): [r[k] for k in USAGE]
        for r in query(store._db, store._defs, "summary")
    }
    assert totals == {
        ("mock", True): [None] * 4,
        ("live", True): [66.67, 400, 80, 25],
        ("live", False): [100, 500, 10, 80],
    }, totals
    print("PASS T13 SDK to MongoDB, synthetic Live, operational control and Mock, K14–K16")


def missing_usage(store):
    for tokens, expected_count, expected_pct in [(None, 0, None), ((1500, 10, 0), 1, 0)]:
        row = collect(store, FakeAdapter([(_insufficient(), tokens)]))
        m = row["measures"]
        assert m["cache_sample_count"] == expected_count and m["cache_read_pct"] == expected_pct
        assert m["usage_coverage_pct"] == expected_count * 100
        assert [m["input_tokens"], m["output_tokens"]] == ([1500, 10] if tokens else [None, None])
    print("PASS T12 unavailable usage and explicit zero cache reads")


def failed_runs(store):
    class Blocked:
        external_requests = 0

        def complete(self, request, *, timeout):
            raise RuntimeError("blocked")

    row = collect(store, Blocked())
    assert row["stop_reason"] == "model_error" and row["observed_models"] == 1
    assert row["external_requests"] == 0 and row["measures"]["input_tokens"] is None
    row = collect(store, FakeAdapter([(_reply("length"), (1800, 1024, 0))]))
    assert row["stop_reason"] == "output_truncated" and row["counts"]["eligible"] == 0
    assert row["external_requests"] == 1 and row["measures"]["output_tokens"] == 1024
    print("PASS blocked dispatch and metered truncation without grading")


def reordered_retry(store):
    report = {
        "diagnosis_code": "bot_review_included",
        "suggestion_code": "filter_humans_before_min",
        "open_question": "no_human_review",
        "citations": [
            {"tool_call_id": "call_private1", "lines": None},
            {"tool_call_id": "call_private2", "lines": [9, 12]},
        ],
    }
    attempts = [
        (call(1, "read_spec"), (1000, 10, 0)),
        (call(2, "search_code"), (1200, 20, None)),
        (None, None),
        (call(3, "run_test"), (1400, 30, 1024)),
        (call(4, "read_file"), (1600, 40, None)),
        (_reply("stop", content=compact(report)), (1800, 50, 1152)),
    ]
    row = collect(store, FakeAdapter(attempts))
    assert row["grade"] == "correct" and row["external_requests"] == 6
    m = row["measures"]
    assert (m["rounds"], m["models"], row["usage_pairs"]) == (5, 6, 5)
    assert (m["usage_coverage_pct"], m["input_tokens"], m["output_tokens"]) == (83.33, 7000, 150)
    assert m["cache_sample_count"] == 3 and m["paired_input_tokens"] == 4200
    assert m["paired_cache_read_tokens"] == 2176 and m["cache_read_pct"] == 51.81
    assert m["test_gap_minutes"] == 27 and m["rule_mismatch"] is True
    print("PASS reordered tools, private IDs omitted, 503 retry, zero vs missing cached tokens")


def replay(store, path):
    """Send the recorded SDK protobufs unchanged. The JSON copy is for comparison only."""
    record = json.loads(path.read_bytes())
    snapshot, state, grade = record["snapshot"], record["state"], record["grade"]
    assert assess(snapshot) == grade
    spans, logs = record["otlp"]
    send(store._channel, ExportTraceServiceRequest.FromString(bytes.fromhex(spans)))
    batch = ExportLogsServiceRequest.FromString(bytes.fromhex(logs))
    if batch.resource_logs:
        send(store._channel, batch)
    # The tablet's read path checks every span, event, log and evaluation before projection.
    result = store._read(snapshot, monotonic() + WINDOW)
    size, row = result["stored"], result["kpis"]
    assert legacy.counts(store._db) == [size["spans"], size["events"], size["logs"]]
    assert row["ready"] and row["mode"] == "live" and row["synthetic"] is True
    assert re.fullmatch("[0-9a-f]{32}", row["run_id"])
    assert row["grade"] == grade.get("label")
    assert row["observed_models"] == state["llm_call_count"]
    assert row["observed_tools"] == state["tool_call_count"]
    for field in ("phase", "stop_reason", "external_requests"):
        assert row[field] == state[field]
    (summary,) = query(store._db, store._defs, "summary")
    m = row["measures"]
    assert summary["runs"] == 1 and all(summary[k] == m[k] for k in USAGE)
    fields = (
        "run_id",
        "trace_id",
        "root_id",
        "grade",
        "observed_models",
        "observed_tools",
        "external_requests",
        "usage_pairs",
    )
    measures = (
        *USAGE,
        "cache_sample_count",
        "paired_input_tokens",
        "paired_cache_read_tokens",
        "test_gap_minutes",
        "rule_mismatch",
    )
    print(
        json.dumps(
            {
                "stored": size,
                **{key: row[key] for key in fields},
                **{key: m[key] for key in measures},
            },
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", required=True, type=Path)
    parser.add_argument("--mongod", required=True, type=Path)
    parser.add_argument("--record", type=Path, help="Verify one sanitized SDK/OTLP JSON file")
    args = parser.parse_args()
    with storage(args.collector, args.mongod) as store:
        if args.record:
            replay(store, args.record)
        else:
            cohorts(store)
            missing_usage(store)
            failed_runs(store)
            reordered_retry(store)
