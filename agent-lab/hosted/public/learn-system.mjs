// Static diagrams of the two implemented paths. This view never dispatches a run.
const icons = {
  tablet: '<rect x="4" y="2" width="16" height="20" rx="3"/><path d="M10 19h4M10 7l5 4-5 4z"/>',
  worker: '<path d="M12 2 3 6v5q0 7 9 11 9-4 9-11V6zM8 12l3 3 5-6"/>',
  job: '<circle cx="12" cy="12" r="9.5"/><path d="M10 7.5 16 12l-6 4.5z"/>',
  sdk: '<path d="M5 8v8m3-11h8M5 8q0 4 4 4h7"/><circle cx="5" cy="5" r="3"/><circle cx="5" cy="19" r="3"/><circle cx="19" cy="5" r="3"/><circle cx="19" cy="12" r="3"/>',
  log: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7 8 3 3-3 3m5 1h5"/>',
  db: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0"/>',
  proto: '<path d="M9 3H7a2 2 0 0 0-2 2v4l-3 3 3 3v4a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v4l3 3-3 3v4a2 2 0 0 1-2 2h-2M9 10h6m-6 4h6"/>',
  receive: '<path d="M12 2v12m-4-4 4 4 4-4M6 7H4l-2 8v6h20v-6l-2-8h-2M2 15h5l2 3h6l2-3h5"/>',
  filter: '<path d="M2 4h20l-8 10v5l-4 2v-7z"/>',
  export: '<path d="m8 8 4-4 4 4m-4-4v11M4 13v7h16v-7"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  arrow: '<path d="M2 12h19m-6-6 6 6-6 6"/>'
};

