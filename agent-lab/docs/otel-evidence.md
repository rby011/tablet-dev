# A안 · 진단 근거를 OpenTelemetry로 연결하기

> 이 문서와 HTML은 원래 합성 자료를 보존한다. [공통 스키마 v1](common-schema.md)은 같은 기록을 표준 속성으로 변환한 후속 설계다.

[실습 안내](../README.md) · [차수별 해설 화면](../examples/review-wait/otel-guide.html) · [트레이스 OTLP JSON](../examples/review-wait/otel-traces.json) · [로그 OTLP JSON](../examples/review-wait/otel-logs.json)

## 저장소가 필요한 이유

에이전트가 “Bot 리뷰를 제외하면 대기시간은 30분”이라고 답했다. 실행 메모리를 비운 다음에도 **어떤 기준을 조회했는지, 그 기준을 언제 모델 입력에 넣었는지, 답변에서 어느 출처를 인용했는지** 확인하고 싶다. 이전에 제안한 근거 저장소의 목적이 여기에 있다.

| 구분 | 누가 언제 쓰는가 | 이 사례에서 다루는 내용 |
| --- | --- | --- |
| GitHub 저장소 | 개발자가 설계·코드·예시를 버전별로 관리 | 지금 읽는 문서와 합성 데이터 |
| 실행 메모리 | 컨트롤러가 실행 중 다음 요청을 조립 | M01~M11, 도구 응답, 대기 중인 호출 ID |
| 실행 후 근거 기록 | 평가자와 운영자가 결론과 출처를 대조 | E01~E04, 모델 입력과 근거의 관계, 최종 진단 및 인용 |

### DB에 직접 쓰는 방식과 OTel 통합

두 방식 모두 저장 장치가 필요하다. 차이는 **누가 어떤 형식으로 기록을 쓰고 조회하는가**에 있다.

| 비교 | 전용 DB에 직접 저장하는 경우 | A안 · OTel 통합 |
| --- | --- | --- |
| 에이전트가 하는 일 | 업무 테이블에 저장하는 API나 SQL을 호출하고 별도로 계측 | SDK로 트레이스와 로그를 발행. 근거 전용 DB 쓰기 경로는 두지 않음 |
| 3차 근거 | 예를 들어 `evidence` 테이블에 실행 ID, E03, KPI-001을 한 행으로 기록 | `read_spec` span에 E03을 붙이고 같은 span에 연결된 로그에 KPI-001과 판단 기준 기록 |
| 4차 전달 | `model_inputs` 테이블에서 4차와 E03을 연결 | 4차 모델 span의 입력 준비 이벤트에 E03 포함 |
| 5차 인용 | `reports`와 인용 관계를 조회 | 루트에 연결된 보고서 로그의 `cited_sources`에서 E03 확인 |
| 운영 책임 | DB 스키마, 트랜잭션, 권한과 보존 정책을 직접 설계 | 계측 규약, 두 수집 경로, 백엔드의 검색·보관·권한과 누락 검증을 설계 |

OpenTelemetry는 계측·수집·전송의 공통 규격과 도구를 제공한다. 실제 저장과 검색은 백엔드가 한다. 한 제품이 두 신호를 모두 지원하면 함께 사용할 수 있다. 별도 제품을 쓰더라도 같은 실행을 연결할 수 있어야 한다.

```mermaid
flowchart TD
    A[Agent Controller] --> B[OTel SDK]
    B -->|OTLP| C[Collector]
    C -->|Traces| D[트레이스 백엔드]
    C -->|Logs| E[로그 백엔드]
    D --> F[실행과 근거 대조]
    E --> F
```

위 그림은 두 신호의 처리 경로를 구분한다. 첫 실습은 메모리에서 SDK 출력까지 확인했다. [후속 실험](collector-mongodb.md)에서는 두 신호를 실제 Collector로 보내 한 MongoDB의 두 컬렉션에 적재했다.

## 네 가지 구성 요소

| 항목 | 언제 쓰는가 | 이 사례 |
| --- | --- | --- |
| **Span** | 시작과 끝이 있는 작업을 측정 | 분석 전체 `analysis`, 모델 시도 `model`, 도구 실행 `read_spec` |
| **Attribute** | span·이벤트·로그에 검색하거나 비교할 속성을 붙임 | `lab.round=3`, `lab.attempt=1`, `lab.evidence.id=E03` |
| **Span Event** | 특정 시점에 일어난 일을 해당 span 안에 기록 | 요청 구성 직후 모델 span의 `lab.input.ready`, 응답 판단 직후 루트의 `decision` |
| **LogRecord** | 별도 로그 신호에 구조화된 사실과 진단을 기록 | `lab.evidence`의 출처와 사실값, `lab.report`의 진단과 인용 |

