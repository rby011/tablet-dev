"""Execute the local Collector, MongoDB and the instrumented Mock, then stop both services."""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import verify as legacy
import yaml
from mongo_run import definitions, normal


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", required=True, type=Path)
    parser.add_argument("--mongod", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--suite", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Run without -O to keep verification enabled")
    binary = args.collector.resolve()
    modules = yaml.safe_load(subprocess.check_output([binary, "components"]))
    (exporter,) = modules["exporters"]
    assert exporter["name"] == "mongodb" and "cd49e94cdffd" in exporter["module"]
    defs = definitions()
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        with legacy.database(args.mongod.resolve(), work) as (client, port):
            db = client.agent_lab_d
            with legacy.collector(binary, work, db, port) as channel:
                legacy.check_indices(db)
                legacy.install_views(db, defs)
                data, wire, original = normal(db, channel, defs)
                data["versions"] = {
                    "collector": modules["buildinfo"]["version"],
                    "mongodb": client.server_info()["version"],
                }
                print("PASS SDK -> OTLP/gRPC -> MongoDB", data["bytes"], data["kpis"]["counts"])
                if args.suite:
                    from stage_d_cases import exercise

                    exercise(client, work, binary, port, db, channel, defs, data, wire, original)
    with args.out.open("x", encoding="utf-8") as out:
        json.dump(data, out, indent=2, ensure_ascii=False, allow_nan=False)
        out.write("\n")


if __name__ == "__main__":
    main()
