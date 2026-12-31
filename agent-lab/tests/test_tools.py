import json
import shutil
import subprocess
from pathlib import Path

import pytest

from agent_lab import _sandbox, tools

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "review-wait"


def test_tool_results_match_all_four_recorded_messages():
    turns = json.loads((EXAMPLE / "llm-memory-requests.json").read_bytes())["turns"]
    assert len(turns) == 5
    before = {f.name: f.read_bytes() for f in tools.PROJECT.iterdir() if f.is_file()}
    manager = tools.ToolManager()
    seen = []
    for turn in turns[:4]:
        (call,) = turn["response_excerpt"]["choices"][0]["message"]["tool_calls"]
        function = call["function"]
        result = manager.execute_once(function["name"], function["arguments"])
        seen.append(function["name"])
        assert turn["tool_result_message"] == {
            "role": "tool",
            "tool_call_id": call["id"],
            "content": json.dumps(result, ensure_ascii=False, separators=(",", ":")),
        }
    assert seen == ["run_test", "read_file", "read_spec", "search_code"]
    assert before == {f.name: f.read_bytes() for f in tools.PROJECT.iterdir() if f.is_file()}


@pytest.mark.parametrize(
    ("name", "args", "code"),
    [
        ("unknown", {}, "invalid_argument"),
        ("read_file", {}, "invalid_argument"),
        ("read_file", {"path": None}, "invalid_argument"),
        ("read_file", {"path": "test_review.py", "line": 24}, "invalid_argument"),
        ("read_file", '{"path":"bad","path":"test_review.py"}', "invalid_argument"),
        ("read_spec", "[", "invalid_argument"),
        ("read_spec", "[]", "invalid_argument"),
        ("read_spec", " " * 1025, "invalid_argument"),
        ("read_file", {"path": "../test_review.py"}, "permission_denied"),
        ("read_file", {"path": "/tmp/test_review.py"}, "permission_denied"),
        ("read_spec", {"name": "other"}, "permission_denied"),
        ("search_code", {"keyword": ".*"}, "permission_denied"),
        ("run_test", {"test_name": "test_review_wait_time -k other"}, "permission_denied"),
    ],
)
def test_rejects_unregistered_inputs_before_dispatch(name, args, code, monkeypatch):
    monkeypatch.setattr(_sandbox, "run_assertion", lambda *_: pytest.fail("unexpected dispatch"))
    with pytest.raises(tools.ToolError) as error:
        tools.ToolManager().execute_once(name, args)
    assert str(error.value) == code


@pytest.mark.parametrize("change", ["changed", "missing", "link", "oversize"])
def test_unverified_fixture_is_never_executed(tmp_path, monkeypatch, change):
    project = shutil.copytree(tools.PROJECT, tmp_path / "project")
    monkeypatch.setattr(tools, "PROJECT", project)
    file = project / "review.py"
    original = file.read_bytes()
    file.unlink()
    if change == "link":
        copy = tmp_path / "other"
        copy.write_bytes(original)
        file.symlink_to(copy)
    elif change != "missing":
        file.write_bytes(original + b" " if change == "changed" else b"x" * 8193)
    with pytest.raises(tools.ToolError, match="^permission_denied$"):
        tools.ToolManager()


def test_manager_uses_one_immutable_input_snapshot(tmp_path, monkeypatch):
    project = shutil.copytree(tools.PROJECT, tmp_path / "project")
    monkeypatch.setattr(tools, "PROJECT", project)
    manager = tools.ToolManager()
    (project / "review.py").unlink()
    result = manager.execute_once("search_code", {"keyword": "def calculate_review_time"})
    assert result["start_line"] == 8 and "min(" in result["code"]


@pytest.mark.parametrize("bad", [b"oops", b"[3,30,1]", b"[true,30,24]", b"[30,30,24]"])
def test_rejects_bad_worker_output(monkeypatch, bad):
    monkeypatch.setattr(_sandbox, "run_assertion", lambda *_: bad)
    with pytest.raises(tools.ToolError, match="^execution_error$"):
        tools.ToolManager().execute_once("run_test", {"test_name": "test_review_wait_time"})


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (FileNotFoundError("private details"), "execution_error"),
        (subprocess.TimeoutExpired("private details", 5), "timeout"),
        (subprocess.CalledProcessError(1, "private details"), "execution_error"),
    ],
)
def test_does_not_retry_or_leak_worker_errors(monkeypatch, error, code):
    attempts = []

    def fail(*args):
        attempts.append(1)
        raise error

    monkeypatch.setattr(_sandbox, "run_assertion", fail)
    with pytest.raises(tools.ToolError) as caught:
        tools.ToolManager().execute_once("run_test", {"test_name": "test_review_wait_time"})
    assert attempts == [1] and str(caught.value) == code
