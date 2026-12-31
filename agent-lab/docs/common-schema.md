# 코딩 에이전트 공통 관측 스키마 v1

[실습 안내](../README.md) · [KPI 26개와 산식](agent-kpis.md) · [필드 사전 JSON](../schema/agent-v1.json) · [v1 트레이스](../examples/review-wait/v1/otel-traces.json) · [v1 로그](../examples/review-wait/v1/otel-logs.json)

**P07 제안**　분석 한 건에서 모델이 무엇을 요청했고, Controller가 어느 행동을 채택했으며, 어떤 근거를 반환했는지 연결한다. 기본 범위는 요청당 응답 선택지 하나, 차수당 도구 최대 하나인 동기식 Chat Completions 실습이다. 실습의 `1.0.0`은 제안 버전이다.

이전 [SDK 삽입 위치](instrumentation.md)는 계측 시점을 설명한다. 여기서는 그 위치에서 어떤 이름과 자료형으로 기록할지 정한다. 두 버전은 같은 모의 실행을 나타내므로 한꺼번에 적재하지 않는다.

## 다섯 번의 호출로 보는 최소 경로

루트가 `invoke_agent test-failure-analyst`이고 `lab.run_id=demo-001`, `lab.mode=mock`, `lab.synthetic=true`인 예시다. 모델 span 이름은 모두 `chat gpt-5.4-mini`다. 아래 입력 배열은 모델 span의 `lab.input.ready` 이벤트에 남긴다.

| 차수 | 입력 메시지 | 입력에 포함한 근거 ID | 표준 응답 종료 사유 | 루트의 결정 | 도구의 표준 속성과 로그 |
| --- | --- | --- | --- | --- | --- |
| 1 | M01–02 · 2개 | `[]` | `["tool_calls"]` | `tool` | `run_test` · `call_001` → E01. 기대 30분과 실제 3분 |
| 2 | M01–04 · 4개 | `["E01"]` | `["tool_calls"]` | `tool` | `read_file` · `call_002` → E02. PR 10:00, Bot 10:03, 사람 10:30 |
| 3 | M01–06 · 6개 | `["E01","E02"]` | `["tool_calls"]` | `tool` | `read_spec` · `call_003` → E03. KPI-001은 Bot 제외 |
| 4 | M01–08 · 8개 | `["E01","E02","E03"]` | `["tool_calls"]` | `tool` | `search_code` · `call_004` → E04. `review.py` 8~13행에 필터 없는 `min` |
| 5 | M01–10 · 10개 | `["E01","E02","E03","E04"]` | `["stop"]` | `finish` | 도구 없음. M11을 받고 루트에서 E03과 E04의 9~12행을 인용한 보고서 발행 |

**3차의 E03은 4차부터 입력에 보인다.** 5차의 입력 근거는 4개, 직접 인용은 2개다. 2개 모두 원래 근거와 연결되므로 인용률은 50%, 참조 일치율은 100%다. 두 수치로 답변의 정답 여부는 판단할 수 없다.

## 표준과 확장을 가르는 기준

| 구분 | 개수 | 결정 기준 |
| --- | ---: | --- |
| OTel 기본 필드 | 19 | `traceId`, `spanId`, 시작·종료 시각, 로그의 `eventName`과 `body` 등이다. 별도 사용자 속성으로 복제하지 않는다. |
| OTel 일반 규약 | 8 | `service.name`, `error.type`과 HTTP 속성 등이다. |
| OTel GenAI 규약 | 17 | 표준 모델·도구·평가 키를 그대로 쓴다. 규약이 Development 단계이므로 버전을 고정한다. |
| 실습 확장 속성 | 20 | `lab.*`에 차수, 재시도, 행동, 입력 근거와 결과를 둔다. |
| 실습 로그 본문 | 20 | 출처, 선별한 사실, 진단과 인용을 구조화한다. 그중 `facts.*`는 테스트 사례를 바꾸면 교체하는 부분이다. |

