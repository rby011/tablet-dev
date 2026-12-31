"""Single-run, synchronous agent controller. No I/O while holding the control lock."""

import json
from copy import deepcopy
from threading import Event, Lock
from time import monotonic

from .memory import Memory, StopRun, validate_result
from .mock import MockLLM, ServiceUnavailable
from .tools import ToolError, ToolManager


class Conflict(Exception):
    """A stale, conflicting or inapplicable local command."""


class Controller:
    def __init__(
        self,
        *,
        model=None,
        tools=None,
        trace=False,
        clock=monotonic,
        telemetry=None,
        progress_revisions=False,
    ):
        self._model = model if model is not None else MockLLM()
        self._tools = tools if tools is not None else ToolManager()
        self._clock = clock
        self._telemetry = telemetry
        self._live = getattr(telemetry, "mode", None) == "live"
        if trace and (self._live or hasattr(self._model, "external_requests")):
            raise ValueError("Live cannot record conversations")
        self._started = False
        self._lock = Lock()
        self._cancel = Event()
        self._commands = {}
        self._memory = Memory()
        self._phase = "waiting"
        self._reason = None
        self._revision = 0
        # A concurrent reader may observe an in-flight round and a completed SDK
        # attempt before adoption. The synchronous CLI keeps its original receipts.
        self._progress_revisions = progress_revisions
        self._idle_since = clock()
        self._remaining = 120.0
        self._round = self._models = self._tools_run = self._retries = 0
        self._attempt_number = 0
        self._message_count = 2
        self._report = None
        # Explicit educational capture of the synthetic case, disabled by default.
        self.trace = [] if trace else None

    def _observe(self, method, *args):
        """Local hooks only. A dropped observation must never trigger another model call."""
        if self._telemetry is not None:
            try:
                return getattr(self._telemetry, method)(*args)
            except Exception:  # noqa: BLE001 - an observer cannot decide the agent's outcome
                self._telemetry.collection_failed = True

    def _begin(self, action):
        if not self._started:
            self._started = True
            self._observe("begin", "continuous" if action == "continue" else "step")

    def _state(self):
        return {
            "phase": self._phase,
            "stop_reason": self._reason,
            "revision": self._revision,
            "round": self._round,
            "llm_call_count": self._models,
            "tool_call_count": self._tools_run,
            "external_requests": getattr(self._model, "external_requests", 0),
            "retry_count": self._retries,
            "message_count": self._message_count,
            "pending_tool_call_id": self._memory.pending
            if self._memory and not self._live
            else None,
        }

    def _finish(self, reason, report=None):
        self._begin("cancel")
        left = self._remaining if self._phase == "waiting" else self._deadline - self._clock()
        self._reason = reason
        self._remaining = max(0, left)
        self._phase = "completed" if reason == "stop" else "failed"
        self._report = report
        self._memory = None
        if self._live and hasattr(self._model, "close"):
            self._model.close()
        self._revision += 1
        self._observe("finish", self._state(), max(0, int((120 - left) * 1000)), report)

    def _expire_wait(self):
        if self._phase == "waiting" and self._clock() - self._idle_since >= 900:
            self._finish("idle_timeout")

    def status(self):
        with self._lock:
            self._expire_wait()
            return {**self._state(), "report": deepcopy(self._report)}

    def command(self, command_id: str, action: str, revision: int) -> int:
        """A receipt identifies acceptance, not completion. Replays never advance a run."""
        receipt, task = self.reserve(command_id, action, revision)
        if task:
            task()
        return receipt

    def open_step(self):
        """Include the first wait in the tablet's root duration, outside the active budget."""
        with self._lock:
            self._begin("next")

    def inspect(self):
        """A consistent, public snapshot. Never return the conversation or a raw tool result."""
        with self._lock:
            self._expire_wait()
            now = self._clock()
            active = self._remaining
            if self._phase in ("running", "stopping"):
                active = self._deadline - now
            return {
                **self._state(),
                "report": deepcopy(self._report),
                "attempt": self._attempt_number,
                "memory": self._memory.outline() if self._memory else None,
                "remaining_ms": max(0, int(active * 1000)),
                "idle_ms": max(0, int((900 + self._idle_since - now) * 1000))
                if self._phase == "waiting"
                else None,
                "signals": self._observe("snapshot") or {"spans": [], "logs": []},
            }

    def reserve(self, command_id: str, action: str, revision: int):
        """Atomically accept a command. Only a first dispatch returns work to schedule."""
        with self._lock:
            self._expire_wait()
            if (
                not isinstance(command_id, str)
                or not command_id.strip()
                or type(revision) is not int
                or action not in ("next", "continue", "cancel")
            ):
                raise Conflict
            if command_id in self._commands:
                previous, version, receipt = self._commands[command_id]
                if (action, revision) != (previous, version):
                    raise Conflict
                return receipt, None
            if action == "cancel":
                if self._reason is not None:
                    raise Conflict
                self._cancel.set()
                if self._phase == "waiting":
                    self._finish("user_cancelled")
                elif self._phase == "running":
                    self._phase = "stopping"
                    self._revision += 1
            else:
                if self._phase != "waiting" or revision != self._revision:
                    raise Conflict
                self._begin(action)
                self._phase = "running"
                self._revision += 1
                self._deadline = self._clock() + self._remaining
            receipt = self._revision
            self._commands[command_id] = (action, revision, receipt)
        if action == "cancel":
            return receipt, None
        return receipt, lambda: self._drive(single=action == "next")

    def _check(self):
        if self._cancel.is_set():
            raise StopRun("user_cancelled")
        remaining = self._deadline - self._clock()
        if remaining <= 0:
            raise StopRun("deadline_exceeded")
        return remaining

    def permits_dispatch(self):
        with self._lock:
            return (
                self._phase == "running"
                and not self._cancel.is_set()
                and self._clock() < self._deadline
                and self._models <= 10
            )

    def _budget(self):
        if self._models >= min(10, getattr(self._model, "max_requests", 10)):
            raise StopRun("request_limit")

    def _drive(self, single):
        turn = None
        try:
            while True:
                # A cancellation before the next dispatch must not edit the previous snapshot.
                turn = None
                stage_error = "model_error"
                with self._lock:
                    self._check()
                    self._budget()
                    self._round += 1
                    if self._progress_revisions:
                        self._revision += 1
                    request = self._memory.request()
                    included = self._memory.included(request)
                    turn = {"round": self._round, "attempts": []}
                    if self.trace is not None:
                        self.trace.append(turn)
                        turn["request"] = json.loads(request)
                        turn["request_bytes"] = len(request)
                        turn["input_evidence"] = deepcopy(included)
                reply = self._attempt(turn, request=request, included=included)
                with self._lock:
                    self._check()
                    action, value = self._memory.accept(reply, included)
                    self._observe("decision", self._round, turn["attempts"][-1]["attempt"], action)
                    self._message_count += 1
                    self._revision += 1
                    if self.trace is not None:
                        turn["response"] = deepcopy(reply)
                        turn["after_assistant"] = self._state()
                    if action == "finish":
                        self._check()
                        self._capture(turn)
                        self._finish("stop", value)
                        if self.trace is not None:
                            turn["state_after"] = self._state()
                        return
                stage_error = "tool_error"
                result = self._attempt(turn, function=value)
                with self._lock:
                    self._check()
                    self._memory.add_result(result)
                    self._message_count += 1
                    self._revision += 1
                    self._capture(turn)
                    self._check()
                    self._budget()
                    if single:
                        self._remaining = self._check()
                        self._idle_since = self._clock()
                        self._phase = "waiting"
                        self._revision += 1
                    if self.trace is not None:
                        turn["state_after"] = self._state()
                    if single:
                        return
        except StopRun as failure:
            reason = str(failure)
        except Exception:  # noqa: BLE001 - close the run even on an unexpected parsing failure
            reason = stage_error
        with self._lock:
            self._finish("user_cancelled" if self._cancel.is_set() else reason)
            if self.trace is not None and turn is not None:
                turn["state_after"] = self._state()

    def _capture(self, turn):
        if self.trace is not None:
            turn["memory_after"] = deepcopy(self._memory.messages)
            turn["evidence_after"] = {
                key: deepcopy(item["reference"]) for key, item in self._memory.evidence.items()
            }

    def _attempt(self, turn, *, request=None, included=None, function=None):
        model = request is not None
        for attempt in (1, 2):
            with self._lock:
                timeout = min(30 if model else 5, self._check())
                if model:
                    self._budget()
                    self._models += 1
                else:
                    self._tools_run += 1
                if attempt == 2:
                    self._retries += 1
                record = {"kind": "model" if model else "tool", "attempt": attempt}
                self._attempt_number = attempt
                self._revision += 1
                turn["attempts"].append(record)
                started = self._clock()
            error = result = None
            if model:
                span = self._observe("model", self._round, attempt, request, included)
            else:
                span = self._observe(
                    "tool", self._round, attempt, function["name"], self._memory.pending
                )
            try:
                if model:
                    result = self._model.complete(request, timeout=timeout)
                else:
                    result = self._tools.execute_once(**function, timeout=timeout)
                    validate_result(function["name"], result)
            except ServiceUnavailable:
                error = "503"
            except ToolError as exc:
                error = (
                    exc.code
                    if exc.code
                    in ("timeout", "invalid_argument", "permission_denied", "startup_transient")
                    else "execution_error"
                )
            except TimeoutError:
                error = "timeout"
            except Exception:  # noqa: BLE001 - isolate adapter exceptions and omit private details
                error = "execution_error"
            with self._lock:
                if self._clock() - started >= timeout:
                    error = "timeout"
                eid = None if model or error else self._memory.next_evidence_id
                self._observe("end_attempt", span, result, error, eid)
                if self._progress_revisions:
                    self._revision += 1
                if error is None:
                    record["status"] = "success"
                    self._check()
                    return result
                record.update(status="failed", error=error)
                self._check()
                transient = error == ("503" if model else "startup_transient")
                if not transient or attempt == 2:
                    if not model:
                        self._memory.add_result({"error": error}, failed=True)
                        self._message_count += 1
                        self._capture(turn)
                    raise StopRun("model_error" if model else "tool_error")
                if model:
                    self._budget()
                delay = min(1.0, self._check())
            self._cancel.wait(delay)
