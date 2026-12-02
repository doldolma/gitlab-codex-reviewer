# AI Provider 설정

앱은 Codex SDK를 workspace 탐색과 도구 실행 runtime으로 사용합니다. admin은 Settings에서 모델 backend를 `Codex 계정`, `OpenAI 호환 API`, `Claude 구독` 중에서 선택할 수 있습니다.

선택한 provider는 Auto triage, MR/commit 리뷰, 릴리즈노트 작성, MR 댓글 멘션 답변에 인스턴스 공용으로 적용됩니다.

## Codex 계정 연결

Codex 인증은 앱 DB에 저장하지 않습니다. 서버 인스턴스 공용 Codex 계정 하나를 `.data/codex`에 연결해서 사용합니다.

`admin` 사용자는 Dashboard 또는 Settings에서 Codex 연결을 시작할 수 있습니다. 원격 서버와 Docker 환경에서 브라우저 callback이 막히기 쉬우므로, 앱은 기본적으로 device-code login flow를 사용합니다.

흐름:

1. 앱이 `.data/codex`를 Codex home으로 사용합니다.
2. backend가 Codex app-server의 device-code login을 시작합니다.
3. UI가 인증 URL과 user code를 보여줍니다.
4. admin이 브라우저에서 코드를 입력합니다.
5. 앱이 Codex 계정 상태를 갱신합니다.

일반 사용자는 Codex 연결 여부만 확인할 수 있습니다.

## OpenAI 호환 API

OpenAI 호환 API는 다음 기능을 모두 지원해야 합니다.

- OpenAI Responses API: `/v1/responses`
- streaming response
- native tool calling
- JSON Schema structured output

Settings에서 Base URL, served model name, context window, 선택 API Key를 입력하고 `연결 테스트 후 적용`을 누릅니다. 앱은 임시 workspace에서 실제 shell tool 호출과 구조화 응답을 확인하며, 검증이 실패하면 기존 활성 provider를 유지합니다.

Base URL에 `/v1`이 없으면 앱이 자동으로 추가합니다. API Key를 사용하지 않는 vLLM 서버는 Key 입력을 비워둘 수 있습니다.

vLLM 예시:

```bash
vllm serve Qwen/Qwen3.6-27B \
  --served-model-name Qwen3.6-27B \
  --max-model-len 262144 \
  --reasoning-parser qwen3 \
  --enable-auto-tool-choice \
  --tool-call-parser qwen3_coder
```

단순 Chat Completions API만 제공하거나 Codex가 보내는 Responses API message/tool 형식을 처리하지 못하는 서버는 연결 테스트를 통과하지 못합니다.

`Unexpected message role` 오류가 발생하면 서버 연결과 모델 실행 자체는 가능하더라도, 현재 vLLM chat template가 Codex SDK의 Responses API message 형식을 처리하지 못하는 상태일 수 있습니다. vLLM과 모델 chat template 구성을 확인한 뒤 다시 검증하세요.

## Claude 구독

Claude Agent SDK(`@anthropic-ai/claude-agent-sdk`)로 리뷰합니다. SDK가 플랫폼별 Claude Code 바이너리를 함께 설치하므로 따로 설치할 것은 없습니다.

1. Claude 구독 계정으로 로그인된 터미널에서 토큰을 발급합니다. 출력된 토큰은 어디에도 저장되지 않으니 바로 복사하세요.

   ```bash
   claude setup-token
   ```

2. Settings에서 `Claude 구독`을 고르고 모델과 토큰을 입력한 뒤 `연결 테스트 후 적용`을 누릅니다. 앱은 임시 workspace에서 Read 도구 호출과 구조화 응답을 실제로 확인하고, 검증이 실패하면 기존 활성 provider를 유지합니다. 검증도 구독 사용량을 조금 씁니다.
3. 토큰 칸을 비우고 저장하면 기존 토큰을 유지합니다.

주의:

- 토큰은 발급일로부터 1년간 유효합니다. Settings에 저장일과 만료 예상일이 표시되니 만료 전에 다시 발급해 교체하세요.
- 리뷰 사용량은 토큰을 발급한 계정의 Claude 구독 한도에서 빠집니다. 같은 계정으로 Claude Code를 직접 쓰고 있다면 한도를 함께 씁니다. 한도에 걸리면 리뷰가 `Claude 구독 사용 한도에 도달했습니다` 오류로 실패합니다.
- 사용할 수 있는 모델은 구독 플랜에 따라 다릅니다. 플랜에서 쓸 수 없는 모델은 연결 테스트에서 걸러집니다.

