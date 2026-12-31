"""Stage E integration tests with real SDK signals, a local Collector and MongoDB."""

import argparse
import json
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from mongo_run import readback
from stage_d_cases import Scenario, records, traces
from tablet_store import storage

from agent_lab.controller import Controller
from agent_lab.otlp import send
from agent_lab.telemetry import Telemetry


def refresh(store, tel):
    responses = []
    with patch("tablet_store.send") as export, patch.object(tel, "evaluate") as grade:
        store.refresh(tel, responses.append)
        export.assert_not_called()
        grade.assert_not_called()
    (response,) = responses
    return response


def delayed(store):
    with closing(Telemetry()) as tel:
        Controller(telemetry=tel).command("go", "continue", 0)
        seen = []
        with patch("tablet_store.send", wraps=send) as export:
            store.collect(tel, seen.append, delay=True)
        initial, late, before, after = seen
        assert initial["collection"] == "pending" and initial["kpis"] is None
        assert late["missing"] == ["E03"] and late["kpis"]["log_link_pct"] == 80
        assert late["kpis"]["missing_input_links"] == 2 and not late["kpis"]["ready"]
        assert before["stored"] == {"spans": 10, "events": 10, "logs": 5}
        assert before["evaluation"] == "pending" and before["kpis"]["counts"]["evaluated"] == 0
        assert after["stored"] == {"spans": 11, "events": 10, "logs": 6}
        assert after["evaluation"] == "correct" and all(after["checks"].values())
        assert after == refresh(store, tel)
        batches = [call.args[1] for call in export.call_args_list]
        assert [
            len(f(b))
            for f, b in zip([traces, records, records, traces, records], batches, strict=True)
        ] == [10, 4, 1, 1, 1]
        assert traces(batches[3])[0].name == "lab.evaluate"
        assert records(batches[4])[0].event_name == "gen_ai.evaluation.result"
    print("PASS delayed E03, readback before scoring, isolated evaluation export")


def outcomes(store):
    for scenario, expected in [
        ("retry", "correct"),
        ("cut", "ineligible"),
        ("cancel", "ineligible"),
        ("abstain", "incorrect"),
        ("error", "error"),
    ]:
        with closing(Telemetry()) as tel:
            agent = Controller(model=Scenario(scenario), telemetry=tel)
            agent.command("go", "cancel" if scenario == "cancel" else "continue", 0)
            seen = []
            if scenario == "error":
                with patch("agent_lab.evaluation.assess", side_effect=ValueError("private")):
                    store.collect(tel, seen.append)
            else:
                store.collect(tel, seen.append)
            final = seen[-1]
            assert final["collection"] == "confirmed" and final["evaluation"] == expected
            assert final["kpis"]["counts"]["evaluated"] == int(expected in ("correct", "incorrect"))
            assert final["kpis"]["run_id"] == tel.run_id and "private" not in json.dumps(seen)
            assert final == refresh(store, tel)
    print("PASS 503 retry, truncation, cancellation, abstention, evaluator failure and refresh")


def faults(store):
    def corrupt(*args):
        copy = readback(*args)
        copy["logs"][0]["body"]["diagnosis_code"] = "private"
        return copy

    with closing(Telemetry()) as tel:
        Controller(model=Scenario("abstain"), telemetry=tel).command("go", "continue", 0)
        seen = []
        with (
            patch("tablet_store.readback", side_effect=corrupt),
            patch("tablet_store.WINDOW", 1),
            patch.object(tel, "evaluate") as grade,
        ):
            store.collect(tel, seen.append)
            grade.assert_not_called()
        assert seen[-1]["collection"] == "unconfirmed" and "private" not in json.dumps(seen)
        assert refresh(store, tel)["evaluation"] == "unconfirmed"

    def lost_ack(channel, message, **options):
        send(channel, message, **options)
        if (
            hasattr(message, "resource_logs")
            and records(message)[0].event_name == "gen_ai.evaluation.result"
        ):
            raise RuntimeError("private")

    with closing(Telemetry()) as tel:
        Controller(model=Scenario("abstain"), telemetry=tel).command("go", "continue", 0)
        seen = []
        with patch("tablet_store.send", side_effect=lost_ack):
            store.collect(tel, seen.append)
        assert seen[-1]["collection"] == "unconfirmed" and "private" not in json.dumps(seen)
        assert refresh(store, tel)["evaluation"] == "incorrect"
    print("PASS mismatched readback, absent confirmation, recovery without export or evaluation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", required=True, type=Path)
    parser.add_argument("--mongod", required=True, type=Path)
    args = parser.parse_args()
    with storage(args.collector, args.mongod) as store:
        delayed(store)
        outcomes(store)
        faults(store)
