# API 계약 문서 (네이티브/외부 클라이언트용)

이 문서는 이 저장소의 백엔드 API를 **다른 클라이언트(예: Swift Playgrounds로 만드는 iOS/macOS 앱)**가
연동할 때 참고하는 계약서입니다. 백엔드 코드(`server.js`, `ai/main.py`)가 바뀌면 이 문서도 같이
갱신됩니다 — 항상 이 문서가 최신 기준입니다.

이 저장소에는 서로 완전히 독립된 백엔드가 두 개 있습니다. 만들려는 앱이 어느 쪽을 붙이는지에 따라
아래 두 섹션 중 필요한 것만 보시면 됩니다.

---

## 1. HR/ERP 시스템 (`server.js`)

- **운영 URL**: `https://hr-system-docker.onrender.com`
- **저장소 경로**: 루트 (`server.js`, `public/index.html`)
- **배포 브랜치**: `hr-production`

### 1.1 인증

1. `POST /login`
   ```json
   // 요청
   { "companyCode": "회사 코드 (PostgreSQL 모드에서는 필수, JSON 파일 모드에서는 불필요)", "loginId": "u2008001", "pw": "비밀번호", "otp": "123456 (2FA 설정된 계정만, 선택)" }
   // 응답 (성공)
   { "ok": true, "employee": { "id": 2, "name": "...", "role": "admin|director|leader|member", ... }, "token": "eyJ..." }
   // 응답 (2FA 필요)
   { "ok": true, "requireOtp": true, "message": "..." }
   // 응답 (이메일 인증 코드 필요: 회사 설정 settings.loginEmailOtp.enabled가 켜진 경우, 2FA 미사용 직원)
   { "ok": false, "requireEmailOtp": true, "emailChallengeId": "…", "message": "me*****@company.test 주소로 인증 코드를 보냈습니다." }
   // 이어서 같은 loginId/pw에 코드를 실어 다시 호출
   { "loginId": "…", "pw": "…", "emailChallengeId": "…", "emailCode": "123456" }
   // 응답 (실패)
   { "ok": false, "message": "아이디 또는 비밀번호가 올바르지 않습니다." }
   ```
   - 이메일 인증 코드: 6자리, 5분 유효, 틀린 입력 5회면 도전이 만료됩니다. 같은 직원에게 1분 안에는 재발송하지 않습니다(`EMAIL_OTP_COOLDOWN`). 코드 원문은 서버에 저장하지 않으며 발급 상태는 프로세스 메모리에만 둡니다(다중 인스턴스 확장 시 공유 저장소 필요).
   - 메일 서버가 없으면 `EMAIL_OTP_UNAVAILABLE`, 직원 이메일이 없으면 `EMAIL_OTP_NO_ADDRESS`, 발송 실패는 `EMAIL_OTP_SEND_FAILED`로 응답합니다. 메일 서버를 끈 상태에서 이 기능이 켜져 있으면 모든 직원의 로그인이 막히므로, 설정 화면은 메일 서버와 관리자 본인 이메일이 있을 때만 켜게 합니다.
   - `employee` 객체에는 `pw` 필드가 없습니다(서버가 항상 제거).
   - `token`은 HMAC 서명된 문자열이며 **12시간 후 만료**됩니다. 만료되면 다시 `/login`을 호출해야 합니다.
   - 실패한 시도만 세어 IP당 15분에 20회로 제한합니다(초과 시 429). 성공한 로그인은 횟수에 포함되지 않습니다.
   - 자연 만료 전이라도, 그 계정의 role/pw/재직여부(active) 중 하나라도 바뀌면(퇴직 처리,
     강등, 관리자의 비밀번호 강제 초기화 등) 이미 발급된 토큰은 다음 요청부터 즉시 401로
     거부됩니다 — 토큰에 실린 `authVersion`을 매 요청마다 그 계정의 현재 저장값과 대조하기
     때문입니다(2026-08-21, 외부 감사 P0-5). 계속 사용하려면 재로그인해서 새 토큰을 받아야
     합니다. 마스터/impersonation 토큰(`empId` 없음)은 이 검사 대상이 아닙니다.

