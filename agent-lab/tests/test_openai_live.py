"""Chat contract tests using in-memory connections. No credentials or network are needed."""

import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_lab import openai_live as live
from agent_lab.memory import Memory, compact
from agent_lab.mock import ServiceUnavailable, _call, _insufficient
from agent_lab.tools import REGISTRY

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/review-wait/llm-memory-requests.json"
RESULTS = {
    turn["response_excerpt"]["choices"][0]["message"]["tool_calls"][0]["function"][
        "name"
    ]: json.loads(turn["tool_result_message"]["content"])
    for turn in json.loads(EXAMPLE.read_bytes())["turns"][:4]
}
SECRET = "unit-test-only"


@pytest.fixture(autouse=True)
def connection(monkeypatch):
    factory = Mock()
    monkeypatch.setattr(live.http.client, "HTTPSConnection", factory)
    reply = factory.return_value.getresponse.return_value
    reply.status = 200
    reply.read.return_value = compact(_insufficient()).encode()
    return factory


def model():
    return live.OpenAILive(SECRET, authorize=lambda: True)


def tool_round(factory, adapter, history, index, name):
    key, value = REGISTRY[name]
    choice = _call(index, name, **{key: value})
    tool = choice["choices"][0]["message"]["tool_calls"][0]
    tool["id"] = f"call_fromOpenAI_{index}"
    # Insignificant whitespace in the generated argument string is valid.
    tool["function"]["arguments"] = json.dumps({key: value})
    factory.return_value.getresponse.return_value.read.return_value = compact(choice).encode()
    data = adapter.complete(history.request(), timeout=5)
    assert history.accept(data, {})[0] == "tool"
    history.add_result(RESULTS[name].copy())


def test_different_order_stable_context_and_raw_usage(connection):
    adapter = model()
    history = Memory()
    for index, name in enumerate(["read_spec", "run_test", "search_code", "read_file"], 1):
        tool_round(connection, adapter, history, index, name)
    usage = {
        "prompt_tokens": 2011,
        "completion_tokens": 73,
        "prompt_tokens_details": {"cached_tokens": 1536},
    }
    connection.return_value.getresponse.return_value.read.return_value = compact(
        {
            **_insufficient(),
            "usage": usage,
        }
    ).encode()
    assert adapter.complete(history.request(), timeout=5)["usage"] == usage
    assert adapter.external_requests == 5 and adapter.last_status == 200 and not adapter.last_error
    assert adapter._key is None and not adapter._issued
    assert all(
        call.args == ("api.openai.com",) and call.kwargs == {"timeout": 5}
        for call in connection.call_args_list
    )
    expected = json.loads(history.request())
    expected["messages"][0]["content"] += live._GUIDE
    expected.update(prompt_cache_key=live.CACHE_KEY, max_completion_tokens=1024)
    assert expected["model"] == "gpt-5.4-mini" and expected["store"] is False
    assert expected["parallel_tool_calls"] is False
    for index, call in enumerate(connection.return_value.request.call_args_list, 1):
        method, path, body, headers = call.args
        assert (method, path) == ("POST", "/v1/chat/completions")
        assert headers["Authorization"].split() == ["Bearer", SECRET]
        assert SECRET.encode() not in body
        sent = json.loads(body)
        remaining = set(REGISTRY)
        for offset in range(2, len(sent["messages"]), 2):
            messages = sent["messages"]
            tool = messages[offset + 1]
            result = json.loads(tool["content"])
            meta = result.pop("_lab")
            name = messages[offset]["tool_calls"][0]["function"]["name"]
            remaining.remove(name)
            assert meta["tool_call_id"] == tool["tool_call_id"] and meta["tool"] == name
            assert set(meta["remaining_tools"]) == remaining
            if "code" in result:
                annotated = result["code"].splitlines()
                result["code"] = RESULTS[name]["code"]
                assert annotated == [
                    f"{n} | {line}"
                    for n, line in enumerate(result["code"].splitlines(), result["start_line"])
                ]
            tool["content"] = compact(result)
        assert sent == {**expected, "messages": expected["messages"][: 2 * index]}
    assert connection.return_value.close.call_count == 5


@pytest.mark.parametrize("key", ["", "\nvalue", "a b", None])
def test_key_missing_or_unsafe_rejected(key, connection):
    with pytest.raises(ValueError):
        live.OpenAILive(key, authorize=lambda: True)
    connection.assert_not_called()