총 84행은 **기록 위치와 필드의 조합**이다. 예를 들어 span의 `name`과 그 안의 이벤트 `name`은 다른 행이다. 동일한 키를 여러 신호에서 같은 뜻으로 쓸 때는 행 하나에 위치를 병기했다. 모든 작업에 84개를 넣지 않는다.

- **OTel 열**은 해당 작업의 공식 필수도다. 필수·조건부·권장은 각각 Required·Conditionally Required·Recommended에 대응한다. 구조는 OTLP 기본 필드, 확장과 본문은 이 프로젝트의 정의다. 기본 필드의 전송 조건은 구조별로 다르다.
- **실습 열**은 이 설계의 필수도다. 필수는 명시한 레코드가 존재할 때, 조건은 해당 조건을 충족할 때 반드시 수집한다. 선택은 정책과 설정에 따른다. 평가·HTTP는 범위 자체가 선택이다. 수집 누락은 0으로 대체하지 않는다.
- **허용값**은 이 실습의 제약이다. 이름 열의 위치와 결합해 해석한다. `int`는 OTel 정수, `[]`는 배열, `map`은 구조화된 본문이다. OTLP JSON에서 64비트 정수와 ns 시각은 십진 문자열, 열거형은 정수로 직렬화한다. 표에서 보여 준 `[]`는 빈 배열이다.
- **수집 주체**는 처음 의미를 확정하는 곳이다. Controller, LLM Client, Tool Manager를 각각 Controller, Client, Tool로도 표기한다. 표준 키도 직접 기록할 수 있다. 모델 응답 필드는 P06 기본안에서 Client가 한 번만 옮긴다.
- **KPI**는 [산식 사전](agent-kpis.md)의 번호다. 기여 방식은 산식 입력, 분류, 연결 또는 품질 확인이다. 개별 식별자를 메트릭 라벨로 넣지 않는다.

## 기존 예시를 v1으로 읽는 법

| 기존 값 | v1에서의 처리 | 이유 |
| --- | --- | --- |
| `analysis` / `model` / `read_spec` | `invoke_agent test-failure-analyst` / `chat gpt-5.4-mini` / `execute_tool read_spec` | 규약의 이름을 적용한다. 통계는 `gen_ai.operation.name`과 계측 범위로 판별한다. |
| `lab.finish_reason="tool_calls"` | `gen_ai.response.finish_reasons=["tool_calls"]` | 선택지 순서의 문자열 배열이다. Controller의 `lab.action=tool`은 별도 사실이다. |
| `lab.tool.name` | 도구 span의 `gen_ai.tool.name`과 로그에 같은 표준 키 재사용 | 로그에서의 필수 여부는 실습 규칙이다. |
| 대화의 `tool_call_id` | 도구 span의 `gen_ai.tool.call.id` | `call_003`, `E03`, `spanId`를 구분한다. 합성 호출 ID만 예시에 넣었다. |
| 리소스의 `lab.synthetic` | 실행 루트로 이동. 리소스에는 `lab.schema.version` 추가 | 같은 프로세스에서 모의·실제 실행이 섞일 수 있다. |
| `decision`에 차수와 동작만 기록 | `lab.attempt` 추가 | 같은 차수의 재시도 중 채택된 시도를 특정한다. |
| 사용량이 없는 Mock | 토큰 필드 생략 | 모델 설정의 `openai`는 모의로 재생한 API 형식이다. 실제 외부 요청은 0회다. |

필드명 변환은 읽기 단계에서 한 번만 한다. 예전 기록에서 모델명이나 호출 ID를 복원할 때 원본 요청과 대응하지 않으면 미확인으로 둔다. v1 예시는 공개된 [요청과 응답](../examples/review-wait/llm-memory-requests.json)에서 직접 대조했다.

## 필드 사전

