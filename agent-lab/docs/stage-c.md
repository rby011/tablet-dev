# C · 모델이 받은 사양을 로그와 이벤트에서 찾기

[실습 안내](../README.md) · [B의 원문 이력](stage-b.md) · [계측 위치](instrumentation.md) · [규칙 평가](evaluation-contract.md) · [실험 기록](../experiments/2026-12-31.md)

이번 실습은 **30분 대신 3분을 반환한 원인**을 추적한다. 분석은 규칙 기반 Mock과 실제 도구 4개를 사용한다. OpenTelemetry Python SDK가 실행 중에 수집한 span과 로그만 보고 평가한다. 별도의 모델 요청은 없다.

## 실행

[A의 Linux 격리 조건](stage-a.md)을 갖추고 저장소 루트에서 시작한다. 기존 가상환경을 재사용해도 의존성은 갱신한다.

```bash
cd agent-lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -B -m agent_lab mock --otel > /tmp/agent-otel-run.json
.venv/bin/python -B -m agent_lab mock --otel --step
.venv/bin/python -B -m agent_lab mock --otel --no-evaluation
.venv/bin/python -B -m pytest -q -p no:cacheprovider tests
```

- 첫 명령의 결과 파일은 분석과 평가의 관측 기록이다. `spans`와 `logs`는 메모리 exporter에서 읽어 로컬 확인용 JSON으로 변환했다. `assessment`는 채점표, `counts`는 평가 대상·평가 완료·정답 건수다. OTLP 전송 형식과 다르다.
- `--step`은 Enter로 한 차수, `c`로 나머지 전체, `q`로 중단한다. 대기 중에도 루트는 유지된다. `--otel`과 함께 쓰면 안내 문구는 표준 오류로 보낸다.
- `--no-evaluation`은 평가 대상을 만들지 않는다. 평가 기능을 켜고 결과가 아직 없는 실행과 구분한다. 원문이 들어 있는 B의 `--trace`와 `--otel`은 함께 쓸 수 없다.

## 3차와 4차 사이를 직접 대조하기

| 차수 | 모델의 `lab.input.ready` 이벤트 | 응답 채택 후 루트의 `decision` | 그 뒤에 발생한 로그 |
| --- | --- | --- | --- |
| 1 | 2개 메시지, 근거 없음 | tool | run_test의 E01. 도구 성공, 단언 실패, 기대 30분과 실제 3분 |
| 2 | 4개, E01 | tool | read_file의 E02. PR 10:00, Bot 10:03, 사람 10:30 |
| 3 | 6개, E01·E02 | tool | read_spec의 E03. KPI-001에서 자동 리뷰 제외 |
| 4 | 8개, E01·E02·E03 | tool | search_code의 E04. review.py 8~13행에서 리뷰 구분 없이 최솟값 계산 |
| 5 | 10개, E01~E04 | finish | 루트의 보고서. E03과 E04의 9~12행을 직접 인용 |

메시지 수는 모델 span의 `lab.message_count`, 근거 목록은 그 안의 이벤트 속성 `lab.evidence.ids`에 있다. 모델이 M07로 사양을 요청한 뒤 도구가 M08로 응답한다. 따라서 E03을 3차 입력에 기록하면 시간 순서가 뒤바뀐다. 5차에 사양을 인용했다는 사실까지 확인할 수 있다. 이 정보만으로 모델의 내부 판단을 추정하지 않는다.

아래 명령으로 정제된 입력과 채점표를 확인할 수 있다. 메모리 exporter에는 종료 순서로 들어오므로 배열 위치로 부모를 추정하지 않는다.

```bash
.venv/bin/python - <<'PY'
import json
from pathlib import Path
run = json.loads(Path("/tmp/agent-otel-run.json").read_bytes())
for span in run["spans"]:
    a = span["attributes"]
    if a.get("gen_ai.operation.name") == "chat":
        print(a["lab.round"], a["lab.attempt"], a["lab.message_count"],
              span["events"][0]["attributes"]["lab.evidence.ids"])
print(run["assessment"], run["counts"])
PY
```

## SDK가 만드는 값과 실행기가 넣는 값

