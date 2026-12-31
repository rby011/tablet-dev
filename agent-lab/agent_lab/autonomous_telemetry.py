"""B-only SDK pipeline. Reuse the existing message, decision and completion signals."""

from uuid import uuid4

from opentelemetry.context import Context
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.sampling import ALWAYS_ON

from .facts import FIXTURE, REVISION
from .telemetry import Telemetry, _emit

AGENT = "autonomous-failure-analyst"
SCOPE = "agent-lab.autonomous"
VERSION = "1.2.0"


class AutonomousTelemetry(Telemetry):
    def __init__(self, mode):
        if mode not in ("mock", "live"):
            raise ValueError
        self.mode = mode
        resource = Resource({"service.name": "agent-lab", "lab.schema.version": VERSION})
        self.traces = TracerProvider(resource=resource, sampler=ALWAYS_ON, shutdown_on_exit=False)
        self.logs = LoggerProvider(resource=resource, shutdown_on_exit=False)
        self._spans = InMemorySpanExporter()
        self._logs = InMemoryLogRecordExporter()
        self.traces.add_span_processor(SimpleSpanProcessor(self._spans))
        self.logs.add_log_record_processor(SimpleLogRecordProcessor(self._logs))
        self._tracer = self.traces.get_tracer(SCOPE, VERSION)
        self._logger = self.logs.get_logger(SCOPE, VERSION)
        self._source = {
            "lab.run_id": uuid4().hex,
            "lab.source.fixture": FIXTURE,
            "lab.source.revision": REVISION,
        }
        self._model_id = self._root = None

    def begin(self):
        if self._root:
            raise ValueError
        self._root = self._tracer.start_span(
            f"invoke_agent {AGENT}",
            context=Context(),
            attributes={
                **self._source,
                "gen_ai.operation.name": "invoke_agent",
                "gen_ai.agent.name": AGENT,
                "lab.mode": self.mode,
                "lab.synthetic": True,
                "lab.pace": "continuous",
                "lab.evaluation.enabled": True,
            },
        )

    def tool(self, number, attempt, name, call_id):
        span = super().tool(number, attempt, name, call_id)
        span.set_attribute("gen_ai.agent.name", AGENT)
        return span

    def end_attempt(self, span, result, error):
        name = span.attributes.get("gen_ai.tool.name")
        if not name or error:
            return super().end_attempt(span, result, error)
        try:
            span.set_attribute("lab.execution_status", "success")
            if name == "run_tests":
                span.set_attribute("lab.test.status", "failed")
            attrs = {
                **self._source,
                "lab.round": span.attributes["lab.round"],
                "lab.attempt": span.attributes["lab.attempt"],
                "gen_ai.tool.name": name,
                "lab.execution_status": "success",
            }
            # Only the projected provenance crosses the SDK boundary.
            _emit(self._logger, span, "lab.tool.result", attrs, result)
        finally:
            span.end()