### 공통

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F01 · `service.name` | Resource | 필수 | 필수 | `string` | agent-lab · 공통 서비스 식별자 | 초기화 설정 | K01, K02, K15 |
| F02 · `service.version` | Resource | 권장 | 선택 | `string` | 배포 버전 또는 공개 가능한 빌드 ID · 버전별 비교 시 | 초기화 설정 | K02, K03, K08 |
| F03 · `lab.schema.version` | Resource | 확장 | 필수 | `string` | 1.0.0 · 파이프라인별 해석 규칙 선택 | 초기화 설정 | K01, K23 |
| F04 · `scope.name` | 계측 범위 | 구조 | 필수 | `string` | agent-lab.design · 실습용 직접 계측 식별. 자동 계측 범위와 구별 | 초기화 설정 | K04, K06, K15 |
| F05 · `scope.version` | 계측 범위 | 구조 | 선택 | `string` | 식별 가능한 계측 코드 버전 · 버전이 있는 경우. 이 예시는 1.0.0 | 초기화 설정 | K23 |
| F06 · `traceId` | Span·로그 | 구조 | 필수 | `bytes[16]` | 0이 아닌 32자리 hex · 같은 분석의 span과 업무 로그. 사후 평가는 원 문맥이 있을 때 | SDK 자동 | K01, K17, K23 |
| F07 · `spanId` | Span·로그 | 구조 | 필수 | `bytes[8]` | 0이 아닌 16자리 hex · Span의 고유 ID. 업무 로그는 발행 당시 현재 span ID | SDK 자동 | K04, K06, K19, K23 |
| F08 · `parentSpanId` | Span | 구조 | 조건 | `bytes[8]` | 같은 trace 내 부모의 spanId · 자식만 필수. 독립 실행 루트는 생략 | SDK 자동 | K04, K06, K13 |
| F09 · `name` | Span | 구조 | 필수 | `string` | invoke_agent {이름}, chat {모델}, execute_tool {도구} · v1 업무 작업 이름. 값에 실행 ID 금지 | Controller·Client·Tool 직접 | K03, K04, K06 |
| F10 · `kind` | Span | 구조 | 필수 | `enum` | INTERNAL(1), CLIENT(3) · 루트·로컬 도구·Mock은 1, Live 모델과 HTTP는 3 | 각 계측 주체 | K04, K13, K25 |
| F11 · `startTimeUnixNano` | Span | 구조 | 필수 | `uint64` | Unix ns > 0 · 작업 시작 | SDK 자동 | K03, K13 |
| F12 · `endTimeUnixNano` | Span | 구조 | 필수 | `uint64` | 시작 이상인 Unix ns · 작업 종료 | SDK 자동 | K03, K13 |
| F13 · `status.code` | Span | 구조 | 필수 | `enum` | UNSET(0), ERROR(2) · 업무 span의 논리값. 0은 전송 시 생략 가능 | 직접 판정·SDK 기본 | K02, K08, K09, K25 |
| F14 · `error.type` | Span·평가 | 조건부 | 조건 | `string` | 루트 실패 사유 또는 503, timeout, permission_denied, invalid_argument, execution_error 등 등록 코드 · 해당 작업이 Error일 때만. 오류 원문은 제외 | 각 계측 주체 | K02, K08, K09, K22, K25 |
| F15 · `flags` | Span·로그 | 구조 | 선택 | `uint32` | OTLP 플래그 비트값 · SDK가 제공할 때. Span과 로그의 비트 의미를 따로 해석 | SDK 자동 | K23 |

