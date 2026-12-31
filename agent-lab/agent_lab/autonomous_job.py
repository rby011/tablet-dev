"""Fixed B dispatch. An independent workflow with the same one-run consent boundary."""

import os
import sys

from .autonomous import measure
from .tablet_job import _dispatch, _emit


def main(stage):
    key = os.environ.pop("OPENAI_API_KEY", "")
    try:
        request_id, mode = _dispatch()
        if stage == "preflight":
            result = measure()
            state = result["state"]
            if state["external_requests"] or state["phase"] != "completed":
                raise ValueError
            if mode == "live":
                print("PREFLIGHT_OK")
                return 0
        elif stage == "live" and mode == "live" and key:
            result = measure(key=key, consent=True)
        else:
            raise ValueError
        _emit(request_id, mode, result)
        return int(result["state"]["phase"] != "completed")
    except Exception:  # No uncontrolled values in a public log.
        print("TABLET_ERROR", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1] if len(sys.argv) == 2 else ""))
