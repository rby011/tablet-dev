"""Stage C. One analysis, local SDK exports and independent rule evaluation."""

import json
import re
from time import time_ns
from uuid import uuid4

from opentelemetry.context import Context
from opentelemetry.logs import SeverityNumber
from opentelemetry.trace import StatusCode, format_span_id, set_span_in_context

from .facts import FIXTURE, REVISION, evidence_body
from .signals import VERSION, Signals

AGENT = "test-failure-analyst"
DESIGN = "agent-lab.design"
EVALUATOR = "agent-lab.evaluator"
RULE = "diagnosis_correctness_v1"


def _emit(logger, span, name, attrs, body=None, *, error=False):
    severity = SeverityNumber.ERROR if error else SeverityNumber.INFO
    logger.emit(
        context=set_span_in_context(span, Context()),
        timestamp=time_ns(),
        event_name=name,
        severity_number=severity,
        severity_text=severity.name,
        attributes=attrs,
        body=body,
    )


def _error(span, code):
    span.set_status(StatusCode.ERROR)
    span.set_attribute("error.type", code)


class Telemetry(Signals):
    """Explicit parent contexts survive user pauses and do not inherit ambient traces."""

    def __init__(self, *, evaluation=True):
        super().__init__()
        self._tracer = self.traces.get_tracer(DESIGN, VERSION)
        self._logger = self.logs.get_logger(DESIGN, VERSION)
        self._enabled = evaluation
        self.collection_failed = False
        self._source = {
            "lab.run_id": uuid4().hex,
            "lab.source.fixture": FIXTURE,
            "lab.source.revision": REVISION,
        }
        self._root = None
        self._model_id = None

    @property
    def run_id(self):
        return self._source["lab.run_id"]

    def begin(self, pace):
        if self._root is not None:
            raise ValueError("Telemetry belongs to one run")
        self._root = self._tracer.start_span(
            f"invoke_agent {AGENT}",
            context=Context(),
            attributes={
                **self._source,
                "gen_ai.operation.name": "invoke_agent",
                "gen_ai.agent.name": AGENT,
                "lab.mode": "mock",
                "lab.synthetic": True,
                "lab.pace": pace,
                "lab.evaluation.enabled": self._enabled,
            },
        )

    def model(self, number, attempt, request, included):
        wire = json.loads(request)
        name = wire["model"]
        span = self._tracer.start_span(
            f"chat {name}",
            context=set_span_in_context(self._root, Context()),
            attributes={
                "gen_ai.operation.name": "chat",
                "gen_ai.provider.name": "openai",
                "gen_ai.request.model": name,
                "lab.message_count": len(wire["messages"]),
                "lab.round": number,
                "lab.attempt": attempt,
            },
        )
        self._model_id = format_span_id(span.get_span_context().span_id)
        ids = [item["evidence_id"] for item in included.values()]
        span.add_event("lab.input.ready", {"lab.evidence.ids": ids})
        return span

    def tool(self, number, attempt, name, call_id):
        attrs = {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.agent.name": AGENT,
            "gen_ai.tool.name": name,
            "gen_ai.tool.type": "function",
            "lab.round": number,
            "lab.attempt": attempt,
        }
        # Only the lab's numeric mock identifiers can cross the collection boundary.
        if re.fullmatch(r"call_[0-9]{3}", call_id):
            attrs["gen_ai.tool.call.id"] = call_id
        return self._tracer.start_span(
            f"execute_tool {name}",
            context=set_span_in_context(self._root, Context()),
            attributes=attrs,
        )

    def end_attempt(self, span, result, error, evidence_id=None):
        if span is None:
            return
        try:
            name = span.attributes.get("gen_ai.tool.name")
            if error:
                _error(span, error)
                if name:
                    span.set_attribute("lab.execution_status", "failed")
            elif name:
                span.set_attribute("lab.execution_status", "success")
                if name == "run_test":
                    span.set_attribute("lab.test.status", result["test_status"])
                body = evidence_body(name, result)
                span.set_attribute("lab.evidence.id", evidence_id)
                attrs = {
                    **self._source,
                    "lab.round": span.attributes["lab.round"],
                    "lab.attempt": span.attributes["lab.attempt"],
                    "gen_ai.tool.name": name,
                    "lab.execution_status": "success",
                    "lab.evidence.id": evidence_id,
                }
                _emit(self._logger, span, "lab.evidence", attrs, body)
            else:
                # Transport success and controller acceptance are separate observations.
                choices = result.get("choices") if isinstance(result, dict) else None
                if isinstance(choices, list) and len(choices) == 1 and isinstance(choices[0], dict):
                    reason = choices[0].get("finish_reason")
                    if reason in ("tool_calls", "stop", "length", "content_filter"):
                        span.set_attribute("gen_ai.response.finish_reasons", [reason])
        finally:
            span.end()

    def decision(self, number, attempt, action):
        self._root.add_event(
            "decision", {"lab.round": number, "lab.attempt": attempt, "lab.action": action}
        )

    def finish(self, state, active_ms, report):
        root = self._root
        try:
            root.set_attributes(
                {
                    "lab.phase": state["phase"],
                    "lab.stop_reason": state["stop_reason"],
                    "lab.model_attempts": state["llm_call_count"],
                    "lab.tool_attempts": state["tool_call_count"],
                    "lab.external_requests": state["external_requests"],
                    "lab.retry_count": state["retry_count"],
                    "lab.active_ms": active_ms,
                }
            )
            if state["phase"] == "failed":
                _error(root, state["stop_reason"])
            elif report:
                _emit(
                    self._logger,
                    root,
                    "lab.report",
                    {**self._source, "lab.round": state["round"]},
                    {"model_span_id": self._model_id, **report},
                )
        finally:
            root.end()

    def evaluate(self):
        """Explicit attempt. An incomplete collection has no score or evaluation trace."""
        from .evaluation import analysis_rows, assess

        if self.collection_failed:
            return {"status": "pending"}
        records = self.snapshot()
        start = time_ns()
        try:
            grade = assess(records)
        except Exception:  # noqa: BLE001 - do not expose a grading exception as an agent error
            grade = {"status": "error"}
        if grade["status"] not in ("evaluated", "error"):
            return grade
        reports = [r for r in analysis_rows(records["logs"]) if r["event_name"] == "lab.report"]
        if len(reports) != 1 or not self._enabled:
            return {"status": "pending"}
        report = reports[0]
        attrs = {
            **{key: report["attributes"][key] for key in self._source},
            "lab.eval.model_span_id": report["body"]["model_span_id"],
            "gen_ai.evaluation.name": RULE,
        }
        tracer = self.traces.get_tracer(EVALUATOR, VERSION)
        span = tracer.start_span("lab.evaluate", context=Context(), start_time=start)
        try:
            error = grade["status"] == "error"
            if error:
                _error(span, "evaluation_error")
                attrs["error.type"] = "evaluation_error"
            else:
                attrs["gen_ai.evaluation.score.label"] = grade["label"]
                attrs["gen_ai.evaluation.score.value"] = float(grade["label"] == "correct")
            _emit(
                self.logs.get_logger(EVALUATOR, VERSION),
                span,
                "gen_ai.evaluation.result",
                attrs,
                error=error,
            )
        finally:
            span.end()
        return grade