### 분석

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F16 · `gen_ai.operation.name` | 루트·모델·도구 | 필수 | 필수 | `string` | invoke_agent, chat, execute_tool · 루트, 모델, 도구 순서. 이 실습의 허용 부분집합 | Controller·Client·Tool 직접 | K01, K04, K06, K15 |
| F17 · `gen_ai.agent.name` | 루트·도구 | 조건부 | 필수 | `string` | test-failure-analyst · 실습에서 이름을 알고 있음. 도구에는 호출한 에이전트명 | Controller·Tool 직접 | K01, K02, K06 |
| F18 · `lab.run_id` | 루트·업무 로그·평가 | 확장 | 필수 | `string` | 비어 있지 않은 불투명 ID. 예 demo-001 · 실행마다 유일. 사후 평가 연결에도 사용 | Controller 발급·로그에 전달 | K01, K02, K21, K23 |
| F19 · `lab.mode` | 루트 | 확장 | 필수 | `string` | mock, live · 모델 실행 경로 | Controller 직접 | K04, K05, K14, K15, K16 |
| F20 · `lab.synthetic` | 루트 | 확장 | 필수 | `bool` | true, false · 합성 입력·시각을 사용한 실습이면 true. 운영 통계 제외 | Controller 직접 | K02, K03, K13, K15 |
| F21 · `lab.phase` | 루트 | 확장 | 필수 | `string` | completed, failed · 종료 시점에 확정한 상태 | Controller 직접 | K02, K23 |
| F22 · `lab.stop_reason` | 루트 | 확장 | 필수 | `string` | stop, output_truncated, invalid_response, request_limit, deadline_exceeded, model_error, tool_error · completed이면 stop, failed이면 나머지 중 하나 | Controller 직접 | K02, K08 |
| F23 · `lab.model_attempts` | 루트 | 확장 | 필수 | `int` | 0 이상 · 실제로 시작한 모델 시도 수. 재시도 포함 | Controller 집계 | K04, K07, K23 |
| F24 · `lab.external_requests` | 루트 | 확장 | 필수 | `int` | 0 이상. Mock은 0 · 외부 모델 전송 직전의 디스패치 수. 로컬 호출 제외 | Client 계수·Controller 집계 | K05 |
| F25 · `lab.tool_attempts` | 루트 | 확장 | 필수 | `int` | 0 이상 · 도구 시도 수. 재시도 포함 | Controller 집계 | K06, K07, K23 |
| F26 · `lab.retry_count` | 루트 | 확장 | 필수 | `int` | 0 이상 · 시작된 모델·도구 추가 시도의 합 | Controller 집계 | K07, K23 |
| F27 · `lab.source.fixture` | 루트·업무 로그 | 확장 | 조건 | `string` | 등록된 합성 입력 이름. 예 llm-memory-requests.json · 고정 예제를 재생한 경우 | Controller 발급·로그에 전달 | K23, K24, K26 |
| F28 · `lab.source.revision` | 루트·업무 로그 | 확장 | 조건 | `string` | 공개 가능한 입력 버전 또는 전체 커밋 SHA · 고정 예제를 재생한 경우. 입력 버전을 뜻함 | Controller 발급·로그에 전달 | K19, K23, K26 |
| F29 · `lab.round` | 모델·도구·결정·업무 로그 | 확장 | 필수 | `int` | 1부터 증가 · 모델 판단 차수. 해당 도구와 로그가 상속. 재시도는 그대로 유지 | Controller 발급·각 주체 기록 | K04, K11, K12, K17 |
| F30 · `lab.attempt` | 모델·도구·결정·근거 로그 | 확장 | 필수 | `int` | 각 작업의 첫 시도 1, 재시도마다 +1 · 결정은 채택한 모델 시도, 근거 로그는 도구 시도 번호 | Controller 발급·각 주체 기록 | K04, K07, K12, K17 |

