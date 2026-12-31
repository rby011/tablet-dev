# A · 테스트 실패와 네 가지 도구

[실습 안내](../README.md) · [실행 및 검토 결과](../experiments/2026-12-31.md#9-테스트-실패-재현과-도구-네-가지) · [구현 순서](implementation-handoff.md) · [정답 대조용 이력](../examples/review-wait/llm-memory-requests.json)

**이번에 실행하는 것**　합성 프로젝트에서 실제 pytest 하나를 실행하고, 테스트 코드·지표 정의·원인 코드를 읽는다. 모델과 저장소 연결 없이 도구만 순서대로 호출한다. 전체 에이전트의 호출 순서 결정과 평가는 다음 단계다.

## 실행하기

Linux에서 Python 3.12 또는 3.13과 가상환경, `/usr/bin/bwrap`(Bubblewrap), libseccomp2가 필요하다. 사용자 네임스페이스와 seccomp를 사용할 수 있는 작업자에서 실행한다. 설치 단계에서 Python 패키지를 확보하면 이후 실습에는 외부 연결이나 API 키가 필요 없다. 아래 명령은 저장소 루트에서 시작한다.

```bash
cd agent-lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -B -m agent_lab
.venv/bin/python -B -m pytest -q -p no:cacheprovider tests
```

첫 실행은 도구별 JSON 한 줄씩 총 네 줄을 출력한다. 테스트 모음은 의도된 단언 실패를 관찰해야 통과한다. 원본 [테스트 템플릿](../fixtures/review_wait/test_review.py.in)의 `.in`은 일반 pytest 탐색에서 이 실패를 제외한다. 격리된 사본의 파일명은 `test_review.py`다.

| 호출 | 허용한 입력 | 확인할 결과 |
| --- | --- | --- |
| run_test | `test_name=test_review_wait_time` | 도구 실행 성공, 테스트 실패. 24행에서 기대 30분, 실제 3분 |
| read_file | `path=test_review.py` | 15~24행. PR 10시, Bot 10시 03분, 사람 10시 30분 |
| read_spec | `name=review_wait_time` | [KPI-001](../fixtures/review_wait/review_wait_time.json)은 Bot을 제외한다. |
| search_code | `keyword=def calculate_review_time` | [review.py](../fixtures/review_wait/review.py) 8~13행. 9~12행에서 모든 리뷰 중 가장 이른 값을 고른다. |

예상하는 첫 결과는 다음과 같다.

```json
{"tool":"run_test","result":{"execution_status":"success","test_status":"failed","expected_minutes":30,"actual_minutes":3,"file":"test_review.py","line":24}}
```

위 수치는 관측값이다. [격리 작업자](../agent_lab/_worker.py)는 pytest의 비교 연산, 예외 발생 위치, 준비·호출·정리 결과를 확인한다. 수집 실패나 일반 예외, 예상 밖 통과는 이번 실패 재현 과제에서 `execution_error`다. 기존 대화 JSON은 [대조 시험](../tests/test_tools.py)에서만 읽는다.

## 컨트롤러에 연결할 때

```python
from agent_lab.tools import ToolManager

manager = ToolManager()
result = manager.execute_once("read_spec", '{"name":"review_wait_time"}')
```

- 분석 한 건에 [ToolManager](../agent_lab/tools.py) 하나를 만든다. 등록된 세 파일은 크기·형식·해시를 검사하고 같은 복사본을 사용한다. 도구 요청에서 받은 값을 파일 경로나 명령으로 실행하지 않는다. 읽기와 검색은 구문 트리로 함수 원문과 행 번호를 가져온다.
- 도구 인자는 JSON 객체 문자열 또는 사전이다. 성공한 호출만 결과 사전을 돌려준다. 호출 ID·근거 ID 부여, 메시지 추가와 재시도는 컨트롤러의 몫이다. 등록되지 않은 이름과 잘못된 형식은 `invalid_argument`, 허용 범위 위반이나 자료 불일치는 `permission_denied`다. 실패 시 `ToolError.code`만 사용한다.
- [테스트 실행기](../agent_lab/_sandbox.py)는 고정된 소스 두 개를 임시 디렉터리에 복사한다. 격리된 프로세스에서 읽기 전용으로 연결하며 호스트 환경 변수를 전달하지 않는다. Python 런타임·시스템 라이브러리·pytest 의존성을 읽기 전용으로 연결하고 임시 공간을 따로 둔다. 소켓 생성과 자식 프로세스 생성을 제한한다. 플러그인 자동 로딩과 conftest는 끈다.
- 작업자 제한 시간은 5초다. 초과 시 `timeout`으로 끝나며, 격리 실행을 시작하지 못하면 `execution_error`로 종료한다. 호스트에서 테스트를 다시 실행하는 경로는 없다. 등록된 합성 프로젝트 전용이다. 임의의 저장소나 사용자 코드를 받지 않는다.

## 합의한 정책이 이 사례에 미치는 영향

[D10과 D11](decisions.md)은 이후 평가와 지표 계산에 적용한다. 판단 유보는 채점에 포함하고 별도 사유로 표시한다. 사람 리뷰가 없으면 평균에서 빼고 대기 건수를 집계한다. 이 연습에서는 당시 사양의 미정 항목을 찾아내는 것이 목표이므로 원본 사양과 의도된 결함을 유지한다.
