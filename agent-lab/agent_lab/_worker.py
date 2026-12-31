"""Inside the sandbox. Only publish a single, observed pytest assertion."""

import json
import sys


class Observation:
    def __init__(self):
        self.comparisons = []
        self.phases = []
        self.line = None

    def pytest_assertrepr_compare(self, op, left, right):
        if op == "==" and type(left) is int and type(right) is int:
            self.comparisons.append((left, right))

    def pytest_runtest_logreport(self, report):
        self.phases.append((report.when, report.outcome))

    def pytest_runtest_makereport(self, item, call):
        if call.when == "call" and call.excinfo and call.excinfo.type is AssertionError:
            frame = call.excinfo.traceback[-1]
            if frame.path.name == "test_review.py" and frame.name == item.name:
                self.line = frame.lineno + 1


def main():
    sys.path.insert(0, "/deps")
    import pytest

    observed = Observation()
    status = pytest.main(
        [
            "--noconftest",
            "-p",
            "no:cacheprovider",
            "-p",
            "no:terminal",
            "-p",
            "no:logging",
            "--capture=no",
            "--assert=rewrite",
            "test_review.py::test_review_wait_time",
        ],
        plugins=[observed],
    )
    if not (
        status == pytest.ExitCode.TESTS_FAILED
        and observed.phases == [("setup", "passed"), ("call", "failed"), ("teardown", "passed")]
        and len(observed.comparisons) == 1
        and observed.line is not None
    ):
        return 1
    actual, expected = observed.comparisons[0]
    print(json.dumps([actual, expected, observed.line]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
