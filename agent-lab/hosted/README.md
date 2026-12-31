# 태블릿에서 Agent Lab 실행

ChatGPT 소유자 전용 사이트에서 공개 합성 과제 `review-wait-v1`을 실행한다. 페이지를 여는 것만으로는 모델을 호출하지 않는다. 실행 기록의 [7번](https://github.com/rby011/tablet-dev/actions/runs/52932444294)과 [8번](https://github.com/rby011/tablet-dev/actions/runs/52936455208)은 기존 Live 관측값이다. 실제 실행과 정답 판정은 별개다.

1. 처음 또는 만료 시 `/connect`에서 GitHub fine-grained PAT를 연결한다. 소유자 `rby011`, `tablet-dev`만, 30일, Actions 읽기·쓰기와 필수 Metadata 읽기만 선택한다. GitHub가 발급 전에 보여 주는 저장소와 권한을 확인한다. 사이트는 계정과 워크플로 조회를 확인한다. 조회만으로 쓰기 권한과 토큰 권한 범위를 증명할 수 없으므로 Mock을 먼저 실행한다.
2. Mock은 외부 모델 호출이 없다. Live는 매번 전송·과금에 동의하고 실행한다. GitHub Actions가 Mock 사전 점검에 성공한 뒤에만 기존 GitHub Secrets의 `OPENAI_API_KEY`를 사용한다. 모델은 `gpt-5.4-mini`, 최대 10회다. 다른 저장소, 임의 코드나 프롬프트를 입력할 수 없다.
3. 실행 중 화면을 닫아도 Actions가 계속 진행된다. 다시 열면 상태 조회를 재개한다. 호출별 메모리와 도구, OTel, 평가를 확인한다. 이 경로는 SDK 스냅샷을 사용한다. 별도 Collector와 MongoDB 적재 실험은 독립 경로다.

## 경계와 운영

- `adapter.mjs`의 `serve(request,env)`를 Vite Worker에 연결한다. Sites 인증 게이트웨이의 소유자 전용 정책과 검증된 사용자 헤더가 필수다. 일반 인터넷에서 헤더를 직접 받는 서버로 노출하면 안 된다. D1 `DB`에 `schema.sql`을 마이그레이션하고 호스팅 환경의 비밀 설정 `LAB_SEAL_KEY`에 난수 32바이트를 소문자 16진수로 등록한다. 키 변경 시 기존 연결을 복호화할 수 없다.
- PAT는 사용자별 AES-GCM 암호문으로 저장한다. 만료 후 사용을 막지만 자동으로 행을 지우지 않는다. 폐기는 GitHub 설정에서 한다. 재연결은 기존 암호문을 교체한다. 권한 자체는 저장소의 다른 Actions에도 적용되며 앱이 요청하는 실행 경로는 `main`의 `agent-tablet.yml`로 고정한다.
- 서버에서 사용자별 한국 시간 하루 Live 5건, Mock 30건까지 접수한다. 실패·불확실한 접수도 포함한다. 처리 중에는 15분까지 다음 요청을 막으며 같은 요청 ID로 자동 재전송하지 않는다. GitHub에서 직접 시작한 작업은 사이트 한도에 포함되지 않는다. 과금 총액 제한은 아니다.
- GitHub 작업 로그는 공개다. 합성 과제의 정제된 관측값과 상관 ID만 전달한다. 임의 입력, 키, 원문 요청·응답은 보내지 않는다. 사이트에는 조회된 결과를 저장하고 최근 요청 50건을 표시한다. GitHub 로그 만료 전까지 한 번은 화면에서 결과를 조회해야 한다.
- `agent-lab`에서 `node --test hosted/*.test.mjs`(Node 24), `python -m pytest tests`로 검증한다. 네트워크와 결제는 테스트 대역으로 대체한다.
