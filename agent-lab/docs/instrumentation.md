# 5회 호출에서 OpenTelemetry를 어디에 넣을까

> 아래 표기와 의사코드는 P06의 계측 시점을 설명한다. P07의 [공통 스키마 변환표](common-schema.md#기존-예시를-v1으로-읽는-법)에서 span 이름, 종료 사유 배열과 도구 속성의 변경을 확인한다.

[실습 안내](../README.md) · [모델과 메모리](agent-loop.md) · [A안의 기록 형식](otel-evidence.md) · [차수별 HTML](../examples/review-wait/otel-guide.html) · [Python 실험 결과](../experiments/2026-12-31.md#5-python에서-자동-계측과-직접-계측-비교)

**P06 설계 제안**　Controller는 분석 한 건을, LLM Client는 모델에 한 번 요청하는 구간을, Tool Manager는 도구를 한 번 실행하는 구간을 감싼다. 세 곳에서 범위를 정하면 SDK가 시간과 부모 관계를 기록한다. **모델이 요청한 행동, Controller가 채택한 행동, 실제 도구 실행 결과**는 각각 다른 시점에 알 수 있다.

## 한눈에 보는 삽입 위치

| 코드 위치 | span 시작 | 진행 중 직접 기록 | span 종료 |
| --- | --- | --- | --- |
| **Agent Controller** · `analyze()` | 요청을 받아 실행 ID를 발급한 직후, 모드 검증과 메모리 초기화 전 `analysis` 시작 | 모델 응답을 검증한 뒤 `decision`. 마지막 답변을 채택하면 `lab.report` 로그 1건 | 정상·실패·한도 초과 모두 최종 상태와 누적 횟수를 확정한 뒤 종료 |
| **LLM Client** · `invoke_once()` | Controller가 예산을 확인하고 확정된 요청을 넘길 때 시도별 `model` 시작 | 전송 직전 `lab.input.ready`. 응답 직후 종료 사유와 제공된 사용량, 실패 시 오류 유형 | 모델 응답의 메타데이터를 읽거나 호출 오류를 분류한 직후 종료. 행동 판단은 Controller가 담당 |
| **Tool Manager** · `execute_once()` | 도구 시도마다 허용된 이름으로 시작. 인자·접근 범위 검증부터 포함 | 결과를 검증·정제하고 실행 상태와 테스트 결과를 구분. 유효한 근거 ID와 `lab.evidence` 로그 기록 | 근거 로그 발행까지 마치고 결과를 반환할 때 종료. 재시도 대기와 다음 모델 요청은 제외 |

`analysis`가 활성 상태일 때 `model`을 열고 닫은 다음 도구 span을 연다. 두 작업은 **같은 부모를 둔 자식**이다. `model`의 경과 시간에 도구 실행이나 다음 차수의 시간이 들어가지 않는다. 로컬 메모리 읽기와 단순 응답 분류는 첫 실습에서 별도 span을 만들지 않는다.

### 3차를 시간순으로 따라가기

```mermaid
sequenceDiagram
    participant C as Agent Controller
    participant L as LLM Client
    participant T as Tool Manager
    participant O as OTel SDK
    Note over C,O: analysis 활성 상태 · M01~06 확정
    C->>L: 3차 첫 시도
    L->>O: model 시작 · 입력 6개
    L->>O: lab.input.ready · E01, E02
    L->>L: Mock 응답 또는 Live 호출
    L->>O: tool_calls 기록 후 model 종료
    L-->>C: M07 · read_spec 요청
    C->>O: 응답 검증 후 decision · tool
    C->>T: call_003 실행
    T->>O: read_spec 시작
    T->>T: 인자 검증과 KPI-001 조회
    T->>C: 정제한 근거의 ID 요청
    C-->>T: E03 배정
    T->>O: E03 속성과 lab.evidence 로그
    T->>O: read_spec 종료
    T-->>C: M08과 E03 연결 정보
    C->>L: 4차 입력 M01~08 확정
    L->>O: 새 model 시작 후 입력에 E03 포함
```

도구는 Controller가 전달한 실행별 근거 등록 함수를 호출한다. 이 함수는 **도구 span 안에서** E03을 배정한다. 반환 이후 Controller가 M08과 `call_003 → E03`의 관계를 메모리에 보관한다. 여기서 `call_003`은 대화용 ID, `E03`은 근거용 ID다. SDK가 발급한 span ID와는 용도가 다르다.

## 1차부터 5차까지

[요청 JSON](../examples/review-wait/llm-memory-requests.json)의 `request.messages`와 [이전 트레이스](../examples/review-wait/otel-traces.json), [로그](../examples/review-wait/otel-logs.json)를 같은 차수로 대조했다. 모든 시도 번호는 1이다. 각 행은 왼쪽에서 오른쪽으로 읽는다.

| 차수 | LLM Client · `model` 안에서 전송 직전 | LLM Client · 응답 수신 후 | Controller · `analysis`에서 결정 | Tool Manager 또는 Controller · 종료 전 해당 span 안에서 로그 발행 |
| --- | --- | --- | --- | --- |
| 1 | M01–02 · 2개 · `[]` | M03 · `tool_calls` | `tool` · `run_test` | `run_test` → E01. 실행 성공, 단언 실패. 기대 30분, 실제 3분. M04로 반환 |
| 2 | M01–04 · 4개 · E01 | M05 · `tool_calls` | `tool` · `read_file` | `read_file` → E02. PR 10:00, Bot 10:03, 사람 10:30. M06으로 반환 |
| 3 | M01–06 · 6개 · E01, E02 | M07 · `tool_calls` | `tool` · `read_spec` | `read_spec` → E03. KPI-001은 첫 사람 리뷰만 인정. M08로 반환 |
| 4 | M01–08 · 8개 · E01, E02, E03 | M09 · `tool_calls` | `tool` · `search_code` | `search_code` → E04. `review.py` 8~13행에서 필터 없이 `min()` 적용. M10으로 반환 |
| 5 | M01–10 · 10개 · E01, E02, E03, E04 | M11 · `stop` | `finish` · 최종 답변 채택 | Controller가 `analysis`에서 `lab.report` 발행. E03과 E04의 9~12행을 인용. 도구 호출 없음 |

표의 `tool` 옆 이름은 다음 도구 span에서 확인한다. `decision`에는 `lab.round`와 `lab.action`만 기록한다. `tool_calls`는 모델이 보낸 값이고 `tool`은 응답 구조와 호출 ID를 확인한 Controller가 다음 단계로 채택한 값이다. 도구 실행 성공은 그 뒤에 결정된다.

**E03의 첫 등장은 세 번 구분해서 읽는다.** 3차 도구에서 조회하고, 4차 입력에 처음 포함하며, 5차 응답에서 인용한다. 3차 입력에 E03이 있다면 실행 후 메모리로 과거의 입력을 잘못 기록한 것이다. 5차 요청은 메시지 10개이며 M11은 응답을 수신한 뒤 추가된다. 입력 준비 이벤트만으로 전송 성공이나 모델의 실제 판단 근거를 확정할 수 없다.

## 자동으로 기록되는 범위

| 구분 | 활성화 조건 | 기록되는 데이터 | 직접 할 일 |
| --- | --- | --- | --- |
| **SDK 기본 동작** | TracerProvider를 구성하고 `start_as_current_span` 사용 | 새 trace 또는 활성 trace의 ID, span ID, 부모 관계, 시작·끝 시각. 시간 차로 지연 계산 | 감쌀 함수, 시작·종료 지점과 span 이름 선택. SDK 설정만으로 임의의 함수는 추적되지 않음 |
| **이벤트와 로그의 문맥** | `add_event` 호출 또는 동일 문맥의 OTel Logger로 `emit` | 이벤트 시각, 활성 span에서 발행한 로그의 trace ID·span ID | 이벤트와 로그의 이름, 시점, 허용한 본문, 업무상 연결 ID 지정. 일반 `print`는 별도 연결 필요 |
| **HTTP 자동 계측** | OpenAI가 사용하는 전송 클라이언트에 맞는 HTTPX 계측기 활성화 | HTTP 자식 span, 메서드, 대상 서버, 상태 코드, 요청 지연 등 | URL·헤더 필터링, 외부 전송 여부와 업무 오류 분류. 모델 토큰과 진단 근거는 여기서 알 수 없음 |
| **OpenAI 전용 자동 계측** | 별도 GenAI 계측기와 호환되는 SDK·규약 사용 | 실험에서는 `chat` span, 모델명, 응답 ID, 종료 사유, 제공된 입력·출력 토큰 수 | 캐시 등 누락 필드 확인, 내용 수집 제한, 중복 집계 방지. Mock 어댑터가 OpenAI SDK를 거치지 않으면 적용되지 않음 |
| **애플리케이션 직접 계측** | 세 컴포넌트의 업무 로직 | `analysis`, `model`, 도구 span, `lab.*`, `decision`, 근거·진단 로그 | 차수, 재시도, 메시지 수, 실제 입력 근거 목록, 분석·테스트 상태, 검증한 인용과 평가 상태를 결정 |

**첫 구현의 선택**　Mock과 Live 모두 같은 업무 span을 직접 만든다. 기본은 OpenAI 전용 자동 계측을 끄고 LLM Client에서 응답 메타데이터를 한 번만 옮긴다. 전송 지연을 따로 보고 싶으면 Live에서 HTTP 자동 계측을 더한다. GenAI 자동 계측은 별도의 비교 실습에서 켠다.

- 모델 시도 횟수는 `model`만 센다. `model → chat → POST`가 있어도 모델 시도 1회다. 모델과 HTTP의 시간은 겹치므로 합산하지 않는다.
- 토큰 집계는 기본 모드에서 `model`만 사용한다. OpenAI 계측기를 비교할 때 자동 `chat`에서 읽은 토큰은 중복 합산하지 않는다. 시도별로 한 레코드를 집계 기준으로 고정한다.
- 로컬 테스트 실행, 파일 읽기, 업무 규칙 해석은 HTTP 계측 범위 밖이다. `lab.execution_status`는 Tool Manager가 판단한다. 2~4차의 도구 결과 JSON에는 이 필드가 없다.

## 컴포넌트별 호출 순서

아래 Python 의사코드는 정상 경로의 계측 위치를 보여 준다. `tracer`와 `logger`는 같은 리소스를 쓰는 OTel Trace·Logs API 객체다. `lab.*`와 `decision`은 실습에서 정한 이름이다. 이전 OTLP JSON은 종료된 span의 최종 형태다. 실행 시작 시에는 아직 모르는 속성을 미리 채우지 않는다.

### 프로세스 시작과 종료

1. 시작할 때 한 번 `service.name=agent-lab` 리소스, TracerProvider와 LoggerProvider, 각 신호의 처리기와 내보내기를 설정한다. 첫 검증은 메모리로 내보낸다. 동작을 확인한 뒤 OTLP로 바꾼다.
2. 선택한 전송 계측을 클라이언트 초기화 때 한 번 적용한다. `httpx.Client`는 `HTTPXClientInstrumentor.instrument_client`, `httpx2.Client`는 `HTTPX2ClientInstrumentor.instrument_client`를 사용한다. 같은 클라이언트에 전역 계측과 개별 계측을 중복 적용하지 않는다.
3. 실행마다 새 `analysis`를 만든다. 독립 실행에서는 활성 부모가 없는 문맥으로 시작한다. 호출을 다른 스레드나 프로세스로 넘기면 부모 문맥을 전파한다. 로그는 원래 문맥 안에서 발행하고 전송만 비동기로 처리한다.
4. 단발성 프로세스는 루트를 닫은 뒤 두 Provider의 `force_flush()`와 `shutdown()`을 처리한다. 상시 서비스는 프로세스를 종료할 때 처리한다. 매 모델 호출이 끝날 때 동기 전송을 기다리지 않는다.

```python
def scope(name, attrs):
    return tracer.start_as_current_span(
        name, attributes=attrs,
        record_exception=False, set_status_on_exception=False,
    )

def mark_error(span, category):
    span.set_attribute("error.type", category)  # 허용한 분류값만 사용
    span.set_status(StatusCode.ERROR)
```

오류 본문이나 스택이 자동 기록되지 않도록 업무 span에서 예외 자동 기록을 끄고, 아래 실패 규칙을 적용한다. 자동 계측 라이브러리와 내보내기 경로의 필터는 별도로 확인한다.

### Agent Controller

| 시점 | 직접 호출할 API와 값 |
| --- | --- |
| 분석 요청 접수 | `with scope("analysis", ...) as root`. `lab.run_id`, `lab.mode`, `lab.source.fixture`, `lab.source.revision`을 설정한다. |
| 매 시도 직전 | 시간·횟수 한도를 확인한다. 요청 본문과 근거 ID 목록을 같은 스냅샷에서 확정한다. 작업별 `lab.attempt`를 정하고 허용한 시도만 센다. |
| 모델 span 종료 직후 | Response Parser가 반환한 값으로 응답 구조·도구 호출 ID·종료 조건을 검증한다. 채택한 경우에만 `root.add_event("decision", {"lab.round": n, "lab.action": action})`를 한 번 호출한다. |
| `action="tool"` | 요청 메시지와 대기 ID를 등록한다. Tool Manager에 실행별 ID 등록 함수를 넘긴다. 도구 반환 뒤 같은 호출 ID로 결과를 한 번만 추가한다. |
| `action="finish"` | 마지막 메시지를 보관하고 출처를 대조한다. 루트가 활성 상태일 때 `logger.emit(event_name="lab.report", body=report, attributes=report_attrs)`를 호출한다. |
| 모든 종료 경로 | `finally`에서 `lab.phase`, `lab.stop_reason`, `lab.model_attempts`, `lab.external_requests`, `lab.tool_attempts`, `lab.retry_count`를 확정한다. 분석 실패 시 `mark_error(root, reason)`도 호출한다. 루트를 닫고 실행 메모리를 정리한다. |

일반 경로의 최종 값은 `completed`, `stop`, 모델 5회, Mock 외부 전송 0회, 도구 4회, 재시도 0회다. Live는 실제 외부 전송 시도를 별도로 센다. 요청을 준비했다는 사실로 외부 호출을 집계하지 않는다.

`report_attrs`에는 실행·출처·차수를 넣는다. 로그 자체의 span ID는 루트다. **5차 모델과의 관계**는 LLM Client가 돌려준 `model_span_id`를 본문에 직접 넣어 보존한다. 나머지 본문은 `diagnosis_code`, `suggestion_code`, `cited_sources`, `open_question`, `evaluation_status`다. 진단이 완료돼도 정확성 평가는 `pending`이다.

<details>
<summary>Controller가 두 컴포넌트를 감싸는 순서 · Python 의사코드</summary>

`run.attempts`는 Controller 내부의 [시도 관리](agent-loop.md#재시도와-호출-한도) 함수다. 한도 확인, 계수 증가와 재시도만 담당한다. 전달받은 작업 함수를 시도 번호와 함께 매번 새로 호출한다. `parse_and_validate`가 정상이거나 채택 가능한 응답만 돌려주므로 실패한 중간 시도에는 `decision`을 만들지 않는다.

```python
def analyze(run):
    with scope("analysis", run.start_attrs()) as root:
        try:
            run.initialize()
            for n in run.rounds():
                snapshot = run.freeze_request()
                reply, sid = run.attempts(
                    "model", lambda a: invoke_once(snapshot, n, a))
                choice = parse_and_validate(reply, run)
                root.add_event("decision", {
                    "lab.round": n, "lab.action": choice.action})
                run.accept_message(choice.message)
                if choice.action == "finish":
                    report = run.checked_report(choice, model_span_id=sid)
                    run.complete()
                    logger.emit(event_name="lab.report", body=report,
                                attributes=run.report_attrs(n))
                    return choice.message
                msg, eid = run.attempts(
                    "tool", lambda a: execute_once(
                        choice.call, n, a, run.register_evidence))
                run.accept_result(choice.call.id, msg, eid)
        except AnalysisStopped as exc:
            run.fail(exc.reason)
            mark_error(root, exc.reason)
            raise
        finally:
            root.set_attributes(run.final_attrs())
```

호출 한도 소진, 출력 잘림과 복구하지 못한 실패는 Controller에서 `AnalysisStopped`로 분류한다. 업무상 처리 가능한 도구 오류는 같은 호출 ID의 정제한 결과로 돌려주며 근거를 만들지 않는다.

</details>

### LLM Client

```python
def invoke_once(snapshot, n, attempt):
    attrs = {"lab.round": n, "lab.attempt": attempt,
             "lab.message_count": len(snapshot.request["messages"])}
    with scope("model", attrs) as s:
        sid = format(s.get_span_context().span_id, "016x")
        s.add_event("lab.input.ready",
                    {"lab.evidence.ids": snapshot.evidence_ids})
        try:
            reply = adapter.call_once(snapshot.request)  # Mock 또는 Live
        except ModelCallError as exc:
            mark_error(s, safe_category(exc))
            raise
        s.set_attributes(allowed_response_metadata(reply))
        return reply, sid
```

- 입력은 이력 자르기와 요약이 끝난 **실제 요청 복사본**에서 추출한다. 이 예시에서는 남은 `role=tool` 메시지의 `tool_call_id`와 근거 등록 정보를 대조한다. `snapshot.evidence_ids`는 계측용이며 API 요청 본문에 덧붙이지 않는다. 1차는 빈 배열이다.
- `allowed_response_metadata`는 읽을 수 있는 값만 옮긴다. 예를 들어 3차는 `lab.finish_reason=tool_calls`다. Live는 요청·응답 모델과 [제공사별 사용량](observability.md#제공사별-사용량-대응)을 허용 목록으로 관리한다. 사용량 미제공과 실제 0을 구분한다.
- Chat Completions의 `usage.prompt_tokens`, `usage.completion_tokens`, `usage.prompt_tokens_details.cached_tokens`를 각각 `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`에 대응한다. 캐시 읽기는 입력 총량에 포함된다.
- `return`하면서 `with`를 벗어날 때 `model`이 종료된다. Controller가 후속 행동을 정할 때 현재 span은 다시 `analysis`다.

### Tool Manager

```python
def execute_once(call, n, attempt, register):
    name = safe_tool_label(call)  # 허용 목록 밖의 이름은 고정값 tool
    attrs = {"lab.round": n, "lab.attempt": attempt}
    with scope(name, attrs) as s:
        try:
            result = validate_run_and_sanitize(call)
        except ToolError as exc:
            s.set_attribute("lab.execution_status", "failed")
            mark_error(s, safe_category(exc))
            raise
        s.set_attribute("lab.execution_status", "success")
        if name == "run_test":
            s.set_attribute("lab.test.status", result.test_status)
        eid = None
        if result.has_evidence:
            eid = register(call.id, result.safe_facts)
            s.set_attribute("lab.evidence.id", eid)
            logger.emit(event_name="lab.evidence", body=result.safe_facts,
                        attributes=evidence_attrs(name, attrs, eid))
        return result.message, eid
```

`evidence_attrs`에 실행·출처·차수·시도 번호와 `lab.tool.name`, `lab.execution_status`, `lab.evidence.id`를 넣는다. 본문에는 출처, 해당하는 행 범위와 선별한 사실만 담는다. `read_spec`의 본문 예시는 `{"source_id":"KPI-001","facts":{"first_human_only":true,"exclude_bot":true}}`다.

| `logger.emit`을 호출한 시점 | 실험에서 자동으로 연결된 span | 해석 |
| --- | --- | --- |
| `read_spec`의 `with` 내부 | `read_spec` | E03을 만든 도구와 로그를 직접 연결할 수 있음 |
| 도구 함수가 반환된 직후 | `analysis` | 같은 실행은 알지만 어느 도구가 만든 로그인지 span ID만으로 찾을 수 없음 |
| `analysis`까지 종료한 뒤 | 활성 span 없음 | 별도 문맥을 넘기지 않으면 유효한 span ID가 없음 |

## 실패와 중복 기록을 막는 기준

| 상황 | 시도 기록 | Controller의 처리 |
| --- | --- | --- |
| 1차 테스트 30분 기대, 3분 반환 | `run_test`는 `Unset`, 실행 `success`, 테스트 `failed`. E01 로그 1건 | 재시도 없이 2차로 진행 |
| 3차 첫 시도 503, 다음 시도 성공 | `model` 2개, 각 `lab.round=3`, `lab.attempt=1,2`. 둘 다 입력 E01·E02. 첫 시도만 `Error`, `error.type="503"` | `OpenAI(max_retries=0)`. 한도 확인 후 동일 입력으로 재시도. M07, `decision`, `read_spec`, E03을 각각 한 번만 추가 |
| 5차 응답 `length` | 수신에 성공한 `model`은 `Unset` | `finish`와 보고서 없이 루트 `Error`, `lab.stop_reason=output_truncated` |
| 다음 시도 전 한도 소진 | 실행하지 않은 모델·도구의 span은 만들지 않음 | [중단 사유와 상태](observability.md#종료-상태)를 루트에 기록 |

**기본 검증값**　정상 실행은 트레이스 1개, 업무 span 10개, span 이벤트 10개, 업무 로그 5건이다. 3차 모델 시도가 한 번 더 필요하면 업무 span 11개, 이벤트 11개, 업무 로그 5건이다. `lab.evidence`와 `lab.report`는 로그 신호의 `event_name`이며 span 이벤트 수에 넣지 않는다.

**수집 경계**　실습에서는 두 신호를 빠짐없이 비교한다. 원문 프롬프트·모델 내부 추론·코드·도구 출력·인증값·예외 본문은 수집하지 않는다. 자동 계측에서 URL, 헤더, 메시지·예외 내용이 섞일 수 있으므로 외부 반출 전 신호별 허용 목록을 검증한다. 수집 누락은 확인 불가로 표시한다. 업무 동작과 재시도 여부는 관측 성공 여부에 의존하지 않는다.

## 참고

[Python Trace API](https://opentelemetry-python.readthedocs.io/en/latest/api/trace.html) · [Python 계측](https://opentelemetry.io/docs/languages/python/instrumentation/) · [Logs SDK](https://opentelemetry.io/docs/specs/otel/logs/sdk/) · [HTTPX 계측](https://opentelemetry-python-contrib.readthedocs.io/en/latest/instrumentation/httpx/httpx.html) · [OpenAI 전용 계측](https://pypi.org/project/opentelemetry-instrumentation-openai-v2/) · [OpenAI Python 재시도](https://github.com/openai/openai-python#retries)
