"""Offline replay, real isolated test, sanitized SDK/OTLP and mocked HTTPS."""

import json
import os
from unittest.mock import Mock
from uuid import uuid4

import pytest

from agent_lab import autonomous as b
from agent_lab import autonomous_job as job
from agent_lab import openai_live, tools
from agent_lab.autonomous_report import report
from agent_lab.memory import QUESTION, compact
from agent_lab.mock import _call, _reply

SECRET = "private-sentinel"


def final(**fields):
    base = {"cause": "근거 부족", "suggestion": None, "uncertainty": None, "citations": []}
    return _reply("stop", content=compact(base | fields))


def tool(name, **args):
    return _call(1, name, **args)["choices"][0]["message"]["tool_calls"][0]


def scripted(monkeypatch, *responses):
    replies = iter(responses)
    monkeypatch.setattr(b, "mock", lambda request: next(replies))
    return b.measure()


def test_first_request_neutral_and_mock_replay():
    request = b.Memory().request().decode()
    wire = json.loads(request)
    assert wire["messages"][1] == {"role": "user", "content": QUESTION}
    for hint in ["remaining_tools", "read_spec", "E01", "review.py", "30분", "bot", "KPI-001"]:
        assert hint not in request
    assert not wire["store"] and not wire["parallel_tool_calls"]
    assert wire["max_completion_tokens"] == 1024
    result = b.measure()
    state = result["state"]
    assert state["phase"] == "completed" and state["external_requests"] == 0
    assert state["report"]["diagnosis_code"] == "bot_review_included"
    assert state["report"]["suggestion_code"] == "filter_humans_before_min"
    assert state["report"]["open_question"] == "no_human_review"
    spans, logs = result["snapshot"].values()
    assert len(spans) == 12 and len(logs) == 6
    assert all(row["scope_name"] == "agent-lab.autonomous" for row in spans + logs)
    assert {row["trace_id"] for row in spans} == {row["trace_id"] for row in logs}
    chats = [s for s in spans if s["name"].startswith("chat ")]
    assert [s["attributes"]["lab.message_count"] for s in chats] == [2, 4, 6, 8, 10, 12]
    assert [len(s["events"][0]["attributes"]["lab.evidence.ids"]) for s in chats] == [
        0, 0, 1, 2, 3, 4
    ]
    assert logs[0]["body"]["items"] == []
    assert logs[-1]["body"]["model_span_id"] == chats[-1]["span_id"]
    assert logs[-2]["body"]["items"][0]["facts"] == {
        "expected_minutes": 30, "actual_minutes": 3
    }
    assert "사람 리뷰만" not in str(result)


def test_otlp_keeps_nested_provenance_without_raw_report():
    pytest.importorskip("grpc")
    pytest.importorskip("opentelemetry.exporter.otlp.proto.common")
    from agent_lab.otlp import ExportTraceServiceRequest

    traces, raw = [bytes.fromhex(wire) for wire in b.measure(otlp=True)["otlp"]]
    tx = ExportTraceServiceRequest.FromString(traces)
    assert tx.resource_spans[0].scope_spans[0].scope.name == "agent-lab.autonomous"
    assert b"lab.tool.result" in raw and b"review_wait_time.json" in raw
    assert "최솟값을 구한다".encode() not in raw


def test_workspace_search_and_empty_results():
    ws = b.Workspace()
    visible, result = ws.execute(tool("search_text", literal="Bot"), 2, 1)
    assert len(result["items"]) == 2
    assert result["items"][0]["lines"] == [3, 3]
    assert [item["ref"] for item in visible["items"]] == ["E03", "E04"]
    assert "Bot" not in str(result)
    _, many = ws.execute(tool("search_text", literal=" "), 0, 1)
    assert many["truncated"] and len(many["items"]) == 8
    _, empty = ws.execute(tool("search_text", literal=".*"), 0, 1)
    assert empty["outcome"] == "empty"
    for path, start in (("missing.py", 1), ("review.py", 99)):
        _, bad = ws.execute(tool("read_file", path=path, start=start, end=100), 0, 1)
        assert bad["outcome"] == "invalid" and bad["items"] == []


@pytest.mark.parametrize("path", ["/etc/passwd", "../test_review.py", r"..\README.md", ".", "x:y"])
def test_traversal_terminates_without_echo(monkeypatch, path):
    record = scripted(monkeypatch, _call(1, "read_file", path=path, start=None, end=None))
    assert record["state"]["stop_reason"] == "tool_error"
    assert not record["snapshot"]["logs"]
    assert "permission_denied" in str(record)


