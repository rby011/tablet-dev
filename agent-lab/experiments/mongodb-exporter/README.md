# B안 실험 · Collector에서 MongoDB로 직접 적재

**결과**　기존 [5회 호출 트레이스](../../examples/review-wait/v1/otel-traces.json)와 [로그](../../examples/review-wait/v1/otel-logs.json)를 실제 MongoDB 7.0.50에 적재했다. 기존 [P08의 별도 적재기](../../docs/collector-mongodb.md)는 실행하지 않았다. Collector의 속성 복사, 고유 인덱스와 읽기 전용 뷰를 적용한 뒤 [기존 집계 코드](../../examples/review-wait/mongo/aggregations.js)를 수정 없이 사용했다. **실행별 measures 43개 필드와 5개 차수의 조회 결과가 값 기준으로 일치**했다. 업무용으로 쓰기 전에 충돌 검출과 입력 검증을 보완해야 한다.

[저장된 Span 10건](results/otel_traces.json) · [저장된 Log 5건](results/otel_logs.json) · [차수·관계·집계](results/query-results.json) · [KPI별 양쪽 값과 변형 시험](results/verification.json)

## 1. 실행한 구성

| 구간 | 실제 구성 |
| --- | --- |
| 송신 | [verify.py](verify.py)가 OTLP JSON의 16진 ID를 복원해 Protobuf로 직렬화한다. 로그는 2,484바이트, 트레이스는 4,411바이트다. 두 Export RPC를 루프백으로 전송한다. |
| 수신·처리 | OCB 0.167.0으로 빌드한 `otelcol-mongo`가 `otlp`로 받고 `memory_limiter`와 `transform/lab`을 적용한다. |
| 직접 적재 | Collector 내부 `mongodb` Exporter가 MongoDB Go 드라이버로 `otel_traces`와 `otel_logs`에 삽입한다. 별도 수신 서버나 Python의 원본 삽입 코드는 사용하지 않는다. |
| 읽기 | [views.js](views.js)가 MongoDB에 만들 `spans`와 `logs` 뷰를 정의한다. 기존 이름을 쓰므로 실험 전용 새 DB에서 실행한다. 원본은 한 번만 저장한다. |
| 계산 | 기존 집계식이 두 뷰를 조회하고 `$merge`로 `run_kpis`를 갱신한다. 실행별 집계는 검증기가 명시적으로 호출한다. |