### 모델

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F31 · `gen_ai.provider.name` | 모델 | 필수 | 필수 | `string` | openai · Chat Completions 형식. Mock은 이 형식만 재생 | LLM Client 직접 | K04, K08, K15 |
| F32 · `gen_ai.request.model` | 모델 | 조건부 | 필수 | `string` | 요청한 모델의 정확한 이름. 예 gpt-5.4-mini · 이 예제는 모델명을 항상 제공. OpenAI 세부 규약도 필수 | LLM Client 직접 | K04, K08, K13, K15 |
| F33 · `gen_ai.response.model` | 모델 | 권장 | 조건 | `string` | 실제 응답 모델명 · 응답에 있으면 기록. 요청값으로 대체하지 않음 | LLM Client 응답 매핑 | K08, K13, K15 |
| F34 · `gen_ai.response.id` | 모델·평가 | 권장 | 선택 | `string` | 제공사가 발급한 불투명 응답 ID · 보관이 허용될 때만. 사후 평가의 보조 연결 키 | Client·평가자 매핑 | K21, K22 |
| F35 · `gen_ai.response.finish_reasons` | 모델 | 권장 | 조건 | `string[]` | 제공사 종료 사유 배열. 예 ["tool_calls"], ["stop"], ["length"] · 응답에 사유가 있을 때. 선택지 순서 보존 | LLM Client 응답 매핑 | K02, K08, K12 |
| F36 · `gen_ai.usage.input_tokens` | 모델 | 권장 | 조건 | `int` | 0 이상, 캐시분 포함 · 제공사가 보고한 입력 총량이 있을 때 | LLM Client 응답 매핑 | K14, K15, K16 |
| F37 · `gen_ai.usage.output_tokens` | 모델 | 권장 | 조건 | `int` | 0 이상 · 제공사가 보고한 출력 총량이 있을 때 | LLM Client 응답 매핑 | K14, K15 |
| F38 · `gen_ai.usage.cache_read.input_tokens` | 모델 | 권장 | 조건 | `int` | 0 이상, 입력 총량 이하 · 제공 시 명시적 0도 수집. 미제공은 생략 | LLM Client 응답 매핑 | K15, K16 |
| F39 · `gen_ai.usage.cache_write.input_tokens` | 모델 | 권장 | 조건 | `int` | 0 이상, 입력 총량 이하 · 제공사가 쓰기 수를 보고할 때만 | LLM Client 응답 매핑 | K15 |
| F40 · `lab.message_count` | 모델 | 확장 | 필수 | `int` | 1 이상 · 최종 messages 배열 길이. 도구 정의와 로컬 상태는 제외 | LLM Client 직접 | K11 |

### 도구

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F41 · `gen_ai.tool.name` | 도구·근거 로그 | 필수 | 필수 | `string` | run_test, read_file, read_spec, search_code · 도구 span은 표준 필수. 근거 로그에는 같은 키를 재사용 | Tool Manager 직접 | K06, K09, K23 |
| F42 · `gen_ai.tool.type` | 도구 | 권장 | 필수 | `string` | function · 등록한 네 가지 로컬 함수에 한정 | Tool Manager 직접 | K06, K09 |
| F43 · `gen_ai.tool.call.id` | 도구 | 조건부 | 조건 | `string` | 제공사가 준 호출 ID. 예 call_003 · 제공된 경우에만 원래 값. 같은 요청의 재시도에서 유지 | Tool Manager 응답 매핑 | K06, K07 |
| F44 · `lab.execution_status` | 도구·근거 로그 | 확장 | 필수 | `string` | success, failed · 도구 실행 자체의 결과. 유효한 근거 로그는 success | Tool Manager 직접 | K09, K10 |
| F45 · `lab.test.status` | 도구 | 확장 | 조건 | `string` | passed, failed · run_test가 유효한 단언 결과를 반환한 경우 | Tool Manager 직접 | K10, K24 |
| F46 · `lab.evidence.id` | 도구·근거 로그 | 확장 | 조건 | `string` | 실행 내 고유한 E와 두 자리 이상 양의 순번. 예 E03 · 유효한 근거를 만든 도구와 대응 로그에 필수 | Controller 발급·Tool 기록 | K17, K18, K19, K23 |

### 이벤트

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F47 · `name` | Span Event | 구조 | 필수 | `string` | lab.input.ready, decision · 실습에서 정한 두 가지 이벤트명. 첫째는 모델, 둘째는 루트 | Client·Controller 직접 | K11, K12, K17 |
| F48 · `timeUnixNano` | Span Event | 구조 | 필수 | `uint64` | 부모 span 구간 안의 Unix ns · 입력 확정 후 또는 행동 채택 후 | SDK 자동 | K12, K17 |
| F49 · `lab.evidence.ids` | 입력 이벤트 | 확장 | 필수 | `string[]` | 실행 내 확보한 ID 목록. 첫 입력은 [] · 최종 요청에 남은 근거만 중복 제거. 시도별 1건 | LLM Client 직접 | K17, K18, K19 |
| F50 · `lab.action` | 결정 이벤트 | 확장 | 필수 | `string` | tool, finish · 유효한 응답을 채택한 경우만. 차수별 최대 1회 | Controller 직접 | K12, K17 |

