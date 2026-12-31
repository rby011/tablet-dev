# 한 번의 분석에서 무엇을 관찰할까

[실습 안내](../README.md) · [설계 결정](decisions.md) · [5회 호출 흐름](agent-loop.md) · [실제 연결 시험](../experiments/2026-12-31.md)

**설계 단계**　아직 에이전트에 계측을 구현하지 않았다. [D06·D07](decisions.md)에서 종료 상태와 재시도 주체를 결정했다. [D08 · OTel 통합](otel-evidence.md)에서 근거를 트레이스와 로그로 연결한다.

[공통 스키마 v1](common-schema.md)에서 아래 작업 이름을 표준 표기로 변환한 결과를 확인한다. [KPI 사전](agent-kpis.md)은 합성 예시로 계산 가능한 값과 추가 관측이 필요한 값을 구분한다.

## 테스트가 실패해도 분석은 성공할 수 있다

| 확인할 질문 | 이 사례에서 기대하는 값 | 판단 기준 |
| --- | --- | --- |
| 도구가 실행됐는가? | `execution_status=success` | 테스트를 실행하고 구조화된 결과를 받았다. |
| 테스트가 통과했는가? | `test_status=failed` | 기대값 30분과 실제값 3분이 다르다. |
| 에이전트가 끝까지 실행됐는가? | `phase=completed` | 대기 중인 요청 없이 답변을 반환했다. |
| 분석이 정확한가? | 평가 전에는 미확인 | 평가자가 KPI-001, 원인 코드와 수정 방향을 대조한다. |

단언 실패를 재현하는 것이 도구의 목적이면 해당 span의 상태를 기본값인 `Unset`으로 둔다. 실행 파일이 없어 테스트를 시작할 수 없다면 도구의 오류로 기록한다. 상위 분석의 성공 여부는 최종 결과에 따라 별도로 정한다.

## 종료 상태

**D06 확정**　각 시도는 그 작업의 결과를 기록한다. 컨트롤러는 종료 시 로컬 `phase`를 루트의 `lab.phase`에 복사하고 `lab.stop_reason`을 함께 기록한다. 실패한 span에만 `error.type`을 넣는다. 아래의 ‘생략’은 속성을 보내지 않는다는 뜻이다.

| 최종 상황 | 관련 시도의 상태 | `lab.phase` | 루트 상태 | `lab.stop_reason` | 루트 `error.type` |
| --- | --- | --- | --- | --- | --- |
| 유효한 진단 보고서로 종료 | 정상 호출은 `Unset` | `completed` | `Unset` | `stop` | 생략 |
| 단언 실패를 재현한 뒤 진단 완료 | 테스트 도구 `Unset` · `lab.test.status=failed` | `completed` | `Unset` | `stop` | 생략 |
| 503 후 재시도로 복구하고 진단 완료 | 최초 `Error` · 다음 `Unset` | `completed` | `Unset` | `stop` | 생략 |
| 정상 응답이지만 `finish_reason=length`로 중단 | 응답 수신 `Unset` | `failed` | `Error` | `output_truncated` | `output_truncated` |
| 최종 답변이 비었거나 도구 호출 ID가 잘못되어 중단 | 전송이 정상이라면 수신 `Unset` | `failed` | `Error` | `invalid_response` | `invalid_response` |
| 추가 모델 요청이 필요하지만 횟수 소진 | 다음 시도 없음 | `failed` | `Error` | `request_limit` | `request_limit` |
| 활성 시간 소진 | 시작 전이면 시도 없음, 도중 시간 초과면 해당 시도 `Error` | `failed` | `Error` | `deadline_exceeded` | `deadline_exceeded` |
| 모델 호출 실패로 분석 중단 | 실패한 모델 시도 `Error` | `failed` | `Error` | `model_error` | `model_error` |
| 필수 도구 실행 실패로 분석 중단 | 실패한 도구 시도 `Error` | `failed` | `Error` | `tool_error` | `tool_error` |