def test_no_enforced_evidence_or_steps(monkeypatch):
    result = scripted(monkeypatch, final())
    assert result["state"]["report"]["diagnosis_code"] == "insufficient_evidence"
    assert result["state"]["tool_call_count"] == 0
    search = _call(1, "search_text", literal="Bot")
    result = scripted(monkeypatch, search, final(citations=[{"ref": "E01", "lines": [3, 3]}]))
    assert result["state"]["phase"] == "completed"
    assert result["state"]["llm_call_count"] == 2


@pytest.mark.parametrize("response", [
    final(citations=[{"ref": "E99", "lines": None}]),
    final(citations=[{"ref": "E01", "lines": [1, 3]}]),
    final(citations=[{"ref": "E01", "lines": [True, 3]}]),
    final(cause=" "),
    final(cause="x" * 241),
    final(extra=SECRET),
    _reply("stop", content='{"cause":1,"cause":2}'),
    _call(1, "list_files"),
    _call(2, "unregistered"),
])
def test_reject_unseen_or_invalid_responses(monkeypatch, response):
    result = scripted(monkeypatch, _call(1, "search_text", literal="Bot"), response)
    assert result["state"]["stop_reason"] == "invalid_response"
    assert result["state"]["report"] is None and SECRET not in str(result)


def test_no_eleventh_attempt_or_repair(monkeypatch):
    record = scripted(monkeypatch, *[_call(i, "list_files") for i in range(1, 11)])
    assert record["state"]["stop_reason"] == "request_limit"
    assert record["state"]["llm_call_count"] == record["state"]["tool_call_count"] == 10
    record = scripted(monkeypatch, _reply("length", content=SECRET))
    assert record["state"]["stop_reason"] == "output_truncated"
    assert SECRET not in str(record)


@pytest.mark.parametrize("field,value,code,expected", [
    ("cause", "봇의 리뷰를 선택했다", "diagnosis_code", "bot_review_included"),
    ("cause", "Bot 리뷰 포함 여부는 확인하지 못했습니다.", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰 포함은 원인과 무관합니다.", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰를 포함하진 않았습니다.", "diagnosis_code", "other"),
    ("cause", "Bot 리뷰가 포함되었는지 확인이 필요합니다.", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰를 포함하는가?", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰가 포함되는지 확인이 필요하다.", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰가 포함된다는 근거는 없다.", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰 포함", "diagnosis_code", "unknown"),
    ("cause", "Bot 리뷰가 포함되어 3분이 계산됩니다.", "diagnosis_code", "bot_review_included"),
    ("cause", "Bot 리뷰를 제외하지 않고 최솟값을 구한다.", "diagnosis_code", "bot_review_included"),
    ("suggestion", "봇을 제외한 후 최솟값 선택 여부는 미정", "suggestion_code", "unknown"),
    ("cause", "Bot 리뷰를 포함하지 않았다", "diagnosis_code", "other"),
    ("cause", "Bot을 제외하고 사람 리뷰를 선택했다", "diagnosis_code", "other"),
    ("cause", "Bot이 아닌 사람이 선택됐다", "diagnosis_code", "unknown"),
    ("cause", "Bot을 포함했을 가능성이 있다", "diagnosis_code", "unknown"),
    ("cause", "Bot을 포함했지만 원인은 아니다", "diagnosis_code", "unknown"),
    ("suggestion", "봇을 제외한 후 가장 이른 리뷰를 고른다", "suggestion_code", "filter_humans_before_min"),
    ("suggestion", "먼저 최솟값을 고른 다음 Bot이면 무시", "suggestion_code", "other"),
    ("suggestion", "사람 리뷰만 남겨 가장 빠른 리뷰를 선택", "suggestion_code", "filter_humans_before_min"),
    ("suggestion", "사람 리뷰를 제외한 후 min을 실행", "suggestion_code", "other"),
    ("suggestion", "Bot을 제외하지 말고 min을 실행", "suggestion_code", "other"),
    ("uncertainty", "사람 리뷰가 없으면 0분으로 처리한다", "open_question", "other"),
    ("uncertainty", "사람 리뷰가 없을 때는 미정", "open_question", "no_human_review"),
])
def test_conservative_mapping(field, value, code, expected):
    msg = final(**{field: value})["choices"][0]["message"]
    assert report(msg["content"], {})[code] == expected


@pytest.fixture
def fake(monkeypatch, tmp_path):
    path = tmp_path / "event.json"
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(path))
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch")
    monkeypatch.setenv("GITHUB_REPOSITORY", "rby011/tablet-dev")
    monkeypatch.setenv("GITHUB_ACTOR", "rby011")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "1")
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    monkeypatch.setenv("OPENAI_API_KEY", SECRET)
    monkeypatch.setattr(b, "sleep", lambda _: None)
    path.write_text(json.dumps({"inputs": {
        "request_id": str(uuid4()), "mode": "live", "consent": "true",
    }}))
    https = Mock()
    monkeypatch.setattr(openai_live.http.client, "HTTPSConnection", https)
    response = https.return_value.getresponse.return_value
    response.status = 200
    return https, response


