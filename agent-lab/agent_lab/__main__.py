"""Exercise the four tools without a model or the recorded tool responses."""

import argparse
import json
import sys

from .tools import REGISTRY, ToolError, ToolManager


def show_tools() -> int:
    try:
        tools = ToolManager()
        for name, (key, value) in REGISTRY.items():
            result = tools.execute_once(name, {key: value})
            print(json.dumps({"tool": name, "result": result}, ensure_ascii=False))
    except ToolError as error:
        print(json.dumps({"error": error.code}), file=sys.stderr)
        return 1
    return 0


def run_mock(step, trace):
    from .controller import Conflict, Controller

    run = Controller(trace=trace)
    count = 0
    while (state := run.status())["phase"] == "waiting":
        action = "continue"
        if step:
            try:
                choice = input(
                    f"입력 {state['message_count']}개 · Enter 다음 / c 연속 / q 중단 > "
                ).strip()
            except (EOFError, KeyboardInterrupt):
                choice = "q"
            if choice not in ("", "c", "q"):
                continue
            action = {"": "next", "c": "continue", "q": "cancel"}[choice]
        count += 1
        try:
            run.command(str(count), action, state["revision"])
        except Conflict:
            if run.status()["stop_reason"] != "idle_timeout":
                raise
        if step:
            current = run.status()
            print(
                f"{current['round']}차 · Memory {current['message_count']}개 · {current['phase']}"
            )
    output = {"mode": "mock", "synthetic": True, "result": state}
    if trace:
        output["turns"] = run.trace
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if state["phase"] == "completed" else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="실습 도구 4종 또는 Mock 에이전트 실행")
    sub = parser.add_subparsers(dest="mode")
    mock = sub.add_parser("mock")
    options = mock.add_mutually_exclusive_group()
    options.add_argument(
        "--trace", action="store_true", help="합성 요청·응답과 차수별 Memory를 JSON으로 출력"
    )
    options.add_argument("--step", action="store_true", help="한 차수씩 진행")
    args = parser.parse_args()
    if args.mode is None:
        return show_tools()
    try:
        return run_mock(args.step, args.trace)
    except ToolError as error:
        print(json.dumps({"error": error.code}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