### 로그

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F51 · `eventName` | 로그 | 구조 | 필수 | `string` | lab.evidence, lab.report, gen_ai.evaluation.result · 앞의 둘은 업무 로그명, 셋째는 표준 평가 이벤트명 | Tool·Controller·평가자 직접 | K20, K21, K22, K23 |
| F52 · `timeUnixNano` | 로그 | 구조 | 필수 | `uint64` | Unix ns > 0 · 발생 시각. 업무 로그는 의도한 span 안에서 발행 | 발행자·SDK | K23 |
| F53 · `observedTimeUnixNano` | 로그 | 구조 | 선택 | `uint64` | Unix ns > 0 · 수집기가 관측한 시각. 작업 소요 시간으로 쓰지 않음 | SDK 자동 | K23 |
| F54 · `severityNumber` | 로그 | 구조 | 선택 | `enum` | INFO(9), ERROR(17) · 실습은 정상 근거·보고서 9, 평가 실행 오류 17 | 각 로그 발행자 | K22, K23 |
| F55 · `severityText` | 로그 | 구조 | 선택 | `string` | INFO, ERROR · severityNumber와 일치시킴 | 각 로그 발행자 | K22, K23 |
| F56 · `body` | 업무 로그 | 구조 | 필수 | `map` | 허용한 구조화 값만 · lab.evidence와 lab.report의 본문. 아래 필드는 본문 내부 경로 | Tool·Controller 직접 | K19, K20, K23 |

### 근거 본문

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F57 · `source_id` | 근거 | 본문 | 필수 | `string` | 등록된 출처 ID. 예 KPI-001, review.py · 파일명은 공개된 예제만 허용 | Tool Manager 정제 | K19, K26 |
| F58 · `lines` | 근거 | 본문 | 조건 | `int[2]` | [시작, 끝], 1 이상, 시작 ≤ 끝 · 파일 근거일 때, 양 끝 포함 | Tool Manager 정제 | K19 |
| F59 · `facts` | 근거 | 본문 | 필수 | `map` | 해당 도구에 정의된 사실 필드만 · 원본 소스와 도구 출력은 제외 | Tool Manager 정제 | K24, K26 |
| F60 · `facts.expected_minutes` | run_test | 본문 | 조건 | `int` | 0 이상, 분 · E01의 기대값. 이 테스트의 유효 결과에 필수 | Tool Manager 정제 | K24 |
| F61 · `facts.actual_minutes` | run_test | 본문 | 조건 | `int` | 0 이상, 분 · E01의 관찰값. 이 테스트의 유효 결과에 필수 | Tool Manager 정제 | K24 |
| F62 · `facts.created_at` | read_file | 본문 | 조건 | `string` | HH:mm, 00:00~23:59 · E02의 PR 생성 시각. 같은 날·시간대의 모의 자료에 한정 | Tool Manager 정제 | K24, K26 |
| F63 · `facts.first_bot_at` | read_file | 본문 | 조건 | `string` | HH:mm, 00:00~23:59 · E02에 Bot 리뷰가 있을 때 | Tool Manager 정제 | K24, K26 |
| F64 · `facts.first_human_at` | read_file | 본문 | 조건 | `string` | HH:mm, 00:00~23:59 · E02에 사람 리뷰가 있을 때 | Tool Manager 정제 | K24, K26 |
| F65 · `facts.first_human_only` | read_spec | 본문 | 조건 | `bool` | true, false · E03에서 기준을 확인한 경우 | Tool Manager 정제 | K26 |
| F66 · `facts.exclude_bot` | read_spec | 본문 | 조건 | `bool` | true, false · E03에서 제외 규칙을 확인한 경우 | Tool Manager 정제 | K26 |
| F67 · `facts.aggregation` | search_code | 본문 | 조건 | `string` | min, max, other · E04에서 집계 연산을 확인한 경우 | Tool Manager 정제 | K26 |
| F68 · `facts.reviewer_filter_before_min` | search_code | 본문 | 조건 | `bool` | true, false · E04에서 최솟값 계산 전 필터 유무를 확인한 경우 | Tool Manager 정제 | K26 |

