"""Stage D integration checks. Mutate only disposable OTLP copies, never Mongo documents."""

from contextlib import closing
from copy import deepcopy
from unittest.mock import patch

import verify as legacy
from mongo_run import compare, definitions, execute, query

from agent_lab.controller import Controller
from agent_lab.mock import MockLLM, ServiceUnavailable, _call, _insufficient, _reply
from agent_lab.otlp import capture, send
from agent_lab.telemetry import Telemetry


def attrs(item):
    return {pair.key: pair.value for pair in item.attributes}


def traces(batch):
    return [s for r in batch.resource_spans for g in r.scope_spans for s in g.spans]


def records(batch):
    return [log for r in batch.resource_logs for g in r.scope_logs for log in g.log_records]


def select_logs(batch, keep):
    selected = deepcopy(batch)
    for res in selected.resource_logs:
        for group in res.scope_logs:
            for index in reversed(range(len(group.log_records))):
                if not keep(group.log_records[index]):
                    del group.log_records[index]
    return selected


def is_spec(log):
    key = attrs(log).get("lab.evidence.id")
    return key is not None and key.string_value == "E03"


def reversed_batch(batch):
    other = deepcopy(batch)
    if hasattr(other, "resource_spans"):
        for resource in other.resource_spans:
            resource.scope_spans.reverse()
            for group in resource.scope_spans:
                group.spans.reverse()
    else:
        for resource in other.resource_logs:
            resource.scope_logs.reverse()
            for group in resource.scope_logs:
                group.log_records.reverse()
    return other


def single(db, defs, trace_id=None):
    (row,) = query(db, defs, trace_id=trace_id)
    return row


def delayed(db, ch, defs, data, wire, original):
    # A second isolated DB receives the same execution, this time logs before spans.
    spans, logs = wire
    send(ch, reversed_batch(select_logs(logs, lambda r: not is_spec(r))))
    assert not query(db, defs)
    send(ch, reversed_batch(spans))
    row = single(db, defs)
    assert not row["ready"] and row["measures"] is None and row["grade"] is None
    assert row["log_link_pct"] == 80 and row["missing_input_links"] == 2
    assert row["counts"]["eligible"] == 1 and row["counts"]["evaluated"] == 0
    data["late"] = row
    send(ch, select_logs(logs, is_spec))
    assert compare(db, defs, row["trace_id"], original) == data["kpis"]
    send(ch, reversed_batch(logs))
    send(ch, reversed_batch(spans))
    assert legacy.counts(db) == [11, 10, 6]
    data["replay"] = compare(db, defs, row["trace_id"], original)
    assert data["replay"] == data["kpis"]
    print("PASS delayed E03, logs first, duplicate redelivery")


def colliding_roots(db, ch, defs, previous):
    # A new execution mistakenly reuses the first run ID, not its transport IDs.
    tid, _, (spans, logs) = execute()
    root = next(s for s in traces(spans) if s.name.startswith("invoke_agent "))
    assert tid != previous["trace_id"] and root.span_id.hex() != previous["root_id"]
    for item in [root, *records(logs)]:
        attrs(item)["lab.run_id"].string_value = previous["run_id"]
    send(ch, spans)
    send(ch, logs)
    row = single(db, defs)
    assert row["run_id"] == previous["run_id"] and row["ambiguous_roots"] == 2
    assert row["ready"] is False and row["measures"] is None and row["grade"] is None
    assert all(not query(db, defs, trace_id=t) for t in (tid, previous["trace_id"]))
    (summary,) = query(db, defs, "summary")
    assert summary["runs"] == summary["eligible"] == 1
    assert summary["evaluated"] == summary["correct"] == 0
    assert summary["provisional"] and summary["accuracy_pct"] is None
    print("PASS two trace roots sharing run_id -> 1 provisional run, 0 verdicts")
    return {"row": row, "summary": summary}


