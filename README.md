# tablet-dev

태블릿에서 요청한 코드를 여러 개발 환경에서 실행하고 결과를 확인하는 저장소입니다.

## Agent Observability Lab

[Codespaces에서 실시간 실행 지도 열기](./agent-lab/docs/codespaces.md) · Agent와 OTel Collector, MongoDB를 자동으로 시작합니다. 비공개 포트 8765에서 실행 중인 동작과 DB 저장을 대조합니다.

[F · 실제 OpenAI 호출과 Prompt Caching](./agent-lab/docs/stage-f.md)에서 태블릿과 GitHub Actions의 실행 조건, 호출별 사용량과 캐시 효과를 확인합니다.

[E · 태블릿 실습 화면](./agent-lab/docs/stage-e.md)에서 한 차수씩 실행하고 모델 입력, 도구 결과, 저장 여부와 평가를 대조합니다.

[D · MongoDB에서 5차 실행과 채점 다시 보기](./agent-lab/docs/stage-d.md)에서 사양 근거가 늦게 도착했을 때 평가율과 정답률이 어떻게 바뀌는지 확인합니다.

[C · OpenTelemetry로 5차 실행을 추적하고 진단을 채점하기](./agent-lab/docs/stage-c.md)에서 분석과 평가를 분리해 확인합니다.

테스트 실패를 분석하는 에이전트를 예로 들어 LLM 호출, 도구 실행, 메모리와 OpenTelemetry 계측을 공부합니다. 첫 실습에서는 [도구 4종으로 테스트 실패를 재현](./agent-lab/docs/stage-a.md)할 수 있습니다. [Mock LLM으로 다섯 차수를 실행](./agent-lab/docs/stage-b.md)하고 매 요청의 누적 이력을 확인할 수 있습니다.

[실습 안내](./agent-lab/README.md) · [설계 결정 기록](./agent-lab/docs/decisions.md) · [5회 호출 예시](./agent-lab/docs/agent-loop.md) · [A안 · OTel 통합](./agent-lab/docs/otel-evidence.md) · [실험 결과](./agent-lab/experiments/2026-12-31.md)

[OTel 공통 필드 사전](./agent-lab/docs/common-schema.md) · [KPI 산식과 모의 실행 결과](./agent-lab/docs/agent-kpis.md)

저장소 전체의 작업 방식과 독립 리뷰 요청 기준은 [AGENTS.md](./AGENTS.md)에 있습니다.

## 한글 처리 테스트

[smoke_test.py](./smoke_test.py)는 `태블릿 개발 확인`이라는 문장을 JSON으로 직렬화한 뒤 UTF-8 바이트로 변환합니다. 다시 문자열로 복원했을 때 원문과 정확히 일치하는지 검사합니다.

Python 3만 설치되어 있으면 추가 패키지 없이 실행할 수 있습니다. 저장소 최상위 폴더에서 다음 명령을 실행하세요.

```bash
python3 smoke_test.py
```

검사를 통과하면 아래 한 줄을 출력하고 종료 코드 0을 반환합니다.

```text
TABLET_DEV_OK
```
