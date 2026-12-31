"""K21 and K22 contributions from one local run. Never count a pending report as wrong."""

from .evaluation import analysis_rows, verified_inputs
from .facts import FIXTURE, REVISION
from .telemetry import EVALUATOR, RULE


def evaluation_counts(records):
    """A completed eligible root expects one report, even if collection is incomplete."""
    counts = {"eligible": 0, "evaluated": 0, "correct": 0, "unconfirmed_reports": 0}
    try:
        spans = analysis_rows(records["spans"])
        (root,) = [s for s in spans if s["parent_span_id"] is None]
        a = root["attributes"]
        if not (
            a["lab.evaluation.enabled"] is True
            and a["lab.source.fixture"] == FIXTURE
            and a["lab.source.revision"] == REVISION
            and a["lab.phase"] == "completed"
            and a["lab.stop_reason"] == "stop"
            and a["gen_ai.operation.name"] == "invoke_agent"
            and root["status_code"] == 0
        ):
            return counts
        counts.update(eligible=1, unconfirmed_reports=1)
        logs = analysis_rows(records["logs"])
        (report,) = [r for r in logs if r["event_name"] == "lab.report"]
        if _key(report) != _key(root) or any(
            report["attributes"][k] != a[k]
            for k in ("lab.run_id", "lab.source.fixture", "lab.source.revision")
        ):
            return counts
        counts["unconfirmed_reports"] = 0
        verified_inputs(root, spans, logs)
        label = _single_verdict(records, root, report)
        if label:
            counts.update(evaluated=1, correct=int(label == "correct"))
    except (KeyError, ValueError, TypeError, AttributeError):
        # Incomplete or conflicting records in a local snapshot.
        pass
    return counts


def _key(row):
    return row["trace_id"], row["span_id"]


def _single_verdict(records, root, report):
    """Same exported item twice counts once. Two distinct successful attempts conflict."""
    spans = {}
    for span in records["spans"]:
        if span["scope_name"] != EVALUATOR or span["name"] != "lab.evaluate":
            continue
        if spans.setdefault(_key(span), span) != span:
            return None
    seen = {}
    labels = []
    for log in records["logs"]:
        if log["scope_name"] != EVALUATOR or log["event_name"] != "gen_ai.evaluation.result":
            continue
        a = log["attributes"]
        if a["gen_ai.evaluation.name"] != RULE:
            continue
        key = _key(log)
        if key in seen:
            if seen[key] != log:
                return None
            continue
        seen[key] = log
        span = spans[key]
        if (
            log["resource"] != root["resource"]
            or span["resource"] != root["resource"]
            or span["scope_version"] != root["scope_version"]
            or log["scope_version"] != root["scope_version"]
            or span["parent_span_id"] is not None
            or key[0] == root["trace_id"]
            or a["lab.eval.model_span_id"] != report["body"]["model_span_id"]
            or any(
                a[k] != root["attributes"][k] or a[k] != report["attributes"][k]
                for k in ("lab.run_id", "lab.source.fixture", "lab.source.revision")
            )
        ):
            return None
        if span["status_code"] == 2 and a.get("error.type") == "evaluation_error":
            continue
        label = a["gen_ai.evaluation.score.label"]
        score = a["gen_ai.evaluation.score.value"]
        if (
            span["status_code"] != 0
            or "error.type" in a
            or log["severity_number"] != 9
            or type(score) is not float
            or score != {"correct": 1.0, "incorrect": 0.0}[label]
        ):
            return None
        labels.append(label)
    return labels[0] if len(labels) == 1 else None