class Scenario(MockLLM):
    """Vary one choice or transport result on a fresh mock analysis."""

    def __init__(self, case):
        self.case = case
        self.calls = 0

    def complete(self, request, *, timeout):
        self.calls += 1
        if self.case == "guess":
            if self.calls == 3:
                return _call(4, "search_code", keyword="def calculate_review_time")
            if self.calls == 4:
                return _reply(
                    "stop",
                    content='{"diagnosis_code":"bot_review_included",'
                    '"suggestion_code":"filter_humans_before_min",'
                    '"open_question":"no_human_review",'
                    '"citations":[{"tool_call_id":"call_004","lines":[9,12]}]}',
                )
        if self.case == "abstain" or (self.case == "short" and self.calls == 3):
            return _insufficient()
        if self.case == "retry" and self.calls == 3:
            raise ServiceUnavailable
        if self.case == "cut" and self.calls == 5:
            return _reply("length", content="{")
        return super().complete(request, timeout=timeout)


def cohort(db, ch, defs):
    # DB already contains the normal run. Reproduce the five D10 outcomes.
    for case in ["guess", "abstain", "cut"]:
        tid, snapshot, (spans, logs) = execute(Scenario(case))
        send(ch, logs)
        send(ch, spans)
        row = compare(db, defs, tid, snapshot)
        assert row["ready"] and row["grade"] == (None if case == "cut" else "incorrect")
    tid, snapshot, (spans, logs) = execute()
    send(ch, spans)
    send(ch, select_logs(logs, lambda log: not is_spec(log)))
    (before,) = query(db, defs, "summary")
    send(ch, select_logs(logs, is_spec))
    assert compare(db, defs, tid, snapshot)["grade"] == "correct"
    (after,) = query(db, defs, "summary")
    for result, evaluated, correct in [(before, 3, 1), (after, 4, 2)]:
        assert result["runs"] == 5 and result["completed"] == result["eligible"] == 4
        assert result["evaluated"] == evaluated and result["correct"] == correct
    print("PASS five executions, delayed log, expected 4/5, 3/4, 1/3 -> 4/5, 4/4, 2/4")
    return {"before": before, "after": after}


def synthetic_usage(db, channel, defs):
    # T13 changes only OTLP metadata. No external service or model credentials.
    probes = [
        (True, "short", [(100, 20, 0), (300, 60, 100), None]),
        (False, "abstain", [(500, 10, 400)]),
    ]
    for synthetic, case, usage in probes:
        _, _, (spans, logs) = execute(Scenario(case), evaluation=False)
        for span in traces(spans):
            a = attrs(span)
            if span.name.startswith("invoke_agent "):
                a["lab.mode"].string_value = "live"
                a["lab.synthetic"].bool_value = synthetic
                a["lab.external_requests"].int_value = len(usage)
            elif span.name.startswith("chat "):
                span.kind = 3
                tokens = usage[a["lab.round"].int_value - 1]
                if tokens:
                    for key, n in zip(
                        ("input_tokens", "output_tokens", "cache_read.input_tokens"),
                        tokens,
                        strict=True,
                    ):
                        span.attributes.add(key="gen_ai.usage." + key).value.int_value = n
        send(channel, spans)
        send(channel, logs)
    totals = query(db, defs, "summary")
    fields = ["usage_coverage_pct", "input_tokens", "output_tokens", "cache_read_pct"]
    values = {(r["_id"]["mode"], r["_id"]["synthetic"]): [r[k] for k in fields] for r in totals}
    assert values == {
        ("live", True): [66.67, 400, 80, 25],
        ("live", False): [100, 500, 10, 80],
        ("mock", True): [None] * 4,
    }, values
    print("PASS T13 separate synthetic, simulated operational and Mock cohorts")
    return totals


def fault_probes(db, channel, defs):
    tid, snap, (spans, logs) = execute(Scenario("retry"))
    send(channel, logs)
    send(channel, spans)
    row = compare(db, defs, tid, snap)
    m = row["measures"]
    assert row["grade"] == "correct" and m["models"] == 6 and m["rounds"] == 5
    assert m["messages"] == 36 and m["retry_pct"] == 10 and m["model_error_pct"] == 16.67
    tid, _, (spans, logs) = execute()
    last = next(
        s
        for s in traces(spans)
        if s.name.startswith("chat ") and attrs(s)["lab.round"].int_value == 5
    )
    del last.events[:]
    send(channel, spans)
    send(channel, logs)
    broken = single(db, defs, tid)
    assert not broken["ready"] and broken["measures"] is None and broken["grade"] is None
    tid, _, (spans, logs) = execute()
    send(channel, spans)
    send(channel, select_logs(logs, lambda r: r.event_name != "lab.report"))
    report_gap = single(db, defs, tid)
    assert report_gap["counts"] == {
        "eligible": 1,
        "evaluated": 0,
        "correct": 0,
        "unconfirmed_reports": 1,
    }
    send(channel, select_logs(logs, lambda r: r.event_name == "lab.report"))
    assert single(db, defs, tid)["grade"] == "correct"
    assert single(db, definitions("other_version"), tid)["grade"] is None
    print("PASS retry, missing final input event, missing report, alternate version")
    return {"retry": row, "missing_input_event": broken, "missing_report": report_gap}