function icon(name, size = 23) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${icons[name]}</svg>`;
}

const hosted = [
  ["request", "tablet", "실행 요청", "태블릿", "비교 화면에서 A 또는 B 시작",
    "비교 화면은 모드와 요청 ID를 보냅니다. Live는 실행마다 동의를 받습니다. 이 학습 화면은 저장된 기록이나 사이트에 내장된 JSON 예시를 읽기만 합니다."],
  ["request", "worker", "실행 제어", "Sites Worker", "사용자를 확인하고 작업 요청",
    "사이트가 권한과 한도를 확인한 뒤 GitHub에 지정된 워크플로 실행을 요청합니다. 브라우저에서 GitHub 토큰으로 작업을 요청하지 않습니다."],
  ["request", "job", "에이전트 실행", "GitHub Actions", "Controller가 모델과 도구 호출",
    "A와 B가 각각 별도 작업에서 실행됩니다. Live에서는 Mock 사전 점검을 통과하면 OpenAI를 호출합니다. SDK는 실행 중 같은 Python 프로세스에서 동작합니다."],
  ["emit", "sdk", "실행 중 계측", "OTel SDK", "Span과 Log를 메모리에 수집",
    "SDK의 SimpleSpanProcessor와 SimpleLogRecordProcessor가 각각 종료된 Span과 발행된 Log를 메모리로 내보냅니다. 실행 후 snapshot()이 두 배열을 JSON으로 정리합니다."],
  ["transfer", "log", "결과 전달", "Actions 작업 로그", "정제된 JSON을 나눠 출력",
    "공개 작업 로그에는 합성 과제의 정제된 기록을 남깁니다. 결과 조회 시 Worker가 TABLET_PART의 순서와 TABLET_END의 길이, 요청 ID와 필드를 확인해 조립합니다."],
  ["store", "db", "저장 · 조회", "사이트 DB · D1", "Worker가 저장하고 화면이 조회",
    "비교 실행별로 runs.record에 SDK 기록과 코드 버전, 평가를 묶습니다. pairs는 두 실행 ID를 연결합니다. 화면은 Worker를 통해 본인 기록을 조회합니다."]
];

const local = [
  ["emit", "sdk", "실행 중 계측", "OTel SDK", "A의 분석과 평가를 별도 Trace로 수집",
    "로컬 실습은 Mock으로 분석을 수행합니다. 평가자는 분석을 마치고 수집된 근거를 읽은 뒤 판정을 별도 Trace에 남깁니다."],
  ["transfer", "proto", "전송 준비", "OTLP 인코더", "Trace와 Log를 Protobuf로 변환",
    "실행 후 Python 코드가 종료된 SDK Span과 Log를 읽어 encode_spans와 encode_logs로 두 요청을 만듭니다. Span의 Event도 함께 들어갑니다."],
  ["transfer", "receive", "gRPC 수신", "Collector · Receiver", "두 요청을 신호별로 분리",
    "OTLP 수신기가 TraceService.Export와 LogsService.Export를 각각 받아 traces와 logs 파이프라인에 전달합니다. 두 요청은 서로 다른 시점에 도착할 수 있습니다."],
  ["transfer", "filter", "변환", "Collector · Processor", "허용된 속성을 남기고 시각 보존",
    "memory_limiter가 메모리 사용량을 제한하고 transform/lab이 허용된 키를 선별합니다. 나노초 시각과 Log 이벤트 이름은 조회를 위해 보조 속성에도 남깁니다."],
  ["store", "export", "직접 적재", "MongoDB Exporter", "Span과 Log를 문서 단위로 저장",
    "Collector에 포함한 Exporter가 agent_lab_p09 DB에 씁니다. 이 실습에서는 같은 Span 안에 같은 종류의 Log가 하나라는 조건으로 중복 저장을 막습니다."],
  ["store", "db", "조회 · 집계", "MongoDB", "버전별 뷰에서 근거와 판정 연결",
    "spans_v11과 logs_v11에서 분석을 복원합니다. 별도 평가 Trace는 실행 ID와 마지막 모델 Span ID 등을 맞춰 연결합니다. 필수 근거가 누락되면 판정을 보류합니다."]
];

function step([tone, symbol, stage, name, label, detail], index, all) {
  return `<li class="sys-node sys-${tone}">
    <details name="sys-steps">
      <summary>
        <span class="sys-icon">${icon(symbol)}</span>
        <span class="sys-label"><span class="sys-kicker">0${index + 1} · ${stage}</span>
          <strong>${name}</strong></span>
        <span class="sys-toggle">${icon("plus", 18)}</span>
        <span class="sys-note">${label}</span>
      </summary>
      <p>${detail}</p>
    </details>
    ${index + 1 < all.length ? `<span class="sys-arrow">${icon("arrow", 26)}</span>` : ""}
  </li>`;
}

export function systemView(lane = "hosted") {
  const mongo = lane === "local";
  const steps = mongo ? local : hosted;
  return `<section class="sys-shell" aria-label="계측 데이터의 이동과 저장">
    <div class="sys-top">
      <div><h2>${mongo ? "Collector가 두 종류의 신호를 저장하는 과정" : "태블릿에서 실행한 기록이 돌아오는 과정"}</h2>
        <p>${mongo ? "별도 로컬 실험입니다. A의 Mock 기록으로 검증했으며 B는 검증 전입니다." : "비교 실행은 SDK 스냅샷을 사용합니다. Collector와 MongoDB는 로컬 실험에서만 사용합니다."}</p>
      </div>
      <div class="sys-switch" role="group" aria-label="시스템 경로 선택">
        <button type="button" data-lane="hosted" aria-pressed="${!mongo}">태블릿 실행</button>
        <button type="button" data-lane="local" aria-pressed="${mongo}">로컬 실험</button>
      </div>
    </div>
    <ol class="sys-map">${steps.map(step).join("")}</ol>
    <div class="sys-data">
      <h3>${mongo ? "MongoDB · 두 컬렉션" : "D1 · 비교 실행 한 건의 JSON"}</h3>
      <div class="sys-join">
        <div><b>Span</b><code>${mongo ? "otel_traces" : "record.snapshot.spans[]"}</code>Event는 Span 안의 <code>events[]</code>에 포함</div>
        <div class="sys-key"><b>두 ID가 모두 일치</b><code>trace_id + span_id</code></div>
        <div><b>Log</b><code>${mongo ? "otel_logs" : "record.snapshot.logs[]"}</code>도구 결과와 보고서는 <code>body</code>에 저장</div>
      </div>
      <p>${mongo ? "예를 들어 A의 3차 도구 Span과 사양 근거 E03의 Log는 두 ID가 같습니다. 다음 모델 Span의 입력 Event에서 E03을 다시 찾을 수 있습니다." : "도구 결과는 도구 Span에, 최종 보고서는 루트 Span에 연결됩니다. 보고서의 body.model_span_id가 마지막 모델 호출을 가리킵니다."}</p>
    </div>
  </section>`;
}