def test_job_live_https_retry_sanitized(fake, capsys):
    https, response = fake
    transport = https.return_value

    def reply(limit):
        assert "OPENAI_API_KEY" not in os.environ
        request = transport.request.call_args.args[2]
        assert SECRET.encode() not in request
        return json.dumps({
            **b.mock(request), "model": "gpt-5.4-mini-2026-03-17", "id": SECRET,
            "usage": {"prompt_tokens": 800, "completion_tokens": 20,
                      "prompt_tokens_details": {"cached_tokens": 0}},
        }).encode()

    fail = Mock(status=503)
    response.read.side_effect = reply
    transport.getresponse.side_effect = [fail] + [response] * 6
    assert job.main("live") == 0
    data = capsys.readouterr()
    assert not data.err and SECRET not in data.out and "call_001" not in data.out
    lines = data.out.splitlines()
    raw = "".join(x.split(" ", 2)[2] for x in lines[:-1])
    assert lines[-1] == f"TABLET_END {len(raw)}"
    record = json.loads(raw)
    assert record["state"]["retry_count"] == 1
    assert record["state"]["external_requests"] == transport.request.call_count == 7
    assert transport.request.call_args_list[0].args[2] == transport.request.call_args_list[1].args[2]
    assert record["snapshot"]["spans"][0]["attributes"]["error.type"] == "503"
    assert record["snapshot"]["spans"][1]["attributes"]["gen_ai.usage.input_tokens"] == 800


def test_denied_cases_never_connect(fake, monkeypatch, capsys):
    https, _ = fake
    with pytest.raises(ValueError):
        b.measure(key=SECRET, consent=1)
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    assert job.main("live") == 1
    assert capsys.readouterr().err == "TABLET_ERROR\n"
    https.assert_not_called()


def test_preflight_without_network_and_tamper_failure(fake, monkeypatch, tmp_path, capsys):
    https, _ = fake
    assert job.main("preflight") == 0
    assert capsys.readouterr().out == "PREFLIGHT_OK\n"
    monkeypatch.setattr(tools, "PROJECT", tmp_path)
    with pytest.raises(tools.ToolError):
        b.measure(key=SECRET, consent=True)
    https.assert_not_called()


def test_tool_start_retry_and_multiple_fragments(monkeypatch):
    real = b.Workspace.execute
    attempts = []

    def unstable(self, call, offset, timeout):
        attempts.append((call["id"], offset))
        if len(attempts) == 1:
            raise tools.ToolError("startup_transient")
        return real(self, call, offset, timeout)

    monkeypatch.setattr(b, "sleep", lambda _: None)
    monkeypatch.setattr(b.Workspace, "execute", unstable)
    r = scripted(monkeypatch, _call(1, "search_text", literal="Bot"), final())
    assert attempts == [("call_001", 0), ("call_001", 0)]
    assert r["state"]["retry_count"] == 1 and r["state"]["tool_call_count"] == 2
    assert len(r["snapshot"]["logs"]) == 2
    assert r["snapshot"]["logs"][0]["attributes"]["lab.attempt"] == 2
    assert len(r["snapshot"]["logs"][0]["body"]["items"]) == 2


def test_503_at_limit_does_not_dispatch_eleventh_request(fake):
    https, response = fake
    requests = iter(_call(i, "list_files") for i in range(1, 10))
    response.read.side_effect = lambda limit: json.dumps(next(requests)).encode()
    https.return_value.getresponse.side_effect = [response] * 9 + [Mock(status=503)]
    result = b.measure(key=SECRET, consent=True)
    assert result["state"]["stop_reason"] == "request_limit"
    assert result["state"]["external_requests"] == https.return_value.request.call_count == 10
    assert result["state"]["retry_count"] == 0


def test_over_budget_reply_is_not_adopted(monkeypatch):
    now = [0]
    monkeypatch.setattr(b, "monotonic", lambda: now[0])

    def late(request):
        now[0] = 121
        return final(cause=SECRET)

    monkeypatch.setattr(b, "mock", late)
    record = b.measure()
    assert record["state"]["stop_reason"] == "time_limit"
    assert SECRET not in str(record)
    assert not record["snapshot"]["logs"]


def test_http_error_keeps_usage_absent_and_omits_response_body(fake):
    https, response = fake
    response.status = 401
    result = b.measure(key=SECRET, consent=True)
    assert result["state"]["phase"] == "failed" and result["error"] == "http_error"
    assert SECRET not in str(result)
    assert "gen_ai.usage" not in str(result)
    assert https.return_value.request.call_count == 1
    response.read.assert_not_called()