### 보고서 본문

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F69 · `model_span_id` | 보고서 | 본문 | 필수 | `string` | 16자리 hex · 최종 답변을 채택한 모델 spanId. 보고서 자체의 spanId는 루트 | Client 전달·Controller 기록 | K18, K19, K21 |
| F70 · `diagnosis_code` | 보고서 | 본문 | 필수 | `string` | bot_review_included, insufficient_evidence, other · 검증한 진단 분류 | Controller 직접 | K20, K22 |
| F71 · `suggestion_code` | 보고서 | 본문 | 필수 | `string` | filter_humans_before_min, request_more_evidence, other · 검증한 수정 방향 분류 | Controller 직접 | K20, K22 |
| F72 · `cited_sources` | 보고서 | 본문 | 필수 | `map[]` | 직접 인용한 근거 배열. 없으면 [] · 같은 ID·행 쌍의 중복 제거 | Controller 직접 | K18, K19 |
| F73 · `cited_sources[].evidence_id` | 인용 | 본문 | 조건 | `string` | 확보한 근거 ID. 예 E04 · 모든 인용 항목에 필수. 미해결 참조는 검증 실패로 표시 | Controller 직접 | K18, K19 |
| F74 · `cited_sources[].lines` | 인용 | 본문 | 조건 | `int[2]` | [시작, 끝], 원본 행 범위 내 · 행을 명시한 인용에 필수. 양 끝 포함 | Controller 직접 | K19 |
| F75 · `open_question` | 보고서 | 본문 | 조건 | `string` | no_human_review, other · 미결 조건이 있을 때 | Controller 직접 | K20 |
| F76 · `evaluation_status` | 보고서 | 본문 | 필수 | `string` | pending · 보고서 발행 시점의 상태. 나중에 평가 이벤트를 연결 | Controller 직접 | K21, K22 |

### 사후 평가

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F77 · `gen_ai.evaluation.name` | 평가 로그 | 필수 | 조건 | `string` | diagnosis_correctness_v1 · 평가 이벤트가 있으면 필수. 버전별로 분리 | 평가자 직접 | K21, K22 |
| F78 · `gen_ai.evaluation.score.label` | 평가 로그 | 조건부 | 조건 | `string` | correct, incorrect · 정상 판정 시 필수. 평가 오류 시 생략 | 평가자 직접 | K21, K22 |
| F79 · `gen_ai.evaluation.score.value` | 평가 로그 | 조건부 | 조건 | `double` | 1.0, 0.0 · 숫자까지 제공하면 각각 correct, incorrect와 일치 | 평가자 직접 | K22 |

### 통신

| ID · 필드 | 위치 | OTel | 실습 | 자료형 | 허용값과 수집 조건 | 수집 주체 | KPI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F80 · `http.request.method` | HTTP | 필수 | 조건 | `string` | POST · HTTP 자동 계측을 켠 이 실습의 모델 요청 | HTTP 자동 | K25 |
| F81 · `http.response.status_code` | HTTP | 조건부 | 조건 | `int` | 100~599 · HTTP 응답을 받은 경우만 | HTTP 자동 | K25 |
| F82 · `server.address` | HTTP | 필수 | 조건 | `string` | 허용된 호스트명 · 자동 계측된 HTTP 클라이언트. 경로와 쿼리 제외 | HTTP 자동 | K25 |
| F83 · `server.port` | HTTP | 필수 | 조건 | `int` | 1~65535 · HTTP 클라이언트 계측 시 기본 포트 포함 | HTTP 자동 | K25 |
| F84 · `url.full` | HTTP | 필수 | 조건 | `string` | 허용된 합성 API의 고정 URL만 · 원본에 개인정보·인증값이 섞일 수 있으면 보관 제외. 누락 사유 구분 | HTTP 자동·반출 전 필터 | K25 |

## 수집과 검증 경계