실행 방식:

- 리뷰·트리아지·릴리즈노트는 checkout된 workspace에서 `Read`, `Grep`, `Glob`, `Bash` 도구만 쓸 수 있습니다. `REVIEW_WEB_TOOLS`가 켜져 있으면 `WebSearch`, `WebFetch`도 허용됩니다. 그 밖의 도구 호출은 거부됩니다.
- MR 브랜치에 들어 있는 `.claude/` 설정, hook, `CLAUDE.md`, `.mcp.json`은 자동으로 불러오지 않습니다.
- Claude Code 프로세스에는 토큰과 실행에 필요한 환경변수만 넘깁니다. 서버 `.env`의 비밀값은 넘기지 않습니다. Bash 명령 환경에서 자격증명을 지우는 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`은 리눅스에서 bubblewrap이 필요해 Docker 이미지에서는 Claude가 시작하지 못하므로 쓰지 않습니다.
- 리뷰 결과와 도구 출력 미리보기에서 `sk-ant-`로 시작하는 값은 가립니다.
- Claude Code 설정 디렉터리는 `.data/claude`입니다.

## Codex Home

Codex 인증 정보 위치:

```text
.data/codex
```

운영에서는 `.data`를 persistent volume이나 디스크에 둬야 합니다. 컨테이너나 서버를 재시작해도 Codex 로그인이 유지되어야 하기 때문입니다.

file 기반 auth를 쓰는 경우 `.data/codex/auth.json`은 비밀번호처럼 취급하세요.

## 수동 로그인

UI 연결이 실패하면 서버에서 같은 Codex home을 지정해 수동 로그인할 수 있습니다.

Node 직접 실행:

```bash
cd /opt/gitlab-codex-reviewer
CODEX_HOME="$(pwd)/.data/codex" codex login --device-auth
```

Docker Compose:

```bash
docker compose run --rm app codex login --device-auth
```

ChatGPT 보안 설정에서 Codex용 device code 인증이 꺼져 있으면 인증 페이지에서 허용 안내가 뜰 수 있습니다. 안내에 따라 허용한 뒤 다시 연결하세요.

## Docker Sandbox

로컬 Node 실행에서는 Codex review thread가 `read-only` sandbox로 실행됩니다.

Docker Compose에서는 일부 호스트에서 `bubblewrap` user namespace 생성이 막혀 Codex 도구 호출이 실패할 수 있습니다. 그래서 앱이 컨테이너 런타임을 감지하면 Codex sandbox를 `danger-full-access`로 전환합니다.

이 설정은 컨테이너 내부에만 적용됩니다. 앱은 여전히 다음 안전장치를 유지합니다.

- Codex approval policy는 `never`
- 리뷰 프롬프트는 파일 수정 금지
- checkout workspace는 project별로 분리
- 대상 repository 코드는 실행하지 않고 읽기만 사용
- 실제 격리 경계는 Docker 컨테이너와 운영 서버 권한

## 리뷰 모델

기본 provider는 Codex 계정이며 기본 리뷰 모델은 `gpt-5.5`입니다. provider별 설정은 별도로 보존되므로 provider를 전환해도 기존 Codex/Qwen 모델 설정은 사라지지 않습니다.

리뷰 깊이는 project별 리뷰 전략으로 결정됩니다.

- `Auto`: 변경 위험도를 먼저 판단해 적절한 reasoning effort를 선택합니다.
- `빠름`: medium effort로 빠르게 리뷰합니다.
- `균형`: high effort로 품질과 속도를 균형 있게 가져갑니다.
- `정밀`: xhigh effort로 더 깊게 리뷰합니다.

## 보안 메모

- `.data/codex`와 `.data/app-secrets.json`은 commit하지 않습니다.
- 공개 runner나 신뢰할 수 없는 서버에서 이 앱을 실행하지 않습니다.
- 선택한 AI provider는 GitLab diff와 checkout된 파일 context를 입력으로 받습니다.
- Reviewer Bot Token, Codex 인증, OpenAI 호환 API Key, Claude 구독 토큰은 서버 인스턴스 권한이므로 운영 서버 접근 권한을 제한하세요.
- OpenAI 호환 API Key와 Claude 구독 토큰은 `.data/app-secrets.json`의 key로 암호화해 DB에 저장합니다. 화면에는 저장 여부만 표시합니다.
