# D · 사양 근거 하나가 늦게 저장되면 채점은 어떻게 달라질까

[실습 안내](../README.md) · [C의 SDK 계측](stage-c.md) · [평가 계약](evaluation-contract.md) · [KPI 사전](agent-kpis.md) · [빌드 절차](../experiments/mongodb-exporter/README.md) · [최종 시험 기록](../experiments/2026-12-31.md#12-c의-sdk-신호를-collector를-거쳐-mongodb에서-다시-읽기)

**실험 질문**　5차 답변에서 사양 E03을 인용했는데 MongoDB에 그 근거 로그만 아직 없다. 이때 정답으로 집계해도 될까? 분석은 이미 완료됐다. 저장소에서 입력과 인용을 확인할 수 있을 때까지 평가만 보류한다.

## 직접 실행하기

[A의 Linux 격리 조건](stage-a.md)에 더해 Node.js 24, MongoDB 7.0.50의 `mongod`와 전용 Collector가 필요하다. 처음 빌드할 때는 Go 1.27.5, OCB 0.167.0과 Git을 준비한다. 저장소 루트에서 시작한다. 같은 빌드를 보유하고 있다면 `bash` 줄을 생략하고 `--collector`에 그 실행 파일 경로를 지정한다.

```bash
cd agent-lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt -r experiments/mongodb-exporter/requirements.txt
work=$(mktemp -d)
bash experiments/mongodb-exporter/build.sh "$work/build"
PYTHONPATH=. .venv/bin/python -B experiments/mongodb-exporter/stage_d.py \
  --collector "$work/build/dist/otelcol-mongo" \
  --mongod "$(command -v mongod)" --suite --out "$work/run.json"
.venv/bin/python -B -m pytest -q -p no:cacheprovider tests
```

[실행기](../experiments/mongodb-exporter/stage_d.py)가 임의의 루프백 포트로 임시 MongoDB와 Collector를 시작한다. `--suite`를 빼면 정상 사례 한 건만 수행한다. 종료하면 서버와 임시 DB를 정리한다. `--out`에는 존재하지 않는 파일명을 준다. 검증을 끄는 Python `-O` 옵션은 사용할 수 없다.

## 5차 실행에서 DB 문서까지

1. Controller가 새 Mock 분석을 실행한다. 실제 pytest와 도구 네 개를 거친다. C의 평가자는 관측된 근거로 채점하고 새 trace에 판정 한 건을 기록한다.
2. [OTLP 전송](../agent_lab/otlp.py)이 종료된 SDK span과 로그를 Protobuf 요청 두 개로 인코딩한다. 실행 종료 후 묶어서 보낸다. `bytes`는 gRPC 헤더를 제외한 전송 본문 크기다. 부분 성공이나 RPC 오류가 나면 시험은 실패한다.
3. [Collector](../experiments/mongodb-exporter/collector.yaml)가 속성을 제한하고 이벤트 이름 및 나노초 시각을 보조 키에 보존한다. MongoDB Exporter가 `otel_traces`에 span별로, `otel_logs`에 로그별로 쓴다. 이벤트는 부모 span의 `events` 안에 있다.
4. [조회 뷰](../experiments/mongodb-exporter/views.js)가 서비스·스키마·scope와 scope 버전으로 분리한다. 기존 `spans`와 `logs`는 1.0.0 전용이다. 1.1.0의 분석은 `spans_v11`과 `logs_v11`, 평가는 `eval_spans_v11`과 `eval_logs_v11`로 읽는다.
5. [MongoDB 집계식](../experiments/mongodb-exporter/stage-d.js)이 분석 루트별로 도구와 모델을 연결하고 채점 시도를 합친다. Node.js는 파이프라인을 만들고 MongoDB가 실행한다. [대조 코드](../experiments/mongodb-exporter/mongo_run.py)는 네 뷰에서 복원한 관측 필드를 C의 SDK 스냅샷과 비교한다. ID와 나노초 시각도 같은지 확인한다.

| 구분 | Trace | Span | Event | Log |
| --- | ---: | ---: | ---: | ---: |
| 분석 | 1 | 루트 1 + 모델 5 + 도구 4 | 입력 5 + 결정 5 | 근거 4 + 보고서 1 |
| 평가 | 1 | 평가 1 | 0 | 판정 1 |
| 합계 | 2 | 11 | 10 | 6 |

## E03을 따라가며 읽는 법

`run.json`의 `spans`와 `logs`는 정상 한 건의 MongoDB 문서를 Extended JSON으로 나타낸다. `$numberLong`의 문자열을 정수로 읽으면 시각의 마지막 자리까지 유지된다. 요약의 `ended_ns` 같은 일반 정수도 나노초 단위이므로 정확한 대조에는 Python 정수를 사용한다.

| 차수 | 입력 메시지 수 | 입력에 실린 근거 | 새 결과 |
| --- | ---: | --- | --- |
| 1 | 2 | 없음 | E01 · 30분 기대, 3분 관측 |
| 2 | 4 | E01 | E02 · 테스트의 시각 자료 |
| 3 | 6 | E01, E02 | E03 · 첫 사람 리뷰만 인정하는 사양 |
| 4 | 8 | E01, E02, E03 | E04 · 봇을 빼기 전 최솟값을 구하는 구현 |
| 5 | 10 | E01, E02, E03, E04 | E03과 E04를 인용해 사람 리뷰를 먼저 걸러내도록 제안 |

- `logs`에서 `attributes["lab.evidence.id"]`가 E03인 문서를 찾는다. `trace_id`와 `span_id`를 3차 도구 span과 맞춘다. `rounds`와 `inputs`에 4차와 5차 연결이 각각 하나씩 있다. `citations`에서 최종 인용도 확인한다.
- 보고서의 `body.model_span_id`가 5차 모델을 가리킨다. 평가 로그의 `lab.eval.model_span_id`와 이 값, 실행 ID, 과제와 자료 버전을 맞춘다. 별도 평가 trace에서 평가 로그와 평가 span의 두 ID가 일치해야 한다. 채점 규칙은 `diagnosis_correctness_v1`이다.
- `kpis.measures`의 43개 측정값과 `indicators`의 K01~K26을 검산한다. 기존 예시에서 K03·K13은 이번 SDK의 실측 시간으로, K21·K22는 실제 평가 건수로 갱신한다. Mock의 사용량 K14~16과 HTTP 지표 K25는 미산출이다. K18은 최종 입력 중 인용한 비율 2/4, K19는 유효한 인용 비율 2/2다. 테스트 결과 차이 K24는 27분이다.

## 지연과 중복이 지표에 미치는 영향

[추가 시험](../experiments/mongodb-exporter/stage_d_cases.py)은 동일 실행을 다른 임시 DB에 로그부터 역순으로 보낸다. E03을 뺀 `late`에서는 K23이 4/5이고 입력 연결 두 건이 비어 있다. `ready=false`이며 세부 측정과 판정이 보류된다. E03이 도착하면 5/5로 복구된다. 같은 자료를 모두 재전송한 `replay`의 집계는 `kpis`와 동일하다.

다음은 `cohort`의 서로 다른 실행 다섯 건이다. 정상, 사양을 건너뛴 추측, 근거 부족 유보, E03 지연, 응답 잘림을 묶었다. 평가 로그를 업무 로그 K23의 분모에 넣지 않는다.

| 저장 상태 | 완료율 K02 | 평가율 K21 | 채점된 답변의 정답률 K22 |
| --- | ---: | ---: | ---: |
| E03 지연 | 4/5 | 3/4 | 1/3 |
| E03 도착 | 4/5 | 4/4 | 2/4 |

보고서 자체가 누락되면 대상 추정치를 유지하고 `unconfirmed_reports`와 `provisional`로 표시한다. 평가 오류 뒤 유효 판정 한 건은 채택한다. 서로 다른 정상 판정 두 건은 점수가 같아도 보류한다. `usage_probes`는 전송 직전 사용량을 주입한 T13 검증이다. 합성 Live와 운영 가정, Mock을 분리하며 외부 모델을 호출하지 않는다.

## 같은 자료를 두 번 받은 경우와 실행 ID가 충돌한 경우

| 받은 자료 | 판단 | 확인할 값 |
| --- | --- | --- |
| 똑같은 trace·span·로그를 다시 받음 | 유일 인덱스로 한 번만 저장 | `replay`와 `kpis` 동일 |
| trace와 루트 span이 다른 두 실행이 같은 `run_id`를 사용 | 어느 쪽의 판정도 채택하지 않고 잠정 한 건으로 유지 | `probes.run_collision`에서 `ambiguous_roots=2`, `runs=1`, `evaluated=0` |
| 로그 ID는 모두 연결됐지만 사양의 필수 내용이나 보고서 진단 코드가 없음 | 로그 연결과 평가 가능 여부를 따로 판단 | K23은 5/5여도 `ready=false`, `grade=null` |

**적용 범위**　이 실험은 격리된 로컬 환경과 정제된 합성 자료 전용이다. 원본 메시지나 코드를 보내지 않는다. Collector의 키 제한만으로 임의 입력의 민감한 내용을 제거할 수는 없다. 같은 span에서 같은 종류의 로그는 한 건이라는 조건으로 유일 인덱스를 둔다. 동일 키로 내용을 수정하면 최초 문서가 남고 충돌을 놓칠 수 있다. 재평가는 새 평가 span으로 발행한다. 상시 수집과 장애 복구, 태블릿의 실행 제어는 여기서 다루지 않는다.
