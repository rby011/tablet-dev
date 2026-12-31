"""Integration tests use the same isolated child as the lab."""

import json
import subprocess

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