2. 이후 모든 요청에 헤더 추가:
   ```
   Authorization: Bearer <token>
   ```
   토큰이 없거나 무효하면 대부분의 엔드포인트가 `401 { "ok": false, "message": "로그인이 필요합니다." }`을 반환합니다.
   `role`은 더 이상 요청 body/query로 보내도 무시됩니다 — 서버가 토큰에서 검증한 값만 사용합니다.

3. 예외(인증 불필요): `POST /login`, `GET /status`, `GET /healthz`, `GET /readyz`,
   `POST /api/reset-all`(자체 재검증), `POST /api/auth/2fa/verify-code`, JSON 파일 모드의
   `POST /api/bootstrap/admin`.
   `POST /save`는 **항상 인증이 필요**합니다. 빈 JSON 파일 모드의 최초 관리자는
   `BOOTSTRAP_SECRET`과 `X-Bootstrap-Secret` 헤더를 요구하는 전용 부트스트랩 API로만 생성합니다.

### 1.2 핵심 데이터 모델: "클라이언트 신뢰형 전체 상태 블롭"

이 앱의 가장 중요한 특징입니다 — 일반적인 REST CRUD가 아닙니다.

- `GET /data` — 앱의 거의 모든 데이터(직원, KPI, 결재문서, 근태, 경비청구 등 30개 이상 필드)를
  **하나의 큰 JSON 객체**로 통째로 반환합니다. 응답 형태: `{ "ok": true, "data": {...}, "version": 42 }`
- `POST /save` — 클라이언트가 로컬에서 수정한 **전체 상태를 통째로** 다시 업로드합니다. 서버는
  `_version`을 비교해 클라이언트가 최신이면 그대로 덮어쓰고, 뒤처졌으면 자동 병합(smartMerge)합니다.
  요청 형태: `{ "_version": 42, "data": { "employees": [...], "kpiEntries": [...], ... } }`
  (필드를 일부만 보내면 나머지는 서버의 기존 값을 그대로 두는 게 아니라 **병합 로직에 따라 처리**되니,
  가능하면 항상 전체 상태를 유지하며 필요한 부분만 수정해서 보내는 걸 권장합니다.)
- 실시간 동기화가 필요하면 `POST /events/token`으로 5분짜리 SSE 전용 토큰을 발급받은 뒤
  `GET /events?token=<sse-token>`(Server-Sent Events)를 구독하세요 — 다른 클라이언트가
  저장하면 `data_updated` 이벤트가 오고, 그때 `GET /data`를 다시 호출해 반영하면 됩니다.

새 네이티브 클라이언트를 만든다면, 이 "전체 블롭 GET/POST" 패턴을 그대로 따르거나, 특정 화면에 필요한
필드만 골라 쓰는 게 쉽습니다(예: 직원 목록 화면만 만들려면 `GET /data` 응답에서 `data.employees`만
사용).

### 1.2-1 멱등키(`Idempotency-Key`)

`/api/accounting/*`, `/api/erp/*`의 GET이 아닌 요청은 `Idempotency-Key` 헤더를 요구합니다. 같은 키로 다시 보내면
처리 결과를 그대로 돌려주고 한 번만 반영합니다. 헤더가 없으면 `400 IDEMPOTENCY_KEY_REQUIRED`입니다
(테스트 환경과 `/save`는 예외). 재시도하는 클라이언트는 요청마다 새 키를 만들고, 재전송에는 같은 키를 쓰세요.

### 1.3 대표 엔드포인트 (전체는 `server.js` 참고, 100개 이상 존재)

