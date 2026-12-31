"""Exercise the four tools or run the mock agent with optional SDK inspection."""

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


def run_mock(step, trace, telemetry=None):
    from .controller import Conflict, Controller

    run = Controller(trace=trace, telemetry=telemetry)
    console = sys.stderr if telemetry else sys.stdout
    count = 0
    while (state := run.status())["phase"] == "waiting":
        action = "continue"
        if step:
            try:
                print(
                    f"입력 {state['message_count']}개 · Enter 다음 / c 연속 / q 중단 > ",
                    file=console,
                    end="",
                    flush=True,
                )
                choice = input().strip()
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
                f"{current['round']}차 · Memory {current['message_count']}개 · {current['phase']}",
                file=console,
            )
    output = {"mode": "mock", "synthetic": True, "result": state}
    if trace:
        output["turns"] = run.trace
    if telemetry:
        from .outcomes import evaluation_counts

        assessment = telemetry.evaluate()
        output = telemetry.snapshot()
        output["assessment"] = assessment
        output["counts"] = evaluation_counts(output)
        output["provisional"] = output["counts"]["unconfirmed_reports"] > 0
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
    mock.add_argument(
        "--otel", action="store_true", help="메모리에서 수집한 OTel 기록과 평가를 JSON으로 출력"
    )
    mock.add_argument("--no-evaluation", action="store_true", help="--otel에서 분석만 수집")
    args = parser.parse_args()
    if args.mode is None:
        return show_tools()
    if args.otel and args.trace:
        parser.error("--otel과 원문을 담는 --trace는 함께 사용할 수 없습니다")
    if args.no_evaluation and not args.otel:
        parser.error("--no-evaluation은 --otel과 함께 사용하세요")
    try:
        if args.otel:
            from contextlib import closing

            from .telemetry import Telemetry

            with closing(Telemetry(evaluation=not args.no_evaluation)) as telemetry:
                return run_mock(args.step, False, telemetry)
        return run_mock(args.step, args.trace)
    except ToolError as error:
        print(json.dumps({"error": error.code}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
