"""Inspect real in-memory SDK signals. No golden spans, IDs or replayed attempts."""

import json
from contextlib import closing
from copy import deepcopy

import pytest
from opentelemetry.trace import format_trace_id

from agent_lab import evaluation
from agent_lab.controller import Controller
from agent_lab.mock import MockLLM, ServiceUnavailable
from agent_lab.outcomes import evaluation_counts
from agent_lab.telemetry import DESIGN, EVALUATOR, Telemetry
from agent_lab.tools import ToolManager

PENDING = {"eligible": 1, "evaluated": 0, "correct": 0, "unconfirmed_reports": 0}
CORRECT = {**PENDING, "evaluated": 1, "correct": 1}


def _run(tel, **kwargs):
    run = Controller(telemetry=tel, **kwargs)
    run.command("go", "continue", 0)
    return run


def _analysis(data):
    records = [s for s in data["spans"] if s["scope_name"] == DESIGN]
    (root,) = [s for s in records if not s["parent_span_id"]]
    models = [s for s in records if s["attributes"]["gen_ai.operation.name"] == "chat"]
    tools = [s for s in records if s["attributes"]["gen_ai.operation.name"] == "execute_tool"]
    return root, models, tools


@pytest.fixture(scope="module")
def exported():
    # Even a process embedding the CLI in a trace must not become our parent.
    with (
        closing(Telemetry()) as tel,
        tel.traces.get_tracer("ambient").start_as_current_span("host") as ambient,
    ):
        run = _run(tel)
        assert run.trace is None and run.status()["phase"] == "completed"
        original = tel.snapshot()
        assert evaluation_counts(original) == PENDING
        assert tel.evaluate()["label"] == "correct"
        data = tel.snapshot()
        assert data["logs"][:-1] == original["logs"]
        assert data["spans"][:-1] == original["spans"]
        host_id = format_trace_id(ambient.get_span_context().trace_id)
        assert all(r["trace_id"] != host_id for r in data["spans"])
        return data


def test_sdk_trace_and_log_contexts(exported):
    spans, logs = exported["spans"], exported["logs"]
    assert len(spans) == 11 and len(logs) == 6
    assert sum(len(s["events"]) for s in spans) == 10
    assert len({s["trace_id"] for s in spans}) == 2
    root, models, tools = _analysis(exported)
    for child in models + tools:
        assert child["parent_span_id"] == root["span_id"]
        assert child["trace_id"] == root["trace_id"]
        assert root["start_ns"] <= child["start_ns"] <= child["end_ns"] <= root["end_ns"]
    for s in spans:
        assert s["kind"] == "INTERNAL" and s["status_code"] == 0
        assert all(s["start_ns"] <= e["time_ns"] <= s["end_ns"] for e in s["events"])
    assert [log["event_name"] for log in logs] == ["lab.evidence"] * 4 + [
        "lab.report",
        "gen_ai.evaluation.result",
    ]
    for log, parent in zip(logs, [*tools, root, spans[-1]], strict=True):
        for k in ("scope_name", "trace_id", "span_id", "resource"):
            assert log[k] == parent[k]
        assert parent["start_ns"] <= log["time_ns"] <= parent["end_ns"]
        assert log["observed_ns"] >= log["time_ns"]
        assert log["severity_number"] == 9 and log["severity_text"] == "INFO"
    assert spans[-1]["scope_name"] == EVALUATOR and spans[-1]["parent_span_id"] is None
    assert "gen_ai.operation.name" not in spans[-1]["attributes"]
    assert logs[-2]["body"]["evaluation_status"] == "pending"
    assert logs[-2]["body"]["model_span_id"] == models[-1]["span_id"]
    assert logs[-1]["attributes"]["lab.eval.model_span_id"] == models[-1]["span_id"]
    assert evaluation_counts(exported) == CORRECT


def test_request_decision_tool_and_citation(exported):
    root, models, tools = _analysis(exported)
    assert root["attributes"]["lab.pace"] == "continuous"
    assert root["attributes"]["lab.external_requests"] == 0
    assert [m["attributes"]["lab.message_count"] for m in models] == [2, 4, 6, 8, 10]
    assert [e["attributes"]["lab.action"] for e in root["events"]] == ["tool"] * 4 + ["finish"]
    for n, model in enumerate(models):
        decision = root["events"][n]["time_ns"]
        assert model["end_ns"] <= decision
        ids = model["events"][0]["attributes"]["lab.evidence.ids"]
        assert ids == [t["attributes"]["lab.evidence.id"] for t in tools[:n]]
        if n < 4:
            assert (
                decision <= tools[n]["start_ns"] <= tools[n]["end_ns"] <= models[n + 1]["start_ns"]
            )
    assert tools[0]["attributes"]["lab.test.status"] == "failed"
    assert tools[0]["attributes"]["lab.execution_status"] == "success"
    assert exported["logs"][2]["body"]["source_id"] == "KPI-001"
    assert exported["logs"][4]["body"]["cited_sources"] == [
        {"evidence_id": "E03"},
        {"evidence_id": "E04", "lines": [9, 12]},
    ]
    text = json.dumps(exported, ensure_ascii=False)
    for excluded in (
        "def calculate_review_time",
        "PR 리뷰 대기시간",
        "tool_calls_raw",
        "gen_ai.usage.",
        "gen_ai.response.model",
        "gen_ai.response.id",
        "exception.",
    ):
        assert excluded not in text


