# F · 실제 OpenAI 호출과 Prompt Caching

[실습 개요](../README.md) · [화면](stage-e.md) · [인수 시험](runtime-acceptance.md) · [실험 기록](../experiments/2026-12-31.md)

같은 테스트를 두 방식으로 분석한다. 기본 Mock은 도구 순서와 5차 진단이 정해져 있다. Live에서는 `gpt-5.4-mini`가 다음 도구 또는 최종 진단을 선택한다. 도구는 등록된 테스트 실행, 테스트 함수 읽기, 사양 조회, 구현 함수 찾기 네 가지다. 코드 수정은 하지 않는다. 공통 평가기는 최종 모델 입력에 실제 포함된 근거, 직접 인용한 사양과 구현 행, 원인과 수정 방향을 대조한다.

## 실측 기록부터 보기

[태블릿용 기록](../examples/review-wait/agent-live-run.html)을 내려받아 브라우저로 열면 다시 과금하지 않고 각 요청을 펼쳐 볼 수 있다. [실패와 성공 두 실행](../experiments/2026-12-31.md#14-실제-모델이-수집한-근거와-캐시-토큰)을 분리했다. 보완 후 5차 분석은 입력 8,493개 중 5,888개를 캐시에서 읽었고, 사양과 구현 행을 인용한 진단이 정답으로 평가됐다.

## 실행 경로 하나를 선택한다

각 Live 실행은 별도로 과금될 수 있다. 공개 합성 자료 `review-wait-v1` 한 건, 모델 시도 최대 10회, 호출당 출력 최대 1,024토큰, 활성 예산 120초다. 입력은 누적되므로 이 수치는 금액 상한을 보장하지 않는다.

- **GitHub Actions**　기본 브랜치 반영 후 저장소 소유자가 [Agent Live measurement](../../.github/workflows/agent-live.yml)를 `main`에서 수동 실행한다. 한 건 동의가 필요하다. 검증한 커밋에서 키 없이 Mock과 격리 테스트를 먼저 실행한다. 실제 분석 단계만 저장소 시크릿 `OPENAI_API_KEY`를 받는다. 재실행 버튼으로 과금 단계를 반복할 수 없다. 공개 로그에는 정제된 지표와 공개 근거, 자체 트레이스 식별자, 같은 내용을 담은 OTLP가 남는다.
- **개인 태블릿**　[E의 비공개 작업자](stage-e.md)를 실행할 때 신뢰하는 서버 쪽에서만 환경 변수로 키를 공급하고 `tablet.py`에 `--enable-live`를 추가한다. 별도 키가 필요하다. 브라우저로 키를 보내지 않는다. Live를 선택하고 대상과 상한을 확인한 뒤 한 번 동의한다. 단계 실행에서는 첫 ‘다음 차수’ 전까지 모델에 전송하지 않는다. 시작 ID 재전송은 같은 실행을 조회한다. 중단하면 이후 호출을 막고 이미 전송한 시도의 사용량은 응답이 오면 기록한다.
- **개인 CLI**　같은 환경에서 아래 실행 명령을 한 번 사용한다. 운영체제의 비밀 관리 기능으로 키를 공급한다. 원문 이력 출력 옵션은 없다. CLI는 저장소에 직접 쓰지 않는다.

```bash
cd agent-lab
.venv/bin/python -B -m agent_lab.live_run --approve-one-review-wait-v1 --otlp > "$work/live.json"
```

모델 전송 전 파일 3개의 해시와 격리 pytest 실행을 확인한다. 이 사전 검사는 모델이 요청한 도구 횟수에 포함하지 않는다. 모든 발송 전 모델, 동의, 대화와 근거를 다시 대조한다. 연결이 끝난 뒤 전송 직전에 취소와 기한을 다시 확인한다. 연결 자체의 실패는 모델 시도에만 남긴다. CLI는 `--max-requests`로 상한을 1~10 사이에서 낮출 수 있다.

검증한 도구 출력에는 전송 시에만 원본 행 번호와 `_lab` 조사 상태를 추가한다. 상태에는 그 도구의 이름과 호출 ID, 아직 결과를 받지 못한 도구 목록이 있다. 모델이 직접 인용할 ID를 알 수 있게 하며 정답이나 다음 도구의 순서는 지정하지 않는다. `tool_choice=auto`와 구조화 응답을 유지한다. 호출 ID는 실행 중에만 쓴다.

제공사 HTTP 503만 컨트롤러가 한 번 재시도한다. 시간 초과, 호환성 거절, 잘린 답변에 대한 자동 재호출은 없다. 장애가 나면 관측만 다시 확인한다.

## 숫자를 읽는 방법

`developer` 지침, 도구 정의와 응답 스키마를 고정하고, 같은 `prompt_cache_key`를 쓴다. 매번 누적된 메시지를 보낸다. [캐시 적중](https://developers.openai.com/api/docs/guides/prompt-caching)은 제공사가 결정하며 동일한 앞부분이 있어도 적중이 보장되지 않는다. 긴 대기와 연속 실행도 다를 수 있다.

| SDK의 모델 CLIENT span | Chat Completions 응답 | 해석 |
| --- | --- | --- |
| `gen_ai.usage.input_tokens` | `usage.prompt_tokens` | 캐시 포함 전체 입력 |
| `gen_ai.usage.output_tokens` | `usage.completion_tokens` | 전체 출력 |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` | 입력 중 재사용된 양. 명시적 0과 누락을 구분 |

K14는 사용량 수집률, K15는 관측한 입력과 출력의 합계다. K16은 입력과 캐시가 모두 있는 요청에서 캐시 합계를 입력 합계로 나눈다. 캐시 적중 요청의 비율은 별도다. 같은 토큰을 모두 일반 단가로 계산한 추정액과 [표준 단가](https://developers.openai.com/api/docs/models/gpt-5.4-mini) 적용 추정액의 차이가 캐시 할인분이다. 한 번의 실행만으로 속도 향상은 판정할 수 없다.

## 비용 없이 검증하기

[D의 의존성과 바이너리](stage-d.md)를 준비한다. `--record` 없이 실행하면 가상 응답으로 순서 변경, 재시도, 누락과 0, 집단 분리를 시험한다. 기록을 넣으면 새 로컬 Collector와 격리 MongoDB에 당시 OTLP를 재전송하고 SDK 원본과 대조한다. 신뢰하는 실습 기록만 사용한다. 두 경우 모두 모델 호출은 없다.

```bash
export PYTHONPATH=.
.venv/bin/python -B -m pytest -q
.venv/bin/python -B experiments/mongodb-exporter/check_live_store.py \
  --collector "$work/build/dist/otelcol-mongo" --mongod "$(command -v mongod)" \
  --record examples/review-wait/openai-live.json
```

첫 시험을 확인하려면 [조기 종료 기록](../examples/review-wait/openai-live-early.json)을, 개인 CLI에서 얻은 결과를 확인하려면 `"$work/live.json"`을 `--record`에 지정한다.

`lab.mode=live`이면서 `lab.synthetic=true`인 집단으로만 조회한다. 운영 집단과 Mock의 사용량은 섞지 않는다. 원본 메시지와 API 응답, 제공사 호출 식별자, 키는 수집 대상에서 제외한다.
