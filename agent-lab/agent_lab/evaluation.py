"""Grade a single sanitized SDK snapshot. A missing record is not an incorrect answer."""

import json
import re

from .facts import FIXTURE, REVISION
from .memory import SCHEMA

# Fixed public task, independent of the controller's memory and the model's answer.
_EXPECTED = {
    "run_test": ("test_review.py", [24, 24], {"expected_minutes": 30, "actual_minutes": 3}),
    "read_file": (
        "test_review.py",
        [15, 24],
        {"created_at": "10:00", "first_bot_at": "10:03", "first_human_at": "10:30"},
    ),
    "read_spec": ("KPI-001", None, {"first_human_only": True, "exclude_bot": True}),
    "search_code": (
        "review.py",
        [8, 13],
        {"aggregation": "min", "reviewer_filter_before_min": False},
    ),
}


def evidence_shapes():
    """Source, range and fact types for validating the stored public fixture."""
    return {
        tool: (source, lines, {key: type(value).__name__ for key, value in facts.items()})
        for tool, (source, lines, facts) in _EXPECTED.items()
    }


def _require(condition):
    if not condition:
        raise ValueError


def analysis_rows(rows):
    """Collapse exact replays, leaving conflicting copies visible for validation."""
    unique = {}
    for row in rows:
        if row["scope_name"] == "agent-lab.design":
            # Comparing decoded dicts directly would equate True with 1.
            unique.setdefault(json.dumps(row, sort_keys=True, allow_nan=False), row)
    return list(unique.values())


def assess(records: dict) -> dict:
    """Consume only the analysis scope. Re-run on the full snapshot after late arrivals."""
    try:
        spans = analysis_rows(records["spans"])
        logs = analysis_rows(records["logs"])
        (root,) = [s for s in spans if s["parent_span_id"] is None]
        a = root["attributes"]
        if (
            a["lab.phase"] == "failed"
            or a["lab.evaluation.enabled"] is False
            or a["lab.source.fixture"] != FIXTURE
            or a["lab.source.revision"] != REVISION
        ):
            return {"status": "ineligible"}
        _require(a["lab.evaluation.enabled"] is True and a["lab.phase"] == "completed")
        _require(a["lab.stop_reason"] == "stop" and root["status_code"] == 0)
        _require(a["gen_ai.operation.name"] == "invoke_agent" and a["lab.run_id"])
        report, evidence = verified_inputs(root, spans, logs)
        checks = _grade(report, evidence)
    except (KeyError, TypeError, ValueError, AttributeError):
        return {"status": "pending"}
    return {
        "status": "evaluated",
        "label": "correct" if all(checks.values()) else "incorrect",
        "checks": checks,
    }


def verified_inputs(root, spans, logs):
    """Check the single-run observation graph before either grading or counting."""
    resource = root["resource"]
    _require(resource["service.name"] == "agent-lab" and resource["lab.schema.version"] == "1.1.0")
    _require(re.fullmatch("[0-9a-f]{32}", root["trace_id"]) and int(root["trace_id"], 16))
    for row in spans + logs:
        _require(re.fullmatch("[0-9a-f]{16}", row["span_id"]) and int(row["span_id"], 16))
        _require(row["scope_version"] == "1.1.0" and row["resource"] == resource)
        _require(row["trace_id"] == root["trace_id"])
    _require(len({s["span_id"] for s in spans}) == len(spans))
    by_span = {}
    for log in logs:
        for key in ("lab.run_id", "lab.source.fixture", "lab.source.revision"):
            _require(log["attributes"][key] == root["attributes"][key])
        _require(log["span_id"] not in by_span and log["severity_number"] == 9)
        by_span[log["span_id"]] = log
    return _replay(root, spans, by_span)


