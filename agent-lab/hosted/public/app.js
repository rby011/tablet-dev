"use strict";
(() => {
  const $ = (selector) => document.querySelector(selector);
  const escape = (value) => String(value ?? "—").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const fmt = (n) => Number.isFinite(n) ? n.toLocaleString("ko-KR") : "—";
  const date = (value) => new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul", month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false
  }).format(new Date(value));
  const errors = {
    busy:"다른 분석이 진행 중입니다. 진행 중인 기록을 확인하세요.",
    daily_limit:"오늘 선택한 모드의 실행 한도에 도달했습니다. 한국 시간 자정에 초기화됩니다.",
    not_connected:"새 분석을 시작하려면 GitHub 연결 설정을 확인하세요.",
    expired:"GitHub 연결이 만료되었습니다. 연결 설정에서 갱신하세요.",
    forbidden:"접근 권한을 확인하세요. 다시 로그인하거나 GitHub 연결을 갱신해야 할 수 있습니다.",
    configuration:"실행 환경을 확인할 수 없습니다. GitHub 연결 설정을 확인하세요.",
    invalid_input:"실행 설정이 올바르지 않습니다. 화면을 새로고침해 주세요.",
    not_found:"해당 실행 기록을 찾을 수 없습니다.",
    unknown:"접수 여부가 불확실합니다. 중복 과금을 피하려면 기존 기록을 먼저 확인하세요.",
    unavailable:"서버에 연결하지 못했습니다. 잠시 후 새로고침해 주세요.",
  };
  const statuses = {starting:"접수 중",queued:"실행 대기",running:"분석 중",completed:"분석 완료",failed:"실행 실패",unknown:"상태 미확인"};
  const grades = {correct:"정답",incorrect:"오답",pending:"평가 대기",ineligible:"평가 제외",error:"평가 오류"};
  const labels = {run_test:"실패 재현",read_file:"테스트 확인",read_spec:"사양 조회",search_code:"구현 검색"};
  const checks = {reproduction:"테스트 실패 재현",specification:"사양 인용",cause:"원인 코드 인용",suggestion:"수정 방향",question:"남은 질문"};
  const known = (dict,key) => Object.hasOwn(dict,key) ? dict[key] : "미확인";
  const isActive = (run) => ["starting","queued","running","unknown"].includes(run.status) && Date.now()-run.started<900000;
  const isSample = (run) => ["sample7","sample8"].includes(run.id);
  const title = (run) => isSample(run) ? "예시 #"+run.id.at(-1)+" · "+(run.id==="sample8"?"병합 후":"병합 전")
    : (run.mode==="live"?"Live":"Mock")+" · "+date(run.started);
  const attr = (s,k) => s?.attributes?.[k];
  const op = (s) => attr(s,"gen_ai.operation.name");
  const round = (s) => attr(s,"lab.round");
  const attempt = (s) => attr(s,"lab.attempt");
  const toolName = (s) => attr(s,"gen_ai.tool.name");
  const inputs = (s) => attr(s?.events?.find((e) => e.name==="lab.input.ready"),"lab.evidence.ids") ?? [];
  const duration = (s) => Math.round((Number(s.end_ns)-Number(s.start_ns))/1e6);
  const pill = (name,warn=false) => `<span class="pill${warn?" warn":""}">${escape(name)}</span>`;
  const stat = (key,val) => `<div class="rowdata"><span>${escape(key)}</span><b>${escape(val)}</b></div>`;
  const metric = (key,val) => `<div class="cell"><small>${escape(key)}</small><strong>${escape(val)}</strong></div>`;
  const fold = (name,obj) => `<details><summary>${escape(name)}</summary><pre>${escape(JSON.stringify(obj,null,2))}</pre></details>`;
  const panel = (name,body) => `<section class="subpanel"><h4>${escape(name)}</h4>${body}</section>`;
  const hint = (message) => `<div class="hint">${escape(message)}</div>`;

  let session, selection, record, timer, pending;
  let mode = "mock", tab = "trace", index = 0, generation = 0, submitting = false;
  const checkbox = $("#consent");
  const expired = () => session?.expires && session.expires <= Date.now();
  const connected = () => session?.connected && !expired();
  const active = () => session?.runs.find(isActive);
  function notice(message="") {
    $("#alert").textContent = message;
    $("#alert").hidden = !message;
  }
  function controls() {
    const live = mode==="live";
    const running = active();
    $("#connection").textContent = !session ? "연결 확인 중" : connected() ? "GitHub 연결됨" : "연결 필요";
    $("#connect").hidden = false;
    $("#connect").title = session?.expires ? "만료 "+date(session.expires)+" KST" : "GitHub 연결 설정";
    $("#quota").textContent = session ? `오늘 Live ${session.remaining}/${session.limit}회 남음 · KST` : "";
    for(const item of ["live","mock"]) {
      $("#"+item).setAttribute("aria-pressed", String(mode===item));
      $("#"+item).disabled = submitting;
    }
    $("#agreement").hidden = !live;
    checkbox.disabled = submitting || !!running || !!pending || !connected() || !session?.remaining;
    $("#mode-help").textContent = live ?
      "합성 과제와 도구 결과를 gpt-5.4-mini에 전송합니다. 최대 10회, 요청당 출력 1,024토큰, 활성 시간 120초입니다. 정제한 관측 기록은 GitHub에 공개됩니다." :
      "모의 모델로 연속 실행합니다. OpenAI 비용은 없습니다. 정제한 관측 기록은 GitHub에 공개됩니다.";
    $("#start").disabled = submitting || !!running || !!pending || !connected() || (live && (!checkbox.checked || !session.remaining));
    $("#start span").textContent = submitting ? "접수 중" : pending ? "접수 확인 중" : running ? "분석 진행 중" :
      !session ? "연결 확인 중" : !connected() ? "GitHub 연결 필요" : live && !session.remaining ? "오늘의 Live 한도 소진" : (live?"Live":"Mock")+" 분석 실행";
    $("#activity").innerHTML = running ?
      `<div class="notice">${escape(title(running))} · ${known(statuses,running.status)}　완료되면 결과가 표시됩니다. <button id="current">기록 보기</button></div>` :
      session && !connected() ? '<div class="notice">이전 기록을 볼 수 있습니다. 새 분석을 시작하려면 <a href="/connect">GitHub를 연결</a>하세요.</div>' : "";
  }
  const lines = ([start,end])=>start===end?start+"행":start+"~"+end+"행";
  function report(state) {
    const r = state.report;
    if (!r) return hint("채택된 진단이 없습니다. 종료 사유 · "+state.stop_reason);
    const sources = r.cited_sources.map((c)=>c.evidence_id+(c.lines ? " ("+lines(c.lines)+")" : "")).join(" · ");
    return stat("원인", known({bot_review_included:"봇 리뷰를 계산에 포함", insufficient_evidence:"근거 부족", other:"기타"},r.diagnosis_code)) +
      stat("수정 방향",known({filter_humans_before_min:"사람의 리뷰만 남긴 뒤 최초 시각 선택",request_more_evidence:"추가 근거 요청",other:"기타"},r.suggestion_code)) +
      stat("남은 질문",r.open_question==="no_human_review" ? "사람 리뷰가 하나도 없다면?" : r.open_question ? "기타" : "없음") +
      stat("인용 근거",sources||"없음");
  }
  function meaning(log) {
    const f = log.body.facts;
    switch (toolName(log)) {
      case "run_test": return `기대값 ${f.expected_minutes}분, 실제 ${f.actual_minutes}분. 도구 실행은 성공했지만 테스트 단언이 실패했습니다.`;
      case "read_file": return `PR 생성 ${f.created_at} · 첫 봇 리뷰 ${f.first_bot_at} · 첫 사람 리뷰 ${f.first_human_at}`;
      case "read_spec": return "PR 생성부터 최초 사람 리뷰까지의 경과 시간을 측정합니다. 자동화 도구와 봇은 제외합니다.";
      case "search_code": return "검토자 유형을 구분하기 전에 가장 이른 리뷰 시각을 선택합니다.";
      default: return "근거 미확인";
    }
  }
  function step(model) {
    const {state, snapshot} = record;
    const n = round(model);
    const tool = model.status_code===2 ? null : snapshot.spans.filter((s)=>op(s)==="execute_tool" && round(s)===n).at(-1);
    const log = tool && snapshot.logs.find((l)=>l.event_name==="lab.evidence" && l.span_id===tool.span_id);
    const name = tool ? known(labels,toolName(tool)) : model.status_code===2 ? "호출 실패" : n===state.round && state.report ? "최종 진단" : "응답 미채택";
    return {tool,log,name};
  }
  function trace(models) {
    if(!models.length) return hint("기록된 모델 호출이 없습니다.");
    const buttons = models.map((m,i)=>`<button data-step="${i}" aria-pressed="${index===i}"><b>${escape(round(m))}차</b><span>${step(m).name}<small>입력 ${fmt(attr(m,"lab.message_count"))}개${attempt(m)>1?" · 재시도":""}</small></span></button>`).join("");
    const m = models[index];
    const {state,snapshot} = record;
    const {tool,log,name} = step(m);
    const count = attr(m,"lab.message_count");
    const ids = inputs(m);
    const calls = snapshot.logs.filter((l)=>l.event_name==="lab.evidence" && ids.includes(attr(l,"lab.evidence.id")));
    const messageId = (i) => "M"+String(i).padStart(2,"0");
    const before = stat("메시지",fmt(count)+"개") + stat("M01 · M02","분석 지침과 질문") +
      (calls.length ? calls.map((l,i)=>{
        const pair=count===2+2*calls.length?messageId(3+2*i)+" · "+messageId(4+2*i):"근거";
        return stat(pair,known(labels,toolName(l))+" · "+attr(l,"lab.evidence.id"));
      }).join("") :
        "<p>이 요청에 전달된 근거가 없습니다.</p>");
    let after = "", tail="";
    if (tool) {
      after = stat("선택한 도구",toolName(tool))+stat("도구 시도",attempt(tool));
      if (log) {
        const id=attr(log,"lab.evidence.id");
        const first = models.find((model)=>inputs(model).includes(id));
        after += stat(id,log.body.source_id+(log.body.lines?" · "+lines(log.body.lines):""))+
          stat("첫 입력",first ? round(first)+"차" : "없음")+
          stat("최종 인용",!state.report?"보고서 없음": state.report.cited_sources.some((c)=>c.evidence_id===id)?"인용함":"미인용");
        tail=`<div class="meta"><b>${escape(id)} · 도구 결과</b><p>${escape(meaning(log))}</p></div>`;
      } else after+=hint("도구 결과를 확인할 수 없습니다.");
    } else if (m.status_code===2) after = hint("모델 호출 실패 · "+(attr(m,"error.type")??"오류"));
    else after = report(state);
    return `<div class="split"><div class="timeline" aria-label="모델 호출 순서">${buttons}</div>
      <section class="pane"><div class="row"><h3>${escape(round(m))}차 · ${name}</h3>${pill(fmt(duration(m))+" ms")}</div>
      <div class="group">${panel("입력 Memory",before)}${panel("모델 응답",after)}</div>${tail}
      ${fold("모델 Span · 입력 Event",m)}${tool?fold("도구 Span",tool):""}${log?fold("근거 Log",log):""}</section></div>`;
  }
  const tokens = (s,k)=>attr(s,"gen_ai.usage."+k);
  const available = (v)=>Number.isSafeInteger(v)&&v>=0;
  function aggregate(models) {
    let read=0,total=0,pairs=0,input=0,output=0,measured=0;
    for(const m of models){
      const i=tokens(m,"input_tokens"),o=tokens(m,"output_tokens"),c=tokens(m,"cache_read.input_tokens");
      if(available(i)&&available(o)){ input+=i;output+=o;measured++; }
      if(available(i)&&available(c)&&c<=i){ read+=c;total+=i;pairs++; }
    }
    return {input,output,measured,read,total,pairs,pct:total?(100*read/total).toFixed(2)+"%":"—"};
  }
  function otel(models,root,usage) {
    const {snapshot}=record;
    const maximum = Math.max(1,...models.map((s)=>tokens(s,"input_tokens")??0));
    const rows = models.map((s)=>{
      const i=tokens(s,"input_tokens"),o=tokens(s,"output_tokens"),c=tokens(s,"cache_read.input_tokens");
      const bar = available(i) && available(c) ? `<svg viewBox="0 0 100 7" aria-hidden="true" class="bar" preserveAspectRatio="none"><rect width="${i/maximum*100}" height="7" fill="#abdccc"/><rect width="${c/maximum*100}" height="7" fill="#087e70"/></svg>` : "";
      return `<tr><th scope="row">${fmt(round(s))}·${fmt(attempt(s))}</th><td>${fmt(i)}</td><td>${fmt(o)}</td><td>${fmt(c)}</td><td class="plot">${bar}</td><td>${fmt(duration(s))}</td></tr>`;
    }).join("");
    return `<section class="pane"><h3>모델 요청별 사용량</h3>
      <div class="measure"><span>입력 중 캐시 재사용　<b>${usage.pct}</b></span><span>${usage.pairs ? fmt(usage.read)+" / "+fmt(usage.total)+" 토큰" : "캐시 관측값 없음"}</span></div>
      <table><thead><tr><th>차수·시도</th><th>입력</th><th>출력</th><th>캐시</th><th class="plot">캐시 / 전체 입력</th><th>ms</th></tr></thead><tbody>${rows}</tbody></table>
      <small>캐시는 전체 입력에 포함됩니다. 0은 재사용 없음, —는 관측값 없음입니다.</small>
      <div class="group">${panel("OpenTelemetry SDK",stat("Span",snapshot.spans.length)+stat("Event",snapshot.spans.reduce((n,s)=>n+s.events.length,0))+stat("Log",snapshot.logs.length)+stat("분석 trace",root?.trace_id))}
      ${panel("호출 집계",stat("사용량 수집",usage.measured+" / "+models.length)+stat("캐시 표본",usage.pairs+" / "+models.length)+stat("외부 전송",record.state.external_requests+"회")+stat("재시도",record.state.retry_count+"회"))}</div>
      ${fold("정제된 SDK 전체 기록",snapshot)}</section>`;
  }
  function scoring() {
    const {grade,state}=record;
    const tests=grade.checks?Object.entries(checks).map(([key,name])=>stat(name,grade.checks[key]?"충족":"미충족")).join(""):"<p>채점 결과가 없습니다.</p>";
    return `<section class="pane"><div class="row"><h3>진단 평가</h3>${gradePill(grade)}</div><div class="group">
      ${panel("모델의 결론",report(state))}${panel("규칙별 판정",tests)}</div>
      ${grade.checks?.question===false?hint("사람 리뷰가 하나도 없을 때 어떻게 처리할지 미해결 질문으로 남겨야 합니다."):""}
      <p>분석 완료와 정답 판정은 별개입니다. 다섯 조건을 모두 충족해야 정답입니다.</p>
      ${fold("독립 평가 결과",grade)}</section>`;
  }
  function gradePill(grade) {
    const score = grade.checks ? " · "+Object.values(grade.checks).filter(Boolean).length+"/5":"";
    return pill(known(grades,grade.label??grade.status)+score,grade.label!=="correct");
  }
  function render() {
    const run=session.runs.find((r)=>r.id===selection);
    const gh=$("#github");
    gh.hidden=!Number.isSafeInteger(run?.ghid);
    gh.removeAttribute("href");
    if (!gh.hidden) gh.href="https://github.com/rby011/tablet-dev/actions/runs/"+run.ghid;
    $("#inspector").hidden=!record;
    if (!record) {
      const msg=!run?"표시할 기록이 없습니다.":isActive(run)?(connected()?"GitHub Actions 완료를 기다리고 있습니다. 5초마다 상태를 확인합니다.":"실행 상태를 확인하려면 GitHub 연결을 갱신하세요."):
        run.status==="failed"?"분석 기록을 받지 못했습니다. GitHub에서 실행 단계를 확인하세요.":
        run.status!=="completed"?errors.unknown:"결과를 불러오는 중입니다.";
      $("#summary").innerHTML=`<div class="empty">${escape(msg)}</div>`;
      return;
    }
    const {state,grade,snapshot}=record;
    const models=snapshot.spans.filter((s)=>op(s)==="chat");
    const root=snapshot.spans.find((s)=>op(s)==="invoke_agent");
    const usage=aggregate(models);
    const summary=metric("모델 / 도구",fmt(state.llm_call_count)+" / "+fmt(state.tool_call_count))+
      metric("Memory",fmt(state.message_count)+"개")+metric("활성 시간",fmt(attr(root,"lab.active_ms"))+" ms")+
      metric("입력 / 출력",usage.measured?fmt(usage.input)+" / "+fmt(usage.output):"—")+metric("캐시 재사용",usage.pct);
    $("#summary").innerHTML=`<div class="heading row"><b>${state.phase==="completed"?"분석 완료":"분석 중단"}</b>${gradePill(grade)}
      <small>${run.mode==="live"?"gpt-5.4-mini":"Mock"} · ${escape(date(run.started))} KST</small></div><div class="grid">${summary}</div>`;
    document.querySelectorAll("[data-tab]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.tab===tab)));
    $("#detail").innerHTML=tab==="trace"?trace(models):tab==="otel"?otel(models,root,usage):scoring();
    const selected=$(".timeline [aria-pressed=true]");
    if (selected) {
      const rail=selected.parentNode;
      rail.scrollLeft = selected.offsetLeft-rail.offsetLeft-(rail.clientWidth-selected.offsetWidth)/2;
    }
  }
async function api(path,body) {
    const options={cache:"no-store",redirect:"error",signal:AbortSignal.timeout(25000)};
    if (body) {
      options.method="POST";
      options.headers={"Content-Type":"application/json","X-CSRF-Token":session.csrf};
      options.body=JSON.stringify(body);
    }
    const response=await fetch("/api/"+path,options);
    const json=await response.json();
    if(!response.ok) throw new Error(json.error||"unavailable");
    return json;
  }
  const errorText = (e)=>Object.hasOwn(errors,e.message)?errors[e.message]:errors.unavailable;
  function selectRun(id) {
    selection=id;
    record=null;
    index=0;
    tab="trace";
  }
  function display(updateDetail=true) {
    const menu=$("#runs");
    menu.replaceChildren(...session.runs.map((r)=>new Option(title(r)+" · "+known(statuses,r.status),r.id)));
    menu.value=selection;
    menu.disabled=submitting || !session.runs.length;
    controls();
    if(updateDetail) render();
  }
  // Only the opaque request ID and timestamp survive a reload. Never replay a POST.
  function remember(item) {
    pending=item;
    try {
      if(item) sessionStorage.setItem("lab.pending",JSON.stringify(item));
      else sessionStorage.removeItem("lab.pending");
    } catch {}
  }
  async function refresh(message="",justQueued=null) {
    if(submitting) return;
    clearTimeout(timer);
    const token=++generation;
    const reload=$("#reload");
    reload.disabled=true;
    try {
      const data=await api("session");
      if(token!==generation) return;
      session=data;
      if(pending) {
        if(data.runs.some((r)=>r.id===pending.id)) {
          selectRun(pending.id);
          remember(null);
        } else {
          message=errors.unknown;
          if(Date.now()-pending.at>60000) remember(null);
        }
      }
      if(!session.runs.some((r)=>r.id===selection)) selectRun(session.runs[0]?.id);
      const ids=new Set();
      if(selection && !record) ids.add(selection);
      if(connected() && active()) ids.add(active().id);
      // The receipt can precede GitHub's run title. Render the queue and quota
      // immediately, then perform the first metadata check on the normal poll.
      ids.delete(justQueued);
      if(!record) display();
      const results=await Promise.allSettled([...ids].map(id=>api("runs/"+encodeURIComponent(id))));
      if(token!==generation) return;
      for(const result of results) {
        if(result.status==="rejected") {
          message=errorText(result.reason);
          continue;
        }
        const {run,record:detail}=result.value;
        const i=session.runs.findIndex((r)=>r.id===run.id);
        if(i!==-1) session.runs[i]=run;
        if(run.id===selection && detail) record=detail;
      }
      display(!record || ids.has(selection));
      notice(message);
    } catch(e) {
      if(token===generation) notice(errorText(e));
    } finally {
      if(token===generation) {
        reload.disabled=false;
        controls();
        if(!document.hidden && (pending || (active() && connected()))) timer=setTimeout(refresh,5000);
      }
    }
  }
  $("#start").onclick=async ()=>{
    controls();
    if(submitting || $("#start").disabled) return;
    const id=crypto.randomUUID();
    const request={id,mode,consent:mode==="live" && checkbox.checked};
    clearTimeout(timer);
    generation++;
    submitting=true;
    remember({id,at:Date.now()});
    checkbox.checked=false;
    $("#runs").disabled=true;
    $("#reload").disabled=true;
    controls();
    notice();
    let message="", justQueued=null;
    try {
      const {run}=await api("runs",request);
      if (run.status==="queued") justQueued=run.id;
      remember(null);
      selectRun(run.id);
      session.runs.unshift(run);
      display();
    } catch(e) {
      if(Object.hasOwn(errors,e.message) && !["unknown","unavailable"].includes(e.message)) {
        remember(null);
        message=errorText(e);
      } else message=errors.unknown;
    } finally {
      submitting=false;
      $("#runs").disabled=false;
      await refresh(message,justQueued);
    }
  };
  $("#runs").onchange=(event)=>{
    selectRun(event.target.value);
    render();
    refresh();
  };
  $("#activity").onclick=(event)=>{
    if(event.target.id==="current" && active()){
      selectRun(active().id);
      display();
      refresh();
    }
  };
  for(const id of ["mock","live"]) $("#"+id).onclick=()=>{
    mode=id;
    checkbox.checked=false;
    controls();
  };
  checkbox.onchange=controls;
  $("#detail").onclick=(event)=>{
    const button=event.target.closest("[data-step]");
    if(button) {
      index=Number(button.dataset.step);
      render();
      if(event.detail===0) $(".timeline [aria-pressed=true]")?.focus();
    }
  };
  document.querySelectorAll("[data-tab]").forEach((b)=>b.onclick=()=>{
    tab=b.dataset.tab;
    render();
  });
  $("#reload").onclick=()=>refresh();
  window.addEventListener("focus",()=>refresh());
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden) clearTimeout(timer);
    else refresh();
  });
  try {
    const last=JSON.parse(sessionStorage.getItem("lab.pending"));
    if(last && typeof last.id==="string" && Number.isFinite(last.at)) pending=last;
  } catch {}
  refresh();
})();