모델 시도는 제공사가 응답을 반환하는 단계까지 다룬다. 컨트롤러가 응답의 완전성과 분석 종료 조건을 판단한다. 예를 들어 첫 시도의 HTTP 503은 해당 span에 `error.type="503"`으로 남긴다. 복구했다면 이후 시도와 루트에 그 오류를 복사하지 않는다. 진단의 정확성은 별도 평가 대상이다.

표의 종료 사유와 업무별 오류 이름은 실습에서 정의한 값이다. 속성에 오류 본문이나 스택 원문을 넣지 않는다.

## 트레이스 설계

[SDK 삽입 위치](instrumentation.md)에서 Controller, LLM Client, Tool Manager의 책임과 HTTP·OpenAI 자동 계측 범위를 비교한다.

한 번의 분석에 같은 trace ID를 사용한다. 각 작업은 자신의 span ID를 갖는다. 모델 응답과 결과를 잇는 `tool_call_id`는 대화 안에서 쓰는 식별자다. 이 값을 trace ID로 쓰지 않는다.

| 범위 | 재시도 없는 예시 | 관찰 항목 |
| --- | --- | --- |
| 분석 전체 | 루트 span 1개 | 실행 모드, 경과 시간, 종료 사유 |
| 모델 호출 | 루트의 자식 span 5개 | 차수, 시도 번호, 모델, 지연, 종료 사유, 제공된 사용량 |
| 도구 실행 | 루트의 자식 span 4개 | 차수, 시도 번호, 도구명, 지연, 실행 상태, 해당할 때 테스트 결과 |
| 입력 준비 | 모델 span마다 `lab.input.ready` 1개씩, 총 5개 | 최종 입력을 구성한 시점과 실제 포함된 근거 ID 배열 |
| 행동 결정 | 루트의 이벤트 5개 | 차수와 선택한 동작 `tool` 또는 `finish` |
| 근거와 진단 | 로그 5건 | 도구 span에 연결한 `lab.evidence` 4건, 루트에 연결한 `lab.report` 1건 |