- **기본 프로필**　업무 span 10개, 입력 이벤트 5개, 결정 이벤트 5개, `lab.evidence` 로그 4개, `lab.report` 로그 1개다. `lab.input.ready`와 `decision`은 프로젝트가 정한 span 이벤트다. 로그의 `eventName`과 구분한다. [3차 호출의 계측 시점](instrumentation.md#3차를-시간순으로-따라가기)은 그대로다.
- **상태**　`run_test`가 30분 대신 3분을 반환하는 실패를 재현하면 `lab.execution_status=success`와 `lab.test.status=failed`를 함께 기록한다. 이때 도구와 분석 루트는 `UNSET`이다. 루트에서 `failed`인 경우 `error.type`을 `lab.stop_reason`과 일치시킨다. [종료 조건](observability.md#종료-상태)을 적용한다.
- **재시도**　3차 첫 시도만 503이면 같은 차수에서 새로운 모델 span을 연다. 첫 span에만 `ERROR`와 `error.type="503"`을 기록한다. 두 번째 모델이 채택되면 결정에는 `lab.attempt=2`를 붙인다. 이 결정에 이어 처음 실행하는 `read_spec`과 그 근거의 시도 번호는 1이다.
- **누락 방지**　실행 종료 시 세 종류의 시도·재시도 카운터를 실제 span과 대조한다. 전송 전 입력 이벤트, 결정, 근거 로그의 대응을 검사한다. 누락과 중복을 집계하고 관련 지표에는 확인 불가를 표시한다. 원본이 없으면 새로운 값을 추정해 채우지 않는다.
- **확장 경계**　`gen_ai.evaluation.result`는 명명된 OTel 로그 이벤트다. 사후 평가자는 원 응답 문맥이 있을 때만 해당 ID를 연결한다. 없으면 원 응답 ID가 제공되는 경우 이를 참조하고 `lab.run_id`로 보고서를 연결한다. 새 trace의 ID를 원본처럼 복사하지 않는다. 평가 오류와 판정 결과를 분리한다.
- **개인정보 및 비용**　메시지 원문, 사용자 식별자, API 키, 헤더, 코드, 도구 인자와 응답 전문, 예외 본문, 내부 추론은 제외한다. 표준 키 중 내용이 실릴 수 있는 항목도 기본 수집에서 제외한다. HTTP 표는 선택 계측의 목표 필드다. 계측기에서 기본 포트가 빠지면 누락으로 검사한다. 안전한 URL만 허용하고 민감한 URL은 내보내기 전에 제거한다.
- **적용 범위**　이 문서의 26개 숫자는 트레이스·로그를 연결해 산출할 후보 지표다. 표준 OTel 메트릭 이름을 새로 선언하지 않는다. 식별자, 파일 경로, 인용 행, 사용자 입력은 집계 차원에서 제외한다. `lab.*`나 본문 의미를 호환되지 않게 변경하면 주 버전을 올린다.

## 기준 문서

GenAI v0.1.0과 해당 릴리스가 참조한 Semantic Conventions v1.45.0을 기준으로 했다. [릴리스 기록](https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0)과 세부 규약을 함께 확인한다. 이 사전에는 첫 실습에 필요한 항목을 선별했다. 자동 계측기별 실제 필드와의 차이는 [실험 기록](../experiments/2026-12-31.md#5-python에서-자동-계측과-직접-계측-비교)에 남겼다.

[Trace API](https://opentelemetry.io/docs/specs/otel/trace/api/) · [로그 데이터 모델](https://opentelemetry.io/docs/specs/otel/logs/data-model/) · [OTLP](https://opentelemetry.io/docs/specs/otlp/) · [서비스](https://github.com/open-telemetry/semantic-conventions/blob/v1.45.0/docs/resource/service.md) · [HTTP 클라이언트](https://github.com/open-telemetry/semantic-conventions/blob/v1.45.0/docs/http/http-spans.md) · [에이전트 호출](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/gen-ai-agent-spans.md) · [모델 호출](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/client-inference.md) · [OpenAI 세부 규약](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/openai.md) · [도구 실행](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/execute-tool.md) · [평가 이벤트](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/gen-ai-events.md) · [GenAI 속성 사전](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/model/gen-ai/registry.yaml)
