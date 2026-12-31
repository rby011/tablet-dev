# E · 태블릿에서 테스트 실패의 근거 따라가기

[실습 개요](../README.md) · [화면과 명령 계약](runtime-ui.md) · [인수 기준](runtime-acceptance.md) · [MongoDB 조회](stage-d.md) · [실험 기록](../experiments/2026-12-31.md#13-태블릿-화면에서-분석을-제어하고-저장을-확인하기)

**핵심 질문**　사양을 3차에 조회했다면 모델도 3차에 이미 그 내용을 알고 있었을까? 화면에서 E03 경로를 눌러 도구 결과, 다음 입력, 최종 인용 시점을 직접 비교한다.

## 첫 실습

1. **기본 분석**을 선택하고 **한 차수씩 시작**을 누른다. 이때 개발자 지침과 사용자 질문만 있고 아직 모델을 호출하지 않았다.
2. **다음 차수**를 세 번 누른다. 1차 도구가 정상 실행돼도 테스트 단언은 실패한다. 3차에는 사양 E03이 새로 생긴다.
3. 4차에서 입력에 추가된 M08을 확인하고 5차까지 진행한다. **E03 경로**에서 3차 사양, 4차 첫 입력, 5차 인용을 오가며 비교한다. 각 차수의 **관측**에서 실제 모델 span의 입력 이벤트와 도구 span, 근거 로그를 펼친다.
4. **평가**에서 별도 판정과 다섯 가지 조건을 확인한다. **새 실습**에서 **저장 지연**을 고르고 **연속 실행**하면, 사양 로그 하나가 늦을 때 분석 완료와 평가 완료가 어떻게 달라지는지 볼 수 있다.

| 차수 | 모델 입력 | 입력 근거 | 새로 쌓인 메시지 | 그 직후 Memory |
| --- | ---: | --- | --- | ---: |
| 1 | 2 | 없음 | M03 테스트 요청, M04 기대 30분·실제 3분 | 4 |
| 2 | 4 | E01 | M05 테스트 코드 요청, M06 봇과 사람 시각 | 6 |
| 3 | 6 | E01·02 | M07 사양 요청, M08 봇 제외 조건 E03 | 8 |
| 4 | 8 | E01·02·03 | M09 구현 검색 요청, M10 최솟값 계산 E04 | 10 |
| 5 | 10 | E01·02·03·04 | M11 사양과 구현을 인용한 진단 | 11 |

화면에는 정제된 요약과 등록된 호출 인자만 표시한다. 분석 종료 시 원본 Memory는 폐기한다. 이후 차수별 메시지 요약은 SDK에서 확인한 근거와 호출 순서에 맞춰 보여준다. 원문이 필요한 합성 예제의 별도 CLI는 [B의 실행 안내](stage-b.md)에 있다.

## 비공개 작업자 실행

[A의 Linux 격리 환경](stage-a.md), Node.js 24, MongoDB 7.0.50과 [D의 전용 Collector](stage-d.md)를 사용한다. 키가 필요 없는 Mock 전용이다. 첫 빌드는 Go 1.27.5, OCB 0.167.0과 Git을 준비한다. 기존 전용 바이너리가 있으면 빌드 두 줄을 생략하고 `--collector` 경로만 바꾼다.

```bash
cd agent-lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt -r experiments/mongodb-exporter/requirements.txt
work=$(mktemp -d)
bash experiments/mongodb-exporter/build.sh "$work/build"
export PYTHONPATH=.
.venv/bin/python -B experiments/mongodb-exporter/tablet.py \
  --collector "$work/build/dist/otelcol-mongo" \
  --mongod "$(command -v mongod)" --port 8765
```

- **같은 머신**에서는 터미널에 출력된 비공개 주소를 그대로 연다. `--port`를 생략하면 임의의 포트를 쓴다. 작업자 종료는 Ctrl+C로 한다. 서버·Collector·임시 MongoDB가 함께 정리된다.
- **태블릿**에서는 본인 소유의 개발 머신으로 인증된 비공개 터널을 먼저 연다. SSH 클라이언트에서 로컬 포워딩을 설정할 경우 태블릿의 `127.0.0.1:8765`를 개발 머신의 `127.0.0.1:8765`에 연결한다. 같은 포트와 숫자 주소를 유지하고 태블릿 브라우저에서 터미널의 주소를 연다. 외부 인터페이스 바인딩이나 공유기 포트 개방은 필요 없다.
- **터미널의 전체 주소는 접속 권한을 준다.** 공유하거나 로그로 남기지 않는다. 최초 접속에 쓰인 URL 조각은 화면에서 지워진다. 서버는 세션 쿠키와 명령 위조 방지 토큰을 발급한다. 쿠키는 포트별로 격리되지 않으므로 신뢰하는 개인 개발 머신과 브라우저에서만 사용한다. 작업자 재시작 후에는 새 주소가 필요하다. 다른 브라우저 세션에서는 이전 실행을 조회하거나 중단할 수 없다.
- **시간과 보관**　활성 시간은 120초, 단계 대기는 한 번에 15분, 시작 ID는 최초 사용 전 5분이다. 종료 후 요약과 명령 접수 기록은 15분, 세션은 비활성 1시간까지 유지한다. 임시 MongoDB의 정제된 관측 문서는 작업자 종료 시까지 남는다. 단계 대기 시간은 K03 전체 시간에는 포함되고 활성 예산에서는 제외된다.

## 네 가지 시나리오

| 선택 | 관찰할 차이 |
| --- | --- |
| 기본 분석 | 모델 5회, 도구 4회, 외부 요청 0회. 평가 포함 span 11개, event 10개, log 6개 |
| 503 재시도 | 3차 첫 시도와 재시도 입력은 각각 6개. 모델 6회, 도구 4회. M07과 M08은 한 번씩만 추가된다. |
| E03 늦게 도착 | 분석 span 10개와 로그 4개가 먼저 저장된다. K23은 4/5에서 5/5로 바뀐다. 분석 기록이 일치한 후에만 평가한다. |
| 5차 응답 잘림 | 모델 응답의 종료 사유는 length, 분석 루트는 output_truncated다. M11과 보고서 및 평가가 없다. |

## 구현을 읽는 순서

- [HTTP 처리](../agent_lab/tablet_http.py)는 루프백 주소, 세션, Origin과 위조 방지 토큰을 확인한다. [실행 관리](../agent_lab/tablet_runs.py)는 준비 요청 `POST /starts`에서 설정에 묶인 ID를 발급한다. `POST /runs`의 ID 소비와 현재 실행 등록을 하나의 잠금에서 처리한다. 작업자는 프로세스 전체에서 하나다.
- [화면](../agent_lab/tablet/app.js)은 접속 직후 `GET /runs/current`를 먼저 확인한다. 응답 유실 시 **현재 상태 조회**를 누르거나 새로고침한다. 같은 시작 요청과 명령은 같은 접수 결과를 돌려준다. 오래된 진행 명령은 거부한다. 같은 실행의 중단은 이전 화면에서도 가능하다.
- [Controller](../agent_lab/controller.py)가 명령을 접수한 뒤 모델과 도구는 잠금 밖에서 실행한다. 종료 전에는 메모리 SDK에 기록된 완료 span만 보인다. 루트가 끝나면 [저장 처리](../experiments/mongodb-exporter/tablet_store.py)가 OTLP/gRPC로 전송한다. MongoDB에서 읽은 분석 기록이 일치하면 평가용 span과 로그만 추가로 보낸다.
- 수집 확인 기본 한도는 10초다. 저장 실패는 분석 실패와 별개로 표시한다. **저장 재조회**는 DB에서 다시 읽기만 한다. 모델·도구·평가 재호출이나 재전송은 없다. 전송되지 않은 신호는 이 동작으로 복원되지 않는다.

## 검증하기

앞서 실행한 `agent-lab` 디렉터리와 `PYTHONPATH=.` 설정에서 실행한다. 통합 시험마다 별도의 임시 DB를 만든다. 마지막 브라우저 시험은 선택 사항이며 Playwright 1.62.0과 Chromium이 필요하다. 기존 브라우저를 사용할 때는 `--chromium`에 실행 파일 경로를 준다.

```bash
.venv/bin/python -B -m pytest -q -p no:cacheprovider tests
.venv/bin/python -B experiments/mongodb-exporter/check_tablet_store.py \
  --collector "$work/build/dist/otelcol-mongo" --mongod "$(command -v mongod)"
.venv/bin/python -m pip install playwright==1.62.0
.venv/bin/python -m playwright install chromium
.venv/bin/python -B experiments/mongodb-exporter/check_tablet_ui.py \
  --collector "$work/build/dist/otelcol-mongo" --mongod "$(command -v mongod)"
```

이 단계에서 확인한 범위는 로컬 Linux와 Chromium의 모의 태블릿·휴대전화 화면이다. 실제 태블릿과 원격 터널 연결, 외부 모델 호출은 별도 검증 대상이다.