트레이스에는 span과 그 안의 이벤트가 있다. 로그는 별도 신호다. 로그의 `eventName`은 로그 종류를 나타내며 같은 이름의 span 이벤트를 추가로 만들지 않는다. `lab.*`와 이벤트명 `decision`은 이 실습의 정의다.

## 5차까지 실제로 무엇이 쌓이는가

아래 표의 메시지 수와 근거는 [기존 모의 요청](../examples/review-wait/llm-memory-requests.json)에서 가져왔다. 실행 ID는 `demo-001`, 재시도는 0회다. 모든 모델 시도는 Mock이며 실제 외부 요청은 없다. 시간 필드는 순서 확인을 위해 합성했고 사용량은 측정하지 않았다.

| 차수 | Span과 주요 속성 | 입력 준비 이벤트의 `lab.evidence.ids` | 행동 결정 이벤트 | 이번 차수에 추가되는 로그 |
| --- | --- | --- | --- | --- |
| 1 | `model` 2개 메시지 → `run_test` 성공, 테스트는 실패 | `[]` | `tool` | **E01** · test_review.py 24행. 기대 30분, 실제 3분 |
| 2 | `model` 4개 → `read_file` | E01 | `tool` | **E02** · test_review.py 15~24행. PR 10:00, Bot 10:03, 사람 10:30 |
| 3 | `model` 6개 → `read_spec` | E01, E02 | `tool` | **E03** · KPI-001. 첫 사람 리뷰만 인정, Bot 제외 |
| 4 | `model` 8개 → `search_code` | E01, E02, E03 | `tool` | **E04** · review.py 8~13행. 유형 필터 없이 최솟값 선택 |
| 5 | `model` 10개 → 종료. 추가 도구 없음 | E01, E02, E03, E04 | `finish` | **보고서** · 원인은 Bot 포함. 사람 리뷰 선별 후 최솟값 계산. E03과 E04의 9~12행 인용. 평가 대기 |

한 트레이스에 **span 10개**가 있다. 루트 1개와 그 자식인 모델 5개, 도구 4개다. **span 이벤트 10개**는 모델별 입력 준비 5개와 루트의 결정 5개다. **로그 5건**은 도구의 근거 4건과 최종 보고서 1건이다. 입력에 같은 근거가 반복돼도 사실값은 다시 적지 않고 ID만 적는다.

<details>
<summary>3차 화면 미리 보기 · 왼쪽 트레이스와 오른쪽 로그를 연결한 예시</summary>

![3차에는 E01과 E02를 입력으로 보내고 read_spec으로 E03을 얻는다.](../examples/review-wait/otel-preview.png)

[otel-guide.html](../examples/review-wait/otel-guide.html)을 내려받아 브라우저에서 열면 5개 차수와 각 JSON을 비교할 수 있다.

</details>

## E03을 따라 읽기

