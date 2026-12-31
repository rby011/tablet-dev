"""One authenticated, local lab. All admission and command receipts share one lock."""

import re
import secrets
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass, field
from threading import Event, Lock, Thread
from time import monotonic

from .controller import Conflict, Controller
from .facts import FIXTURE, REVISION
from .live_run import OFFER, prepare, valid
from .mock import MockLLM, ServiceUnavailable, _reply
from .telemetry import Telemetry
from .tools import ToolError

SCENARIOS = ("normal", "retry", "cut", "late")
ID = re.compile(r"[a-zA-Z0-9_-]{1,100}")
EXPIRY = 900
CONFIG = {"mode": "mock", "fixture": FIXTURE, "source_revision": REVISION}


class Lesson(MockLLM):
    """Only two fixed faults alter the public model's replies. 'late' affects OTLP only."""

    def __init__(self, scenario):
        self.scenario = scenario
        self.calls = 0

    def complete(self, request, *, timeout):
        self.calls += 1
        if self.scenario == "retry" and self.calls == 3:
            raise ServiceUnavailable
        if self.scenario == "cut" and self.calls == 5:
            return _reply("length", content="{")
        return super().complete(request, timeout=timeout)


def _public(value):
    """Preserve nanoseconds used by the inspector even in a JavaScript client."""
    if isinstance(value, dict):
        return {k: _public(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_public(v) for v in value]
    if isinstance(value, int) and abs(value) >= 2**53:
        return str(value)
    return value


@dataclass
class Run:
    owner: str
    config: dict
    controller: Controller
    telemetry: Telemetry
    finished: float | None = None
    observing: bool = False
    changes: int = 0
    observation: dict = field(
        default_factory=lambda: {"collection": "pending", "evaluation": "pending"}
    )

    def display(self):
        state = self.controller.inspect()
        phase = state["phase"]
        allowed = []
        if phase == "waiting":
            allowed = ["next", "continue", "cancel"]
        elif phase == "running":
            allowed = ["cancel"]
        elif phase in ("completed", "failed") and self.finished is not None and not self.observing:
            allowed = ["reset"]
            if "unconfirmed" in (self.observation["collection"], self.observation["evaluation"]):
                allowed.append("refresh")
        return _public(
            {
                **self.config,
                **state,
                "run_id": self.telemetry.run_id,
                "allowed": allowed,
                "revision": state["revision"] + self.changes,
                "observation": self.observation,
            }
        )


def _valid_id(value):
    return isinstance(value, str) and ID.fullmatch(value)


class Runs:
    def __init__(self, store, *, clock=monotonic, live_key=None):
        self._live_key = live_key
        self.live = dict(OFFER) if live_key else None
        self.store = store
        self.clock = clock
        self.lock = Lock()
        self.starts = {}
        self.runs = {}
        self.current = {}
        self.worker = ThreadPoolExecutor(max_workers=1)
        self.closed = Event()

    def __enter__(self):
        self.timer = Thread(target=self._expire, daemon=True)
        self.timer.start()
        return self

    def __exit__(self, *_):
        with self.lock:
            self.closed.set()
            for run in self.runs.values():
                if run.controller.status()["stop_reason"] is None:
                    try:
                        run.controller.reserve(secrets.token_hex(16), "cancel", 0)
                    except Conflict:
                        pass
        self.timer.join()
        self.worker.shutdown()
        for run in self.runs.values():
            run.telemetry.close()
        self._live_key = None

    def _expire(self):
        while not self.closed.wait(1):
            with self.lock:
                if not self.closed.is_set():
                    self._clean()

    def _clean(self):
        now = self.clock()
        for rid, run in list(self.runs.items()):
            self._settle(run)
            if run.finished is not None and not run.observing and now - run.finished >= EXPIRY:
                run.telemetry.close()
                del self.runs[rid]
                if self.current.get(run.owner) == rid:
                    del self.current[run.owner]
        for key, (_, _, expires, rid) in list(self.starts.items()):
            if (rid and rid not in self.runs) or (not rid and expires <= now):
                del self.starts[key]

    def _settle(self, run):
        if run.finished is None and run.controller.status()["stop_reason"] is not None:
            run.finished = self.clock()
            if not self.closed.is_set():
                self._schedule(run, refresh=False)

    def _schedule(self, run, *, refresh):
        run.observing = True
        run.changes += 1
        self.worker.submit(self._observe, run, refresh)

    def _observe(self, run, refresh):
        def publish(progress):
            with self.lock:
                if run.observation != progress:
                    run.observation = deepcopy(progress)
                    run.changes += 1

        try:
            if refresh:
                self.store.refresh(run.telemetry, publish)
            else:
                self.store.collect(run.telemetry, publish, delay=run.config["scenario"] == "late")
        except Exception:  # noqa: BLE001 - a storage failure never restarts the controller
            publish(
                {"collection": "unconfirmed", "evaluation": "unconfirmed", "missing": ["store"]}
            )
        finally:
            with self.lock:
                run.observing = False
                run.changes += 1

    def _drive(self, run, task):
        task()
        with self.lock:
            self._settle(run)

    def _prepare(self, owner, body):
        if body.get("mode") == "live":
            if not valid(body):
                return 400, {"error": "invalid_configuration"}
            if not self._live_key:
                return 403, {"error": "live_not_authorized"}
            config = dict(body)
        elif (
            set(body) != {"mode", "pace", "scenario"}
            or body["mode"] != "mock"
            or body["pace"] not in ("step", "continuous")
            or body["scenario"] not in SCENARIOS
        ):
            return 400, {"error": "invalid_configuration"}
        else:
            config = {**body, **CONFIG}
        if len(self.starts) >= 256:
            return 429, {"error": "too_many_starts"}
        key = secrets.token_urlsafe(24)
        self.starts[key] = (owner, config, self.clock() + 300, None)
        return 200, {**config, "start_id": key}

    def _start(self, owner, body):
        key = body.get("start_id")
        token = self.starts.get(key) if _valid_id(key) else None
        if not token or token[0] != owner:
            return 410, {"error": "start_expired"}
        _, config, expires, rid = token
        if body != {**config, "start_id": key} or (
            config["mode"] == "live" and body.get("consent") is not True
        ):
            return 409, {"error": "configuration_changed"}
        if rid:
            return 202, {"run_id": rid}
        if any(r.finished is None or r.observing for r in self.runs.values()):
            return 409, {"error": "busy"}
        if len(self.runs) >= 64:
            return 429, {"error": "run_capacity"}
        if config["mode"] == "live":
            try:
                ctl, tel, _ = prepare(config, self._live_key, clock=self.clock)
            except (ValueError, ToolError):
                return 403, {"error": "live_preflight_failed"}
        else:
            tel = Telemetry()
            ctl = Controller(
                model=Lesson(config["scenario"]),
                telemetry=tel,
                clock=self.clock,
                progress_revisions=True,
            )
        run = Run(owner, config, ctl, tel)
        rid = tel.run_id
        self.runs[rid] = run
        self.current[owner] = rid
        self.starts[key] = (owner, config, expires, rid)
        if config["pace"] == "step":
            ctl.open_step()
        else:
            _, task = ctl.reserve(secrets.token_hex(16), "continue", 0)
            self.worker.submit(self._drive, run, task)
        return 202, {"run_id": rid}

    def _command(self, run, body):
        if (
            set(body) != {"command_id", "expected_revision", "action"}
            or not _valid_id(body["command_id"])
            or type(body["expected_revision"]) is not int
            or not 0 <= body["expected_revision"] < 2**53
        ):
            return 400, {"error": "invalid_command"}
        try:
            revision, task = run.controller.reserve(
                body["command_id"], body["action"], body["expected_revision"]
            )
        except Conflict:
            return 409, {"error": "command_conflict", "state": run.display()}
        if task:
            self.worker.submit(self._drive, run, task)
        self._settle(run)
        return 202, {"run_id": run.telemetry.run_id, "revision": revision}

    def request(self, owner, method, path, body):
        with self.lock:
            if self.closed.is_set():
                return 503, {"error": "stopped"}
            self._clean()
            if method == "POST":
                if not isinstance(body, dict):
                    return 400, {"error": "invalid_body"}
                if path == "/starts":
                    return self._prepare(owner, body)
                if path == "/runs":
                    return self._start(owner, body)
            if method == "GET" and path == "/runs/current":
                run = self.runs.get(self.current.get(owner))
                return (200, run.display()) if run else (204, None)
            parts = path.split("/")
            run = self.runs.get(parts[2]) if len(parts) >= 3 and parts[1] == "runs" else None
            if not run or run.owner != owner:
                return 404, {"error": "not_found"}
            if method == "GET" and len(parts) == 3:
                return 200, run.display()
            if method == "POST" and len(parts) == 4:
                if parts[3] == "commands":
                    return self._command(run, body)
                if parts[3] == "refresh" and not body:
                    if "refresh" not in run.display()["allowed"]:
                        return 409, {"error": "not_refreshable"}
                    self._schedule(run, refresh=True)
                    return 202, {"run_id": parts[2]}
            return 404, {"error": "not_found"}
