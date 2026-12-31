"""Launch the private, local tablet lab. Only the operator's terminal gets the login URL."""

import argparse
import os
import signal
from pathlib import Path

from tablet_store import storage

from agent_lab.tablet_http import server
from agent_lab.tablet_runs import Runs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", type=Path, required=True)
    parser.add_argument("--mongod", type=Path, required=True)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument(
        "--enable-live", action="store_true", help="Offer individually approved paid synthetic runs"
    )
    args = parser.parse_args()
    key = os.environ.pop("OPENAI_API_KEY", "")
    if not args.enable_live:
        key = None
    if args.enable_live and not key:
        parser.error("missing Live credential")
    if not __debug__ or not 0 <= args.port <= 65535:
        parser.error("Use an unoptimized interpreter and a port in 0..65535.")
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        with (
            storage(args.collector.resolve(), args.mongod.resolve()) as store,
            Runs(store, live_key=key) as runs,
            server(runs, args.port) as httpd,
        ):
            print(httpd.login_url, flush=True)
            httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