def test_retry_has_two_input_events_and_one_decision(monkeypatch):
    class Retry(MockLLM):
        failed = False

        def complete(self, request, *, timeout):
            if len(json.loads(request)["messages"]) == 6 and not self.failed:
                self.failed = True
                raise ServiceUnavailable
            return super().complete(request, timeout=timeout)

    with closing(Telemetry()) as tel:
        run = Controller(telemetry=tel, model=Retry())
        monkeypatch.setattr(run._cancel, "wait", lambda seconds: None)
        run.command("go", "continue", 0)
        data = tel.snapshot()
        assert tel.evaluate()["label"] == "correct"
    root, models, tools = _analysis(data)
    assert len(data["spans"]) == 11 and len(data["logs"]) == 5 and len(tools) == 4
    assert [m["attributes"]["lab.message_count"] for m in models] == [2, 4, 6, 6, 8, 10]
    assert [m["status_code"] for m in models] == [0, 0, 2, 0, 0, 0]
    assert models[2]["attributes"]["error.type"] == "503"
    assert models[2]["events"][0]["attributes"] == models[3]["events"][0]["attributes"]
    assert len(root["events"]) == 5 and root["events"][2]["attributes"]["lab.attempt"] == 2


@pytest.mark.parametrize("change", ["length", "unseen", "wrong"])
def test_fifth_round_transport_is_distinct_from_acceptance_and_score(change):
    class Alter(MockLLM):
        def complete(self, request, *, timeout):
            reply = super().complete(request, timeout=timeout)
            choice = reply["choices"][0]
            if choice["finish_reason"] == "stop":
                if change == "length":
                    choice["finish_reason"] = "length"
                else:
                    data = json.loads(choice["message"]["content"])
                    if change == "unseen":
                        data["citations"][0]["tool_call_id"] = "call_999"
                    else:
                        data["open_question"] = None
                    choice["message"]["content"] = json.dumps(data)
            return reply

    with closing(Telemetry()) as tel:
        _run(tel, model=Alter())
        grade = tel.evaluate()
        data = tel.snapshot()
    root, models, _ = _analysis(data)
    assert models[-1]["status_code"] == 0
    if change == "wrong":
        assert grade["label"] == "incorrect" and root["status_code"] == 0
        assert evaluation_counts(data) == {**CORRECT, "correct": 0}
        assert data["logs"][-1]["attributes"]["gen_ai.evaluation.score.value"] == 0.0
    else:
        assert grade["status"] == "ineligible"
        assert root["status_code"] == 2
        assert len(root["events"]) == len(data["logs"]) == 4
        assert root["attributes"]["error.type"] == (
            "output_truncated" if change == "length" else "invalid_response"
        )
        assert evaluation_counts(data)["eligible"] == 0


def test_error_reassessment_and_conflict(monkeypatch):
    def broken(_):
        raise RuntimeError("secret error")

    with closing(Telemetry()) as tel:
        _run(tel)
        with monkeypatch.context() as m:
            m.setattr(evaluation, "assess", broken)
            assert tel.evaluate()["status"] == "error"
        data = tel.snapshot()
        assert "secret error" not in json.dumps(data)
        assert evaluation_counts(data) == PENDING
        assert data["spans"][-1]["status_code"] == 2 and _analysis(data)[0]["status_code"] == 0
        log = data["logs"][-1]
        assert (
            log["severity_number"] == 17 and log["attributes"]["error.type"] == "evaluation_error"
        )
        assert not any("score" in key for key in log["attributes"])
        tel.evaluate()
        assert evaluation_counts(tel.snapshot()) == CORRECT
        tel.evaluate()
        assert evaluation_counts(tel.snapshot()) == PENDING