[3차 호출의 SDK 기록 순서](instrumentation.md#3차를-시간순으로-따라가기)에서 같은 기록이 만들어지는 시점을 확인할 수 있다.

아래는 두 OTLP JSON에서 자료형 포장과 일부 공통 필드를 걷어낸 발췌다. 전체 예시의 공통 `traceId`는 `9a727653e6fa409eb590f02d58fde31a`다.

### 3차 · 기준 조회

3차 모델 입력에는 아직 E03이 없다. M07에서 도구를 요청하고 M08로 기준이 돌아오면 컨트롤러가 근거 ID를 부여한다. 도구 span이 끝나기 전에 해당 문맥에서 로그를 발행한다.

```json
{
  "spanId": "bc00000000000003",
  "name": "read_spec",
  "attributes": {
    "lab.round": 3,
    "lab.attempt": 1,
    "lab.execution_status": "success",
    "lab.evidence.id": "E03"
  }
}
```

```json
{
  "spanId": "bc00000000000003",
  "eventName": "lab.evidence",
  "body": {
    "source_id": "KPI-001",
    "facts": {
      "first_human_only": true,
      "exclude_bot": true
    }
  }
}
```

### 4차 · 모델 입력에 포함

요청을 자르거나 요약하는 단계를 마친 뒤 **최종 메시지에 남은 근거**만 기록한다. 이 이벤트는 입력이 준비됐음을 보여준다. 전송 성공이나 모델이 특정 정보를 실제 판단에 사용했다는 사실까지 증명하지는 않는다.

```json
{
  "name": "lab.input.ready",
  "attributes": {
    "lab.evidence.ids": ["E01", "E02", "E03"]
  }
}
```

### 5차 · 보고서에서 인용

마지막 모델 응답 M11이 명시한 출처만 인용으로 연결한다. 컨트롤러가 루트 span을 닫기 전에 보고서 로그를 발행한다. 아래 `spanId`는 루트, `body.model_span_id`는 5차 모델 시도다.

```json
{
  "spanId": "ba00000000000001",
  "eventName": "lab.report",
  "body": {
    "model_span_id": "bb00000000000005",
    "diagnosis_code": "bot_review_included",
    "suggestion_code": "filter_humans_before_min",
    "cited_sources": [
      {"evidence_id": "E03"},
      {"evidence_id": "E04", "lines": [9, 12]}
    ],
    "open_question": "no_human_review",
    "evaluation_status": "pending"
  }
}
```

이 사례에서 E01·E02도 모델 입력에는 있었다. 답변은 KPI-001과 구현 위치만 직접 언급했다. **조회, 입력 포함, 인용, 진단 정확성은 서로 다른 평가 항목**이다. 합성 사례의 사실과 인용은 사람이 대조했다. 실제 모델의 인용은 출처와 일치하는지 검증한 뒤 기록해야 한다.

## 전용 DB 없이 이전 기록을 다시 만드는 법

| [이전 비교 JSON](../examples/review-wait/telemetry-and-evidence.json)의 항목 | A안에서 읽는 위치 |
| --- | --- |
| `run_id`, `trace_id`, `source` | 루트와 각 로그의 `lab.run_id`, 기본 `traceId`, `lab.source.fixture`, `lab.source.revision` |
| `evidence[]` | `lab.evidence` 로그 속성의 차수·도구·상태·근거 ID, 로그의 `spanId`, 본문의 출처·행·사실 |
| `model_inputs[]` | 모델 span의 ID와 차수, 해당 span의 `lab.input.ready` 이벤트가 가진 ID 배열 |
| `report` | 루트에 연결된 `lab.report` 로그의 `lab.round`와 구조화된 본문 |

실행 ID와 근거 ID를 묶어 한 실행 안에서 출처를 구분한다. 트레이스와 로그의 직접 연결은 `traceId + spanId`로 확인한다. 도착 순서에 의존하지 않는다. 실운영에서는 소스와 지표 정의의 버전을 개별 식별한다.

### 보존과 누락의 경계

- [재시도](agent-loop.md#재시도와-호출-한도)가 발생하면 같은 차수에서도 새 모델 span과 입력 준비 이벤트를 남긴다. 응답을 채택한 뒤에만 행동 결정을 기록한다. 중간 실패를 새 근거로 등록하지 않는다.
- 실습에서는 두 신호 모두 빠짐없이 수집하는 조건을 둔다. 토큰은 Live에서 제공된 값만 모델 span 속성으로 기록한다. 원본 프롬프트·소스·도구 응답·개인정보·비밀값은 제외한다. ID를 지표의 집계 차원으로 쓰지 않는다.
- 트레이스가 누락되면 로그의 근거와 진단은 읽을 수 있어도 차수별 입력은 확인하기 어렵다. 로그가 누락되면 근거 ID는 보여도 사실을 대조하기 어렵다. 누락은 **확인 불가**로 분류하고 미조회로 단정하지 않는다.
- 수집 필터, 샘플링, 신호별 보존 기간과 조회 권한을 맞춰야 한다. 기록의 완전성 보장, 평가 상태 수정, 장기 감사가 필요해지면 업무 DB나 별도 영속화 경로를 다시 검토한다.

## 확인 자료

[로컬 실험 기록](../experiments/2026-12-31.md) · [OTel 범위와 백엔드](https://opentelemetry.io/docs/what-is-opentelemetry/) · [Span과 이벤트](https://opentelemetry.io/docs/concepts/signals/traces/) · [LogRecord 데이터 모델](https://opentelemetry.io/docs/specs/otel/logs/data-model/) · [Collector 파이프라인](https://opentelemetry.io/docs/collector/architecture/) · [OTLP 인코딩](https://opentelemetry.io/docs/specs/otlp/)
