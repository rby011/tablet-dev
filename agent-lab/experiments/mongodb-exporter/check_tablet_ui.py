"""Optional Playwright smoke test against the real loopback stack. Never print login URLs."""

import argparse
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from playwright.sync_api import sync_playwright
from tablet_store import storage

from agent_lab.tablet_http import server
from agent_lab.tablet_runs import Runs


def preview_timeout(first, store):
    """Only the provisional lookup times out. The full readback must still arrive."""
    read = store._read
    calls = []

    def timeout_once(snapshot, deadline):
        calls.append(len(snapshot["logs"]))
        if len(calls) == 1:
            raise TimeoutError
        return read(snapshot, deadline)

    with patch.object(store, "_read", side_effect=timeout_once):
        first.click("#reset")
        first.select_option("#scenario", "late")
        first.click("#auto")
        first.wait_for_function(
            """() => !document.querySelector('#notice').hidden ||
              document.querySelector('#summary').textContent.includes('E03 도착 대기')"""
        )
        if first.is_visible("#notice"):
            raise AssertionError("Preview timeout interrupted browser polling")
        assert "%" not in first.inner_text("#summary")
        first.wait_for_selector('body[data-evaluation="correct"]')
        assert calls == [4, 5, 6]
        assert (
            first.evaluate(
                "async () => (await (await fetch('/runs/current')).json()).llm_call_count"
            )
            == 5
        )
    print("PASS preview timeout, no invented percentage, automatic recovery and no new model call")


def exercise(browser, web, store):
    errors = []

    def page():
        tab = browser.new_page(viewport={"width": 1280, "height": 800}, has_touch=True)
        tab.on("pageerror", lambda _: errors.append("script"))
        tab.on(
            "request",
            lambda r: None if r.url.startswith(web.origin + "/") else errors.append("network"),
        )
        tab.set_default_timeout(15000)
        tab.goto(web.login_url)
        tab.wait_for_selector('body[data-phase="idle"]')
        assert "#" not in tab.url and not tab.evaluate("document.cookie")
        return tab

    first, other = page(), page()

    def current(tab):
        return tab.evaluate("async () => (await fetch('/runs/current')).json()")

    def wait(phase, number, evaluation="pending"):
        first.wait_for_selector(
            f'body[data-phase="{phase}"][data-round="{number}"][data-evaluation="{evaluation}"]'
        )

    # Drop the response after the application has committed the start (T14).
    accepted = []

    def lose(route):
        accepted.append(route.fetch().json()["run_id"])
        route.abort()

    first.route("**/runs", lose, times=1)
    first.click("#start")
    first.wait_for_selector("#recover")
    first.reload()
    wait("waiting", 0)
    rid = current(first)["run_id"]
    assert accepted == [rid]
    assert other.evaluate("async () => (await fetch('/runs/current')).status") == 204
    assert other.evaluate("async id => (await fetch('/runs/'+id)).status", rid) == 404
    for number in range(1, 6):
        first.click("#next")
        if number < 5:
            wait("waiting", number)
            assert current(first)["message_count"] == 2 + 2 * number
            if number == 3:
                first.reload()
                wait("waiting", 3)
                assert current(first)["run_id"] == rid
    wait("completed", 5, "correct")
    assert current(first)["observation"]["stored"] == {"spans": 11, "events": 10, "logs": 6}
    for width in (1280, 1024, 800, 390, 340):
        first.set_viewport_size({"width": width, "height": 800})
        for dest, marker in ((3, "KPI-001"), (4, "M08"), (5, "M11")):
            first.click(f'[data-jump="{dest}"]')
            assert marker in first.inner_text("#detail")
            assert first.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for tab in ("tool", "memory", "otel", "grade"):
            first.click(f'[data-tab="{tab}"]')
            assert first.evaluate("document.documentElement.scrollWidth <= innerWidth")
    print("PASS isolated sessions, lost start, reload, five steps, E03 and five viewport widths")
    for scenario in ("retry", "cut", "late"):
        first.click("#reset")
        first.select_option("#scenario", scenario)
        first.click("#auto")
        if scenario == "late":
            first.locator("#summary").get_by_text("E03 도착 대기", exact=False).wait_for()
            assert "80%" in first.inner_text("#summary")
        if scenario == "cut":
            wait("failed", 5, "ineligible")
            assert current(first)["report"] is None
        else:
            wait("completed", 5, "correct")
            row = current(first)
            assert row["llm_call_count"] == (6 if scenario == "retry" else 5)
            assert row["observation"]["kpis"]["log_link_pct"] == 100
    preview_timeout(first, store)
    assert not errors
    print("PASS retries, truncation, late evidence and no external page requests")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", type=Path, required=True)
    parser.add_argument("--mongod", type=Path, required=True)
    parser.add_argument("--chromium", type=Path)
    args = parser.parse_args()
    with (
        storage(args.collector, args.mongod) as store,
        Runs(store) as runs,
        server(runs) as web,
        sync_playwright() as engine,
    ):
        thread = Thread(target=web.serve_forever)
        thread.start()
        try:
            with engine.chromium.launch(executable_path=args.chromium) as browser:
                exercise(browser, web, store)
        except Exception:  # noqa: BLE001 - suppress private URLs embedded in browser errors
            raise SystemExit("Tablet UI check failed. Private browser details omitted.") from None
        finally:
            web.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
