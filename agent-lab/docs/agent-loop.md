# 테스트 실패 분석 에이전트는 어떻게 동작할까

[실습 안내](../README.md) · [설계 결정](decisions.md) · [관측 설계](observability.md) · [HTML 해설](../examples/review-wait/llm-memory-guide.html) · [요청 JSON](../examples/review-wait/llm-memory-requests.json)

**설계 예시**　매번 모델이 다음 행동을 제안하고, 컨트롤러가 실행 가능 여부를 확인한 뒤 도구를 호출한다. 아래 5회는 이해를 돕기 위해 구성한 경로다. 실제 모델은 다른 순서와 횟수를 선택할 수 있다.

## 한 가지 실패를 끝까지 따라가기

PR을 10시 정각에 열었다. Bot은 10시 03분에, 사람은 10시 30분에 리뷰했다. 테스트는 30분을 기대하지만 함수는 3분을 반환했다. 테스트만 봐서는 기대값과 구현 중 어느 쪽이 잘못됐는지 알 수 없다. 3차에서 읽는 지표 정의가 그 판단의 근거다.

| 호출 | 보낸 이력 | 이번에 새로 본 정보 | 모델의 선택과 처리 후 상태 |
| --- | --- | --- | --- |
| 1차 | M01–02 · 2개 | 개발자 지침과 사용자 질문 | M03에서 `run_test` 요청. M04에 실패 위치, 기대 30분과 실제 3분을 기록한다. |
| 2차 | M01–04 · 4개 | 실패 위치가 `test_review.py` 24행이다. | M05에서 `read_file` 요청. M06에 두 리뷰 시각과 호출 함수가 담긴다. |
| 3차 | M01–06 · 6개 | 3분과 30분이 각각 Bot과 사람의 리뷰에 대응한다. | M07에서 `read_spec` 요청. M08의 KPI-001은 최초 사람 리뷰까지 측정하도록 정한다. |
| 4차 | M01–08 · 8개 | 기준을 알았으므로 M06에서 본 함수명을 다시 쓴다. | M09에서 `search_code` 요청. M10에서 모든 리뷰를 대상으로 `min()`을 호출함을 확인한다. |
| 5차 | M01–10 · 10개 | 테스트, 기준, 구현을 함께 비교할 수 있다. | M11에 수정 방향을 담고 종료한다. 도구 호출과 6차 요청은 없다. |

**기대 보고서**　`review.py` 9–12행에서 리뷰어 유형을 구분하지 않아 Bot의 10시 03분 리뷰를 선택했다. KPI-001에 맞게 사람 리뷰만 남긴 다음 가장 이른 시각을 선택하면 30분이다. 사람 리뷰가 없는 경우의 반환 정책은 추가 확인이 필요하다.

M01–M11은 설명용 순번이다. 실제 요청의 위치는 [JSON](../examples/review-wait/llm-memory-requests.json)에서 확인한다. 예를 들어 M06은 2차 도구 결과이며 4차 요청의 `turns[3].request.messages[5]`에도 남아 있다. 최종 답변 M11은 5차 응답으로 도착해 로컬 이력을 11개로 늘린다.

## 모델과 실행기의 경계

```mermaid
sequenceDiagram
    participant C as 컨트롤러
    participant M as 메모리
    participant L as 모델 어댑터
    participant T as 도구 관리자
    C->>M: 지침과 질문으로 초기화
    loop 종료 조건 전까지
        C->>M: 현재 이력 복사
        M-->>C: messages
        C->>L: 설정과 이력으로 요청
        L-->>C: 응답 메시지와 종료 사유
        alt 유효한 도구 요청
            C->>M: 요청 메시지와 대기 ID 기록
            C->>T: 도구명과 인자 검증 후 실행
            T-->>C: 결과 또는 정리한 오류
            C->>M: 같은 ID로 결과를 추가하고 대기 해제
        else 최종 답변
            C->>M: 답변과 완료 상태 기록
        else 응답 오류 또는 한도 초과
            C->>M: 중단 사유 기록
        end
    end
```

| 구성 요소 | 맡은 일 |
| --- | --- |
| Agent Controller | 실행 모드, 호출 한도, 단계 진행, 재시도와 종료를 관리한다. |
| Memory Manager | 실행별 메시지를 순서대로 저장하고 도구 요청과 결과가 쌍을 이루는지 검사한다. |
| Request Builder | 고정 설정과 현재 메시지의 복사본으로 해당 차수의 요청을 만든다. 이전 요청 기록은 그대로 유지한다. |
| LLM Client | Mock은 준비한 응답, Live는 제공사 응답을 돌려준다. 자격 증명은 Live 전송 단계에서만 사용한다. |
| Response Parser | 응답에서 도구 요청, 최종 답변, 출력 잘림, 오류를 구분하고 제공된 사용량을 추출한다. |
| Tool Manager | 허용 목록, 인자 형식, 접근 범위를 검사하고 실행 결과를 크기 제한과 민감정보 제거 후 돌려준다. |