def grade_probes(db, ch, defs):
    with closing(Telemetry()) as tel:
        Controller(telemetry=tel).command("go", "continue", 0)
        root = next(s for s in traces(capture(tel)[0]) if s.name.startswith("invoke_agent "))
        tid = root.trace_id.hex()
        with patch("agent_lab.evaluation.assess", side_effect=RuntimeError):
            assert tel.evaluate()["status"] == "error"
        spans, logs = capture(tel)
        send(ch, spans)
        send(ch, logs)
        assert compare(db, defs, tid, tel.snapshot())["grade"] is None
        for expected in ("correct", None):
            assert tel.evaluate()["label"] == "correct"
            spans, logs = capture(tel)
            send(ch, logs)
            # A new log without its matching span cannot win, even if its label agrees.
            assert single(db, defs, tid)["grade"] is None
            send(ch, spans)
            assert compare(db, defs, tid, tel.snapshot())["grade"] == expected
    tid, _, (spans, logs) = execute()
    for record in records(logs):
        if record.event_name == "gen_ai.evaluation.result":
            attrs(record)["lab.eval.model_span_id"].string_value = "1" * 16
    send(ch, logs)
    send(ch, spans)
    assert single(db, defs, tid)["grade"] is None
    print("PASS evaluation error, late span, retry, conflicting verdicts, bad model link")


def damaged_inputs(db, ch, defs):
    # Keep every ID and the positive verdict, damage only a required field.
    for case in ("facts", "diagnosis_code", "severity", "model_error"):
        tid, _, (spans, logs) = execute()
        spec = next(r for r in records(logs) if is_spec(r))
        report = next(r for r in records(logs) if r.event_name == "lab.report")
        if case == "severity":
            spec.severity_number = 17
        elif case == "model_error":
            last = next(
                s
                for s in traces(spans)
                if s.name.startswith("chat ") and attrs(s)["lab.round"].int_value == 5
            )
            last.status.code = 2
        else:
            fields = (spec if case == "facts" else report).body.kvlist_value.values
            del fields[next(i for i, field in enumerate(fields) if field.key == case)]
        send(ch, spans)
        send(ch, logs)
        row = single(db, defs, tid)
        assert row["linked_logs"] == 5 and not row["ready"] and row["grade"] is None, case
        assert row["counts"]["eligible"] == 1 and row["counts"]["evaluated"] == 0
    print("PASS damaged evidence, report, severity and final model status")


def exercise(client, work, binary, port, db, channel, defs, data, wire, original):
    data["cohort"] = cohort(db, channel, defs)
    data["usage_probes"] = synthetic_usage(db, channel, defs)
    data["probes"] = fault_probes(db, channel, defs)
    grade_probes(db, channel, defs)
    damaged_inputs(db, channel, defs)
    # Existing reference records share raw storage but not views or denominators.
    before = query(db, defs, "summary")
    sizes = {key: legacy.send(channel, key) for key in ("traces", "logs")}
    old = legacy.materialized(db, legacy.definitions(), sizes)
    legacy.equal(old, legacy.read_p08("query-results.json"), "v1.0 regression")
    assert sorted(query(db, defs, "summary"), key=str) == sorted(before, key=str)
    print("PASS v1.0 and v1.1 isolation and unchanged v1.0 queries")
    other = client.agent_lab_late
    with legacy.collector(binary, work, other, port) as second:
        legacy.check_indices(other)
        legacy.install_views(other, defs)
        delayed(other, second, defs, data, wire, original)
        data["probes"]["run_collision"] = colliding_roots(other, second, defs, data["kpis"])