def _replay(root, spans, by_span):
    """Check one serial decision per round, including any unsuccessful first attempts."""
    attrs = root["attributes"]
    rounds = len(root["events"])
    _require(1 <= rounds <= 10 and len(by_span) == rounds)
    groups = {}
    for child in spans:
        if child is root:
            continue
        _require(child["parent_span_id"] == root["span_id"])
        a = child["attributes"]
        groups.setdefault((a["lab.round"], a["gen_ai.operation.name"]), []).append(child)

    def attempts(number, operation):
        group = sorted(
            groups.pop((number, operation)), key=lambda s: s["attributes"]["lab.attempt"]
        )
        _require(len(group) in (1, 2))
        for i, span in enumerate(group, 1):
            _require(span["attributes"]["lab.attempt"] == i)
            _require(span["status_code"] == (0 if i == len(group) else 2))
        if len(group) == 2:
            failed, retried = (s["attributes"] for s in group)
            if operation == "chat":
                _require(failed["error.type"] == "503")
            else:
                _require(failed["error.type"] == "startup_transient")
                _require(failed["lab.execution_status"] == "failed")
                _require(failed["gen_ai.tool.name"] == retried["gen_ai.tool.name"])
                _require(failed.get("gen_ai.tool.call.id") == retried.get("gen_ai.tool.call.id"))
                _require("lab.evidence.id" not in failed)
        return group

    models = tools = 0
    evidence = {}
    for number, decision in enumerate(root["events"], 1):
        last = number == rounds
        d = decision["attributes"]
        _require(decision["name"] == "decision" and d["lab.round"] == number)
        _require(d["lab.action"] == ("finish" if last else "tool"))
        calls = attempts(number, "chat")
        models += len(calls)
        for model in calls:
            (event,) = model["events"]
            _require(event["name"] == "lab.input.ready")
            _require(event["attributes"]["lab.evidence.ids"] == list(evidence))
            _require(model["attributes"]["lab.message_count"] == 2 * number)
        _require(d["lab.attempt"] == len(calls))
        reasons = calls[-1]["attributes"]["gen_ai.response.finish_reasons"]
        _require(reasons == ["stop" if last else "tool_calls"])
        if not last:
            executions = attempts(number, "execute_tool")
            tools += len(executions)
            tool = executions[-1]
            _add_evidence(tool, by_span[tool["span_id"]], evidence)

    _require(
        not groups and models == attrs["lab.model_attempts"] and tools == attrs["lab.tool_attempts"]
    )
    _require(attrs["lab.retry_count"] == models + tools - (2 * rounds - 1))
    log = by_span[root["span_id"]]
    _require(log["event_name"] == "lab.report" and log["attributes"]["lab.round"] == rounds)
    report = log["body"]
    _require(
        report["model_span_id"] == calls[-1]["span_id"] and report["evaluation_status"] == "pending"
    )
    return report, evidence


def _add_evidence(tool, log, evidence):
    a = tool["attributes"]
    _require(log["event_name"] == "lab.evidence" and a["lab.execution_status"] == "success")
    for key in (
        "lab.round",
        "lab.attempt",
        "gen_ai.tool.name",
        "lab.evidence.id",
        "lab.execution_status",
    ):
        _require(log["attributes"][key] == a[key])
    name, eid = a["gen_ai.tool.name"], a["lab.evidence.id"]
    _require(eid == f"E{len(evidence) + 1:02d}")
    source, lines, facts = _EXPECTED[name]
    body = log["body"]
    _require(body["source_id"] == source and body.get("lines") == lines and eid not in evidence)
    _require(body["facts"].keys() == facts.keys())
    _require(all(type(body["facts"][key]) is type(value) for key, value in facts.items()))
    if name == "run_test":
        _require(a["lab.test.status"] == "failed")
    for previous, previous_body in evidence.values():
        _require(previous != name or previous_body == body)
    evidence[eid] = name, body


def _grade(report, evidence):
    # Only the public JSON schema is shared with response validation. A missing
    # question is a valid omission, whereas malformed fields indicate damaged data.
    for key in ("diagnosis_code", "suggestion_code", "open_question"):
        if key == "open_question" and key not in report:
            continue
        _require(isinstance(report[key], str) and report[key] in SCHEMA["properties"][key]["enum"])
    matched = {name for name, body in evidence.values() if body["facts"] == _EXPECTED[name][2]}
    cited_spec = cited_lines = False
    _require(isinstance(report["cited_sources"], list))
    for citation in report["cited_sources"]:
        name, body = evidence[citation["evidence_id"]]
        if "lines" in citation:
            _require(isinstance(citation["lines"], list))
            start, end = citation["lines"]
            _require(type(start) is int and type(end) is int)
            _require(body["lines"][0] <= start <= end <= body["lines"][1])
            # A single explicit citation must cover the complete cause, not a union.
            if name == "search_code" and start <= 9 and end >= 12:
                cited_lines = True
        if name == "read_spec":
            cited_spec = True
    return {
        "reproduction": {"run_test", "read_file"} <= matched,
        "specification": "read_spec" in matched and cited_spec,
        "cause": (
            "search_code" in matched
            and cited_lines
            and report["diagnosis_code"] == "bot_review_included"
        ),
        "suggestion": report["suggestion_code"] == "filter_humans_before_min",
        "question": report.get("open_question") == "no_human_review",
    }
