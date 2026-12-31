"""Virtual, immutable workspace. No model-supplied value reaches the OS."""

import json
import re

from .memory import _unique
from .tools import ToolError, _run_test, _snapshot


def shape(**fields):
    return {
        "type": "object",
        "properties": fields,
        "required": list(fields),
        "additionalProperties": False,
    }


_STRING = {"type": "string"}
_NUMBER = {"type": ["integer", "null"]}
TOOLS = {
    "list_files": ("가상 폴더의 파일 이름을 열거한다.", shape()),
    "read_file": (
        "파일의 원본 행을 읽는다. start와 end는 1부터 시작하며 양 끝을 포함한다. "
        "둘 다 null이면 전체를 읽는다. 최대 40행.",
        shape(path=_STRING, start=_NUMBER, end=_NUMBER),
    ),
    "search_text": (
        "모든 파일에서 한 줄 문자열(1~64자)이 포함된 행을 최대 8개 찾는다.",
        shape(literal=_STRING),
    ),
    "run_tests": ("등록된 테스트를 격리 실행한다.", shape()),
}
DEFINITIONS = [
    {
        "type": "function",
        "function": {"name": name, "description": text, "parameters": params, "strict": True},
    }
    for name, (text, params) in TOOLS.items()
]


class Workspace:
    def __init__(self):
        self.files = _snapshot()
        self.lines = {
            path.removesuffix(".in"): data.decode("utf-8").splitlines()
            for path, data in sorted(self.files.items())
        }

    def test(self, timeout):
        result = _run_test(self.files, timeout=timeout)
        if (result["expected_minutes"], result["actual_minutes"]) != (30, 3):
            raise ToolError("execution_error")
        return result

    def execute(self, call, offset, timeout):
        name = call["function"]["name"]
        try:
            args = json.loads(call["function"]["arguments"], object_pairs_hook=_unique)
        except (ValueError, RecursionError):
            raise ToolError("invalid_argument") from None
        if (
            name not in TOOLS
            or not isinstance(args, dict)
            or args.keys() != TOOLS[name][1]["properties"].keys()
        ):
            raise ToolError("invalid_argument")

        # Construct a fresh public projection alongside the transient model-only view.
        parts = []
        visible = []
        result = {"outcome": "content", "truncated": False, "items": parts}
        response = {"items": visible}

        def add(path, start, end, test=None):
            ref = f"E{offset + len(parts) + 1:02d}"
            facts = {k: test[k] for k in ("expected_minutes", "actual_minutes")} if test else {}
            parts.append({
                "evidence_id": ref,
                "source_id": path,
                "kind": "test" if test else "lines",
                "lines": [start, end],
                "facts": facts,
            })
            view = {"ref": ref, "path": path, "lines": [start, end]}
            if test:
                view.update(test)
            else:
                view["text"] = "\n".join(
                    f"{i} | {self.lines[path][i - 1]}" for i in range(start, end + 1)
                )
            visible.append(view)

        if name == "list_files":
            result["outcome"] = "list"
            response["files"] = list(self.lines)
        elif name == "read_file":
            path, start, end = args["path"], args["start"], args["end"]
            if not isinstance(path, str) or len(path) > 128:
                raise ToolError("invalid_argument")
            if re.search(r"[/\\:\x00-\x1f]|\.\.", path) or path == ".":
                raise ToolError("permission_denied")
            size = len(self.lines.get(path, []))
            if start is None and end is None:
                start, end = 1, size
            if (
                type(start) is not int or type(end) is not int
                or not 1 <= start <= size or end < start
            ):
                result["outcome"] = "invalid"
            else:
                result["truncated"] = min(end, size) > start + 39
                add(path, start, min(end, start + 39, size))
        elif name == "search_text":
            text = args["literal"]
            if not isinstance(text, str) or not 1 <= len(text) <= 64 or not text.isprintable():
                raise ToolError("invalid_argument")
            hits = [
                (path, i) for path, lines in self.lines.items()
                for i, line in enumerate(lines, 1) if text in line
            ]
            if not hits:
                result["outcome"] = "empty"
            result["truncated"] = len(hits) > 8
            for path, i in hits[:8]:
                add(path, i, i)
        else:
            add("test_review.py", 24, 24, self.test(timeout))
        response.update(outcome=result["outcome"], truncated=result["truncated"])
        return response, result
