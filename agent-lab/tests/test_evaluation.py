"""P11 checks consume SDK exports only. No raw tool or model answers enter assess()."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from agent_lab.controller import Controller
from agent_lab.evaluation import assess
from agent_lab.mock import MockLLM, ServiceUnavailable
from agent_lab.telemetry import Telemetry
from agent_lab.tools import ToolError, ToolManager


def _run(model=None):
    tel = Telemetry()
    try:
        Controller(telemetry=tel, model=model).command("run", "continue", 0)
        return tel.snapshot()
    finally:
        tel.close()


@pytest.fixture(scope="module")
def baseline():
    return _run()


@pytest.fixture
def records(baseline):
    return deepcopy(baseline)


def _log(records, event="lab.report", tool=None):
    return next(
        log
        for log in records["logs"]
        if log["event_name"] == event and log["attributes"].get("gen_ai.tool.name") == tool
    )


def test_complete_snapshot_is_graded_without_mutation(records):
    records["spans"].reverse()
    records["logs"].reverse()
    before = deepcopy(records)
    assert assess(records) == {
        "status": "evaluated",
        "label": "correct",
        "checks": dict.fromkeys(
            ("reproduction", "specification", "cause", "suggestion", "question"), True
        ),
    }
    assert records == before


def test_late_spec_is_pending_and_can_be_reassessed(records):
    delayed = _log(records, "lab.evidence", "read_spec")
    records["logs"].remove(delayed)
    assert assess(records) == {"status": "pending"}
    records["logs"].append(delayed)
    assert assess(records)["label"] == "correct"


@pytest.mark.parametrize("key", ["diagnosis_code", "suggestion_code", "open_question"])
def test_missing_required_codes_or_unknown_values_hold_the_grade(records, key):
    report = _log(records)["body"]
    report[key] = "unknown"
    assert assess(records) == {"status": "pending"}
    del report[key]
    assert assess(records)["status"] == ("evaluated" if key == "open_question" else "pending")


def test_retries_only_follow_registered_transient_errors(monkeypatch):
    class RetryModel(MockLLM):
        failed = False

        def complete(self, request, *, timeout):
            if not self.failed:
                self.failed = True
                raise ServiceUnavailable
            return super().complete(request, timeout=timeout)

    class RetryTool(ToolManager):
        failed = False

        def execute_once(self, **kwargs):
            if not self.failed:
                self.failed = True
                raise ToolError("startup_transient")
            return super().execute_once(**kwargs)

    tel = Telemetry()
    try:
        run = Controller(telemetry=tel, model=RetryModel(), tools=RetryTool())
        monkeypatch.setattr(run._cancel, "wait", lambda _: False)
        run.command("run", "continue", 0)
        assert run.status()["retry_count"] == 2
        records = tel.snapshot()
        assert assess(records)["label"] == "correct"
        for span in records["spans"]:
            if span["status_code"] == 2:
                with monkeypatch.context() as patch:
                    patch.setitem(span["attributes"], "error.type", "timeout")
                    assert assess(records) == {"status": "pending"}
    finally:
        tel.close()


@pytest.mark.parametrize(
    "field, value",
    [
        ("lab.source.revision", "0" * 40),
        ("lab.round", 4),
        ("lab.attempt", 2),
        ("lab.run_id", "other"),
        ("lab.evidence.id", "E01"),
    ],
)
def test_different_or_missing_provenance_is_not_a_wrong_answer(records, field, value):
    _log(records, "lab.evidence", "read_spec")["attributes"][field] = value
    assert assess(records) == {"status": "pending"}


@pytest.mark.parametrize(
    "defect", ["model", "input", "event", "span", "parent", "count", "citation", "trace"]
)
def test_inconsistent_export_is_not_graded(records, defect):
    report = _log(records)["body"]
    model = next(s for s in records["spans"] if s["span_id"] == report["model_span_id"])
    if defect == "model":
        report["model_span_id"] = model["parent_span_id"]
    elif defect == "input":
        model["events"][0]["attributes"]["lab.evidence.ids"].remove("E03")
    elif defect == "event":
        model["events"].clear()
    elif defect == "span":
        records["spans"].remove(model)
    elif defect == "parent":
        model["parent_span_id"] = model["span_id"]
    elif defect == "count":
        next(s for s in records["spans"] if not s["parent_span_id"])["attributes"][
            "lab.model_attempts"
        ] += 1
    elif defect == "citation":
        report["cited_sources"][1]["lines"] = [7, 12]
    elif defect == "trace":
        _log(records)["trace_id"] = "f" * 32
    assert assess(records) == {"status": "pending"}


@pytest.mark.parametrize(
    "ranges,expected",
    [([], False), ([[9, 10]], False), ([[9, 10], [11, 12]], False), ([[8, 13]], True)],
)
def test_one_direct_citation_must_cover_the_whole_cause(records, ranges, expected):
    citations = _log(records)["body"]["cited_sources"]
    ref = citations.pop()["evidence_id"]
    for lines in ranges or [None]:
        citations.append({"evidence_id": ref, **({"lines": lines} if lines else {})})
    assert assess(records)["checks"]["cause"] is expected


@pytest.mark.parametrize(
    "key,failed",
    [
        ("actual_minutes", "reproduction"),
        ("suggestion_code", "suggestion"),
        ("open_question", "question"),
        ("diagnosis_code", "cause"),
    ],
)
def test_incomplete_answer_has_one_specific_miss(records, key, failed):
    if key == "actual_minutes":
        _log(records, "lab.evidence", "run_test")["body"]["facts"][key] += 1
    elif key == "open_question":
        del _log(records)["body"][key]
    else:
        _log(records)["body"][key] = "other"
    result = assess(records)
    assert result["label"] == "incorrect"
    assert [k for k, ok in result["checks"].items() if not ok] == [failed]


@pytest.mark.parametrize(
    "order, label", [([1, 2, 4, 3], "correct"), ([1, 2, 4], "incorrect"), ([], "incorrect")]
)
def test_evidence_is_matched_by_source_even_if_actions_are_reordered_or_skipped(order, label):
    example = Path(__file__).resolve().parents[1] / "examples/review-wait"
    tools = json.loads((example / "llm-memory-requests.json").read_bytes())["turns"]
    answer = json.loads((example / "diagnosis-v1.json").read_bytes())
    if 3 not in order:
        answer["citations"].pop(0)
    if not order:
        answer.update(
            diagnosis_code="insufficient_evidence",
            suggestion_code="request_more_evidence",
            citations=[],
            open_question=None,
        )

    class Script:
        def complete(self, request, *, timeout):
            index = len(json.loads(request)["messages"]) // 2 - 1
            if index < len(order):
                return tools[order[index] - 1]["response_excerpt"]
            msg = {"role": "assistant", "content": json.dumps(answer)}
            return {"choices": [{"finish_reason": "stop", "message": msg}]}

    result = assess(_run(Script()))
    assert result["label"] == label
    assert result["checks"]["specification"] == (3 in order)