| 메서드/경로 | 설명 | 인증 |
|---|---|---|
| `GET /data` | 전체 상태 조회 | 필요 |
| `POST /save` | 전체 상태 저장 | 필요 |
| `POST /api/bootstrap/admin` | 빈 JSON 파일 모드 최초 관리자 생성. `{loginId,name,pw}`와 `X-Bootstrap-Secret` 필요, 한 번만 가능 | 불필요(시크릿 필수) |
| `POST /api/auth/change-password` | 본인 비밀번호 변경. `{currentPassword,newPassword}`; 성공 시 새 Bearer token 반환 | 필요 |
| `GET /status` | 서버 상태(직원 수, 버전 등, 인증 시에만 상세 노출) | 불필요 |
| `GET /healthz` | 생존 확인(프로세스가 요청을 받는지만, 저장소 미조회) — 로드밸런서/외부 모니터용 | 불필요 |
| `GET /readyz` | 준비 상태 확인(JSON 파일 또는 PostgreSQL 저장소 접근 가능 여부) — 배포 헬스체크용(`render.yaml`의 `healthCheckPath`), 실패 시 503 | 불필요 |
| `POST /lock`, `POST /unlock` | 동시편집 방지용 레코드 잠금 | 필요 |
| `GET /api/accounting/*` | 회계(계정과목/전표/세금계산서/거래처) | 필요, 대부분 admin |
| `GET/POST /api/erp/*` | 영업/재고/구매(품목/견적/발주/재고) | 필요, 대부분 admin |
| `GET/POST /api/pms/*` | PMS(프로젝트/투입률/업무일지) | 필요 |
| `GET/POST /api/recruit/*` | 채용(공고/지원자/면접) | 필요, 부서별 열람 제한 있음 |
| `POST /api/hr/resume-parse` | 신규 직원 등록 이력서 AI 자동입력 | 필요, admin 전용 |
| `POST /api/integrations/webhooks/dispatch` | 결재 상신/완료·반려, 휴가신청, 공지등록 시 등록된 webhook으로 서버가 직접 전송(`{eventId,text}`). webhook URL은 서버만 알고 이 라우트 밖으로 나가지 않음(비관리자 `GET /data`에서도 제거됨) | 필요, role 무관(이벤트 발생 당사자가 호출) |
| `POST /api/reset-all` | 전체 데이터 초기화 | loginId/pw 재검증(토큰 아님) |

### 1.4 이력서 AI 자동입력 — `POST /api/hr/resume-parse`

신규 직원 등록 화면에서 이력서 파일을 업로드하면 서버가 텍스트를 추출(PDF 텍스트레이어/OCR,
DOCX, 이미지 OCR)한 뒤 AI로 파싱해 폼 필드를 채워준다. 채용 모듈의 `/api/recruit/*` 이력서
처리(별도 스키마, dataUrl 기반)와는 완전히 분리된 엔드포인트다.

```http
POST /api/hr/resume-parse
Authorization: Bearer <token>
Content-Type: multipart/form-data

file=<PDF|DOCX|PNG|JPG|WEBP, 최대 15MB>
```

성공 응답(`Cache-Control: no-store`):
```json
{
  "ok": true,
  "fields": {
    "name": "", "birth": "YYYY-MM-DD 또는 빈 문자열", "gender": "남|여|빈 문자열",
    "totalCareer": null, "edu": "고등학교 졸업|전문대 졸업|대학교 졸업|대학원 석사|대학원 박사|빈 문자열",
    "eduSchool": "", "jobGroup": "관리직|영업직|개발직|연구직|생산직|서비스직|기타|빈 문자열",
    "careers": [{ "co": "", "start": "YYYY-MM", "end": "YYYY-MM|현재", "pos": "", "desc": "" }],
    "email": "", "phone": ""
  },
  "meta": { "fileType": "pdf|docx|image", "extraction": "text|ocr", "warnings": [] }
}
```

오류는 항상 `{ "ok": false, "code": "...", "message": "..." }` 형식이다.