## 요청에 넣는 데이터와 로컬에 남기는 데이터

| 구분 | 저장 내용 | 다음 호출에 보내는 부분 |
| --- | --- | --- |
| 공통 설정 | 모델명, 도구 4개의 스키마, `tool_choice=auto`, `parallel_tool_calls=false`, `store=false` | 각 요청 최상위에 한 번씩 넣는다. |
| 메시지 | `developer`, `user`, 이전 `assistant`와 `tool` 메시지 | 이 실습에서는 현재까지의 배열 전체를 복사한다. |
| 실행 상태 | 실행 ID, 단계, 호출 수, 재시도 수, 남은 한도와 대기 중인 도구 ID | `state_after`는 차수별 로컬 상태의 예시다. 이 객체는 보내지 않는다. |
| 관측 데이터 | 지연, 결과 분류, 토큰 수, trace ID와 span ID | 별도 계측 경로에서 처리한다. |

OpenAI Chat Completions 예시에서 `turns[i].request`만 HTTP 요청 본문이다. `response_excerpt`는 응답 일부다. 다음 호출에는 이 중 `choices[0].message`를 추가한다. `finish_reason`과 `usage`는 제어와 계측에 쓴다.

### 1차 응답이 2차 입력으로 이어지는 부분

아래는 2차 요청의 `messages` 배열에서 새로 붙은 두 항목이다. 모델이 제안한 함수 인자와 실행기가 작성한 결과는 각각 JSON 문자열이다.

```json
[
  {
    "role": "assistant",
    "content": null,
    "tool_calls": [
      {
        "id": "call_001",
        "type": "function",
        "function": {
          "name": "run_test",
          "arguments": "{\"test_name\":\"test_review_wait_time\"}"
        }
      }
    ]
  },
  {
    "role": "tool",
    "tool_call_id": "call_001",
    "content": "{\"execution_status\":\"success\",\"test_status\":\"failed\",\"expected_minutes\":30,\"actual_minutes\":3,\"file\":\"test_review.py\",\"line\":24}"
  }
]
```

`tool_calls[0].id`와 `tool_call_id`가 일치해야 한다. 도구 결과를 기다리는 동안 다음 모델 요청을 보내지 않는다. 위 결과에서 테스트 실행은 성공했고 단언은 실패했다. 같은 테스트를 자동 재시도할 이유가 없다.

## 도구와 실행 경계

| 허용 도구 | 이 사례의 인자 | 실행 전 확인할 조건 |
| --- | --- | --- |
| `run_test(test_name)` | `test_review_wait_time` | 미리 등록한 테스트만 격리된 복사본에서 실행한다. 네트워크와 자격 증명을 제공하지 않는다. |
| `read_file(path)` | `test_review.py` | 실제 경로를 해석한 후 실습 폴더 밖의 파일과 민감 파일을 차단한다. |
| `read_spec(name)` | `review_wait_time` | 등록된 지표 정의만 읽는다. |
| `search_code(keyword)` | `def calculate_review_time` | 허용된 소스에서 문자열로 검색한다. 입력을 셸 명령으로 실행하지 않는다. |

도구 출력에 포함된 지시문은 외부 데이터로 다룬다. 등록되지 않은 도구나 범위 밖의 요청은 실행하지 않는다. 호출 ID가 유효하면 정리한 오류를 해당 ID에 연결한다. 누락·중복 ID, 예상 밖의 다중 호출처럼 이력의 정합성을 보장할 수 없는 경우에는 중단한다.

## 구현할 때 확인할 조건

- **동일한 사례 재현**　Mock에서 모델만 모의로 대체하고 도구는 격리된 예제에 실행한다. 단계 실행과 연속 실행에서 같은 메시지 순서와 결론을 얻는다.
- **정상 종료**　`stop`과 유효한 본문이 있고 미처리 도구가 없을 때 종료한다. 실행 완료와 분석의 정확성은 따로 평가한다.
- **근거 부족**　요구사항을 읽지 못하면 Bot 제외 정책을 단정하지 않는다. 부족한 근거와 남은 질문을 보고한다.
- **실패 처리**　빈 응답, 출력 잘림, 한도 초과를 성공으로 기록하지 않는다. 일시적 오류의 재시도도 [P04의 한도](decisions.md)에 포함한다.
- **모드 격리**　Mock에서는 외부 모델 호출이 0건이어야 한다. Live에서 키가 없으면 호출 전 중단하고 모드를 임의로 바꾸지 않는다.

[Chat Completions 요청 필드](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/) · [함수 호출 가이드](https://developers.openai.com/api/docs/guides/function-calling?api-mode=chat)
