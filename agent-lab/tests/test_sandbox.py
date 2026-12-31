"""Integration tests use the same isolated child as the lab."""

import json
import os
import select
import subprocess
from contextlib import ExitStack

import pytest

from agent_lab import _sandbox, tools


def test_assertion_values_come_from_pytest():
    source = (tools.PROJECT / "test_review.py.in").read_bytes()
    implementation = (tools.PROJECT / "review.py").read_bytes()
    raw = _sandbox.run_assertion(source.replace(b"== 30", b"== 31"), implementation)
    assert json.loads(raw) == [3, 31, 24]


@pytest.mark.parametrize(
    "source",
    [
        b"def test_review_wait_time():\n    pass",
        b"def test_review_wait_time():\n    raise RuntimeError('not an assertion')",
        b"this is not valid python",
    ],
)
def test_unexpected_test_outcomes_have_no_report(source):
    with pytest.raises(subprocess.CalledProcessError):
        _sandbox.run_assertion(source, b"")


def test_process_boundaries(tmp_path, monkeypatch):
    # Replace the trusted observer only in this integration test.
    probe = tmp_path / "probe.py"
    probe.write_text(
        """
import errno, os, socket
from pathlib import Path
assert 'LAB_ENV_PROBE' not in os.environ
assert not Path('/project/hidden').exists()
assert not Path('/bin/sh').exists()
assert not Path('/proc').exists()
assert not Path(HOST_SENTINEL).exists()
assert Path('review.py').read_text() == 'fixture'
try:
    Path('review.py').write_text('change')
except OSError as exc:
    assert exc.errno == errno.EROFS
else:
    raise AssertionError('writable fixture')
for operation in (socket.socket, socket.socketpair, os.fork):
    try:
        operation()
    except PermissionError:
        pass
    else:
        raise AssertionError('unexpected permission')
Path('/tmp/private').write_text('ok')
print('isolated')
""".replace("HOST_SENTINEL", repr(str(probe))),
        encoding="utf-8",
    )
    monkeypatch.setenv("LAB_ENV_PROBE", "should-stay-outside")
    monkeypatch.setattr(_sandbox, "WORKER", probe)
    assert _sandbox.run_assertion(b"", b"fixture").strip() == b"isolated"


def test_timeout_stops_real_sandbox_and_worker(tmp_path, monkeypatch):
    # Sleep long enough to hit the deadline without spinning a CPU or hanging CI.
    worker = tmp_path / "slow_worker.py"
    worker.write_text("import time\nprint('started', flush=True)\ntime.sleep(20)\n")
    monkeypatch.setattr(_sandbox, "WORKER", worker)
    monkeypatch.setattr(_sandbox, "TIMEOUT", 1)
    popen = subprocess.Popen
    launches = []

    with ExitStack() as resources:

        def observe(*args, **kwargs):
            process = popen(*args, **kwargs)
            if isinstance(process.args, list) and process.args[0] == _sandbox.BWRAP:
                # Keep a read end to detect a surviving descendant after run() returns.
                fd = os.dup(process.stdout.fileno())
                resources.callback(os.close, fd)
                launches.append((process, fd))
            return process

        monkeypatch.setattr(_sandbox.subprocess, "Popen", observe)
        with pytest.raises(tools.ToolError, match="^timeout$") as error:
            tools.ToolManager().execute_once("run_test", {"test_name": "test_review_wait_time"})
        assert isinstance(error.value.__context__, subprocess.TimeoutExpired)
        assert error.value.__context__.stdout == b"started\n"
        ((process, fd),) = launches
        assert process.poll() is not None
        poll = select.poll()
        poll.register(fd, select.POLLHUP)
        assert poll.poll(1000) == [(fd, select.POLLHUP)]


def test_missing_isolation_does_not_run_the_test_on_host(tmp_path, monkeypatch):
    monkeypatch.setattr(_sandbox, "BWRAP", str(tmp_path / "missing-bwrap"))
    with pytest.raises(tools.ToolError, match="^execution_error$") as error:
        tools.ToolManager().execute_once("run_test", {"test_name": "test_review_wait_time"})
    assert isinstance(error.value.__context__, FileNotFoundError)