이 사례에서는 **1개 트레이스에 10개 span, span 이벤트 10개, 별도 신호인 로그 5건**을 기대한다. [D07 재시도 규칙](agent-loop.md#재시도와-호출-한도)에 따라 같은 차수에서도 시도마다 새 span ID를 부여한다. 3차 모델 요청이 전송 후 실패해 한 번 더 시도하면 11개 span과 입력 준비 이벤트 6개가 된다. 행동 결정 이벤트는 그대로 5개다. 여기에 하위 HTTP 자동 계측 span은 포함하지 않는다.

토큰은 시도별로 받은 사용량만 한 번 합산한다. 시도가 실패하고 사용량도 오지 않았다면 미확인으로 둔다. 요청 수, 응답에 사용량이 포함된 시도 수, 재시도 수를 구분한다.

첫 구현에서는 `lab.mode`, `lab.round`, `lab.test.status`, `lab.stop_reason`처럼 실습 고유 속성에 `lab.`을 붙인다. 아래의 `gen_ai.*` 속성은 OpenTelemetry GenAI 규약을 참고한 후보다. 구현 시 규약과 SDK 버전을 고정하고 차이를 기록한다.

## Prompt Caching과 이력 관리

이 실습에서는 매 요청에 누적 메시지를 보낸다. 제공사가 앞부분의 계산 결과를 재사용하더라도 전송하는 요청 본문은 커질 수 있다. 에이전트는 이를 세 가지 방법으로 관리한다.

1. **접두부 유지**　지침과 도구 정의의 순서를 고정하고 새 증거를 뒤에 붙인다. OpenAI의 자동 캐싱은 대상 모델과 일치하는 접두부 등 조건에 따라 적용된다. Claude를 추가할 때는 해당 API의 `cache_control` 설정과 캐시 경계를 별도로 확인한다.
2. **입력 자체 줄이기**　긴 테스트 로그는 관련 구간만 추출한다. 한도에 가까워지면 이전 내용을 요약하되 근거 위치와 미해결 항목을 보존한다. 이력 앞부분이 바뀌면 캐시 재사용량도 달라질 수 있다.
3. **실제 수치 확인**　응답의 `usage`에서 사용량을 읽는다. 요청 바이트 크기나 반복된 메시지 개수로 캐시 적중량을 추정하지 않는다.

### 계산 연습

직전 요청의 전체 입력이 다음 요청에서 재사용된다고 가정한 가상 수치다. [실습 JSON](../examples/review-wait/llm-memory-requests.json)의 토큰 수와 무관하다.

| 호출 | 전체 입력 토큰 | 캐시에서 읽은 토큰 | 캐시에서 읽지 않은 입력 |
| --- | ---: | ---: | ---: |
| 1차 | 10,000 | 0 | 10,000 |
| 2차 | 12,000 | 10,000 | 2,000 |
| 3차 | 14,000 | 12,000 | 2,000 |
| 4차 | 16,000 | 14,000 | 2,000 |
| 5차 | 18,000 | 16,000 | 2,000 |
| **합계** | **70,000** | **52,000** | **18,000** |

입력 토큰 기준 캐시 재사용률은 **52,000 ÷ 70,000 ≈ 74.3%**다. 비용을 계산하려면 모델별 일반 입력·캐시 읽기·쓰기·출력 단가와 각 사용량이 추가로 필요하다.

## 제공사별 사용량 대응

다음 표는 각 응답의 `usage` 아래 필드를 기준으로 한다. Claude 열은 후속 비교를 위한 설계안이다.

| OTel 속성 후보 | OpenAI Chat Completions | Claude Messages |
| --- | --- | --- |
| `gen_ai.usage.input_tokens` | `prompt_tokens` | `input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens` |
| `gen_ai.usage.cache_read.input_tokens` | `prompt_tokens_details.cached_tokens` | `cache_read_input_tokens` |
| `gen_ai.usage.cache_write.input_tokens` | 제공 시 `prompt_tokens_details.cache_write_tokens` | `cache_creation_input_tokens` |
| `gen_ai.usage.output_tokens` | `completion_tokens` | `output_tokens` |

- OpenAI에서 캐시 읽기 토큰은 입력 합계에 포함된다. 세부 사용량을 총량에 다시 더하지 않는다. 추론 토큰을 포함하는 출력 합계도 같은 원칙을 따른다.
- 캐시 읽기와 전체 입력을 모두 아는 호출만 분자·분모에 넣는다. 누락값과 실제 0을 구분하고 집계 가능한 호출 수를 함께 표시한다. 분모가 0이면 비율을 표시하지 않는다.
- Mock과 Live는 구분해 집계한다. Mock의 논리적 모델 호출 5회는 외부 API 호출 0회다. 모의 토큰을 실사용량으로 합산하지 않는다.

## 수집 전 검증

1. OpenTelemetry SDK의 `InMemorySpanExporter`에서 부모·자식 관계, span 수, 상태를 검증한다. 모델과 도구의 총 소요 시간은 루트 경과 시간과 구분한다.
2. 속성, 이벤트, 예외 메시지에 API 키·인증 헤더·사용자 질문·프롬프트·코드 원문·도구 출력·모델 내부 추론이 남지 않는지 검사한다. 결정 이벤트에는 차수와 선택한 동작만 담는다.
3. 이후 OTLP/gRPC와 Collector를 연결한다. 트레이스는 Jaeger 같은 추적 백엔드에서, 구조화된 로그는 로그 조회를 지원하는 백엔드에서 확인한다. 실행 ID와 경로처럼 값의 종류가 많은 항목은 지표의 집계 차원에서 제외한다.

## 참고 기준

- [OpenTelemetry 트레이스](https://opentelemetry.io/docs/concepts/signals/traces/) · [오류 기록 원칙](https://opentelemetry.io/docs/specs/semconv/general/recording-errors/)
- [GenAI 에이전트 호출 규약](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/invoke-agent.md) · [GenAI span과 사용량 속성](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/model/gen-ai/spans.yaml)
- [OpenAI Prompt Caching](https://developers.openai.com/api/docs/guides/prompt-caching) · [Chat Completions 사용량 필드](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)
- [Claude Prompt Caching과 토큰 계산](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
