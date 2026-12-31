"""The review-wait-v1 tool contract. Only registered, synthetic data is accepted."""

import ast
import hashlib
import json
import os
import stat
import subprocess
from pathlib import Path

from . import _sandbox

PROJECT = Path(__file__).resolve().parents[1] / "fixtures" / "review_wait"
# Pin the exact bytes used for the test, code references and specification.
DIGESTS = {
    "review.py": "5a844a1f71f56c5d45b89c10c8e93cb5c9266c6e601e0e423125d99086f95de3",
    "test_review.py.in": "45d8380398aa9a328980ee74fa32463ac8aae854412b3d49361f5907f98ccd1a",
    "review_wait_time.json": "411c4746749e25bee68716a8f9fd0865735981e4f8266717ad4ccdc659bd03e6",
}
REGISTRY = {
    "run_test": ("test_name", "test_review_wait_time"),
    "read_file": ("path", "test_review.py"),
    "read_spec": ("name", "review_wait_time"),
    "search_code": ("keyword", "def calculate_review_time"),
}


class ToolError(Exception):
    """Only this code may be returned to the controller."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def _snapshot() -> dict[str, bytes]:
    files = {}
    flags = os.O_RDONLY | os.O_NOFOLLOW
    try:
        directory = os.open(PROJECT, flags | os.O_DIRECTORY)
        try:
            for name, expected in DIGESTS.items():
                fd = os.open(name, flags | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, "rb") as source:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise ToolError("permission_denied")
                    data = source.read(8193)
                if len(data) > 8192 or hashlib.sha256(data).hexdigest() != expected:
                    raise ToolError("permission_denied")
                files[name] = data
        finally:
            os.close(directory)
    except OSError:
        raise ToolError("permission_denied") from None
    return files


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _validate(name, arguments):
    if not isinstance(name, str) or name not in REGISTRY:
        raise ToolError("invalid_argument")
    if isinstance(arguments, str):
        if len(arguments) > 1024:
            raise ToolError("invalid_argument")
        try:
            arguments = json.loads(arguments, object_pairs_hook=_unique)
        except (ValueError, RecursionError):
            raise ToolError("invalid_argument") from None
    key, value = REGISTRY[name]
    if type(arguments) is not dict or set(arguments) != {key} or type(arguments[key]) is not str:
        raise ToolError("invalid_argument")
    if arguments[key] != value:
        raise ToolError("permission_denied")


def _function(filename: str, source: bytes, name: str) -> dict:
    text = source.decode("utf-8")
    for node in ast.parse(text).body:
        if isinstance(node, ast.FunctionDef) and node.name == name:
            return {
                "file": filename,
                "start_line": node.lineno,
                "code": ast.get_source_segment(text, node),
            }
    raise ToolError("execution_error")


def _run_test(files: dict[str, bytes], timeout=None) -> dict:
    try:
        opts = {} if timeout is None else {"timeout": timeout}
        raw = _sandbox.run_assertion(files["test_review.py.in"], files["review.py"], **opts)
        values = json.loads(raw)
    except subprocess.TimeoutExpired:
        raise ToolError("timeout") from None
    except (ImportError, OSError, RuntimeError, subprocess.SubprocessError, ValueError):
        raise ToolError("execution_error") from None
    if not (
        isinstance(values, list)
        and len(values) == 3
        and all(type(n) is int and n >= 0 for n in values)
        and values[0] != values[1]
        and values[2] == 24
    ):
        raise ToolError("execution_error")
    actual, expected, line = values
    return {
        "execution_status": "success",
        "test_status": "failed",
        "expected_minutes": expected,
        "actual_minutes": actual,
        "file": "test_review.py",
        "line": line,
    }


class ToolManager:
    """One instance per run. No retries or model calls."""

    def __init__(self):
        self._files = _snapshot()

    def execute_once(self, name: str, arguments: str | dict, *, timeout=None) -> dict:
        _validate(name, arguments)
        if name == "run_test":
            return _run_test(self._files, timeout)
        if name == "read_file":
            return _function(
                "test_review.py", self._files["test_review.py.in"], "test_review_wait_time"
            )
        if name == "read_spec":
            return json.loads(self._files["review_wait_time.json"])
        if name == "search_code":
            return _function("review.py", self._files["review.py"], "calculate_review_time")
        raise ToolError("invalid_argument")
