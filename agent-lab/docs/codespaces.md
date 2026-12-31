# 태블릿에서 실시간 실행 지도 열기

이 화면은 본인 전용 GitHub Codespace 안에서 A와 B를 한 번에 하나씩 실행한다. 웹에서 결과를 뒤늦게 재생하는 기존 Actions 화면과 별도로 동작한다.

## 처음 한 번

1. 이 브랜치에서 **Code → Codespaces → +**를 선택한다. 2코어면 충분하다. 개인 계정의 무료 잔여량과 지출 한도를 먼저 확인한다. 첫 빌드는 Go로 전용 Collector를 컴파일하므로 몇 분 걸릴 수 있다.
2. 터미널에 MongoDB, Collector, Agent 준비 완료가 표시되면 **Ports → 에이전트 실행 지도 → 8765 → 브라우저에서 열기**를 누른다. 팝업이 차단돼도 Ports에서 열 수 있다. 접근 범위는 반드시 **Private**으로 둔다. 4317과 27417은 포워딩하지 않는다.
3. 무료 Mock에서 **A 안내형 실행**을 누른다. 3차의 도구 결과 E03을 선택하고 아래 **SDK 기록과 MongoDB 문서 대조**를 펼친다. 다음 모델 입력에 E03이 추가되는지 본다. B는 파일 목록부터 시작한다. 화면을 멈춰도 서버의 실행과 적재는 계속된다.
4. 종료한 후에는 GitHub의 [Codespaces 목록](https://github.com/codespaces)에서 **Stop**으로 연산을 중단한다. 저장 공간 사용량은 정지 중에도 계산된다. 같은 환경을 재시작하면 서비스가 다시 기동된다. 환경 삭제 시 기록도 삭제된다.

## OpenAI를 사용하려면

[개인 Codespaces 설정 → New secret](https://github.com/settings/codespaces/secrets/new)에서 이름을 `TABLET_DEV_OPENAI_API_KEY`로 설정하고 **rby011/tablet-dev만** 허용한다. 이미 실행 중이면 중지 후 다시 시작한다. 같은 Codespace에서 `OPENAI_API_KEY`도 제공되면 전용 키가 우선이다. 다른 저장소의 키를 수정할 필요가 없다. Actions용 Secret을 자동으로 복사하지 않는다. 원본 키가 없다면 [OpenAI 프로젝트](https://platform.openai.com/api-keys)에서 이 실습 전용 키를 만들고 직접 등록한다. 채팅, 저장소, 터미널 명령에 키를 붙여 넣지 않는다.

이 저장소에서 시작하는 Codespace의 코드가 키를 읽을 수 있다. 신뢰한 브랜치에서만 사용하고 사용 후에는 등록을 해제하고 해당 키를 폐기한다. 키는 Agent 프로세스에만 전달하며 Collector와 MongoDB에는 전달하지 않는다. 웹의 인증은 GitHub의 Private 포워딩에 의존한다. **공개 전환이나 외부 프록시 연결은 금지한다.** 실행 동의와 중복 방지값은 사용자 인증 기능이 아니다.

- 기본은 Mock이다. 고정 모델 응답으로 A는 5회, B는 6회 호출한다. 관찰할 시간을 주도록 모의 지연을 넣었으므로 실제 모델의 지연과 비교하지 않는다.
- OpenAI Live는 매번 에이전트를 선택하고 전송·비용에 동의해야 한다. 합성 과제의 요청과 도구 결과만 보낸다. 모델은 gpt-5.4-mini, 1건당 최대 10회, 호출당 최대 출력 1,024토큰이다. 재시도도 한도에 포함한다. 한국 시간 하루 기준 이 Codespace DB에서 A·B 합계 5건까지 접수하며 시작 실패도 포함한다. 다른 환경 사용량과 별개이며 금액 상한은 아니다. 사용량 표시는 제공된 경우에 한한다.
- 로컬 시험 도구는 해시로 고정한 세 파일만 읽는다. 중첩된 사용자 네임스페이스를 거부하는 컨테이너에서는 이미지 빌드 때 별도 네트워크 차단 단계에서 실행한 pytest의 실제 비교값과 파일 해시를 대조해 재사용한다. 화면과 `lab.test.source`에 이를 구분한다. 격리를 해제해서 실행하지 않는다.

## 어느 시점의 기록인가

실행 중 약 0.4초 간격으로 진행 상태를 읽는다. 완료된 Span과 그 로그만 순서대로 OTLP/gRPC로 보낸다. Collector의 MongoDB Exporter가 쓴 문서의 ID, 속성, 이벤트, 본문 및 나노초 값이 SDK와 일치할 때만 **저장 확인**을 표시한다. decision은 루트 Span의 이벤트다. 컨트롤러가 결정을 내리면 화면에는 먼저 보이지만 루트가 종료되기 전에는 저장으로 표시하지 않는다. A의 독립 평가는 별도 Trace다. B에는 평가 Trace가 없다.

MongoDB는 `/workspaces/.tablet-dev-data`를 사용한다. `agent_lab_codespace`의 `otel_traces`와 `otel_logs`는 Exporter만 쓴다. `runs`는 다시 보기용 정제된 화면 기록으로 최근 20건을 표시한다. 세 컬렉션의 TTL은 7일이며 MongoDB가 켜져 있을 때 비동기로 정리된다. `live_days`에는 일자와 접수 건수만 남긴다. 키와 모델 요청·응답 원문은 DB에 쓰지 않는다.

## 확인 및 복구

- `bash .devcontainer/start.sh`를 실행하면 이미 기동된 서비스는 확인만 하고 누락된 프로세스를 시작한다. 진단 로그는 `~/.local/share/tablet-dev/` 아래에 있다. 애플리케이션 수정 후에는 Codespace를 중지하고 다시 시작한다. Dockerfile이나 의존성 변경 후에는 Rebuild Container가 필요하다.
- `python -B .devcontainer/smoke.py`는 키가 없는 새 개발 컨테이너에서 Mock 2건을 실행해 중간 저장과 이력을 검증한다. 별도 테스트 워크플로는 동일 이미지에서 로컬 Chrome 터치 화면까지 확인한다. GitHub의 실제 개인 계정 포워딩과 과금 승인은 이 테스트에 포함되지 않는다.