def test_matching_context_source_and_rule_before_counting(exported):
    data = deepcopy(exported)
    data["logs"].append(deepcopy(data["logs"][-1]))
    data["spans"].append(deepcopy(data["spans"][-1]))
    assert evaluation_counts(data) == CORRECT
    data["logs"][-1]["attributes"]["gen_ai.evaluation.score.value"] = 0.0
    assert evaluation_counts(data) == PENDING
    for key in [
        "lab.run_id",
        "lab.eval.model_span_id",
        "lab.source.revision",
        "gen_ai.evaluation.name",
        "gen_ai.evaluation.score.label",
    ]:
        data = deepcopy(exported)
        data["logs"][-1]["attributes"][key] = "other"
        assert evaluation_counts(data) == PENDING
    data = deepcopy(exported)
    data["logs"].pop(2)
    assert evaluation_counts(data) == PENDING
    data = deepcopy(exported)
    data["spans"][-1]["trace_id"] = "f" * 32
    assert evaluation_counts(data) == PENDING


def test_operating_time_omits_user_pause_and_idle_timeout_closes_root():
    now = [0]

    class Timed(MockLLM):
        def complete(self, request, *, timeout):
            now[0] += 2
            return super().complete(request, timeout=timeout)

    with closing(Telemetry()) as tel:
        run = Controller(telemetry=tel, model=Timed(), clock=lambda: now[0])
        run.command("one", "next", 0)
        now[0] += 900
        assert run.status()["stop_reason"] == "idle_timeout"
        root, models, tools = _analysis(tel.snapshot())
        assert (len(models), len(tools)) == (1, 1)
        assert root["attributes"]["lab.active_ms"] == 2000
        assert root["attributes"]["lab.pace"] == "step"
        assert root["attributes"]["error.type"] == "idle_timeout"


def test_unapproved_content_does_not_escape_or_rerun_the_agent():
    class Altered(ToolManager):
        def execute_once(self, name, arguments, *, timeout):
            result = super().execute_once(name, arguments, timeout=timeout)
            if name == "read_spec":
                result["definition"] += " private data"
            return result

    with closing(Telemetry()) as tel:
        run = _run(tel, tools=Altered())
        assert run.status()["phase"] == "completed"
        assert run.status()["retry_count"] == 0 and run.status()["llm_call_count"] == 5
        assert tel.collection_failed and tel.evaluate()["status"] == "pending"
        data = tel.snapshot()
        assert "private data" not in json.dumps(data)
        assert evaluation_counts(data) == PENDING


def test_missing_report_keeps_provisional_denominator(exported):
    data = deepcopy(exported)
    data["logs"].pop(4)
    assert evaluation.assess(data)["status"] == "pending"
    counts = evaluation_counts(data)
    assert counts["eligible"] == 1 and counts["evaluated"] == counts["correct"] == 0
    assert counts["unconfirmed_reports"] == 1
    # One good run plus this gap must not silently become a perfect 1/1.
    normal = evaluation_counts(exported)
    assert counts["eligible"] + normal["eligible"] == 2
    assert normal["unconfirmed_reports"] == 0


def test_identical_report_replay_counts_once(exported):
    data = deepcopy(exported)
    data["logs"].append(deepcopy(data["logs"][4]))
    assert evaluation_counts(data) == evaluation_counts(exported)
    assert evaluation.assess(data)["label"] == "correct"


def test_same_report_key_with_different_body_holds_grade(exported):
    data = deepcopy(exported)
    other = deepcopy(data["logs"][4])
    other["body"]["suggestion_code"] = "other"
    data["logs"].append(other)
    for _ in range(2):
        assert evaluation.assess(data)["status"] == "pending"
        counts = evaluation_counts(data)
        assert counts["eligible"] == 1 and counts["evaluated"] == 0
        assert counts["unconfirmed_reports"] == 1
        data["logs"].reverse()


def test_publish_after_late_report_and_identical_replay():
    with closing(Telemetry()) as tel:
        run = _run(tel)
        state = run.status()
        entries = tel._logs.get_finished_logs()
        tel._logs.clear()
        tel._logs.export(entries[:-1])
        assert tel.evaluate() == {"status": "pending"}
        assert evaluation_counts(tel.snapshot()) == {**PENDING, "unconfirmed_reports": 1}
        tel._logs.export([entries[-1], entries[-1]])
        assert tel.evaluate()["label"] == "correct"
        assert evaluation_counts(tel.snapshot()) == CORRECT
        assert run.status() == state


def test_dropped_telemetry_does_not_trigger_duplicate_calls(monkeypatch):
    with closing(Telemetry()) as tel:

        def drop(*args, **kwargs):
            raise RuntimeError("internal observation failure")

        monkeypatch.setattr(tel._logger, "emit", drop)
        state = _run(tel).status()
        assert state["phase"] == "completed"
        assert (state["llm_call_count"], state["tool_call_count"]) == (5, 4)
        assert tel.evaluate() == {"status": "pending"}
        data = tel.snapshot()
        assert "internal observation failure" not in json.dumps(data)
        assert evaluation_counts(data) == {**PENDING, "unconfirmed_reports": 1}
