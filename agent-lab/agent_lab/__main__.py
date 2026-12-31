"""Exercise the four tools without a model or the recorded tool responses."""

import json
import sys

from .tools import REGISTRY, ToolError, ToolManager


def main() -> int:
    try:
        tools = ToolManager()
        for name, (key, value) in REGISTRY.items():
            result = tools.execute_once(name, {key: value})
            print(json.dumps({"tool": name, "result": result}, ensure_ascii=False))
    except ToolError as error:
        print(json.dumps({"error": error.code}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