- [Controller](../agent_lab/controller.py)는 실행 시작·시도·응답 채택·종료 시점에 [계측 코드](../agent_lab/telemetry.py)를 부른다. 루트와 자식의 문맥을 명시한다. SDK가 trace ID, span ID, 시간, 부모와 로그 연결을 기록한다. 모델과 도구는 루트 아래의 형제다.
- 시도마다 span을 연다. 모델 전송 직전 실제 요청에서 메시지 수와 근거 ID를 결정한다. Controller가 응답을 받아들였을 때만 결정 이벤트를 추가한다. 도구가 반환한 값에서 [등록된 사실](../agent_lab/facts.py)만 골라 도구 span 종료 전에 로그를 발행한다. 원문 지시, 코드, 인자, 예외 본문, 모델의 내부 추론은 제외한다. Mock은 토큰과 캐시 값을 보고하지 않는다.
- [SDK 설정](../agent_lab/signals.py)은 실행마다 독립된 provider와 메모리 exporter를 사용한다. 전역 provider를 교체하지 않는다. 분석은 `agent-lab.design`, 평가는 `agent-lab.evaluator`다. 관측 스키마는 1.1.0 후보로 구분한다. 기존 v1.0.0 예시는 보존한다.
- `lab.pace`는 처음 진행한 방식, `lab.active_ms`는 사용자의 단계 대기를 제외한 시간이다. 루트 경과 시간은 대기까지 포함한다. `lab.evaluation.enabled`는 평가 대상의 범위를 결정한다. 과제 `review-wait-v1`의 버전은 고정된 [원본 파일 커밋](https://github.com/rby011/tablet-dev/tree/307cb24d513af7c0314c45bde4795064f2cfa7f1/agent-lab/fixtures)이다.

## 원본 보고서는 왜 pending으로 남을까?

분석은 루트 1개, 모델 5개, 도구 4개로 끝난다. 입력 이벤트와 결정 이벤트가 각각 5개, 근거 로그와 보고서 로그가 각각 4개와 1개다. 최초 보고서의 `evaluation_status=pending`은 작성 당시 상태다.

[평가자](../agent_lab/evaluation.py)는 분석 종료 후 정제한 자료에서 재현과 입력, 사양 인용, 원인과 행 범위, 수정 방향, 미확정 정책을 확인한다. 다섯 조건이 모두 맞아야 정답이다. 평가를 실행하면 별도 trace에 `lab.evaluate` span과 `gen_ai.evaluation.result` 로그가 하나씩 생긴다. 자료 버전과 실행 ID, 보고서의 `model_span_id`와 평가의 `lab.eval.model_span_id`를 대조한다. 이전 보고서를 변경하지 않는다.

| 사례 | 결과 | K21 평가 완료율 | K22 진단 정답률 |
| --- | --- | --- | --- |
| 완성된 진단, 평가 전 | 대기 | 0/1 | 미산출 |
| 완성된 진단, 정답 판정 후 | 정답 | 1/1 | 1/1 |
| 사양을 조회하지 않음 또는 구현 행을 인용하지 않음 | 오답 | 1/1 | 0/1 |
| 사양을 조회했지만 해당 로그가 없음 | 수집 보류 | 0/1 | 미산출 |
| 완료 루트는 있지만 보고서 로그가 없거나 서로 충돌함 | 보고서 1건 미확인 | 0/1 잠정 | 미산출 |
| 평가기 오류 또는 서로 다른 정상 판정 두 건 | 판정 보류 | 0/1 | 미산출 |
| 5차 답변 잘림 | 분석 실패, 보고서 없음 | 대상 밖 | 대상 밖 |

[집계](../agent_lab/outcomes.py)는 한 실행에서 `diagnosis_correctness_v1`에 맞는 유일한 정상 판정을 확인한다. K21은 evaluated / eligible, K22는 correct / evaluated다. 동일 평가의 같은 전송을 반복해도 한 번만 센다. 정답률 1/1은 공개 합성 과제 한 건의 결과다. 실제 모델 성능과 생산성은 측정하지 않았다. 다음 D 단계에서 Collector 전송과 MongoDB 적재 및 조회를 검증한다.

**분모가 사라지지 않도록 하는 규칙**　평가 대상인 완료 루트당 보고서 한 건을 기대한다. 보고서가 없거나 내용이 충돌하면 `counts.unconfirmed_reports`를 1로 반환하고 CLI에 `provisional=true`를 표시한다. 동일한 보고서의 재전송은 한 건이다. 예를 들어 정상 한 건과 보고서 누락 한 건을 더하면 평가 완료율은 1/2 잠정이고, 정답률은 실제 채점된 한 건에 대해서만 1/1이다. 실행이 통째로 유실된 경우는 이 메모리 자료만으로 찾을 수 없다.
