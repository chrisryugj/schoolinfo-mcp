# CLAUDE.md

## ⚠️ 배포: main 푸시 한 번으로 두 곳 자동 반영 (NCP, 2026-11 부터)

fly(`school-mcp`·통합 호스트)와 Vercel 은 더 쓰지 않는다. `fly deploy`·`vercel deploy` 금지.

### 웹앱: `https://school.gomdori.app` (ax-web, 2026-11-27 부터)
- 이 레포 main 에 푸시하면 ax-web 의 autodeploy 가 1분 안에 이 레포 `Dockerfile` 로 빌드해 `web-school-1` 컨테이너를 바꾼다. 로그 `journalctl -u ax-autodeploy@web`
- 비밀 값은 서버 `school.env`(학교알리미·NEIS 키). 서버 구성 정본은 ncp-gov 레포 README
- 확인: `curl https://school.gomdori.app/health`

### MCP: `https://mcp.gomdori.app/school` (ax-mcp 통합 호스트, gomdori-mcp)
- gomdori-mcp `Dockerfile` 의 `SCHOOL_SHA` 로 이 레포 커밋을 고정해 빌드한다. 이 레포만 푸시해서는 MCP 에 반영되지 않는다. 새 커밋을 `SCHOOL_SHA` 에 적어 gomdori-mcp main 에 푸시하면 autodeploy 가 mcp-a → mcp-b 차례로 바꾼다
- 메모리 상한: gomdori-mcp `launcher.js` 의 `MEM_CAP_MB.school`(640MB). 첨부 문서 kordoc 파싱 한 번에 RSS 가 136 → 320MB 로 는다(2026-11-30 실측). 상한이 이보다 낮으면 평가계획 호출마다 재시작돼 진행 중 요청이 502 로 끊긴다
- 확인: `curl https://mcp.gomdori.app/healthz`

## 코드 주의
- 첨부 파싱(`src/evaluation.ts`)은 `parseDoc`(빌드본은 자식 프로세스 `dist/parse-child.js`, 90초 상한)을 `oneParseAtATime` 으로 한 번에 하나만 돌리고, 파일 단위 결과를 6시간 캐시한다. 새 파싱 경로도 이 셋을 거치게 할 것. 같은 프로세스에서 `parse()` 를 직접 부르면 큰 PDF 에 이벤트 루프가 몇 초씩 막혀 헬스체크가 school 을 SIGKILL 한다(2026-12-03)
- 지역코드: `src/regions.json`은 2026 개편(전남광주통합특별시·인천 신설구·화성 분구)을 **union**으로 반영 — 학교알리미 API가 과도기라 구(광주광역시/전라남도)·신(전남광주통합특별시) 명칭을 섞어 주므로 both 유지해야 브릿지가 안 깨짐
