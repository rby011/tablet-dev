# B · 한 에이전트 실행에서 다섯 차수를 따라가기

[실습 안내](../README.md) · [A 도구 실행](stage-a.md) · [진단 계약](evaluation-contract.md) · [인수 조건](runtime-acceptance.md) · [실험 기록 10절](../experiments/2026-12-31.md#10-mock-llm과-memory-실행)

[Controller](../agent_lab/controller.py)는 매 차수에 [Memory](../agent_lab/memory.py)를 요청 바이트로 고정해 [Mock LLM](../agent_lab/mock.py)에 전달한다. 모델만 규칙 기반으로 대체했다. 도구 요청은 [ToolManager](../agent_lab/tools.py)가 실제로 실행한다. 샘플 이력 파일은 테스트의 대조 자료다. 프로그램은 API 키와 DB 없이 동작한다.

## 재현

[A의 Linux 실행 조건](stage-a.md)을 갖추고 저장소 루트에서 시작한다. 기존 가상환경이 있으면 생성 단계를 생략하고 갱신된 의존성을 설치한다.

```bash
cd agent-lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -B -m agent_lab mock --step
.venv/bin/python -B -m agent_lab mock
.venv/bin/python -B -m agent_lab mock --trace
.venv/bin/python -B -m pytest -q -p no:cacheprovider tests
```

- `--step`에서 Enter로 한 차수를 진행한다. `c`는 끝까지 진행하고 `q`는 중단한다. `mock`만 주면 같은 루프를 연속 실행한다. 인자를 모두 생략하면 A의 도구 데모가 유지된다.
- 기본 실행은 종료 후 이력을 폐기한다. `--trace`는 공개 합성 과제에 한해 차수별 복사본을 JSON으로 출력하는 학습용 옵션이다. 실제 서비스의 로깅이나 OTel 신호에는 원문을 쌓지 않는다.
- `turns[i].request`는 Mock에 보낸 바이트를 디코딩한 값이다. `model`은 인터페이스 연습용 표기다. `response`가 이번 응답, `after_assistant`가 채택 직후 상태, `memory_after`가 이번 차수를 처리한 후의 전체 대화, `state_after`가 로컬 제어 상태다. `input_evidence`와 `evidence_after`의 ID는 컨트롤러가 관리한다.

## 정상 실행에서 실제로 달라지는 것

| 차수 | 모델에 넣은 메시지 | 요청 크기 | 이번에 추가한 메시지 | 종료 시 이력 |
| --- | --- | --- | --- | --- |
| 1 | M01~02 지침과 질문 | 2,755 B | M03 run_test 요청, M04 단언 실패 30분과 3분 | 4개 |
| 2 | M01~04 | 3,130 B | M05 read_file 요청, M06 테스트 15~24행 | 6개 |
| 3 | M01~06 | 3,734 B | M07 read_spec 요청, M08 KPI-001의 Bot 제외 규칙 | 8개 |
| 4 | M01~08 | 4,135 B | M09 search_code 요청, M10 review.py 8~13행 | 10개 |
| 5 | M01~10 | 4,630 B | M11 구조화 진단과 인용. 도구 호출 없음 | 11개 |

`request.messages`만 비교하면 `turns[2].memory_after`가 `turns[3].request.messages`와 같다. 3차 입력에 없던 M08은 4차에 처음 들어간다. 5차는 `call_003`과 `call_004`를 인용한다. 컨트롤러는 최종 입력에 포함된 성공 결과와 행 번호를 검증한 뒤 E03과 E04의 9~12행으로 변환한다. `no_human_review`는 원본 사양에서 누락된 조건을 발견했다는 표시다.

다섯 입력의 메시지 수 합은 반복을 포함해 30개다. 전체 요청 본문의 UTF-8 합은 18,384바이트다. 도구 정의와 응답 JSON 스키마가 포함된 크기다. 입력 토큰과 캐시 적중률은 실측하지 않았다. 모델을 통한 추가 보고서 작성은 없다.

## 실행 경계

- 컨트롤러 인스턴스가 실행 하나를 소유한다. 첫 `next` 또는 `continue`가 시작 명령이다. 같은 ID와 내용은 기존 접수 번호를 반환한다. 버전이 뒤진 진행은 거부하고 같은 실행의 중단은 접수한다. 새 실행을 만들거나 접근 권한을 검사하는 HTTP 계층은 E 단계다.
- 모델 10회와 활성 120초 한도를 사용한다. 사용자 대기는 활성 시간에서 제외한다. 15분 대기 만료는 상태 조회나 명령 때 검사한다. 모델은 즉시 응답하는 로컬 함수이며 제어기는 반환 시 경과 시간도 검사한다. 격리된 테스트 프로세스에는 5초와 남은 활성 시간 중 짧은 제한을 전달한다.
- 명시적 503 또는 도구 실행 전에 확정된 `startup_transient`만 1회 재시도한다. 장애 시험은 이 두 신호를 주입한다. 현재 A의 일반 기동 오류는 재시도하지 않는다. 한 차수의 모든 모델 재시도는 같은 요청 바이트를 사용한다. 타임아웃·출력 잘림·잘못된 인용은 자동으로 보정하지 않는다.
- 결과의 `evaluation_status=pending`은 아직 평가를 실행하지 않았다는 뜻이다. 분석 종료, 정확도 채점, 원격 저장은 서로 구분한다. 실제 span ID와 평가 이벤트는 C, MongoDB 조회는 D, 실제 모델 호출은 F에서 검증한다.