[빌드 설정](builder.yaml)은 [커뮤니티 MongoDB Exporter의 커밋 cd49e94](https://github.com/infosys-otel/otel-collector-mongodbexporter/tree/cd49e94cdffd7fec5bcff7e7c35a099cc3f03639)를 로컬 소스로 연결한다. Go 소스 변경 없이 빌드했다. 두 신호 모두 Alpha로 표시된다. [실험 설정](collector.yaml)은 파일·환경변수 설정 공급자를 포함한 이 빌드용이다. 공식 기본 Collector에 이 YAML만 넣어서는 `mongodb`를 인식하지 못한다.

## 2. 보완 전과 후

| 확인한 항목 | Exporter 기본 매핑과 기본 인덱스 | B안 실험 설정 |
| --- | --- | --- |
| 첫 적재 | span 10개, 내장 이벤트 10개, 로그 5개 | 동일 |
| 로그 종류 | LogRecord의 event_name 5개 모두 미저장 | 속성 `lab_event_name`에 복사해 lab.evidence 4개와 lab.report 1개 보존 |
| 동일 데이터 한 번 더 전송 | span 20개, 이벤트 20개, 로그 10개 | 역순으로 다시 보내도 10개, 10개, 5개 유지 |
| 기존 KPI 쿼리 | 원본 컬렉션에서는 루트 조건에 맞는 문서 0개 | 두 뷰에서 실행 1개, 입력 연결 10개, 인용 연결 2개 |
| 시각 | 시작·종료·로그·이벤트 시각은 BSON Date, span 경과는 duration_ns | 시각 원본도 Int64 속성으로 복사. 123 ns 추가 시험에서 Date 차 470 ms, K03은 470.000123 ms |

- **Collector**　허용한 속성을 선별한 뒤 로그의 종류와 원래의 나노초 시각을 복사한다. [로그 변환 함수](https://github.com/infosys-otel/otel-collector-mongodbexporter/blob/cd49e94cdffd7fec5bcff7e7c35a099cc3f03639/internal/model/logs.go)와 [트레이스 변환 함수](https://github.com/infosys-otel/otel-collector-mongodbexporter/blob/cd49e94cdffd7fec5bcff7e7c35a099cc3f03639/internal/model/traces.go)가 각각 작성하는 BSON 필드를 확인했다.
- **MongoDB**　`otel_traces`의 고유 키는 `(trace_id, span_id)`다. `otel_logs`는 `(trace_id, span_id, attributes.lab_event_name)`다. 한 span에서 같은 종류의 로그를 한 번만 발행하는 이 과제에 한정한다. 검증기는 두 인덱스가 실제로 고유한지 검사한다.
- **뷰**　`attributes`에 저장된 점이 있는 원래 키를 `$getField`로 읽고 [P08 매핑표](../../examples/review-wait/mongo/mapping.json)에 따라 `a` 아래로 투영한다. 리소스·scope·status·이벤트·시간 필드를 변환한다. 루트의 빈 부모 문자열을 null로 바꾸고 ObjectId 대신 기존의 문자열 식별자를 조회 결과에 제공한다.
- **자료형**　작은 정수도 Exporter가 Int64로 저장할 수 있다. 예시 파일은 `$numberLong`으로 이를 표시한다. 양쪽 정수의 값과 각 필드의 존재·배열 순서·불리언·null을 비교했다. BSON 바이트와 원본 파일의 해시가 같다는 뜻은 아니다.

## 3. 5회 호출을 다시 읽기

| 차수 | 입력 메시지 | 모델의 입력 이벤트 | 도구 또는 루트의 로그 |
| --- | ---: | --- | --- |
| 1 | 2 | 빈 배열 | E01 · 기대 30분, 실제 3분 |
| 2 | 4 | E01 | E02 · Bot은 3분, 사람은 30분 후 리뷰 |
| 3 | 6 | E01, E02 | E03 · KPI-001은 Bot을 제외 |
| 4 | 8 | E01, E02, E03 | E04 · 구현이 필터 없이 최솟값을 선택 |
| 5 | 10 | E01, E02, E03, E04 | 루트 보고서가 E03과 E04 9~12행 인용 |

3차 도구와 로그의 `span_id`는 모두 `bc00000000000003`이다. 아래는 같은 트레이스의 실제 저장 문서에서 추린 부분이다. E03은 4·5차 모델 span의 `events[].attributes`에 나타난다. 인용 정보는 루트 `ba00000000000001`의 로그에 있고, `body.model_span_id`는 5차 모델 `bb00000000000005`를 가리킨다.

```json
{
  "span_id": "bc00000000000003",
  "attributes": {
    "gen_ai.tool.name": "read_spec",
    "lab.evidence.id": "E03",
    "lab_event_name": "lab.evidence"
  },
  "body": {
    "source_id": "KPI-001",
    "facts": {"first_human_only": true, "exclude_bot": true}
  }
}
```

[기존 결과](../../examples/review-wait/mongo/query-results.json)와 [이번 조회](results/query-results.json)의 `rounds`, `inputs`, `citations`, `kpis`, `summary`, `protobuf_bytes` 전체를 비교했다. 표준화된 span과 로그도 각각 기존 10건과 5건을 대조했다.

### KPI 사전 26항목

[사전](../../docs/agent-kpis.md)의 21개 값과 5개 미산출 상태가 두 경로에서 일치했다. `verify.py`는 기존 집계 결과에 5회 호출 기록과 진단 보고서를 대조해 아래 항목을 판독한다. 특히 K20의 미결 항목과 K21·K22·K25의 평가 및 HTTP 자료 유무는 이 고정 예시에서 따로 확인한다.

| ID | 두 경로에서 확인한 값 |
| --- | --- |
| K01~K03 | 분석 1건, 완료 1/1, 합성 경과 470 ms |
| K04~K06 | 모델 5회·5차, 외부 모델 요청 0회, 도구 4회 |
| K07~K10 | 재시도 0/9, 모델 오류 0/5, 도구 성공 4/4, 단언 실패 1/1 |
| K11~K13 | 입력 합계 30개·평균 6개·첫 입력 대비 5배, 도구 선택 4/5, 모델 250 ms·도구 100 ms·나머지 120 ms |
| K14~K16 | Mock 입력에 사용량 없음. 사용량 수집률·입출력 토큰·캐시 재사용률 미산출 |
| K17~K19 | 다음 입력 반영 4/4, 최종 입력 근거 인용 2/4, 인용 참조 일치 2/2 |
| K20~K22 | Bot 포함 진단 1건, 사람 우선 필터 제안 1건, 사람 리뷰 부재 정책 미결 1건. 평가 완료 0/1, 정답률 미산출 |
| K23~K26 | 업무 로그 연결 5/5, 오차 27분, HTTP span이 없어 HTTP 오류율 미산출, 규칙과 구현 불일치 1건 |

## 4. 별도 DB로 분리한 변형 시험

모든 변형은 전송 전에 준비하고 같은 Collector를 거쳐 적재했다. 정상 사례의 DB 원본을 직접 수정하지 않았다.

| 입력 | 관찰한 결과 |
| --- | --- |
| E03을 늦게 전송 | 루트가 없을 때 집계 없음. 루트가 와도 4·5차 연결 2건 미확인으로 K23 80%, measures는 null. E03 수신 후 다시 집계하면 정상 전체 결과 복구 |
| 4차 입력에서만 E03 삭제 | 로그 연결은 정상, K17은 75% |
| E04 인용을 9~16행으로 변경 | K18은 50% 유지, K19는 50%로 하락 |
| 3차 첫 시도를 503으로 추가 | 모델 6회, 5차, 입력 36개, 재시도 10%, 모델 오류 16.67% |
| 5차 출력 잘림 | 분석 실패, 로그 4/4로 수집 완료, 인용률 미산출 |
| 합성 사용량을 별도 주입 | 3/5회에 입력·출력 제공, 입력 600개와 출력 15개. 캐시 값을 아는 두 쌍은 0/100과 150/200이므로 재사용률 150/300 = 50% |

**제약**　같은 키로 E04 인용 범위를 바꾼 보고서를 다시 보내도 최초 문서가 유지되고 송신자는 성공 응답을 받았다. 고유 인덱스가 같은 키의 수정과 동일한 재전송을 구별해 주지는 않는다. 정정이 있는 업무에서는 별도 버전과 충돌 기록이 필요하다. 자체 적재기가 하던 본문 검증도 자동으로 제공되지 않는다.

전송 큐와 재시도는 이번 실험에서 끄고 DB를 직접 조회해 확인했다. Exporter는 메트릭 파이프라인을 설정하지 않아도 빈 시계열 컬렉션 5개를 만들었다. 수집 권한, 보존 용량, 장애·부하·병렬 처리와 개인정보 통제는 운영 전에 검증한다. 이 사례는 합성 데이터 전용이다.

## 5. 재현하기

Linux x86-64에서 Go 1.27.5, [OCB 0.167.0](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/cmd%2Fbuilder%2Fv0.167.0), MongoDB Community 7.0.50, Python 3.12, Node.js 24와 Git을 사용했다. `ocb`와 `mongod`가 PATH에 있어야 한다. 아래 명령은 저장소 루트에서 실행한다. 출력은 새 임시 디렉터리에 남고 테스트 MongoDB의 임시 데이터 파일은 종료 시 삭제된다.

```bash
cd agent-lab/experiments/mongodb-exporter
work=$(mktemp -d)
bash build.sh "$work/build"
python3 -m venv "$work/venv"
"$work/venv/bin/python" -m pip install -r requirements.txt
"$work/venv/bin/python" -B verify.py \
  --collector "$work/build/dist/otelcol-mongo" \
  --mongod "$(command -v mongod)" \
  --out "$work/results"
```

[빌드 스크립트](build.sh)는 소스 커밋, Go 모듈, 설정과 바이너리에 포함된 Exporter를 검사한다. [검증기](verify.py)는 임의의 루프백 포트로 임시 MongoDB와 Collector를 시작해 9개 시험을 수행한다. 새 실행마다 MongoDB ObjectId가 바뀔 수 있다. 결과 비교는 trace·span ID와 업무 필드를 기준으로 한다. 빌드와 의존성 설치에는 인터넷이 필요하다. 재생에는 외부 API 키가 필요 없다.
