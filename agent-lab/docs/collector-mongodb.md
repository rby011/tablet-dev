# OTLP/gRPC에서 MongoDB까지 · 5회 호출을 KPI 한 건으로 묶기

[실습 안내](../README.md) · [공통 스키마 v1](common-schema.md) · [KPI 정의](agent-kpis.md) · [실험 기록](../experiments/2026-12-31.md#7-collector와-mongodb)

> [후속 B안 실험](../experiments/mongodb-exporter/README.md)은 Collector에 MongoDB Exporter를 포함해 별도 적재기 없이 직접 저장했다. 이 문서는 비교 기준인 P08의 구조를 설명한다.

**P08 제안**　[A안](otel-evidence.md)을 유지한다. 에이전트는 OTel SDK로 관측 데이터를 보낸다. MongoDB는 수집한 기록과 집계 결과를 보관한다. 실행 중 다음 모델 요청은 여전히 컨트롤러가 메모리에서 조립한다. MongoDB의 로그가 늦어져도 모델을 기다리게 할 필요가 없다.

**먼저 볼 결과**　테스트는 30분을 기대했는데 3분이 나왔다. 3차 도구가 찾은 E03은 Bot을 제외하라는 규칙이다. 4차 도구가 찾은 E04는 필터 없이 최솟값을 고른다는 코드 근거다. 두 근거가 실제로 5차 모델 입력에 있었는지, 보고서가 둘을 인용했는지, 인용한 행이 맞는지를 각각 조회한다.

## 1. 어디서 무엇을 처리하나

```mermaid
flowchart TD
    S["Agent SDK · 실험에서는 v1 재생"] -->|OTLP/gRPC| R["Collector · 4317"]
    R --> T["traces · 속성 선별"]
    R --> L["logs · 속성 선별"]
    T -->|TraceService.Export| W["별도 적재기 · 14317"]
    L -->|LogsService.Export| W
    W --> A["spans · 10건"]
    W --> B["logs · 5건"]
    A --> C["MongoDB 집계 · 실행 단위"]
    B --> C
    C --> D["run_kpis · 1건"]
    C --> E["연결 상세 · 입력 10건과 인용 2건"]
```

| 구간 | 입력 | 처리와 결과 |
| --- | --- | --- |
| 송신 | [v1 트레이스](../examples/review-wait/v1/otel-traces.json)와 [v1 로그](../examples/review-wait/v1/otel-logs.json) | 실험에서는 ID를 바이트로 복원하고 Protobuf 요청을 만들어 두 종류의 Export RPC를 호출했다. 첫 전송의 메시지 본문은 트레이스 4,411바이트, 로그 2,484바이트였다. 압축·전송 헤더는 제외했다. |
| Collector 수신 | `TraceService.Export`, `LogsService.Export` | gRPC 수신기가 Protobuf를 역직렬화해 Collector 내부 형식으로 넘긴다. 트레이스와 로그는 각각 별도 파이프라인을 거친다. 한 번의 RPC에 여러 실행이 들어가거나 한 실행이 여러 요청으로 나뉠 수 있다. |
| Collector 처리·전송 | [로컬 설정](../examples/review-wait/mongo/collector.yaml) | `memory_limiter` 뒤에 `transform/lab`을 적용한다. 리소스, span, 이벤트, 로그별로 허용 속성을 남긴다. `otlp_grpc/lab`의 큐에서 묶어 별도 적재기로 전송한다. |
| 적재기 | 다시 직렬화된 두 종류의 OTLP 요청 | gRPC가 해석한 객체를 순회한다. 스키마·자료형을 확인하고 [키 매핑](../examples/review-wait/mongo/mapping.json)을 적용해 BSON 문서로 저장한다. 로그가 먼저 도착해도 보관한다. |
| MongoDB 집계 | [spans](../examples/review-wait/mongo/spans.json)와 [logs](../examples/review-wait/mongo/logs.json) | 루트를 찾아 두 신호를 연결하고 누락 여부를 확인한다. [집계식](../examples/review-wait/mongo/aggregations.js)이 [이 결과](../examples/review-wait/mongo/query-results.json)를 만들었다. 대시보드는 실행별 결과를 사용하고 상세 조사 시 원본을 조회한다. |

**실험 범위**　로컬에서 실제 Collector와 MongoDB 사이에 이 합성 입력을 검증하는 임시 gRPC 적재기를 두었다. 이 저장소에는 설계, 설정 예시, 적재 후 문서와 집계식을 제공한다. 상시 실행할 적재기와 에이전트는 구현 전이다. 설정만 실행하면 14317 포트에서 수신할 서비스가 필요하다. 아래 6절은 적재한 문서부터 재현한다.

## 2. 호출마다 어떤 문서가 남나

모든 행은 `demo-001`의 같은 트레이스에 속한다. 각 모델 span의 `lab.input.ready`는 입력에 넣은 근거를, 루트의 `decision`은 응답 채택 후 결정을 기록한다. 입력 시점에는 현재 차수의 도구 결과가 아직 없다. 도착 순서 대신 차수와 시도 번호로 읽는다.

| 차수 | 모델 입력 메시지 | 입력 근거 | 루트 결정과 후속 작업 | 연결된 로그의 핵심 값 |
| --- | ---: | --- | --- | --- |
| 1 | 2 | 빈 배열 | tool → run_test | E01 · 기대 30분, 실제 3분. 테스트 실패를 반환한 도구는 정상 실행 |
| 2 | 4 | E01 | tool → read_file | E02 · PR 10시, Bot 10시 3분, 사람 10시 30분 |
| 3 | 6 | E01, E02 | tool → read_spec | E03 · KPI-001은 첫 사람 리뷰만 인정하고 Bot 제외 |
| 4 | 8 | E01, E02, E03 | tool → search_code | E04 · review.py 8~13행에서 필터 없이 최솟값 선택 |
| 5 | 10 | E01, E02, E03, E04 | finish → 보고서 | 루트의 lab.report · E03과 E04 9~12행 인용. 사람 리뷰만 남긴 뒤 최솟값을 계산하라고 제안 |

- **spans 10건**　루트 1개, 모델 5개, 도구 4개다. span 문서의 `events[]` 배열에 결정 5건과 입력 준비 5건을 넣는다. 이벤트가 10개 더 있어도 span 건수는 10개다.
- **logs 5건**　도구별 `lab.evidence` 4건과 루트의 `lab.report` 1건이다. 근거 본문을 다음 호출마다 복사하지 않고 입력 이벤트에 ID 배열을 남긴다. 모델에 전달한 메시지 전문은 저장하지 않는다.
- **run_kpis 1건**　실행당 한 문서를 둔다. `ready`는 집계할 기록이 충분한지를, `phase`는 분석이 성공적으로 끝났는지를, `evaluation_at_report`는 보고 시점에 정답 판정이 있었는지를 나타낸다.

## 3. Protobuf가 문서로 바뀌는 과정

OTLP JSON은 내용을 읽기 위한 표현이다. gRPC 전송 시에는 Protobuf의 바이트와 자료형을 사용한다. 적재기는 두 RPC에 대해 다음 순서로 처리한다.

```python
# 적재기 의사코드. 각 결과는 버전별 계약과 대조하고 허용 필드만 보관한다.
for rs in trace_request.resource_spans:
    for scope in rs.scope_spans:
        for span in scope.spans:
            doc = project_span(rs.resource, scope.scope, span)
            doc["events"] = [project_event(e) for e in span.events]
            insert_once("spans", doc)

for rl in logs_request.resource_logs:
    for scope in rl.scope_logs:
        for record in scope.log_records:
            doc = project_log(rl.resource, scope.scope, record)
            doc["body"] = validate_body(record.event_name, decode_any_value(record.body))
            insert_once("logs", doc)
```

| OTLP 입력 | 적재 시 처리 | BSON 문서의 예 |
| --- | --- | --- |
| resource, scope | 계측한 서비스와 계측기 정보를 각 문서에 보관 | `resource.service = "agent-lab"`, `resource.schema_version = "1.0.0"`, `scope_name = "agent-lab.design"` |
| trace_id, span_id, parent_span_id | 각각 16, 8, 8바이트를 소문자 16진 문자열로 변환한다. 루트의 빈 부모는 null | `span_id = "bc00000000000003"` |
| start_time_unix_nano 등 | 나노초 정수의 Int64 범위를 확인한다. 예시 파일은 Extended JSON의 `$numberLong` 사용 | `start_ns`, `end_ns`, `events[].time_ns`, `time_ns`, `observed_ns` |
| attributes의 반복 KeyValue | 같은 키 중복을 거부하고 AnyValue의 실제 자료형을 보존한다. 점을 포함한 OTel 이름을 허용 목록의 조회 키로 바꾼다. `a`는 속성 객체다. | `lab.round`의 int_value → `a.round = 3`, `gen_ai.tool.name` → `a.tool_name = "read_spec"` |
| 이벤트 속성의 array_value | 문자열 배열로 변환한다. 빈 배열과 이벤트 유실을 구분한다. | 4차 `events[0].a.evidence_ids = ["E01","E02","E03"]` |
| 로그 body의 kvlist_value | 중첩된 KeyValue, 배열, 불리언, 정수, 문자열을 재귀적으로 변환한다. 허용한 본문 구조만 통과시킨다. | `body.facts.exclude_bot = true`, `body.lines = [8,13]` |

`received_at`은 적재기가 삽입할 때 붙이는 별도 UTC 시각이다. 재전송 대조와 공유 예시에서는 제외했다. 발생·관측 시각과 수신 시각을 섞어 지연을 계산하지 않는다. 이 예시에서 모든 업무 시각은 합성했다.

### 3차를 한 건씩 읽기

아래는 같은 `trace_id = 9a727653e6fa409eb590f02d58fde31a`를 공유하는 **문서 발췌**다. 루트 직계 자식인 모델과 도구는 서로 다른 span이다.

```json
{
  "span_id": "bc00000000000003",
  "parent_span_id": "ba00000000000001",
  "a": {
    "op": "execute_tool", "round": 3, "attempt": 1,
    "tool_name": "read_spec", "call_id": "call_003",
    "execution_status": "success", "evidence_id": "E03"
  }
}
```

```json
{
  "span_id": "bc00000000000003",
  "event_name": "lab.evidence",
  "a": {"run_id": "demo-001", "round": 3, "attempt": 1, "evidence_id": "E03"},
  "body": {"source_id": "KPI-001", "facts": {"first_human_only": true, "exclude_bot": true}}
}
```

| 루트 시작 후 | 데이터 | 확인할 관계 |
| --- | --- | --- |
| 205~255 ms | 3차 모델 `bb00000000000003` | 메시지 6개와 E01·E02 입력 |
| 260 ms | 루트의 3차 1시도 decision | tool 결정 |
| 265~290 ms | 3차 도구 `bc00000000000003` | 285 ms에 도구 문맥에서 E03 로그를 발행 |
| 306 ms | 4차 입력 이벤트 | E03을 처음 포함 |
| 406 ms | 5차 입력 이벤트 | E03과 E04 모두 포함 |
| 465 ms | 루트 `ba00000000000001`의 보고서 | `body.model_span_id = "bb00000000000005"`인 모델 입력과 인용을 비교 |
| 470 ms | 루트 종료 | 모델 5회, 도구 4회, 재시도 0회와 실제로 받은 span 수를 대조 |

## 4. 무엇을 키로 연결하나

`trace_id`만으로 모든 span과 로그를 조합하면 10 × 5 = 50쌍이 만들어진다. 업무 로그의 소유 관계는 5개뿐이다. 반대로 같은 span에 속한 로그만 보면 다른 차수의 입력에 E03이 실렸는지 알 수 없다. 따라서 **어느 span에서 기록했는가**와 **어느 입력·인용이 이 근거를 가리키는가**를 분리한다.

| 질문 | 연결 기준 | 결과 |
| --- | --- | --- |
| 어떤 모델과 도구를 실행했나 | 루트와 동일한 trace, `parent_span_id = root.span_id`, 지정 scope·서비스·스키마, `a.op`이 chat 또는 execute_tool | 모델 5개와 도구 4개. 중첩 HTTP·자동 모델 span 제외 |
| 어떤 모델 응답을 채택했나 | 루트 decision과 모델의 `(round, attempt)` | tool 4회, finish 1회. 재시도 전 실패는 별도 집계 |
| 어느 도구가 근거를 만들었나 | 같은 trace·run·자료 버전의 로그 중 `span_id`와 `event_name`, 도구명·차수·시도·근거 ID·실행 성공 대조 | E01~E04 각각 1건 |
| 어떤 모델 요청에 들어갔나 | 각 `lab.input.ready`의 근거 ID마다 앞선 차수에서 종료한 도구와 그 로그 1건을 조회 | 0 + 1 + 2 + 3 + 4 = 10개 관계. E03은 4·5차 2개 관계 |
| 어떤 입력과 인용을 비교하나 | 보고서 `span_id`는 루트다. `body.model_span_id`로 같은 차수의 finish 모델을 찾고 `cited_sources[]`의 ID와 행을 대조 | E03 · KPI-001, E04 · review.py의 9~12행 |

[MongoDB 집계식](../examples/review-wait/mongo/aggregations.js)은 `$match`로 루트를 선택한다. `$lookup` 두 번으로 직계 자식과 같은 실행의 로그를 별개 배열로 가져온다. `$filter`와 `$map`으로 도구와 근거를 연결한다. `$reduce`로 입력의 참조 관계를 모으고 상세 조회에서만 필요한 쪽을 `$unwind`한다. 실행별 집계는 한 문서를 유지한다. 실습의 `inputLinks`와 `citationLinks`는 후보를 살펴보는 용도다. `ready` 검사와 인용 검증을 거쳐야 수치를 확정한다.

### 중복과 인덱스

- `spans._id`는 `trace_id:span_id`, `logs._id`는 `trace_id:span_id:event_name`이다. 이 과제에서는 도구당 근거 1건, 완료 루트당 보고서 1건이다. 한 span이 같은 종류의 로그를 여러 번 내면 SDK가 발급한 안정적인 레코드 ID를 키에 추가해야 한다.
- 적재기는 삽입을 시도한다. 고유 키가 충돌하면 처음 저장된 문서에서 수신 시각을 뺀 내용까지 비교한다. 동일하면 수신 성공으로 처리하고 다르면 충돌로 분리한다. 다른 본문으로 덮어쓰지 않는다. 모델의 재시도는 새 span ID를 쓰므로 기록이 남는다.
- `run_kpis._id`는 루트 문서의 `_id`를 그대로 쓴다. 한 서비스에서 실행 ID마다 루트 한 개를 허용한다. 아래는 합성 실습에서 적용한 인덱스다. 다중 조직 적용 시 인증된 조직 ID를 모든 키와 조회 범위에 포함한다.

```javascript
db.spans.createIndex({trace_id:1, span_id:1}, {unique:true})
db.spans.createIndex({"resource.service":1, "a.run_id":1}, {
  unique:true, partialFilterExpression:{"a.op":"invoke_agent", parent_span_id:null}
})
db.spans.createIndex({trace_id:1, parent_span_id:1, start_ns:1})
db.logs.createIndex({trace_id:1, span_id:1, event_name:1}, {unique:true})
db.logs.createIndex({trace_id:1, "a.run_id":1, event_name:1})
db.logs.createIndex({trace_id:1, "a.run_id":1, "a.evidence_id":1}, {
  unique:true, partialFilterExpression:{event_name:"lab.evidence"}
})
```

## 5. KPI를 언제 확정하나

먼저 루트의 시도 수와 자식 span 수를 대조한다. 각 입력 이벤트와 결정, 최종 모델, 근거와 로그의 연결을 확인한다. 이 사례에서 필요한 로그는 **근거 ID가 있는 도구 4개 + 완료 보고서 1개**다. 실패한 실행은 보고서를 기대하지 않는다. `ready`는 이 실습에서 정한 연결 검사를 통과했다는 뜻이다. 데이터 전체의 진실성이나 보고서의 정확성까지 보장하지 않는다.

| 지표 | 확인한 자료와 계산 | 정상 결과 |
| --- | --- | ---: |
| K02 분석 완료율 | 집계 가능한 종료 실행 중 completed이며 stop인 수 | 1/1 |
| K03·K13 시간 | 루트 470 ms, 모델 5 × 50 ms, 도구 4 × 25 ms. 나머지는 루트에서 직계 자식 시간 구간의 합집합을 뺀 값 | 나머지 120 ms |
| K09·K10 실행과 테스트 | 도구 4건 모두 성공. run_test가 반환한 테스트는 1건 실패 | 각각 4/4, 1/1 |
| K11 입력량 | 시도별 메시지 수 합산. 동일 이력이 반복됨 | 30개, 평균 6개 |
| K17 다음 입력 반영률 | 다음 차수 첫 시도에 직전 근거가 들어간 수 ÷ 다음 차수가 있는 근거 수 | 4/4 = 100% |
| K18 최종 입력 근거 인용률 | 최종 입력 ID와 인용 ID의 교집합 E03·E04 ÷ 최종 입력의 고유 근거 4개 | 2/4 = 50% |
| K19 인용 참조 일치율 | 최종 입력에 있고 출처가 확인되며 인용 행이 유효한 참조 수 ÷ 중복 제거한 인용 수. E04의 9~12행은 8~13행 안이다. | 2/2 = 100% |
| K23 업무 로그 연결률 | 의도한 span에 연결된 근거와 보고서 수 ÷ 기대한 로그 수 | 5/5 = 100% |
| K24 기대와 실제 차이 | E01의 expected_minutes − actual_minutes | 27분 |
| K26 규칙과 구현의 불일치 | E03의 exclude_bot이 참이고 E04가 min을 쓰며 reviewer_filter_before_min이 거짓 | 1건 |

K24·K26은 이 과제에만 적용한다. 27분은 테스트 결과의 오차다. 인용한 행의 범위가 맞더라도 진단의 정답 여부는 별도 평가가 필요하다. Mock의 외부 모델 요청은 0회다. 토큰·캐시 사용량은 미제공으로 `null`이다. 전체 26개 지표 중 추가 평가, 선택 HTTP 계측 등이 필요한 항목은 [별도 정의](agent-kpis.md)를 참조한다.

| 변형 | 수집 상태 | 분석 결과 |
| --- | --- | --- |
| 로그만 먼저 도착 | 저장 5건, 루트 없음 | 실행 행 없음. 분모에 추가하지 않음 |
| 루트와 자식은 모두 도착, E03 로그 지연 | 로그 4/5, 4·5차 입력 관계 두 개 미확인 | `ready=false`, `measures=null`. E03 도착 후 다시 계산 |
| E03 로그 정상, 4차 입력에만 E03이 없음 | 로그 5/5, 모든 입력 이벤트 존재 | `ready=true`, K17은 3/4. 실제 누락을 측정 |
| E04 인용이 9~16행 | 로그 5/5, 인용 ID 2개 확인 | K18은 2/4 유지, K19는 1/2로 하락 |
| 5차 응답 잘림 | 보고서 없이 근거 4/4 | `ready=true`, `phase=failed`. 완료율 분모에 포함, 인용률 미산출 |

## 6. 저장된 예시로 집계 다시 실행하기

MongoDB 7.0 계열의 **비어 있는 연습용 DB**와 Database Tools, mongosh가 있는 환경을 가정한다. [집계 파일](../examples/review-wait/mongo/aggregations.js)과 두 JSON이 있는 `agent-lab/examples/review-wait/mongo` 디렉터리에서 실행한다. 두 파일의 `$numberLong`을 유지한다. `mongoimport`는 초기에 한 번 쓰는 도구다. 적재기의 중복 대조 기능은 별도다.

```bash
mongoimport --db agent_lab_p08 --collection spans --file spans.json --jsonArray
mongoimport --db agent_lab_p08 --collection logs --file logs.json --jsonArray
mongosh agent_lab_p08
```

mongosh에서 위 인덱스를 만든 뒤 아래를 실행한다. 집계 파일 자체는 쿼리 정의만 만든다.

```javascript
load("aggregations.js")
db.spans.aggregate(agentLab.rounds).toArray()          // 모델 시도 5건
db.spans.aggregate(agentLab.inputLinks).toArray()      // 입력과 근거의 연결 10건
db.spans.aggregate(agentLab.citationLinks).toArray()   // 보고서의 인용 2건
db.spans.aggregate(agentLab.kpis).toArray()            // 실행별 집계 1건
```

다음 두 줄 중 첫 줄은 `$merge`로 `run_kpis` 컬렉션에 문서를 쓰거나 같은 키의 결과를 교체한다. 두 번째 줄은 `ready=true`인 실행을 서비스·버전·모드·합성 여부로 구분해 요약한다. 기간을 지정할 때는 `ended_ns` 범위를 먼저 걸고, 여러 실행의 비율은 분자 합을 분모 합으로 나눈다. 분모가 0이면 `null`이다.

```javascript
db.spans.aggregate(agentLab.materialize).toArray()
db.run_kpis.aggregate(agentLab.summary).toArray()
```

검증에는 동일한 파이프라인 배열을 PyMongo에 전달했다. 예시 문서를 Extended JSON으로 다시 읽어 결과를 대조했다. 셸 명령은 재현 절차 예시다.

## 7. 운영으로 확장할 때

1. **전송 신뢰성**　Collector의 응답은 해당 구간의 수신 상태를 나타낸다. 현재 메모리 큐는 재시작 시 유실될 수 있다. 운영에서는 영속 큐, 용량, 재시도 한도와 데이터 거절·전송 실패를 관찰한다. 수신 측이 부분 성공을 응답하면 전체를 재전송하지 않는다. 적재기는 일시적인 DB 장애와 영구적인 입력 오류를 구분해야 한다.
2. **지연 도착**　실습에서는 적재 후 명시적으로 다시 계산했다. 운영 후보는 변경된 trace만 단일 작업자가 순차 재집계하는 방식이다. 주기적으로 미완료 건도 재검사한다. 누락이 오래된 건, 루트 없는 로그, 지연 시간을 별도 표시한다. 완료율과 함께 보류 건수를 표시하고, 통째로 유실된 실행은 별도 실행 장부와 대조한다.
3. **규모와 보존**　한 실행을 큰 문서에 계속 추가하면 동시 쓰기와 BSON 16 MiB 한도에 부딪힐 수 있다. span과 로그를 나눠 저장하고 이벤트만 내장한다. 긴 실행에서는 집계 중 생기는 배열도 제한해야 한다. 필요한 필드만 투영하고 범위별로 계산한다. 두 신호의 보존 기간을 맞추고 원본 삭제 후 남길 결과와 재계산 기한을 정한다.
4. **정보 보호**　예시는 루프백 평문과 합성 데이터 전용이다. 속성 허용 목록은 로그 본문·이벤트 이름·상태 메시지까지 정제하지 않는다. 송신 전에 민감정보를 제외하고 수신 측에서도 본문 구조와 크기를 제한한다. 운영 전 mTLS, 인증된 조직 경계, 수집·상세 조회·집계 읽기 권한을 분리한다.

**공식 참고 자료**　[Collector 구조](https://opentelemetry.io/docs/collector/architecture/) · [OTLP 전송 규약](https://opentelemetry.io/docs/specs/otlp/) · [Collector 장애 대응](https://opentelemetry.io/docs/collector/resiliency/) · [MongoDB $lookup](https://www.mongodb.com/docs/manual/reference/operator/aggregation/lookup/) · [$unwind](https://www.mongodb.com/docs/manual/reference/operator/aggregation/unwind/) · [$merge](https://www.mongodb.com/docs/manual/reference/operator/aggregation/merge/) · [문서 크기 제한](https://www.mongodb.com/docs/manual/reference/limits/)
