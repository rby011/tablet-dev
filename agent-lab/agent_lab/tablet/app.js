"use strict";
(() => {
  const replay = globalThis.labRecording;
  const $ = (selector) => document.querySelector(selector);
  const labels = ["준비", "실패 재현", "테스트 확인", "사양 조회", "구현 검색", "최종 진단"];
  const scenarios = {
    normal: ["기본 분석", "한 차수씩 진행하거나 처음부터 끝까지 연속으로 살펴봅니다."],
    retry: ["503 재시도", "3차 첫 시도만 실패합니다. 재시도 전후 입력과 도구 호출 수를 비교하세요."],
    late: ["E03 저장 지연", "사양 로그가 늦게 도착합니다. 분석이 끝나도 판정이 보류되는 이유를 확인하세요."],
    cut: ["5차 응답 잘림", "최종 답변이 잘리면 모델 호출이 성공해도 분석은 실패합니다."],
  };
  const checks = {
    reproduction: "실패 재현",
    specification: "사양 인용",
    cause: "원인 코드 인용",
    suggestion: "수정 방향",
    question: "남은 질문",
  };
  const grades = {
    correct: "정답",
    incorrect: "오답",
    ineligible: "대상 아님",
    pending: "판정 대기",
    error: "평가 오류",
    unconfirmed: "미확인",
  };
  const phaseText = {
    waiting: "다음 차수 대기",
    running: "실행 중",
    stopping: "중단 처리 중",
    completed: "분석 완료",
    failed: "분석 중단",
  };
  let state,
    turn = 0,
    attempt = 1,
    tab = "memory",
    frame = 0,
    frames,
    playing = false;
  let csrf,
    live,
    timer,
    epoch = 0,
    sending = false;
  const esc = (value) =>
    String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const code = (obj) => "<pre>" + esc(JSON.stringify(obj, null, 2)) + "</pre>";
  const fold = (title, html) => `<details><summary>${esc(title)}</summary>${html}</details>`;
  const note = (title, text = "", tone = "") =>
    `<div class="hint ${tone}"><b>${esc(title)}</b>${text ? "<p>" + esc(text) + "</p>" : ""}</div>`;
  const stat = (title, value) =>
    `<div class="stat"><span>${esc(title)}</span><b>${esc(value ?? "—")}</b></div>`;
  const pill = (id) => `<span class="pill">${esc(id)}</span>`;
  const nth = (n) => String(n).padStart(2, "0");
  const attr = (r, k) => r?.attributes[k];
  const round = (r) => attr(r, "lab.round");
  const tries = (r) => attr(r, "lab.attempt");
  const operator = (s, op) => s.signals.spans.filter((r) => attr(r, "gen_ai.operation.name") === op);
  const inputs = (m) =>
    attr(
      m?.events?.find((e) => e.name === "lab.input.ready"),
      "lab.evidence.ids",
    ) || [];
  const eid = (r) => attr(r, "lab.evidence.id");
  const isLive = (s) => s?.mode === "live";
  const toolAt = (s, n) =>
    operator(s, "execute_tool")
      .filter((t) => round(t) === n)
      .at(-1);
  const toolName = (t) => attr(t, "gen_ai.tool.name");
  const toolLabels = {
    run_test: "실패 재현",
    read_file: "테스트 확인",
    read_spec: "사양 조회",
    search_code: "구현 검색",
  };
  function stepLabel(s, m) {
    if (!isLive(s)) return labels[round(m)];
    if (m.status_code === 2) return "요청 오류";
    const name = toolName(toolAt(s, round(m)));
    if (name) return toolLabels[name] ?? "도구 호출";
    if (round(m) === s.round && s.report) return "최종 진단";
    return "모델 응답";
  }
  const list = (array) => array.map(pill).join(" ") || "<small>아직 없음</small>";
  const control = (id, text, style = "") => `<button id="${id}" class="${style}">${esc(text)}</button>`;
  const evidence = (n) => state.signals.logs.find((l) => round(l) === n && l.event_name === "lab.evidence");
  function setSession(session) {
    csrf = session.csrf;
    const c = session.live;
    live =
      c?.model === "gpt-5.4-mini" &&
      typeof c.fixture === "string" &&
      c.fixture &&
      typeof c.source_revision === "string" &&
      c.source_revision &&
      c.max_requests === 10 &&
      c.max_completion_tokens === 1024
        ? c
        : null;
  }
  function setupMode() {
    const enabled = live && $("#mode").value === "live";
    $("#mode-picker").hidden = !live;
    $("#faults").hidden = $(".guide").hidden = !!enabled;
    $("#live-info").hidden = !enabled;
    $("#live-consent").checked = false;
    $("#scenario").value = "normal";
    $("#description").textContent = scenarios.normal[1];
    document.body.dataset.mode = enabled ? "live" : "mock";
    $(".out").textContent = enabled ? "Live · 외부 전송 전" : "Mock · 외부 0회";
    if (enabled) {
      $("#live-target").textContent =
        `모델 ${live.model} · 과제 ${live.fixture} · 버전 ${live.source_revision}`;
      $("#live-limits").textContent =
        `재시도 포함 최대 ${live.max_requests}회 · 요청당 출력 최대 ${live.max_completion_tokens}토큰. 입력이 누적되어 비용은 달라집니다. 중단해도 이미 전송한 요청에는 요금이 부과될 수 있습니다.`;
    }
    $("#controls").innerHTML = buttons(null);
    gateStart();
  }
  function gateStart() {
    const blocked = $("#mode").value === "live" && !(live && $("#live-consent").checked);
    for (const b of document.querySelectorAll("#start,#auto")) b.disabled = blocked;
  }
  function meaning(log) {
    if (!log) return "도구 결과 대기";
    const f = log.body.facts;
    switch (attr(log, "gen_ai.tool.name")) {
      case "run_test":
        return `테스트 단언 실패 · 기대 ${f.expected_minutes}분, 실제 ${f.actual_minutes}분`;
      case "read_file":
        return `PR 생성 ${f.created_at} · 봇 ${f.first_bot_at} · 사람 ${f.first_human_at}`;
      case "read_spec":
        return f.exclude_bot && f.first_human_only
          ? "봇 리뷰를 제외하고 첫 사람 리뷰까지의 시간을 계산합니다."
          : "사양 확인 필요";
      case "search_code":
        return f.aggregation === "min" && f.reviewer_filter_before_min === false
          ? "리뷰어를 걸러내기 전에 가장 이른 시각을 선택합니다."
          : "구현 확인 필요";
    }
  }
  function meters(spans, events, logs) {
    return (
      '<div class="meter">' +
      [
        [spans, "Span"],
        [events, "Event"],
        [logs, "Log"],
      ]
        .map(([n, k]) => `<div><b>${n}</b><small>${k}</small></div>`)
        .join("") +
      "</div>"
    );
  }
  const measured = (value, unit = "") => (Number.isFinite(value) ? value + unit : "—");
  function usage(s) {
    const rows = operator(s, "chat").map((m) => {
      const elapsed =
        m.end_ns && m.start_ns ? Math.round(Number(BigInt(m.end_ns) - BigInt(m.start_ns)) / 1e6) : null;
      const cells = ["input_tokens", "output_tokens", "cache_read.input_tokens"].map((key) =>
        attr(m, "gen_ai.usage." + key),
      );
      return `<tr aria-current="${round(m) === turn && tries(m) === attempt}"><th scope="row">${round(m)}·${tries(m)}${m.status_code === 2 ? " 실패" : ""}</th>${[...cells, elapsed].map((value) => `<td>${measured(value)}</td>`).join("")}</tr>`;
    });
    if (!rows.length) return note("아직 완료된 모델 호출이 없습니다.");
    return (
      '<h3>시도별 토큰 · SDK</h3><table id="usage" aria-label="모델 시도별 토큰과 소요 시간"><thead><tr><th>차수·시도</th><th>입력</th><th>출력</th><th>캐시</th><th>시간(ms)</th></tr></thead><tbody>' +
      rows.join("") +
      "</tbody></table><small>캐시는 입력 중 재사용한 토큰입니다. 0은 재사용 없음, —는 미확인입니다. 시간은 모델 호출 구간입니다.</small>"
    );
  }
  function tokenMetrics(m) {
    return (
      stat("K14 사용량 수집률", measured(m.usage_coverage_pct, "%")) +
      stat("K15 입력 / 출력 토큰", `${measured(m.input_tokens)} / ${measured(m.output_tokens)}`) +
      stat("K16 캐시 읽기 비율", measured(m.cache_read_pct, "%")) +
      stat("캐시 표본", measured(m.cache_sample_count, "건")) +
      stat(
        "재사용 / 표본 입력",
        `${measured(m.paired_cache_read_tokens)} / ${measured(m.paired_input_tokens)}`,
      ) +
      "<small>확인된 표본만 합산합니다. —는 미산출입니다.</small>"
    );
  }
  function metrics(s) {
    const o = s.observation,
      k = o.kpis,
      a = s.signals,
      db = o.stored;
    const collection = {
      pending: s.stop_reason ? "확인 중" : "종료 후 전송",
      confirmed: "저장 확인",
      unconfirmed: "미확인",
    }[o.collection];
    return (
      "<h3>OpenTelemetry SDK</h3>" +
      meters(
        a.spans.length,
        a.spans.reduce((n, m) => n + m.events.length, 0),
        a.logs.length,
      ) +
      stat("루트 span", s.stop_reason ? "종료" : "열림") +
      "<h3>MongoDB</h3>" +
      stat("수집", collection) +
      (db ? meters(db.spans, db.events, db.logs) : "<small>분석 루트가 끝난 후 묶어서 저장합니다.</small>") +
      (k
        ? stat(
            "K23 로그 연결",
            k.log_link_pct === null ? "미산출" : `${k.linked_logs}/${k.expected_logs} · ${k.log_link_pct}%`,
          )
        : "") +
      (k?.measures
        ? stat("K03 전체 시간", Math.round(k.measures.total_ms) + " ms") +
          stat("활성 시간", k.active_ms + " ms") +
          (isLive(s) ? tokenMetrics(k.measures) : "")
        : "") +
      stat("규칙 평가", grades[o.evaluation]) +
      (k?.counts
        ? stat("K21 평가 완료", ratio(k.counts.evaluated, k.counts.eligible)) +
          stat("K22 진단 정답", ratio(k.counts.correct, k.counts.evaluated))
        : "")
    );
  }
  function ratio(n, d) {
    return d ? `${n}/${d} · ${Math.round((n / d) * 100)}%` : "미산출";
  }
  function memory(s, m, tool, log) {
    const count = attr(m, "lab.message_count"),
      ids = inputs(m);
    const summary = ["테스트 실패 원인과 수정 방향 분석", "리뷰 대기시간 테스트 실패 원인 조사"];
    const messages = Array.from({ length: count }, (_, i) => {
      const n = Math.floor(i / 2),
        row = s.memory?.[i],
        item = evidence(n);
      const role = row?.role || (i < 2 ? ["developer", "user"] : ["assistant", "tool"])[i % 2];
      const body =
        i < 2
          ? summary[i]
          : i % 2
            ? `${eid(item) ?? "—"} · ${meaning(item)}`
            : `${row?.function || toolName(item) || toolName(toolAt(s, n)) || "도구"} 요청`;
      return `<div class="line ${i >= count - 2 ? "new" : ""}"><small>M${nth(i + 1)}</small><strong>${esc(role)}</strong><span>${esc(body)}</span></div>`;
    });
    let html = `<h3>모델 입력 · 메시지 ${count}개</h3><div class="pills"><small>포함된 근거</small> ${list(ids)}</div>`;
    if (count > 2)
      html +=
        fold(`기존 메시지 ${count - 2}개`, messages.slice(0, -2).join("")) +
        '<div class="subhead label">이번에 추가된 메시지</div>';
    html += messages.slice(-2).join("") + '<h3 class="subhead">모델 응답</h3>';
    if (m.status_code === 2) {
      if (isLive(s)) return html + note("모델 호출 실패", attr(m, "error.type") || "원인 미확인", "warn");
      const interrupted = s.stop_reason === "user_cancelled" && s.retry_count === 0;
      return (
        html +
        note(
          "503 · 첫 시도 실패",
          interrupted
            ? "중단 요청으로 재시도하지 않았습니다."
            : "메시지를 추가하지 않고 같은 입력으로 한 번만 재시도합니다.",
          "warn",
        )
      );
    }
    if (tool) {
      const fn = s.memory?.[count],
        arg = fn?.arguments;
      html += stat(`M${nth(count + 1)} · 도구 요청`, attr(tool, "gen_ai.tool.name"));
      if (arg) {
        // Memory.outline exposes only the registered fixture argument.
        if (isLive(s)) {
          const key = { run_test: "test_name", read_file: "path", read_spec: "name", search_code: "keyword" }[
            fn.function
          ];
          if (key && arg[key]) html += stat("도구 인자 · " + key, arg[key]);
        } else html += code(arg);
      }
      if (isLive(s) && tool.status_code === 2)
        return html + note("도구 실행 실패", attr(tool, "error.type") || "원인 미확인", "warn");
      if (log)
        html +=
          note(`M${nth(count + 2)} · ${eid(log)} 도구 결과`, meaning(log), "good") +
          (isLive(s)
            ? ""
            : `<small>다음 입력은 메시지 ${count + 2}개입니다. 방금 얻은 ${eid(log)}은 ${turn}차 입력에는 없습니다.</small>`);
    } else if (s.report && s.round === turn) {
      html += diagnosis(s);
    } else if (s.stop_reason === "output_truncated") {
      html += note(
        "응답이 잘렸습니다",
        "불완전한 응답을 Memory에 추가하지 않았습니다. 보고서와 평가도 없습니다.",
        "warn",
      );
    } else html += note("채택된 결과 없음");
    return html;
  }
  function diagnosis(s) {
    if (!s.report) return note("진단 보고서 없음");
    const refs = s.report.cited_sources;
    if (isLive(s)) {
      const { diagnosis_code, suggestion_code, open_question } = s.report;
      const diagnosis = {
        bot_review_included: "봇 리뷰 포함",
        insufficient_evidence: "근거 부족",
        other: "기타",
      };
      const suggestion = {
        filter_humans_before_min: "사람 리뷰를 먼저 선별한 뒤 최솟값 계산",
        request_more_evidence: "추가 근거 요청",
        other: "기타",
      };
      return (
        stat("진단", diagnosis[diagnosis_code]) +
        stat("수정 방향", suggestion[suggestion_code]) +
        stat(
          "남은 질문",
          open_question === "no_human_review"
            ? "사람 리뷰가 하나도 없다면?"
            : open_question
              ? "기타"
              : "없음",
        ) +
        '<div class="pills"><small>인용</small>' +
        list(refs.map((r) => r.evidence_id + (r.lines ? " · " + r.lines.join("~") + "행" : ""))) +
        "</div>"
      );
    }
    return (
      note(
        "M11 · 봇 리뷰를 계산에 포함했습니다",
        "사람의 첫 리뷰는 10시 30분입니다. 봇이 10시 3분에 남긴 리뷰가 먼저 선택됐습니다.",
        "good",
      ) +
      stat("수정 방향", "사람 리뷰를 먼저 선별한 뒤 최솟값 계산") +
      stat("남은 질문", "사람 리뷰가 하나도 없다면?") +
      '<div class="pills"><small>인용</small>' +
      refs.map((r) => pill(r.evidence_id + (r.lines ? " · " + r.lines.join("~") + "행" : ""))).join("") +
      "</div>" +
      fold("최종 보고서 · 발행 시점", code(s.report))
    );
  }
  function selected(s) {
    const models = operator(s, "chat").filter((r) => round(r) === turn);
    const m = models.find((r) => tries(r) === attempt) || models.at(-1);
    const tool = m?.status_code === 0 ? toolAt(s, turn) : null;
    const log = tool ? evidence(turn) : null;
    let html = `<div class="label">${m ? turn + "차 · " + esc(stepLabel(s, m)) : "시작 준비"}${models.length > 1 ? "　시도 " + attempt : ""}</div>`;
    const o = s.observation,
      k = o.kpis;
    if (tab === "grade") {
      html += `<h2>진단 평가 · ${grades[o.evaluation]}</h2>`;
      if (o.checks)
        html += Object.entries(checks)
          .map(([key, name]) => stat(name, o.checks[key] ? "충족" : "미충족"))
          .join("");
      else
        html += note(
          s.phase === "failed" ? "완료한 보고서가 없습니다" : "저장된 분석 자료를 먼저 대조합니다",
          "미평가는 오답으로 계산하지 않습니다.",
        );
      if (k)
        html +=
          stat("평가 대상", k.counts.eligible + "건") +
          stat("채점 완료", k.counts.evaluated + "건") +
          stat("정답", k.counts.correct + "건");
      html += "<small>보고서 발행 시 상태는 그대로 두고 별도 평가 trace의 판정을 연결합니다.</small>";
      const evaluation = s.signals.logs.find((l) => l.scope_name === "agent-lab.evaluator");
      if (evaluation && !isLive(s)) html += fold("평가 로그", code(evaluation));
      return html;
    }
    if (tab === "otel") {
      html += '<h2>실행 기록</h2><div class="narrow">' + metrics(s) + "</div>";
      if (isLive(s)) {
        html += usage(s);
        if (m)
          html += stat("모델 span", m.span_id) + stat("입력 이벤트", inputs(m).join(" · ") || "근거 없음");
        if (tool) html += stat("도구 span", tool.span_id);
        if (log) html += stat("근거 로그의 span", log.span_id);
        return html;
      }
      if (m)
        html +=
          stat("모델 span", m.span_id) +
          stat("입력 이벤트", inputs(m).join(" · ") || "근거 없음") +
          fold("모델 Span과 입력 Event", code(m));
      if (tool) html += stat("도구 span", tool.span_id) + fold("도구 Span", code(tool));
      if (log) html += stat("근거 로그의 span", log.span_id) + fold("근거 Log", code(log));
      if (k) html += fold("MongoDB 집계 · 이 실행", code(k));
      return html + fold("SDK 전체 기록 · 정제된 필드", code(s.signals));
    }
    if (!m)
      return (
        html +
        note(
          s.phase === "waiting" ? "첫 요청 전입니다" : "완료된 모델 호출이 없습니다",
          s.phase === "waiting"
            ? "개발자 지침 M01과 사용자 질문 M02를 준비했습니다. 다음 차수 버튼으로 시작하세요."
            : "진행 상황은 관측 탭에서 확인할 수 있습니다.",
        )
      );
    if (!isLive(s))
      html += `<h2>${["", "예상값과 관측값 비교", "누가 먼저 리뷰했을까?", "어떤 리뷰를 인정할까?", "코드는 누구의 시간을 택했나?", "근거를 바탕으로 내린 결론"][turn]}</h2>`;
    if (tab === "memory") return html + memory(s, m, tool, log);
    if (!log)
      return (
        html +
        (turn === s.round && s.report && m.status_code !== 2
          ? diagnosis(s)
          : note("이 시도에서 발행한 근거가 없습니다."))
      );
    return (
      html +
      stat("도구", attr(tool, "gen_ai.tool.name")) +
      stat("실행 상태", attr(tool, "lab.execution_status") === "success" ? "성공" : "실패") +
      stat("출처", log.body.source_id + (log.body.lines ? " · " + log.body.lines.join("~") + "행" : "")) +
      note(`${eid(log)} · M${nth(2 * turn + 2)}`, meaning(log), "good") +
      (isLive(s) ? "" : code(log.body.facts)) +
      stat("근거 로그의 span", log.span_id) +
      (toolName(tool) === "run_test"
        ? note("테스트 실패와 도구 성공", "실패한 테스트를 정상적으로 실행하고 단언 결과를 얻었습니다.")
        : "")
    );
  }
  function path(s) {
    const spec = s.signals.logs.find((l) => l.event_name === "lab.evidence" && toolName(l) === "read_spec"),
      models = operator(s, "chat");
    if (!spec) return "";
    const id = eid(spec);
    const first = models.find((m) => inputs(m).includes(id));
    const cited = s.report?.cited_sources.some((c) => c.evidence_id === id);
    const parts = [
      [round(spec), "사양 조회", true],
      [isLive(s) ? round(first) : 4, "첫 입력", !!first],
      [isLive(s) ? (cited ? s.round : null) : 5, "최종 인용", cited],
    ];
    return (
      `<div class="focus"><b>${esc(id)} 경로</b>` +
      parts
        .map(
          ([n, label, ok]) =>
            `<button data-jump="${n ?? ""}" aria-pressed="${n === turn && !!ok}" ${ok ? "" : "disabled"}>${n ? n + "차 · " : ""}${label}</button>`,
        )
        .join("<span>→</span>") +
      "</div>"
    );
  }
  function rail(s) {
    return (
      "<h3>호출 순서</h3>" +
      (isLive(s) ? Array(Math.max(1, s.round)).fill("모델 호출") : labels.slice(1))
        .map((name, i) => {
          const n = i + 1,
            rows = operator(s, "chat").filter((m) => round(m) === n);
          if (!rows.length) rows.push(null);
          return rows
            .map((m) => {
              const a = tries(m) || 1,
                sub =
                  m?.status_code === 2
                    ? isLive(s)
                      ? "시도 " + a + " · 실패"
                      : "503 · 실패"
                    : m
                      ? `입력 ${attr(m, "lab.message_count")}개` + (a > 1 ? " · 재시도" : "")
                      : "대기";
              return `<button class="step" data-turn="${n}" data-try="${a}" aria-pressed="${turn === n && attempt === a}" ${m ? "" : "disabled"}><b>${nth(n)}</b><span>${esc(m ? stepLabel(s, m) : name)}<small>${sub}</small></span></button>`;
            })
            .join("");
        })
        .join("")
    );
  }
  function buttons(s) {
    if (!s)
      return (
        `<small>등록된 합성 과제 한 건 · ${live ? ($("#mode").value === "live" ? "Live · 과금 가능" : "Mock") : "Live 비활성"}</small>` +
        control("auto", replay ? "연속 재생" : "연속 실행") +
        control("start", replay ? "한 차수씩 보기" : "한 차수씩 시작", "primary")
      );
    const allowed = s.allowed;
    let html = `<small>${replay ? "오프라인 · 기록된 순서" : "남은 활성 시간 " + Math.ceil(s.remaining_ms / 1000) + "초"} · ${isLive(s) ? "Live · 과금 가능" : scenarios[s.scenario][0]}</small>`;
    if (replay) {
      html += control("reset", "처음으로");
      if (frame < frames.length - 1) {
        html += control("continue", playing ? "일시 정지" : "연속 재생");
        if (!playing) html += control("next", s.round === 5 ? "다음 기록" : "다음 차수 →", "primary");
      }
    } else {
      if (allowed.includes("cancel")) html += control("cancel", "중단", "stop");
      if (allowed.includes("continue")) html += control("continue", "끝까지 실행");
      if (allowed.includes("next")) html += control("next", "다음 차수 →", "primary");
      if (allowed.includes("refresh")) html += control("refresh", "저장 재조회");
      if (allowed.includes("reset")) html += control("reset", "새 실습", "primary");
      if (!allowed.length) html += "<b>상태 확인 중…</b>";
    }
    return html;
  }
  function render() {
    const s = state,
      o = s?.observation || {};
    Object.assign(document.body.dataset, {
      phase: s?.phase || "idle",
      round: s?.round || 0,
      collection: o.collection || "",
      evaluation: o.evaluation || "",
    });
    $("#source").textContent = replay ? "오프라인 재생" : "로컬 연결";
    $("#work").hidden = !s;
    $("#intro").hidden = !!s;
    $("#context").textContent = replay
      ? "실제 단계 실행을 저장한 재생본입니다. 새 요청을 보내지 않습니다. 마지막 차수 뒤에는 수집과 평가 기록이 이어집니다."
      : "개인 실습용 · 대기 15분 후 자동 중단 · 종료 후 15분간 요약 조회 가능 · " +
        (live || isLive(s) ? "로컬 기록에는 정제된 요약만 저장" : "원문 저장 안 함");
    if (!s) {
      $("#mode").value = "mock";
      setupMode();
      return;
    }
    document.body.dataset.mode = s.mode;
    $(".out").textContent = isLive(s) ? `Live · 외부 ${s.external_requests ?? "—"}회` : "Mock · 외부 0회";
    $("#controls").innerHTML = buttons(s);
    const totals = [
      ["현재 차수", isLive(s) ? s.round : s.round + " / 5"],
      ["모델 시도", s.llm_call_count],
      ["도구 호출", s.tool_call_count],
      ["Memory", s.message_count],
    ];
    let headline = phaseText[s.phase];
    if (s.stop_reason === "output_truncated") headline = "응답 잘림 · 분석 실패";
    if (s.stop_reason === "idle_timeout") headline = "대기 시간 만료";
    if (s.stop_reason === "user_cancelled") headline = "사용자 중단";
    if (isLive(s) && s.phase === "failed") headline += " · " + esc(s.stop_reason);
    const subtitle = isLive(s) ? "Live · " + esc(s.model ?? live?.model) : scenarios[s.scenario][0];
    const k = o.kpis;
    $("#summary").innerHTML =
      `<div class="top"><div><div class="eyebrow">리뷰 대기시간　/　${subtitle}</div><h2>${headline}${s.retry_count ? " · 재시도 " + s.retry_count + "회" : ""}</h2></div><div class="counts">${totals.map(([label, value]) => `<div><small>${label}</small><b>${value}</b></div>`).join("")}</div></div>` +
      (!isLive(s) && o.missing?.includes("E03")
        ? note(
            k?.log_link_pct == null
              ? "E03 도착 대기 · 업무 로그 연결 확인 중"
              : `E03 도착 대기 · 업무 로그 연결 ${k.log_link_pct}%`,
            "분석은 끝났지만 4·5차 입력과 연결할 사양 로그가 아직 없습니다. 판정을 보류합니다.",
            "warn",
          )
        : o.collection === "unconfirmed" || o.evaluation === "unconfirmed"
          ? note("관측 미확인", "저장 재조회는 모델이나 도구를 다시 호출하지 않습니다.", "warn")
          : o.collection === "confirmed" && o.evaluation === "pending"
            ? note("분석 자료 저장 확인", "별도 평가의 판정을 기다립니다.")
            : o.evaluation === "correct"
              ? note(
                  "정답 · 평가 조건 5개 충족",
                  isLive(s)
                    ? "평가 탭에서 판정 근거를 확인하세요."
                    : "사양 E03과 구현 E04를 인용했습니다. 평가 탭에서 판정 근거를 확인하세요.",
                  "good",
                )
              : "");
    $("#path").innerHTML = path(s);
    $("#rail").innerHTML = rail(s);
    for (const b of document.querySelectorAll("[data-tab]"))
      b.setAttribute("aria-pressed", b.dataset.tab === tab);
    $("#detail").innerHTML = selected(s);
    $("#metrics").innerHTML = metrics(s);
    if (s.stop_reason)
      $("#context").textContent +=
        "  ·  Memory는 종료 시 메시지 수입니다. 이력에는 정제된 관측 요약만 표시합니다.";
    centerTurn();
  }
  function centerTurn() {
    const active = $("#rail [aria-pressed=true]"),
      railBox = $("#rail");
    if (active && railBox.scrollWidth > railBox.clientWidth)
      railBox.scrollLeft =
        active.offsetLeft - railBox.offsetLeft - railBox.clientWidth / 2 + active.clientWidth / 2;
  }
  window.addEventListener("resize", centerTurn);
  function accept(s, force = false) {
    if (!force && state && (!s || state.run_id !== s.run_id || state.revision > s.revision)) return;
    if (
      !state ||
      !s ||
      s.round !== state.round ||
      s.retry_count !== state.retry_count ||
      s.run_id !== state.run_id ||
      operator(s, "chat").length !== operator(state, "chat").length ||
      !turn
    ) {
      turn = round(s && operator(s, "chat").at(-1)) || 0;
      attempt = tries(s && operator(s, "chat").at(-1)) || 1;
      tab = "memory";
    }
    state = s;
    render();
  }
  function stepReplay() {
    if (frame < frames.length - 1) frame++;
    playing = playing && frame < frames.length - 1;
    accept(frames[frame], true);
    if (playing) timer = setTimeout(stepReplay, state.observation.missing?.includes("E03") ? 3000 : 1300);
  }
  async function request(path, data) {
    const options = { cache: "no-store", signal: AbortSignal.timeout(15000) };
    if (data) {
      options.method = "POST";
      options.headers = { "Content-Type": "application/json" };
      if (csrf) options.headers["X-CSRF-Token"] = csrf;
      options.body = JSON.stringify(data);
    }
    const r = await fetch(path, options);
    if (!r.ok) {
      const error = new Error(String(r.status));
      error.code = (await r.json()).error;
      throw error;
    }
    return r.status === 204 ? null : r.json();
  }
  function problem(e) {
    const blocked = ["live_preflight_failed", "live_not_authorized"].includes(e.code);
    const auth = e.message === "401" || (e.message === "403" && !blocked);
    const unavailable = e.message === "404" || e.message === "410";
    const text = blocked
      ? "Live 실행 전에 설정 또는 합성 과제를 확인할 수 없어 요청을 차단했습니다."
      : auth
        ? "인증을 확인할 수 없습니다. 작업자 터미널의 비공개 주소로 다시 여세요."
        : e.code === "busy"
          ? "다른 실행이 진행 중입니다. 종료 후 다시 시도하세요."
          : e.message === "409"
            ? "먼저 접수된 명령이 있습니다. 현재 상태를 다시 확인하세요."
            : unavailable
              ? "보관 기한이 지났거나 실행을 찾을 수 없습니다."
              : "연결 또는 접수 여부를 확인할 수 없습니다. 자동으로 재실행하지 않습니다.";
    $("#notice").innerHTML = text + (auth ? "" : control("recover", "현재 상태 조회"));
    $("#notice").hidden = false;
    if (!state) {
      $("#controls").innerHTML = "";
      $("#intro").hidden = true;
      if (document.body.dataset.mode === "live")
        $(".out").textContent = blocked ? "Live · 전송 차단" : "Live · 전송 미확인";
    }
    window.scrollTo(0, 0);
    if (auth || unavailable) {
      $("#work").hidden = true;
      $("#intro").hidden = true;
      $("#controls").innerHTML = "";
      $("#source").textContent = "연결 미확인";
    }
  }
  async function sync(current = false) {
    clearTimeout(timer);
    const seq = ++epoch;
    try {
      const s = await request(current ? "/runs/current" : "/runs/" + state.run_id);
      if (epoch !== seq) return;
      $("#notice").hidden = true;
      const unchanged =
        state &&
        s &&
        s.run_id === state.run_id &&
        s.revision === state.revision &&
        s.external_requests === state.external_requests &&
        !current;
      if (!unchanged) accept(s, current);
      else if (s.phase === "running" || s.phase === "stopping") $("#controls").innerHTML = buttons(s);
      if (!s) return;
      if (s.phase === "waiting") timer = setTimeout(() => sync(), s.idle_ms + 150);
      else if (!s.allowed.includes("reset")) timer = setTimeout(() => sync(), 1000);
    } catch (e) {
      if (epoch === seq) problem(e);
    }
  }
  async function act(id) {
    if (sending) return;
    if (id === "reset") {
      ++epoch;
      clearTimeout(timer);
      playing = false;
      accept(null, true);
      $("#notice").hidden = true;
      window.scrollTo(0, 0);
      return;
    }
    if (replay) {
      clearTimeout(timer);
      if (id === "auto" || id === "start") {
        frame = 0;
        frames = replay[$("#scenario").value];
        playing = id === "auto";
        accept(frames[0], true);
        if (playing) timer = setTimeout(stepReplay, 400);
      } else if (id === "continue") {
        playing = !playing;
        if (playing) stepReplay();
        else render();
      } else if (id === "next") stepReplay();
      return;
    }
    sending = true;
    ++epoch;
    clearTimeout(timer);
    try {
      if (id === "recover") {
        setSession(await request("/session"));
        await sync(true);
      } else if (!state) {
        if (id !== "start" && id !== "auto") return;
        const pace = id === "start" ? "step" : "continuous";
        const mode = $("#mode").value;
        const config = { mode, pace, scenario: $("#scenario").value };
        if (mode === "live") {
          if (!live || !$("#live-consent").checked) return;
          const { model, fixture, source_revision } = live;
          Object.assign(config, { scenario: "normal", consent: true, model, fixture, source_revision });
        }
        $("#live-consent").checked = false;
        $("#mode").disabled = $("#live-consent").disabled = $("#auto").disabled = $("#start").disabled = true;
        const ticket = await request("/starts", config);
        await request("/runs", ticket);
        await sync(true);
      } else {
        const target = "/runs/" + state.run_id;
        if (id === "refresh") await request(target + "/refresh", {});
        else
          await request(target + "/commands", {
            command_id: crypto.randomUUID(),
            expected_revision: state.revision,
            action: id,
          });
        await sync();
      }
    } catch (e) {
      problem(e);
    } finally {
      $("#mode").disabled = $("#live-consent").disabled = false;
      sending = false;
    }
  }
  $("#scenario").onchange = (e) => ($("#description").textContent = scenarios[e.target.value][1]);
  $("#mode").onchange = setupMode;
  $("#live-consent").onchange = gateStart;
  document.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    if (b.id) return void act(b.id);
    if (b.dataset.tab) tab = b.dataset.tab;
    else {
      turn = Number(b.dataset.turn || b.dataset.jump);
      attempt =
        Number(b.dataset.try) ||
        tries(
          operator(state, "chat")
            .filter((m) => round(m) === turn)
            .at(-1),
        ) ||
        1;
      tab = b.dataset.jump && toolName(evidence(turn)) === "read_spec" ? "tool" : "memory";
    }
    render();
  });
  async function connect() {
    if (replay) {
      document.body.classList.add("offline");
      render();
      return;
    }
    try {
      let token = location.hash.slice(1);
      if (token) history.replaceState(null, "", "/");
      setSession(await request("/session", token ? { token } : null));
      token = "";
      await sync(true);
      window.addEventListener("focus", () => {
        if (state && !sending) sync();
      });
      window.addEventListener("pageshow", (e) => {
        if (e.persisted && !sending) sync(true);
      });
    } catch (e) {
      problem(e);
    }
  }
  connect();
})();