| 상태 | code | 의미 |
|---:|---|---|
| 400 | `RESUME_FILE_REQUIRED` / `RESUME_TYPE_UNSUPPORTED` / `RESUME_FILE_INVALID` | 파일 없음 / 지원하지 않는 형식 / 실제 파일 시그니처(매직바이트)가 확장자와 불일치, 또는 DOCX가 실제 OOXML 구조([Content_Types].xml + word/document.xml)를 갖추지 않음(일반 zip을 확장자만 바꿔 올린 경우), 또는 이미지 헤더를 읽을 수 없음 |
| 401 / 403 | 기존 인증 오류 | 비로그인 또는 admin이 아님 |
| 413 | `RESUME_FILE_TOO_LARGE` | `RESUME_MAX_BYTES`(기본 15MB) 초과, 또는 DOCX(zip) 압축 해제 시 항목 수가 `RESUME_ZIP_MAX_ENTRIES`(기본 200) 초과 / 선언된 압축해제크기가 `RESUME_ZIP_MAX_UNCOMPRESSED_BYTES`(기본 30MiB) 초과 |
| 413 | `RESUME_IMAGE_TOO_LARGE` | 이미지 픽셀 수(가로×세로)가 `RESUME_IMAGE_MAX_PIXELS`(기본 40,000,000 = 40MP) 초과 — 디코드 전에 헤더만 읽어 판정 |
| 422 | `RESUME_TEXT_UNREADABLE` | 추출된 텍스트가 20자 미만이거나 문서를 파싱할 수 없음 |
| 429 | `RESUME_RATE_LIMITED` | 로그인 계정 기준 15분에 10회 초과(시간창 기반) |
| 429 | `RESUME_CONCURRENCY_LIMIT` | 동시 처리 중인 이력서 분석 요청이 `RESUME_MAX_CONCURRENT`(기본 3) 초과(같은 순간에 몰린 요청 수 기반, 위 시간창 제한과 별개) |
| 502 | `RESUME_AI_FAILED` | AI provider(Groq)가 비정상 응답 |
| 503 | `RESUME_AI_UNAVAILABLE` / `RESUME_OCR_UNAVAILABLE` | `GROQ_API_KEY` 미설정 / 서버에 OCR 도구(poppler-utils, tesseract-ocr) 미설치 |
| 504 | `RESUME_AI_TIMEOUT` | AI 응답이 `RESUME_AI_TIMEOUT_MS`(기본 30초) 안에 오지 않음 |

AI가 반환한 값도 그대로 신뢰하지 않는다 — `birth`는 실제 달력에 존재하는 날짜인지 왕복
검증하고(`2024-99-99`, `2024-02-30` 등은 빈 문자열로 정규화), `totalCareer`는 0~70
범위를 벗어나면(예: `-1`, `999`) `null`로, `careers[].start`/`end`는 `YYYY-MM` 형식(또는
`end`는 `"현재"`)이 아니면 빈 문자열로 정규화한다.

응답에는 항상 `fields`/`meta`만 담기며, 원문 이력서 텍스트·업로드 파일·AI provider 엔드포인트·API 키는
어떤 경로로도 절대 포함되지 않는다.

### 1.5 환경변수 (`server.js`)

