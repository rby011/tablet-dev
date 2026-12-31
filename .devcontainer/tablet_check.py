"""Touch UI integration on the isolated CI runner against its own local container."""
from shutil import which

from playwright.sync_api import expect, sync_playwright


def fits(page):
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert page.locator(".stage[aria-pressed=true]").count() == 1


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=which("google-chrome"), headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800}, has_touch=True)
    errors = []
    page.on("pageerror", lambda error: (print("Browser error", error), errors.append(error)))
    page.on("response", lambda res: print("UI HTTP", res.status, res.url)
            if not res.ok and "/api/" in res.url else None)
    page.goto("http://127.0.0.1:8765/")
    expect(page.locator("#phase")).to_contain_text("분석 완료")
    expect(page.locator("#live")).to_be_disabled()
    page.locator('[data-agent=A]').tap()
    expect(page.locator("#phase")).to_contain_text("실행 중")
    # The first tool is on screen for less than a second. Observe each render
    # instead of relying on the increasing sleep intervals of to_be_visible().
    page.wait_for_function("""() => [...document.querySelectorAll('.stage')].some(
        el => el.offsetWidth && el.innerText.includes('run_test'))""", timeout=9000)
    page.locator("#play").tap()
    expect(page.locator("#play")).to_have_text("실시간 복귀")
    fits(page)
    page.locator("#latest").tap()
    expect(page.locator("#phase")).to_contain_text("분석 완료 · 저장 확인", timeout=35000)
    page.locator("#rounds button").filter(has_text="3차").tap()
    page.locator(".leaf").filter(has_text="lab.evidence").tap()
    expect(page.locator(".memory")).to_contain_text("E03")
    expect(page.locator(".pipeline")).to_contain_text("otel_logs")
    page.locator("#detail summary").tap()
    expect(page.locator("#mongo")).to_contain_text("KPI-001")
    expect(page.locator("#sdk")).to_contain_text("KPI-001")
    for width, height in ((1280, 800), (800, 1280), (600, 900)):
        page.set_viewport_size({"width": width, "height": height})
        fits(page)
    page.locator("#history").select_option(index=2)
    expect(page.locator("#phase")).to_contain_text("기록 · B")
    expect(page.locator("[data-agent=A]")).to_be_disabled()
    assert not errors, errors
    print("Touch map OK: 1280, 800, 600 px, early step, pause, resume, E03, DB, history")
    browser.close()
