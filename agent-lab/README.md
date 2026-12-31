# Agent Observability Lab

**테스트가 실패해도 에이전트는 성공할 수 있을까?** 첫 실습에서는 테스트가 기대한 리뷰 대기시간은 **30분**인데 함수가 **3분**을 반환한 이유를 찾는다. 에이전트가 근거를 모아 원인과 수정 방향을 설명하면 분석 목표를 달성한다. 코드 수정과 테스트 통과 여부는 후속 작업에서 확인한다.

이 사례로 LLM이 다음 행동을 고르는 과정과 컨트롤러가 도구를 실행하는 과정을 따라간다. 같은 모의 실행을 OpenTelemetry 트레이스와 로그로 재구성해 MongoDB에서 조회한다.

**[1단계 구현 기준과 검토 기록](docs/implementation-handoff.md)** · [진단과 평가](https://github.com/rby011/tablet-dev/blob/8b11ad2f585e006a0c07233ae74558d80f142ed1/agent-lab/docs/evaluation-contract.md) · [태블릿 실행](https://github.com/rby011/tablet-dev/blob/2444f4643a9cdd39a3fe3f28bc6968466057fc29/agent-lab/docs/runtime-ui.md) · [인수 시험 14개](https://github.com/rby011/tablet-dev/blob/2444f4643a9cdd39a3fe3f28bc6968466057fc29/agent-lab/docs/runtime-acceptance.md)

**비교 실험 설계안**　[기존 에이전트와 자율형 에이전트가 같은 실패를 조사하는 과정](docs/autonomous-comparison.md) · [OTel로 동작과 진단 성과를 비교하는 기준](docs/comparison-telemetry.md)

## 실습 실행하기

[F · 실제 OpenAI API와 Prompt Caching](docs/stage-f.md)에서 호출별 입력·출력·캐시 토큰과 평가를 확인한다. 기본 모드는 계속 Mock이다. [실측 기록 HTML](examples/review-wait/agent-live-run.html)로 5차 호출과 캐시 읽기 비율 69.33%를 확인할 수 있다.

[E · 태블릿 실습 화면](docs/stage-e.md)에서 사양 E03이 3차 조회부터 4차 입력과 5차 인용까지 이어지는 경로를 확인한다.

[D · OTLP 전송과 MongoDB 조회](docs/stage-d.md)에서 같은 실행의 SDK 기록과 저장된 문서를 대조한다.

[C · SDK 계측과 규칙 평가](docs/stage-c.md)에서 실행 한 건의 분석과 평가를 각각 추적한다. 사양 조회, 모델 입력, 최종 인용이 언제 연결되는지 확인한다.

[B · Mock LLM과 Memory 5차 실행](docs/stage-b.md)에서 한 단계씩 보거나 연속 실행한다. 각 차수의 요청, 응답, 도구 결과와 누적 이력을 확인할 수 있다.

[실패 재현과 도구 4종 실행 안내](docs/stage-a.md)에서 시작한다. 이 단계는 로컬 Linux에서 모델 호출 없이 네 도구를 실행한다.

## 현재 위치

| 구분 | 2026-12-31 기준 | 확인할 곳 |
| --- | --- | --- |
| 프로젝트 결정 | 테스트 실패 분석부터 시작하고 구현에 앞서 설계를 정리한다. | [결정과 미결 사항](docs/decisions.md) |
| 모의 사례 | 요청 5회, 도구 결과 4개, 최종 답변 1개를 구성했다. | [차수별 해설](docs/agent-loop.md) |
| 리뷰 반영 | 분석 실패 기록과 컨트롤러의 재시도 관리를 확정했다. | [종료 상태](docs/observability.md#종료-상태) · [재시도와 호출 한도](docs/agent-loop.md#재시도와-호출-한도) |
| A안 · OTel 통합 | 근거 4건과 입력 이력 5건, 진단 1건을 OTel 트레이스와 로그로 표현했다. | [저장소의 역할과 차수별 설계](docs/otel-evidence.md) |
| SDK 삽입 위치 | Controller·LLM Client·Tool Manager의 계측 시점을 설계하고 자동 계측 범위를 모의 전송으로 확인했다. | [세 컴포넌트의 계측 순서](docs/instrumentation.md) |
| 공통 스키마 v1 제안 | 기본 필드·표준 속성·프로젝트 확장 및 로그 본문 84개 항목에 수집 조건과 주체를 연결했다. | [필드 사전](docs/common-schema.md) · [JSON](schema/agent-v1.json) |
| KPI 26개 | 실행·시간·사용량·근거·평가를 단위와 분모별로 구분한다. | [산식과 5회 호출 검산](docs/agent-kpis.md) |
| Collector와 MongoDB | 합성 기록을 OTLP/gRPC로 재생해 span 10개와 로그 5개를 저장하고 실행 1건으로 집계했다. | [파싱·저장·연결 설계](docs/collector-mongodb.md) · [조회 결과](examples/review-wait/mongo/query-results.json) |
| B안 · 직접 저장 | MongoDB Exporter를 포함한 Collector를 빌드했다. 기존 집계식으로 21개 값과 5개 미산출 상태가 일치했다. | [빌드와 9개 시험](experiments/mongodb-exporter/README.md) · [검증 결과](experiments/mongodb-exporter/results/verification.json) |
| 실험 기록 | 선택적 PR 리뷰와 GitHub Actions의 OpenAI 텍스트 응답을 확인했다. | [실행 결과와 검증 범위](experiments/2026-12-31.md) |
| 새 설계 검토 | 진단·채점과 실행·화면에 관한 Claude 의견 5건을 두 PR에 반영했다. | [두 리뷰와 보완 내역](docs/implementation-handoff.md#검토-기록과-한계) |
| A · 구현 | 실제 테스트 실패 1건을 재현하고 도구 4종의 반환값을 기존 이력과 대조한다. | [실행 안내](docs/stage-a.md) · [이후 순서](docs/implementation-handoff.md#구현에-들어가면) |
| B · 구현 | Mock과 Controller가 도구 결과를 다음 입력에 누적하고 인용을 검증한다. | [5회 실행과 Memory](docs/stage-b.md) |
| C · 구현 | 메모리에서 SDK 신호를 수집하고 정제된 자료로 별도 평가한다. | [SDK 실행과 검증](docs/stage-c.md) |
| D · 구현 | 새 SDK 기록을 전용 Collector로 전송하고 지연·중복·역순에서 평가와 KPI를 재검산한다. | [저장과 조회](docs/stage-d.md) |
| E · 구현 | 비공개 브라우저에서 단계와 연속 실행을 제어하고 재접속, 저장 지연과 진단 평가를 확인한다. | [태블릿 실습](docs/stage-e.md) |
| F · 구현 | 한 번 동의한 합성 분석에서 모델이 고른 도구와 실제 사용량을 확인한다. | [실행과 캐시 해석](docs/stage-f.md) |

## 태블릿에서 예시 따라가기

아래는 설계 당시 작성한 모의 예시다. [구현된 B](docs/stage-b.md)는 마지막 답변을 JSON으로 구조화하고 실제 도구 결과를 사용한다.

1. [5회 호출 표](docs/agent-loop.md)에서 매 요청에 새로 들어간 메시지를 확인한다. GitHub에서 바로 읽을 수 있다.
2. [LLM 호출과 메모리 HTML](examples/review-wait/llm-memory-guide.html)을 **Download raw file**로 내려받아 브라우저에서 연다. 차수별 탭과 **요청 본문 전체**를 펼쳐 비교한다. API 키나 인터넷 연결 없이 볼 수 있다.
3. [같은 예시의 JSON](examples/review-wait/llm-memory-requests.json)에서 `turns[0].tool_result_message`와 `turns[1].request.messages[3]`을 비교한다. 같은 도구 결과가 다음 요청에 그대로 실린다.
4. [A안 · OTel 해설 화면](examples/review-wait/otel-guide.html)을 내려받아 연다. 3차에 확보한 E03이 4차 입력에 들어가고 5차 답변에서 언급되는 과정을 따라간다. [GitHub에서 바로 읽기](docs/otel-evidence.md)와 [이전 비교안](docs/evidence-options.md)도 제공한다.
5. 같은 화면에서 **SDK 호출 순서**를 펼친다. [3차 시퀀스와 Python 의사코드](docs/instrumentation.md)를 보며 도구의 근거 로그를 언제 발행해야 하는지 확인한다.
6. [공통 스키마 v1](docs/common-schema.md)에서 기존 예시를 표준 키로 바꾼 [트레이스](examples/review-wait/v1/otel-traces.json)와 [로그](examples/review-wait/v1/otel-logs.json)를 대조한다. 기존 HTML은 변환 전 예시다. 두 버전은 동일한 실행을 나타낸다.
7. [MongoDB 저장 설계](docs/collector-mongodb.md)의 3차 E03을 [도구 span](examples/review-wait/mongo/spans.json)과 [근거 로그](examples/review-wait/mongo/logs.json)에서 찾는다. [집계식](examples/review-wait/mongo/aggregations.js)으로 4·5차 입력과 최종 인용을 연결한다.
8. [직접 저장한 로그](experiments/mongodb-exporter/results/otel_logs.json)에서 E03을 찾고 [원본 트레이스](experiments/mongodb-exporter/results/otel_traces.json)의 4·5차 입력에서 같은 ID를 찾는다. [실험 보고서](experiments/mongodb-exporter/README.md)에서 기본 설정과 보완 후의 차이를 비교한다.

<details>
<summary>2차 요청 화면 미리 보기</summary>

![테스트 결과 M04에 나온 파일명을 이용해 M05에서 테스트 코드를 요청한다.](examples/review-wait/preview.png)

</details>

## 다음 실습의 완료 기준

| 순서 | 해 볼 일 | 통과 기준 |
| --- | --- | --- |
| 1. Mock | 고정된 모델 응답과 격리된 테스트 프로젝트로 한 단계씩 실행한다. | 키 없이 5회 요청을 재현하고 파일 변경 없이 원인과 수정 방향을 제시한다. |
| 2. 로컬 계측 | 같은 실행의 기록을 SDK로 수집해 메모리에서 확인한다. | 재시도 없는 경우 트레이스 1개에서 분석 1개, 모델 5개, 도구 4개의 span을 확인한다. |
| 3. Live | 명시적으로 선택한 실행에서만 실제 모델을 호출한다. | 호출 순서가 달라도 근거와 결론을 평가하고 실제 사용량을 기록한다. |
| 4. 수집과 조회 | Collector에서 트레이스와 로그를 각각 지원하는 백엔드로 보낸다. | 같은 실행의 지연, 실패 지점과 근거를 두 신호에서 연결한다. |

위 목록은 초기 실습 구상이다. [현재의 구현 순서와 확정 정책](docs/implementation-handoff.md)은 키 없이 저장과 화면을 먼저 확인한 뒤 Live를 선택하도록 제안한다.

## 기록을 유지하는 방법

- 결정을 바꾸면 [결정 기록](docs/decisions.md)에 날짜와 이유, 대체된 항목을 남긴다. 구현 방법은 해당 설계 문서에서 갱신한다.
- 재현할 입력과 예상 결과는 `examples/<사례명>/`에 둔다. 동일 사례의 JSON, HTML, 미리 보기에서 수치가 일치해야 한다.
- 실제 실행 결과는 `experiments/YYYY-MM-DD.md`에 조건, 커밋, 실행 링크, 관측값, 한계와 함께 추가한다. 과거 관측값은 보존한다.
- 저장소 공통 규칙은 [AGENTS.md](../AGENTS.md)에서 관리한다. 실험 문서에는 키, 대화 원문, 실제 업무 코드와 원본 로그를 넣지 않는다.