@pytest.mark.parametrize("field", ["model", "developer", "tool", "id", "result", "extra", "schema"])
def test_unapproved_history_never_sent(field, connection):
    adapter, history = model(), Memory()
    tool_round(connection, adapter, history, 1, "read_spec")
    wire = json.loads(history.request())
    assistant = wire["messages"][2]
    if field == "model":
        wire["model"] = "unexpected"
    elif field == "developer":
        wire["messages"][0]["content"] += "private"
    elif field == "tool":
        assistant["tool_calls"][0]["function"]["arguments"] = '{"name":"private"}'
    elif field == "id":
        assistant["tool_calls"][0]["id"] = "call_not_issued"
        wire["messages"][3]["tool_call_id"] = "call_not_issued"
    elif field == "result":
        wire["messages"][3]["content"] = compact({**RESULTS["read_spec"], "definition": "private"})
    elif field == "extra":
        wire["messages"][3]["extra"] = "private"
    else:
        wire["response_format"]["json_schema"]["strict"] = False
    with pytest.raises(RuntimeError, match="invalid_request"):
        adapter.complete(compact(wire).encode(), timeout=5)
    assert adapter.external_requests == connection.return_value.request.call_count == 1
    assert adapter.last_status is None


def test_503_has_no_hidden_retry_and_rechecks_consent(connection):
    allow = Mock(side_effect=[True, True, False])
    adapter = live.OpenAILive(SECRET, authorize=allow)
    connection.return_value.getresponse.return_value.status = 503
    with pytest.raises(ServiceUnavailable):
        adapter.complete(Memory().request(), timeout=5)
    assert adapter.external_requests == 1 and adapter.last_status == 503
    with pytest.raises(RuntimeError, match="blocked"):
        adapter.complete(Memory().request(), timeout=5)
    assert adapter.external_requests == connection.return_value.request.call_count == 1
    assert allow.call_count == 3 and adapter._key is None


def test_only_http_503_can_trigger_retry(connection):
    adapter = live.OpenAILive(SECRET, authorize=Mock(side_effect=ServiceUnavailable(SECRET)))
    with pytest.raises(RuntimeError, match="blocked") as exc:
        adapter.complete(Memory().request(), timeout=5)
    assert exc.value.__context__ is None
    assert adapter.external_requests == 0 and adapter.last_status is None
    connection.return_value.request.assert_not_called()


def test_dispatch_limit_even_if_caller_repeatedly_retries(connection):
    adapter = model()
    connection.return_value.getresponse.return_value.status = 503
    for _ in range(10):
        with pytest.raises(ServiceUnavailable):
            adapter.complete(Memory().request(), timeout=5)
    with pytest.raises(RuntimeError, match="blocked"):
        adapter.complete(Memory().request(), timeout=5)
    assert adapter.external_requests == connection.return_value.request.call_count == 10


def test_unusable_call_id_keeps_billed_usage_but_cannot_be_echoed(connection):
    reply = _call(1, "read_spec", name="review_wait_time")
    reply["choices"][0]["message"]["tool_calls"][0]["id"] = "call_untrusted\n"
    reply["usage"] = {"prompt_tokens": 1234}
    connection.return_value.getresponse.return_value.read.return_value = compact(reply).encode()
    adapter = model()
    data = adapter.complete(Memory().request(), timeout=5)
    assert data == {"choices": [], "usage": reply["usage"]}
    assert adapter._key is None and not adapter._issued


@pytest.mark.parametrize("status", [302, 400, 401, 429, 500])
def test_nonretryable_http_status_does_not_expose_body(status, connection):
    response = connection.return_value.getresponse.return_value
    response.status = status
    adapter = model()
    with pytest.raises(RuntimeError, match="http_error"):
        adapter.complete(Memory().request(), timeout=5)
    assert adapter.last_status == status and adapter.external_requests == 1
    response.read.assert_not_called()
    connection.return_value.close.assert_called_once()


@pytest.mark.parametrize("case", ["timeout", "request", "bad_utf8", "over_limit", "duplicate"])
def test_malformed_reply_or_transport_failure_closed(case, connection):
    conn = connection.return_value
    if case == "timeout":
        conn.getresponse.side_effect = TimeoutError(SECRET)
    elif case == "request":
        conn.request.side_effect = OSError(SECRET)
    else:
        conn.getresponse.return_value.read.return_value = {
            "bad_utf8": b"\xff",
            "over_limit": b" " * (live._RESPONSE_LIMIT + 1),
            "duplicate": b'{"choices": [], "choices": []}',
        }[case]
    adapter = model()
    with pytest.raises(TimeoutError if case == "timeout" else RuntimeError) as exc:
        adapter.complete(Memory().request(), timeout=5)
    assert exc.value.__context__ is None and SECRET not in str(exc.value)
    assert adapter.last_error in ("timeout", "transport", "invalid_response")
    assert adapter.external_requests == 1 and adapter._key is None
    conn.close.assert_called_once()


def test_no_dispatch_after_close_or_expired_budget(connection):
    for closed, budget in [(True, 5), (False, 0), (False, 31)]:
        adapter = model()
        if closed:
            adapter.close()
        with pytest.raises(RuntimeError, match="blocked"):
            adapter.complete(Memory().request(), timeout=budget)
        assert adapter.external_requests == 0
    connection.assert_not_called()
