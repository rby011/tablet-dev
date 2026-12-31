"""One paced Mock or explicitly approved OpenAI run. UI observation never substitutes for a MongoDB receipt."""

import json
import secrets
import subprocess
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from dataclasses import dataclass
from threading import Lock, Thread
from time import sleep

from opentelemetry.trace import format_span_id, format_trace_id

from . import autonomous, tools
from .autonomous_telemetry import AutonomousTelemetry
from .autonomous_tools import Workspace
from .controller import Controller
from .openai_live import OpenAILive
from .signals import _log, _span
from .tablet_runs import _public
from .telemetry import Telemetry


def requires_fixture():
    """Only a container namespace policy may select the pinned test observation."""
    result = subprocess.run(
        [tools._sandbox.BWRAP, "--unshare-user", "--unshare-pid", "--unshare-ipc",
         "--unshare-uts", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib",
         "--symlink", "usr/lib64", "/lib64", "--", "/usr/bin/true"],
        env={"LC_ALL": "C"}, capture_output=True, timeout=5, check=False,
    )
    if result.returncode == 0:
        return False
    reason = result.stderr.lower()
    if any(code in reason for code in (b"operation not permitted", b"permission denied",
                                       b"no permissions", b"unprivileged user namespaces")):
        return True
    raise RuntimeError("sandbox probe failed")


RECEIPT = Path("/opt/tablet-dev/test-receipt.json")


def _recorded_test():
    # Both adapters still verify every fixture digest on construction.
    receipt = json.loads(RECEIPT.read_bytes())
    if receipt != {"digests": tools.DIGESTS, "comparison": [3, 30, 24]}:
        raise tools.ToolError("unverified_test")
    actual, expected, line = receipt["comparison"]
    return {"execution_status": "success", "test_status": "failed",
            "expected_minutes": expected, "actual_minutes": actual, "file": "test_review.py",
            "line": line}


class _GuidedFixture(tools.ToolManager):
    def execute_once(self, name, arguments, *, timeout=None):
        if name == "run_test":
            tools._validate(name, arguments)
            return _recorded_test()
        return super().execute_once(name, arguments, timeout=timeout)


class _SearchFixture(Workspace):
    def test(self, timeout):
        return _recorded_test()


def _ids(span):
    context = span.get_span_context()
    return format_trace_id(context.trace_id), format_span_id(context.span_id)


def _plain(obj):
    # BSON and browsers must see the same exact timestamps and arrays.
    return _public(json.loads(json.dumps(obj, allow_nan=False)))


@dataclass
class _Step:
    row: dict
    spans: tuple
    logs: tuple


class DailyLimit(Exception):
    pass


class Lab:
    """Publish one immutable-at-read view, including in-flight spans. One run at a time."""

    def __init__(self, store, fixture, delay=0.85, *, key=None):
        self._key = key
        self._nonce = secrets.token_hex(16) if key else None
        self.store = store
        self.delay = delay
        self.fixture = fixture
        self.lock = Lock()
        self.state = dict(revision=0, phase="idle", storage="idle", agent=None,
                          run_id=None, trace_id=None, root_id=None, steps=[], error=None,
                          fixture=fixture, mode="mock")

    def snapshot(self):
        with self.lock:
            return deepcopy(self.state)

    def view(self):
        with self.lock:
            return dict(deepcopy(self.state), live_available=bool(self._key), nonce=self._nonce)

    def start(self, agent, *, mode="mock", nonce=None, consent=False):
        if agent not in ("A", "B") or mode not in ("mock", "live"):
            raise ValueError
        with self.lock:
            if self.state["phase"] == "running":
                return None
            if mode == "live":
                if (not self._key or consent is not True or not isinstance(nonce, str)
                        or nonce != self._nonce):
                    raise PermissionError
                self._nonce = secrets.token_hex(16)
                if not self.store.reserve_live():
                    raise DailyLimit
            tel = Telemetry(mode=mode) if agent == "A" else AutonomousTelemetry(mode)
            self.state.update(phase="running", agent=agent, mode=mode, storage="pending", run_id=tel.run_id,
                              revision=self.state["revision"] + 1, trace_id=None,
                              root_id=None, steps=[], error=None)
            try:
                Thread(target=self._run, args=(tel, agent), daemon=True).start()
            except RuntimeError:
                tel.close()
                self.state.update(phase="failed", storage="failed", error="worker_failed")
                raise
            return deepcopy(self.state)

    def update(self, row, **values):
        with self.lock:
            if not row:
                self.state["steps"].append(row)
            row.update(values)
            self.state["revision"] += 1

    def confirm(self, step):
        try:
            self.store.export(step.spans, step.logs)
            status = "verified"
        except Exception:
            status = "failed"
        with self.lock:
            step.row["status"] = status
            if step.row["kind"] == "root":
                for item in self.state["steps"]:
                    if item["kind"] == "decision":
                        item["status"] = status
            self.state["revision"] += 1

    def _execute(self, agent, observer):
        # Gate credentials on a fresh preflight. A denied namespace never
        # causes host execution, even for an approved Live request.
        live = observer.mode == "live"
        client = None
        try:
            if agent == "A":
                manager = _GuidedFixture() if self.fixture else tools.ToolManager()
                if live:
                    proof = manager.execute_once("run_test", dict([tools.REGISTRY["run_test"]]))
                    if (proof["actual_minutes"], proof["expected_minutes"]) != (3, 30):
                        raise ValueError("preflight")
                    client = OpenAILive(self._key, authorize=lambda: ctl.permits_dispatch())
                ctl = Controller(model=client, telemetry=observer, tools=manager)
                ctl.command("one", "continue", 0)
                result = ctl.status()
                observer.evaluate()
                return result
            workspace = _SearchFixture() if self.fixture else Workspace()
            if live:
                workspace.test(5)
                client = autonomous._Provider(self._key, authorize=lambda: run.remaining() > 0)
            run = autonomous._Run(workspace, observer, client)
            return run.run()["state"]
        finally:
            if client:
                client.close()

    def _run(self, tel, agent):
        phase, error = "failed", "agent_failed"
        try:
            with closing(tel), ThreadPoolExecutor(max_workers=1) as pool:
                observer = _Watch(tel, self, pool)
                result = self._execute(agent, observer)
                phase = result["phase"]
                error = None if phase == "completed" else result["stop_reason"]
        except Exception:
            # Never serialize exceptions or unfiltered model/driver payloads.
            pass
        # The executor is drained. Do not allow the next start until persistence finishes.
        done = self.snapshot()
        complete = (any(s["kind"] == "root" for s in done["steps"])
                    and all(s["status"] == "verified" for s in done["steps"])
                    and not tel.collection_failed)
        done.update(phase=phase, error=error, storage="verified" if complete else "failed",
                    revision=done["revision"] + 1)
        try:
            self.store.persist(deepcopy(done))
        except Exception:
            done.update(storage="failed", error=error or "history_failed")
        with self.lock:
            self.state = done