| 변수 | 필수 여부 | 기본값 | 설명 |
|---|---|---|---|
| `MAX_COMPANIES` | 아니오 | 운영 2, 그 외 무제한 | 셀프 가입으로 만들 수 있는 회사 수 상한. 운영 기본값이 2라서 3번째 회사부터는 이 값을 올려야 가입됩니다. |
| `PORT` | 아니오 | `3000` | 서버가 듣는 포트. |
| `WEB_CONCURRENCY` | 아니오 | `1` | JSON 파일 모드는 1만 지원합니다(초과하면 부팅 거부). 여러 인스턴스는 PostgreSQL 모드를 쓰세요. |
| `PGSSLMODE` | 아니오 | (미설정) | PostgreSQL 접속에 TLS를 쓰려면 `require`로 설정합니다. 미설정이면 평문으로 접속합니다. |
| `PUBLIC_APP_ORIGIN`, `APP_ORIGIN`, `FRONTEND_ORIGIN` | 아니오 | (미설정) | `ALLOWED_ORIGINS`와 합쳐져 CORS 허용 목록이 됩니다. |
| `INGRESS_RATE_LIMIT_ANON_MAX`, `INGRESS_RATE_LIMIT_AUTH_MAX` | 아니오 | 코드 기본값 | 익명/인증 사용자의 쓰기 요청 속도 제한. |
| `JSON_BODY_LIMIT_DEFAULT_BYTES`, `JSON_BODY_LIMIT_SAVE_BYTES`, `JSON_BODY_LIMIT_RESTORE_BYTES` | 아니오 | 코드 기본값 | JSON 요청 본문 크기 상한. |
| `AI_API_TIMEOUT_MS`, `AI_API_MAX_CONCURRENT`, `AI_API_MAX_INPUT_CHARS`, `AI_API_RATE_MAX` | 아니오 | 코드 기본값 | AI 보조 기능(`/api/hr/*`)의 시간·동시 실행·입력 길이·호출 횟수 제한. |
| `WEBHOOK_OUTBOX_POLL_MS`, `WEBHOOK_RETRY_DELAYS_MS` | 아니오 | 30초 / 1분·5분·30분·2시간·6시간 | 웹훅 발송 대기함의 재시도 주기와 간격. |
| `HR_SCHEDULER_POLL_MS` | 아니오 | 10분 | 도래한 예약 인사발령(`hrHistory` applied:false)을 서버가 반영하는 주기. 정지(suspended)된 회사는 건너뜀. |
| `PARSE_SHEET_MAX_OLD_MB` | 아니오 | 코드 기본값 | 엑셀 파싱 워커의 메모리 상한. |
| `DATABASE_URL` | 아니오 | (미설정) | 설정 시 PostgreSQL 모드(운영), 미설정 시 JSON 파일 모드(자체호스팅/오프라인). |
| `DATA_FILE` | JSON 파일 모드만 | `hr-data.json` | 메인 데이터 파일 경로. 재배포 시 초기화되지 않으려면 영속 디스크 경로를 가리켜야 함. |
| `BUDGET_DATA_FILE` | JSON 파일 모드만 | `budget-data.json` | 사업계획/예산/개인별급여상세 데이터 파일 경로(DATABASE_URL 설정 시 무시되고 Postgres `budget_store` 사용). |
| `SESSION_SECRET` | 운영 필수 | 개발/테스트만 랜덤 생성 | 로그인 토큰 서명 키. `NODE_ENV=production`에서 미설정이거나 32바이트 미만이면 서버가 부팅을 거부한다. |
| `ALLOWED_ORIGINS` / `CORS_ALLOWED_ORIGINS` | 운영 권장 | (미설정 시 빈 목록) | 브라우저 API 호출을 허용할 Origin 목록(쉼표 구분). 이 앱은 보통 정적 파일과 API를 같은 오리진에서 함께 서빙하므로 대부분의 실사용은 CORS 자체가 필요 없다(같은 오리진 요청은 이 설정과 무관하게 항상 통과) — 별도 오리진에서 서빙되는 프론트엔드가 있을 때만 그 도메인을 여기 추가한다. 운영에서는 `https://도메인` 형식만 사용하고 `*` 와일드카드는 허용하지 않는다. (과거 이 표에 있던 기본 허용 도메인 2개는 이 저장소의 다른 브랜치가 서비스하는 무관한 별도 앱의 프론트엔드였음 — 하드코딩 fallback 제거) |
| `NODE_ENV` | 아니오 | (미설정) | `production`이면 더미 데이터 저장 차단(`ALLOW_DEMO_DATA`로 해제 가능)이 활성화됨. `scripts/seed-demo.js`는 `development`/`test`에서만 실행됨. |
| `ALLOW_DEMO_DATA` | 아니오 | `false` | `true`면 `NODE_ENV=production`에서도 demo 마커(`source:"demo"`/`empNo:"DEMO-..."`)가 붙은 레코드 저장을 허용(운영에서는 설정하지 않는 것을 권장). |
| `ALLOW_DEMO_SEED` | `scripts/seed-demo.js` 실행 시 필수 | (미설정) | `true`가 아니면 CLI가 즉시 종료됨(운영 환경 오실행 방지 조건 중 하나). |
| `RESUME_MAX_BYTES` | 아니오 | `15728640`(15MB) | 이력서 파일 업로드 크기 상한(원본 바이트 기준). |
| `RESUME_MAX_TEXT_CHARS` | 아니오 | `12000` | AI에 보내는 추출 텍스트 길이 상한. |
| `RESUME_AI_TIMEOUT_MS` | 아니오 | `30000` | 이력서 AI 파싱 타임아웃(밀리초). |
| `RESUME_ZIP_MAX_ENTRIES` | 아니오 | `200` | DOCX(zip) 압축 해제 시 허용하는 최대 항목 수(압축 폭탄 방지). |
| `RESUME_ZIP_MAX_UNCOMPRESSED_BYTES` | 아니오 | `31457280`(30MiB) | DOCX(zip) 선언된 압축해제크기 상한(실제 해제 전에 zip 메타데이터만으로 판정, 압축 폭탄 방지). |
| `RESUME_IMAGE_MAX_PIXELS` | 아니오 | `40000000`(40MP) | 이력서 이미지(png/jpg/webp)의 가로×세로 픽셀 수 상한(디코드 전 헤더만으로 판정). |
| `RESUME_MAX_CONCURRENT` | 아니오 | `3` | 이력서 분석 요청의 동시 처리 개수 상한(시간창 기반 rate limit과 별개). |
| `GROQ_API_KEY` | 이력서/채용 AI 파싱 기능에 필요 | (미설정) | 없으면 이력서 자동입력은 503(`RESUME_AI_UNAVAILABLE`), 채용 모듈 AI 파싱은 기능 자체가 비활성화됨(무료 발급: https://console.groq.com). |
| `SMTP_HOST` / `SMTP_FROM` | 이메일 발송 기능에 필요 | (미설정) | 둘 다 있어야 메일 발송이 활성화된다. 미설정이면 채용 통보 메일은 503(`MAIL_NOT_CONFIGURED`). 상태는 `GET /api/mail/status`(관리자). |
| `SMTP_PORT` / `SMTP_SECURE` | 아니오 | `587` / `false` | `SMTP_SECURE=true`면 연결 즉시 TLS(기본 포트 465). 아니면 서버가 STARTTLS를 지원할 때 자동으로 TLS로 전환한다. |
| `SMTP_USER` / `SMTP_PASS` | 아니오 | (없음) | 인증(AUTH PLAIN/LOGIN). 암호화되지 않은 비루프백 연결에서는 보내지 않으며(`SMTP_ALLOW_PLAIN_AUTH=true`로 허용), 어떤 API에도 노출되지 않는다. |
| `SMTP_TIMEOUT_MS` | 아니오 | `15000` | 메일 서버 연결/응답 제한 시간. |
| `DEMO_ADMIN_PASSWORD` | `scripts/seed-demo.js` 실행 시 필수 | (미설정) | 생성될 데모 관리자 계정(`demo_admin`)의 로그인 비밀번호(8자 이상). bcrypt 해시로만 저장되고 콘솔에는 로그인 ID만 출력됨. |
| `PARSE_SHEET_TIMEOUT_MS` | 아니오 | `15000` | (`budget.js`) 예산/사업계획 엑셀 업로드 5개 라우트의 파일 파싱 타임아웃(밀리초). SheetJS는 보안 패치된 공식 배포판 0.20.3을 사용하며, 파싱은 별도 워커 스레드에서 실행된다. 이 시간을 넘기면 해당 워커만 강제 종료되고 400 오류를 반환해 손상되거나 비정상적으로 복잡한 파일이 멀티테넌트 서버 전체를 멈추지 못하게 한다(`lib/parse-sheet-worker.js` 참고). |
| `READINESS_DB_TIMEOUT_MS` | 아니오 | `3000` | `/readyz`의 PostgreSQL 확인 쿼리 제한시간(밀리초). DB 연결은 열려 있지만 쿼리가 멈춘 상태에서 배포 헬스체크가 무기한 대기하지 않도록 한다. |
| `BOOTSTRAP_SECRET` | JSON 파일 모드 최초 설정 시 필수 | (미설정) | `POST /api/bootstrap/admin`의 one-time 초기화 시크릿. 미설정이면 endpoint가 503으로 fail-closed하며, `POST /save`는 빈 저장소여도 무인증으로 열리지 않는다. 12자 이상 난수로 설정하고 `X-Bootstrap-Secret` 헤더로 한 번만 전달한다. |
| `ALLOW_LOCAL_WEBHOOK_TARGETS` | 아니오(테스트 전용) | `false` | `true`면 `POST /api/integrations/webhooks/dispatch`의 SSRF 가드(webhook URL이 loopback/사설대역/링크로컬로 풀리면 그 건만 건너뜀)를 건너뛴다. 운영에서는 절대 설정하지 않는다 — e2e/통합 테스트가 localhost mock 수신 서버로 실제 발송을 검증하기 위해서만 켠다. |

### 1.6 공통 응답 헤더

- 모든 응답은 `X-Request-ID`를 반환한다. 호출자가 8~128자의 안전한 식별자를 같은 헤더로
  보내면 서버가 이어받고, 없거나 형식이 잘못되면 UUID를 새로 만든다. 장애 문의 시 이 값을
  함께 기록하면 프록시·서버 로그에서 같은 요청을 찾기 쉽다.
- API·관리자 경로·HTML 응답에는 `Cache-Control: no-store`가 적용되어 인사·급여·회계 데이터가
  브라우저나 공용 프록시 캐시에 남지 않는다.
- 1KB 이상 일반 응답은 클라이언트가 지원할 때 압축된다. `/events` SSE 스트림은 실시간 전달
  지연을 막기 위해 압축하지 않는다.

---

## 2. AI 어시스턴트 (`ai/main.py`)

- **운영 URL**: `https://ai-assist-aosk.onrender.com`
- **저장소 경로**: `ai/` 폴더
- **배포 브랜치**: `claude/account-pinned-agents-v6W7p` (HR 시스템과 다른 브랜치! 별도 확인 필요)

### 2.1 인증
현재 이 API는 대부분 인증이 없는 공개 API입니다(`/admin/*`, `/backup/*`는 `BACKUP_TOKEN` 환경변수
기반 게이팅 — 별도 세션에서 처리 예정인 이슈이니 참고만 하세요).

### 2.2 핵심 엔드포인트

- `GET /personas` — 사용 가능한 페르소나(hr, legal, stock 등) 목록
  ```json
  { "personas": [ { "id": "hr", "name": "...", ... }, ... ] }
  ```
- `POST /chat` — 메인 채팅 엔드포인트
  ```json
  // 요청
  { "message": "연차는 며칠 쓸 수 있어?", "persona": "hr", "use_search": false, "thinking_mode": "off" }
  // persona: "auto"로 보내면 질문 내용을 분석해 자동으로 적합한 페르소나로 라우팅
  // thinking_mode: "off" | "prompt" | "deep"
  ```
  응답은 스트리밍 또는 일반 JSON(구현 세부는 `ai/main.py:447` 참고). 답변이 길면 다운로드 링크
  (`/answer/download/{filename}`)가 마크다운 링크로 포함될 수 있습니다.
- `POST /feedback` — 답변에 대한 좋아요/싫어요 (다음 유사 질문 검색 가중치에 반영됨)
- `GET /health` — 헬스체크
- `GET /backup/download` — 학습 데이터 전체를 ZIP으로 다운로드(SQL 덤프 + 카테고리별 JSON)

### 2.3 주식 분석 (선택)
`ai/stock_analysis/` 하위 별도 파이프라인 — `GET /stock/team`, `POST /stock/analyze`,
`GET /stock/report/text` 등. 이 저장소의 CLAUDE.md 참고.

---

## 3. 이 문서 사용 방법 (다른 세션/Swift Playgrounds 앱 개발 시)

1. 새 세션을 시작할 때 이 문서(`docs/API_CONTRACT.md`)를 먼저 읽어달라고 요청하세요.
2. 어느 백엔드(HR 시스템 vs AI 어시스턴트)를 연동할지 명확히 알려주세요 — URL과 인증 방식이 다릅니다.
3. 이 문서와 실제 코드(`server.js`, `ai/main.py`)가 어긋나 보이면 코드가 항상 우선입니다 — 발견하면
   이 문서를 갱신해달라고 요청하거나 직접 고쳐도 됩니다.
4. 백엔드 쪽에 새 기능이 필요하면(예: 모바일 전용 경량 API), 이 문서에 "다음 세션에 요청할 백엔드
   작업" 섹션을 추가해 남겨두면 원래 세션에서 이어서 처리할 수 있습니다.

### 1.6 이메일 발송

- `GET /api/mail/status` (관리자) — `{ok, mail:{configured, host, port, secure, from, auth}}` (비밀번호·계정은 포함하지 않음).
- `POST /api/mail/test` (관리자) — body `{to}`로 테스트 메일 1통 발송. 400 형식 오류, 503 `MAIL_NOT_CONFIGURED`, 502 `MAIL_SEND_FAILED`.
- `POST /api/recruit/candidates/:id/notice`에 선택 필드 `sendEmail:true`를 주면 서버에 저장된 지원자 이메일로 통보 내용을 발송한다(수신 주소는 클라이언트 값을 쓰지 않음). 성공 시 `noticeHistory[].emailedTo`에 기록되고, 실패하면 이력이 남지 않는다(400 `CANDIDATE_EMAIL_MISSING`, 503 `MAIL_NOT_CONFIGURED`, 502 `MAIL_SEND_FAILED`).
- `POST /api/labor-contracts/:id/notify-email` (관리자, `labor-contracts` 메뉴 권한) — 서명 대기(`sent`) 계약의 대상 직원에게 서명 요청 안내 메일을 보낸다. 수신 주소는 서버에 저장된 직원 이메일이며 계약 내용은 메일에 싣지 않는다. 같은 계약은 1분에 1번만(429 `MAIL_COOLDOWN`). 404 계약 없음, 409 `CONTRACT_NOT_PENDING`/`EMPLOYEE_INACTIVE`, 400 `EMPLOYEE_EMAIL_MISSING`, 503 `MAIL_NOT_CONFIGURED`, 502 `MAIL_SEND_FAILED`. 선택 환경변수 `APP_BASE_URL`(http/https)을 설정하면 메일에 접속 주소를 함께 적는다.
- `POST /api/payroll/notify-email` (관리자, `payroll-mgmt` 메뉴 권한) — body `{year, month}`. 서버에 저장된 **확정(confirmed) 급여명세서**가 있는 재직 직원에게 "급여명세서 확정 안내" 메일을 보낸다(수신 주소는 서버에 저장된 직원 이메일, 금액은 메일에 싣지 않음). 응답 `{ok, sent, noEmail, inactive, failed, total}`. 같은 연월은 1분에 1번만(429 `MAIL_COOLDOWN`, 한 통도 보내지 못하면 쿨다운 해제), 연속 3건 실패하면 메일 서버 장애로 보고 나머지는 시도하지 않고 실패로 집계한다. 400 연월 오류, 409 `NO_CONFIRMED_PAYSLIPS`, 503 `MAIL_NOT_CONFIGURED`, 최대 1000명.