class _Watch:
    """Observe the existing controllers. Avoid network I/O under the controller lock."""

    def __init__(self, tel, lab, pool):
        self.mode = tel.mode
        self.delay = lab.delay if tel.mode == "mock" else 0
        self.tel, self.lab, self.pool = tel, lab, pool
        self.messages, self.evidence = 2, []
        self.round = 0
        self.active = None
        self.offset = (0, 0)
        tel.collection_failed = False

    @property
    def collection_failed(self):
        return self.tel.collection_failed

    @collection_failed.setter
    def collection_failed(self, value):
        self.tel.collection_failed = value

    def begin(self, *args):
        self.tel.begin(*args)
        trace, root = _ids(self.tel._root)
        self.lab.update(self.lab.state, trace_id=trace, root_id=root)

    def _new(self, kind, name, attempt, ids, **values):
        row = dict(kind=kind, round=self.round, attempt=attempt, name=name, trace_id=ids[0],
                   span_id=ids[1], status="running", messages=self.messages,
                   evidence=self.evidence, span=None, logs=[], event=None)
        row.update(values)
        row = _plain(row)
        target = {}
        self.lab.update(target, **row)
        return target

    def model(self, number, attempt, request, included):
        if self.round:
            sleep(self.delay)  # Let learners inspect the preceding tool result.
        self.round = number
        span = self.tel.model(number, attempt, request, included)
        self.messages = span.attributes["lab.message_count"]
        self.evidence = [v["evidence_id"] for v in included.values()]
        self.active = self._new("model", span.attributes["gen_ai.request.model"], attempt, _ids(span))
        sleep(self.delay)  # Intentional Mock response latency, included in its span.
        return span

    def decision(self, number, attempt, action):
        self.tel.decision(number, attempt, action)
        event = self.tel._root.events[-1]
        self._new("decision", action, attempt, _ids(self.tel._root), status="pending",
                  event=dict(name=event.name, time_ns=event.timestamp, attributes=dict(event.attributes)))

    def tool(self, number, attempt, name, call_id):
        sleep(self.delay)  # Between spans, outside both the tool and its I/O timeout.
        span = self.tel.tool(number, attempt, name, call_id)
        if name in ("run_test", "run_tests"):
            span.set_attribute("lab.test.source",
                               "build_pytest" if self.lab.fixture else "isolated_pytest")
        self.active = self._new("tool", name, attempt, _ids(span))
        return span

    def _flush(self, row=None, kind=None):
        spans, logs = self.tel.finished()
        a, b = self.offset
        self.offset = (len(spans), len(logs))
        spans, logs = spans[a:], logs[b:]
        if not spans and not logs and kind == "evaluation":
            return
        (finished,) = spans
        span = _span(finished)
        ids = (span["trace_id"], span["span_id"])
        if row is None:
            row = self._new(kind, span["name"], 1, ids)
        records = [_log(log) for log in logs]
        if ids != (row["trace_id"], row["span_id"]) or any(
            (log["trace_id"], log["span_id"]) != ids for log in records
        ):
            raise RuntimeError("signal identity mismatch")
        self.lab.update(row, status="pending", span=_plain(span), logs=_plain(records))
        self.pool.submit(self.lab.confirm, _Step(row, spans, logs))

    def end_attempt(self, *args):
        self.tel.end_attempt(*args)
        self._flush(self.active)

    def finish(self, state, *args):
        self.tel.finish(state, *args)
        self.messages = state["message_count"]
        self._flush(kind="root")

    def snapshot(self):
        return self.tel.snapshot()

    def evaluate(self):
        self.tel.evaluate()
        self._flush(kind="evaluation")
