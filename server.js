const express = require("express");

const cors    = require("cors");
const helmet  = require("helmet");
const compression = require("compression");
const { rateLimit } = require("express-rate-limit");
const fs      = require("fs");
const path    = require("path");
const os      = require("os");
const bcrypt  = require("bcryptjs");
const crypto  = require("crypto");
const { isDeepStrictEqual } = require("node:util");
const dns = require("node:dns");
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");
const pool    = require("./db");
const multer  = require("multer");
const budgetRouterFactory = require("./budget");
const { canReadTraining, canManageTraining, countsByCourse, normalizeEnrollment } = require("./lib/training-integrity");
const { assertFieldOrder } = require("./lib/field-order-guard");
const { saveRejectInfo, snapshotIntendedRecord, findSilentRejections } = require("./lib/save-feedback");
const { computeStockValuation, computeLocationValuation } = require("./lib/stock-valuation");
const mailer = require("./lib/mailer");
const retention = require("./lib/retention");
const emailOtp = require("./lib/email-otp");
const PayslipCalc = require("./public/payslip-calc.js");
const CompScoring = require("./public/comp-scoring.js");
const { renderPayslipPdf } = require("./lib/payslip-pdf");
const { retryDelays, nextOutboxState, SENDING_LEASE_MS, ownsOutboxClaim } = require("./lib/webhook-outbox");
const { trackedFields, takePreImage, diffRevisions, KEEP_PER_RECORD, capSnapshot, EMPLOYEE_AUTH_FIELDS } = require("./lib/record-revisions");

// ════════════════════════════════════════════════════════════════════════════
// 목차(파일 안 "// ── 제목 ──" 배너 문자열로 검색) — 이 파일은 인사(HR)/전자결재/
// 회계/영업(ERP)/PMS/채용까지 아우르는 단일 회사(자체호스팅) 또는 멀티테넌트(SaaS,
// PostgreSQL) 겸용 백엔드다. USE_JSON_FILE(DATABASE_URL 미설정 시 true)로 저장 방식을
// 분기하며, 거의 모든 라우트가 JSON 파일/Postgres 두 갈래를 나란히 구현한다.
//
//  1. 인증/세션            — 세션 토큰(HMAC), 비밀번호 보안, TOTP 2단계 인증
//  2. 저장소 계층           — Storage mode, 저장 요청 직렬화, DB bootstrap, Core DB helpers
//                             (loadData/persistData 등 employees/kpiEntries/blob 저장 전체)
//  3. 실시간/미들웨어        — SSE helpers, 인증 미들웨어(authenticate/requireAuth 등)
//  4. Core API             — /status, /data, /login, /save, /events(SSE), 스냅샷/백업/이력
//  5. 멀티테넌트            — 회사(테넌트) 식별, 셀프서브 회사 가입, 마스터 관리자(임퍼스네이션)
//  6. 회계 모듈             — 계정과목/전표/세금계산서/수금·지급/거래처/원가명세서/RCPS/
//                             부가세 신고자료/고정자산 (/api/accounting/*)
//  7. 영업/재고(ERP) 모듈    — 품목/위치/견적서/발주서/구매요청/재고/영업목표/영업대시보드
//                             (/api/erp/*)
//  8. PMS 모듈              — 프로젝트/투입률/일일 업무 투입 (/api/pms/*)
//  9. 채용 모듈             — 채용공고/지원자/이력서 텍스트추출·AI자동입력/면접 일정·평가
//                             (/api/recruit/*, /api/hr/resume-parse, /api/hr/*)
// 10. 사업계획/예산          — budgetRouterFactory(budget.js)를 /api/budget에 마운트
//                             (이 파일이 아니라 budget.js 참고)
// 11. 데이터 초기화/기타      — 전체 초기화(reset-all), SPA fallback, 서버 기동
//
// 인가(authorization) 3단계 조합이 라우트마다 반복된다 — requireAuth(로그인만 확인) →
// requireAdmin/requireRole(역할) → requirePage(개인별 메뉴 on/off, menuPerms). 대부분의
// 쓰기 라우트는 셋을 순서대로 조합하고, 여러 화면이 공유하는 조회(GET) 라우트는 의도적으로
// requirePage를 생략하는 경우가 많다(예: 전표 작성이 회계>계정과목 페이지 권한 없이도
// 동작해야 함) — 이런 경우 해당 라우트 바로 위 주석에 "왜 생략했는지"를 남겨둔다.
// ════════════════════════════════════════════════════════════════════════════

// 요청의 async 예외는 라우트 가드가 Express 오류 미들웨어로 전달해 500을 응답한다.
// 여기까지 올라온 오류는 요청 범위 밖의 미처리 오류이므로 상태가 안전하다고 가정할 수
// 없다. 로그만 남기고 계속 실행하면 손상된 상태/응답 없는 요청이 쌓일 수 있다.
process.on("unhandledRejection", (reason) => {
  console.error("[fatal] 처리되지 않은 프로미스 거부:", reason);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  console.error("[fatal] 처리되지 않은 예외:", err);
  process.exit(1);
});

const { createLongServiceBundleIntent, assertLongServiceBundleIntegrity } = require("./lib/long-service-integrity");
const app  = express();
// A failed two-file rollback must finish before any route can observe or write state.
app.use((req, res, next) => {
  if (USE_JSON_FILE) {
    try { _recoverFileErpAccounting(); }
    catch (_) { return res.status(503).json({ ok: false, code: "STORAGE_RECOVERY_REQUIRED", message: "저장소 복구가 필요합니다. 잠시 후 다시 시도하세요." }); }
  }
  next();
});
require("./lib/async-route-guard").installAsyncRouteGuard(app);
const PORT = process.env.PORT || 3000;
// 보안상 API 라우트는 경로 대소문자를 정확히 맞춰야 한다. Express 기본값은
// case-insensitive라 `/API/Accounting/Accounts`가 실제 `/api/accounting/accounts`
// 핸들러까지 도달할 수 있는데, 그 사이의 회사 모듈 킬스위치/개인 메뉴권한 미들웨어는
// `req.path.startsWith("/api/...")`처럼 소문자 prefix를 보며 우회되는 문제가 있었다.
app.set("case sensitive routing", true);
// Render 등 PaaS는 리버스 프록시를 거쳐 요청을 전달하며 X-Forwarded-For 헤더를 붙인다.
// trust proxy를 켜지 않으면 express-rate-limit이 실제 클라이언트 IP를 신뢰할 수 없다고
// 판단해 요청 처리 중 에러를 던지고(ERR_ERL_UNEXPECTED_X_FORWARDED_FOR), 그 여파로
// /login 요청 자체가 정상 완료되지 못해 로그인해도 토큰이 발급되지 않는 문제가 있었다.
// 1을 지정해 "맨 앞 프록시 1홉만 신뢰"하도록 설정(플랫폼이 직접 종단하는 표준 구성).
app.set("trust proxy", 1);

// ── 세션 토큰 (HMAC 서명, stateless) ────────────────────────────────────────────
// /login 성공 시 발급되어 이후 모든 요청의 Authorization: Bearer <token> 헤더로 전달됨.
// req.body.role을 그대로 신뢰하던 과거 방식(클라이언트가 role만 바꿔 보내면 관리자 권한
// 우회 가능)을 대체하기 위해 도입 — role은 이제 서버가 로그인 시 검증한 값만 담긴 토큰에서
// 읽는다. 개발/테스트에서는 임시 시크릿으로 편의 실행을 허용하지만, 운영에서는 키가
// 바뀌면 전 직원 세션이 예고 없이 무효화되고 다중 인스턴스 간 토큰 검증도 흔들린다.
// 따라서 production에서는 SESSION_SECRET을 고정값으로 설정하지 않으면 fail-fast 한다.
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const MIN_SESSION_SECRET_BYTES = 32;
function _utf8ByteLength(value) {
  return Buffer.byteLength(String(value || ""), "utf8");
}
if (IS_PRODUCTION) {
  if (!process.env.SESSION_SECRET) {
    console.error("[치명적 오류] SESSION_SECRET 환경변수가 필요합니다. 운영 배포에서는 고정된 32바이트 이상의 랜덤 문자열을 설정하세요.");
    process.exit(1);
  }
  if (_utf8ByteLength(process.env.SESSION_SECRET) < MIN_SESSION_SECRET_BYTES) {
    console.error(`[치명적 오류] SESSION_SECRET은 최소 ${MIN_SESSION_SECRET_BYTES}바이트 이상이어야 합니다. 운영 배포에서는 충분히 긴 랜덤 문자열을 설정하세요.`);
    process.exit(1);
  }
}
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.SESSION_SECRET) {
  console.warn("⚠️  SESSION_SECRET 환경변수가 설정되지 않았습니다 — 개발/테스트 임시 시크릿으로 동작합니다.");
}
const SESSION_TTL_SEC = 12 * 60 * 60; // 12시간

// ttlSec: optional override for the default 12h session TTL. Used by master-admin
// impersonation tokens (POST /master/companies/:id/impersonate), which are meant to be
// short-lived (1h) since they grant full access to a company's data.
function signToken(payload, ttlSec = SESSION_TTL_SEC) {
  const body = Buffer.from(JSON.stringify({ ...payload, iat: Date.now(), exp: Date.now() + ttlSec * 1000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}
function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}
// 모든 요청에서 Authorization 헤더를 검증해 req.auth에 실어둔다(없거나 무효면 null).
// 라우트 자체를 막지는 않고 값만 채워두며, 실제 인가는 requireAuth/requireAdmin/requireRole이 담당한다.
//
// P0-5 방어(2026-08-19 외부 감사, _nextAuthVersion 주석 참고): 서명 검증(verifyToken)만으로는
// "발급 당시엔 유효했다"만 증명할 뿐, 그 사이 서버에서 그 계정이 퇴직 처리(active:false)·
// 강등(role 하향)·비밀번호 강제 초기화됐는지는 전혀 반영하지 못한다 — 토큰이 자연 만료
// (기본 12시간)될 때까지 계속 유효했다. empId가 있는 토큰(마스터·impersonation 토큰은
// empId가 null이라 대상이 아님)에 한해 지금 저장된 employees 레코드의 authVersion·active와
// 대조해, 하나라도 안 맞으면 그 토큰을 무효(req.auth = null, 미인증과 동일하게 취급)로
// 처리한다 — 재로그인해야 새 버전의 토큰을 받는다.
// authenticate()와 _employeeAuthStillValid() 양쪽이 같은 employees 레코드 조회를
// 중복으로 하지 않도록 분리한 헬퍼. 조회 자체가 실패하면(DB 장애 등) undefined를 반환해
// "레코드가 확인상 없음(null)"과 "확인 자체를 못함(undefined)"을 구분한다. 후자를
// 유효한 세션으로 취급하면 철회된 계정/menuPerms를 DB 장애 동안 우회할 수 있으므로,
// 호출부는 503 AUTH_STATE_UNAVAILABLE로 fail-closed 해야 한다.
async function _fetchCurrentEmployeeForAuth(auth) {
  if (auth.empId == null) return null; // 마스터/impersonation 토큰 — employees 대상 아님
  try {
    if (USE_JSON_FILE) {
      return (_fileStore.employees || []).find(e => String(e.id) === String(auth.empId)) || null;
    }
    // company_id 필터는 오늘은 결과에 영향이 없다(employees.id가 전사 전역 PK라 회사 간
    // 사번이 절대 겹치지 않으므로 — 이 프로젝트에서 여러 차례 확인된 사실). 그래도 넣어
    // 두는 이유는 이 조회가 로그인 세션 전체(menuPerms·authVersion·active 등)의 근거가
    // 되는 자리라, 같은 목적의 _getStoredEmployeeForMenuPerms()와 필터 기준이 달라지는
    // 것 자체가 두 인증 경로 사이의 잠재적 드리프트이기 때문이다 — 실제 취약점이 아니라
    // 방어적 일관성 차원의 정리(병행 세션 감사에서 발견).
    const { rows } = await pool.query(
      "SELECT data FROM employees WHERE id = $1 AND is_deleted = FALSE AND company_id IS NOT DISTINCT FROM $2",
      [auth.empId, auth.companyId || null]
    );
    return (rows[0] && rows[0].data) || null;
  } catch {
    return undefined;
  }
}
async function _employeeAuthStillValid(auth, prefetchedEmployee) {
  // true/false 외에 undefined는 "인증 원본을 확인할 수 없음"이다. 예외를 요청 밖으로
  // 흘려 Express 4 요청을 멈추지는 않되, 권한을 허용하는 true로도 바꾸지 않는다.
  try {
    if (auth.empId == null) return true;
    const current = prefetchedEmployee !== undefined ? prefetchedEmployee : await _fetchCurrentEmployeeForAuth(auth);
    if (current === undefined) return undefined;
    if (!current) return false; // 레코드 자체가 삭제됨
    if (current.active === false) return false;
    return (Number(current.authVersion) || 0) === (Number(auth.authVersion) || 0);
  } catch { return undefined; }
}
function _authStateUnavailable(res) {
  return res.status(503).json({
    ok: false,
    code: "AUTH_STATE_UNAVAILABLE",
    message: "로그인 상태를 확인할 수 없습니다. 잠시 후 다시 시도해주세요.",
  });
}
function _featureStateUnavailable(res) {
  return res.status(503).json({
    ok: false,
    code: "FEATURE_STATE_UNAVAILABLE",
    message: "회사 기능 권한을 확인할 수 없습니다. 잠시 후 다시 시도해주세요.",
  });
}
async function authenticate(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  const auth = verifyToken(token);
  if (!auth) { req.auth = null; return next(); }
  // POST /events/token이 발급하는 5분짜리 scope:"sse" 티켓은 GET /events 전용이다(그
  // 라우트 주석의 설계 의도: EventSource가 커스텀 헤더를 못 붙여 쿼리스트링으로 토큰을
  // 전달해야 하고, URL은 일반 Authorization 헤더보다 프록시/접근 로그에 남을 가능성이
  // 높아 "다른 API에서는 재사용 불가"를 전제로 함). 그런데 이 함수가 scope을 전혀
  // 확인하지 않아, 그 5분 동안은 이 티켓을 그대로 Authorization 헤더에 실어 다른 어떤
  // API도 완전한 사용자 권한으로 호출할 수 있었다(실측 확인) — 설계 의도와 어긋나는
  // 실제 공격면 확대였다. /events가 아닌 요청에 이 스코프의 토큰이 오면 미인증과
  // 동일하게 처리한다(각 라우트의 requireAuth가 401을 낼지 결정).
  if (auth.scope === "sse" && req.path.toLowerCase() !== "/events") {
    req.auth = null;
    return next();
  }
  // 세션 철회 검사(_employeeAuthStillValid)와 menuPerms 조회가 같은 employees 레코드를
  // 쓰므로 한 번만 가져와 공유한다(요청당 추가 조회 없음). menuPerms는 "권한 관리" 화면에서
  // 개인별로 끈 메뉴 목록 — requirePage()가 REST API 라우트에서 이 값을 그대로 검사한다.
  const employee = await _fetchCurrentEmployeeForAuth(auth);
  const authStillValid = await _employeeAuthStillValid(auth, employee);
  if (authStillValid === undefined) { req.auth = null; return _authStateUnavailable(res); }
  if (!authStillValid) { req.auth = null; return next(); }
  // companyFeatures — 회사 단위 모듈 on/off(마스터 콘솔에서 설정). 10초 캐시로 조회하므로
  // 요청마다 추가 DB 왕복이 생기지 않는다(_getCompanyFeatureMap 정의부 주석 참고).
  // requireFeature()가 이 값을 그대로 동기적으로 검사한다.
  let companyFeatures;
  try {
    companyFeatures = await _getCompanyFeatureMap(auth.companyId || null);
  } catch {
    req.auth = null;
    return _featureStateUnavailable(res);
  }
  // companies.status enforcement — 회사가 정지(suspended)되면 이미 발급된 토큰이라도
  // 그 즉시 무효화한다(세션 철회와 동일한 즉시성 원칙). actingAsMaster가 있는
  // impersonation 토큰은 예외다 — 마스터가 정지된 회사에 "들어가서" 다시 active로
  // 되돌릴 수 있어야 하므로, 그 길목 자체를 막으면 영구히 정지된 채로 갇힌다.
  if (auth.companyId && !auth.actingAsMaster) {
    let companyStatus;
    try {
      companyStatus = await _getCompanyStatus(auth.companyId);
    } catch {
      req.auth = null;
      return _companyStatusUnavailable(res);
    }
    if (companyStatus === "suspended") {
      req.auth = null;
      return res.status(403).json({ ok: false, code: "COMPANY_SUSPENDED", message: "이 회사는 현재 서비스가 일시 정지되었습니다. 관리자에게 문의하세요." });
    }
  }
  req.auth = {
    ...auth,
    menuPerms: (employee && employee.menuPerms) || {},
    companyFeatures,
    actorKey: _authenticatedActorKey(auth),
    displayName: _authenticatedDisplayName(auth, employee),
  };
  next();
}
function requireAuth(req, res) {
  if (!req.auth) {
    res.status(401).json({ ok: false, message: "로그인이 필요합니다." });
    return false;
  }
  return true;
}
// 원문 에러메시지 노출 방어(2026-08-19 외부 감사 P1). 이 파일 전반의 `catch (e) {
// res.status(...).json({ ok:false, message: e.message }) }` 관례는 두 가지를 구분하지
// 않았다 — httpError()로 의도적으로 만든, 이미 사용자용으로 다듬어진 에러(예: "비밀번호가
// 8자 이상이어야 합니다")와, DB 드라이버·파일시스템 등에서 올라온 예기치 못한 내부
// 예외(SQL 문법·파일 경로 등 운영 세부정보가 그대로 섞여 나올 수 있음)를 똑같이
// e.message 그대로 클라이언트에 보냈다. httpError()가 던지는 에러는 항상 status(및
// 대부분 code)를 함께 싣는 반면, 예기치 못한 예외는 보통 이 필드가 없다는 점을 이용해
// 구분한다 — status/statusCode가 있으면(의도적으로 다듬어진 메시지) 그대로 통과시키고,
// 없으면 운영(NODE_ENV=production)에서만 일반 문구로 대체한다(개발/로컬은 디버깅 편의를
// 위해 항상 원문 그대로). fallback을 넘기면 production에서 그 문구를 쓴다(미지정 시 범용
// 문구) — 호출부가 "AI 분석에 실패했습니다" 같은 맥락 있는 안내를 유지하면서도 Groq API
// 응답 본문 등 내부 세부정보는 그대로 섞어내지 않게 하기 위함(2026-10-13 리뷰에서 발견된,
// 이 헬퍼를 거치지 않고 e.message를 문자열에 직접 이어붙여 노출하던 6곳의 수정에 사용).
function _safeErrMsg(e, fallback) {
  if (e && (e.status || e.statusCode)) return e.message;
  if (process.env.NODE_ENV === "production") return fallback || "서버 오류가 발생했습니다.";
  return e && e.message;
}

// ── Storage mode ──────────────────────────────────────────────────────────────
// When DATABASE_URL is not set, persist everything to a local JSON file.
const USE_JSON_FILE = !process.env.DATABASE_URL;
const JSON_FILE     = process.env.DATA_FILE || path.join(__dirname, "hr-data.json");

// JSON 파일 저장소는 프로세스 간 잠금이나 reload-merge-write를 제공하지 않는다. 같은
// DATA_FILE을 두 프로세스가 공유하면 마지막 저장이 다른 프로세스의 변경을 덮어쓰거나
// 같은 임시 파일을 경합할 수 있다. 따라서 파일 모드는 명시적으로 단일 worker만
// 지원한다. 수평 확장이 필요하면 PostgreSQL 모드(DATABASE_URL)를 사용해야 한다.
const JSON_FILE_WORKERS = Number(process.env.WEB_CONCURRENCY || 1);

// 메인 데이터(_persistDataLocked)는 이미 tmp파일+rename으로 원자적 쓰기를 하고 있었지만,
// 스냅샷/변경이력/회계/RCPS/고정자산/ERP/PMS/채용 등 나머지 위성 JSON 파일들(JSON 파일
// 모드 전용 — 자체호스팅/오프라인 배포에서만 쓰이고 운영 Render 배포는 Postgres를 씀)은
// fs.writeFileSync로 대상 파일을 직접 덮어쓰고 있어, 쓰는 도중 프로세스가 강제종료(SIGKILL,
// OOM kill 등)되면 파일이 잘리거나 손상된 채로 남을 위험이 있었다(실측: kill -9로 재현하면
// 잘린 파일이 남고, 다음 부팅 시 JSON.parse가 던지는 예외를 로딩 코드가 try/catch로 삼켜
// "파일을 읽을 수 없음" 경고와 함께 그 모듈 데이터가 통째로 빈 상태로 되돌아감 — 그 시점까지
// 누적된 데이터가 조용히 유실됨). 나머지 위성 파일 쓰기도 전부 이 헬퍼(tmp에 먼저 쓰고
// rename)로 통일해 같은 보호를 적용한다 — POSIX에서 같은 파일시스템 내 rename은 원자적이라
// 쓰다 만 tmp 파일이 있어도 원본은 마지막으로 완전히 쓰기 끝난 버전 그대로 남는다.
function _atomicWriteFileSync(filePath, content) {
  // 고정 .tmp 이름은 서로 다른 요청/프로세스가 같은 파일을 재사용할 수 있고,
  // Windows에서는 백신·동기화 도구의 순간적인 파일 잠금으로 교체가 EPERM이 될 수 있다.
  // 기존 목적지를 지우지 않고 고유한 완성본을 보존한 채 짧게 재시도한다.
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
  const retrySignal = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, filePath); return; }
    catch (e) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(e.code) || attempt >= 4) throw e;
      Atomics.wait(retrySignal, 0, 0, 25 * (attempt + 1));
    }
  }
}
async function _atomicWriteFile(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
  for (let attempt = 0; ; attempt++) {
    try { await fs.promises.rename(tmp, filePath); return; }
    catch (e) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(e.code) || attempt >= 4) throw e;
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

// 존재하는 데이터 파일을 "읽지 못하면 빈 저장소로 시작"하는 것은 다음 저장 시 원본을
// 덮어써 실제 데이터 유실로 이어진다. 파일이 없는 최초 실행만 새 저장소를 허용하고,
// 이미 존재하는 파일의 읽기/파싱 실패는 반드시 기동 실패로 승격한다.
function _readExistingJsonFileOrFail(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (e) {
    const err = new Error(`[Storage] ${label} 파일을 읽거나 해석할 수 없어 서버를 시작하지 않습니다: ${filePath}`);
    err.cause = e;
    throw err;
  }
}

// In-memory store for JSON file mode (mirrors the full client state)
let _fileStore = { employees: [], kpiEntries: [] };
// 회계 모듈 전용 저장소 (계정과목/전표/세금계산서) — 클라이언트 신뢰형 블롭과 분리해
// 서버가 직접 번호 발급·차대변 검증·확정 후 불변성을 보장하는 트랜잭션 기반으로 관리한다.
let _fileAccounting = { accounts: [], vouchers: [], voucherTemplates: [], taxInvoices: [], partners: [], payments: [], voucherSeq: {}, taxInvoiceSeq: {} };
// 영업/재고 모듈 전용 저장소 (품목·위치·견적서·발주서·재고 입출고 이력) — 회계 모듈과 동일하게
// 클라이언트 신뢰형 블롭과 분리해 서버가 번호 발급·상태 전환·재고 반영을 직접 관리한다.
let _fileErp = { items: [], locations: [], quotations: [], purchaseOrders: [], purchaseRequests: [], stockLedger: [], quoteSeq: {}, poSeq: {}, salesTargets: [] };
let _fileAcctRcps = { issuances: [], schedule: [], valuations: [] };
// 고정자산 모듈 전용 저장소 (취득·감가상각 스케줄) — RCPS와 동일한 클라이언트-비신뢰 패턴.
let _fileAcctFixedAssets = { assets: [], schedule: [] };
let _filePms = { projects: [], allocations: [], worklogs: [], tasks: [], milestones: [] };
let _fileRecruit = { jobs: [], candidates: [], interviews: [] };
// 활동 로그(관리자 전용 "활동 로그" 화면) — 2026-08-18 DB 영속성 감사에서 발견: 이전에는
// _activityLog가 process 메모리에만 있고 이 위성 파일들처럼 디스크에 저장되지 않아, 재시작
// (재배포)마다 활동 이력이 전부 사라졌다. 다른 위성 저장소와 동일한 패턴(부팅 시 로드,
// 변경 시 _atomicWriteFileSync로 원자적 저장)으로 영속화한다.
let _fileActivityLog = [];

// 기초데이터: 표준 중소기업 계정과목 (최초 가동 시 비어있으면 자동 시딩)
const DEFAULT_ACCOUNTS = [
  { code: "101", name: "현금", type: "asset", category: "유동자산" },
  { code: "102", name: "보통예금", type: "asset", category: "유동자산" },
  { code: "108", name: "외상매출금", type: "asset", category: "유동자산" },
  { code: "110", name: "받을어음", type: "asset", category: "유동자산" },
  { code: "120", name: "미수금", type: "asset", category: "유동자산" },
  { code: "131", name: "선급금", type: "asset", category: "유동자산" },
  { code: "133", name: "선급비용", type: "asset", category: "유동자산" },
  { code: "146", name: "상품", type: "asset", category: "유동자산" },
  { code: "150", name: "제품", type: "asset", category: "유동자산" },
  { code: "153", name: "원재료", type: "asset", category: "유동자산" },
  { code: "201", name: "토지", type: "asset", category: "비유동자산" },
  { code: "202", name: "건물", type: "asset", category: "비유동자산" },
  { code: "208", name: "차량운반구", type: "asset", category: "비유동자산" },
  { code: "212", name: "비품", type: "asset", category: "비유동자산" },
  { code: "219", name: "감가상각누계액", type: "asset", category: "비유동자산" },
  { code: "230", name: "임차보증금", type: "asset", category: "비유동자산" },
  { code: "240", name: "소프트웨어", type: "asset", category: "비유동자산" },
  { code: "251", name: "외상매입금", type: "liability", category: "유동부채" },
  { code: "252", name: "지급어음", type: "liability", category: "유동부채" },
  { code: "253", name: "미지급금", type: "liability", category: "유동부채" },
  { code: "254", name: "예수금", type: "liability", category: "유동부채" },
  { code: "255", name: "부가세예수금", type: "liability", category: "유동부채" },
  { code: "257", name: "선수금", type: "liability", category: "유동부채" },
  { code: "260", name: "단기차입금", type: "liability", category: "유동부채" },
  { code: "262", name: "미지급세금", type: "liability", category: "유동부채" },
  { code: "264", name: "미지급비용", type: "liability", category: "유동부채" },
  { code: "293", name: "장기차입금", type: "liability", category: "비유동부채" },
  { code: "295", name: "퇴직급여충당부채", type: "liability", category: "비유동부채" },
  { code: "331", name: "자본금", type: "equity", category: "자본" },
  { code: "351", name: "이익준비금", type: "equity", category: "자본" },
  { code: "375", name: "미처분이익잉여금", type: "equity", category: "자본" },
  { code: "401", name: "상품매출", type: "revenue", category: "매출" },
  { code: "404", name: "제품매출", type: "revenue", category: "매출" },
  { code: "411", name: "용역매출", type: "revenue", category: "매출" },
  { code: "901", name: "이자수익", type: "revenue", category: "영업외수익" },
  { code: "904", name: "잡이익", type: "revenue", category: "영업외수익" },
  { code: "501", name: "원재료비", type: "expense", category: "매출원가" },
  { code: "504", name: "노무비", type: "expense", category: "매출원가" },
  { code: "511", name: "복리후생비", type: "expense", category: "판매비와관리비" },
  { code: "512", name: "여비교통비", type: "expense", category: "판매비와관리비" },
  { code: "513", name: "접대비", type: "expense", category: "판매비와관리비" },
  { code: "514", name: "통신비", type: "expense", category: "판매비와관리비" },
  { code: "515", name: "수도광열비", type: "expense", category: "판매비와관리비" },
  { code: "516", name: "전력비", type: "expense", category: "판매비와관리비" },
  { code: "517", name: "세금과공과", type: "expense", category: "판매비와관리비" },
  { code: "518", name: "감가상각비", type: "expense", category: "판매비와관리비" },
  { code: "519", name: "임차료", type: "expense", category: "판매비와관리비" },
  { code: "520", name: "수선비", type: "expense", category: "판매비와관리비" },
  { code: "521", name: "보험료", type: "expense", category: "판매비와관리비" },
  { code: "522", name: "차량유지비", type: "expense", category: "판매비와관리비" },
  { code: "524", name: "운반비", type: "expense", category: "판매비와관리비" },
  { code: "525", name: "교육훈련비", type: "expense", category: "판매비와관리비" },
  { code: "526", name: "도서인쇄비", type: "expense", category: "판매비와관리비" },
  { code: "527", name: "회의비", type: "expense", category: "판매비와관리비" },
  { code: "529", name: "포장비", type: "expense", category: "판매비와관리비" },
  { code: "530", name: "사무용품비", type: "expense", category: "판매비와관리비" },
  { code: "531", name: "소모품비", type: "expense", category: "판매비와관리비" },
  { code: "533", name: "광고선전비", type: "expense", category: "판매비와관리비" },
  { code: "534", name: "지급수수료", type: "expense", category: "판매비와관리비" },
  { code: "536", name: "잡비", type: "expense", category: "판매비와관리비" },
  { code: "801", name: "급여", type: "expense", category: "판매비와관리비" },
  { code: "803", name: "상여금", type: "expense", category: "판매비와관리비" },
  { code: "805", name: "퇴직급여", type: "expense", category: "판매비와관리비" },
  { code: "951", name: "이자비용", type: "expense", category: "영업외비용" },
  { code: "956", name: "잡손실", type: "expense", category: "영업외비용" },
];

const DEFAULT_LOCATIONS = [
  { name: "본사창고", address: "" },
];
// In-memory annual snapshots for JSON file mode
let _fileSnapshots = {}; // { year: { data, empCount, kpiCount, label, createdAt } }
// In-memory change history for JSON file mode (mirrors employee_history/kpi_history)
let _fileHistory = { employees: [], kpi: [] }; // { employees: [{id,action,changedBy,changedAt,data}], kpi: [...] }
const MAX_FILE_HISTORY = 5000; // per list, oldest trimmed first

const MAX_ACTIVITY_LOGS = 1000;

// ── Password security helpers ────────────────────────────────────────────────
// Passwords are hashed at rest. The client never receives `pw` (stripped from
// every response below), so employees it didn't touch arrive back with no
// `pw` field — the existing hash must be preserved rather than overwritten.
function isHashedPw(pw) {
  return typeof pw === "string" && /^\$2[aby]\$/.test(pw);
}
async function hashPlaintextPw(pw) {
  return isHashedPw(pw) ? pw : await bcrypt.hash(pw, 10);
}
// authVersion(2026-08-19 외부 감사 P0-5 — 아래 _nextAuthVersion/authenticate 참고)은 GET
// /data 응답(클라이언트가 로컬에 보관·재전송하는 전체 상태)에서는 제외한다 — 서버가 매
// 저장마다 이 값을 클라이언트 입력과 무관하게 스스로 재계산하므로 노출할 필요가 없다.
// omitPw()는 노출하지 않는 대상에서 뺀다 — verifyCredentials()가 이 함수의 반환값에서
// authVersion을 읽어 로그인 토큰에 실어야 하기 때문(아래 /login 참고, 토큰 발급 직후에는
// 그 값을 다시 벗겨 클라이언트 응답의 employee 필드로 보낸다).
function stripPwField(data) {
  if (!data || !Array.isArray(data.employees)) return data;
  return { ...data, employees: data.employees.map(({ pw, twoFactorSecret, authVersion, ...rest }) => rest) };
}

// `/save`는 전체 상태를 받는 레거시 호환 API다. 일반 사용자가 이 객체의 employees나
// singleton 설정을 통째로 바꿔 role/password/전사 정책을 위조하지 못하도록, 해당 영역은
// 항상 저장본을 기준으로 재구성한다. 본인 프로필에서 실제로 수정하도록 제공한 필드만
// 좁게 허용한다. 새 직원 생성과 권한/급여/입사정보 변경은 관리자 전용 흐름을 사용한다.
// name/birth는 openSelfEdit()가 admin/director/leader("canEditAll")에게만 노출하는
// "인사 정보" 섹션 필드다(public/index.html — u.role별 렌더 조건). 여기서 빠져 있으면
// _mergeOwnProfile()이 조용히 걸러버려, 그 화면에서 이름·생년월일을 고쳐 저장해도 서버에는
// 전혀 반영되지 않는다(2026-08-24 QA로 실측 발견 — director가 본인 생년월일을 수정해도
// address만 반영되고 birth는 그대로 남음). role별 제한은 이 화이트리스트가 아니라 UI에만
// 있고, 이 두 필드는 이미 _sanitizeEmployeeRecord()에서 본인(isSelf) 레코드에 대해 역할과
// 무관하게 통과시키도록 설계돼 있었으므로(변경 전부터의 기존 의도), 여기서도 역할 구분 없이
// 통과시키는 것이 일관적이다.
const SELF_EDITABLE_EMPLOYEE_FIELDS = new Set([
  "email", "phone", "address", "edu", "eduSchool", "totalCareer", "careers", "name", "birth",
]);
function _boundedText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : null;
}
function _sanitizeOwnCareers(value) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 30).map(row => ({
    co: _boundedText(row?.co, 120) || "",
    start: _boundedText(row?.start, 16) || "",
    end: _boundedText(row?.end, 16) || "",
    pos: _boundedText(row?.pos, 120) || "",
    desc: _boundedText(row?.desc, 1000) || "",
  }));
}
function _mergeOwnProfile(stored, incoming) {
  const out = { ...stored };
  for (const key of SELF_EDITABLE_EMPLOYEE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(incoming, key)) continue;
    if (key === "totalCareer") {
      const n = Number(incoming[key]);
      if (Number.isFinite(n) && n >= 0 && n <= 80) out[key] = Math.round(n * 10) / 10;
    } else if (key === "careers") {
      const careers = _sanitizeOwnCareers(incoming[key]);
      if (careers) out[key] = careers;
    } else {
      const text = _boundedText(incoming[key], key === "address" ? 300 : 160);
      if (text !== null) out[key] = text;
    }
  }
  out.updatedAt = new Date().toISOString();
  return out;
}
function _isPrivilegedStateWriter(actor) {
  return !!actor && (actor.role === "admin" || actor.role === "master" || actor.actingAsMaster);
}
function preserveServerOwnedStateForNonAdmin(incoming, stored, actor) {
  if (_isPrivilegedStateWriter(actor)) return incoming;
  const out = { ...incoming };
  // _applyRecordCas()는 POST /save 핸들러에서 이 함수보다 먼저 실행되며(clientData._recordCasVersion
  // === 1일 때), 실제로 수정된 employees 레코드의 _rev를 다음 값으로 올려 candidate._rev에
  // 실어둔다(server.js:_applyRecordCas). 그런데 아래 두 분기(본인 프로필 수정/director의
  // gradeResults 조정)는 저장할 레코드를 stored(=이 요청 시작 시점의 DB 값) 기준으로
  // `{...stored, 허용된 필드만}`로 다시 만들어 candidate를 참조 대신 값만 뽑아 쓰므로,
  // candidate._rev를 명시적으로 옮기지 않으면 CAS가 방금 계산한 값이 조용히 버려지고 저장된
  // _rev는 stored._rev(옛 값)에 영원히 머문다 — 그러면 이후 요청들이 여전히 그 옛 rev로
  // CAS를 통과해, 두 director가 같은 팀원의 등급을 거의 동시에 조정할 때 두 번째 저장이
  // 409 없이 첫 번째 저장을 조용히 덮어쓴다(2026-08-27 감사에서 실측 재현된 lost-update —
  // CAS가 막으려던 바로 그 문제가 이 함수를 통과하는 경로에서만 무력화돼 있었다).
  // CAS 자체가 이번 요청에서 실행되지 않았다면(레거시 클라이언트, _recordCasVersion !== 1)
  // candidate._rev는 CAS 검증을 전혀 거치지 않은 클라이언트 원본 값이라 신뢰할 수 없으므로
  // 이 게이트로 좁혀 그 경우엔 절대 채택하지 않는다(employees는 회사별 모듈 on/off 대상이
  // 아니므로 _disabledBlobFields로 인한 추가 예외를 고려할 필요가 없다).
  const casApplied = Number(incoming?._recordCasVersion) === 1;
  const incomingEmployees = new Map((Array.isArray(incoming?.employees) ? incoming.employees : [])
    .filter(e => e && e.id != null)
    .map(e => [String(e.id), e]));
  out.employees = (stored?.employees || []).map(emp => {
    const candidate = incomingEmployees.get(String(emp.id));
    if (!candidate) return emp;
    if (String(emp.id) === String(actor?.empId)) {
      const merged = _mergeOwnProfile(emp, candidate);
      if (casApplied && candidate._rev != null) merged._rev = candidate._rev;
      return merged;
    }
    // 타인 레코드에 대해 정당하게 존재하는 유일한 non-admin 쓰기 경로는 director의 KPI/
    // 다면평가 최종 등급 조정(adjustKpiGrade()/resolveTie(), gradeResults 필드)이다 — 그
    // 권한 판정(role===director && 같은 dept)은 _persistDataLocked의 _sanitizeEmployeeRecord가
    // 이미 하므로(role/salary/birth/address와 동일한 원칙), 여기서는 그 필드"만" 통과시켜
    // 넘기고 나머지 필드는 전부 저장본을 지킨다. 이 예외가 없으면 director의 정상적인
    // 등급 조정이 이 함수에 의해 항상 조용히 되돌려진다(실측 확인된 회귀 — 이 함수가
    // 다른 세션에서 처음 추가됐을 때 이 케이스를 놓쳤었다).
    if (!("gradeResults" in candidate)) return emp;
    const rebuilt = { ...emp, gradeResults: candidate.gradeResults, updatedAt: candidate.updatedAt || emp.updatedAt };
    if (casApplied && candidate._rev != null) rebuilt._rev = candidate._rev;
    return rebuilt;
  });
  // Settings, role policy 등은 전사 공유 상태라 non-admin이 보낸(필터링으로 일부만 보이는)
  // 사본으로 통째로 덮어쓰면 안 된다 — 항상 저장본을 지킨다.
  //
  // recordTombstones/roomReservationTombstones는 예외다. 이 둘은 "정책"이 아니라 각
  // 클라이언트가 자기 삭제 행위를 알리는 델타(append-only 로그, {필드:[{id,ts}]})라서,
  // 저장본으로 통째로 되돌리면 이 저장 요청 자체에 실린 삭제가 사라진다 — 실측 확인된
  // 회귀: member가 deleteKpi()로 자기 KPI 목표를 삭제해도(응답은 ok:true) 서버에는 전혀
  // 반영되지 않고 재조회하면 그대로 되살아나 있었다(_mergeProtectedField()/Postgres
  // deadIds 계산이 이 필드를 그대로 신뢰하기 때문). smartMerge()가 이미 쓰는
  // mergeRecordTombstones()/mergeTombstones()(id별 최신 ts만 유지하는 안전한 합집합)로
  // 병합해, 다른 세션이 만든 삭제 기록을 지우지 않으면서도 이번 요청의 삭제는 반영되게 한다.
  for (const key of SINGLETON_FIELDS) {
    if (key === "recordTombstones") {
      out.recordTombstones = mergeRecordTombstones(stored?.recordTombstones, incoming.recordTombstones);
    } else if (key === "roomReservationTombstones") {
      out.roomReservationTombstones = mergeTombstones(stored?.roomReservationTombstones, incoming.roomReservationTombstones);
    } else if (key === "evaluatorConfig") {
      // Epic B 항목 #9: evaluatorConfig(다면평가 평가자 지정 기준, {targetId:{...}})도 다른
      // SINGLETON_FIELDS처럼 non-admin 전체 되돌림 대상이었다 — 그래서 director/leader의
      // 자기 하위조직원 평가자 조정 자기서비스가 구조적으로 불가능했다(막혀있던 것이지
      // 뚫려있던 것이 아니다). _canManageCompSessionTarget과 동일한 조직단위 기준으로,
      // 키(targetId) 단위로만 허용한다 — 권한 밖 키는 항상 저장본을 유지.
      out.evaluatorConfig = _mergeEvaluatorConfigForActor(incoming.evaluatorConfig, stored?.evaluatorConfig, actor, stored?.employees);
    } else if (Object.prototype.hasOwnProperty.call(stored || {}, key)) {
      out[key] = stored[key];
    } else {
      delete out[key];
    }
  }
  return out;
}
function _mergeEvaluatorConfigForActor(incoming, stored, actor, employeesList) {
  const storedCfg = (stored && typeof stored === "object") ? stored : {};
  if (!actor || (actor.role !== "director" && actor.role !== "leader") || !_menuPermsAllow("comp-eval", actor)) return storedCfg;
  const incomingCfg = (incoming && typeof incoming === "object") ? incoming : {};
  const list = employeesList || [];
  const actorEmp = list.find(e => String(e.id) === String(actor.empId));
  if (!actorEmp) return storedCfg;
  const out = { ...storedCfg };
  for (const targetId of Object.keys(incomingCfg)) {
    const targetEmp = list.find(e => String(e.id) === String(targetId));
    if (_canManageCompSessionTarget(actor, actorEmp, targetEmp)) out[targetId] = incomingCfg[targetId];
  }
  return out;
}
// Single employee record (e.g. an employee_history row's `data` column) — strip its own pw
// and 2FA secret fields, neither of which the client should ever receive back.
function omitPw(emp) {
  if (!emp || typeof emp !== "object") return emp;
  const { pw, twoFactorSecret, ...rest } = emp;
  return rest;
}

// The client-trusted "full state blob" model (see docs/API_CONTRACT.md §1.2) means every
// authenticated user's GET /data — and the equivalent data returned by POST /save's merge
// response and snapshot restore — otherwise returns every OTHER employee's sensitive
// records verbatim, regardless of role. stripPwField() already keeps password hashes out
// of the wire; this does the same for the fields below, using the PAGE_ROLES/client-side
// visibility rules already enforced in public/index.html as the source of truth for who
// legitimately needs broad access:
//   - payslips: only "payroll-mgmt" (admin-only) manages other people's payslips, so
//     every other role sees just their own.
//   - yearEndSettlements(연말정산 결과): payslips와 동일한 민감도·동일한 admin-only
//     관리 화면("yearend-settlement") 패턴이라 동일하게 본인 것만 노출한다.
//   - kpiEntries: "first-eval"/"second-eval"/"grade-view"/"eval-progress" all exclude
//     "member" (leader/director/admin need broad access to run evaluations; member does
//     not), so member is narrowed to their own entries while other roles are untouched.
//   - lowPerfData(저성과자 관리): 대상자 본인에게도 비공개인 자료(기록 자체에 "본인에게
//     비공개" 문구가 들어있음, client의 _canViewLowPerformer()는 admin이거나
//     settings.lowPerformerViewers에 등록된 직원만 true) — 그 외 전원은 전체를 빈 배열로.
//   - coreTalentPool(핵심인재 풀): "core-talent" 관리 화면은 admin 전용, 비밀리에 검토되는
//     승진 후보 정보라 admin이 아니면 본인 항목만 남긴다(talent-dev 페이지가 "내가
//     선정되었는지"만 확인하면 되므로 본인 레코드는 유지해도 안전).
//   - compResponses(다면평가 응답): 평가 대상자가 evaluatorId+자유텍스트(strengths/
//     improvements/answers)를 보고 "누가 이 코멘트를 썼는지" 알 수 있어 평가 익명성이
//     깨졌다(실측 확인) — admin 또는 본인이 제출한(evaluatorId===본인) 레코드는 원본 그대로,
//     그 외(본인이 평가 대상인 레코드 포함)는 제출 여부 확인용 필드(id/sessionId/
//     evaluatorId/submittedAt)만 남기고 코멘트·점수 내용은 제거한다.
//   - welfarePoints(복지포인트 사용내역): desc 필드에 사용목적(의료비 등)이 그대로 들어가
//     동료가 볼 수 있었다 — admin이거나 settings.welfarePointsViewers에 등록된 직원이
//     아니면 본인 것만 남긴다(_canViewWelfareAll()과 동일 기준).
//   - payrollAdjustments(급여 조정/인센티브/경조사비 금액): payslips와 동급 민감도 —
//     admin 아니면 본인 것만.
//   - gradeAdjustHistory(평가등급 조정 이력, 사유 포함): "comp-grade-view" 화면이 admin
//     전용이라 admin 아니면 본인 것만.
//   - certRequests(증명서 발급 신청, 사유에 "대출용" 등 개인 재무상황이 드러남): 승인/반려가
//     client의 approveCertRequest()에서 admin 전용으로 하드코딩돼 있어 admin 아니면 본인 것만.
//   - changeRequests(KPI 수정요청): kpiEntries와 동일한 코멘트를 담고 있어 kpiEntries와 동일한
//     기준(member만 본인 것으로 제한, leader/director/admin은 평가 운영을 위해 그대로 유지).
//   - attendanceRecords(근태): "hr-attendance" 화면이 admin/director 전용(leader 제외)이라
//     admin·director 아니면(leader 포함) 본인 것만.
//   - scheduleEvents(개인 일정): scope==="personal"인 항목만 작성자 본인에게만 남기고, team/
//     dept/company scope는 원래 공개가 의도이므로 그대로 둔다.
//   - compGradeResults(다면평가 최종등급/점수, {empId:{year:{...}}} 형태의 nested 싱글톤):
//     admin 아니면 본인 키만 남긴다.
//   - approvalDocs(전자결재): 결재선(상신자/결재자/참조자/수신자) 밖의 사람에게는 원래도
//     노출되면 안 되는 설계인데(병가 사유 등 인사 문서가 섞여 있음) 서버가 전량 반환했다 —
//     client의 결재함 화면들이 실제로 쓰는 가시성 규칙(authorId/approvers[].empId/
//     _refsToVisibleEmpIds(receivers)/_refsToVisibleEmpIds(cc))을 그대로 서버에 재현한다.
// No-op when `auth` is absent (e.g. bootstrap-exempt paths never reach here with real data).
// asOf: 문서 기준일(상신일). 부서/팀 그룹 참조는 조회 시점 소속으로 매번 다시 계산되므로,
// 그대로 두면 오늘 입사한 사람이 입사 전 그 부서 앞 문서까지 전부 열람할 수 있다.
// 클라이언트(_refToEmpIds)와 동일한 기준으로 문서 기준일 이후 입사자를 제외한다.
function _refToEmpIdsServer(ref, employees, asOf) {
  if (typeof ref === "number") return [ref];
  if (typeof ref !== "string") return [];
  if (/^\d+$/.test(ref)) return [Number(ref)];
  if (ref.startsWith("emp:")) return [Number(ref.slice(4))];
  const joinedBy = e => !asOf || !e.hire || String(e.hire).slice(0, 10) <= String(asOf).slice(0, 10);
  if (ref.startsWith("dept:")) { const d = ref.slice(5); return employees.filter(e => e.active && e.dept === d && joinedBy(e)).map(e => e.id); }
  if (ref.startsWith("team:")) { const [d, t] = ref.slice(5).split("::"); return employees.filter(e => e.active && e.dept === d && e.team === t && joinedBy(e)).map(e => e.id); }
  return [];
}
function _refsToVisibleEmpIdsServer(refs, employees, asOf) {
  const direct = [], group = [];
  (refs || []).forEach(ref => {
    const isGroup = typeof ref === "string" && (ref.startsWith("dept:") || ref.startsWith("team:"));
    (isGroup ? group : direct).push(..._refToEmpIdsServer(ref, employees, isGroup ? asOf : undefined));
  });
  const directSet = new Set(direct);
  const visibleGroup = group.filter(id => {
    if (directSet.has(id)) return true;
    const e = employees.find(e => e.id === id);
    return !(e && e.hideGroupApproval);
  });
  return [...new Set([...direct, ...visibleGroup])];
}
function filterDataForRole(data, auth) {
  if (!data || !auth) return data;
  const out = { ...data };
  const settings = out.settings || {};
  const myId = String(auth.empId);
  // Aggregate seats before filtering employee identities; never trust client counts.
  if (Array.isArray(out.trainingCourses)) {
    const counts = countsByCourse(data.trainingEnrollments);
    out.trainingCourses = out.trainingCourses.map(c => ({ ...c,
      enrollmentCounts: counts.get(String(c.id)) || { applied: 0, waitlisted: 0, completed: 0 } }));
  }
  if (!canReadTraining(auth)) {
    out.trainingCourses = [];
    out.trainingEnrollments = [];
  }
  // 직접 신청 과정의 설문 응답에는 직원별 의견이 포함된다. 관리 화면은 admin 전용이므로
  // 일반 직원에게는 본인의 신청·이수·설문만 제공한다.
  if (!canManageTraining(auth) && Array.isArray(out.trainingEnrollments)) {
    out.trainingEnrollments = out.trainingEnrollments.filter(e => e && String(e.empId) === myId);
  }
  // 근로계약은 본인 계약 중 발송된 것(작성중 제외)만 보인다. 관리자는 전체.
  // 퇴직 면담은 관리자만 본다(퇴직 사유·불만 등 민감 기록).
  if (auth.role !== "admin" && Array.isArray(out.exitInterviews)) out.exitInterviews = [];
  // 연차 촉진 안내 발송 기록은 관리자만 본다(서버가 직접 쓰는 기록, 클라이언트는 쓰지 않는다).
  if (auth.role !== "admin" && Array.isArray(out.leavePromotionNotices)) out.leavePromotionNotices = [];
  if (auth.role !== "admin" && Array.isArray(out.laborContracts)) {
    out.laborContracts = out.laborContracts.filter(c => c && String(c.empId) === myId && c.status !== "draft");
  }
  if (auth.role !== "admin" && Array.isArray(out.payslips)) {
    out.payslips = out.payslips.filter(p => p && String(p.empId) === myId);
  }
  // yearEndSettlements(연말정산 결과): payslips와 동급 민감도(연간 급여·세액 요약) —
  // "yearend-settlement" 화면은 admin이 전 직원을 관리하고 그 외 역할은 본인 것만 조회.
  if (auth.role !== "admin" && Array.isArray(out.yearEndSettlements)) {
    out.yearEndSettlements = out.yearEndSettlements.filter(s => s && String(s.empId) === myId);
  }
  // Epic B #1(2026-10) — settings.kpiApprovalStages는 role과 무관하게 특정 직원 1명
  // (kind:"specific_employee", 예: "인사팀 검토자")을 승인자로 지정할 수 있는데, 그
  // 지정된 사람이 role:"member"면 아래 필터에 그대로 걸려 자기가 승인해야 할 남의
  // KPI 레코드 자체를 영원히 볼 수 없게 된다(승인 UI에 도달할 방법이 없음) — 그런
  // 지정을 받은 member는 leader/director와 동일하게 필터 대상에서 제외한다.
  const amSpecificKpiApprover = Array.isArray(settings.kpiApprovalStages) &&
    settings.kpiApprovalStages.some(s => s && s.kind === "specific_employee" && String(s.approverEmpId) === myId);
  if (auth.role === "member" && !amSpecificKpiApprover && Array.isArray(out.kpiEntries)) {
    out.kpiEntries = out.kpiEntries.filter(k => k && String(k.userId) === myId);
  }
  // 가감점(상벌점, Epic C — HR마인드 벤치마킹): kpiEntries와 동일한 이유로 leader/director는
  // 자기 팀/부서 구성원의 점수를 정확히 계산(calcEmpFinalScore/calcCompGradesForAll이 raw
  // score에 그대로 더함)하려면 전체를 봐야 한다 — gradeAdjustHistory(순수 감사 로그, 계산에
  // 쓰이지 않음)와 달리 본인만으로 필터링하면 director/leader 화면의 등급·순위 계산이 조용히
  // 틀어진다. member만 본인 레코드로 제한.
  if (auth.role === "member" && Array.isArray(out.scoreAdjustments)) {
    out.scoreAdjustments = out.scoreAdjustments.filter(a => a && String(a.empId) === myId);
  }
  // OKR(Epic C): 본인 목표는 항상, 승인된 "company" 범위 목표는 전사 공개(OKR 보드), 그 외는
  // 직속 매니저(leader→같은 dept+team의 member, director→같은 dept의 member/leader)만 검토를
  // 위해 전체를 본다 — kpiEntries의 승인권자 범위 판정과 동일한 조직단위 기준.
  if (auth.role !== "admin" && Array.isArray(out.okrObjectives)) {
    const emps = Array.isArray(out.employees) ? out.employees : [];
    const myEmp = emps.find(e => String(e.id) === myId);
    out.okrObjectives = out.okrObjectives.filter(o => {
      if (!o) return false;
      if (String(o.ownerId) === myId) return true;
      if (o.scope === "company" && o.status === "approved") return true;
      if (!myEmp) return false;
      const ownerEmp = emps.find(e => String(e.id) === String(o.ownerId));
      if (!ownerEmp) return false;
      if (auth.role === "leader") return ownerEmp.role === "member" && ownerEmp.dept === myEmp.dept && ownerEmp.team === myEmp.team;
      if (auth.role === "director") return (ownerEmp.role === "member" || ownerEmp.role === "leader") && ownerEmp.dept === myEmp.dept;
      return false;
    });
  }
  const canViewLowPerf = auth.role === "admin" ||
    (settings.lowPerformerViewers || []).map(String).includes(myId);
  if (!canViewLowPerf && Array.isArray(out.lowPerfData)) {
    out.lowPerfData = [];
  }
  if (auth.role !== "admin" && Array.isArray(out.coreTalentPool)) {
    // 이 필터가 "본인 레코드만"으로 도입된 뒤(2026-07-20), 클라이언트의
    // _canViewTalentDev()가 원래 의도한 "director는 자기 사업부에 선정자가 있으면
    // talent-dev 페이지 접근 가능" 로직이 조용히 무력화돼 있었다 — director가 받는
    // coreTalentPool이 항상 본인 레코드만(대개 0건)이라 selectedDepts가 절대 채워지지
    // 않았기 때문. director는 자기 부서 소속 선정자까지, talentDevViewers 지정
    // 담당자는(쓰기 게이팅과 동일하게) 전체를 볼 수 있게 복원한다.
    const employees = Array.isArray(out.employees) ? out.employees : [];
    const isTalentDevViewer = (settings.talentDevViewers || []).map(String).includes(myId);
    if (!isTalentDevViewer) {
      const myDept = auth.role === "director" ? employees.find(e => String(e.id) === myId)?.dept : null;
      out.coreTalentPool = out.coreTalentPool.filter(p => {
        if (!p) return false;
        if (String(p.empId) === myId) return true;
        if (!myDept) return false;
        const e = employees.find(e => e.id === p.empId);
        return !!(e && e.dept === myDept);
      });
    }
  }
  // 승계계획에는 핵심직무 현직자의 이탈위험·영향도와 비공개 후보 순위가 포함된다.
  // 화면이 관리자 전용인 것과 동일하게 서버 응답에서도 비관리자에게는 전량 숨긴다.
  if (auth.role !== "admin" && Array.isArray(out.successionPlans)) {
    out.successionPlans = [];
  }
  // 직무별 요구역량과 개인별 검증 수준은 인사 의사결정용 제한정보다. 현재 화면이
  // 관리자 전용이므로 API 직접 조회에서도 동일하게 비관리자에게 노출하지 않는다.
  if (auth.role !== "admin") {
    if (Array.isArray(out.employmentRecords)) out.employmentRecords = [];
    if (Array.isArray(out.learningCourses)) {
      out.learningCourses = out.learningCourses.filter(c => c && c.status === "active").map(c => {
        // 신청자는 결재 전에 교육비를 확인해야 한다. 공개 과정의 비용은 신청·예산 검토용
        // 정보로 제공하되, 계약조건 등이 적힌 관리자 내부 메모는 응답에서 제거한다.
        const { internalNote, ...safe } = c;
        return safe;
      });
    }
    if (Array.isArray(out.learningAssignments)) {
      out.learningAssignments = out.learningAssignments.filter(a => a && String(a.empId) === myId);
    }
    if (Array.isArray(out.jobSkillProfiles)) out.jobSkillProfiles = [];
    if (Array.isArray(out.employeeSkillProfiles)) out.employeeSkillProfiles = [];
    if (Array.isArray(out.workforceScenarios)) out.workforceScenarios = [];
    if (Array.isArray(out.workforcePositions)) out.workforcePositions = [];
    if (Array.isArray(out.positionRequests)) {
      out.positionRequests = out.positionRequests.filter(r => r && String(r.requestedBy) === myId);
    }
  }
  if (auth.role !== "admin" && Array.isArray(out.compResponses)) {
    out.compResponses = out.compResponses.map(r => {
      if (!r) return r;
      if (String(r.evaluatorId) === myId) return r;
      const { answers, collab, strengths, improvements, ...safe } = r;
      return safe;
    });
  }
  const canViewWelfareAll = auth.role === "admin" ||
    (settings.welfarePointsViewers || []).map(String).includes(myId);
  if (!canViewWelfareAll && Array.isArray(out.welfarePoints)) {
    out.welfarePoints = out.welfarePoints.filter(w => w && String(w.empId) === myId);
  }
  if (auth.role !== "admin" && Array.isArray(out.payrollAdjustments)) {
    out.payrollAdjustments = out.payrollAdjustments.filter(a => a && String(a.empId) === myId);
  }
  if (auth.role !== "admin" && Array.isArray(out.gradeAdjustHistory)) {
    out.gradeAdjustHistory = out.gradeAdjustHistory.filter(a => a && String(a.empId) === myId);
  }
  if (auth.role !== "admin" && Array.isArray(out.certRequests)) {
    out.certRequests = out.certRequests.filter(c => c && String(c.empId) === myId);
  }
  if (auth.role === "member" && Array.isArray(out.changeRequests)) {
    out.changeRequests = out.changeRequests.filter(c => c && String(c.reqUserId) === myId);
  }
  if (auth.role !== "admin" && auth.role !== "director" && Array.isArray(out.attendanceRecords)) {
    out.attendanceRecords = out.attendanceRecords.filter(r => r && String(r.empId) === myId);
  }
  if (auth.role !== "admin" && Array.isArray(out.scheduleEvents)) {
    out.scheduleEvents = out.scheduleEvents.filter(s => !s || s.scope !== "personal" || String(s.authorId) === myId);
  }
  // 개인 할일은 직급과 무관하게 소유자에게만, 업무보고는 작성자와 실제 조직 관리 범위에만
  // 제공한다. 화면 숨김에 의존하면 /data 직접 호출로 동료의 메모·애로사항이 노출된다.
  if (Array.isArray(out.personalTasks)) {
    out.personalTasks = out.personalTasks.filter(t => t && String(t.ownerId) === myId);
  }
  if (Array.isArray(out.workReports)) {
    const employees = Array.isArray(out.employees) ? out.employees : [];
    const me = employees.find(e => String(e && e.id) === myId);
    out.workReports = out.workReports.filter(r => {
      if (!r) return false;
      if (String(r.authorId) === myId || auth.role === "admin") return true;
      if (!me || (auth.role !== "director" && auth.role !== "leader")) return false;
      if (auth.role === "director") return r.dept === me.dept;
      return r.dept === me.dept && r.team === me.team;
    });
  }
  // 직원 몰입도 펄스 응답은 관리자에게도 개인 원본을 제공하지 않는다. 리더별 조직
  // 범위를 서버에서 먼저 좁힌 뒤 최소 3명 이상일 때만 익명 통계를 생성해, 브라우저의
  // 개발자 도구나 /data 직접 호출로 응답자·소수 의견을 역추적하는 것을 막는다.
  if (Array.isArray(out.engagementResponses)) {
    const employees = Array.isArray(out.employees) ? out.employees : [];
    const myEmp = employees.find(e => String(e?.id) === myId) || null;
    const source = out.engagementResponses.filter(r => {
      if (!r) return false;
      if (auth.role === "admin") return true;
      const owner = employees.find(e => String(e?.id) === String(r.empId));
      if (!owner || !myEmp) return String(r.empId) === myId;
      if (auth.role === "director") return owner.dept === myEmp.dept;
      if (auth.role === "leader") return owner.dept === myEmp.dept && owner.team === myEmp.team;
      return String(r.empId) === myId;
    });
    const summaries = {};
    for (const survey of (Array.isArray(out.engagementSurveys) ? out.engagementSurveys : [])) {
      const rows = source.filter(r => String(r.surveyId) === String(survey.id));
      const thresholdMet = rows.length >= 3;
      const driverTotals = {}, driverCounts = {};
      if (thresholdMet) rows.forEach(r => Object.entries(r.scores || {}).forEach(([driver, value]) => {
        const n = Number(value); if (!Number.isFinite(n)) return;
        driverTotals[driver] = (driverTotals[driver] || 0) + n;
        driverCounts[driver] = (driverCounts[driver] || 0) + 1;
      }));
      const driverAverages = {};
      if (thresholdMet) Object.keys(driverTotals).forEach(k => { driverAverages[k] = Math.round(driverTotals[k] / driverCounts[k] * 10) / 10; });
      summaries[survey.id] = {
        responseCount: rows.length,
        threshold: 3,
        thresholdMet,
        driverAverages,
        comments: thresholdMet ? rows.map(r => String(r.comment || "").trim()).filter(Boolean).slice(0, 100) : [],
      };
    }
    out.engagementPulseSummary = summaries;
    // 각 사용자는 제출 여부·수정만을 위해 본인 레코드만 받는다. 관리자도 예외가 아니다.
    out.engagementResponses = out.engagementResponses.filter(r => r && String(r.empId) === myId);
  }
  if (Array.isArray(out.engagementActions)) {
    const employees = Array.isArray(out.employees) ? out.employees : [];
    const myEmp = employees.find(e => String(e?.id) === myId) || null;
    out.engagementActions = out.engagementActions.filter(action => {
      if (!action) return false;
      if (auth.role === "admin" || action.scope === "company") return true;
      if (!myEmp) return String(action.ownerId) === myId;
      if (action.scope === "dept") return action.dept === myEmp.dept;
      if (action.scope === "team") return action.dept === myEmp.dept && action.team === myEmp.team;
      return String(action.ownerId) === myId;
    });
  }
  // 아래 필드들은 화면(클라이언트) 단에서는 이미 "본인 것만"/"관리자·director(dept)·leader(dept+team)만"
  // 으로 좁혀서 보여주고 있었지만(개별 화면 코드로 확인), GET /data 자체에는 이 좁히기가 없어
  // 로그인만 되어 있으면 브라우저 devtools로 회사 전체 데이터를 그대로 볼 수 있었다 — 이미 이
  // 함수가 payslips/attendanceRecords 등에 적용해온 것과 동일한 클래스의 누락. 클라이언트가 실제로
  // 쓰는 스코프 규칙(각 화면의 dept/team 필터)을 그대로 서버에 재현한다.
  {
    const employees = Array.isArray(out.employees) ? out.employees : [];
    const myEmp = employees.find(e => String(e.id) === myId) || null;
    // director는 같은 dept, leader는 같은 dept+team 소속 레코드까지 허용(각 화면의
    // "director→dept, leader→dept+team" 스코핑과 동일 — hr-mandatory-training/
    // hr-leave-mgmt/overtime-req 승인 화면이 실제로 이 기준을 쓴다).
    function _deptTeamVisible(rec, empField) {
      if (auth.role === "admin") return true;
      if (rec && String(rec[empField]) === myId) return true;
      if (auth.role !== "director" && auth.role !== "leader") return false;
      if (!myEmp) return false;
      const owner = employees.find(e => rec && String(e.id) === String(rec[empField]));
      if (!owner) return false;
      if (auth.role === "director") return owner.dept === myEmp.dept;
      return owner.dept === myEmp.dept && owner.team === myEmp.team;
    }
    if (Array.isArray(out.expenseClaims)) {
      // expense-admin 화면·승인(_APPROVAL_GATED_FIELDS.expenseClaims)이 admin 전용이라
      // director/leader에게 팀 범위를 열어줄 필요가 없다 — 자기 것만.
      out.expenseClaims = out.expenseClaims.filter(r => auth.role === "admin" || (r && String(r.empId) === myId));
    }
    if (Array.isArray(out.overtimeRequests)) {
      out.overtimeRequests = out.overtimeRequests.filter(r => _deptTeamVisible(r, "empId"));
    }
    if (Array.isArray(out.mandatoryTraining)) {
      out.mandatoryTraining = out.mandatoryTraining.filter(r => _deptTeamVisible(r, "empId"));
    }
    if (Array.isArray(out.leaveUsagePlans)) {
      out.leaveUsagePlans = out.leaveUsagePlans.filter(r => _deptTeamVisible(r, "empId"));
    }
    if (Array.isArray(out.healthCheckupLog)) {
      // welfare-settings(종합검진 완료처리)가 admin 전용이라 자기 것만.
      out.healthCheckupLog = out.healthCheckupLog.filter(r => auth.role === "admin" || (r && String(r.empId) === myId));
    }
    if (Array.isArray(out.certLog)) {
      // 증명서 발급대장(_renderCertLogSection)이 admin 전용이라 자기 것만.
      out.certLog = out.certLog.filter(r => auth.role === "admin" || (r && String(r.empId) === myId));
    }
    if (auth.role !== "admin" && Array.isArray(out.onboardingFlows)) {
      // "온보딩/오프보딩"(onboarding) 화면 자체가 PAGE_ROLES상 admin 전용, 본인 열람 UI 없음.
      out.onboardingFlows = [];
    }
    if (auth.role !== "admin" && Array.isArray(out.tieNotifications)) {
      // director는 자기 사업부(dept) 소속 동점자 처리만(renderApprovals의 기존 필터와 동일).
      out.tieNotifications = auth.role === "director" && myEmp
        ? out.tieNotifications.filter(t => t && t.dept === myEmp.dept)
        : [];
    }
    if (Array.isArray(out.orgChartHistory)) {
      // 조직 변경이력은 admin 또는 settings.orgHistoryViewers에 등록된 인원만(_canViewOrgHistory와 동일).
      const canView = auth.role === "admin" ||
        (settings.orgHistoryViewers || []).map(String).includes(myId);
      if (!canView) out.orgChartHistory = [];
    }
  }
  if (auth.role !== "admin" && out.compGradeResults && typeof out.compGradeResults === "object") {
    out.compGradeResults = Object.prototype.hasOwnProperty.call(out.compGradeResults, myId)
      ? { [myId]: out.compGradeResults[myId] } : {};
  }
  if (auth.role !== "admin" && Array.isArray(out.approvalDocs)) {
    const employees = Array.isArray(out.employees) ? out.employees : [];
    out.approvalDocs = out.approvalDocs.filter(d => {
      if (!d) return false;
      if (String(d.authorId) === myId) return true;
      if (Array.isArray(d.approvers) && d.approvers.some(a => a && String(a.empId) === myId)) return true;
      const _asOf = d.submittedAt || d.createdAt;
      if (_refsToVisibleEmpIdsServer(d.receivers, employees, _asOf).map(String).includes(myId)) return true;
      if (_refsToVisibleEmpIdsServer(d.cc, employees, _asOf).map(String).includes(myId)) return true;
      return false;
    });
  }
  // employees 자체는 이전에 좁혀지지 않아 로그인 사용자라면 누구나 회사 전체의 민감
  // 개인정보를 받았다. 업무상 필요한 최소 범위만 역할·조직 단위로 남긴다.
  if (auth.role !== "admin" && Array.isArray(out.employees)) {
    const employees = out.employees;
    const myEmp = employees.find(e => String(e?.id) === myId) || null;
    const canSeeBroadPersonal = auth.role === "leader" || auth.role === "director";
    out.employees = employees.map(e => {
      if (!e) return e;
      const isSelf = String(e.id) === myId;
      const sameDept = myEmp && e.dept === myEmp.dept;
      const sameDeptTeam = sameDept && e.team === myEmp.team;
      const canSeeSalary = isSelf ||
        (auth.role === "director" && sameDept) ||
        (auth.role === "leader" && sameDeptTeam);
      const canSeeBirth = isSelf || canSeeBroadPersonal;
      const canSeeAddress = isSelf;
      if (canSeeSalary && canSeeBirth && canSeeAddress) return e;
      const copy = { ...e };
      if (!canSeeSalary) delete copy.salary;
      if (!canSeeBirth) delete copy.birth;
      if (!canSeeAddress) delete copy.address;
      return copy;
    });
  }
  if (auth.role !== "admin") {
    out._singletonRevisions = {};
    // 삭제 표식에는 이미 삭제된 자료의 ID가 남아 있다. 행 본문을 권한별로 숨긴
    // 뒤에도 이 맵을 그대로 내리면 다른 직원의 급여/평가/인사 ID가 노출된다.
    // 비관리자 클라이언트는 전체 서버 스냅샷으로 삭제를 수렴하므로 이 전역 표식은 불필요하다.
    out.recordTombstones = {};
    out.roomReservationTombstones = [];
  }
  // integrationSettings.webhooks[].url은 비밀값(Slack Incoming Webhook URL 등, 아는 사람은
  // 누구나 그 채널에 영구히 직접 게시 가능)이다. "연동 설정"(integrations) 화면은 admin
  // 전용인데 이 필드는 지금까지 role과 무관하게 전체가 그대로 노출돼 있었다 — 웹훅 발송
  // 자체는 POST /api/integrations/webhooks/dispatch로 서버가 대신 수행하므로(위 라우트
  // 참고) non-admin 클라이언트는 더 이상 이 URL을 알 필요가 없다. calendar 설정(민감정보
  // 없음, 두 개의 불린 값)만 남기고 webhooks는 완전히 제거한다.
  if (auth.role !== "admin" && out.integrationSettings && typeof out.integrationSettings === "object") {
    out.integrationSettings = { calendar: out.integrationSettings.calendar };
  }
  if (auth.menuPerms?.integrations === false) {
    out.integrationSettings = { calendar: out.integrationSettings?.calendar };
    out.integrationLogs = [];
  }
  if (Array.isArray(out.integrationLogs)) out.integrationLogs = [...out.integrationLogs]
    .sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || ""))).slice(0, 50);
  // 회사 단위 모듈 on/off(마스터 콘솔) — 이 함수의 나머지는 전부 "같은 회사 안에서 role별로
  // 얼마나 보이는지"를 다루는데, 이 한 줄만 "이 회사가 그 모듈 자체를 아예 껐는지"를 본다.
  // _hideDisabledFeatureFields() 정의부 주석 참고 — admin 포함 예외 없이 적용된다.
  return _hideDisabledFeatureFields(out, auth.companyFeatures);
}

// 회계 수금/지급은 PostgreSQL 모드에서 app_collections(acctPayments)에 저장돼 /data의
// full-state에도 포함된다. 회계 전용 GET만 막아도 이 배열을 그대로 두면 메뉴 권한을
// /data로 우회할 수 있으므로, full-state 응답에도 같은 최소 차단을 적용한다.
function filterDataForMenuPermissions(data, menuPerms) {
  if (!data || !menuPerms || typeof menuPerms !== "object") return data;
  const out = { ...data };
  const hiddenTombstoneFields = [];
  if (menuPerms["employment-records"] === false) {
    if (Array.isArray(out.employmentRecords)) out.employmentRecords = [];
    hiddenTombstoneFields.push("employmentRecords");
  }
  if (menuPerms["learning-center"] === false) {
    if (Array.isArray(out.learningCourses)) out.learningCourses = [];
    if (Array.isArray(out.learningAssignments)) out.learningAssignments = [];
    hiddenTombstoneFields.push("learningCourses", "learningAssignments");
  }
  if (menuPerms["training-courses"] === false && menuPerms["training-admin"] === false) {
    if (Array.isArray(out.trainingCourses)) out.trainingCourses = [];
    if (Array.isArray(out.trainingEnrollments)) out.trainingEnrollments = [];
    hiddenTombstoneFields.push("trainingCourses", "trainingEnrollments");
  }
  if (menuPerms["acct-receivables"] === false) {
    if (Array.isArray(out.acctPayments)) out.acctPayments = [];
    hiddenTombstoneFields.push("acctPayments");
  }
  if (hiddenTombstoneFields.length && out.recordTombstones) {
    out.recordTombstones = { ...out.recordTombstones };
    for (const field of hiddenTombstoneFields) delete out.recordTombstones[field];
  }
  return out;
}

// ── TOTP (RFC 6238) 2단계 인증 — 외부 의존성 없이 자체 구현 ────────────────────
const TOTP_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf) {
  let bits = "", out = "";
  for (const byte of buf) bits += byte.toString(2).padStart(8, "0");
  for (let i = 0; i + 5 <= bits.length; i += 5) out += TOTP_ALPHABET[parseInt(bits.substr(i, 5), 2)];
  return out;
}
function base32Decode(str) {
  let bits = "", bytes = [];
  for (const c of String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    const val = TOTP_ALPHABET.indexOf(c);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, "0");
  }
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.substr(i, 8), 2));
  return Buffer.from(bytes);
}
function generateTotpSecret() { return base32Encode(crypto.randomBytes(20)); }
function totpAt(secretBase32, forTimeMs) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(forTimeMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = ((hmac[offset] & 0x7f) << 24 | (hmac[offset + 1] & 0xff) << 16 | (hmac[offset + 2] & 0xff) << 8 | (hmac[offset + 3] & 0xff)) % 1000000;
  return String(code).padStart(6, "0");
}
// ±1 스텝(30초) 오차를 허용해 클라이언트-서버 시계 오차에 대응
function totpVerify(secretBase32, token) {
  if (!/^\d{6}$/.test(String(token || "").trim())) return false;
  const t = String(token).trim();
  for (let w = -1; w <= 1; w++) {
    if (totpAt(secretBase32, Date.now() + w * 30000) === t) return true;
  }
  return false;
}

// The client merges employees by `id` only (smartMerge), so two distinct
// records can legitimately end up sharing the same loginId (e.g. concurrent
// creation in two browser tabs) — that breaks login lookup (Array.find takes
// whichever appears first). We don't auto-rename loginIds (that could lock
// someone out silently); just surface it so an admin can resolve it in the UI.
function warnDuplicateLoginIds(employees) {
  const seen = new Map();
  const duplicates = [];
  for (const e of (employees || [])) {
    if (!e.loginId || e.active === false) continue;
    if (seen.has(e.loginId)) {
      console.warn(`[Integrity] 중복 loginId 감지: "${e.loginId}" (employee ids: ${seen.get(e.loginId)}, ${e.id})`);
      duplicates.push({ loginId: e.loginId, employeeIds: [seen.get(e.loginId), e.id] });
    } else {
      seen.set(e.loginId, e.id);
    }
  }
  return duplicates;
}

// ── In-memory state (SSE / locks only) ───────────────────────────────────────
// 멀티테넌트 전환 전에는 _dataVersion/_lastSaved가 프로세스 전체에 하나뿐인 스칼라였고,
// _locks의 키도 평문("emp:123")이었으며 _sseClients/broadcastSSE는 붙어있는 모든 클라이언트에게
// 무조건 전체 브로드캐스트했다 — 전 배포가 암묵적으로 "회사는 하나"라는 가정 위에 있었다는 뜻.
// 회사가 둘 이상이면 이건 실제 테넌트 간 데이터 유출이 된다(다른 회사의 버전 변화량으로 활동
// 수준이 흘러나가고, 잠금 키가 우연히 겹칠 수 있고, SSE로 다른 회사 사용자명·편집 현황이 그대로
// 노출됨). JSON 파일 모드(자체 호스팅, 항상 단일 회사)는 이 구분이 필요 없으므로 아래 헬퍼들은
// USE_JSON_FILE일 때 전부 하나의 고정 스코프(_GLOBAL_SCOPE)로 수렴해 기존 동작을 그대로 보존한다.
const _GLOBAL_SCOPE = "__global__";
function _scopeKey(companyId) {
  return USE_JSON_FILE ? _GLOBAL_SCOPE : (companyId || _GLOBAL_SCOPE);
}
// companyId(또는 JSON 모드의 _GLOBAL_SCOPE) → { version, lastSaved } 낙관적 동시성 카운터.
// 회사별로 완전히 독립된 버전 계열을 가지므로, 회사 A의 저장이 회사 B의 다음 저장에 "버전이
// 달라졌으니 병합 필요"라는 불필요한(그리고 활동량을 흘리는) 신호를 주지 않는다.
let _versionState = new Map();
function _getVersion(companyId)   { return (_versionState.get(_scopeKey(companyId)) || { version: 0 }).version; }
function _getLastSaved(companyId) { return (_versionState.get(_scopeKey(companyId)) || { lastSaved: null }).lastSaved; }
function _setVersion(companyId, version, lastSaved = null) {
  _versionState.set(_scopeKey(companyId), { version, lastSaved });
}
// _persistDataLocked 안에서 저장이 실제로 커밋된 뒤에만 호출 — 버전을 올리고 lastSaved를 찍는다.
function _bumpVersion(companyId) {
  const key = _scopeKey(companyId);
  const st = { version: (_versionState.get(key) || { version: 0 }).version + 1, lastSaved: new Date().toISOString() };
  _versionState.set(key, st);
  return st;
}
// 잠금 키도 회사별로 완전히 분리한다 — `${_scopeKey(companyId)}:${key}` 형태로 저장하고,
// 클라이언트에는 항상 접두어를 벗긴 원래 키 형태로만 노출한다(_locksForCompany 참고).
let _locks       = {};      // { "companyId:lockKey": { clientId, user, acquiredAt, expiresAt } }
let _sseClients  = {};      // { clientId: { res, user, companyId, connectedAt } }
function _locksForCompany(companyId) {
  const prefix = `${_scopeKey(companyId)}:`;
  const out = {};
  for (const [k, v] of Object.entries(_locks)) {
    if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
  }
  return out;
}
function _onlineCountFor(companyId) {
  // companyId가 없는 호출(비인증 GET /status 등)은 기존 동작(전체 합계)을 그대로 유지한다.
  if (!companyId) return Object.keys(_sseClients).length;
  return Object.values(_sseClients).filter(c => c.companyId === _scopeKey(companyId)).length;
}

// 신규 직원 id는 원래 클라이언트가 로컬 카운터(서버 _idCounter 스냅샷에서 시작해
// 세션 안에서만 ++)로 발급했는데, 이 카운터는 "마지막으로 GET /data 했을 때"의
// 스냅샷일 뿐이라 여러 HR 담당자가 거의 동시에 각자 신규 직원을 등록하면 전부 같은
// 스냅샷에서 출발해 같은 id를 발급하는 경우가 흔했다 — mergeArrayById는 id로만
// 레코드를 구분하므로 서로 다른 신규 입사자 등록이 하나의 id로 충돌해 한 명만
// 남고 나머지는 조용히 사라졌다(실측: 30명 동시 등록 시 27명 유실). 서버가 원자적으로
// 발급하는 이 엔드포인트로 교체해 충돌 가능성을 근본적으로 없앤다.
let _nextEmployeeIdSeq = null;
const EMPLOYEE_ID_SEQ_FILE = () => JSON_FILE.replace(/\.json$/, "-empidseq.json");
async function _getNextEmployeeId() {
  if (USE_JSON_FILE) {
    if (_nextEmployeeIdSeq == null) {
      let fromFile = 0;
      try { fromFile = JSON.parse(fs.readFileSync(EMPLOYEE_ID_SEQ_FILE(), "utf8")).seq || 0; } catch {}
      const fromData = Math.max(0, ...((_fileStore.employees || []).map(e => Number(e.id) || 0)));
      _nextEmployeeIdSeq = Math.max(fromFile, fromData);
    }
    _nextEmployeeIdSeq++;
    // fire-and-forget persist; even if this write is lost to a crash, the next startup
    // re-derives a safe floor from the max existing employee id above.
    fs.promises.writeFile(EMPLOYEE_ID_SEQ_FILE(), JSON.stringify({ seq: _nextEmployeeIdSeq }), "utf8").catch(() => {});
    return _nextEmployeeIdSeq;
  }
  await pool.query(
    "INSERT INTO app_meta (key, value) SELECT 'next_employee_id', (COALESCE(MAX(CASE WHEN id ~ '^[0-9]{1,18}$' THEN id::bigint END), 0) + 1)::text FROM employees ON CONFLICT (key) DO NOTHING"
  );
  // 카운터가 최초 생성된 이후에도, POST /save의 범용 upsert 경로(회사 admin이 기존
  // id를 그대로 들고 있는 직원 배열을 저장하는 정상 흐름 — 백업 복원 등)를 통해 이
  // 카운터를 거치지 않고 그보다 큰 id의 직원이 추가될 수 있다. 그러면 카운터가 실제
  // 데이터보다 뒤처져, 다음 발급 id가 이미 존재하는 id와 충돌해 신규 회사 가입/직원
  // 등록이 500(duplicate key)으로 실패한다(실측 확인 — 클라이언트가 서버 인증 성공
  // 후에도 로컬에 남아있던 잔여 employees 배열을 그대로 저장해버리는 별개의 버그를
  // 조사하던 중 발견, public/index.html doLogin()/submitCompanyRegister() 참고).
  // 매 호출마다 카운터를 "현재 값과 MAX(id)+1 중 더 큰 값"으로 올려 이 드리프트를
  // 스스로 복구한다(절대 낮추지 않음 — 낮추면 오히려 새로운 충돌을 만듦). UPDATE는
  // 행 잠금을 거니 동시 호출끼리도 안전하게 직렬화된다.
  await pool.query(
    "UPDATE app_meta SET value = GREATEST(value::bigint, (SELECT COALESCE(MAX(CASE WHEN id ~ '^[0-9]{1,18}$' THEN id::bigint END),0)+1 FROM employees))::text WHERE key = 'next_employee_id'"
  );
  const { rows } = await pool.query(
    "UPDATE app_meta SET value = (value::bigint + 1)::text WHERE key = 'next_employee_id' RETURNING value"
  );
  return Number(rows[0].value);
}

// ── 저장 요청 직렬화 ──────────────────────────────────────────────────────────
// 두 클라이언트가 거의 동시에 POST /save 하면, 버전 체크→(필요시)병합→실제 저장이
// 서로 인터리빙되면서 나중에 끝난 요청이 먼저 끝난 요청의 변경사항을 통째로 덮어써
// 데이터가 유실되는 문제가 있었다(응답은 ok:true인데 실제로는 반영 안 되는 경우 포함).
// 이 큐로 "버전 체크 → 병합 → persistData" 전체를 하나의 원자적 구간으로 묶어,
// 뒤에 도착한 요청은 앞선 요청이 완전히 끝난 뒤 최신 _dataVersion을 보고 판단하게 한다.
let _saveMutex = Promise.resolve();
function _withSaveLock(fn) {
  const run = _saveMutex.then(fn, fn);
  _saveMutex = run.then(() => {}, () => {});
  return run;
}

// _withSaveLock은 한 Node 프로세스 안에서만 유효하다. Postgres 모드에서 인스턴스를
// 둘 이상 띄우면 각 프로세스가 서로의 메모리 큐·버전을 볼 수 없어 같은 회사의 전체
// 상태 저장이 동시에 진행되고 마지막 요청이 앞선 요청을 덮어쓸 수 있다. 회사별 PG
// advisory lock과 DB의 app_meta 버전을 이용해, 인스턴스 경계를 넘어 같은 저장 구간을
// 직렬화한다. 잠금은 이 함수의 전용 커넥션에만 유지하며 실제 저장은 기존 트랜잭션을
// 그대로 사용하므로 기존 JSON 모드 및 개별 저장 API의 동작에는 영향이 없다.
async function _refreshVersionFromDb(companyId, client) {
  if (USE_JSON_FILE) return;
  const { rows } = await client.query("SELECT value FROM app_meta WHERE key = $1", [`data_version:${_scopeKey(companyId)}`]);
  const value = rows.length ? Number(rows[0].value) : 0;
  _setVersion(companyId, Number.isSafeInteger(value) && value >= 0 ? value : 0);
}
async function _withDistributedSaveLock(companyId, fn) {
  if (USE_JSON_FILE) return fn();
  const client = await pool.connect();
  let locked = false;
  try {
    // 무한 대기 대신 15초 후 재시도를 안내한다. 정상적인 자동저장은 대개 수 초 안에
    // 끝나므로, 네트워크가 끊긴 오래된 작업이 모든 후속 저장을 막는 일을 피한다.
    await client.query("SET lock_timeout = '15s'");
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [`full-state-save:${_scopeKey(companyId)}`]);
    locked = true;
    await _refreshVersionFromDb(companyId, client);
    return await fn(client);
  } catch (e) {
    if (e && e.code === "55P03") {
      throw httpError(409, "SAVE_LOCK_TIMEOUT", "다른 사용자의 저장이 진행 중입니다. 잠시 후 다시 시도하세요.");
    }
    throw e;
  } finally {
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`full-state-save:${_scopeKey(companyId)}`]); } catch {}
    }
    try { await client.query("RESET lock_timeout"); } catch {}
    client.release();
  }
}

// ── DB bootstrap ──────────────────────────────────────────────────────────────
async function initDB() {
  if (USE_JSON_FILE) {
    if (Number.isFinite(JSON_FILE_WORKERS) && JSON_FILE_WORKERS > 1) {
      throw new Error("JSON 파일 저장 모드는 WEB_CONCURRENCY=1만 지원합니다. 다중 인스턴스 운영에는 DATABASE_URL(PostgreSQL)을 설정하세요.");
    }
    _recoverFileErpAccounting(false);
    if (fs.existsSync(JSON_FILE)) {
      _fileStore = _readExistingJsonFileOrFail(JSON_FILE, "메인 데이터");
      _setVersion(null, _fileStore._version || 0);
      console.log(`[Storage] JSON File mode. Loaded ${(_fileStore.employees||[]).length} employees, version=${_getVersion(null)}`);
      // POST /save의 rejectDemoDataForProduction() 게이트는 "다음 저장 요청"이 와야만
      // 작동한다 — DATA_FILE 자체가 이미 더미 데이터로 시작한 채(실수로 seed-demo.js
      // 산출물을 DATA_FILE로 지정, 개발 스냅샷을 그대로 복사 등) 부팅되면 그 요청이
      // 영영 안 올 수도 있어 운영 서비스가 더미 데이터를 계속 보여줄 수 있다. 여기서
      // 한 번 더 검사해, 걸리면 파일을 전혀 쓰지 않은 채(읽기만 했다) 서버 기동 자체를
      // 중단한다 — initDB()가 reject되면 아래 initDB().catch()가 process.exit(1)한다.
      rejectDemoDataForProduction(_fileStore);
    } else {
      console.log("[Storage] JSON File mode. New file will be created at:", JSON_FILE);
    }
    // Load snapshots from separate file
    const snapFile = JSON_FILE.replace(/\.json$/, "-snapshots.json");
    if (fs.existsSync(snapFile)) {
      _fileSnapshots = _readExistingJsonFileOrFail(snapFile, "스냅샷 데이터");
      console.log(`[Storage] Loaded ${Object.keys(_fileSnapshots).length} snapshots`);
    }
    // Load change history from separate file (audit trail, JSON file mode)
    const histFile = JSON_FILE.replace(/\.json$/, "-history.json");
    if (fs.existsSync(histFile)) {
      _fileHistory = _readExistingJsonFileOrFail(histFile, "변경 이력");
      console.log(`[Storage] Loaded history: ${(_fileHistory.employees||[]).length} employee entries, ${(_fileHistory.kpi||[]).length} kpi entries`);
    }
    // Load accounting module data from separate file
    const acctFile = JSON_FILE.replace(/\.json$/, "-accounting.json");
    if (fs.existsSync(acctFile)) {
      _fileAccounting = { ..._fileAccounting, ..._readExistingJsonFileOrFail(acctFile, "회계 데이터") };
      console.log(`[Storage] Loaded accounting: ${_fileAccounting.accounts.length} accounts, ${_fileAccounting.vouchers.length} vouchers, ${_fileAccounting.taxInvoices.length} tax invoices, ${(_fileAccounting.partners||[]).length} partners`);
    }
    // Load RCPS(상환전환우선주) module data from separate file
    const rcpsFile = JSON_FILE.replace(/\.json$/, "-rcps.json");
    if (fs.existsSync(rcpsFile)) {
      _fileAcctRcps = { ..._fileAcctRcps, ..._readExistingJsonFileOrFail(rcpsFile, "RCPS 데이터") };
      console.log(`[Storage] Loaded RCPS: ${_fileAcctRcps.issuances.length} issuances, ${_fileAcctRcps.schedule.length} schedule rows, ${_fileAcctRcps.valuations.length} valuations`);
    }
    // Load fixed-assets module data from separate file
    const faFile = JSON_FILE.replace(/\.json$/, "-fixedassets.json");
    if (fs.existsSync(faFile)) {
      _fileAcctFixedAssets = { ..._fileAcctFixedAssets, ..._readExistingJsonFileOrFail(faFile, "고정자산 데이터") };
      console.log(`[Storage] Loaded fixed assets: ${_fileAcctFixedAssets.assets.length} assets, ${_fileAcctFixedAssets.schedule.length} schedule rows`);
    }
    // Load sales/inventory (ERP) module data from separate file
    const erpFile = JSON_FILE.replace(/\.json$/, "-erp.json");
    if (fs.existsSync(erpFile)) {
      _fileErp = { ..._fileErp, ..._readExistingJsonFileOrFail(erpFile, "ERP 데이터") };
      if (!_fileErp.salesTargets) _fileErp.salesTargets = [];
      console.log(`[Storage] Loaded ERP: ${_fileErp.items.length} items, ${_fileErp.locations.length} locations, ${_fileErp.quotations.length} quotations, ${_fileErp.purchaseOrders.length} purchase orders, ${_fileErp.salesTargets.length} sales targets`);
    }
    // Load PMS module data from separate file
    const pmsFile = JSON_FILE.replace(/\.json$/, "-pms.json");
    if (fs.existsSync(pmsFile)) {
      _filePms = { ..._filePms, ..._readExistingJsonFileOrFail(pmsFile, "PMS 데이터") };
      console.log(`[Storage] Loaded PMS: ${_filePms.projects.length} projects, ${_filePms.allocations.length} allocations`);
    }
    // Load recruiting module data from separate file
    const recruitFile = JSON_FILE.replace(/\.json$/, "-recruit.json");
    if (fs.existsSync(recruitFile)) {
      _fileRecruit = { ..._fileRecruit, ..._readExistingJsonFileOrFail(recruitFile, "채용 데이터") };
      console.log(`[Storage] Loaded recruiting: ${_fileRecruit.jobs.length} jobs, ${_fileRecruit.candidates.length} candidates`);
    }
    // Load activity log from separate file (bounded ring buffer, JSON file mode)
    const activityFile = JSON_FILE.replace(/\.json$/, "-activity.json");
    if (fs.existsSync(activityFile)) {
      _fileActivityLog = _readExistingJsonFileOrFail(activityFile, "활동 로그");
      if (!Array.isArray(_fileActivityLog)) _fileActivityLog = [];
      console.log(`[Storage] Loaded activity log: ${_fileActivityLog.length} entries`);
    }
    // 기초데이터 시딩 (최초 가동 시 비어있는 경우에만)
    if (!_fileAccounting.accounts || _fileAccounting.accounts.length === 0) {
      _fileAccounting.accounts = DEFAULT_ACCOUNTS.map(a => ({ id: `acc_seed_${a.code}`, active: true, ...a }));
      _saveFileAccounting();
      console.log(`[Storage] 기초 계정과목 ${_fileAccounting.accounts.length}건 시딩 완료`);
    }
    if (!_fileErp.locations || _fileErp.locations.length === 0) {
      _commitFileErp({ ..._fileErp, locations: DEFAULT_LOCATIONS.map((l, i) => ({ id: `loc_seed_${i + 1}`, ...l })).filter(l => !(_fileErp.masterTombstones?.locations || []).includes(l.id)) });
      console.log(`[Storage] 기초 위치(창고) ${_fileErp.locations.length}건 시딩 완료`);
    }
    return;
  }
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
  // data_version은 회사별로 완전히 분리된 카운터라 app_meta에 'data_version:<companyId>'
  // 키로 여러 행 저장된다(레거시 단일 회사 배포에서 마이그레이션 전에 쓰던 'data_version'
  // 단일 키는 아래에서 _GLOBAL_SCOPE로 그대로 흡수해 회귀 없이 이어받는다).
  const { rows } = await pool.query(
    "SELECT key, value FROM app_meta WHERE key = 'data_version' OR key LIKE 'data_version:%'"
  );
  let loadedCompanies = 0;
  for (const r of rows) {
    const scope = r.key === "data_version" ? _GLOBAL_SCOPE : r.key.slice("data_version:".length);
    _versionState.set(scope, { version: parseInt(r.value) || 0, lastSaved: null });
    loadedCompanies++;
  }
  console.log(`[DB] PostgreSQL ready. tracked data_version rows=${loadedCompanies}`);

  // 기초데이터(계정과목/위치) 전역 1회 시딩 로직 — 멀티테넌트 4단계(accounts/erp_locations에
  // company_id 적용) 이전에는 "테이블이 비어있으면 전역으로 한 번" 시딩했지만, 이제 두 테이블
  // 모두 (company_id, id) 복합 PK라 company_id는 물리적으로 NOT NULL이다(신규 설치는 스키마
  // 적용 즉시 이 복합 PK로 전환됨 — 실측 확인: `ON CONFLICT (id)`가 더 이상 존재하지 않는
  // 제약을 가리켜 서버 기동 자체가 실패했었음). 회사 없는 "전역 기초데이터"라는 개념 자체가
  // 이 스키마에서 더 이상 성립하지 않으므로, 이 자리의 전역 시딩은 제거하고 회사별 시딩으로
  // 대체했다 — 실제 시딩은 `/api/companies/register`(신규 가입 시 관리자 계정과 함께)에서
  // `_seedCompanyDefaults()`로 수행한다. (레거시 백필 데이터의 company_id NULL 행은 그대로
  // 유지되며, GET 라우트의 `(company_id = $N OR company_id IS NULL)` 패턴으로 계속 노출된다 —
  // 이 자리에서 새로 만들지 않을 뿐이다.)

  // 위 JSON 파일 모드 분기에는 부팅 시점 더미 데이터 fail-fast(rejectDemoDataForProduction)를
  // 걸어뒀는데, 이 Postgres 분기에는 걸지 않고 있었다 — 그런데 실제 운영 배포(DATABASE_URL이
  // 설정된 이 경로)는 정확히 이 분기를 타므로, 그 보호가 진짜 운영 서비스에는 전혀 적용되지
  // 않는 사각지대였다. 멀티테넌트(회사별 분리) 구조라 employees 전체를 메모리로 끌어오는 대신,
  // 더미 마커에 해당하는 행이 하나라도 있는지만 DB에 직접 물어본다(LIMIT 1, 인덱스 없이도
  // 부팅 1회성 쿼리라 비용이 크지 않음). 걸리면 파일 모드와 동일하게 서버 기동 자체를 막는다
  // (DB 자체는 전혀 건드리지 않는다 — SELECT만 실행).
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEMO_DATA !== "true") {
    const [empDemo, kpiDemo] = await Promise.all([
      pool.query(
        `SELECT 1 FROM employees WHERE is_deleted = FALSE AND (
           data->>'source' = 'demo' OR data->>'empNo' ~* '^DEMO-' OR data->>'empNo' ~* '^DM[^0-9]{1,4}[0-9]{2,4}$'
         ) LIMIT 1`
      ),
      pool.query(`SELECT 1 FROM kpi_entries WHERE is_deleted = FALSE AND data->>'source' = 'demo' LIMIT 1`),
    ]);
    if (empDemo.rowCount > 0 || kpiDemo.rowCount > 0) {
      throw new Error("운영 환경에는 더미 데이터를 저장할 수 없습니다. (DB에 이미 존재하는 demo 마커 레코드 발견 — 부팅 중단)");
    }
  }
}

// 신규 가입 회사에 기초 계정과목/위치를 시딩한다(과거 "전역 최초 1회" 시딩을 대체 — 위 initDB()
// 주석 참고). Postgres 트랜잭션 client를 받아 회사 등록과 같은 트랜잭션 안에서 실행된다.
async function _seedCompanyDefaults(client, companyId) {
  for (const a of DEFAULT_ACCOUNTS) {
    const id = `acc_seed_${a.code}`;
    await client.query(
      "INSERT INTO accounts (id, company_id, data) VALUES ($1,$2,$3) ON CONFLICT (company_id, id) DO NOTHING",
      [id, companyId, JSON.stringify({ id, ...a, active: true })]
    );
  }
  for (let i = 0; i < DEFAULT_LOCATIONS.length; i++) {
    const l = DEFAULT_LOCATIONS[i];
    const id = `loc_seed_${i + 1}`;
    await client.query(
      "INSERT INTO erp_locations (id, company_id, data) VALUES ($1,$2,$3) ON CONFLICT (company_id, id) DO NOTHING",
      [id, companyId, JSON.stringify({ id, ...l })]
    );
  }
}

const { ID_KEYED_LIST_FIELDS, GENERIC_LIST_FIELDS, SINGLETON_FIELDS } = require("./lib/collections");
// 부분 병합 데이터와 내부 카운터/tombstone은 CAS 대상으로 삼으면 정상 동시 저장까지
// 막으므로, 관리 화면에서 통째로 편집되는 설정 객체만 revision으로 보호한다.
const REVISIONED_SINGLETON_FIELDS = SINGLETON_FIELDS.filter(key => ![
  "compGradeResults", "_idCounter", "roomReservationTombstones", "recordTombstones",
].includes(key));

// ── Core DB helpers ───────────────────────────────────────────────────────────
// companyId: employees/kpi_entries(1단계, 2026-07-20)에 이어 app_collections/app_singletons
// (2단계, 2026-07-21 — approvalDocs·expenseClaims·attendanceRecords·settings 등 나머지
// 20여개 필드)도 이제 company_id로 스코프한다. 이 두 테이블은 employees/kpi_entries와 달리
// PRIMARY KEY 자체가 (company_id, collection, id)/(company_id, key) 복합키다 — 클라이언트의
// genId()가 회사 간에 공유되는 로컬 카운터(547부터 증가)라 서로 다른 회사가 같은 id를 만드는
// 게 일상적이기 때문(schema.sql 주석 참고). companyId를 생략하면(레거시 호출부 방어용) 기존처럼
// 전체를 반환한다 — 단일 회사만 존재하는 배포에서는 이 기본 동작이 곧 정상 동작이다.
async function loadData(companyId, db = pool) {
  if (USE_JSON_FILE) {
    // Return the full stored state so the client restores everything
    // (employees, kpiEntries, settings, coreTalentPool, lowPerfData, etc.)
    const { _pendingSaveEffects, ...visible } = _fileStore;
    return { ...visible, _version: _getVersion(companyId), _singletonRevisions: { ...(_fileStore._singletonRevisions || {}) } };
  }
  const empParams = companyId ? [companyId] : [];
  const empFilter = companyId ? "AND company_id = $1" : "";
  const collFilter = companyId ? "WHERE company_id = $1" : "";
  const [empRes, kpiRes, collRes, singRes] = await Promise.all([
    db.query(`SELECT data FROM employees  WHERE is_deleted = FALSE ${empFilter} ORDER BY created_at`, empParams),
    db.query(`SELECT data FROM kpi_entries WHERE is_deleted = FALSE ${empFilter} ORDER BY created_at`, empParams),
    db.query(`SELECT collection, data FROM app_collections ${collFilter} ORDER BY created_at`, empParams),
    db.query(`SELECT key, data, revision FROM app_singletons ${collFilter}`, empParams),
  ]);
  const result = {
    employees:  empRes.rows.map(r => r.data),
    kpiEntries: kpiRes.rows.map(r => r.data),
    _version:   _getVersion(companyId),
    _singletonRevisions: {},
  };
  for (const field of GENERIC_LIST_FIELDS) result[field] = [];
  for (const row of collRes.rows) {
    if (!result[row.collection]) result[row.collection] = [];
    result[row.collection].push(row.data);
  }
  for (const row of singRes.rows) {
    result[row.key] = row.data;
    result._singletonRevisions[row.key] = Number(row.revision) || 1;
  }
  return result;
}
// Public entry point — acquires the save lock itself. Callers that are
// already inside `_withSaveLock` (the /save route) must call
// `_persistDataLocked` directly instead, to avoid deadlocking on the
// non-reentrant mutex.
// 전자결재 승인 위조 방어.
// approvalDocs는 전용 REST 라우트가 아니라 범용 blob 동기화(POST /save)를 타는 필드라,
// "결재는 지정된 결재자 본인만 할 수 있다"는 규칙이 클라이언트 화면에만 있고 서버에는
// 전혀 없었다. 그래서 인증된 사용자면 누구나 approvalDocs 배열을 손으로 고쳐 보내는 것만으로
// 남의 문서를(심지어 자기가 올린 문서를) 승인 완료로 만들 수 있었다 — 실측: 상신자 본인과
// 완전히 무관한 타 부서 사용자 둘 다 200으로 통과해 status가 approved로 바뀜.
// 병가·경조사·지출처럼 실제 권한이 걸린 문서라 결재 자체가 무의미해지는 문제다.
//
// 정책: 일반 사용자는 본인 명의 진행중 문서만 새로 만들 수 있다. 저장 후 본문·결재선은
// 동결하고, 현재 차례의 결재자만 승인/반려할 수 있다. 기안자 취소·삭제 요청은 별도
// 허용하며 관리자는 결재선 교체·레거시 이관 권한을 유지한다. 거부한 레코드만 저장본으로
// 되돌려 전체 상태 저장의 다른 정상 변경을 막지 않는다.
// 금액 구간별 추가 결재자(approvalChainSettings.amountTiers) 서버 강제.
// 구간 규정은 클라이언트(_applyApprovalAmountTiers)가 결재선에 "추가"만 하는 규칙인데, 결재선은
// 상신 화면에서 사용자가 직접 고칠 수 있고 서버는 그 구성을 검증하지 않아 고액 문서도 구간 결재자
// 없이 상신할 수 있었다. 새 문서에 한해 저장본의 구간 설정(클라이언트가 보낸 값이 아님)으로
// 필요한 결재자가 모두 결재선에 있는지(대결자로 치환됐으면 originalEmpId로 인정) 확인한다.
function _approvalAmountOfServer(fd) {
  for (const k of ["amount", "requestedAmount", "estimatedCost", "budget"]) {
    const n = Number(fd && fd[k]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}
function _amountTierEmpIds(chainSettings, doc) {
  const raw = Array.isArray(chainSettings?.amountTiers) ? chainSettings.amountTiers : [];
  const amt = _approvalAmountOfServer(doc?.formData);
  if (!amt) return [];
  const out = [];
  for (const t of raw) {
    if (!t || t.empId == null || t.empId === "") continue;
    const min = Number(t.minAmount);
    if (!Number.isFinite(min) || min <= 0 || amt < min) continue;
    const tplIds = Array.isArray(t.tplIds) ? t.tplIds.map(String).filter(Boolean) : [];
    if (tplIds.length && !tplIds.includes(String(doc?.templateId))) continue;
    if (String(t.empId) === String(doc?.authorId)) continue;   // 본인 문서를 본인이 결재하지 않음
    out.push(String(t.empId));
  }
  return [...new Set(out)];
}
// ctx.activeEmpIds: 구간 결재자 중 재직 중인 직원 id 집합(호출부가 저장본에서 조회). 퇴직·없는
// 직원은 클라이언트도 결재선에 넣지 않으므로 요구 대상에서 제외한다.
function _missingAmountTierApprovers(doc, ctx) {
  if (!ctx || !ctx.chainSettings || !ctx.activeEmpIds) return [];
  return _amountTierEmpIds(ctx.chainSettings, doc).filter(id => {
    if (!ctx.activeEmpIds.has(id)) return false;
    return !(doc.approvers || []).some(a => a && (String(a.empId) === id || String(a.originalEmpId || "") === id));
  });
}
function _amountTierActiveSet(chainSettings, employeesList) {
  const ids = new Set();
  for (const t of (Array.isArray(chainSettings?.amountTiers) ? chainSettings.amountTiers : [])) if (t && t.empId != null) ids.add(String(t.empId));
  const active = new Set();
  for (const e of employeesList || []) if (e && ids.has(String(e.id)) && e.active) active.add(String(e.id));
  return active;
}
function _sanitizeApprovalDoc(incoming, stored, actor, ctx) {
  if (!incoming) return stored ? { ...stored } : null;
  if (actor?.role === "admin") return incoming; // 관리자 결재선 교체·레거시 이관
  const actorId = actor?.empId != null ? String(actor.empId) : null;
  if (!actorId || !Array.isArray(incoming.approvers)) return stored ? { ...stored } : null;
  if (!stored) {
    // 새 문서를 타인 명의나 이미 승인된 상태로 삽입하면 급여·근태 연계의 신뢰 근거를
    // 위조할 수 있다. UI의 실제 상신 계약은 본인 명의의 진행중 문서와 대기 결재선이다.
    const okNew = String(incoming.authorId) === actorId && incoming.status === "in_progress" &&
      incoming.approvers.length > 0 && incoming.approvers.every(a => a && ["pending", "waiting"].includes(a.status));
    if (!okNew) return null;
    if (_missingAmountTierApprovers(incoming, ctx).length) {
      if (ctx && typeof ctx.onReject === "function") ctx.onReject("APPROVAL_TIER_MISSING");
      return null;
    }
    return incoming;
  }
  if (JSON.stringify(incoming) === JSON.stringify(stored)) return incoming;
  const mutable = new Set(["approvers", "status", "approvedAt", "updatedAt", "deletionRequest"]);
  const immutableKeys = new Set([...Object.keys(stored), ...Object.keys(incoming)].filter(k => !mutable.has(k)));
  if ([...immutableKeys].some(k => JSON.stringify(incoming[k]) !== JSON.stringify(stored[k]))) return { ...stored };
  const before = Array.isArray(stored.approvers) ? stored.approvers : [];
  if (incoming.approvers.length !== before.length ||
      incoming.approvers.some((a, i) => !a || !before[i] || String(a.empId) !== String(before[i].empId))) return { ...stored };
  const statusesChanged = incoming.approvers.map((a, i) => a.status !== before[i].status ? i : -1).filter(i => i >= 0);
  const deletionChanged = JSON.stringify(incoming.deletionRequest) !== JSON.stringify(stored.deletionRequest);
  if (deletionChanged) {
    if (statusesChanged.length || incoming.status !== stored.status || stored.status !== "approved" ||
        String(stored.authorId) !== actorId || incoming.deletionRequest?.status !== "pending" ||
        ![undefined, "rejected"].includes(stored.deletionRequest?.status)) return { ...stored };
    return { ...stored, deletionRequest: incoming.deletionRequest };
  }
  if (!statusesChanged.length) {
    return incoming.status === "cancelled" && stored.status === "in_progress" && String(stored.authorId) === actorId
      ? { ...stored, status: "cancelled", updatedAt: incoming.updatedAt } : { ...stored };
  }
  if (stored.status !== "in_progress" && stored.status !== "pending") return { ...stored };
  const decisionIndex = statusesChanged.find(i => before[i].status === "pending" &&
    ["approved", "rejected"].includes(incoming.approvers[i].status) && String(before[i].empId) === actorId);
  if (decisionIndex == null) return { ...stored };
  const decision = incoming.approvers[decisionIndex].status;
  const nextIndex = decision === "approved" ? before.findIndex((a, i) => i > decisionIndex && a.status === "waiting") : -1;
  const expectedChanged = nextIndex >= 0 ? [decisionIndex, nextIndex] : [decisionIndex];
  if (statusesChanged.length !== expectedChanged.length || statusesChanged.some((i, n) => i !== expectedChanged[n]) ||
      (nextIndex >= 0 && incoming.approvers[nextIndex].status !== "pending")) return { ...stored };
  const approvers = before.map((a, i) => i === decisionIndex
    ? { ...a, status: decision, decidedAt: incoming.approvers[i].decidedAt, comment: incoming.approvers[i].comment }
    : i === nextIndex ? { ...a, status: "pending" } : { ...a });
  const expectedStatus = decision === "rejected" ? "rejected" :
    approvers.every(a => a.status === "approved") ? "approved" : "in_progress";
  if (incoming.status !== expectedStatus) return { ...stored };
  return { ...stored, approvers, status: expectedStatus,
    approvedAt: expectedStatus === "approved" ? incoming.approvedAt : stored.approvedAt,
    updatedAt: incoming.updatedAt };
}
// 경비청구·초과근무·증명서도 approvalDocs와 똑같은 구조적 문제를 갖고 있었다 — 승인 권한
// 검사가 클라이언트 함수(approveExpenseClaim의 role!=="admin", _otCanApprove,
// approveCertRequest의 role!=="admin")에만 있고, 실제 저장은 범용 blob 동기화(/save)로
// 나가기 때문에 서버가 아무것도 검증하지 않았다. 실측: 사원(member)이 자기가 올린
// 경비청구(금액)·초과근무(수당)·증명서 신청을 전부 스스로 승인 완료로 만들 수 있었다.
// 현재는 상태 전이뿐 아니라 신규 신청자 신원·제출 후 본문 불변성·삭제 표식도 검증한다.
function _otCanApproveServer(rec, actor, actorEmp) {
  if (!actor) return false;
  if (String(rec.empId) === String(actor.empId)) return false;   // 본인 신청은 본인이 승인 불가
  if (actor.role === "admin") return true;
  if (!actorEmp) return false;
  if (actor.role === "director") return rec.dept === actorEmp.dept;
  if (actor.role === "leader") return rec.dept === actorEmp.dept && rec.team === actorEmp.team;
  return false;
}
// welfarePoints는 승인 상태 전이가 아니라 "레코드 생성" 자체가 곧 금전 효과라 별도 규칙이
// 필요하다. 부여(grant)는 관리자 화면(doGrantWelfare)에서만 만들어지는데 서버 검증이 없어,
// 사원이 /save로 `type:"grant"` 레코드를 직접 만들어 자기에게 무제한 부여할 수 있었다
// (실측: member가 자기에게 500만원 자가 부여 성공). 사용(use)은 본인 것만 만들 수 있고,
// 잔액 초과 여부도 클라이언트에서만 보고 있었다.
function _welfareRecordAllowed(rec, actor, actorEmp, settings) {
  if (!actor) return false;
  // points는 잔액 계산(grants합 - uses합)에 그대로 더해지는 값이라, 부호·범위 검증이 없으면
  // "use" 레코드에 음수 points를 넣는 것만으로 잔액 초과 사용 방지 로직(_dropOverspentWelfare)을
  // 완전히 우회해 자기 잔액을 무제한으로 부풀릴 수 있다(실측: 사원이 grant 100,000원 상태에서
  // points:-500,000짜리 "use" 레코드 하나로 잔액이 600,000원까지 늘어남 — 관리자 전용 grant
  // 제한을 사실상 무력화). 클라이언트(doGrantWelfare/doUseWelfare)도 항상 amount>0인 정수만
  // 보내므로, 양의 유한값(1억원 이하)만 허용 — role/actingAsMaster 여부와 무관하게 항상 적용한다.
  const pts = Number(rec.points);
  if (!Number.isFinite(pts) || pts <= 0 || pts > 100000000) return false;
  if (actor.role === "admin") return true;
  // 복지포인트 담당자로 지정된 직원(settings.welfarePointsViewers)은 관리자가 아니어도
  // "복지포인트 현황(전체)" 화면(_canViewWelfareAll로 게이팅)에서 부여를 처리한다 —
  // 읽기 필터가 이미 같은 기준을 쓰므로 쓰기도 동일하게 맞춘다. 이 예외가 없으면
  // 지정 담당자의 부여가 서버에서 조용히 되돌려진다.
  if (((settings || {}).welfarePointsViewers || []).map(String).includes(String(actor.empId))) return true;
  if (rec.type === "grant") return false;                              // 그 외 부여는 관리자만
  if (rec.type === "use") return String(rec.empId) === String(actor.empId);  // 사용은 본인만
  return false;
}
// 관리자 전용 화면에서만 만들어져야 하는 레코드들. 여기도 전부 blob 동기화(/save)를 타는데
// 서버 검증이 없어, 사원(member)이 자기에게 유리한 레코드를 직접 만들어 넣을 수 있었다
// (실측: 급여명세서 실수령 9,900만원 자가 생성, 인센티브 1,000만원 자가 지급,
//  KPI 등급 C→S 자가 조정, 핵심인재 자가 등록, 결재 양식 임의 생성 등 10개 컬렉션 전부 열림).
// roles: 이 역할이면 누구 레코드든 쓸 수 있음(해당 화면의 PAGE_ROLES와 일치)
// ownField: 그 필드가 본인 id면 역할과 무관하게 허용(본인 출퇴근 체크·본인 증명서 발급 등)
const _WRITE_GATED_FIELDS = {
  employmentRecords:  { roles: ["admin"], pageIds: "employment-records" },
  learningCourses:    { roles: ["admin"], pageIds: "learning-center" },
  learningAssignments:{ roles: ["admin"], pageIds: "learning-center" },
  payslips:           { roles: ["admin"], pageIds: "payroll-mgmt" },
  payrollAdjustments: { roles: ["admin"], pageIds: "payroll-mgmt" },
  // 연말정산 결과: payslips와 동일하게 admin만 계산·확정할 수 있다(본인이 자기 부양가족
  // 수를 조작해 결정세액을 유리하게 바꾸는 것을 막기 위해 ownField 미부여 — 본인 화면은
  // 조회 전용).
  yearEndSettlements: { roles: ["admin"], pageIds: "yearend-settlement" },
  // KPI 등급 현황(grade-view, admin/director/leader 공개) 화면의 "수정" 버튼은
  // admin뿐 아니라 director에게도 노출된다(openAdjustGradeModal이 admin||director를
  // 명시적으로 허용) — director가 자기 사업부 직원의 등급을 조정하면 실제 등급
  // (employees.gradeResults, 별도로 _sanitizeEmployeeRecord에서 게이팅)은 반영되지만
  // 이 감사이력만 조용히 되돌려지고 있었다. director는 자기 사업부(dept) 레코드에 한해 허용.
  gradeAdjustHistory: { roles: ["admin"], directorDeptField: "dept", pageIds: ["grade-view", "comp-grade-view"] },
  // 가감점(상벌점, Epic C): 연도별 KPI/역량평가 raw score에 더해지는 수동 가감점 —
  // calcEmpFinalScore/calcCompGradesForAll이 상대평가 순위를 매기기 전에 반영되므로
  // 등급조정(gradeAdjustHistory)과 동등한 민감도다. admin 전체 + director는 자기 사업부
  // 소속 레코드만, grade-view/comp-grade-view 양쪽에서 입력.
  scoreAdjustments: { roles: ["admin"], directorDeptField: "dept", pageIds: ["grade-view", "comp-grade-view"] },
  // OKR(Epic C): 쓰기 권한(생성/편집/제출/승인)은 전부 아래 _sanitizeGatedRecord의
  // okrObjectives 전용 분기가 처리한다 — 이 규칙(ownField)은 그 분기를 거치지 않는
  // tombstone 삭제 검증에서만 실제로 쓰인다(본인 또는 admin만 삭제 가능).
  okrObjectives: { roles: ["admin"], ownField: "ownerId" },
  coreTalentPool:     { roles: ["admin"], pageIds: "core-talent" },
  successionPlans:    { roles: ["admin"], pageIds: "succession-planning" },
  jobSkillProfiles:   { roles: ["admin"], pageIds: "skills-architecture" },
  employeeSkillProfiles: { roles: ["admin"], pageIds: "skills-architecture" },
  workforceScenarios: { roles: ["admin"], pageIds: "workforce-planning" },
  workforcePositions: { roles: ["admin"], pageIds: "position-control" },
  positionRequests: { roles: ["admin"], ownField: "requestedBy", ownRoles: ["leader", "director"], pageIds: "position-requests" },
  approvalTemplates:  { roles: ["admin"], pageIds: "approval-templates" },
  // hr-mandatory-training(admin/director/leader)의 일괄 등록 외에, 누구나 접근 가능한 개인
  // "법정의무교육" 화면(mandatory-training)에 본인 이수 자가등록 버튼("이수 등록")이 있다 —
  // ownField가 없으면 leader 미만(대부분의 사원)의 자가등록이 서버에서 조용히 되돌려진다.
  // pageIds는 admin/director/leader의 "전체 현황" role 경로에만 적용되고, 이 본인 자가등록
  // (ownField) 경로는 별개 화면(mandatory-training)이라 영향받지 않는다.
  mandatoryTraining:  { roles: ["admin", "director", "leader"], ownField: "empId", pageIds: "hr-mandatory-training" },
  // 근태: 결재 완료 시 승인자의 화면이 기안자(타인)의 근태를 쓴다(_setAttRec) — 리더 이상은
  // 타인 기록도 써야 하고, 사원은 본인 출퇴근 체크만. role 경로가 특정 단일 화면이 아니라
  // 전자결재 승인이라는 공용 경로를 타서 pageIds를 붙이면 무관한 결재 승인까지 막을 수
  // 있어(과잉차단 위험) 의도적으로 미적용.
  attendanceRecords:  { roles: ["admin", "director", "leader"], ownField: "empId" },
  leaveUsagePlans:    { roles: ["admin", "director", "leader"], ownField: "empId" },
  certLog:            { roles: ["admin"], ownField: "empId" },                // 본인 증명서 발급 기록은 허용
  boardPosts:         { roles: ["admin"], ownField: "authorId" },             // 본인 명의 게시글만
  // 결재 위임: 위임하는 쪽(empId)이 본인이어야 한다. 검증이 없으면 남의 결재권을 자기에게
  // 위임하는 레코드를 만들어 결재 권한을 통째로 탈취할 수 있다.
  approvalDelegations: { roles: ["admin"], ownField: "empId" },
  // 다면평가 응답은 평가자 본인 명의로만(타인 명의 제출 = 평가 위조)
  compResponses:      { roles: ["admin"], ownField: "evaluatorId" },
  compSessions:       { roles: ["admin"], pageIds: "eval-ops" },
  changeRequests:     { roles: ["admin", "director", "leader"], ownField: "reqUserId", pageIds: "kpi-amend" },
  // 육성계획: 본인(핵심인재 본인이 자기 IDP 작성) 또는 지정 담당자(settings.talentDevViewers)
  talentDevPlans:     { roles: ["admin", "director", "leader"], ownField: "empId", viewersSetting: "talentDevViewers", pageIds: "talent-dev" },
  // 동점자 처리(renderApprovals의 "동점자 처리" 탭)는 director에게도 노출되어(자기 사업부
  // 소속분만, t.dept===u.dept) "처리 완료 표시"(markTieResolved) 버튼을 director가 누를 수
  // 있다 — admin만 허용하면 director의 처리가 조용히 되돌려져 알림이 영구히 안 사라진다.
  // 이 탭은 단일 사이드바 페이지가 아니라 결재 승인 화면 안의 탭이라 pageIds 미적용.
  tieNotifications:   { roles: ["admin"], directorDeptField: "dept" },
  // 종합검진 완료 처리 토글(_toggleHcDone)은 welfare-settings(관리자 전용) 화면에만 있다
  healthCheckupLog:   { roles: ["admin"], pageIds: "welfare-settings" },
  onboardingFlows:    { roles: ["admin"], pageIds: "onboarding" },
  orgChartHistory:    { roles: ["admin"] },
  integrationLogs:    { roles: ["admin"], pageIds: "integrations" },
  roomReservations:   { roles: ["admin"], ownField: "bookedBy" },
  scheduleEvents:     { roles: ["admin", "director", "leader"], ownField: "authorId" },
  personalTasks:      { roles: [], ownField: "ownerId", pageIds: "my-tasks" },
  // 조회 범위와 쓰기 권한을 분리한다. 관리자도 타인의 업무보고를 대리 수정할 수 없다.
  workReports:        { roles: [], ownField: "authorId", pageIds: "work-reports" },
  // 저성과자 관리: 읽기와 같은 기준(관리자 또는 settings.lowPerformerViewers 등록자)
  lowPerfData:        { roles: ["admin"], viewersSetting: "lowPerformerViewers", pageIds: "low-performer" },
  engagementSurveys:  { roles: ["admin"], pageIds: "engagement-pulse" },
  engagementResponses:{ roles: [], ownField: "empId", pageIds: "engagement-pulse" },
  engagementActions:  { roles: ["admin", "director", "leader"], pageIds: "engagement-pulse" },
  // D3(교육관리 고도화) — 과정 카탈로그(개설·수정·삭제)는 관리자 전용("교육 과정 관리" 화면).
  // 2026-10-07 재확인: 이 필드가 등록 전까지는 role 검사·값 검증이 전혀 없어 member 토큰으로도
  // /save를 직접 호출해 임의 과정을 생성할 수 있었다(실측 확인, D1~D5 신규 컬렉션 공통 결함).
  trainingCourses: { roles: ["admin"], pageIds: "training-admin" },
  // 신청/대기/취소/설문 제출은 본인(empId)이, 등록·승급·완료 처리는 관리자가 한다. 두 경로가
  // 서로 다른 화면(training-courses=직원, training-admin=관리자)을 쓰므로 한쪽만 꺼졌을 때
  // 과잉차단되지 않도록 pageIds를 둘 다 등록(OR 시맨틱, _menuPermsAllow 주석 참고).
  trainingEnrollments: { roles: ["admin"], pageIds: ["training-courses", "training-admin"], ownField: "empId" },
  // D4(급여/퇴직 고도화) — 급여 압류·퇴직금 정산은 금전 지급(인쇄되는 정산서·급여 공제)에
  // 그대로 반영되는 payrollAdjustments급 민감 데이터다. 실측: 등록 전에는 member가 자기
  // 압류를 임의로 만들거나 자기 퇴직금을 5억원으로 위조해도 그대로 저장됐다 — admin 전용.
  wageGarnishments: { roles: ["admin"], pageIds: "wage-garnishment" },
  severanceSettlements: { roles: ["admin"], pageIds: "severance-settlement" },
  // D5(세무/사회보험 참고용 화면) — 실제 신고 효력은 없는 참고용 기록이지만, 임의 직원 명의로
  // 조작되면 인사기록 신뢰도를 해친다. admin 전용.
  socialInsuranceRecords: { roles: ["admin"], pageIds: "tax-social-insurance" },
  // 근로계약 전자서명 — 관리자가 작성·발송하고 직원은 본인 계약에만 서명/거절한다. 상태 전이와
  // 내용 불변은 _sanitizeLaborContract가 강제한다(roles/ownField는 기본 통과 판정용).
  laborContracts: { roles: ["admin"], pageIds: ["labor-contracts", "my-contracts"], ownField: "empId" },
  // 퇴직 면담 — 퇴직 사유·불만 등 민감한 면담 기록. 관리자 전용(조회도 filterDataForRole에서 차단).
  exitInterviews: { roles: ["admin"], pageIds: "exit-interviews" },
  leavePromotionNotices: { roles: ["admin"], pageIds: "leave-mgmt" },
};
// menuPerms(개인별로 끈 메뉴) 확장 — 위 role 기반 승인/게이팅과 별개로, 관리자가 특정 직원의
// 해당 화면 메뉴 자체를 꺼뒀다면 role상 자격이 있어도(예: admin, 또는 그 부서의 director) 그
// 컬렉션에 대한 쓰기를 허용하지 않는다. REST API 화면(requirePage, 2026-08-21)과 동일한
// 발상을 이 범용 blob 동기화(/save) 컬렉션에도 적용한 것 — 지금까지는 role 검사만 있고
// menuPerms는 전혀 확인하지 않아, 개인적으로 메뉴를 꺼도 API를 직접 호출하면(role만 맞으면)
// 그대로 통과됐다. 여러 페이지가 같은 필드를 다루면(예: gradeAdjustHistory는 grade-view/
// comp-grade-view 양쪽에서) 하나라도 켜져 있으면 허용 — 전부 꺼졌을 때만 차단한다.
function _menuPermsAllow(pageIds, actor) {
  if (!pageIds) return true;
  const ids = Array.isArray(pageIds) ? pageIds : [pageIds];
  const perms = (actor && actor.menuPerms) || {};
  return ids.some(id => perms[id] !== false);
}
function _writeGateAllowed(field, rec, actor, actorEmp, settings) {
  const rule = _WRITE_GATED_FIELDS[field];
  if (!rule || !actor) return false;
  if (field === "trainingEnrollments") return canManageTraining(actor) ||
    (actor.menuPerms?.["training-courses"] !== false && String(rec.empId) === String(actor.empId));
  const pageOk = _menuPermsAllow(rule.pageIds, actor);
  if (rule.roles.includes(actor.role) && pageOk) return true;
  if (rule.ownField && pageOk && (!rule.ownRoles || rule.ownRoles.includes(actor.role)) && String(rec[rule.ownField]) === String(actor.empId)) return true;
  if (rule.viewersSetting && ((settings || {})[rule.viewersSetting] || []).map(String).includes(String(actor.empId))) return true;
  // director 한정, 그 부서 소속 레코드만 허용(예: KPI 등급조정 이력·동점자 처리 — 클라이언트가
  // 이미 director를 자기 사업부(dept)로만 스코핑해 버튼을 노출하고 있는 화면들).
  if (rule.directorDeptField && actor.role === "director" && actorEmp &&
      rec[rule.directorDeptField] === actorEmp.dept && pageOk) return true;
  return false;
}
const _APPROVAL_GATED_FIELDS = {
  expenseClaims:    { decided: ["approved", "rejected", "paid"], can: (rec, actor) => !!actor && actor.role === "admin" },
  certRequests:     { decided: ["approved", "rejected"],         can: (rec, actor) => !!actor && actor.role === "admin" },
  overtimeRequests: { decided: ["approved", "rejected"],         can: _otCanApproveServer },
  welfarePoints:    { record: _welfareRecordAllowed },
  ...Object.fromEntries(Object.keys(_WRITE_GATED_FIELDS).map(f =>
    [f, { record: (rec, actor, actorEmp, settings) => _writeGateAllowed(f, rec, actor, actorEmp, settings) }])),
};
// 같은 요청의 다른 컬렉션을 판정 근거로 삼는 필드(교육 신청→과정 등)는 근거 컬렉션이 먼저
// 권한 검증을 거쳐야 한다. 키 순서가 바뀌면 부팅 단계에서 실패시킨다(lib/field-order-guard.js).
assertFieldOrder(Object.keys(_APPROVAL_GATED_FIELDS), "_APPROVAL_GATED_FIELDS");
assertFieldOrder(GENERIC_LIST_FIELDS, "GENERIC_LIST_FIELDS");
// payrollAdjustments 신규 레코드가 이미 승인 완료된 복리후생 결재문서에서
// 그대로 파생된 것인지 검증한다 — empId/금액/구분/연월이 그 문서의 내용과 정확히 일치해야
// 하고, doc 자체는 이미 _sanitizeApprovalDoc을 통과한(위조 불가능한) 값이어야 한다. 값 하나라도
// 다르면 거부(사람이 임의 금액을 끼워넣는 것을 막기 위함) — 정상 화면은 항상 doc 내용
// 그대로만 파생 레코드를 만들므로 이 검사에 걸릴 일이 없다.
//
// id는 클라이언트가 항상 이 결정론적 값(`payadj-welfare-${doc.id}`)으로만 만든다
// (_applyWelfareApproval). 이 검사가 없으면 내용(금액/구분/연월)만 doc과 일치시키면
// 되므로, 서로 다른 id를 가진 신규 레코드를 몇 개든 만들어 같은 승인 건에 대해 급여
// 조정을 중복 반영시킬 수 있었다(actor가 실제로 그 문서의 결재자였는지도 검증하지
// 않으므로, doc 내용을 알기만 하면 이 승인과 무관한 다른 직원도 만들 수 있었음 —
// 2026-09-23 발견). id를 이 하나의 값으로 강제하면 이 예외로 존재할 수 있는 레코드는
// 항상 최대 1건뿐이라(같은 id로 다시 쓰면 갱신일 뿐 신규 생성이 아니게 됨), 내용이
// doc과 다른 값으로는 여전히 만들 수 없어 중복·위조 둘 다 막힌다.
function _welfareAdjustmentMatchesApprovedDoc(rec, doc) {
  if (!rec || !doc || doc.status !== "approved") return false;
  const supported = ["tpl-welfare-condolence", "tpl-welfare-tuition", "tpl-welfare-medical", "tpl-welfare-loan"];
  if (!supported.includes(doc.templateId)) return false;
  if (String(doc.authorId) !== String(rec.empId)) return false;
  const fd = doc.formData || {};
  if (fd.payrollLinked === false) return false;
  const amount = Number(fd.requestedAmount) || 0;
  if (amount <= 0) return false;
  if (doc.templateId === "tpl-welfare-loan") {
    const months = Number(fd.repaymentMonths), rate = Math.max(0, Number(fd.interestRate) || 0);
    if (!Number.isInteger(months) || months < 1 || months > 360 || !/^\d{4}-\d{2}$/.test(fd.firstDeductionMonth || "")) return false;
    const [sy, sm] = fd.firstDeductionMonth.split("-").map(Number);
    const installmentNo = Number(rec.installmentNo);
    if (!Number.isInteger(installmentNo) || installmentNo < 1 || installmentNo > months) return false;
    const d = new Date(sy, sm - 1 + installmentNo - 1, 1);
    const basePrincipal = Math.floor(amount / months);
    const principal = installmentNo === months ? amount - basePrincipal * (months - 1) : basePrincipal;
    const remainingBefore = amount - basePrincipal * (installmentNo - 1);
    const interest = Math.round(remainingBefore * (rate / 100) / 12);
    const payment = principal + interest;
    const expectedId = `payadj-welfare-${doc.id}-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;
    return rec.id === expectedId && rec.source === "welfare_loan" && rec.category === "사내대출 상환" &&
      Number(rec.amount) === -payment && Number(rec.principal) === principal && Number(rec.interest) === interest &&
      Number(rec.year) === d.getFullYear() && Number(rec.month) === d.getMonth() + 1;
  }
  if (rec.id !== `payadj-welfare-${doc.id}` || Number(rec.amount) !== amount) return false;
  const approvedAt = new Date(doc.approvedAt || doc.updatedAt || 0);
  if (Number.isNaN(approvedAt.getTime())) return false;
  if (Number(rec.year) !== approvedAt.getFullYear() || Number(rec.month) !== approvedAt.getMonth() + 1) return false;
  const expectedCategory = {"tpl-welfare-condolence":"경조사비","tpl-welfare-tuition":"학자금","tpl-welfare-medical":"의료비 지원"}[doc.templateId];
  return rec.source === "welfare_approval" && rec.category === expectedCategory;
}
// 교육 신청의 최종 결재자가 관리자가 아닐 때도 승인 결과로 수강배정 1건은 생성돼야 한다.
// 단, 결재문서 내용을 아는 사용자가 임의 배정을 복제하지 못하도록 문서·직원·과정·ID와
// 초기 상태를 모두 결정론적으로 대조한다. 이후 배정 수정/수료/정산은 다시 관리자 게이트를 탄다.
function _learningAssignmentMatchesApprovedDoc(rec, doc) {
  if (!rec || !doc || doc.status !== "approved" || doc.templateId !== "tpl-training") return false;
  const fd = doc.formData || {};
  if (!fd.courseId || String(doc.authorId) !== String(rec.empId)) return false;
  const approvedDate = String(doc.approvedAt || doc.updatedAt || "").slice(0, 10);
  const cost = Number(fd.estimatedCost || 0);
  const expectedSettlement = cost > 0 ? "pending" : "not_required";
  return String(rec.id) === `learning-approval-${doc.id}` && rec.source === "approval" &&
    String(rec.sourceDocId) === String(doc.id) && String(rec.courseId) === String(fd.courseId) &&
    rec.status === "assigned" && rec.assignedAt === approvedDate && rec.dueDate === String(fd.endDate || "") &&
    Number(rec.approvedCost || 0) === cost && rec.costCenter === String(fd.costCenter || "").trim().slice(0, 100) &&
    rec.settlementStatus === expectedSettlement && rec.settledAt === "" &&
    rec.note === String(fd.purpose || "").trim().slice(0, 500);
}
// 다면평가 평가자 지정(compSessions 레코드 생성/수정, evaluatorConfig 싱글톤 키별 조정)을
// 누가 할 수 있는지 판정하는 공용 규칙(Epic B 항목 #9 — "사업부장·팀장의 하위조직원 평가자
// 조정"). 지금까지 compSessions는 _WRITE_GATED_FIELDS에 admin 전용(pageIds:"eval-ops")으로만
// 등록돼 있어, director/leader가 자기 하위조직원의 평가자를 스스로 조정할 방법이 구조적으로
// 없었다(기존 "역량평가 관리"/"리더십평가 관리" 탭 자체가 admin에게만 보임). kpiEntries의
// director/leader 승인 범위(_sanitizeKpiEntry의 canFirst/canFinal)와 동일한 조직단위
// 기준(director=같은 dept, leader=같은 dept+team)으로 admin 외에도 허용한다.
function _canManageCompSessionTarget(actor, actorEmp, targetEmp) {
  if (!actor) return false;
  if (actor.role === "admin") return true;
  if (!actorEmp || !targetEmp) return false;
  if (actor.role === "director") return targetEmp.dept === actorEmp.dept;
  if (actor.role === "leader") return targetEmp.dept === actorEmp.dept && targetEmp.team === actorEmp.team;
  return false;
}
function _validCalendarDate(value) {
  const s = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
// OKR(Epic C) 승인권자 판정 — kpiEntries의 team_leader/dept_director 승인범위와 동일한
// 조직단위 기준(leader는 같은 dept+team의 member, director는 같은 dept의 member/leader).
// admin은 _sanitizeGatedRecord 호출부에서 이미 별도로 통과시키므로 여기서 다루지 않는다.
function _okrIsManagerOf(actor, actorEmp, ownerEmp) {
  if (!actor || !actorEmp || !ownerEmp) return false;
  if (actor.role === "leader") return ownerEmp.role === "member" && ownerEmp.dept === actorEmp.dept && ownerEmp.team === actorEmp.team;
  if (actor.role === "director") return (ownerEmp.role === "member" || ownerEmp.role === "leader") && ownerEmp.dept === actorEmp.dept;
  return false;
}
// 반환값: 저장할 레코드, 또는 null(= 이 레코드는 아예 쓰지 않음 — 권한 없이 새로 만들어진 것)
// approvalDocForGate: 결재에서 파생되는 payrollAdjustments/learningAssignments 신규 레코드에
// 한해 호출부가 미리 조회한 sourceDocId의 결재문서(이미 _sanitizeApprovalDoc을 거침).
// targetEmp: field==="compSessions"일 때만 쓰이는, 호출부가 미리 조회해둔 incoming.targetId의
// 직원 레코드(_canManageCompSessionTarget 판정용 — JSON모드는 _fileStore.employees에서,
// Postgres모드는 별도 쿼리로 동일하게 조회해 호출부가 넘겨준다).
// ── 근로계약 전자서명 ─────────────────────────────────────────────────────────────
// 상태: draft(작성중) → sent(발송) → signed(서명)/declined(거절). 발송 후에는 내용(제목·기간·본문)을
// 바꿀 수 없고, 발송 시점의 내용 해시(contentHash)를 서명 시 signedHash로 함께 남긴다.
// 관리자: 작성·수정(draft/거절 후 재작성)·발송·취소. 서명 완료/취소된 계약은 변경 불가.
// 직원: 본인(empId) 계약이 sent일 때만 서명(본인 이름 입력 필수) 또는 거절. 그 외 필드는 저장본 유지.
const _LC_CONTENT_FIELDS = ["empId", "title", "contractType", "startDate", "endDate", "content"];
function _laborContractHash(rec) {
  return crypto.createHash("sha256").update(JSON.stringify(
    [String(rec.empId), rec.title || "", rec.contractType || "", rec.startDate || "", rec.endDate || "", rec.content || ""])).digest("hex");
}
function _sanitizeLaborContract(incoming, stored, actor, actorEmp) {
  const keep = () => (stored ? { ...stored } : null);
  if (!actor || !incoming) return keep();
  if (stored && JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
  const nowIso = new Date().toISOString();
  const rev = incoming._rev !== undefined ? incoming._rev : stored?._rev;
  const finish = (rec, action) => {
    const out = { ...rec, updatedAt: nowIso };
    if (rev !== undefined) out._rev = rev;
    if (action) out.history = [...(stored?.history || []), { at: nowIso, by: actor.empId, action }].slice(-50);
    return out;
  };
  const prev = stored ? stored.status : "draft";
  if (actor.role === "admin") {
    if (!_menuPermsAllow("labor-contracts", actor)) return keep();
    if (stored && ["signed", "cancelled"].includes(stored.status)) return keep();
    const target = incoming.status;
    const allowed = { draft: ["draft", "sent", "cancelled"], declined: ["declined", "draft", "cancelled"], sent: ["sent", "cancelled"] }[prev] || [];
    if (!allowed.includes(target)) return keep();
    const editable = prev === "draft" || (prev === "declined" && target === "draft");
    if (stored && target === prev && (!editable || _LC_CONTENT_FIELDS.every(key => String(incoming[key] ?? "") === String(stored[key] ?? "")))) return keep();
    const base = stored ? { ...stored } : { id: incoming.id, createdBy: actor.empId, createdAt: nowIso };
    for (const key of _LC_CONTENT_FIELDS) base[key] = editable ? incoming[key] : (stored ? stored[key] : incoming[key]);
    base.status = target;
    if (target === "sent" && prev !== "sent") { base.contentHash = _laborContractHash(base); base.sentAt = nowIso; }
    if (target === "draft" && prev === "declined") {
      for (const key of ["signatureName", "signatureData", "declineReason", "signedAt", "signedHash", "contentHash", "sentAt"]) delete base[key];
    }
    if (target === "cancelled") base.cancelledAt = nowIso;
    const action = target !== prev ? { sent: "sent", cancelled: "cancelled", draft: "reopened" }[target] : (!stored ? "created" : null);
    return finish(base, action || (!stored ? "created" : null));
  }
  // 직원 본인 서명/거절
  if (!stored || stored.status !== "sent" || actor.empId == null || String(stored.empId) !== String(actor.empId)) return keep();
  if (!_menuPermsAllow("my-contracts", actor)) return keep();
  if (incoming.status === "signed") {
    const name = String(incoming.signatureName || "").trim();
    if (!name || name.length > 50 || !actorEmp || name !== String(actorEmp.name || "").trim()) return keep();
    const sig = incoming.signatureData == null ? "" : String(incoming.signatureData);
    if (sig && (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) || sig.length > 150000)) return keep();
    return finish({ ...stored, status: "signed", signedAt: nowIso, signatureName: name, signatureData: sig, signedHash: stored.contentHash }, "signed");
  }
  if (incoming.status === "declined") {
    const reason = String(incoming.declineReason || "").trim();
    if (!reason || reason.length > 500) return keep();
    return finish({ ...stored, status: "declined", declineReason: reason }, "declined");
  }
  return keep();
}
function _sanitizeGatedRecord(field, incoming, stored, actor, actorEmp, settings, approvalDocForGate, targetEmp, engagementSurveys, reviewOwnerEmp) {
  const rule = _APPROVAL_GATED_FIELDS[field];
  if (!rule || !incoming) return incoming;
  // ownField 기반 권한은 incoming 값만 보면 기존 타인 레코드의 id를 재사용하면서 owner를
  // 자기 id로 바꿔 덮어쓰는 우회가 가능하다. 역할 기반 관리 권한이 없는 사용자는 저장본의
  // 소유자도 반드시 본인이어야 하고, 소유자 필드는 변경할 수 없다.
  const writeRule = _WRITE_GATED_FIELDS[field];
  if (stored && writeRule?.ownField && !writeRule.roles.includes(actor?.role)) {
    const ownerField = writeRule.ownField;
    if (String(stored[ownerField]) !== String(actor?.empId) || String(incoming[ownerField]) !== String(stored[ownerField])) return { ...stored };
  }
  if (field === "personalTasks") {
    const title = String(incoming.title || "").trim().slice(0, 120);
    if (!title) return stored ? { ...stored } : null;
    incoming = { ...incoming, ownerId: String(actor?.empId || ""), title,
      dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(incoming.dueDate || "")) ? incoming.dueDate : "",
      priority: ["high", "normal", "low"].includes(incoming.priority) ? incoming.priority : "normal",
      status: ["todo", "doing", "done"].includes(incoming.status) ? incoming.status : "todo",
      memo: String(incoming.memo || "").trim().slice(0, 500), createdAt: stored?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
  }
  if (field === "workReports") {
    if (stored?.status === "submitted") return { ...stored };
    const summary = String(incoming.summary || "").trim().slice(0, 3000), nextPlan = String(incoming.nextPlan || "").trim().slice(0, 1500);
    const periodStart = String(incoming.periodStart || ""), periodEnd = String(incoming.periodEnd || "");
    if (!summary || !nextPlan || !/^\d{4}-\d{2}-\d{2}$/.test(periodStart) || !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd) || periodEnd < periodStart) return stored ? { ...stored } : null;
    const status = incoming.status === "submitted" ? "submitted" : "draft", now = new Date().toISOString();
    incoming = { ...incoming, authorId: String(actor?.empId || ""), authorName: actorEmp?.name || actor?.loginId || "",
      dept: actorEmp?.dept || "", team: actorEmp?.team || "", periodType: incoming.periodType === "weekly" ? "weekly" : "daily",
      periodStart, periodEnd, summary, blockers: String(incoming.blockers || "").trim().slice(0, 1500), nextPlan, status,
      submittedAt: status === "submitted" ? (stored?.submittedAt || now) : null, createdAt: stored?.createdAt || now, updatedAt: now };
  }
  if (field === "employmentRecords") {
    if ([incoming.startDate, incoming.endDate, incoming.decisionDate].some(value => value && !_validCalendarDate(value))) return stored ? { ...stored } : null;
    const type = ["contract", "discipline"].includes(incoming.type) ? incoming.type : "";
    const status = ["active", "closed", "expired"].includes(incoming.status) ? incoming.status : "active";
    const shortText = (value, max) => String(value == null ? "" : value).trim().slice(0, max);
    const date = value => _validCalendarDate(value) ? String(value) : "";
    const now = new Date().toISOString();
    const reviewStatus = type === "contract" ? (incoming.reviewStatus ?? stored?.reviewStatus ?? "open") : "open";
    const reviewDecision = type === "contract" ? (incoming.reviewDecision ?? stored?.reviewDecision ?? "pending") : "pending";
    if (!["open", "completed"].includes(reviewStatus) || !["pending", "renew", "end"].includes(reviewDecision)) return stored ? { ...stored } : null;
    const reviewOwnerId = type === "contract" ? shortText(incoming.reviewOwnerId ?? stored?.reviewOwnerId, 120) : "";
    const reviewNote = type === "contract" ? shortText(incoming.reviewNote ?? stored?.reviewNote, 500) : "";
    if (reviewStatus === "completed" && (!reviewOwnerId || reviewDecision === "pending")) return stored ? { ...stored } : null;
    // 담당자는 요청 본문이 아닌 저장된 같은 회사 직원 원장에서 검증한다.
    // 기존 레거시 담당자를 단순히 다시 저장하는 경우는 허용하되, 담당자 변경이나
    // 완료 전이에는 현재 활성 관리자여야 한다.
    const ownerNeedsValidation = type === "contract" && reviewOwnerId &&
      (reviewOwnerId !== String(stored?.reviewOwnerId || "") || (reviewStatus === "completed" && stored?.reviewStatus !== "completed"));
    if (ownerNeedsValidation && (!reviewOwnerEmp || reviewOwnerEmp.role !== "admin" || reviewOwnerEmp.active === false || !_menuPermsAllow("employment-records", reviewOwnerEmp))) return stored ? { ...stored } : null;
    const reviewChanged = type === "contract" && (reviewOwnerId !== String(stored?.reviewOwnerId || "") || reviewStatus !== (stored?.reviewStatus || "open") || reviewDecision !== (stored?.reviewDecision || "pending") || reviewNote !== String(stored?.reviewNote || ""));
    const reviewEvents = Array.isArray(stored?.reviewEvents) ? [...stored.reviewEvents] : [];
    if (reviewChanged) {
      reviewEvents.push({ at: now, actorId: String(actor?.empId || ""), ownerId: reviewOwnerId, status: reviewStatus, decision: reviewDecision });
    }
    incoming = { ...incoming, employeeId: shortText(incoming.employeeId, 120), type, title: shortText(incoming.title, 120), status,
      startDate: date(incoming.startDate), endDate: date(incoming.endDate), decisionDate: date(incoming.decisionDate),
      note: shortText(incoming.note, 1000), documentRef: shortText(incoming.documentRef, 200),
      reviewOwnerId, reviewStatus, reviewDecision, reviewNote, reviewEvents,
      reviewedAt: reviewStatus === "completed" ? (reviewChanged ? now.slice(0, 10) : stored?.reviewedAt || now.slice(0, 10)) : "",
      createdAt: stored?.createdAt || now, createdBy: stored?.createdBy || String(actor?.empId || ""),
      updatedAt: now, updatedBy: String(actor?.empId || "") };
    if (!incoming.employeeId || !type || !incoming.title) return stored ? { ...stored } : null;
    if (incoming.startDate && incoming.endDate && incoming.endDate < incoming.startDate) return stored ? { ...stored } : null;
    if (type === "contract" && !incoming.startDate) return stored ? { ...stored } : null;
    if (type === "discipline" && !incoming.decisionDate) return stored ? { ...stored } : null;
  }
  if (field === "learningCourses") {
    const txt = (value, max) => String(value == null ? "" : value).trim().slice(0, max);
    const date = value => _validCalendarDate(value) ? String(value) : "";
    const now = new Date().toISOString();
    const hours = Number(incoming.hours), capacity = Number(incoming.capacity), cost = Number(incoming.cost);
    incoming = { ...incoming, name: txt(incoming.name, 120), category: txt(incoming.category, 80), provider: txt(incoming.provider, 120),
      instructorName: txt(incoming.instructorName, 80), delivery: ["online", "offline", "blended"].includes(incoming.delivery) ? incoming.delivery : "offline",
      startDate: date(incoming.startDate), endDate: date(incoming.endDate), hours, capacity, cost,
      status: ["draft", "active", "closed"].includes(incoming.status) ? incoming.status : "draft",
      description: txt(incoming.description, 1000), internalNote: txt(incoming.internalNote, 500),
      createdAt: stored?.createdAt || now, createdBy: stored?.createdBy || String(actor?.empId || ""), updatedAt: now, updatedBy: String(actor?.empId || "") };
    if (!incoming.name || !incoming.category || !incoming.startDate || !incoming.endDate || incoming.endDate < incoming.startDate) return stored ? { ...stored } : null;
    if (!Number.isFinite(hours) || hours <= 0 || hours > 1000 || !Number.isInteger(capacity) || capacity < 1 || capacity > 10000 || !Number.isFinite(cost) || cost < 0 || cost > 1_000_000_000) return stored ? { ...stored } : null;
    if (stored?.status === "closed") return { ...stored };
  }
  if (field === "learningAssignments") {
    if ([incoming.assignedAt, incoming.dueDate, incoming.settledAt].some(value => value && !_validCalendarDate(value))) return stored ? { ...stored } : null;
    const txt = (value, max) => String(value == null ? "" : value).trim().slice(0, max);
    const date = value => _validCalendarDate(value) ? String(value) : "";
    const now = new Date().toISOString(), status = ["assigned", "in_progress", "completed", "cancelled"].includes(incoming.status) ? incoming.status : "assigned";
    const score = incoming.score === "" || incoming.score == null ? null : Number(incoming.score);
    const approvedCost = Number(incoming.approvedCost || 0);
    const settlementStatus = ["not_required", "pending", "settled"].includes(incoming.settlementStatus)
      ? incoming.settlementStatus : (approvedCost > 0 ? "pending" : "not_required");
    const settlementBase = stored ? Number(stored.approvedCost || 0) : approvedCost;
    const settledAmount = settlementStatus === "settled"
      ? Number(incoming.settledAmount === "" || incoming.settledAmount == null ? (stored?.settledAmount ?? settlementBase) : incoming.settledAmount)
      : 0;
    // 수료 핵심정보는 감사 이력이므로 불변이지만, 증빙 정산은 수료 후에도 마감할 수 있다.
    if (stored?.status === "completed") {
      return { ...stored, settlementStatus, settledAt: settlementStatus === "settled" ? (date(incoming.settledAt) || now.slice(0, 10)) : "", settledAmount,
        settlementNote: txt(incoming.settlementNote, 500), updatedAt: now, updatedBy: String(actor?.empId || "") };
    }
    incoming = { ...incoming, courseId: txt(incoming.courseId, 120), empId: txt(incoming.empId, 120), status,
      assignedAt: stored?.assignedAt || date(incoming.assignedAt) || now.slice(0, 10), dueDate: date(incoming.dueDate),
      completedAt: status === "completed" ? (date(incoming.completedAt) || now.slice(0, 10)) : "",
      score, certificateNo: txt(incoming.certificateNo, 120), evidenceRef: txt(incoming.evidenceRef, 200), note: txt(incoming.note, 500),
      source: txt(incoming.source, 40), sourceDocId: txt(incoming.sourceDocId, 120), approvedCost,
      costCenter: txt(incoming.costCenter, 100), settlementStatus,
      settledAt: settlementStatus === "settled" ? (date(incoming.settledAt) || now.slice(0, 10)) : "", settledAmount,
      settlementNote: txt(incoming.settlementNote, 500),
      createdAt: stored?.createdAt || now, createdBy: stored?.createdBy || String(actor?.empId || ""), updatedAt: now, updatedBy: String(actor?.empId || "") };
    // 승인문서에서 파생된 기준값은 이후 관리자 수정에도 결재 당시 값으로 고정한다.
    // 수강 상태·증빙·정산만 갱신할 수 있어야 원장과 결재 이력이 충돌하지 않는다.
    if (stored?.source === "approval") {
      for (const key of ["courseId", "empId", "assignedAt", "dueDate", "approvedCost", "costCenter", "source", "sourceDocId"]) incoming[key] = stored[key];
    }
    if (!incoming.courseId || !incoming.empId || !incoming.assignedAt) return stored ? { ...stored } : null;
    if (incoming.dueDate && incoming.dueDate < incoming.assignedAt) return stored ? { ...stored } : null;
    if (score != null && (!Number.isFinite(score) || score < 0 || score > 100)) return stored ? { ...stored } : null;
  }
  if (field === "learningAssignments" && !stored && approvalDocForGate &&
      _learningAssignmentMatchesApprovedDoc(incoming, approvalDocForGate)) return incoming;
  // payrollAdjustments는 admin 전용 필드지만, 복리후생 신청이 승인 완료되는
  // 순간 이 레코드를 만드는 것은 그 결재선의 "마지막 결재자"(대개 팀장·사업부장, admin이
  // 아님)다 — 그래서 이 정당한 파생 레코드가 role 게이팅에 걸려 항상 조용히 드롭되고
  // 있었다(2026-09-18 발견, PR#71 복리후생 신청 기능 감사). admin이 나중에 "급여 종합
  // 관리" 화면을 열어야만 _syncApprovedWelfareAdjustments()가 뒤늦게 복구해주는 안전망이
  // 있었지만, 아무도 그 화면을 제때 열지 않으면 그 달 급여에 영구히 반영되지 않는다.
  // 값 자체가 승인된 문서 내용과 완전히 일치할 때만(위조 불가) role과 무관하게 허용한다.
  if (field === "payrollAdjustments" && !stored && approvalDocForGate &&
      _welfareAdjustmentMatchesApprovedDoc(incoming, approvalDocForGate)) return incoming;
  if (field === "engagementSurveys") {
    if (stored?.status === "closed") return { ...stored };
    const questions = Array.isArray(incoming.questions) ? incoming.questions.slice(0, 10).map(q => ({
      id: String(q?.id || "").slice(0, 40), driver: String(q?.driver || "").slice(0, 40), text: String(q?.text || "").trim().slice(0, 300),
    })).filter(q => q.id && q.text) : [];
    if (!String(incoming.title || "").trim() || questions.length < 3) return stored ? { ...stored } : null;
    incoming = { ...incoming, title: String(incoming.title).trim().slice(0, 120), status: incoming.status === "closed" ? "closed" : "open", questions };
  }
  if (field === "engagementResponses") {
    const survey = (engagementSurveys || []).find(s => s && String(s.id) === String(incoming.surveyId));
    // 설문 기간은 한국 날짜 기준이다. UTC 날짜를 쓰면 한국 시간 00~09시에 '시작일=오늘'인 설문이 마감으로 거부된다.
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    if (!survey || survey.status === "closed" || (survey.startDate && survey.startDate > today) || (survey.endDate && survey.endDate < today)) {
      return stored ? { ...stored } : null;
    }
    const scores = {};
    for (const [key, value] of Object.entries(incoming.scores || {})) {
      const n = Number(value); if (/^[A-Za-z0-9_-]{1,40}$/.test(key) && Number.isFinite(n) && n >= 0 && n <= 10) scores[key] = Math.round(n);
    }
    if (!String(incoming.surveyId || "") || !Object.keys(scores).length) return stored ? { ...stored } : null;
    incoming = {
      ...incoming,
      empId: String(actor?.empId || ""),
      surveyId: String(incoming.surveyId).slice(0, 80),
      scores,
      comment: String(incoming.comment || "").trim().slice(0, 1000),
      submittedAt: stored?.submittedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
  if (field === "engagementActions") {
    const isAdmin = actor?.role === "admin";
    const canManageStored = !stored || isAdmin ||
      (actor?.role === "director" && stored.scope !== "company" && stored.dept === actorEmp?.dept) ||
      (actor?.role === "leader" && stored.scope === "team" && stored.dept === actorEmp?.dept && stored.team === actorEmp?.team);
    if (!canManageStored) return stored ? { ...stored } : null;
    // 완료된 계획의 성과·근거·점검 이력은 조직 실행의 감사 기록이다. 일반 전체 상태
    // 저장으로 재오픈하거나 내용을 바꿀 수 없게 최종 상태를 고정한다.
    if (stored?.status === "done") return { ...stored };
    const survey = (Array.isArray(engagementSurveys) ? engagementSurveys : []).find(s => String(s?.id) === String(incoming.surveyId || stored?.surveyId || ""));
    if (!survey) return stored ? { ...stored } : null;
    const status = ["open", "in_progress", "done"].includes(incoming.status) ? incoming.status : "open";
    const scope = stored?.scope || (isAdmin ? "company" : actor?.role === "director" ? "dept" : "team");
    const allowedDrivers = new Set((survey.questions || []).map(q => String(q?.id || "")).filter(Boolean));
    const requestedDriver = String(incoming.focusDriver || stored?.focusDriver || "").slice(0, 40);
    const storedCheckIns = Array.isArray(stored?.checkIns) ? stored.checkIns.slice(0, 50) : [];
    const requestedCheckIns = Array.isArray(incoming.checkIns) ? incoming.checkIns : [];
    const checkIns = storedCheckIns.map(item => ({ ...item }));
    // 과거 점검 기록은 감사 근거이므로 수정·삭제하지 못한다. 전체 상태 저장에서는
    // 저장본 뒤에 붙은 첫 신규 기록 하나만 받아 작성자와 작성시각을 서버가 고정한다.
    if (requestedCheckIns.length > storedCheckIns.length && checkIns.length < 50) {
      const added = requestedCheckIns[storedCheckIns.length] || {};
      const note = String(added.note || "").trim().slice(0, 1000);
      if (note) checkIns.push({
        id: String(added.id || `pulse-checkin-${Date.now()}`).slice(0, 100),
        note,
        nextStep: String(added.nextStep || "").trim().slice(0, 500),
        progress: Math.max(0, Math.min(100, Math.round(Number(added.progress) || 0))),
        authorId: String(actor?.empId || ""),
        authorName: actorEmp?.name || actor?.loginId || "",
        createdAt: new Date().toISOString(),
      });
    }
    const progress = status === "done" ? 100 : Math.max(0, Math.min(99, Math.round(Number(incoming.progress) || 0)));
    const outcome = String(incoming.outcome || stored?.outcome || "").trim().slice(0, 1000);
    const evidence = String(incoming.evidence || stored?.evidence || "").trim().slice(0, 1000);
    const effectiveness = Number.isInteger(Number(incoming.effectiveness)) && Number(incoming.effectiveness) >= 1 && Number(incoming.effectiveness) <= 5 ? Number(incoming.effectiveness) : (Number(stored?.effectiveness) || 0);
    if (status === "done" && stored?.status !== "done" && (!outcome || !effectiveness)) return stored ? { ...stored } : null;
    incoming = {
      ...incoming,
      surveyId: String(survey.id).slice(0, 80),
      title: String(incoming.title || "").trim().slice(0, 200),
      dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(incoming.dueDate || "")) ? incoming.dueDate : "",
      status,
      focusDriver: allowedDrivers.has(requestedDriver) ? requestedDriver : "",
      successMetric: String(incoming.successMetric || "").trim().slice(0, 500),
      nextCheckIn: /^\d{4}-\d{2}-\d{2}$/.test(String(incoming.nextCheckIn || "")) ? incoming.nextCheckIn : "",
      progress,
      checkIns,
      outcome: status === "done" ? outcome : "",
      evidence: status === "done" ? evidence : "",
      effectiveness: status === "done" ? effectiveness : 0,
      scope,
      dept: scope === "company" ? "" : (stored?.dept || actorEmp?.dept || ""),
      team: scope === "team" ? (stored?.team || actorEmp?.team || "") : "",
      ownerId: stored?.ownerId || String(actor?.empId || ""),
      ownerName: stored?.ownerName || actorEmp?.name || actor?.loginId || "",
      createdAt: stored?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: status === "done" ? (stored?.completedAt || new Date().toISOString()) : "",
    };
    if (!incoming.surveyId || !incoming.title || !incoming.dueDate) return stored ? { ...stored } : null;
  }
  // talentDevPlans의 status는 전용 transition API만 바꿀 수 있다. 일반 /save는 전체
  // 배열을 싣기 때문에 여기서 상태 변경을 허용하면 전용 API의 상태/조직/CAS 검사를
  // 우회할 수 있다. 초회 생성 역시 반드시 draft로 시작한다.
  if (field === "talentDevPlans" && !actor?._talentTransition) {
    if (!stored && incoming.status !== "draft") incoming = { ...incoming, status: "draft" };
    if (stored && incoming.status !== stored.status) return { ...stored };
  }
  // 포지션 요청의 승인 상태와 신청자 신원은 전용 transition API만 변경한다. 일반 /save로
  // submitted/approved를 직접 주입하거나 다른 사람 명의로 신청하는 우회를 막고, 제출 이후
  // 원문은 승인 근거이므로 수정되지 않게 동결한다.
  if (field === "positionRequests" && !actor?._positionRequestTransition) {
    if (!stored) {
      incoming = {
        ...incoming,
        requestedBy: String(actor?.empId || ""),
        requestedByName: actorEmp?.name || actor?.loginId || "",
        status: "draft",
      };
    } else {
      if (String(incoming.requestedBy) !== String(stored.requestedBy)) incoming = { ...incoming, requestedBy: stored.requestedBy, requestedByName: stored.requestedByName };
      if (stored.status !== "draft" || (incoming.status || "draft") !== stored.status) return { ...stored };
    }
  }
  // 전략적 인력계획은 운영 원장을 바꾸지 않는 샌드박스지만, 승인 결과 자체는 예산·채용
  // 의사결정의 근거가 된다. 따라서 신규 레코드는 draft로만 시작하고 승인된 시나리오는
  // 일반 /save 요청으로 수정하거나 이전 상태로 되돌릴 수 없게 한다. 정상 UI의 단계 전환은
  // draft -> review -> approved 순서뿐이므로 그 외 점프·역전도 저장 시 서버에서 원복한다.
  if (field === "workforceScenarios") {
    const incomingStatus = incoming.status || "draft";
    if (!stored && incomingStatus !== "draft") incoming = { ...incoming, status: "draft" };
    if (stored?.status === "approved") return { ...stored };
    if (stored) {
      const allowed = stored.status === incomingStatus ||
        (stored.status === "draft" && incomingStatus === "review") ||
        (stored.status === "review" && incomingStatus === "approved");
      if (!allowed) return { ...stored };
      if (stored.status !== incomingStatus) {
        const stable = value => {
          const { status, updatedAt, _rev, ...rest } = value || {};
          return JSON.stringify(rest);
        };
        if (stable(stored) !== stable(incoming)) return { ...stored };
      }
    }
  }
  // 급여명세서: 이미 확정(confirmed=true)된 레코드는 절대 변경할 수 없다. 확정 취소 UI
  // 자체가 없어(confirmPayslip은 단방향) 정상 화면은 confirmed 레코드를 다시 건드리지
  // 않지만(성과급 반영 등도 이미 클라이언트에서 !p.confirmed로 걸러 재계산을 피함),
  // payslips는 admin 역할이면 통과되는 role 게이팅뿐이라 /save를 직접 호출하면 admin
  // 권한만으로 이미 확정된(다른 관리자가 만들었을 수도 있는) 급여 숫자를 조용히
  // 덮어쓸 수 있었다(2026-09-17 성과보상 연동 감사에서 발견 — UI의 "확정 급여 보호"가
  // 서버에는 없었음). role 위조가 아니라 확정 후 데이터 무결성을 지키는 것이 목적이라
  // _WRITE_GATED_FIELDS의 role/menuPerms 게이팅과 독립적으로 항상 적용한다.
  if (field === "payslips" && stored?.confirmed) return { ...stored };
  // compSessions: _WRITE_GATED_FIELDS 상의 기본 규칙(admin, pageIds:"eval-ops")보다 먼저
  // 평가한다 — director/leader는 "eval-ops"(admin 전용 화면) 메뉴 권한이 아니라 이미
  // 갖고 있는 "comp-eval" 메뉴 권한을 기준으로, 자기 하위조직원(targetEmp)에 한해서만
  // 허용한다(_canManageCompSessionTarget 주석 참고).
  if (field === "laborContracts") return _sanitizeLaborContract(incoming, stored, actor, actorEmp);
  if (field === "compSessions") {
    if (stored && JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
    const pageOk = actor && actor.role === "admin"
      ? _menuPermsAllow("eval-ops", actor)
      : _menuPermsAllow("comp-eval", actor);
    if (pageOk && _canManageCompSessionTarget(actor, actorEmp, targetEmp)) return incoming;
    return stored ? { ...stored } : null;
  }
  // 경비/초과근무는 신청 후 화면에서 원문을 수정하지 않는다. 예전의 decided 상태만
  // 검사하는 규칙은 같은 ID의 타인 신청 금액·시간을 바꾸거나 승인 후 원금을 고치는
  // 요청을 통과시켰다. 저장본의 신청자·상태를 기준으로 합법적인 승인 전이만 반영한다.
  if (field === "expenseClaims" || field === "overtimeRequests") {
    if (stored && JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
    const pageId = field === "expenseClaims" ? "expense-claims" : "overtime-req";
    if (!stored) {
      if (!_menuPermsAllow(pageId, actor)) return null;
      if (actor?.role === "admin") {
        // 지급은 전표와 청구를 함께 처리하는 전용 API만 허용한다. 신뢰된 서버 스냅샷
        // 복원은 기존 paid 기록을 되살릴 수 있지만 일반 /save 신규 삽입은 불가하다.
        if (field === "expenseClaims" && incoming.status === "paid" && !actor._trustedRestore) return null;
        return incoming;
      }
      if (field === "expenseClaims") {
        const items = incoming.items;
        if (actor?.empId == null || !actorEmp || String(incoming.empId) !== String(actor.empId) ||
            incoming.status !== "pending" || typeof incoming.title !== "string" ||
            !incoming.title.trim() || incoming.title.length > 200 || !Array.isArray(items) ||
            items.length < 1 || items.length > 100) return null;
        let sum = 0;
        for (const item of items) {
          const amount = Number(item?.amount);
          if (!item || !_isValidDateStr(item.date) || !Number.isFinite(amount) || amount <= 0 ||
              amount > 999999999999 || _round2(amount) !== amount) return null;
          sum += amount;
        }
        const total = Number(incoming.total);
        if (!Number.isFinite(total) || total <= 0 || total > 999999999999 || _round2(sum) !== _round2(total)) return null;
        const now = new Date().toISOString();
        return { ...incoming, empId: actor.empId, empName: actorEmp.name || "",
          dept: actorEmp.dept || "", team: actorEmp.team || "",
          total: _round2(sum), status: "pending", createdAt: now, updatedAt: now };
      }
      return actor?.empId != null && String(incoming.empId) === String(actor.empId) && incoming.status === "pending"
        ? incoming : null;
    }
    if (field === "expenseClaims") {
      if (actor?.role !== "admin" || !_menuPermsAllow("expense-admin", actor)) return { ...stored };
      if (stored.status === "pending" && ["approved", "rejected"].includes(incoming.status)) {
        return { ...stored, status: incoming.status, approvedBy: incoming.approvedBy,
          approvedAt: incoming.approvedAt, rejectReason: incoming.status === "rejected" ? incoming.rejectReason : stored.rejectReason,
          updatedAt: incoming.updatedAt };
      }
      if (stored.status === "approved" && incoming.status === "paid" && actor._trustedRestore) {
        return { ...stored, status: "paid", paidAt: incoming.paidAt, payMethod: incoming.payMethod,
          paidBy: incoming.paidBy, voucherId: incoming.voucherId, voucherNo: incoming.voucherNo,
          updatedAt: incoming.updatedAt };
      }
      return { ...stored };
    }
    if (stored.status !== "pending" || !["approved", "rejected"].includes(incoming.status) ||
        !_menuPermsAllow("overtime-req", actor) || !_otCanApproveServer(stored, actor, actorEmp)) return { ...stored };
    return { ...stored, status: incoming.status, approvedBy: incoming.approvedBy,
      approvedAt: incoming.approvedAt, rejectReason: incoming.status === "rejected" ? incoming.rejectReason : stored.rejectReason,
      updatedAt: incoming.updatedAt };
  }
  if (field === "certRequests") {
    if (stored && JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
    if (!stored) {
      if (!_menuPermsAllow("certificate", actor)) return null;
      if (actor?.role === "admin") return incoming; // 관리자 이관·초기 적재
      return actor?.empId != null && String(incoming.empId) === String(actor.empId) && incoming.status === "pending"
        ? incoming : null;
    }
    // 발급 신청 본문과 신청자 신원은 제출 후 동결. 관리자도 대기→승인/반려
    // 전이와 처리 메타데이터만 쓸 수 있고, 처리된 신청은 다시 변경할 수 없다.
    if (actor?.role !== "admin" || !_menuPermsAllow("certificate", actor) ||
        stored.status !== "pending" || !["approved", "rejected"].includes(incoming.status)) return { ...stored };
    return { ...stored, status: incoming.status, processedAt: incoming.processedAt,
      processedBy: actor.empId, processedByName: actorEmp?.name || actor.loginId || "",
      rejectReason: incoming.status === "rejected" ? incoming.rejectReason : stored.rejectReason,
      updatedAt: incoming.updatedAt };
  }
  // 복지포인트는 부여/사용 모두 잔액의 근거가 되는 원장이다. 새 기록만 권한·잔액
  // 검사를 거쳐 추가하고, 기존 기록은 관리자도 수정하지 않는다(정정은 상쇄 기록으로).
  if (field === "welfarePoints" && stored && JSON.stringify(stored) !== JSON.stringify(incoming)) {
    return { ...stored };
  }
  // OKR(Epic C) — 소유자(ownerId)는 명의 도용 방지를 위해 절대 바꿀 수 없다(approvalDocs의
  // 결재자 신원 변경 차단과 동일한 발상). 신규 레코드는 본인(또는 admin) 명의로만, 항상
  // draft로 시작(승인 상태를 직접 주입하는 것을 차단). 상태 전이는 draft→pending(본인만
  // 제출)·pending→approved/rejected(직속 매니저 또는 admin만 승인/반려)만 허용하고, 그 외
  // 임의 전이(예: approved를 직접 draft로 되돌리기)는 차단한다. 상태 변경이 없는 일반 편집
  // (제목·설명·KR·코멘트·첨부파일)은 소유자 또는 admin만 — 이미 승인된 목표의 KR 목표치를
  // 조용히 바꿔 "달성"으로 보이게 하는 등의 위험은 이번 MVP 범위에서는 UI 경고로만 안내하고
  // 서버에서 하드블록하지 않는다(범위를 좁혀 복잡도를 낮춤, 코멘트에 명시).
  if (field === "okrObjectives") {
    if (stored && String(incoming.ownerId) !== String(stored.ownerId)) {
      incoming = { ...incoming, ownerId: stored.ownerId, ownerName: stored.ownerName };
    }
    const isAdmin = actor && actor.role === "admin";
    const ownerId = incoming.ownerId ?? stored?.ownerId;
    const isOwner = actor && String(actor.empId) === String(ownerId);
    if (!stored) {
      if (!isOwner && !isAdmin) return null;
      return { ...incoming, ownerId: actor.empId, ownerName: actorEmp?.name || actor.loginId || "", status: "draft" };
    }
    const prevStatus = stored.status || "draft", nextStatus = incoming.status || "draft";
    if (nextStatus !== prevStatus) {
      if (prevStatus === "draft" && nextStatus === "pending") {
        if (!isOwner && !isAdmin) return { ...stored };
      } else if (prevStatus === "pending" && (nextStatus === "approved" || nextStatus === "rejected")) {
        if (!isAdmin && !_okrIsManagerOf(actor, actorEmp, targetEmp)) return { ...stored };
      } else {
        return { ...stored };
      }
    } else if (!isOwner && !isAdmin) {
      return { ...stored };
    }
    return incoming;
  }
  if (field === "trainingEnrollments") {
    // 신청/대기/취소/설문은 본인(empId)이 스스로 할 수 있지만, "완료 처리"(status:"completed")는
    // 실제 출석·이수 확인이 필요한 관리자 전용 동작(renderTrainingAdminPage의 "선택 완료 처리")
    // 이다 — 이 체크가 없으면 위 ownField 공용 가드(본인 레코드인지만 확인, 어떤 상태로
    // 바꾸는지는 제한하지 않음)만으로는 member가 직접 /save로 자기 신청을 completed로 바꿔
    // 이수율·교육비 집계를 조작할 수 있다.
    const isAdmin = actor && actor.role === "admin";
    if (!isAdmin && incoming.status === "completed" && stored?.status !== "completed") return stored ? { ...stored } : null;
  }
  if (rule.record) {
    // 바뀌지 않은 레코드는 그대로 통과(매 저장마다 전체 배열이 재전송되므로 대부분이 여기).
    if (stored && JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
    if (rule.record(incoming, actor, actorEmp, settings)) return incoming;
    return stored ? { ...stored } : null;
  }
  const prevStatus = stored ? stored.status : "pending";
  if (incoming.status === prevStatus) return incoming;
  if (!rule.decided.includes(incoming.status)) return incoming;   // 신청·취소 등은 그대로
  if (rule.can(incoming, actor, actorEmp)) return incoming;
  // 권한 없는 승인/반려 — 저장된 레코드로 되돌린다(신규 레코드면 pending으로).
  return stored ? { ...stored } : { ...incoming, status: "pending" };
}
// 복지포인트 잔액 초과 사용 차단. 클라이언트(doUseWelfare)가 잔액을 계산해 막고 있지만
// 서버 재검증이 없어, 두 세션에서 거의 동시에 사용하면 둘 다 통과해 잔액이 마이너스로
// 내려갈 수 있었다. 저장 직전에 그 직원·그 연도의 부여/사용 합계를 다시 계산해 초과분을
// 걸러낸다(관리자 저장은 정산·조정 목적일 수 있어 그대로 둔다). 이 검사가 원자적인 이유는
// 호출부가 반드시 _withSaveLock + 회사별 _withDistributedSaveLock 안에 있기 때문이다.
// 이 잠금 밖에서 호출하면 두 요청이 같은 storedList를 읽어 다시 초과 사용될 수 있으므로,
// 별도 복지포인트 저장 경로를 추가할 때도 같은 논리 키 잠금을 반드시 공유해야 한다.
function _dropOverspentWelfare(incomingList, storedList, actor) {
  if (!Array.isArray(incomingList) || !actor || actor.role === "admin") return incomingList;
  const storedIds = new Set((storedList || []).map(r => String(r.id)));
  const newUses = incomingList.filter(r => r && r.type === "use" && !storedIds.has(String(r.id)));
  if (!newUses.length) return incomingList;
  const sumOf = (list, empId, year, type) => (list || [])
    .filter(r => r && String(r.empId) === String(empId) && r.type === type && String(r.year) === String(year))
    .reduce((s, r) => s + (Number(r.points) || 0), 0);
  const rejected = new Set();
  for (const u of newUses) {
    const grants = sumOf(storedList, u.empId, u.year, "grant");
    const usedBefore = sumOf(storedList, u.empId, u.year, "use");
    const usedNewAccepted = newUses
      .filter(x => x !== u && !rejected.has(String(x.id)) && String(x.empId) === String(u.empId) && String(x.year) === String(u.year))
      .reduce((s, x) => s + (Number(x.points) || 0), 0);
    if (usedBefore + usedNewAccepted + (Number(u.points) || 0) > grants) rejected.add(String(u.id));
  }
  if (!rejected.size) return incomingList;
  return incomingList.filter(r => !(r && rejected.has(String(r.id))));
}
// 같은 회의실·겹치는 시간대 예약을 서버에서도 거부한다. 클라이언트(_roomConflicts)는
// 이미 같은 로직으로 이중예약을 막고 있지만, 화면을 거치지 않고 /save를 직접 호출하면
// 이 검사 자체가 없어 같은 회의실·같은 시간대에 서로 다른 예약이 그대로 저장됐다.
// 알고리즘은 _roomConflicts와 동일 — allDay/날짜범위/시간대 겹침을 그대로 재현한다.
function _roomReservationConflicts(rec, storedList, excludeId) {
  return (storedList || []).some(r => {
    if (!r) return false;
    if (excludeId != null && String(r.id) === String(excludeId)) return false;
    if (r.roomId !== rec.roomId) return false;
    const rEnd = r.endDate || r.date;
    const startDate = rec.date, endDate = rec.endDate || rec.date;
    if (endDate < r.date || startDate > rEnd) return false;
    if (rec.allDay || r.allDay) return true;
    if (startDate !== endDate || r.date !== rEnd) return true;
    return r.startTime < rec.endTime && r.endTime > rec.startTime;
  });
}
// 교육 배정의 중복·정원 검사는 UI만 믿을 수 없다. 두 관리자가 동시에 저장하거나
// /save를 직접 호출해도 같은 회사의 저장 잠금 안에서 기존 배정 전체를 기준으로 판단한다.
// cancelled는 자리를 차지하지 않으며, 수정 중인 자기 자신은 중복/정원 집계에서 제외한다.
function _learningAssignmentFits(rec, assignments, courses) {
  const course = (courses || []).find(c => c && String(c.id) === String(rec.courseId));
  if (!course) return false;
  const active = (assignments || []).filter(a => a && a.status !== "cancelled" && String(a.id) !== String(rec.id));
  if (rec.status !== "cancelled" && active.some(a => String(a.courseId) === String(rec.courseId) && String(a.empId) === String(rec.empId))) {
    return false;
  }
  const capacity = Number(course.capacity);
  if (rec.status !== "cancelled" && Number.isInteger(capacity) && capacity > 0) {
    const occupied = active.filter(a => String(a.courseId) === String(rec.courseId)).length;
    if (occupied >= capacity) return false;
  }
  return true;
}
const _HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// OKR 상위목표(parentOkrId) 연계 검증 — scope 계층: personal(0) < team(1) < company(2),
// 부모는 자식보다 더 높은 랭크여야 한다(회사 OKR은 랭크가 가장 높아 자동으로 부모를 가질 수
// 없게 된다). _validateFieldValues('okrObjectives', ...) 안에 넣지 않고 별도 함수로 뗀
// 이유: 그 함수는 같은 요청에 실린 "형제" okrObjectives 레코드(예: 방금 만든 회사 OKR과,
// 그걸 parentOkrId로 지정하며 같은 디바운스 구간에 함께 저장되는 팀 OKR)를 모르는 storedList
// (JSON모드는 이전에 저장된 값만)만 받는다 — 이 상태로 존재검사를 하면 신규 형제 레코드가
// 거짓으로 실패해 그대로 드롭될 위험이 있다(1차 패스가 검증 실패를 레코드 전체 드롭/되돌림으로
// 처리하기 때문, workforcePositions의 중복코드 검사와 달리 이 존재검사는 storedList만으로도
// 쉽게 거짓 실패한다). 그래서 parentOkrId는 호출부가 "이 레코드 + 형제까지 포함한 전체 후보
// 목록"을 직접 구성해 넘기도록 분리한다(JSON모드는 배치 축적 2차 패스, Postgres모드는 매
// 아이템 직전에 다시 조회하는 쿼리 — 트랜잭션이 자신의 앞선 INSERT를 그대로 보는 특성 활용).
// 위반 시 parentOkrId 필드만 되돌리고(신규면 null) 나머지 레코드는 그대로 둔다 — 다른 필드
// 위조 방어(role/salary/birth/address 등)와 동일한 "해당 필드만 되돌림" 원칙.
const _OKR_SCOPE_RANK = { personal: 0, team: 1, company: 2 };
function _okrParentLinkValid(rec, basis) {
  if (rec.parentOkrId == null || rec.parentOkrId === "") return true;
  if (String(rec.parentOkrId) === String(rec.id)) return false;
  const parent = Array.isArray(basis) ? basis.find(o => o && String(o.id) === String(rec.parentOkrId)) : null;
  if (!parent) return false;
  if (Number(parent.year) !== Number(rec.year)) return false;
  const childRank = _OKR_SCOPE_RANK[rec.scope || "personal"] ?? 0;
  const parentRank = _OKR_SCOPE_RANK[parent.scope || "personal"] ?? 0;
  return parentRank > childRank;
}
// 화면 폼은 값을 제한하지만(예: <input type=number min=1 max=24>, 시작<종료 검사) 이
// 범용 blob 동기화(/save) 경로는 위 승인 게이팅(권한) 통과 이후에도 값 자체의 범위·형식은
// 전혀 검증하지 않아, API를 직접 호출하면 오염된 값이 그대로 저장돼 아래 화면들의 합계·
// 평균 계산에 그대로 쓰였다(각 분기 주석에 실측 결과 기록). 위반 시 false를 반환해
// 호출부가 그 레코드를 저장본으로 되돌리거나(신규면 드롭) 하도록 한다 — 승인 게이팅과
// 동일하게 "이 레코드만 되돌리고 나머지 정상 변경은 그대로 저장"하는 원칙을 따른다.
function _validateFieldValues(field, rec, storedList) {
  if (!rec) return true;
  if (field === "employmentRecords") {
    if (!["contract", "discipline"].includes(rec.type)) return false;
    if (!["active", "closed", "expired"].includes(rec.status)) return false;
    if (!rec.employeeId || typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 120) return false;
    if ([rec.startDate, rec.endDate, rec.decisionDate].some(value => value && !_validCalendarDate(value))) return false;
    if (rec.startDate && rec.endDate && rec.endDate < rec.startDate) return false;
    if (rec.type === "contract" && !rec.startDate) return false;
    if (rec.type === "discipline" && !rec.decisionDate) return false;
    if (rec.type === "contract" && (!["open", "completed"].includes(rec.reviewStatus || "open") || !["pending", "renew", "end"].includes(rec.reviewDecision || "pending"))) return false;
    if (rec.type === "contract" && rec.reviewStatus === "completed" && (!rec.reviewOwnerId || rec.reviewDecision === "pending" || !_validCalendarDate(rec.reviewedAt))) return false;
  } else if (field === "learningCourses") {
    if (!rec.name || !rec.category || !rec.startDate || !rec.endDate || rec.endDate < rec.startDate) return false;
    if (!_validCalendarDate(rec.startDate) || !_validCalendarDate(rec.endDate)) return false;
    if (!["draft", "active", "closed"].includes(rec.status) || !["online", "offline", "blended"].includes(rec.delivery)) return false;
    if (!Number.isFinite(Number(rec.hours)) || Number(rec.hours) <= 0 || Number(rec.hours) > 1000) return false;
    if (!Number.isInteger(Number(rec.capacity)) || Number(rec.capacity) < 1 || Number(rec.capacity) > 10000) return false;
  } else if (field === "learningAssignments") {
    if (!rec.courseId || !rec.empId || !["assigned", "in_progress", "completed", "cancelled"].includes(rec.status)) return false;
    if (!_validCalendarDate(rec.assignedAt) || rec.dueDate && !_validCalendarDate(rec.dueDate)) return false;
    if (rec.score != null && (!Number.isFinite(Number(rec.score)) || Number(rec.score) < 0 || Number(rec.score) > 100)) return false;
    if (!Number.isFinite(Number(rec.approvedCost ?? 0)) || Number(rec.approvedCost ?? 0) < 0 || Number(rec.approvedCost ?? 0) > 1_000_000_000) return false;
    if (!["not_required", "pending", "settled"].includes(rec.settlementStatus || "not_required")) return false;
    if (rec.settlementStatus === "settled" && !_validCalendarDate(rec.settledAt)) return false;
    if (!Number.isFinite(Number(rec.settledAmount ?? 0)) || Number(rec.settledAmount ?? 0) < 0 || Number(rec.settledAmount ?? 0) > 1_000_000_000) return false;
    if (storedList && !Array.isArray(storedList) && !_learningAssignmentFits(rec, storedList.assignments, storedList.courses)) return false;
  } else if (field === "overtimeRequests") {
    // hours는 승인 후 급여 계산의 초과근무수당(otReqAllowance = hours * 시급 * 배율)에
    // 그대로 곱해진다 — 실측: API로 hours:9999를 제출하면 검증 없이 그대로 저장됨(승인
    // 자체는 본인이 아닌 리더 이상만 가능하지만, 승인자가 화면상 값을 못 알아채고 승인하면
    // 그 즉시 수당이 왜곡된다). 클라이언트(_otCalcHours)도 항상 0<hours<=24(30분 단위)만
    // 만들어내므로 서버도 동일 범위로 제한한다.
    const hrs = Number(rec.hours);
    if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 24) return false;
  } else if (field === "attendanceRecords") {
    // checkIn/checkOut은 "HH:mm" 문자열을 그대로 split(":")해 근무시간(분)을 계산하는 데
    // 쓰인다 — 실측: checkOut을 "99:99"로 보내면 검증 없이 저장되고, 이후 급여/근태 화면의
    // 근무시간 합산에서 (99*60+99)-(0*60+0)=6039분(≈100시간)으로 잡혀 실제 8시간짜리 근무가
    // 100시간 근무로 부풀려짐. 00:00~23:59 형식만 허용(빈 값은 "아직 체크 안 함"으로 허용).
    const timeOk = (t) => t === "" || t == null || _HHMM_RE.test(String(t));
    if (!timeOk(rec.checkIn) || !timeOk(rec.checkOut)) return false;
  } else if (field === "compResponses") {
    // answers는 {문항id: 1~5점}이며 항목평균(itemAvgs)·전체평균 계산에 그대로 쓰인다 —
    // 실측: 문항 점수를 999로 보내면 검증 없이 저장되고 그 항목 평균이 왜곡된다.
    const answers = rec.answers;
    if (answers && typeof answers === "object") {
      for (const v of Object.values(answers)) {
        if (v == null) continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 5) return false;
      }
    }
  } else if (field === "roomReservations") {
    // 시작<종료·날짜범위·이중예약을 서버에서도 검사(위 _roomReservationConflicts 주석 참고).
    if (!rec.allDay) {
      if (!_HHMM_RE.test(String(rec.startTime || "")) || !_HHMM_RE.test(String(rec.endTime || "")) || rec.startTime >= rec.endTime) return false;
    }
    const startDate = rec.date, endDate = rec.endDate || rec.date;
    if (!startDate || endDate < startDate) return false;
    if (_roomReservationConflicts(rec, storedList, rec.id)) return false;
  } else if (field === "leaveUsagePlans") {
    // items[].days는 화면에 "계획 합계"로 표시되고 잔여연차와 비교되는 참고용 계획 수치다
    // (실제 연차 차감은 approvalDocs의 승인된 연차 신청서에서 계산되어 이 필드가 잔액 자체를
    // 왜곡하지는 않지만, 날짜범위가 뒤집히거나 일수가 음수/비정상이면 계획 화면 자체가 깨진다).
    if (Array.isArray(rec.items)) {
      for (const it of rec.items) {
        if (!it) continue;
        if (it.startDate && it.endDate && it.endDate < it.startDate) return false;
        if (it.days != null) {
          const d = Number(it.days);
          if (!Number.isFinite(d) || d <= 0 || d > 366) return false;
        }
      }
    }
  } else if (field === "payrollAdjustments") {
    // 급여 조정은 최종 지급합계와 과세소득에 그대로 더해진다. 기존에는 역할/menuPerms만
    // 검사해 admin이 직접 /save를 호출하면 비정상 연월·NaN성 문자열·과도한 금액·빈 구분도
    // 저장할 수 있었다. 수동·복리후생·성과급 세 생성 경로가 공유하는 최소 스키마를 서버에도
    // 동일하게 적용해 UI 우회와 손상된 클라이언트 상태를 모두 차단한다.
    if (String(rec.empId ?? "").trim() === "") return false;
    const yr = Number(rec.year), mo = Number(rec.month), amount = Number(rec.amount);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) return false;
    if (!Number.isInteger(mo) || mo < 1 || mo > 12) return false;
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1_000_000_000_000) return false;
    const category = typeof rec.category === "string" ? rec.category.trim() : "";
    if (!category || category.length > 100) return false;
    if (rec.note != null && (typeof rec.note !== "string" || rec.note.length > 500)) return false;
    if (rec.source != null && (typeof rec.source !== "string" || !rec.source.trim() || rec.source.length > 80)) return false;
    if (rec.sourceKey != null && (typeof rec.sourceKey !== "string" || rec.sourceKey.length > 200)) return false;
    if (rec.taxable != null && typeof rec.taxable !== "boolean") return false;
  } else if (field === "yearEndSettlements") {
    // dependents(부양가족 수)는 인적공제 계산(1인당 150만원)에 그대로 곱해져 결정세액을
    // 좌우한다 — 비정상 값(음수·과도하게 큰 값)이 저장되면 그 직원의 세액 계산 전체가
    // 왜곡된다. year도 근태·급여 데이터가 존재하는 합리적 범위로 제한.
    const dep = Number(rec.dependents);
    if (rec.dependents != null && (!Number.isInteger(dep) || dep < 0 || dep > 20)) return false;
    const yr = Number(rec.year);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) return false;
    if (!rec.empId) return false;
  } else if (field === "scoreAdjustments") {
    // 가감점은 calcEmpFinalScore/calcCompGradesForAll에서 raw score에 그대로 더해져 상대평가
    // 순위에 직접 영향을 준다 — 비정상 값(NaN·과도한 점수)이 저장되면 등급 배분 전체가
    // 왜곡된다. 점수 척도(0~100, getGrade 임계값 기준)를 넘지 않도록 ±50으로 제한.
    if (String(rec.empId ?? "").trim() === "") return false;
    const yr = Number(rec.year), pts = Number(rec.points);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) return false;
    if (!Number.isFinite(pts) || pts === 0 || Math.abs(pts) > 50) return false;
    if (rec.type !== "kpi" && rec.type !== "comp") return false;
    const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
    if (!reason || reason.length > 300) return false;
  } else if (field === "successionPlans") {
    // 핵심직무 승계계획: 계획 유형·중요도·위험도 enum, 제목 필수, 후보 준비도 enum.
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 120) return false;
    if (!["position", "job", "incumbent"].includes(rec.planType || "position")) return false;
    if (!["high", "medium", "low"].includes(rec.criticality || "high")) return false;
    if (!["high", "medium", "low"].includes(rec.riskOfLoss || "medium")) return false;
    if (!["high", "medium", "low"].includes(rec.impactOfLoss || "medium")) return false;
    if (!["active", "inactive"].includes(rec.status || "active")) return false;
    if (rec.targetDate && !_validCalendarDate(rec.targetDate)) return false;
    if (rec.candidates != null) {
      if (!Array.isArray(rec.candidates) || rec.candidates.length > 50) return false;
      for (const c of rec.candidates) {
        if (!c || !c.empId) return false;
        if (!["ready_now", "years_1_2", "years_3_plus"].includes(c.readiness || "years_3_plus")) return false;
        if (!["high", "medium", "low"].includes(c.riskOfLoss || "medium")) return false;
        if (c.rank != null && (!Number.isInteger(Number(c.rank)) || Number(c.rank) < 1 || Number(c.rank) > 50)) return false;
      }
    }
  } else if (field === "jobSkillProfiles") {
    // 직무별 요구 스킬: 수준 1~5 정수, 가중치 0 초과 10 이하, 스킬명 중복 금지.
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 120) return false;
    if (!["active", "inactive"].includes(rec.status || "active")) return false;
    if (!Array.isArray(rec.skills) || rec.skills.length < 1 || rec.skills.length > 100) return false;
    const names = new Set();
    for (const sk of rec.skills) {
      if (!sk || typeof sk.name !== "string" || !sk.name.trim() || sk.name.length > 80) return false;
      if (!Number.isInteger(Number(sk.level)) || Number(sk.level) < 1 || Number(sk.level) > 5) return false;
      const w = sk.weight == null ? 1 : Number(sk.weight);
      if (!Number.isFinite(w) || w <= 0 || w > 10) return false;
      const key = sk.name.trim().toLowerCase();
      if (names.has(key)) return false;
      names.add(key);
    }
  } else if (field === "employeeSkillProfiles") {
    // 직원 검증 스킬: 대상 직원 필수, 수준 1~5 정수, 스킬명 중복 금지, 근거 길이 제한.
    if (!rec.empId) return false;
    if (!Array.isArray(rec.skills) || rec.skills.length < 1 || rec.skills.length > 100) return false;
    const names = new Set();
    for (const sk of rec.skills) {
      if (!sk || typeof sk.name !== "string" || !sk.name.trim() || sk.name.length > 80) return false;
      if (!Number.isInteger(Number(sk.level)) || Number(sk.level) < 1 || Number(sk.level) > 5) return false;
      if (sk.evidence != null && (typeof sk.evidence !== "string" || sk.evidence.length > 300)) return false;
      const key = sk.name.trim().toLowerCase();
      if (names.has(key)) return false;
      names.add(key);
    }
  } else if (field === "okrObjectives") {
    // OKR(Epic C): 핵심지표(KR)의 targetValue/currentValue는 진행률(currentValue/targetValue)
    // 계산에 직접 쓰이므로 숫자 범위를 검증한다. 댓글·첨부파일도 개수 상한을 둔다.
    if (!rec.ownerId) return false;
    const yr = Number(rec.year);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) return false;
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 200) return false;
    if (!["personal", "team", "company"].includes(rec.scope || "personal")) return false;
    if (!["draft", "pending", "approved", "rejected"].includes(rec.status || "draft")) return false;
    if (rec.krs != null) {
      if (!Array.isArray(rec.krs) || rec.krs.length > 10) return false;
      for (const kr of rec.krs) {
        if (!kr || typeof kr.title !== "string" || !kr.title.trim() || kr.title.length > 200) return false;
        if (kr.targetValue != null && !Number.isFinite(Number(kr.targetValue))) return false;
        if (kr.currentValue != null && !Number.isFinite(Number(kr.currentValue))) return false;
        if (Array.isArray(kr.checkIns) && kr.checkIns.length > 100) return false;
      }
    }
    if (rec.comments != null && (!Array.isArray(rec.comments) || rec.comments.length > 200)) return false;
    if (rec.attachments != null && (!Array.isArray(rec.attachments) || rec.attachments.length > 20)) return false;
    // parentOkrId의 모양(타입·길이)만 여기서 걸러낸다 — 실제 존재/연도일치/scope계층 검증은
    // 형제 레코드까지 봐야 해서 _okrParentLinkValid()로 분리돼 있다(위 주석 참고).
    if (rec.parentOkrId != null && (typeof rec.parentOkrId !== "string" || rec.parentOkrId.length > 120)) return false;
  } else if (field === "workforceScenarios") {
    if (typeof rec.name !== "string" || !rec.name.trim() || rec.name.length > 120) return false;
    const year = Number(rec.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) return false;
    if (!["draft", "review", "approved"].includes(rec.status || "draft")) return false;
    if (!Array.isArray(rec.actions) || rec.actions.length > 500) return false;
    if (rec.status !== "draft" && rec.actions.length === 0) return false;
    for (const action of rec.actions) {
      if (!action || action.id == null || !["hire", "exit", "transfer", "salary"].includes(action.type)) return false;
      if (typeof action.dept !== "string" || !action.dept.trim() || action.dept.length > 120) return false;
      const count = Number(action.count), month = Number(action.effectiveMonth);
      if (!Number.isInteger(count) || count < 1 || count > 10_000) return false;
      if (!Number.isInteger(month) || month < 1 || month > 12) return false;
      if (action.type === "hire") {
        const cost = Number(action.annualCost);
        if (!Number.isFinite(cost) || cost <= 0 || cost > 1_000_000_000_000) return false;
      }
      if (action.type === "transfer" && (typeof action.toDept !== "string" || !action.toDept.trim() || action.toDept === action.dept || action.toDept.length > 120)) return false;
      if (action.type === "salary") {
        const rate = Number(action.rate);
        if (!Number.isFinite(rate) || rate === 0 || rate <= -100 || rate > 100) return false;
      }
      if (action.note != null && (typeof action.note !== "string" || action.note.length > 500)) return false;
    }
  } else if (field === "workforcePositions") {
    if (typeof rec.code !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/.test(rec.code)) return false;
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 120) return false;
    if (typeof rec.dept !== "string" || !rec.dept.trim() || rec.dept.length > 120) return false;
    if (rec.team != null && (typeof rec.team !== "string" || rec.team.length > 120)) return false;
    if (!["regular", "shared", "external"].includes(rec.positionType || "regular")) return false;
    if (!["active", "inactive"].includes(rec.status || "active")) return false;
    const target = Number(rec.targetHeadcount);
    if (!Number.isInteger(target) || target < 1 || target > 1000) return false;
    if (!Array.isArray(rec.incumbentIds) || rec.incumbentIds.length > target) return false;
    const ids = rec.incumbentIds.map(String);
    if (new Set(ids).size !== ids.length || ids.some(id => !id || id.length > 120)) return false;
    // 배정 인원이 남아 있는 포지션을 비활성화하면 채용 정원 계산에서는 빠지지만 직원은
    // 계속 그 포지션에 묶이는 모순이 생긴다. 먼저 재직자를 다른 포지션으로 이동하도록 강제한다.
    if (rec.status === "inactive" && ids.length) return false;
    if (Array.isArray(storedList)) {
      const others = storedList.filter(p => p && String(p.id) !== String(rec.id) && p.status === "active");
      if (others.some(p => String(p.code || "").toLocaleLowerCase() === rec.code.toLocaleLowerCase())) return false;
      if (rec.status === "active") {
        const occupiedElsewhere = new Set(others.flatMap(p => (p.incumbentIds || []).map(String)));
        if (ids.some(id => occupiedElsewhere.has(id))) return false;
      }
    }
    if (rec.effectiveDate && !/^\d{4}-\d{2}-\d{2}$/.test(rec.effectiveDate)) return false;
    if (rec.note != null && (typeof rec.note !== "string" || rec.note.length > 500)) return false;
  } else if (field === "positionRequests") {
    if (!['new', 'increase'].includes(rec.requestType)) return false;
    if (!['draft', 'submitted', 'approved', 'rejected'].includes(rec.status || 'draft')) return false;
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 120) return false;
    if (typeof rec.dept !== "string" || !rec.dept.trim() || rec.dept.length > 120) return false;
    if (rec.team != null && (typeof rec.team !== "string" || rec.team.length > 120)) return false;
    const count = Number(rec.headcount), cost = Number(rec.estimatedAnnualCost);
    if (!Number.isInteger(count) || count < 1 || count > 1000) return false;
    if (!Number.isFinite(cost) || cost <= 0 || cost > 1_000_000_000_000) return false;
    if (typeof rec.budgetSource !== "string" || !rec.budgetSource.trim() || rec.budgetSource.length > 120) return false;
    if (rec.costCenter != null && (typeof rec.costCenter !== "string" || rec.costCenter.length > 120)) return false;
    if (typeof rec.justification !== "string" || !rec.justification.trim() || rec.justification.length > 2000) return false;
    if (typeof rec.requestedBy !== "string" || !rec.requestedBy || rec.requestedBy.length > 120) return false;
    if (rec.requestType === "new") {
      if (typeof rec.positionCode !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/.test(rec.positionCode)) return false;
    } else if (typeof rec.existingPositionId !== "string" || !rec.existingPositionId) return false;
    if (rec.budgetReference != null && (typeof rec.budgetReference !== "string" || rec.budgetReference.length > 120)) return false;
    if (rec.businessPlanId != null && (typeof rec.businessPlanId !== "string" || rec.businessPlanId.length > 160)) return false;
    if (rec.budgetItemKey != null && (typeof rec.budgetItemKey !== "string" || rec.budgetItemKey.length > 160)) return false;
    if (rec.budgetItemName != null && (typeof rec.budgetItemName !== "string" || rec.budgetItemName.length > 200)) return false;
    if (rec.budgetPlanName != null && (typeof rec.budgetPlanName !== "string" || rec.budgetPlanName.length > 200)) return false;
    if (rec.budgetPlanYear != null && (!Number.isInteger(Number(rec.budgetPlanYear)) || Number(rec.budgetPlanYear) < 2000 || Number(rec.budgetPlanYear) > 2200)) return false;
    if (rec.approvalComment != null && (typeof rec.approvalComment !== "string" || rec.approvalComment.length > 2000)) return false;
  } else if (field === "trainingCourses") {
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 200) return false;
    if (!["planned", "open", "closed", "completed", "canceled"].includes(rec.status || "planned")) return false;
    if (rec.capacity != null) {
      const cap = Number(rec.capacity);
      if (!Number.isInteger(cap) || cap < 1 || cap > 100000) return false;
    }
    if (rec.cost != null) {
      const cost = Number(rec.cost);
      if (!Number.isFinite(cost) || cost < 0 || cost > 1_000_000_000_000) return false;
    }
    if (rec.startDate && !_validCalendarDate(rec.startDate)) return false;
    if (rec.endDate && !_validCalendarDate(rec.endDate)) return false;
    if (rec.startDate && rec.endDate && rec.endDate < rec.startDate) return false;
  } else if (field === "trainingEnrollments") {
    if (String(rec.courseId ?? "").trim() === "") return false;
    if (String(rec.empId ?? "").trim() === "") return false;
    if (!["applied", "waitlisted", "canceled", "completed"].includes(rec.status || "applied")) return false;
    if (rec.surveyResponse != null) {
      const sr = rec.surveyResponse;
      if (typeof sr !== "object") return false;
      const sat = Number(sr.satisfaction);
      if (!Number.isInteger(sat) || sat < 1 || sat > 5) return false;
      if (sr.comment != null && (typeof sr.comment !== "string" || sr.comment.length > 1000)) return false;
    }
  } else if (field === "laborContracts") {
    if (String(rec.empId ?? "").trim() === "") return false;
    if (!["draft", "sent", "signed", "declined", "cancelled"].includes(rec.status)) return false;
    if (typeof rec.title !== "string" || !rec.title.trim() || rec.title.length > 100) return false;
    if (typeof rec.content !== "string" || !rec.content.trim() || rec.content.length > 20000) return false;
    if (rec.contractType != null && (typeof rec.contractType !== "string" || rec.contractType.length > 30)) return false;
    if ([rec.startDate, rec.endDate].some(value => value && !_validCalendarDate(value))) return false;
    if (rec.startDate && rec.endDate && rec.endDate < rec.startDate) return false;
    if (rec.signatureName != null && (typeof rec.signatureName !== "string" || rec.signatureName.length > 50)) return false;
    if (rec.declineReason != null && (typeof rec.declineReason !== "string" || rec.declineReason.length > 500)) return false;
    if (rec.signatureData) {
      if (typeof rec.signatureData !== "string" || rec.signatureData.length > 150000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(rec.signatureData)) return false;
    }
  } else if (field === "leavePromotionNotices") {
    // 발송 기록: 연도·차수(1 또는 2)·직원 id·발송 시각이 모두 맞아야 한다.
    const yr = Number(rec.year);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) return false;
    if (![1, 2].includes(Number(rec.round))) return false;
    if (String(rec.empId ?? "").trim() === "") return false;
    if (typeof rec.sentAt !== "string" || Number.isNaN(Date.parse(rec.sentAt))) return false;
  } else if (field === "exitInterviews") {
    if (String(rec.empId ?? "").trim() === "") return false;
    if (!["scheduled", "done"].includes(rec.status)) return false;
    const reasons = ["pay", "environment", "culture", "growth", "personal", "contractEnd", "other"];
    if (rec.reasonCategory && !reasons.includes(rec.reasonCategory)) return false;
    if (rec.status === "done" && !rec.reasonCategory) return false;
    if ([rec.interviewDate, rec.retireDate].some(value => value && !_validCalendarDate(value))) return false;
    if (rec.satisfaction != null && rec.satisfaction !== "" && !(Number.isInteger(Number(rec.satisfaction)) && Number(rec.satisfaction) >= 1 && Number(rec.satisfaction) <= 5)) return false;
    if (rec.wouldRecommend && !["yes", "no"].includes(rec.wouldRecommend)) return false;
    if (rec.rehireEligible && !["yes", "no", "hold"].includes(rec.rehireEligible)) return false;
    if (rec.interviewerName != null && (typeof rec.interviewerName !== "string" || rec.interviewerName.length > 50)) return false;
    if (rec.reasonDetail != null && (typeof rec.reasonDetail !== "string" || rec.reasonDetail.length > 2000)) return false;
    if (rec.feedback != null && (typeof rec.feedback !== "string" || rec.feedback.length > 3000)) return false;
  } else if (field === "wageGarnishments" || field === "severanceSettlements" || field === "socialInsuranceRecords") {
    // 세 컬렉션 모두 empId가 필수이고(실제 재직자 명의로만 존재해야 하는 인사기록), 금액류
    // 필드는 급여 명세서·전사 집계(퇴직급여추계액대장 등)에 그대로 더해지므로 범위를 둔다.
    if (String(rec.empId ?? "").trim() === "") return false;
    if (field === "wageGarnishments") {
      if (!["fixed", "percentOfNet"].includes(rec.type)) return false;
      if (!["active", "completed", "canceled"].includes(rec.status || "active")) return false;
      if (rec.type === "fixed") {
        const amount = Number(rec.amount);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000_000) return false;
      } else {
        const rate = Number(rec.rate);
        if (!Number.isFinite(rate) || rate <= 0 || rate > 100) return false;
      }
      if (rec.startMonth && !/^\d{4}-\d{2}$/.test(rec.startMonth)) return false;
      if (rec.endMonth && !/^\d{4}-\d{2}$/.test(rec.endMonth)) return false;
    } else if (field === "severanceSettlements") {
      if (!["final", "interim"].includes(rec.type)) return false;
      const amount = Number(rec.severanceAmount);
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) return false;
      if (rec.settlementDate && !/^\d{4}-\d{2}-\d{2}$/.test(rec.settlementDate)) return false;
    } else {
      if (!["acquisition", "loss", "wageChange"].includes(rec.type)) return false;
      if (!Array.isArray(rec.insuranceTypes) || !rec.insuranceTypes.length ||
          !rec.insuranceTypes.every(t => ["pension", "health", "employment", "industrial"].includes(t))) return false;
      if (rec.effectiveDate && !/^\d{4}-\d{2}-\d{2}$/.test(rec.effectiveDate)) return false;
      if (rec.monthlyWage != null) {
        const wage = Number(rec.monthlyWage);
        if (!Number.isFinite(wage) || wage < 0 || wage > 1_000_000_000) return false;
      }
    }
  }
  return true;
}
// KPI 승인 위조 방어. kpiEntries는 employees처럼 자체 테이블(JSON모드는 _fileStore.kpiEntries)을
// 쓰고 위 _APPROVAL_GATED_FIELDS 승인게이팅 경로(GENERIC_LIST_FIELDS 전용, app_collections만
// 대상)를 타지 않는다 — 그래서 firstStatus(팀장 1차승인)/finalStatus·finalConfirmed(사업부장
// 최종확정)/firstScore·secondScore(평가 점수) 같은 승인 관련 필드에 서버 검증이 전혀 없었다.
// 실측(이 세션 QA로 발견): 사원이 자기 KPI 항목을 firstStatus:"approved", finalStatus:"approved",
// finalConfirmed:true로 직접 /save 호출해 팀장→사업부장 승인 절차 전체를 건너뛰고 스스로
// 100점 만점으로 확정할 수 있었다. approvalDocs/expenseClaims 등과 동일한 원칙 — 권한 없는
// 필드만 저장본 값으로 되돌리고(신규 레코드면 미승인 기본값으로), 같은 요청에 실린 무관한
// 정상 변경(목표 등록/제출, 자체평가 입력 등)은 그대로 저장한다.
//
// Epic B #1/#5/#7(2026-10) — "N차 다중평가자+마감+조정기간" + "승인=최종확정" 의미론.
// 기존엔 1차(팀장)/최종(사업부장) 2단계가 role로 하드코딩돼 있었다 — 이제
// settings.kpiApprovalStages(관리자 설정, 미설정 시 아래 KPI_DEFAULT_STAGES와 완전히
// 동일한 2단계)로 단계 "수"와 "누가 승인하는지"를 자유롭게 구성할 수 있다. 설계 원칙:
//  - stages[0](첫 단계)과 stages[마지막](최종 단계)은 기존 필드명(firstScore/firstStatus,
//    secondScore/finalStatus/finalConfirmed/finalScore)을 그대로 쓴다 — 그래서 2단계
//    기본 구성(사실상 모든 기존 회사)에서는 이 함수의 동작이 한 글자도 바뀌지 않는다.
//    등급계산(calcEmpFinalScore/assignPoolGrades/finalConfirmAll)·평가진행현황·대시보드·
//    CSV 등 firstScore/finalStatus를 읽는 기존 소비자 전부가 수정 없이 그대로 동작한다
//    — "마지막 단계의 승인 = 최종확정"이라는 요구사항도 이미 finalStatus/finalConfirmed가
//    바로 그 의미이므로 별도 구현 없이 그대로 충족된다.
//  - 3단계 이상을 구성했을 때만 쓰이는 중간 단계(index 1..N-2)는 새 필드 middleStages
//    (stageId→{score,comment,itemFeedback,status,reason})에 저장되고, 직전 단계가
//    approved여야만 다음 단계를 승인할 수 있다(기존 2단계엔 이 순서 강제가 전혀 없었으므로
//    — isTeamFullyFirst는 클라이언트의 "팀 전체" 게이트일 뿐 서버 강제가 아니다 — 새
//    기능에만 적용해 기존 동작을 바꾸지 않는다).
//  - 마감(kpiApprovalDeadline)이 지나면 조정기간(kpiAdjustmentPeriod.open)이 열려있지
//    않은 한 어떤 단계의 승인/반려도 서버가 거부한다(기존엔 마감 자체가 서버에 전혀
//    강제되지 않고 있었다). 조정기간이 열려있으면 이미 승인된 마지막 단계를 그 승인
//    권한자(또는 admin) 자신이 ""로 되돌릴(재오픈) 수도 있다 — 이 재오픈 전이는 기존
//    코드에 전혀 없던 것으로, 사실 기존 코드는 finalStatus를 approved→""로 바꾸는 요청을
//    검증 자체를 안 했다(값이 "approved"/"rejected"가 아니면 그냥 통과됐다) — 이번에
//    함께 틀어막는다. 재오픈 이력은 서버가 직접 구성해 adjustmentHistory에 남기고,
//    클라이언트가 보낸 adjustmentHistory 내용 자체는 신뢰하지 않는다(_rev처럼 서버 전용).
function KPI_DEFAULT_STAGES() {
  return [
    { id: "stage1", label: "1차 평가(팀장)", kind: "team_leader", menuPageId: "first-eval", weight: 0 },
    { id: "stage2", label: "최종 확정(사업부장)", kind: "dept_director", menuPageId: "second-eval", weight: 100 },
  ];
}
function _kpiStagesConfig(settings) {
  const raw = settings && Array.isArray(settings.kpiApprovalStages) ? settings.kpiApprovalStages : null;
  if (!raw || raw.length < 2 || raw.length > 5) return KPI_DEFAULT_STAGES();
  const valid = raw.every(s => s && typeof s.id === "string" && s.id &&
    ["team_leader", "dept_director", "specific_employee"].includes(s.kind) &&
    (s.kind !== "specific_employee" || s.approverEmpId != null));
  if (!valid) return KPI_DEFAULT_STAGES();
  const ids = new Set(raw.map(s => s.id));
  if (ids.size !== raw.length) return KPI_DEFAULT_STAGES(); // 중복 id 방지(아래 middleStages 키로 쓰임)
  return raw;
}
function _kpiStageActorAllowed(stageCfg, actor, actorEmp, ownerEmp) {
  if (!stageCfg || !actor || !actorEmp || !ownerEmp) return false;
  const menuPageId = stageCfg.menuPageId || "kpi-stage-review";
  if (stageCfg.kind === "team_leader") {
    return actor.role === "leader" && ownerEmp.dept === actorEmp.dept && ownerEmp.team === actorEmp.team &&
      _menuPermsAllow(menuPageId, actor);
  }
  if (stageCfg.kind === "dept_director") {
    return actor.role === "director" && ownerEmp.dept === actorEmp.dept && _menuPermsAllow(menuPageId, actor);
  }
  if (stageCfg.kind === "specific_employee") {
    return actor.empId != null && String(actor.empId) === String(stageCfg.approverEmpId) && _menuPermsAllow(menuPageId, actor);
  }
  return false;
}
// 구성된 단계 배열에서 index번째 단계의 "현재 저장된 상태"(승인 순서 판정용)를 레코드에서
// 읽는다 — 0번째는 firstStatus, 마지막은 finalStatus, 그 사이는 middleStages[stageId].status.
function _kpiStageStatus(kpi, idx, stagesConfig) {
  if (!kpi) return "";
  if (idx === 0) return kpi.firstStatus || "";
  if (idx === stagesConfig.length - 1) return kpi.finalStatus || "";
  const cfg = stagesConfig[idx];
  return (kpi.middleStages && kpi.middleStages[cfg.id] && kpi.middleStages[cfg.id].status) || "";
}
// approve/reject 전이, 그리고 "조정기간 중 재오픈"(approved/rejected → "") 전이가 허용되는지
// 판정하는 공용 규칙 — 1차/중간/최종 단계 전부 동일하게 적용한다. 그 외의 값(가령 임의
// 문자열)으로의 전이는 항상 거부한다(기존 코드는 "approved"/"rejected"가 아닌 값이면 아예
// 검증을 건너뛰어 그대로 통과시키는 느슨한 지점이 있었다 — 이번에 함께 막는다).
function _kpiStageTransitionAllowed(storedStatus, incomingStatus, canAct, deadlineBlocks, adjustmentOpen) {
  if (incomingStatus === storedStatus) return true;
  if (incomingStatus === "approved" || incomingStatus === "rejected") return canAct && !deadlineBlocks;
  if (incomingStatus === "" && (storedStatus === "approved" || storedStatus === "rejected")) {
    return canAct && adjustmentOpen; // 재오픈은 조정기간 중에만, 그 단계 승인권자(또는 admin)만
  }
  return false;
}
function _sanitizeKpiEntry(incoming, stored, actor, actorEmp, empById, settings) {
  if (!incoming) return incoming;
  let out = incoming;
  const cloneOnce = () => { if (out === incoming) out = { ...incoming }; };
  // 기존 레코드의 소유자(userId)를 바꿔치기하는 것 자체를 항상 차단 — 이미 승인된 레코드를
  // 자기 것으로 재지정해 승인 상태만 그대로 가로채는 것을 막는다(approvalDocs의 결재자
  // 신원 변경 차단과 동일한 발상).
  if (stored && incoming.userId != null && String(incoming.userId) !== String(stored.userId)) {
    cloneOnce();
    out.userId = stored.userId;
  }
  const ownerId = out.userId ?? stored?.userId;
  const ownerEmp = ownerId != null ? empById.get(String(ownerId)) : null;
  const stagesConfig = _kpiStagesConfig(settings);
  const lastIdx = stagesConfig.length - 1;
  const deadlineStr = settings && typeof settings.kpiApprovalDeadline === "string" ? settings.kpiApprovalDeadline.trim() : "";
  const deadlineMs = deadlineStr ? Date.parse(deadlineStr + "T23:59:59") : NaN;
  const adjustmentOpen = !!(settings && settings.kpiAdjustmentPeriod && settings.kpiAdjustmentPeriod.open);
  const deadlineBlocks = Number.isFinite(deadlineMs) && Date.now() > deadlineMs && !adjustmentOpen;
  // menuPerms 확장(2026-08-21) — role만으로는 자격이 있어도(팀장/사업부장), 관리자가 그
  // 직원의 "1차 평가"/"2차 평가" 메뉴 자체를 개인적으로 꺼뒀다면 그 승인 권한도 서버에서
  // 함께 차단한다(REST 화면의 requirePage와 동일한 원칙을 이 blob 동기화 필드에 적용).
  // 기본 2단계 구성에서는 _kpiStageActorAllowed(stagesConfig[0]/[lastIdx], ...)가 아래의
  // 옛 하드코딩 공식과 정확히 동일한 값을 내므로 동작 변화가 없다.
  const canFirst = _kpiStageActorAllowed(stagesConfig[0], actor, actorEmp, ownerEmp);
  // 최종 단계는 "직전 단계가 승인됐는지"를 추가로 요구한다 — 단, 이 요구는 3단계 이상을
  // 구성했을 때만 적용한다(기존 2단계 동작에는 이런 순서 강제가 없었으므로 그대로 유지).
  const prevOfLastApproved = lastIdx > 1 ? _kpiStageStatus(stored, lastIdx - 1, stagesConfig) === "approved" : true;
  const canFinal = _kpiStageActorAllowed(stagesConfig[lastIdx], actor, actorEmp, ownerEmp) && prevOfLastApproved;
  // 목표 등록/자체평가 등 승인과 무관한 일반 편집은 본인(userId===actor.empId) 소유 레코드에
  // 한해 일어난다("kpi"/"kpi-results" 두 화면이 여기 해당, 어느 쪽이 보이는지는
  // settings.stage에 따라 갈리므로 둘 다 꺼졌을 때만 차단). admin은 그대로 예외.
  const isOwner = actor.empId != null && ownerId != null && String(actor.empId) === String(ownerId);
  if (isOwner && actor.role !== "admin" && !_menuPermsAllow(["kpi", "kpi-results"], actor)) {
    return stored ? { ...stored } : null;
  }

  // adjustmentHistory는 서버가 재오픈을 감지할 때만 이 배열에 쌓은 뒤, 함수 맨 끝에서
  // 한 번에 반영한다(_rev처럼 완전히 서버 전용 필드 — 클라이언트가 보낸 내용은 아래 어느
  // 경로에서도 절대 신뢰하지 않고 항상 저장본 값으로 고정한다).
  const newAdjustmentEntries = [];
  function pushAdjustment(stageCfg, fromStatus, extra) {
    newAdjustmentEntries.push({
      id: "adj" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      stageId: stageCfg.id, label: stageCfg.label, from: fromStatus,
      reopenedBy: actor.empId != null ? String(actor.empId) : null,
      reopenedByName: actorEmp ? actorEmp.name : (actor.role === "admin" ? "관리자" : ""),
      reopenedAt: new Date().toISOString(),
      ...(extra || {}),
    });
  }

  const storedFirstStatus = stored?.firstStatus || "";
  const incomingFirstStatus = incoming.firstStatus || "";
  if (!_kpiStageTransitionAllowed(storedFirstStatus, incomingFirstStatus, canFirst, deadlineBlocks, adjustmentOpen)) {
    cloneOnce();
    out.firstStatus = storedFirstStatus;
    out.firstReason = stored?.firstReason || "";
  } else if (incomingFirstStatus === "" && storedFirstStatus === "approved") {
    // 1차 단계 재오픈(조정기간 전용) — 최종 단계와 달리 별도 확정 플래그가 없어 상태만 되돌린다.
    pushAdjustment(stagesConfig[0], storedFirstStatus);
  }
  if (!canFirst && (incoming.firstScore !== (stored?.firstScore ?? null) ||
      (incoming.firstComment || "") !== (stored?.firstComment || ""))) {
    cloneOnce();
    out.firstScore = stored?.firstScore ?? null;
    out.firstComment = stored?.firstComment || "";
  }

  // 3단계 이상 구성 시에만 쓰이는 중간 단계 — stageId로 키를 매겨(배열 인덱스가 아님)
  // 단계 구성이 나중에 바뀌어도 기존 레코드의 중간단계 데이터가 엉뚱한 위치로 오귀속되지
  // 않게 한다. 현재 구성에 없는 stageId는 전부 버린다(관리자가 단계를 줄인 뒤 남는
  // 고아 데이터 방지).
  if (stagesConfig.length > 2) {
    const storedMiddle = (stored && stored.middleStages && typeof stored.middleStages === "object") ? stored.middleStages : {};
    const incomingMiddleRaw = (incoming.middleStages && typeof incoming.middleStages === "object") ? incoming.middleStages : {};
    const middleOut = {};
    // 매번 권위 있는 값을 새로 계산해 무조건 덮어쓴다(출력이 storedEntry와 "같아 보인다고"
    // 클론을 생략하면, cloneOnce()가 다른 이유로 한 번도 호출되지 않은 경우 out이 여전히
    // incoming 그 자체를 가리켜 클라이언트가 보낸 위조값이 그대로 통과한다 — 반드시
    // incoming과 비교해 다를 때만이 아니라, 이 블록이 실행되면 항상 cloneOnce한다).
    for (let idx = 1; idx < lastIdx; idx++) {
      const cfg = stagesConfig[idx];
      const canAct = _kpiStageActorAllowed(cfg, actor, actorEmp, ownerEmp) &&
        _kpiStageStatus(stored, idx - 1, stagesConfig) === "approved";
      const storedEntry = storedMiddle[cfg.id] || { score: null, comment: "", itemFeedback: "", status: "", reason: "" };
      const incomingEntry = incomingMiddleRaw[cfg.id] || {};
      const storedStatus = storedEntry.status || "";
      const incomingStatus = incomingEntry.status || "";
      if (!_kpiStageTransitionAllowed(storedStatus, incomingStatus, canAct, deadlineBlocks, adjustmentOpen)) {
        middleOut[cfg.id] = storedEntry;
        continue;
      }
      const scoreChanged = (incomingEntry.score ?? null) !== (storedEntry.score ?? null) ||
        (incomingEntry.comment || "") !== (storedEntry.comment || "") ||
        (incomingEntry.itemFeedback || "") !== (storedEntry.itemFeedback || "");
      if (!canAct && scoreChanged) {
        middleOut[cfg.id] = { ...storedEntry };
        continue;
      }
      middleOut[cfg.id] = {
        score: incomingEntry.score ?? storedEntry.score ?? null,
        comment: incomingEntry.comment || storedEntry.comment || "",
        itemFeedback: incomingEntry.itemFeedback || storedEntry.itemFeedback || "",
        status: incomingStatus,
        reason: incomingStatus === "rejected" ? (incomingEntry.reason || "") : "",
      };
      if (incomingStatus === "" && storedStatus === "approved") pushAdjustment(cfg, storedStatus);
    }
    cloneOnce();
    out.middleStages = middleOut;
  } else if (incoming.middleStages !== undefined) {
    cloneOnce();
    delete out.middleStages; // 2단계 구성에선 쓰이지 않는 필드 — 조용히 무시(공격면 없음, 정리만)
  }

  const storedFinalStatus = stored?.finalStatus || "";
  const incomingFinalStatus = incoming.finalStatus || "";
  if (!_kpiStageTransitionAllowed(storedFinalStatus, incomingFinalStatus, canFinal, deadlineBlocks, adjustmentOpen)) {
    cloneOnce();
    out.finalStatus = storedFinalStatus;
    out.finalReason = stored?.finalReason || "";
    out.finalConfirmed = stored?.finalConfirmed || false;
    out.finalScore = stored?.finalScore ?? null;
  } else if (incomingFinalStatus === "" && storedFinalStatus === "approved") {
    // 조정기간 재오픈(Epic B #1/#7) — 최종확정을 되돌린다. finalScore/secondScore 등 과거
    // 값 자체는 감사를 위해 그대로 남기고(아래 어떤 코드도 이 되돌리기에서 지우지 않음),
    // finalConfirmed만 꺼서 "확정 안 된 상태"로 재분류한다 — 등급계산 3경로
    // (assignPoolGrades/finalConfirmAll/수동조정) 전부 finalStatus==="approved" 또는
    // finalConfirmed를 기준으로 완료 여부를 판단하므로, 재오픈된 레코드는 그 즉시 "아직
    // 완료 안 됨"으로 자연스럽게 재분류된다(완료 판정 로직 자체를 바꿀 필요가 없다).
    cloneOnce();
    out.finalStatus = "";
    out.finalConfirmed = false;
    pushAdjustment(stagesConfig[lastIdx], storedFinalStatus, { finalScoreBefore: stored?.finalScore ?? null });
  }
  if (!canFinal) {
    if (incoming.secondScore !== (stored?.secondScore ?? null) ||
        (incoming.secondComment || "") !== (stored?.secondComment || "")) {
      cloneOnce();
      out.secondScore = stored?.secondScore ?? null;
      out.secondComment = stored?.secondComment || "";
      out.secondCommentPublic = stored?.secondCommentPublic || false;
    }
    // finalConfirmed는 연말 일괄확정(admin 전용, 이미 우회됨) 외에는 항상 finalStatus
    // 승인과 함께 세팅되지만, 독립적으로 flip되는 경로가 생기더라도 방어.
    if (incoming.finalConfirmed && !(stored?.finalConfirmed)) {
      cloneOnce();
      out.finalConfirmed = stored?.finalConfirmed || false;
      out.finalScore = stored?.finalScore ?? null;
    }
  }
  // adjustmentHistory 최종 반영 — 서버가 위에서 직접 구성한 신규 항목이 있으면 그것만
  // append하고, 없으면(클라이언트가 이 필드에 무엇을 보냈든) 항상 저장본 값으로 고정한다.
  const storedAdjustmentHistory = Array.isArray(stored?.adjustmentHistory) ? stored.adjustmentHistory : [];
  if (newAdjustmentEntries.length) {
    cloneOnce();
    out.adjustmentHistory = [...storedAdjustmentHistory, ...newAdjustmentEntries].slice(-200);
  } else if (JSON.stringify(incoming.adjustmentHistory || []) !== JSON.stringify(storedAdjustmentHistory)) {
    cloneOnce();
    out.adjustmentHistory = storedAdjustmentHistory;
  }
  // 평가 중 수시 피드백 교환(Epic A, feedbackThread) — 목표 등록~결과 확정 전 기간 동안
  // 본인과 평가자(같은 dept+team의 leader, 같은 dept의 director)가 자유롭게 주고받는
  // 메시지 스레드. 다른 필드들과 달리 "누가 바꿀 수 있는가"뿐 아니라 "어떻게 바꿀 수
  // 있는가"도 제한한다 — 과거 메시지를 수정·삭제하거나 남의 명의로 메시지를 심는 것은
  // 항상 금지하고, 오직 "자기 명의로 끝에 새 메시지를 추가"만 허용한다(append-only).
  const canFeedback = actor.role === "admin" || isOwner ||
    (actor.role === "leader" && actorEmp && ownerEmp && ownerEmp.dept === actorEmp.dept && ownerEmp.team === actorEmp.team) ||
    (actor.role === "director" && actorEmp && ownerEmp && ownerEmp.dept === actorEmp.dept);
  const storedThread = Array.isArray(stored?.feedbackThread) ? stored.feedbackThread : [];
  const incomingThreadRaw = incoming.feedbackThread;
  if (incomingThreadRaw !== undefined || storedThread.length) {
    const incomingThread = Array.isArray(incomingThreadRaw) ? incomingThreadRaw : [];
    // id만 비교하면 "같은 id인데 내용(message 등)만 바꿔치기"하는 변조를 놓친다 — 과거
    // 메시지 구간은 반드시 완전히 동일한(JSON 직렬화가 일치하는) 객체여야 "그대로 보존"으로
    // 인정한다.
    const prefixIntact = incomingThread.length >= storedThread.length &&
      storedThread.every((m, i) => incomingThread[i] && JSON.stringify(incomingThread[i]) === JSON.stringify(m));
    const appended = prefixIntact ? incomingThread.slice(storedThread.length) : [];
    const knownIds = new Set(storedThread.map(m => String(m?.id || "")));
    const normalizedAppended = [];
    let validStructuredAppend = true;
    for (const m of appended) {
      const id = String(m?.id || "");
      const kind = m?.kind || "message";
      const message = typeof m?.message === "string" ? m.message.trim() : "";
      const dueDate = m?.dueDate ? String(m.dueDate) : "";
      const parentId = m?.parentId ? String(m.parentId) : "";
      const dueDateParsed = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? new Date(`${dueDate}T00:00:00Z`) : null;
      const validDueDate = dueDateParsed && !Number.isNaN(dueDateParsed.getTime()) &&
        dueDateParsed.toISOString().slice(0, 10) === dueDate && Number(dueDate.slice(0, 4)) >= 2000 && Number(dueDate.slice(0, 4)) <= 2100;
      const threadSoFar = [...storedThread, ...normalizedAppended];
      const parentAction = kind === "completion" && threadSoFar
        .find(x => String(x?.id) === parentId && x?.kind === "action");
      const duplicateCompletion = kind === "completion" && threadSoFar
        .some(x => x?.kind === "completion" && String(x.parentId) === parentId);
      if (!m || !id || id.length > 120 || knownIds.has(id) ||
          !["message", "action", "completion"].includes(kind) ||
          !message || message.length > 1000 || String(m.empId) !== String(actor.empId) ||
          (kind === "action" && (!isOwner || !validDueDate)) ||
          (kind === "completion" && (!isOwner || !parentAction || duplicateCompletion))) {
        validStructuredAppend = false;
        break;
      }
      knownIds.add(id);
      normalizedAppended.push({
        id,
        empId: actor.empId,
        authorName: actorEmp?.name || actor.loginId || String(actor.empId),
        role: actor.role,
        message,
        kind,
        ...(kind === "action" ? { dueDate } : {}),
        ...(kind === "completion" ? { parentId } : {}),
        createdAt: new Date().toISOString(),
      });
    }
    const isValidAppend = canFeedback && prefixIntact &&
      appended.length > 0 && appended.length <= 20 &&
      incomingThread.length <= 200 && validStructuredAppend;
    const unchanged = incomingThread.length === storedThread.length &&
      storedThread.every((m, i) => incomingThread[i] && JSON.stringify(incomingThread[i]) === JSON.stringify(m));
    if (isValidAppend) {
      // 표시 이름·역할·작성시각은 클라이언트 값을 신뢰하지 않고 인증 세션과 직원 원장에서
      // 다시 만든다. empId만 본인으로 둔 채 authorName/role을 관리자로 위조하는 것을 막는다.
      cloneOnce();
      out.feedbackThread = [...storedThread, ...normalizedAppended];
    } else if (!unchanged) {
      cloneOnce();
      out.feedbackThread = storedThread;
    }
  }
  return out;
}
// employees 쓰기 권한 위조 방어(2026-08-19 외부 감사 P0-1/P0-2 결합 대응). employees도
// approvalDocs/kpiEntries와 같은 처지다 — 전용 REST 라우트가 아니라 범용 blob 동기화
// (POST /save)를 타서, "role은 관리자만 바꿀 수 있다"는 규칙이 관리자 전용 UI(직원정보수정
// 화면)에만 있고 서버에는 전혀 없었다. 실측(2026-08-19 외부 감사 재현): member로 로그인해
// GET /data로 자기 레코드를 받아 role만 "admin"으로 고쳐 POST /save로 재전송하면 그대로
// 저장되고, 그 뒤 재로그인한 토큰이 실제로 role:"admin"이었다 — 완전한 권한 상승.
//
// 이 함수는 role뿐 아니라 salary/birth/address도 함께 방어한다 — filterDataForRole()에서
// 같은 감사(P0-2)로 이 세 필드를 non-admin에게 숨기기 시작했는데, 이 앱은 매 저장마다
// 클라이언트가 가진 employees 전체 배열을 재전송하는 구조라, 그 필드가 "빠진" 로컬 상태를
// 그대로 재저장하면(흔한 자동저장 패턴) 서버가 그걸 "지우겠다는 요청"으로 오인해 다른
// 직원의 실제 값을 지워버릴 수 있다(감사가 "P0-1/P0-2는 같은 릴리스에 함께" 넣으라고
// 지적한 지점). 권한 기준은 openSelfEdit()의 실제 self-service 경로와 일치시킨다 —
// salary는 어떤 화면에도 non-admin 본인수정 경로가 없어 항상 저장값으로 되돌리고, birth/
// address는 본인 레코드(isSelf)에 한해 그대로 통과시킨다.
//
// actor가 없는 호출(초기 부트스트랩·/restore 등 신뢰된 경로)은 대상이 아니며, 호출부에서
// `actor && actor.role !== "admin"`일 때만 이 함수를 적용한다(관리자는 그대로 통과 —
// approvalDocs 결재자 변경과 동일한 관례).
function _sanitizeEmployeeRecord(rawEmp, stored, actor, actorEmp) {
  if (!rawEmp) return rawEmp;
  let out = rawEmp;
  const cloneOnce = () => { if (out === rawEmp) out = { ...rawEmp }; };
  const desiredRole = stored ? stored.role : "member";
  if (out.role !== desiredRole) { cloneOnce(); out.role = desiredRole; }
  const storedSalary = stored ? stored.salary : undefined;
  if (out.salary !== storedSalary) { cloneOnce(); out.salary = storedSalary; }
  const isSelf = actor && actor.empId != null && String(actor.empId) === String(rawEmp.id);
  if (!isSelf) {
    const storedBirth = stored ? stored.birth : undefined;
    const storedAddress = stored ? stored.address : undefined;
    if (out.birth !== storedBirth) { cloneOnce(); out.birth = storedBirth; }
    if (out.address !== storedAddress) { cloneOnce(); out.address = storedAddress; }
  }
  // KPI 최종 등급(gradeResults[year].grade 등, adjustKpiGrade()가 씀)은 이전까지 전혀
  // 게이팅되지 않고 있었다(위 코멘트 "게이팅 대상 아님" 참고 — gradeAdjustHistory 이력만
  // 보호되고 정작 실제 등급 필드는 무방비였다). admin 또는 그 직원의 사업부장(director,
  // 같은 dept — kpiEntries.finalStatus의 director 승인 권한과 동일 기준)만 조정할 수
  // 있어야 한다. "같은 dept"는 반드시 actor 자신의 부서(actorEmp.dept)와 대조해야 한다 —
  // stored.dept를 rawEmp.dept(변경 안 된 이상 항상 자기 자신과 같음)와만 비교하면 "그
  // 부서 소속인지"가 아니라 아무 의미 없는 항상-참 검사가 되어(초기 구현에서 이 실수를
  // 했음) 어느 부서의 director든 전 직원의 등급을 조정할 수 있게 되는 결함이 생긴다.
  const canAdjustGrade = actor.role === "director" && actorEmp && stored && stored.dept === actorEmp.dept;
  if (!canAdjustGrade) {
    const storedGrades = stored ? stored.gradeResults : undefined;
    if (JSON.stringify(out.gradeResults || {}) !== JSON.stringify(storedGrades || {})) {
      cloneOnce();
      out.gradeResults = storedGrades;
    }
  }
  return out;
}
// employees[].photoUrl(화상조직도, D2) 콘텐츠 검증 — _sanitizeEmployeeRecord()와 달리
// actor 신원과 무관하게 항상 실행된다. _sanitizeEmployeeRecord는 "non-admin의 위조
// 시도"만 방어하도록 설계돼 있어(두 호출부 모두 `_empActorNonAdmin ? _sanitizeEmployeeRecord(...)
// : rawEmpIn`로 admin 쓰기는 이 함수 자체를 완전히 건너뛴다 — role/salary 등 다른 필드는
// "admin은 무엇이든 쓸 수 있다"는 이 코드베이스의 기존 신뢰 모델과 일치해 문제가 없지만,
// photoUrl은 신원이 아니라 내용(크기·형식) 자체가 문제라 admin 쓰기도 반드시 검증해야
// 한다 — 처음엔 이 구분을 놓치고 _sanitizeEmployeeRecord 안에만 넣어, 정작 문제였던
// admin 직접 /save 호출 경로가 전혀 검증되지 않는 채로 남아있었다(테스트로 재현해 발견).
// 클라이언트(uploadEmpEditPhoto())가 "이미지 타입+300KB 이하"를 검증하지만 전부 브라우저
// 측 검사일 뿐이라, /save를 직접 호출하면 수십MB 데이터나 이미지가 아닌 임의 문자열도
// 그대로 저장돼 전 직원이 매 GET /data마다 받는 employees 배열의 응답 크기를 무한히
// 부풀릴 수 있었다(XSS 자체는 _orgAvatarHtml()이 항상 h()로 이스케이프해 별도로 닫혀있음을
// 확인했으나, 저장공간·응답크기 남용은 막혀있지 않았음). 빈 문자열(사진 제거)은 항상
// 허용, 그 외엔 클라이언트가 실제로 만드는 형태(FileReader.readAsDataURL 결과)와 동일한
// 300KB 상한을 강제하고, 위반 시 그 필드만 저장값으로 되돌린다(요청 전체를 거부하지 않음).
function _sanitizePhotoUrl(rawEmp, stored) {
  if (!rawEmp || !rawEmp.photoUrl) return rawEmp;
  const validPhoto = typeof rawEmp.photoUrl === "string"
    && rawEmp.photoUrl.length <= 420000 // 300KB 원본의 base64 인코딩(×4/3) + data URI 프리픽스 여유
    && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*$/i.test(rawEmp.photoUrl);
  if (validPhoto) return rawEmp;
  return { ...rawEmp, photoUrl: stored ? stored.photoUrl : undefined };
}
// employees[].salary/hire 값 검증 — _sanitizePhotoUrl과 같이 actor 신원과 무관하게(관리자
// 쓰기도) 항상 실행된다. 화면 폼(type="number"/"date")은 값을 제한하지만 서버는 /save로
// 들어온 값을 그대로 저장해, API 직접 호출·잘못된 일괄 업로드로 salary가 음수·문자열·NaN이
// 되거나 hire가 날짜가 아닌 문자열이 되면 급여 계산·근속연수·연차 발생이 NaN으로 깨졌다.
// - salary: 유한한 숫자이고 0 이상 100억 이하여야 한다(undefined/null/빈 문자열은 미입력으로 허용).
// - hire: 빈 값이거나 실제 존재하는 날짜여야 한다. CSV/엑셀 일괄 업로드가 "2020.1.2",
//   "2020/01/02"처럼 구분자·자릿수가 다른 값을 그대로 넣어 온 기존 데이터가 있어, 구분자(. / -)와
//   한 자리 월·일은 허용하고 값은 변형하지 않는다. 완전히 날짜가 아닌 값만 거부한다.
// 위반 시 그 필드만 저장값으로 되돌린다(요청 전체를 거부하지 않음). 저장값과 같은 값이 다시
// 들어오는 것(기존 데이터의 재저장)은 형식이 낡았더라도 항상 통과시킨다.
function _lenientDateOk(v) {
  const m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1900 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function _sanitizeEmployeeSalaryHire(rawEmp, stored) {
  if (!rawEmp) return rawEmp;
  let out = rawEmp;
  const revert = (key) => { if (out === rawEmp) out = { ...rawEmp }; out[key] = stored ? stored[key] : undefined; };
  const sal = rawEmp.salary;
  if (sal !== undefined && sal !== null && sal !== "" && !(stored && sal === stored.salary)) {
    if (typeof sal !== "number" || !Number.isFinite(sal) || sal < 0 || sal > 10000000000) revert("salary");
  }
  const hire = rawEmp.hire;
  if (hire !== undefined && hire !== null && hire !== "" && !(stored && hire === stored.hire)) {
    if (typeof hire !== "string" || !_lenientDateOk(hire.trim())) revert("hire");
  }
  return out;
}
// 다면평가 최종등급(compGradeResults, {empId:{year:{grade,score,...}}} 형태의 nested
// 싱글톤)은 comp-grade-view(admin 전용 화면)에서만 계산·조정되는데, 이 필드 자체는
// gradeResults와 마찬가지로 전혀 게이팅되지 않고 있었다 — GET /data는 이미 non-admin에게
// 본인 키만 보이도록 좁히고 있지만(filterDataForRole) 쓰기 쪽엔 대응하는 방어가 없어, 사원이
// 자기 다면평가 최종 등급을 직접 /save로 "S"로 써넣을 수 있었다. salary와 동일한 근거로
// (정상적인 self-service 경로가 전혀 없음) admin 외에는 통째로 저장값으로 되돌린다.
function _sanitizeCompGradeResultsForRole(incoming, stored, actor) {
  if (!actor || actor.role === "admin") return incoming;
  return stored;
}
// 세션/토큰 철회 방어(2026-08-19 외부 감사 P0-5). 로그인 토큰(JWT류, signToken())은 만료
// 시각까지(SESSION_TTL_SEC, 기본 12시간) 스스로 유효함을 증명하는 완전한 stateless 토큰이라,
// 서버가 그 사이에 employees 레코드를 바꿔도(퇴직 처리로 active:false, 강등으로 role 하향,
// 관리자의 비밀번호 강제 초기화 등) 이미 발급된 토큰 자체는 계속 유효했다 — 실측 가능한
// 문제: 방금 퇴직 처리된 직원이 여전히 들고 있는 토큰으로 자연 만료 전까지 계속 API를
// 호출할 수 있었다. role/pw/active 중 하나라도 실제로 바뀌면 그 레코드의 authVersion을
// 1 증가시키고, 로그인 시 발급하는 토큰에 그 시점의 authVersion을 함께 실어(authenticate()
// 미들웨어 참고) 매 요청마다 "토큰에 찍힌 버전 == 지금 저장된 버전"을 대조 — 다르면 그
// 토큰은 즉시 무효로 취급된다(재로그인해야 새 버전의 토큰을 받음). 새 레코드(ex 없음)는
// 비교 대상이 없으면 새로운 난수 버전으로 시작한다. 삭제 후 같은 ID를 복구할 때
// 0을 재사용하면 삭제 전 토큰이 다시 유효해질 수 있으므로 요청값도 재사용하지 않는다.
const _verifiedTwoFactorChange = Symbol("verifiedTwoFactorChange");
function _preserveTwoFactor(raw, stored, actor) {
  if (stored && actor?.[_verifiedTwoFactorChange] === String(raw.id)) return raw;
  const next = { ...raw };
  for (const key of ["twoFactorSecret", "twoFactorEnabled"]) {
    delete next[key];
    if (stored && Object.prototype.hasOwnProperty.call(stored, key)) next[key] = stored[key];
  }
  return next;
}
function _nextAuthVersion(ex, emp, pw) {
  if (!ex) return crypto.randomInt(1, 2 ** 48 - 1);
  const prev = Number(ex.authVersion) || 0;
  const changed = pw !== ex.pw || emp.role !== ex.role || !!emp.active !== !!ex.active ||
    !!emp.twoFactorEnabled !== !!ex.twoFactorEnabled || emp.twoFactorSecret !== ex.twoFactorSecret;
  return changed ? prev + 1 : prev;
}
async function persistData(data, changedBy = "system", companyId = null, actor = null) {
  return _withSaveLock(() => _withDistributedSaveLock(companyId, () => _persistDataLocked(data, changedBy, companyId, actor)));
}
// `externalClient` is reserved for the snapshot-restore workflow.  That route
// owns a wider transaction which also covers deleteExtras and budget_store, so
// this function must join it instead of committing a partial HR restore first.
// /save의 전체 상태 에코를 거부로 오인하지 않도록 실제 업무 필드가 달라진 경우만
// 보고한다. null은 신규·보호 레코드의 모든 전송 필드(서버 메타데이터 제외)를 비교한다.
const _SAVE_FEEDBACK_FIELDS = {
  // 새 권한 제한 컬렉션이 추가돼도 /save가 거부 사실을 묵살하지 않도록 자동 포함한다.
  // 아래 명시 필드는 읽기 응답의 일부 필드가 숨겨지는 경우 비교 범위를 좁힌다.
  ...Object.fromEntries(Object.keys(_APPROVAL_GATED_FIELDS).map(field => [field, null])),
  employmentRecords: ["employeeId", "type", "title", "status", "startDate", "endDate", "decisionDate", "note", "documentRef", "reviewOwnerId", "reviewStatus", "reviewDecision", "reviewNote"],
  laborContracts: ["empId", "title", "contractType", "startDate", "endDate", "content", "status", "signatureName", "declineReason"],
  learningCourses: ["name", "category", "provider", "instructorName", "delivery", "startDate", "endDate", "hours", "capacity", "cost", "status", "description", "internalNote"],
  learningAssignments: ["courseId", "empId", "status", "assignedAt", "dueDate", "completedAt", "score", "certificateNo", "evidenceRef", "note", "source", "sourceDocId", "approvedCost", "costCenter", "settlementStatus", "settledAt", "settledAmount", "settlementNote"],
  approvalDocs: null,
  payslips: null,
  payrollAdjustments: null,
  yearEndSettlements: null,
  positionRequests: null,
  engagementActions: null,
};
function _saveFeedbackChangeRequested(field, incoming, stored) {
  if (!Object.prototype.hasOwnProperty.call(_SAVE_FEEDBACK_FIELDS, field)) return false;
  if (!stored) return true;
  // 읽기 권한에 따라 일부 필드(예: 교육과정 internalNote)가 응답에서 제거된다.
  // 전송되지 않은 필드는 사용자가 지우려는 의도로 간주하지 않는다.
  const keys = _SAVE_FEEDBACK_FIELDS[field] || Object.keys(incoming).filter(key => !["id", "updatedAt", "createdAt"].includes(key));
  return keys.some(key => Object.prototype.hasOwnProperty.call(incoming, key) &&
    JSON.stringify(incoming[key] ?? null) !== JSON.stringify(stored[key] ?? null));
}

// 레거시 원장의 삭제된 직원 참조는 읽기/정정이 가능해야 한다. 신규 기록 또는
// 대상 직원 변경에 한해 현재 회사 직원 존재 여부를 저장 잠금 안에서 확인한다.
function _changedHrEmployeeRef(field, incoming, stored) {
  const key = field === "employmentRecords" ? "employeeId" : ["learningAssignments", "trainingEnrollments"].includes(field) ? "empId" : null;
  if (!key || !incoming) return null;
  const id = String(incoming[key] ?? "");
  return !stored || id !== String(stored[key] ?? "") ? id : null;
}

// 사용자가 보낸 신규 레코드가 최종 저장본에 없을 때의 사유. 필드별로 알려진 원인이 있으면 구체화한다.
function _silentNotSavedReason(field) {
  if (field === "welfarePoints") return "WELFARE_OVERSPEND";
  if (["trainingEnrollments", "learningAssignments"].includes(field)) return "LEARNING_INVALID";
  return "NOT_SAVED";
}
// 필드 단위로 값이 달라진 경우의 사유: 마감 → 확정 → 더 최신 수정 순으로 구체화하고, 알 수 없으면 일반 사유.
function _silentPartialReason(item, finalRecord, keys, settings) {
  if (item.moduleDisabled) return "MODULE_DISABLED";
  if (finalRecord?.confirmed === true || finalRecord?.finalConfirmed === true) return "CONFIRMED";
  if (item.field === "kpiEntries" && _kpiDeadlineBlocks(settings) && keys.some(k => /status|score|stage|confirm|comment|feedback/i.test(k))) return "DEADLINE";
  if (item.incomingUpdatedAt && String(finalRecord?.updatedAt || "") > String(item.incomingUpdatedAt)) return "CONFLICT_NEWER";
  return "PARTIAL_FIELDS";
}
function _kpiDeadlineBlocks(settings) {
  const deadlineStr = settings && typeof settings.kpiApprovalDeadline === "string" ? settings.kpiApprovalDeadline.trim() : "";
  const deadlineMs = deadlineStr ? Date.parse(deadlineStr + "T23:59:59") : NaN;
  const adjustmentOpen = !!(settings && settings.kpiAdjustmentPeriod && settings.kpiAdjustmentPeriod.open);
  return Number.isFinite(deadlineMs) && Date.now() > deadlineMs && !adjustmentOpen;
}
// 게이팅 거부의 기본 사유. 확정된 급여명세서처럼 "이미 끝난 항목"은 권한이 아니라 확정 상태가
// 이유이므로 구분해서 알린다(그 외에는 역할·메뉴 권한·허용되지 않은 상태 전이로 본다).
function _gateRejectReason(field, stored) {
  if (field === "payslips" && stored?.confirmed) return "CONFIRMED";
  return "PERMISSION";
}

function _payrollPeriodBlock(record, prior) {
  if (!record) return null;
  const period = `${Number(record.year)}-${Number(record.month)}`;
  const lockedMonths = prior.settings?.payrollLockedMonths;
  const locked = (Array.isArray(lockedMonths) ? lockedMonths : []).some(value => {
    const [year, month] = String(value).split("-");
    return `${Number(year)}-${Number(month)}` === period;
  });
  if (locked) return "PAYROLL_LOCKED";
  return (prior.payslips || []).some(p => p.confirmed &&
    String(p.empId) === String(record.empId) &&
    Number(p.year) === Number(record.year) && Number(p.month) === Number(record.month))
    ? "CONFIRMED" : null;
}

function _payrollRewardConflict(record, stored, basis) {
  if (!record || !_saveFeedbackChangeRequested("payrollAdjustments", record, stored)) return null;
  if (record.source === "performance_reward") {
    const year = Number(record.evalYear);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 ||
        record.sourceKey !== `performance:${year}:${record.empId}`) return "VALIDATION";
  }
  // 장기근속 포상은 직원×근속연수당 정확히 한 번만 급여에 반영돼야 한다. UI는
  // `longservice-${empId}-${years}`를 만들지만 서버가 sourceKey의 모양을 검증하지 않으면
  // 동일 포상을 다른 키로 바꿔 여러 달에 반복 지급할 수 있다. sourceKey 중복 검사는
  // 아래에서 JSON/PG 공통으로 수행되므로, 먼저 신뢰할 수 있는 정규 키로 강제한다.
  if (record.source === "longservice_award") {
    const years = Number(record.longServiceYears);
    if (!Number.isInteger(years) || years < 1 || years > 100 ||
        record.sourceKey !== `longservice-${record.empId}-${years}`) return "VALIDATION";
  }
  if (record.sourceKey && basis.some(row => String(row.id) !== String(record.id) &&
      row.sourceKey === record.sourceKey)) return "PAYROLL_DUPLICATE";
  return null;
}

async function _persistDataLocked(data, changedBy = "system", companyId = null, actor = null, externalClient = null, prepareEffects = null) {
  // Internal journal cannot be injected, cleared or echoed by a client/backup.
  delete data._pendingSaveEffects;
  if (Array.isArray(data.trainingCourses)) data.trainingCourses = data.trainingCourses.map(course => {
    if (!course) return course;
    const { enrollmentCounts: _readOnlyCounts, ...storedCourse } = course;
    return storedCourse;
  });
  const rejectedRecords = [];
  // reason은 lib/save-feedback.js의 사유 코드. 화면이 "왜 저장되지 않았는지"를 그대로 보여준다.
  const rejectSaveRecord = (field, incoming, stored, reason = "PERMISSION") => {
    if (incoming?.id != null && _saveFeedbackChangeRequested(field, incoming, stored) &&
        !rejectedRecords.some(r => r.field === field && r.id === String(incoming.id))) {
      rejectedRecords.push({ field, id: String(incoming.id), ...saveRejectInfo(reason) });
    }
  };
  const rejectSaveDeletion = (field, tombstone, reason = "DELETE_FORBIDDEN") => {
    if (tombstone?.id != null && !rejectedRecords.some(r => r.field === field && r.id === String(tombstone.id))) {
      rejectedRecords.push({ field, id: String(tombstone.id), operation: "delete", ...saveRejectInfo(reason) });
    }
  };
  if (data._enforceSingletonCas) {
    if (!Array.isArray(data._changedSingletonKeys)) {
      throw httpError(428, "SINGLETON_REVISION_REQUIRED", "설정 저장 전 최신 revision 정보가 필요합니다.");
    }
    const changedKeys = new Set(data._changedSingletonKeys);
    for (const key of REVISIONED_SINGLETON_FIELDS) {
      if (!changedKeys.has(key)) {
        delete data[key]; // 전체 상태 echo가 stale singleton을 덮어쓰지 않게 한다.
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(data._singletonRevisions || {}, key)) {
        throw httpError(428, "SINGLETON_REVISION_REQUIRED", `${key} 설정의 최신 revision 정보가 필요합니다.`, { key });
      }
    }
  }
  // kpiEntries.weight(비중,%)는 화면 입력칸엔 별다른 제한이 없고(saveKpiDraft가 Number(...)||20
  // 폴백만 함) 서버도 전혀 검증하지 않아, API를 직접 호출하면 음수·수천% 같은 값이 그대로
  // 저장됐다 — 이 값은 다면/역량 등급 산정(assignCompPoolGrades 호출부의 weighted average,
  // totalWt=sum(weight), wtScore=sum(secondScore*weight/totalWt))에 분모·가중치로 그대로
  // 쓰여, 한 항목의 weight를 극단값으로 넣으면 그 직원의 최종 등급(승급/성과급에 연결)이
  // 임의로 조작될 수 있었다(실측 재현 확인). kpiEntries는 employees처럼 자체 테이블을 쓰고
  // GENERIC_LIST_FIELDS의 승인게이팅 경로를 타지 않으므로, JSON/Postgres 두 분기가 공유하는
  // 이 지점(둘 다 data.kpiEntries를 그대로 읽는다)에서 0~100 범위로 clamp — 다른 필드는
  // 건드리지 않고 이 값만 보정해, 문제 있는 weight 하나 때문에 정상적인 나머지 목표 데이터가
  // 통째로 버려지지 않게 한다.
  if (Array.isArray(data.kpiEntries)) {
    for (const kpi of data.kpiEntries) {
      if (!kpi || kpi.weight == null) continue;
      const w = Number(kpi.weight);
      kpi.weight = Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0;
    }
  }
  // KPI 승인 위조 방어(_sanitizeKpiEntry 주석 참고) — admin은 그대로 통과(기존 관례와 동일).
  // loadData()로 이 저장이 반영되기 "전" 스냅샷(직원 dept/team, 기존 kpiEntries)을 한 번만
  // 불러와 JSON/Postgres 두 모드에서 공통으로 사용 — 요청자의 부서/팀·기존 승인 상태는
  // 클라이언트가 보낸 값(위조 가능)이 아니라 이 스냅샷에서 판단한다.
  if (Array.isArray(data.kpiEntries) && data.kpiEntries.length && actor && actor.role !== "admin") {
    const _kpiGatePrior = await loadData(companyId);
    const _kpiEmpById = new Map((_kpiGatePrior.employees || []).map(e => [String(e.id), e]));
    const _kpiStoredById = new Map((_kpiGatePrior.kpiEntries || []).map(k => [String(k.id), k]));
    const _kpiActorEmp = actor.empId != null ? _kpiEmpById.get(String(actor.empId)) : null;
    // _sanitizeKpiEntry는 권한 없이 새로 만들어진 레코드에 한해 null을 반환할 수 있다
    // (menuPerms로 kpi/kpi-results 둘 다 꺼진 본인의 신규 목표 등록 차단) — 아래 두 분기
    // 모두 `kpi.id`에 바로 접근하므로(예: JSON 모드 `for (const kpi of ...)`), null이 섞인
    // 채로 넘기면 TypeError로 요청이 죽는다(Express 4는 async 핸들러의 동기 throw를 못
    // 잡아 응답 없이 hang — 이 프로젝트에서 반복된 사고 클래스). 여기서 즉시 걸러낸다.
    data.kpiEntries = data.kpiEntries
      .map(kpi => _sanitizeKpiEntry(kpi, kpi && kpi.id != null ? _kpiStoredById.get(String(kpi.id)) : null, actor, _kpiActorEmp, _kpiEmpById, _kpiGatePrior.settings))
      .filter(kpi => kpi !== null);
  }
  // 삭제 표식은 실제 행 삭제뿐 아니라 singleton에도 보관된다. PostgreSQL의 삭제
  // 루프만 권한 검사하면 거부한 표식이 DB에 남아 다음 관리자의 저장에서 실행될 수 있다.
  // JSON/PG 공통으로 저장 전에 표식 자체를 정리한다. 이미 삭제된 합법적 표식은
  // 이전 저장본에 같은 id가 있을 때만 보존해 오래된 클라이언트의 재생성을 막는다.
  const requestedTombstones = data.recordTombstones || {};
  // 승인 문서와 복지포인트는 감사·금전 원장이므로 blob 삭제 표식을 허용하지 않는다.
  // 경비/초과근무의 회수 UI는 본인의 승인 대기 신청에만 제공한다. 승인 이후의
  // 신청이나 타인 신청을 지우면 결재/급여 근거가 사라지므로 서버에서도 동일하게 제한한다.
  const specialDeleteFields = new Set(["approvalDocs", "welfarePoints", "certRequests", "expenseClaims", "overtimeRequests"]);
  const hasGatedTombstones = Object.entries(requestedTombstones).some(([field, rows]) =>
    (field === "kpiEntries" || specialDeleteFields.has(field) || Object.prototype.hasOwnProperty.call(_WRITE_GATED_FIELDS, field)) && Array.isArray(rows) && rows.length);
  const hasRoomTombstones = Array.isArray(data.roomReservationTombstones) && data.roomReservationTombstones.length;
  if (hasGatedTombstones || hasRoomTombstones) {
    const prior = await loadData(companyId);
    const priorEmpById = new Map((prior.employees || []).filter(e => e?.id != null).map(e => [String(e.id), e]));
    const actorEmp = actor?.empId != null ? priorEmpById.get(String(actor.empId)) || null : null;
    const keepAuthorized = (field, rows, previousRows) => {
      const storedById = new Map((prior[field] || []).filter(r => r?.id != null).map(r => [String(r.id), r]));
      const previousIds = new Set((previousRows || []).filter(t => t?.id != null).map(t => String(t.id)));
      return rows.filter(t => {
        if (!t || t.id == null) return false;
        const id = String(t.id), stored = storedById.get(id);
        if (!stored) return previousIds.has(id);
        if (specialDeleteFields.has(field)) {
          const allowed = (field === "expenseClaims" || field === "overtimeRequests") &&
            stored.status === "pending" && actor?.empId != null && stored.empId != null &&
            String(stored.empId) === String(actor.empId);
          if (!allowed) { rejectSaveDeletion(field, t); return false; }
          return true;
        }
        if (field === "kpiEntries") {
          const ownerEmp = priorEmpById.get(String(stored.userId));
          const allowed = !!actor && _menuPermsAllow("kpi", actor) && (
            actor.role === "admin" ||
            (actor.empId != null && stored.userId != null && String(actor.empId) === String(stored.userId)) ||
            (actor?.role === "director" && actorEmp && ownerEmp && actorEmp.dept === ownerEmp.dept) ||
            (actor?.role === "leader" && actorEmp && ownerEmp && actorEmp.dept === ownerEmp.dept && actorEmp.team === ownerEmp.team)
          );
          if (!allowed || stored.goalSub === 1) { rejectSaveDeletion(field, t); return false; }
          return true;
        }
        if (field === "workforceScenarios" && stored.status === "approved") { rejectSaveDeletion(field, t); return false; }
        // 근로계약: 관리자만, 작성중·거절·취소 상태만 삭제할 수 있다(발송·서명된 계약은 증빙이라 보존).
        if (field === "laborContracts" && (actor?.role !== "admin" || ["sent", "signed"].includes(stored.status))) { rejectSaveDeletion(field, t); return false; }
        if (!_writeGateAllowed(field, stored, actor, actorEmp, prior.settings)) { rejectSaveDeletion(field, t); return false; }
        return true;
      });
    };
    for (const [field, rows] of Object.entries(requestedTombstones)) {
      if ((field !== "kpiEntries" && !specialDeleteFields.has(field) && !Object.prototype.hasOwnProperty.call(_WRITE_GATED_FIELDS, field)) || !Array.isArray(rows)) continue;
      requestedTombstones[field] = keepAuthorized(field, rows, prior.recordTombstones?.[field]);
    }
    if (hasRoomTombstones) {
      data.roomReservationTombstones = keepAuthorized("roomReservations", data.roomReservationTombstones, prior.roomReservationTombstones);
    }
  }
  // Check persisted periods while holding the company save lock. A client cannot
  // unlock and rewrite a closed month in one request, or move its rows elsewhere.
  if (["payrollAdjustments", "payslips"].some(field =>
      Array.isArray(data[field]) || data.recordTombstones?.[field]?.length)) {
    const prior = await loadData(companyId, externalClient || pool);
    for (const field of ["payrollAdjustments", "payslips"]) {
      const storedById = new Map((prior[field] || []).map(row => [String(row.id), row]));
      if (Array.isArray(data[field])) data[field] = data[field].map(row => {
        if (!row || row.id == null) return row;
        const stored = storedById.get(String(row.id));
        if (!_saveFeedbackChangeRequested(field, row, stored)) return row;
        const reason = _payrollPeriodBlock(stored, prior) || _payrollPeriodBlock(row, prior);
        if (!reason) return row;
        rejectSaveRecord(field, row, stored, reason);
        return stored || null;
      }).filter(Boolean);
      if (Array.isArray(data.recordTombstones?.[field])) {
        data.recordTombstones[field] = data.recordTombstones[field].filter(t => {
          const reason = _payrollPeriodBlock(storedById.get(String(t.id)), prior);
          if (!reason) return true;
          rejectSaveDeletion(field, t, reason);
          return false;
        });
      }
    }
  }
  if (USE_JSON_FILE) {
    // Save the full client state to the JSON file
    const expectedSingletonRevisions = data._singletonRevisions || {};
    const nextSingletonRevisions = { ...(_fileStore._singletonRevisions || {}) };
    for (const key of REVISIONED_SINGLETON_FIELDS) {
      if (data[key] === undefined || isDeepStrictEqual(data[key], _fileStore[key])) continue;
      const currentRevision = Number(nextSingletonRevisions[key]) || 0;
      const expectedRevision = Number(expectedSingletonRevisions[key]) || 0;
      if (Object.prototype.hasOwnProperty.call(expectedSingletonRevisions, key) && expectedRevision !== currentRevision) {
        throw httpError(409, "SINGLETON_REVISION_CONFLICT", "다른 사용자가 설정을 먼저 변경했습니다. 최신 데이터를 불러온 뒤 다시 시도하세요.", {
          key, currentRevision,
        });
      }
      nextSingletonRevisions[key] = currentRevision + 1;
    }
    const existingById = {};
    for (const e of (_fileStore.employees || [])) existingById[e.id] = e;
    const existingKpiById = {};
    for (const k of (_fileStore.kpiEntries || [])) existingKpiById[k.id] = k;

    // NOTE: GET /data strips `pw` before it ever reaches the client (see
    // stripPwField), so the client can never learn the server-side bcrypt
    // hash — it always resends each employee's original plaintext password
    // on every save (getFullState() always includes the full `employees`
    // array, on every autosave, for every module: leave requests, board
    // posts, attendance edits, etc.). Previously this branch re-ran
    // bcrypt.hash(pw,10) for every one of ~258 employees on every single
    // save regardless of whether anything actually changed, which took
    // 20+ seconds (measured) and blew past the client's 15s save timeout —
    // the root cause of intermittent "저장이 안 되는" failures across the
    // whole app. Only re-hash when the record is new or has genuinely been
    // updated since the last save (same updatedAt-newer-than-stored check
    // already used below to decide whether to record history); otherwise
    // keep the existing hash untouched.
    // data.employees(및 kpiEntries)가 아예 없는(undefined) 저장 요청 — 예: settings만
    // 바꾸는 저장 — 은 기존 목록을 그대로 유지해야 한다. 그런데 아래 employees는 항상
    // `data.employees || []`를 매핑해 만들어지고, 그 결과가 아래 최종 `_fileStore = {...}`
    // 조립에서 무조건 덮어쓰기 때문에, employees 필드를 생략한 어떤 인증된 요청(관리자가
    // 아니어도 됨, /save는 requireAuth만 요구)이든 현재 버전과 일치하기만 하면(스마트머지를
    // 건너뛰는 정상 경로) 회사 전체 직원 목록이 그 자리에서 빈 배열로 지워졌다(실측 재현:
    // POST /save body에 employees를 아예 넣지 않고 현재 _version만 맞춰 보내면 로그인 계정
    // 포함 전 직원이 통째로 삭제됨). Postgres/SaaS 모드(실제 운영 배포)는 upsert-only 구조라
    // (아래 else 분기, "들어온 id만 갱신하고 없는 건 안 지운다") 이 문제가 없고, 여기 JSON
    // 파일(자체 호스팅) 모드에만 있던 결함이다. employees 키 자체가 없을 때만(명시적으로
    // 빈 배열 `[]`을 보낸 경우는 "전원 삭제"라는 의도된 요청일 수 있어 그대로 존중) 기존
    // 목록을 보존한다.
    const employeesInputMissing = data.employees === undefined;
    const _empActorNonAdmin = !!(actor && actor.role !== "admin");
    const _empActorOwnRecord = (actor && actor.empId != null) ? existingById[actor.empId] : null;
    const employees = employeesInputMissing ? (_fileStore.employees || []) : await Promise.all((data.employees || []).map(async (rawEmpIn) => {
      const ex0 = existingById[rawEmpIn.id];
      const rawEmp = _preserveTwoFactor(_sanitizeEmployeeSalaryHire(_sanitizePhotoUrl(_empActorNonAdmin ? _sanitizeEmployeeRecord(rawEmpIn, ex0, actor, _empActorOwnRecord) : rawEmpIn, ex0), ex0), ex0, actor);
      const ex = existingById[rawEmp.id];
      const oldTs = ex ? (ex.updatedAt || ex.createdAt || "") : "";
      const newTs = rawEmp.updatedAt || rawEmp.createdAt || "";
      const changed = !ex || newTs > oldTs;
      // 비밀번호는 관리자 또는 본인만 바꿀 수 있다(doChangePW()가 유일한 정상 self-service
      // 경로 — 현재 비밀번호로 /login 재인증 후 자기 레코드의 pw만 바꾼다). 그 외에는 무시하고
      // 기존 해시를 그대로 유지한다(2026-08-19 외부 감사 P0-1 — 남의 레코드에 새 pw를 실어
      // 보내면 그대로 저장돼 계정을 탈취할 수 있었다).
      const isSelf = actor && actor.empId != null && String(actor.empId) === String(rawEmp.id);
      const pwAllowed = !_empActorNonAdmin || isSelf;
      let pw = rawEmp.pw;
      if (!changed || !pwAllowed) pw = ex ? ex.pw : undefined;
      else if (pw == null || pw === "") pw = ex?.pw;
      else pw = await hashPlaintextPw(pw);
      const emp = { ...rawEmp, pw };
      emp.authVersion = _nextAuthVersion(ex, emp, pw);
      if (!ex) {
        _recordFileHistory("employees", emp.id, "insert", changedBy, emp);
      } else if (changed) {
        _recordFileHistory("employees", emp.id, "update", changedBy, emp);
      }
      return emp;
    }));
    const trustedEmployeeIds = new Set(employees.filter(e => e?.id != null).map(e => String(e.id)));
    const duplicateLoginIds = warnDuplicateLoginIds(employees);

    // Same fix as above: only log kpi history when the record is new or
    // genuinely newer than what's stored, instead of `>=` which re-logged
    // a redundant "update" entry for every unchanged kpi entry on every
    // save, flooding out real audit history against the MAX_FILE_HISTORY cap.
    for (const kpi of (data.kpiEntries || [])) {
      if (!kpi.id) continue;
      const ex = existingKpiById[kpi.id];
      if (!ex) {
        _recordFileHistory("kpi", kpi.id, "insert", changedBy, kpi);
      } else {
        const oldTs = ex.updatedAt || ex.createdAt || "";
        const newTs = kpi.updatedAt || kpi.createdAt || "";
        if (newTs > oldTs) _recordFileHistory("kpi", kpi.id, "update", changedBy, kpi);
      }
    }
    _saveFileHistory();

    // payslips/kpiEntries/lowPerfData/coreTalentPool/welfarePoints are now filtered by role
    // before ever reaching a non-privileged client (see filterDataForRole in GET /data) —
    // that client's local copy of these fields is intentionally incomplete (only their own
    // records, or empty entirely for lowPerfData), so a plain overwrite of `_fileStore[field]`
    // with `data[field]` on their next autosave would wipe out every other employee's record.
    // Always merge these fields by id against what's already stored (same union semantics
    // smartMerge uses for a stale save) instead of trusting the incoming array to be the
    // complete set, then apply this save's own tombstones so genuine deletions still take
    // effect. Safe by construction: mergeArrayById only touches ids actually present in the
    // incoming array, so ids a filtered client never received (and therefore can't send back)
    // are left untouched from _fileStore.
    const _tomb = data.recordTombstones || {};
    // 승인 게이팅(_sanitizeGatedRecord 주석 참고): 경비청구·초과근무·증명서의 승인/반려
    // 전이는 저장 직전에 저장본과 대조해 권한 없는 것을 되돌린다. 요청자의 부서/팀은
    // 클라이언트가 보낸 data.employees(위조 가능)가 아니라 저장본에서 읽는다.
    const _actorEmpJson = actor && actor.empId != null
      ? (_fileStore.employees || []).find(e => String(e.id) === String(actor.empId)) || null
      : null;
    // 게이트가 필요한 삭제 표식은 JSON/PG 공통 저장 전 단계에서 이미 검증했다.
    // payrollAdjustments의 복리후생 파생 레코드 예외(_sanitizeGatedRecord 주석 참고)가
    // 신뢰할 수 있는 결재문서 상태를 보려면, 이 요청에 함께 실려온 approvalDocs를 (나중에
    // approvalDocsFinal을 만들 때와) 동일하게 미리 위조방지 처리해둬야 한다 — 그래야 같은
    // 요청 안에서 "방금 승인됨" 상태로 갓 전이된 문서를 이 시점에도 신뢰해 참조할 수 있다.
    // approvalDocsFinal 계산 시 이 맵을 그대로 재사용해 _sanitizeApprovalDoc을 중복 실행하지
    // 않는다. sourceDocId가 이번 요청의 approvalDocs에 없으면(이전 요청에서 이미 승인된
    // 문서를 뒤늦게 참조하는 경우) 저장된 값으로 폴백한다.
    const _sanitizedIncomingApprovalDocsById = new Map();
    // 금액 구간 결재자 서버 강제용 — 구간 설정과 재직 여부는 요청 본문이 아니라 저장본에서 읽는다.
    const _approvalTierActiveIds = _amountTierActiveSet(_fileStore.approvalChainSettings, _fileStore.employees);
    if (Array.isArray(data.approvalDocs)) {
      const storedDocsById = new Map((_fileStore.approvalDocs || []).map(d => [String(d.id), d]));
      for (const d of data.approvalDocs) {
        if (d && d.id != null) {
          const stored = storedDocsById.get(String(d.id));
          let approvalWhy = null;
          const sanitized = _sanitizeApprovalDoc(d, stored, actor, {
            chainSettings: _fileStore.approvalChainSettings,
            activeEmpIds: _approvalTierActiveIds,
            onReject: c => { approvalWhy = c; },
          });
          if (!sanitized || JSON.stringify(sanitized) !== JSON.stringify(d)) rejectSaveRecord("approvalDocs", d, stored, approvalWhy || "APPROVAL_FORBIDDEN");
          _sanitizedIncomingApprovalDocsById.set(String(d.id), sanitized);
        }
      }
    }
    const _storedApprovalDocsById = new Map((_fileStore.approvalDocs || []).map(d => [String(d.id), d]));
    const _resolveApprovalDocForGate = (id) => {
      if (id == null) return null;
      const key = String(id);
      return _sanitizedIncomingApprovalDocsById.get(key) || _storedApprovalDocsById.get(key) || null;
    };
    for (const gatedField of Object.keys(_APPROVAL_GATED_FIELDS)) {
      if (!Array.isArray(data[gatedField])) continue;
      const storedList = _fileStore[gatedField] || [];
      const storedById = new Map(storedList.map(r => [String(r.id), r]));
      data[gatedField] = data[gatedField]
        .map(r => {
          if (!r || r.id == null) return r;
          const stored = storedById.get(String(r.id));
          const approvalDocForGate = (["payrollAdjustments", "learningAssignments"].includes(gatedField) && !stored)
            ? _resolveApprovalDocForGate(r.sourceDocId) : null;
          const _okrOwnerId = r.ownerId ?? stored?.ownerId;
          const targetEmpForGate = (gatedField === "compSessions" && r.targetId != null)
            ? (_fileStore.employees || []).find(e => String(e.id) === String(r.targetId)) || null
            : (gatedField === "okrObjectives" && _okrOwnerId != null)
            ? (_fileStore.employees || []).find(e => String(e.id) === String(_okrOwnerId)) || null : null;
          const reviewOwnerId = r.reviewOwnerId ?? stored?.reviewOwnerId;
          const reviewOwnerEmp = gatedField === "employmentRecords" && reviewOwnerId != null
            ? (_fileStore.employees || []).find(e => String(e.id) === String(reviewOwnerId)) || null : null;
          let out = _sanitizeGatedRecord(gatedField, r, stored, actor, _actorEmpJson, _fileStore.settings, approvalDocForGate, targetEmpForGate, _fileStore.engagementSurveys || [], reviewOwnerEmp);
          if (!out || (stored && JSON.stringify(out) === JSON.stringify(stored))) rejectSaveRecord(gatedField, r, stored, _gateRejectReason(gatedField, stored));
          const changedEmployeeRef = _changedHrEmployeeRef(gatedField, out, stored);
          if (out && changedEmployeeRef !== null && !trustedEmployeeIds.has(changedEmployeeRef)) {
            rejectSaveRecord(gatedField, r, stored, "EMPLOYEE_REF");
            out = stored ? { ...stored } : null;
          }
          // 값 범위·형식 검증(_validateFieldValues 주석 참고) — 권한 검사를 통과한 뒤에도
          // 값 자체가 오염돼 있으면 저장본으로 되돌린다(신규 레코드면 드롭).
          if (out && !_validateFieldValues(gatedField, out, storedList)) {
            rejectSaveRecord(gatedField, r, stored, "VALIDATION");
            out = stored ? { ...stored } : null;
          }
          return out;
        })
        .filter(r => r !== null);
      // JSON 모드는 한 요청에 실린 신규 레코드를 일괄 병합하므로, 저장본만 기준으로
      // 검증하면 같은 요청 안의 중복 포지션 코드/재직자 이중 배정을 놓칠 수 있다.
      // 이미 수락한 요청 레코드를 차례로 검증 기준에 더해 이 우회를 막는다.
      if (gatedField === "payrollAdjustments") {
        const deadIds = new Set((_tomb.payrollAdjustments || []).map(t => String(t.id)));
        const basis = new Map(storedList.filter(p => !deadIds.has(String(p.id))).map(p => [String(p.id), p]));
        data[gatedField] = data[gatedField].map(rec => {
          const stored = storedById.get(String(rec.id));
          if (stored && (rec.updatedAt || rec.createdAt || "") < (stored.updatedAt || stored.createdAt || "")) {
            rejectSaveRecord(gatedField, rec, stored, "CONFLICT_NEWER");
            return stored;
          }
          const why = _payrollRewardConflict(rec, stored, [...basis.values()]);
          if (why) { rejectSaveRecord(gatedField, rec, stored, why); return stored || null; }
          basis.set(String(rec.id), rec);
          return rec;
        }).filter(Boolean);
      }
      if (gatedField === "workforcePositions") {
        const accepted = [];
        data[gatedField] = data[gatedField].filter(rec => {
          if (!rec || rec.id == null) return false;
          const basis = [
            ...storedList.filter(p => p && String(p.id) !== String(rec.id)),
            ...accepted.filter(p => String(p.id) !== String(rec.id)),
          ];
          if (!_validateFieldValues(gatedField, rec, basis)) { rejectSaveRecord(gatedField, rec, storedById.get(String(rec.id)), "VALIDATION"); return false; }
          accepted.push(rec);
          return true;
        });
      }
      if (gatedField === "learningAssignments") {
        const incomingIds = new Set(data[gatedField].filter(r => r?.id != null).map(r => String(r.id)));
        const basis = storedList.filter(r => r?.id != null && !incomingIds.has(String(r.id)));
        const courses = Array.isArray(data.learningCourses)
          ? mergeArrayById(_fileStore.learningCourses || [], data.learningCourses)
          : (_fileStore.learningCourses || []);
        data[gatedField] = data[gatedField].filter(rec => {
          if (!rec || rec.id == null || !_validateFieldValues(gatedField, rec, { assignments: basis, courses })) {
            rejectSaveRecord(gatedField, rec, storedById.get(String(rec?.id)), "LEARNING_INVALID");
            return false;
          }
          basis.push(rec);
          return true;
        });
      }
      if (gatedField === "welfarePoints") {
        const beforeDrop = data[gatedField];
        data[gatedField] = _dropOverspentWelfare(data[gatedField], storedList, actor);
        const kept = new Set(data[gatedField].map(r => String(r?.id)));
        for (const rec of beforeDrop) if (rec?.id != null && !kept.has(String(rec.id))) rejectSaveRecord(gatedField, rec, null, "WELFARE_OVERSPEND");
      }
      if (gatedField === "trainingEnrollments") {
        const courses = mergeArrayById(_fileStore.trainingCourses || [], data.trainingCourses);
        let basis = [...storedList];
        data[gatedField] = data[gatedField].map(rec => {
          const stored = storedById.get(String(rec.id));
          let why = null;
          const next = normalizeEnrollment(rec, stored, courses, basis, actor, code => { why = code; });
          if (!next || !isDeepStrictEqual(rec, next)) rejectSaveRecord(gatedField, rec, next || stored, why || "PERMISSION");
          if (next) basis = [...basis.filter(r => String(r.id) !== String(next.id)), next];
          return next;
        }).filter(Boolean);
      }
      if (gatedField === "okrObjectives") {
        // parentOkrId 전용 2차 패스(위 _okrParentLinkValid 주석 참고) — storedList(이전
        // 저장값) + 이번 요청에서 이미 통과한 형제 레코드까지 basis로 넘겨, 같은 디바운스
        // 구간에 부모·자식 OKR이 함께 처음 생성되는 흔한 경우도 정상 통과시킨다. 위반 시
        // 레코드 전체가 아니라 parentOkrId 필드만 되돌린다(신규면 null).
        const storedByIdOkr = new Map(storedList.map(r => [String(r.id), r]));
        const accepted = [];
        data[gatedField] = data[gatedField].map(rec => {
          if (!rec || rec.id == null) return rec;
          const basis = [
            ...storedList.filter(p => p && String(p.id) !== String(rec.id)),
            ...accepted.filter(p => p && String(p.id) !== String(rec.id)),
          ];
          let out = rec;
          if (!_okrParentLinkValid(rec, basis)) {
            const ownStored = storedByIdOkr.get(String(rec.id));
            out = { ...rec, parentOkrId: ownStored ? (ownStored.parentOkrId ?? null) : null };
          }
          accepted.push(out);
          return out;
        });
      }
    }
    function _mergeProtectedField(field) {
      let merged = mergeArrayById(_fileStore[field], data[field]);
      const dead = _tomb[field];
      if (dead && dead.length) {
        const deadIds = new Set(dead.map(t => t.id));
        merged = merged.filter(r => !(r && deadIds.has(r.id)));
      }
      return merged;
    }
    const kpiEntriesFinal   = _mergeProtectedField("kpiEntries");
    const payslipsFinal     = _mergeProtectedField("payslips");
    const yearEndSettlementsFinal = _mergeProtectedField("yearEndSettlements");
    const lowPerfDataFinal  = _mergeProtectedField("lowPerfData");
    const coreTalentPoolFinal = _mergeProtectedField("coreTalentPool");
    const welfarePointsFinal  = _mergeProtectedField("welfarePoints");
    const payrollAdjustmentsFinal = _mergeProtectedField("payrollAdjustments");
    const gradeAdjustHistoryFinal = _mergeProtectedField("gradeAdjustHistory");
    const certRequestsFinal       = _mergeProtectedField("certRequests");
    const changeRequestsFinal     = _mergeProtectedField("changeRequests");
    const attendanceRecordsFinal  = _mergeProtectedField("attendanceRecords");
    const scheduleEventsFinal     = _mergeProtectedField("scheduleEvents");
    const personalTasksFinal      = _mergeProtectedField("personalTasks");
    const workReportsFinal        = _mergeProtectedField("workReports");
    // 오늘 filterDataForRole()에 새로 추가한 9개 필드도 동일하게 보호 — 필터링된(불완전한)
    // 로컬 배열이 그대로 재저장돼 다른 직원의 레코드를 지우는 사고를 막는다(위 6개 필드와
    // 동일한 이유). Postgres 모드는 원래 upsert-only(들어온 id만 갱신)라 이미 안전.
    const expenseClaimsFinal    = _mergeProtectedField("expenseClaims");
    const overtimeRequestsFinal = _mergeProtectedField("overtimeRequests");
    const mandatoryTrainingFinal = _mergeProtectedField("mandatoryTraining");
    const leaveUsagePlansFinal  = _mergeProtectedField("leaveUsagePlans");
    const healthCheckupLogFinal = _mergeProtectedField("healthCheckupLog");
    const certLogFinal          = _mergeProtectedField("certLog");
    const onboardingFlowsFinal  = _mergeProtectedField("onboardingFlows");
    const tieNotificationsFinal = _mergeProtectedField("tieNotifications");
    const orgChartHistoryFinal  = _mergeProtectedField("orgChartHistory");
    // _WRITE_GATED_FIELDS에 새 관리자/역할 제한 컬렉션이 추가될 때마다 위 목록에 사람이
    // 수동으로 한 줄을 더하지 않으면, 그 필드를 볼 수 없는 사용자의 빈 배열 echo가 JSON
    // 저장 모드에서 원장을 통째로 덮어쓸 수 있었다(workforcePositions에서 재현). 권한
    // 컬렉션 전체를 선언부에서 자동 파생해 항상 저장본과 id 병합하도록 한다.
    const writeGatedFieldFinals = Object.fromEntries(
      Object.keys(_WRITE_GATED_FIELDS).map(field => [field, _mergeProtectedField(field)])
    );
    // 결재 위조 방어(_sanitizeApprovalDoc 주석 참고): 병합 전에 들어온 문서를 저장본과
    // 대조해 권한 없는 결재 칸 변경을 되돌린다.
    const approvalDocsFinal = (() => {
      const storedList = _fileStore.approvalDocs || [];
      // 위에서(_sanitizedIncomingApprovalDocsById) 이미 sanitize해둔 값을 그대로 재사용 —
      // _sanitizeApprovalDoc을 여기서 다시 돌리지 않는다(순수 함수라 결과는 같지만 중복 실행).
      const incoming = Array.isArray(data.approvalDocs)
        ? data.approvalDocs.map(d => (d && d.id != null) ? _sanitizedIncomingApprovalDocsById.get(String(d.id)) : d)
        : data.approvalDocs;
      let merged = mergeArrayById(storedList, incoming);
      const dead = _tomb["approvalDocs"];
      if (dead && dead.length) {
        const deadIds = new Set(dead.map(t => t.id));
        merged = merged.filter(r => !(r && deadIds.has(r.id)));
      }
      return merged;
    })();
    // compGradeResults is a nested singleton ({empId:{year:{...}}}), not an id-keyed array —
    // filterDataForRole() now narrows it to the requester's own key for non-admin, so (like the
    // array fields above) a plain overwrite would wipe out every other employee's grade result.
    // mergeNestedObject() unions per-employee/per-year keys from both sides instead (same helper
    // smartMerge() already uses for the version-conflict path — this covers the direct-overwrite
    // path too, which smartMerge never touches).
    const compGradeResultsFinal = data.compGradeResults !== undefined
      ? mergeNestedObject(_fileStore.compGradeResults,
          _sanitizeCompGradeResultsForRole(data.compGradeResults, _fileStore.compGradeResults, actor))
      : _fileStore.compGradeResults;
    // compResponses is filtered differently — not whole-record hiding but per-record FIELD
    // stripping (evaluator identity/content removed for records the requester didn't author,
    // to protect multi-rater anonymity; see filterDataForRole). A stripped copy still carries
    // the record's id with the *same* updatedAt/createdAt as the original, so plain
    // mergeArrayById's ">=" tie-break would let the incoming stripped copy overwrite the full
    // stored record on every non-admin autosave. Guard against that: an incoming record
    // missing the content-only field `answers` (present only on a full/unstripped record) is
    // treated as a redacted echo and ignored whenever a full record already exists server-side.
    function _mergeCompResponses() {
      const existingById = {};
      for (const r of (_fileStore.compResponses || [])) if (r && r.id != null) existingById[r.id] = r;
      const incoming = Array.isArray(data.compResponses) ? data.compResponses : [];
      const merged = { ...existingById };
      for (const item of incoming) {
        if (!item || item.id == null) continue;
        const ex = existingById[item.id];
        if (ex && !("answers" in item)) continue; // redacted echo — keep the full stored record
        if (!ex || (item.updatedAt || item.createdAt || "") >= (ex.updatedAt || ex.createdAt || "")) {
          merged[item.id] = item;
        }
      }
      let result = Object.values(merged);
      const dead = _tomb.compResponses;
      if (dead && dead.length) {
        const deadIds = new Set(dead.map(t => t.id));
        result = result.filter(r => !(r && deadIds.has(r.id)));
      }
      return result;
    }
    const compResponsesFinal = _mergeCompResponses();

    // Defense in depth alongside the smartMerge fix above: even for a save that skips
    // smartMerge (client claims to be exactly at the current version), keep any existing
    // collection the incoming payload doesn't mention instead of dropping it — a plain
    // `{...data, employees}` would silently delete every field absent from `data`.
    const nextStore = {
      ..._fileStore, ...data, employees,
      _singletonRevisions: nextSingletonRevisions,
      kpiEntries: kpiEntriesFinal, payslips: payslipsFinal, yearEndSettlements: yearEndSettlementsFinal,
      lowPerfData: lowPerfDataFinal, coreTalentPool: coreTalentPoolFinal,
      welfarePoints: welfarePointsFinal, compResponses: compResponsesFinal,
      payrollAdjustments: payrollAdjustmentsFinal, gradeAdjustHistory: gradeAdjustHistoryFinal,
      certRequests: certRequestsFinal, changeRequests: changeRequestsFinal,
      attendanceRecords: attendanceRecordsFinal, scheduleEvents: scheduleEventsFinal,
      personalTasks: personalTasksFinal, workReports: workReportsFinal,
      expenseClaims: expenseClaimsFinal, overtimeRequests: overtimeRequestsFinal,
      mandatoryTraining: mandatoryTrainingFinal, leaveUsagePlans: leaveUsagePlansFinal,
      healthCheckupLog: healthCheckupLogFinal, certLog: certLogFinal,
      onboardingFlows: onboardingFlowsFinal, tieNotifications: tieNotificationsFinal,
      orgChartHistory: orgChartHistoryFinal,
      approvalDocs: approvalDocsFinal, compGradeResults: compGradeResultsFinal,
      ...writeGatedFieldFinals,
    };
    if (prepareEffects) {
      const effects = await prepareEffects(nextStore);
      if (effects.events.length || effects.revisions.length) {
        nextStore._pendingSaveEffects = [...(_fileStore._pendingSaveEffects || []), effects];
      }
    }
    const nextVersion = _getVersion(companyId) + 1;
    nextStore._version = nextVersion;
    await _atomicWriteFile(JSON_FILE, JSON.stringify(nextStore, null, 2));
    _fileStore = nextStore;
    _bumpVersion(companyId);
    return { duplicateLoginIds, rejectedRecords };
  }
  const client = externalClient || await pool.connect();
  const ownsTransaction = !externalClient;
  try {
    if (ownsTransaction) await client.query("BEGIN");

    // ── employees upsert + history ────────────────────────────────────────────
    // id 컬럼 자체는 여전히 전역 유일(설계상 회사마다 새 시퀀스를 쓰지 않음, _getNextEmployeeId
    // 참고)이라 정상 흐름에서는 다른 회사의 id와 충돌하지 않는다. 그래도 클라이언트가 (스푸핑
    // 등으로) 다른 회사 소유의 id를 보내는 경우에 대비해, 기존 행의 company_id가 요청자의
    // company_id와 다르면 그 레코드는 조용히 건너뛴다(404/403 대신 무시 — 다른 회사 리소스의
    // 존재 자체를 노출하지 않는다는 이 세션의 인가 원칙과 동일).
    const _empActorNonAdmin = !!(actor && actor.role !== "admin");
    // director의 gradeResults 조정 권한 판정(_sanitizeEmployeeRecord 주석 참고)에
    // actor 자신의 dept가 필요하다 — 매 레코드마다 다시 조회하지 않도록 루프 밖에서 한 번만.
    let _empActorOwnRecord = null;
    if (_empActorNonAdmin && actor.empId != null) {
      const { rows: actorRows } = await client.query("SELECT data FROM employees WHERE id = $1", [actor.empId]);
      _empActorOwnRecord = actorRows.length ? actorRows[0].data : null;
    }
    for (const rawEmpIn of (data.employees || [])) {
      if (!rawEmpIn.id) continue;
      const { rows } = await client.query(
        "SELECT data, company_id FROM employees WHERE id = $1", [rawEmpIn.id]
      );
      if (rows.length && companyId && rows[0].company_id && rows[0].company_id !== companyId) continue;
      const storedEmpRow = rows.length ? rows[0].data : null;
      const rawEmp = _preserveTwoFactor(_sanitizeEmployeeSalaryHire(_sanitizePhotoUrl(
        _empActorNonAdmin ? _sanitizeEmployeeRecord(rawEmpIn, storedEmpRow, actor, _empActorOwnRecord) : rawEmpIn,
        storedEmpRow
      ), storedEmpRow), storedEmpRow, actor);
      // 비밀번호는 관리자 또는 본인만(2026-08-19 외부 감사 P0-1 — JSON 파일 모드와 동일한
      // 방어를 Postgres/SaaS 모드에도 적용).
      const isSelf = actor && actor.empId != null && String(actor.empId) === String(rawEmp.id);
      const pwAllowed = !_empActorNonAdmin || isSelf;
      if (rows.length === 0) {
        let pw = rawEmp.pw;
        if (!pwAllowed) pw = undefined;
        else if (pw != null && pw !== "") pw = await hashPlaintextPw(pw);
        const emp = { ...rawEmp, pw, authVersion: _nextAuthVersion(null, rawEmp, pw) };
        await client.query(
          "INSERT INTO employees (id, data, company_id) VALUES ($1, $2, $3)",
          [emp.id, emp, companyId]
        );
        await client.query(
          "INSERT INTO employee_history (employee_id, action, changed_by, data, company_id) VALUES ($1,'insert',$2,$3,$4)",
          [emp.id, changedBy, emp, companyId]
        );
      } else {
        const oldTs = rows[0].data.updatedAt || rows[0].data.createdAt || "";
        const newTs = rawEmp.updatedAt || rawEmp.createdAt || "";
        // Strictly-newer check (not >=): the client always resends every
        // employee's plaintext pw on every save (GET /data strips the hash,
        // so it can never echo it back), so an equal timestamp means "no
        // real change" — treating it as a change re-ran bcrypt.hash(pw,10)
        // for every employee on every save (20+ seconds for ~258 employees,
        // blowing past the client's 15s save timeout). See matching fix in
        // the JSON-file branch above.
        if (newTs > oldTs) {
          let pw = rawEmp.pw;
          if (!pwAllowed) pw = rows[0].data.pw;
          else if (pw == null || pw === "") pw = rows[0].data.pw;
          else pw = await hashPlaintextPw(pw);
          const emp = { ...rawEmp, pw, authVersion: _nextAuthVersion(rows[0].data, { ...rawEmp, pw }, pw) };
          await client.query(
            "UPDATE employees SET data = $2, updated_at = NOW() WHERE id = $1",
            [emp.id, emp]
          );
          await client.query(
            "INSERT INTO employee_history (employee_id, action, changed_by, data, company_id) VALUES ($1,'update',$2,$3,$4)",
            [emp.id, changedBy, emp, companyId]
          );
        }
      }
    }
    let duplicateLoginIds = [];
    if ((data.employees || []).length) {
      const { rows: allEmp } = companyId
        ? await client.query("SELECT data FROM employees WHERE is_deleted = FALSE AND company_id = $1", [companyId])
        : await client.query("SELECT data FROM employees WHERE is_deleted = FALSE");
      duplicateLoginIds = warnDuplicateLoginIds(allEmp.map(r => r.data));
    }

    // ── kpi_entries upsert + history ──────────────────────────────────────────
    for (const kpi of (data.kpiEntries || [])) {
      if (!kpi.id) continue;
      const empId   = kpi.employeeId || kpi.employee_id || null;
      const evalYear = kpi.year ? parseInt(kpi.year) : null;
      const { rows } = await client.query(
        "SELECT data, company_id FROM kpi_entries WHERE id = $1", [kpi.id]
      );
      if (rows.length && companyId && rows[0].company_id && rows[0].company_id !== companyId) continue;
      if (rows.length === 0) {
        await client.query(
          "INSERT INTO kpi_entries (id, employee_id, eval_year, data, company_id) VALUES ($1,$2,$3,$4,$5)",
          [kpi.id, empId, evalYear, kpi, companyId]
        );
        await client.query(
          "INSERT INTO kpi_history (kpi_id, action, changed_by, data, company_id) VALUES ($1,'insert',$2,$3,$4)",
          [kpi.id, changedBy, kpi, companyId]
        );
      } else {
        const oldTs = rows[0].data.updatedAt || rows[0].data.createdAt || "";
        const newTs = kpi.updatedAt || kpi.createdAt || "";
        if (newTs >= oldTs) {
          await client.query(
            "UPDATE kpi_entries SET data = $2, employee_id = $3, eval_year = $4, updated_at = NOW() WHERE id = $1",
            [kpi.id, kpi, empId, evalYear]
          );
          await client.query(
            "INSERT INTO kpi_history (kpi_id, action, changed_by, data, company_id) VALUES ($1,'update',$2,$3,$4)",
            [kpi.id, changedBy, kpi, companyId]
          );
        }
      }
    }

    // ── generic id-keyed collections (attendance, payslips, approvals, etc.) ──
    // Historically upsert-only: a record removed from the client's array (a user clicking
    // "삭제") was simply never re-sent, but nothing here ever issued a DELETE, so it stayed
    // in app_collections forever and could resurface on the next full load. recordTombstones
    // (see mergeArrayById/smartMerge) now records exactly which ids were locally deleted, so
    // apply those as real deletes here — the same fix kpi_entries gets just below.
    //
    // company_id (2단계): 이 테이블의 PK가 (company_id, collection, id) 복합키로 바뀌었으므로
    // (schema.sql 참고), "이미 존재하는 레코드인지" 조회하는 tie-break SELECT도 반드시
    // company_id로 스코프해야 한다 — 스코프하지 않으면 id가 우연히 같은 다른 회사의 레코드를
    // "기존 레코드"로 착각해(예: 그 회사의 최신 updatedAt이 이 회사가 지금 저장하려는 값보다
    // 최신으로 보이면) 이 회사의 정당한 저장을 조용히 건너뛰는 버그가 생긴다. companyId는
    // 항상 req.auth.companyId(서버가 검증한 토큰)에서만 오므로, 클라이언트가 다른 회사의
    // company_id를 지정해 쓰기를 스푸핑할 방법 자체가 없다 — employees/kpi_entries처럼
    // "다른 회사 소유면 건너뛴다"는 별도 방어 코드가 필요 없는 이유이기도 하다(회사가 다르면
    // 애초에 별개의 PK 행이라 서로 절대 겹치지 않는다). company_id IS NULL(백필 전 레거시 행)도
    // 함께 매칭해 마이그레이션 전환 기간 동안 자기 자신의 레거시 데이터를 정상적으로 이어받게
    // 한다 — 이 완화는 tie-break 조회에만 적용하고, 실제 INSERT/UPDATE는 항상 이 요청의
    // 진짜 companyId로만 기록한다.
    const recordTombstones = data.recordTombstones || {};
    // 복지포인트 잔액 초과 사용 차단은 그 직원·연도의 전체 원장이 필요해 항목별 SELECT로는
    // 부족하다 — 신규 use 레코드가 실제로 있을 때만 컬렉션을 한 번 읽어 걸러낸다.
    if (Array.isArray(data.welfarePoints) && actor && actor.role !== "admin") {
      const { rows: wpRows } = await client.query(
        "SELECT data FROM app_collections WHERE collection = 'welfarePoints' AND (company_id = $1 OR company_id IS NULL)",
        [companyId || null]
      );
      const beforeDrop = data.welfarePoints;
      data.welfarePoints = _dropOverspentWelfare(data.welfarePoints, wpRows.map(r => r.data), actor);
      const kept = new Set(data.welfarePoints.map(r => String(r?.id)));
      for (const rec of beforeDrop) if (rec?.id != null && !kept.has(String(rec.id))) rejectSaveRecord("welfarePoints", rec, null, "WELFARE_OVERSPEND");
    }
    // 승인 게이팅에 쓸 요청자의 부서/팀. 클라이언트가 보낸 data.employees는 위조 가능하므로
    // 저장본에서 읽는다. 초과근무 승인처럼 실제로 필요할 때 한 번만 조회하고 재사용한다.
    let _actorEmpPg, _actorEmpPgLoaded = false;
    const _getActorEmpPg = async () => {
      if (_actorEmpPgLoaded) return _actorEmpPg;
      _actorEmpPgLoaded = true;
      _actorEmpPg = null;
      if (actor && actor.empId != null) {
        const { rows } = await client.query(
          "SELECT data FROM employees WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)",
          [actor.empId, companyId || null]
        );
        _actorEmpPg = rows.length ? rows[0].data : null;
      }
      return _actorEmpPg;
    };
    // 저성과자 열람·수정 허용자 목록(settings.lowPerformerViewers)도 클라이언트가 보낸
    // data.settings가 아니라 저장본에서 읽는다.
    let _settingsPg, _settingsPgLoaded = false;
    const _getSettingsPg = async () => {
      if (_settingsPgLoaded) return _settingsPg;
      _settingsPgLoaded = true;
      const { rows } = await client.query(
        "SELECT data FROM app_singletons WHERE key = 'settings' AND (company_id = $1 OR company_id IS NULL)",
        [companyId || null]
      );
      _settingsPg = rows.length ? rows[0].data : {};
      return _settingsPg;
    };
    // 금액 구간 결재자 서버 강제(_missingAmountTierApprovers 주석 참고)용 — 저장된 구간 설정과
    // 구간 결재자의 재직 여부를 요청당 한 번만 조회한다(새 결재문서가 있을 때만 호출됨).
    let _approvalTierCtxPg = null;
    const _getApprovalTierCtxPg = async () => {
      if (_approvalTierCtxPg) return _approvalTierCtxPg;
      const { rows } = await client.query(
        "SELECT data FROM app_singletons WHERE key = 'approvalChainSettings' AND (company_id = $1 OR company_id IS NULL)",
        [companyId || null]
      );
      const chainSettings = rows.length ? rows[0].data : {};
      const ids = (Array.isArray(chainSettings?.amountTiers) ? chainSettings.amountTiers : [])
        .filter(t => t && t.empId != null).map(t => String(t.empId));
      const emps = [];
      for (const id of new Set(ids)) { const e = await _getEmployeeByIdPg(id); if (e) emps.push(e); }
      _approvalTierCtxPg = { chainSettings, activeEmpIds: _amountTierActiveSet(chainSettings, emps) };
      return _approvalTierCtxPg;
    };
    // payrollAdjustments의 복리후생 파생 레코드 예외(_sanitizeGatedRecord 주석 참고)용 —
    // 특정 sourceDocId의 결재문서를 조회해 _sanitizeApprovalDoc으로 위조여부까지 확인한
    // "신뢰 가능한" 버전을 돌려준다. 이번 요청의 data.approvalDocs에 그 문서가 함께 실려
    // 왔으면(정상 흐름 — 승인과 동시에 파생 레코드가 만들어짐) 그 값을 sanitize해서 쓰고,
    // 없으면(이전 요청에서 이미 승인된 문서를 뒤늦게 참조) DB에 이미 저장된 값을 그대로
    // 신뢰한다. id별로 한 번만 조회해 재사용한다.
    const _approvalDocForGateCache = new Map();
    const _getApprovalDocForGate = async (id) => {
      if (id == null) return null;
      const key = String(id);
      if (_approvalDocForGateCache.has(key)) return _approvalDocForGateCache.get(key);
      const { rows } = companyId
        ? await client.query(
            "SELECT data FROM app_collections WHERE collection = 'approvalDocs' AND id = $1 AND (company_id = $2 OR company_id IS NULL)",
            [key, companyId]
          )
        : await client.query(
            "SELECT data FROM app_collections WHERE collection = 'approvalDocs' AND id = $1",
            [key]
          );
      const stored = rows.length ? rows[0].data : null;
      const incomingMatch = Array.isArray(data.approvalDocs) ? data.approvalDocs.find(d => d && String(d.id) === key) : null;
      const resolved = incomingMatch ? _sanitizeApprovalDoc(incomingMatch, stored, actor) : stored;
      _approvalDocForGateCache.set(key, resolved);
      return resolved;
    };
    // compSessions의 _canManageCompSessionTarget 판정에 쓸 피평가자(targetId) 직원 레코드.
    // _getActorEmpPg와 동일한 캐시 패턴 — id별로 한 번만 조회해 재사용한다.
    const _employeeByIdPgCache = new Map();
    const _getEmployeeByIdPg = async (id) => {
      if (id == null) return null;
      const key = String(id);
      if (_employeeByIdPgCache.has(key)) return _employeeByIdPgCache.get(key);
      const { rows } = await client.query(
        "SELECT data FROM employees WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)",
        [id, companyId || null]
      );
      const resolved = rows.length ? rows[0].data : null;
      _employeeByIdPgCache.set(key, resolved);
      return resolved;
    };
    // 이중예약 검사(_roomReservationConflicts)는 그 회의실의 기존 예약 전체가 필요해
    // 단건 SELECT로는 부족하다 — roomReservations를 실제로 쓸 때만 한 번 조회해 재사용한다.
    let _roomReservationsPg, _roomReservationsPgLoaded = false;
    const _getRoomReservationsPg = async () => {
      if (_roomReservationsPgLoaded) return _roomReservationsPg;
      _roomReservationsPgLoaded = true;
      const { rows } = await client.query(
        "SELECT data FROM app_collections WHERE collection = 'roomReservations' AND (company_id = $1 OR company_id IS NULL)",
        [companyId || null]
      );
      _roomReservationsPg = rows.map(r => r.data);
      return _roomReservationsPg;
    };
    let _learningCoursesPg, _learningAssignmentsPg;
    const _loadLearningCollectionsPg = async () => {
      if (_learningCoursesPg && _learningAssignmentsPg) {
        return { courses: _learningCoursesPg, assignments: _learningAssignmentsPg };
      }
      const { rows } = await client.query(
        "SELECT collection, data FROM app_collections WHERE collection = ANY($1::text[]) AND (company_id = $2 OR company_id IS NULL)",
        [["learningCourses", "learningAssignments"], companyId || null]
      );
      _learningCoursesPg = rows.filter(r => r.collection === "learningCourses").map(r => r.data);
      _learningAssignmentsPg = rows.filter(r => r.collection === "learningAssignments").map(r => r.data);
      return { courses: _learningCoursesPg, assignments: _learningAssignmentsPg };
    };
    let _engagementSurveysPg;
    const _getEngagementSurveysPg = async () => {
      if (_engagementSurveysPg) return _engagementSurveysPg;
      const { rows } = await client.query(
        "SELECT data FROM app_collections WHERE collection = 'engagementSurveys' AND (company_id = $1 OR company_id IS NULL)",
        [companyId || null]
      );
      _engagementSurveysPg = rows.map(r => r.data);
      return _engagementSurveysPg;
    };
    let trainingContext;
    const loadTrainingContext = async () => {
      if (!trainingContext) {
        const { rows } = await client.query(
          "SELECT collection, data FROM app_collections WHERE collection = ANY($1) AND company_id IS NOT DISTINCT FROM $2",
          [["trainingCourses", "trainingEnrollments"], companyId || null]);
        trainingContext = { courses: rows.filter(r => r.collection === "trainingCourses").map(r => r.data),
          enrollments: rows.filter(r => r.collection === "trainingEnrollments").map(r => r.data) };
      }
      return trainingContext;
    };
    for (const field of GENERIC_LIST_FIELDS) {
      const items = data[field];
      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || item.id == null) continue;
          const { rows } = companyId
            ? await client.query(
                "SELECT data FROM app_collections WHERE collection = $1 AND id = $2 AND (company_id = $3 OR company_id IS NULL)",
                [field, String(item.id), companyId]
              )
            : await client.query(
                "SELECT data FROM app_collections WHERE collection = $1 AND id = $2",
                [field, String(item.id)]
              );
          // compResponses is filtered by filterDataForRole() with per-record FIELD stripping
          // (evaluator identity/content removed for records the requester didn't author, to
          // protect multi-rater anonymity), not whole-record hiding like the other generic
          // fields — a redacted echo carries the same id/updatedAt as the real record, so the
          // usual "newer wins" tie-break would let it silently overwrite the full stored
          // content on every non-admin autosave. A record missing `answers` (present only on
          // a full/unstripped record) is that redacted echo — ignore it whenever a full
          // record already exists server-side, regardless of timestamp.
          if (field === "compResponses" && rows.length && !("answers" in item)) continue;
          const oldTs = rows.length ? (rows[0].data.updatedAt || rows[0].data.createdAt || "") : "";
          const newTs = item.updatedAt || item.createdAt || "";
          if (rows.length && newTs < oldTs) {
            rejectSaveRecord(field, item, rows[0].data, "CONFLICT_NEWER");
            continue; // server has a newer copy, keep it
          }
          // 결재 위조 방어(_sanitizeApprovalDoc / _sanitizeGatedRecord 주석 참고).
          // 저장본은 바로 위에서 이미 조회했으므로 추가 쿼리 없이 그대로 대조한다.
          const storedItem = rows.length ? rows[0].data : null;
          let toWrite = item;
          if (field === "approvalDocs") {
            let approvalWhy = null;
            toWrite = _sanitizeApprovalDoc(item, storedItem, actor,
              (!storedItem && actor?.role !== "admin") ? { ...(await _getApprovalTierCtxPg()), onReject: c => { approvalWhy = c; } } : undefined);
            if (!toWrite || (storedItem && JSON.stringify(toWrite) !== JSON.stringify(item))) rejectSaveRecord(field, item, storedItem, approvalWhy || "APPROVAL_FORBIDDEN");
            if (!toWrite) continue;
          } else if (_APPROVAL_GATED_FIELDS[field]) {
            const approvalDocForGate = (["payrollAdjustments", "learningAssignments"].includes(field) && !storedItem)
              ? await _getApprovalDocForGate(item.sourceDocId) : null;
            const _okrOwnerIdPg = item.ownerId ?? storedItem?.ownerId;
            const targetEmpForGate = (field === "compSessions" && item.targetId != null)
              ? await _getEmployeeByIdPg(item.targetId)
              : (field === "okrObjectives" && _okrOwnerIdPg != null)
              ? await _getEmployeeByIdPg(_okrOwnerIdPg) : null;
            const reviewOwnerId = item.reviewOwnerId ?? storedItem?.reviewOwnerId;
            const reviewOwnerEmp = field === "employmentRecords" && reviewOwnerId != null
              ? await _getEmployeeByIdPg(reviewOwnerId) : null;
            toWrite = _sanitizeGatedRecord(field, item, storedItem, actor, await _getActorEmpPg(), await _getSettingsPg(), approvalDocForGate, targetEmpForGate,
              field === "engagementResponses" ? await _getEngagementSurveysPg() : null, reviewOwnerEmp);
            if (!toWrite || (storedItem && JSON.stringify(toWrite) === JSON.stringify(storedItem))) rejectSaveRecord(field, item, storedItem, _gateRejectReason(field, storedItem));
            if (toWrite === null) continue;   // 권한 없이 새로 만들어진 레코드 — 쓰지 않음
          }
          // 값 범위·형식 검증(_validateFieldValues 주석 참고, JSON모드와 동일 규칙).
          if (field === "trainingEnrollments" && !isDeepStrictEqual(toWrite, storedItem)) {
            const context = await loadTrainingContext();
            let why = null;
            const next = normalizeEnrollment(toWrite, storedItem, context.courses, context.enrollments, actor, code => { why = code; });
            if (!next || !isDeepStrictEqual(toWrite, next)) rejectSaveRecord(field, item, next || storedItem, why || "PERMISSION");
            if (!next) continue;
            toWrite = next;
          }
          let validationList = null;
          if (field === "payrollAdjustments") {
            const { rows: adjustmentRows } = await client.query(
              "SELECT data FROM app_collections WHERE collection = 'payrollAdjustments' AND (company_id = $1 OR company_id IS NULL)",
              [companyId || null]);
            const deadIds = new Set((data.recordTombstones?.payrollAdjustments || []).map(t => String(t.id)));
            const basis = adjustmentRows.map(r => r.data).filter(r => !deadIds.has(String(r.id)));
            const why = _payrollRewardConflict(toWrite, storedItem, basis);
            if (why) {
              rejectSaveRecord(field, item, storedItem, why);
              continue;
            }
          }
          if (field === "roomReservations") validationList = await _getRoomReservationsPg();
          else if (field === "learningAssignments") validationList = await _loadLearningCollectionsPg();
          else if (field === "workforcePositions") {
            const { rows: positionRows } = await client.query(
              "SELECT data FROM app_collections WHERE collection = 'workforcePositions' AND (company_id = $1 OR company_id IS NULL)",
              [companyId || null]
            );
            validationList = positionRows.map(r => r.data);
          }
          if (toWrite && !_validateFieldValues(field, toWrite, validationList)) {
            rejectSaveRecord(field, item, storedItem, field === "learningAssignments" ? "LEARNING_INVALID" : "VALIDATION");
            toWrite = storedItem;
            if (toWrite === null) continue;
          }
          const changedEmployeeRef = _changedHrEmployeeRef(field, toWrite, storedItem);
          if (toWrite && changedEmployeeRef !== null && !await _getEmployeeByIdPg(changedEmployeeRef)) {
            rejectSaveRecord(field, item, storedItem, "EMPLOYEE_REF");
            toWrite = storedItem;
            if (toWrite === null) continue;
          }
          // OKR parentOkrId 전용 검증(위 _okrParentLinkValid 주석 참고) — 매 아이템 직전에
          // 다시 조회해 같은 트랜잭션 안에서 앞서 INSERT된 형제 OKR(부모가 이 배치에서 막
          // 함께 생성된 경우)까지 basis에 포함시킨다. 위반 시 parentOkrId 필드만 되돌린다.
          if (toWrite && field === "okrObjectives" && toWrite.parentOkrId != null) {
            const { rows: okrRows } = await client.query(
              "SELECT data FROM app_collections WHERE collection = 'okrObjectives' AND (company_id = $1 OR company_id IS NULL)",
              [companyId || null]
            );
            const okrBasis = okrRows.map(r => r.data).filter(o => o && String(o.id) !== String(toWrite.id));
            if (!_okrParentLinkValid(toWrite, okrBasis)) {
              toWrite = { ...toWrite, parentOkrId: storedItem ? (storedItem.parentOkrId ?? null) : null };
            }
          }
          await client.query(
            `INSERT INTO app_collections (collection, id, company_id, data, updated_at) VALUES ($1,$2,$3,$4,NOW())
             ON CONFLICT (company_id, collection, id) DO UPDATE SET data = $4, updated_at = NOW()`,
            [field, String(item.id), companyId, JSON.stringify(toWrite)]
          );
          // 같은 요청에 여러 배정이 들어오면 뒤 레코드도 앞에서 막 저장한 배정을 보도록
          // 메모리 검증 기준을 갱신한다. 회사별 저장 잠금과 함께 동시 정원 초과도 차단한다.
          if (field === "trainingEnrollments" && trainingContext) {
            trainingContext.enrollments = [...trainingContext.enrollments.filter(r => String(r.id) !== String(toWrite.id)), toWrite];
          }
          if (field === "learningAssignments" && _learningAssignmentsPg) {
            _learningAssignmentsPg = [
              ..._learningAssignmentsPg.filter(r => r && String(r.id) !== String(toWrite.id)),
              toWrite,
            ];
          } else if (field === "learningCourses" && _learningCoursesPg) {
            _learningCoursesPg = [
              ..._learningCoursesPg.filter(r => r && String(r.id) !== String(toWrite.id)),
              toWrite,
            ];
          }
        }
      }
      // roomReservations predates the generic recordTombstones mechanism and still tracks
      // its own deletions in data.roomReservationTombstones (see mergeTombstones) — fold
      // both sources in so DB mode actually deletes them too, not just JSON-file mode.
      const extraDead = field === "roomReservations" ? (data.roomReservationTombstones || []) : [];
      const allowedDead = [];
      for (const t of [...(recordTombstones[field] || []), ...extraDead]) {
        if (!t || t.id == null) continue;
        if (_WRITE_GATED_FIELDS[field]) {
          const { rows: deadRows } = companyId
            ? await client.query("SELECT data FROM app_collections WHERE collection = $1 AND id = $2 AND (company_id = $3 OR company_id IS NULL)", [field, String(t.id), companyId])
            : await client.query("SELECT data FROM app_collections WHERE collection = $1 AND id = $2", [field, String(t.id)]);
          const stored = deadRows.length ? deadRows[0].data : null;
          if (!stored || (field === "workforceScenarios" && stored.status === "approved") ||
              !_writeGateAllowed(field, stored, actor, await _getActorEmpPg(), await _getSettingsPg())) continue;
        }
        allowedDead.push(String(t.id));
      }
      const deadIds = allowedDead;
      if (deadIds.length) {
        // (company_id = $3 OR $3 IS NULL): companyId가 있으면 이 회사 소유 행만(레거시 NULL
        // 행은 건드리지 않음 — 삭제는 되돌릴 수 없는 작업이라 employees/kpiEntries의 /restore
        // deleteExtras와 동일하게 보수적으로 처리), companyId를 모르면(레거시 호출부 방어용)
        // 기존처럼 전역으로 삭제한다.
        await client.query(
          "DELETE FROM app_collections WHERE collection = $1 AND id = ANY($2) AND (company_id = $3 OR $3 IS NULL)",
          [field, deadIds, companyId]
        );
      }
    }
    {
      const deadKpiIds = (recordTombstones.kpiEntries || []).map(t => t.id);
      if (deadKpiIds.length) {
        await client.query(
          companyId ? "DELETE FROM kpi_entries WHERE id = ANY($1) AND company_id = $2" : "DELETE FROM kpi_entries WHERE id = ANY($1)",
          companyId ? [deadKpiIds, companyId] : [deadKpiIds]
        );
      }
    }

    // ── singleton config blobs ─────────────────────────────────────────────────
    // company_id (2단계): app_singletons도 PK가 (company_id, key) 복합키로 바뀌었으므로
    // 위 app_collections와 동일한 이유로 조회는 company_id(+레거시 NULL)로 스코프하고, 쓰기는
    // 항상 이 요청의 진짜 companyId로만 기록한다.
    for (const key of SINGLETON_FIELDS) {
      if (data[key] === undefined) continue;
      let valueToStore = data[key];
      // compGradeResults is now narrowed to the requester's own key for non-admin by
      // filterDataForRole() (see GET /data) — a plain overwrite here would wipe out every
      // other employee's grade result on that requester's next autosave. Merge per-employee/
      // per-year keys against what's already stored instead (same helper smartMerge() uses
      // for the version-conflict path; this covers the direct-overwrite path too).
      if (key === "compGradeResults") {
        const { rows } = companyId
          ? await client.query("SELECT data FROM app_singletons WHERE key = $1 AND (company_id = $2 OR company_id IS NULL)", [key, companyId])
          : await client.query("SELECT data FROM app_singletons WHERE key = $1", [key]);
        const storedCgr = rows.length ? rows[0].data : null;
        valueToStore = mergeNestedObject(storedCgr, _sanitizeCompGradeResultsForRole(data[key], storedCgr, actor));
      }
      const { rows: storedRows } = await client.query(
        `SELECT data, revision FROM app_singletons WHERE key = $1 AND company_id = $2 FOR UPDATE`,
        [key, companyId]
      );
      const stored = storedRows[0];
      if (stored && isDeepStrictEqual(valueToStore, stored.data)) continue;
      const currentRevision = stored ? (Number(stored.revision) || 1) : 0;
      if (REVISIONED_SINGLETON_FIELDS.includes(key)) {
        const expectedMap = data._singletonRevisions || {};
        const expectedRevision = Number(expectedMap[key]) || 0;
        if (Object.prototype.hasOwnProperty.call(expectedMap, key) && expectedRevision !== currentRevision) {
          throw httpError(409, "SINGLETON_REVISION_CONFLICT", "다른 사용자가 설정을 먼저 변경했습니다. 최신 데이터를 불러온 뒤 다시 시도하세요.", {
            key, currentRevision,
          });
        }
      }
      await client.query(
        `INSERT INTO app_singletons (key, company_id, data, revision, updated_at) VALUES ($1,$2,$3,1,NOW())
         ON CONFLICT (company_id, key) DO UPDATE SET data = $3, revision = app_singletons.revision + 1, updated_at = NOW()`,
        [key, companyId, JSON.stringify(valueToStore)]
      );
    }

    // Accepted business rows, outbox and revision history share this transaction.
    if (prepareEffects) {
      const effects = await prepareEffects(await loadData(companyId, client));
      await _storeSaveEffects(effects, client);
    }
    // ── bump version (회사별로 분리된 카운터, _bumpVersion 참고) ──────────────────
    // When joining /restore's wider transaction, do not update the process
    // version before COMMIT.  A later budget/delete failure would otherwise
    // leave memory one version ahead of the rolled-back database.
    const verState = ownsTransaction
      ? { version: _getVersion(companyId) + 1, lastSaved: new Date().toISOString() }
      : { version: _getVersion(companyId) + 1, lastSaved: new Date().toISOString() };
    await client.query(
      "INSERT INTO app_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2",
      [`data_version:${_scopeKey(companyId)}`, String(verState.version)]
    );

    if (ownsTransaction) { await client.query("COMMIT"); _bumpVersion(companyId); }
    return { duplicateLoginIds, rejectedRecords, version: verState.version };
  } catch (e) {
    if (ownsTransaction) await client.query("ROLLBACK");
    throw e;
  } finally {
    if (ownsTransaction) client.release();
  }
}

// Smart merge: prefer newer record by updatedAt (kept for conflict resolution)
// Merges two arrays of records sharing an `id` field, keeping whichever side's
// record has the newer updatedAt/createdAt. Used so a client saving with a
// stale local copy of a list (e.g. attendanceRecords) doesn't blow away records
// another client added/edited in the meantime.
function _recordTimestamp(record) {
  return String(record?.updatedAt || record?.createdAt || "");
}

function _recordConflict(field, id, currentRevision) {
  throw httpError(409, "RECORD_REVISION_CONFLICT", "다른 사용자가 같은 자료를 먼저 변경했습니다. 최신 자료를 확인한 뒤 다시 시도하세요.", {
    field, id, currentRevision,
  });
}

// _BLOB_MODULE_FIELDS(회사별 모듈 on/off 대상 blob 컬렉션 목록)는 이 파일 뒤쪽
// (COMPANY_FEATURE_CATALOG 근처)에서 정의되지만, 이 헬퍼는 요청 처리 시점에만 호출되므로
// (모듈 전체 로드가 끝난 뒤) 문제없이 참조할 수 있다 — 클로저 기반 top-level 상수 공유.
// companyFeatures가 없으면(마스터/레거시 등) 빈 Set을 반환해 아무 필드도 걸러내지 않는다.
function _disabledBlobFields(companyFeatures) {
  const out = new Set();
  if (!companyFeatures) return out;
  for (const [featureKey, fields] of Object.entries(_BLOB_MODULE_FIELDS)) {
    if (companyFeatures[featureKey] === false) for (const f of fields) out.add(f);
  }
  return out;
}

// 저장 전에 서버 스냅샷과 클라이언트가 조회했던 _rev를 대조하고, 실제 수정된 레코드에만
// 다음 revision을 부여한다. 동일 timestamp의 전체상태 echo는 수정으로 오인하지 않는다.
// companyFeatures로 비활성화된 모듈의 필드는 CAS 검사 자체를 건너뛴다 — 이 필드는 저장
// 직전에 _revertDisabledFeatureFields()가 통째로 되돌리므로 여기서 충돌을 던지면(예: 모듈이
// 꺼지기 전에 열려 있던 탭이 stale _rev로 무관한 다른 필드 변경과 함께 autosave하는 경우)
// 반영됐어야 할 무관한 변경까지 전체 요청이 409로 막히는 회귀가 생긴다(실측 확인).
//
// intended(선택)에는 "사용자가 이번 요청으로 실제 바꾸려던 레코드"(신규이거나 수신 시각이 저장본보다
// 새로운 것)의 보관본을 모은다. 저장이 끝난 뒤 최종 저장값과 비교해, 서버가 값을 되돌리고도
// 알리지 않은 경우(권한·확정·마감·값 검증 등)를 사용자에게 사유와 함께 알리는 데 쓴다.
function _applyRecordCas(serverData, clientData, companyFeatures, intended = null) {
  const disabledFields = _disabledBlobFields(companyFeatures);
  for (const field of ID_KEYED_LIST_FIELDS) {
    if (!Array.isArray(clientData[field])) continue;
    const storedById = new Map((serverData[field] || []).filter(r => r && r.id != null).map(r => [String(r.id), r]));
    if (disabledFields.has(field)) {
      // 꺼진 모듈의 컬렉션은 CAS 대상이 아니고 저장 직전에 통째로 걷어진다. 사용자가 바꾸려던
      // 새 항목이 있었다면 그 사실만 알린다.
      if (intended) for (const record of clientData[field]) {
        if (!record || record.id == null) continue;
        const stored = storedById.get(String(record.id));
        if (!stored || _recordTimestamp(record) > _recordTimestamp(stored)) {
          intended.push({ field, id: String(record.id), isNew: !stored, moduleDisabled: true, snapshot: {}, incomingUpdatedAt: record.updatedAt });
        }
      }
      continue;
    }
    for (const record of clientData[field]) {
      if (!record || record.id == null) continue;
      const stored = storedById.get(String(record.id));
      if (!stored) {
        if (intended) intended.push({ field, id: String(record.id), isNew: true, snapshot: snapshotIntendedRecord(record), incomingUpdatedAt: record.updatedAt });
        record._rev = 1;
        continue;
      }
      const currentRevision = Number(stored._rev) || 0;
      const incomingRevision = Number(record._rev) || 0;
      if (_recordTimestamp(record) > _recordTimestamp(stored)) {
        if (incomingRevision !== currentRevision) _recordConflict(field, record.id, currentRevision);
        if (intended) intended.push({ field, id: String(record.id), isNew: false, snapshot: snapshotIntendedRecord(record), incomingUpdatedAt: record.updatedAt });
        record._rev = currentRevision + 1;
      } else {
        record._rev = currentRevision;
      }
    }
  }

  // 삭제도 수정과 같은 CAS 대상이다. 삭제 당시 revision과 현재 값이 다르면 최신 수정을
  // 오래된 탭의 삭제로 덮지 않는다. rev가 없는 레거시 tombstone은 기존 동작을 유지한다.
  for (const [field, tombstones] of Object.entries(clientData.recordTombstones || {})) {
    if (disabledFields.has(field)) continue;
    if (!ID_KEYED_LIST_FIELDS.includes(field) || !Array.isArray(tombstones)) continue;
    const storedById = new Map((serverData[field] || []).filter(r => r && r.id != null).map(r => [String(r.id), r]));
    for (const tombstone of tombstones) {
      if (!tombstone || tombstone.id == null || !Object.prototype.hasOwnProperty.call(tombstone, "rev")) continue;
      const stored = storedById.get(String(tombstone.id));
      if (!stored) continue;
      const currentRevision = Number(stored._rev) || 0;
      if ((Number(tombstone.rev) || 0) !== currentRevision) {
        _recordConflict(field, tombstone.id, currentRevision);
      }
    }
  }
}

function _collectRecordRevisions(data) {
  const result = {};
  for (const field of ID_KEYED_LIST_FIELDS) {
    if (!Array.isArray(data[field])) continue;
    result[field] = Object.fromEntries(data[field]
      .filter(record => record && record.id != null)
      .map(record => [String(record.id), Number(record._rev) || 0]));
  }
  return result;
}

function mergeArrayById(serverArr, clientArr) {
  if (!Array.isArray(clientArr)) return Array.isArray(serverArr) ? serverArr : [];
  if (!Array.isArray(serverArr)) return clientArr;
  const map = {};
  for (const item of serverArr) {
    if (item && item.id != null) map[item.id] = item;
  }
  for (const item of clientArr) {
    if (item == null || item.id == null) continue;
    const ex = map[item.id];
    if (!ex || (item.updatedAt || item.createdAt || "") >= (ex.updatedAt || ex.createdAt || "")) {
      map[item.id] = item;
    }
  }
  return Object.values(map);
}

// Collections sent by getFullState() that are arrays of records keyed by `id`.
// Everything else in clientData (settings, orgDB, gradeSettings, etc. — small
// singleton config objects) is left to simple last-write-wins via the spread
// below, since they're rarely edited concurrently and don't have per-record ids.
// Deleted-record tombstones: a plain union merge of id-keyed arrays can never
// distinguish "this client doesn't know about this record" (keep it) from
// "this client deleted this record" (drop it), so a deletion that's still
// only in transit can get silently resurrected by another client's concurrent
// save. roomReservationTombstones records {id, ts} of locally-deleted
// reservation ids; mergeTombstones unions both sides (newest ts wins, entries
// older than 30 days are pruned) so the merged tombstone set can filter
// resurrected ids back out of the merged roomReservations array.
function mergeTombstones(serverList, clientList) {
  const byId = {};
  for (const t of [...(serverList || []), ...(clientList || [])]) {
    if (!t || t.id == null) continue;
    if (!byId[t.id] || t.ts > byId[t.id].ts) byId[t.id] = t;
  }
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  return Object.values(byId).filter(t => t.ts >= cutoff);
}

// Same idea as roomReservationTombstones/mergeTombstones above, generalized to every
// id-keyed collection (employees, kpiEntries, approvalDocs, expenseClaims, ...) instead
// of just room reservations. serverObj/clientObj are shaped {field: [{id,ts},...]}.
// Merging per-field with mergeTombstones() keeps the newest tombstone for each id and
// prunes entries older than 30 days, same as the room-reservation-only version.
function mergeRecordTombstones(serverObj, clientObj) {
  const merged = {};
  for (const field of new Set([...Object.keys(serverObj || {}), ...Object.keys(clientObj || {})])) {
    merged[field] = mergeTombstones((serverObj || {})[field], (clientObj || {})[field]);
  }
  return merged;
}

// Merges two plain objects keyed by an outer id (e.g. employee id) whose
// values are themselves objects keyed by a second level (e.g. year) —
// compGradeResults[empId][year] = {grade,score,...}. Unlike mergeArrayById,
// this never collapses a non-array side to [] — it unions both sides key by
// key so a concurrent save-conflict merge can't wipe out other employees'
// already-computed grade results.
function mergeNestedObject(serverObj, clientObj) {
  const sOk = serverObj && typeof serverObj === "object" && !Array.isArray(serverObj);
  const cOk = clientObj && typeof clientObj === "object" && !Array.isArray(clientObj);
  if (!sOk) return cOk ? clientObj : {};
  if (!cOk) return serverObj;
  const merged = { ...serverObj };
  for (const key of Object.keys(clientObj)) {
    const sInner = merged[key], cInner = clientObj[key];
    const sInnerOk = sInner && typeof sInner === "object" && !Array.isArray(sInner);
    const cInnerOk = cInner && typeof cInner === "object" && !Array.isArray(cInner);
    merged[key] = (sInnerOk && cInnerOk) ? { ...sInner, ...cInner } : cInner;
  }
  return merged;
}

function smartMerge(serverData, clientData) {
  if (!serverData) return clientData;
  const merged = { ...serverData, ...clientData };
  const recordTombstones = mergeRecordTombstones(serverData.recordTombstones, clientData.recordTombstones);
  merged.recordTombstones = recordTombstones;
  for (const field of ID_KEYED_LIST_FIELDS) {
    if (clientData[field] !== undefined || serverData[field] !== undefined) {
      // compResponses is filtered by filterDataForRole() via per-record FIELD stripping
      // (see the detailed comment in _persistDataLocked) rather than whole-record hiding —
      // a redacted echo carries the same id/updatedAt as the real record, so plain
      // mergeArrayById() would let it win the "newer wins" tie-break and overwrite the full
      // stored content. Drop redacted echoes (missing `answers`) before merging whenever the
      // server already has a full record for that id.
      const clientArr = field === "compResponses" && Array.isArray(clientData[field])
        ? clientData[field].filter(item => {
            if (!item || item.id == null) return true;
            const hasServerFull = Array.isArray(serverData[field]) && serverData[field].some(s => s && s.id === item.id && "answers" in s);
            return !(hasServerFull && !("answers" in item));
          })
        : clientData[field];
      let mergedField = mergeArrayById(serverData[field], clientArr);
      // A record deleted by one client (tombstoned) can otherwise be resurrected here:
      // mergeArrayById() only sees "present on one side" vs "present on both", so a
      // stale client that still has the now-deleted record locally would win it back.
      const dead = recordTombstones[field];
      if (dead && dead.length && Array.isArray(mergedField)) {
        const deadIds = new Set(dead.map(t => t.id));
        mergedField = mergedField.filter(r => !(r && deadIds.has(r.id)));
      }
      merged[field] = mergedField;
    }
  }
  if (clientData.compGradeResults !== undefined || serverData.compGradeResults !== undefined) {
    merged.compGradeResults = mergeNestedObject(serverData.compGradeResults, clientData.compGradeResults);
  }
  const tombstones = mergeTombstones(serverData.roomReservationTombstones, clientData.roomReservationTombstones);
  merged.roomReservationTombstones = tombstones;
  if (tombstones.length && Array.isArray(merged.roomReservations)) {
    const deadIds = new Set(tombstones.map(t => t.id));
    merged.roomReservations = merged.roomReservations.filter(r => !deadIds.has(r.id));
  }
  return merged;
}

// ── SSE helpers ───────────────────────────────────────────────────────────────
// companyId를 넘기면 그 회사에 연결된 클라이언트에게만 전송한다(다른 회사 사용자명·접속
// 여부·편집 잠금 상태가 노출되는 걸 막기 위함 — 멀티테넌트 전환 전에는 이 필터가 없어 붙어있는
// 모든 클라이언트에게 무조건 브로드캐스트했다). companyId를 생략하면(레거시 호출부 방어용
// 기본값) 기존처럼 전체 브로드캐스트한다 — JSON 파일 모드는 애초에 회사 구분이 없으므로 이
// 기본 동작이 곧 정상 동작이다.
function broadcastSSE(eventName, payload, excludeClientId = null, companyId = undefined) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  const scoped = companyId !== undefined ? _scopeKey(companyId) : null;
  for (const [cid, client] of Object.entries(_sseClients)) {
    if (cid === excludeClientId) continue;
    if (scoped !== null && client.companyId !== scoped) continue;
    try { client.res.write(msg); } catch {}
  }
}

// 2026-08-18: 예전에는 이 함수가 순수 동기 함수로 _activityLog(process 메모리 배열, 회사
// 구분 없는 단일 배열)에만 기록해, ① 서버가 재시작될 때마다(이 프로젝트는 재배포가 매우
// 잦음) 활동 이력이 전부 조용히 사라졌고, ② 회사 A의 관리자가 회사 B의 활동 로그(자유텍스트
// target/detail 포함)를 함께 볼 수 있었다 — DB 영속성 감사에서 둘 다 발견. 다른 위성 모듈
// (회계/ERP/RCPS 등)과 동일한 패턴으로 JSON 파일 모드는 원자적 파일 쓰기, Postgres 모드는
// activity_log 테이블(company_id로 스코프)에 영속화한다.
async function addActivityLog(entry, companyId = null) {
  const record = { ...entry, id: Date.now() + Math.random(), ts: new Date().toISOString() };
  if (USE_JSON_FILE) {
    _fileActivityLog.unshift(record);
    if (_fileActivityLog.length > MAX_ACTIVITY_LOGS)
      _fileActivityLog = _fileActivityLog.slice(0, MAX_ACTIVITY_LOGS);
    const activityFile = JSON_FILE.replace(/\.json$/, "-activity.json");
    try { _atomicWriteFileSync(activityFile, JSON.stringify(_fileActivityLog, null, 2)); }
    catch (e) { console.warn("[Storage] Could not write activity log file:", e.message); }
    return;
  }
  try {
    await pool.query(
      "INSERT INTO activity_log (company_id, data) VALUES ($1, $2)",
      [companyId, record]
    );
    // 이 회사의 최근 MAX_ACTIVITY_LOGS건만 남기고 오래된 행을 정리한다(경합이 있어도
    // 일시적으로 몇 건 더 남을 뿐, 다음 삽입에서 다시 정리되므로 안전하다).
    await pool.query(
      `DELETE FROM activity_log WHERE (company_id = $1 OR ($1 IS NULL AND company_id IS NULL))
       AND id NOT IN (
         SELECT id FROM activity_log WHERE (company_id = $1 OR ($1 IS NULL AND company_id IS NULL))
         ORDER BY created_at DESC LIMIT $2
       )`,
      [companyId, MAX_ACTIVITY_LOGS]
    );
  } catch (e) {
    console.warn("[DB] Could not persist activity log:", e.message);
  }
}

// ── Middleware ────────────────────────────────────────────────────────────────
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_FILE = JSON_FILE.replace(/\.json$/, "-idempotency.json");
let _fileIdempotency = null;
function _canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(_canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${_canonicalJson(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
function _idempotencyHash(req) {
  return crypto.createHash("sha256").update(`${req.method}\n${req.path}\n${_canonicalJson(req.body || null)}`).digest("hex");
}
function _idempotencyRequired(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return false;
  // 발견 당시(Express 기본값 = 대소문자 무관 라우팅)에는 "/API/Accounting/Vouchers"
  // 같은 대문자 경로가 실제 핸들러까지 도달하면서 이 비교만 실패해 JSON 파일 모드에서
  // 같은 Idempotency-Key로 회계/재고 쓰기가 중복 처리될 수 있었다. 지금은 전역
  // `app.set("case sensitive routing", true)` + 이른 단계의 `_apiPathCaseMismatch`
  // 404 미들웨어가 이 경로 자체를 먼저 막아 도달 불가능하지만, 이 소문자 정규화는
  // 그 방어선이 앞으로 바뀌더라도 안전하도록 그대로 남겨둔다(다중 방어).
  const p = req.path.toLowerCase();
  // 경비 지급은 파일 모드도 청구 상태·sourceExpenseClaimId로 재시도 결과를 판별한다.
  // 범용 파일 멱등성의 pending 기록은 프로세스 종료 후 24시간 남아 복구를 막을 수 있다.
  if (req.method === "POST" && /^\/api\/hr\/expense-claims\/[^/]+\/pay$/.test(p)) return false;
  // PostgreSQL 전표 명령은 업무 변경과 응답 기록을 같은 transaction에 넣는 전용
  // 실행기를 사용한다. JSON 모드는 기존 파일 멱등성 middleware를 계속 사용한다.
  if (!USE_JSON_FILE && req.method === "POST" && (
    p === "/api/accounting/vouchers" ||
    /^\/api\/accounting\/vouchers\/[^/]+\/(post|void)$/.test(p) ||
    /^\/api\/erp\/stock\/(adjust|count|transfer)$/.test(p) ||
    /^\/api\/accounting\/rcps\/schedule\/[^/]+\/post$/.test(p) ||
    /^\/api\/accounting\/fixed-assets\/[^/]+\/depreciation-schedule\/[^/]+\/post$/.test(p)
  )) return false;
  return p === "/save" || /^\/api\/(accounting|erp)\//.test(p);
}
function _loadFileIdempotency() {
  if (_fileIdempotency) return;
  _fileIdempotency = {};
  if (fs.existsSync(IDEMPOTENCY_FILE)) _fileIdempotency = _readExistingJsonFileOrFail(IDEMPOTENCY_FILE, "멱등성 기록");
}
function _pruneFileIdempotency() {
  const now = Date.now();
  for (const [key, row] of Object.entries(_fileIdempotency || {})) {
    if (!row || Date.parse(row.expiresAt) <= now) delete _fileIdempotency[key];
  }
}
async function idempotencyMiddleware(req, res, next) {
  if (!_idempotencyRequired(req)) return next();
  if (!req.auth) return next(); // 실제 라우트의 인증 응답(401)이 항상 우선한다.
  const key = String(req.get("Idempotency-Key") || "");
  // 레거시 전체상태 /save만 전환 호환을 유지한다. 금전·재고 명령은 운영에서 키를 필수화해
  // API 직접 호출로 중복 방지를 우회할 수 없게 한다(테스트 fixture는 기존 호출 호환).
  if (!key && (req.path === "/save" || process.env.NODE_ENV === "test")) return next();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    return res.status(400).json({ ok: false, code: "IDEMPOTENCY_KEY_REQUIRED", message: "유효한 Idempotency-Key가 필요합니다." });
  }
  const companyId = req.auth.companyId || null;
  const actorId = String(req.auth.empId || req.auth.loginId || req.auth.masterId || "unknown");
  const route = `${req.method} ${req.path}`;
  const requestHash = _idempotencyHash(req);
  const scope = `${_scopeKey(companyId)}\u0000${actorId}\u0000${route}\u0000${key}`;
  let prior = null;
  try {
    if (USE_JSON_FILE) {
      _loadFileIdempotency();
      _pruneFileIdempotency();
      prior = _fileIdempotency[scope] || null;
      if (!prior) {
        _fileIdempotency[scope] = { requestHash, pending: true, expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS).toISOString() };
        _atomicWriteFileSync(IDEMPOTENCY_FILE, JSON.stringify(_fileIdempotency, null, 2));
      }
    } else {
      await pool.query("DELETE FROM api_idempotency WHERE expires_at <= NOW()");
      const inserted = await pool.query(
        `INSERT INTO api_idempotency (company_id, actor_id, route, idempotency_key, request_hash, expires_at)
         VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '24 hours') ON CONFLICT DO NOTHING RETURNING request_hash`,
        [companyId, actorId, route, key, requestHash]
      );
      if (!inserted.rowCount) {
        const found = await pool.query(
          "SELECT request_hash, response_status, response_body FROM api_idempotency WHERE company_id = $1 AND actor_id = $2 AND route = $3 AND idempotency_key = $4",
          [companyId, actorId, route, key]
        );
        prior = found.rows[0] || null;
      }
    }
  } catch (e) {
    console.error("[Idempotency] claim failed:", e);
    return res.status(503).json({ ok: false, code: "IDEMPOTENCY_UNAVAILABLE", message: "중복 요청 보호 기능을 사용할 수 없습니다. 잠시 후 다시 시도하세요." });
  }
  if (prior) {
    if (prior.requestHash !== requestHash && prior.request_hash !== requestHash) {
      return res.status(409).json({ ok: false, code: "IDEMPOTENCY_KEY_REUSED", message: "같은 Idempotency-Key를 다른 요청에 재사용할 수 없습니다." });
    }
    const responseStatus = prior.responseStatus || prior.response_status;
    const responseBody = prior.responseBody || prior.response_body;
    if (responseStatus && responseBody) {
      res.set("X-Idempotency-Replayed", "true");
      return res.status(Number(responseStatus)).json(responseBody);
    }
    res.set("Retry-After", "1");
    return res.status(409).json({ ok: false, code: "IDEMPOTENCY_IN_PROGRESS", message: "동일한 요청이 이미 처리 중입니다." });
  }
  const originalJson = res.json.bind(res);
  let finalizing = false;
  res.json = body => {
    if (finalizing) return res;
    finalizing = true;
    const status = res.statusCode;
    const success = status >= 200 && status < 300;
    const finalize = async () => {
      if (USE_JSON_FILE) {
        if (success) _fileIdempotency[scope] = { requestHash, responseStatus: status, responseBody: body, expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS).toISOString() };
        else delete _fileIdempotency[scope];
        _atomicWriteFileSync(IDEMPOTENCY_FILE, JSON.stringify(_fileIdempotency, null, 2));
      } else if (success) {
        await pool.query("UPDATE api_idempotency SET response_status=$5,response_body=$6 WHERE company_id=$1 AND actor_id=$2 AND route=$3 AND idempotency_key=$4", [companyId, actorId, route, key, status, body]);
      } else {
        await pool.query("DELETE FROM api_idempotency WHERE company_id=$1 AND actor_id=$2 AND route=$3 AND idempotency_key=$4", [companyId, actorId, route, key]);
      }
    };
    finalize().then(() => originalJson(body)).catch(e => {
      console.error("[Idempotency] completion persist failed:", e);
      res.status(503);
      originalJson({ ok: false, code: "IDEMPOTENCY_UNAVAILABLE", message: "요청 결과를 안전하게 기록하지 못했습니다. 같은 키로 상태를 확인해주세요." });
    });
    return res;
  };
  next();
}

// PostgreSQL 금전 명령용 원자적 멱등성 실행기. claim -> 업무 쓰기 -> 성공 응답 저장을
// 하나의 client/transaction에서 처리하므로, 업무 COMMIT 직후 프로세스가 종료되는
// crash-gap이 없다. commit 전 종료면 둘 다 rollback되고, commit 후 재시도면 저장된
// 응답을 그대로 재생한다.
async function _runPgIdempotentCommand(req, res, work, existingClient = null) {
  const key = String(req.get("Idempotency-Key") || "");
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    return res.status(400).json({ ok: false, code: "IDEMPOTENCY_KEY_REQUIRED", message: "유효한 Idempotency-Key가 필요합니다." });
  }
  const companyId = req.auth?.companyId || null;
  const actorId = String(req.auth?.empId || req.auth?.loginId || req.auth?.masterId || "unknown");
  const route = `${req.method} ${req.path}`;
  const requestHash = _idempotencyHash(req);
  const client = existingClient || await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM api_idempotency WHERE expires_at <= NOW()");
    const inserted = await client.query(
      `INSERT INTO api_idempotency (company_id, actor_id, route, idempotency_key, request_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '24 hours') ON CONFLICT DO NOTHING RETURNING request_hash`,
      [companyId, actorId, route, key, requestHash]
    );
    if (!inserted.rowCount) {
      const found = await client.query(
        `SELECT request_hash, response_status, response_body FROM api_idempotency
         WHERE company_id=$1 AND actor_id=$2 AND route=$3 AND idempotency_key=$4 FOR UPDATE`,
        [companyId, actorId, route, key]
      );
      const prior = found.rows[0];
      if (!prior || prior.request_hash !== requestHash) {
        await client.query("ROLLBACK");
        return res.status(409).json({ ok: false, code: "IDEMPOTENCY_KEY_REUSED", message: "같은 Idempotency-Key를 다른 요청에 재사용할 수 없습니다." });
      }
      if (!prior.response_status || !prior.response_body) {
        await client.query("ROLLBACK");
        res.set("Retry-After", "1");
        return res.status(409).json({ ok: false, code: "IDEMPOTENCY_IN_PROGRESS", message: "동일한 요청이 이미 처리 중입니다." });
      }
      await client.query("COMMIT"); committed = true;
      res.set("X-Idempotency-Replayed", "true");
      return res.status(Number(prior.response_status)).json(prior.response_body);
    }

    const result = await work(client);
    const status = Number(result?.status) || 200;
    const body = result?.body ?? { ok: true };
    if (status < 200 || status >= 300) {
      await client.query("ROLLBACK");
      return res.status(status).json(body);
    }
    // crash-gap 회귀 테스트 전용 fault injection. 운영에서는 헤더가 있어도 무시한다.
    if (process.env.NODE_ENV === "test" && req.get("X-Test-Idempotency-Fail-Before-Complete") === "1") {
      throw new Error("TEST_IDEMPOTENCY_FAIL_BEFORE_COMPLETE");
    }
    await client.query(
      `UPDATE api_idempotency SET response_status=$5,response_body=$6
       WHERE company_id=$1 AND actor_id=$2 AND route=$3 AND idempotency_key=$4`,
      [companyId, actorId, route, key, status, body]
    );
    await client.query("COMMIT"); committed = true;
    return res.status(status).json(body);
  } catch (e) {
    if (!committed) { try { await client.query("ROLLBACK"); } catch {} }
    throw e;
  } finally {
    if (!existingClient) client.release();
  }
}

function _splitEnvList(name) {
  return String(process.env[name] || "")
    .split(",")
    .map(v => v.trim())
    .filter(Boolean);
}

function _normalizeOrigin(origin) {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function _isLoopbackOrigin(origin) {
  try {
    const { protocol, hostname } = new URL(origin);
    return (protocol === "http:" || protocol === "https:")
      && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1");
  } catch {
    return false;
  }
}

function _buildAllowedOrigins() {
  const configured = [
    ..._splitEnvList("ALLOWED_ORIGINS"),
    ..._splitEnvList("CORS_ALLOWED_ORIGINS"),
    process.env.PUBLIC_APP_ORIGIN,
    process.env.APP_ORIGIN,
    process.env.FRONTEND_ORIGIN,
  ];
  if (!IS_PRODUCTION) {
    configured.push("http://localhost:3000", "http://127.0.0.1:3000");
  }
  // 운영에서 위 환경변수를 아무것도 설정하지 않았다면 하드코드 fallback을 추가하는 대신
  // (예전에는 이 저장소의 다른 브랜치(main)에서 서비스하는, 이 HR/ERP와 완전히 무관한
  // 별도 앱(주식분석 AI 어시스턴트)의 Vercel 프론트엔드 도메인 2개가 여기 하드코딩돼
  // 있었다 — 같은 GitHub 저장소를 여러 앱이 공유하다 보니 다른 자동화 세션이 이 저장소의
  // "homepage" 필드만 보고 착각한 것으로 추정. 이 HR/ERP 백엔드가 그 앱에 CORS 신뢰를
  // 내줄 이유가 전혀 없어 병합하며 제거함) 그냥 빈 채로 둔다. 이 앱의 정상적인 사용
  // 경로는 같은 오리진에서 정적 파일과 API를 함께 서빙하므로 CORS 자체가 필요 없고
  // (브라우저가 cross-origin 요청으로 취급하지 않음), Bearer 토큰 기반 인증이라 CORS가
  // 막아도 curl/모바일 앱 등 브라우저가 아닌 클라이언트는 애초에 영향받지 않는다. 별도
  // 오리진에서 서빙되는 프론트엔드가 실제로 필요하면 위 5개 환경변수 중 하나로 명시
  // 설정해야 한다.
  const normalized = new Set();
  const rejected = [];
  for (const value of configured.filter(Boolean)) {
    if (String(value).trim() === "*") {
      rejected.push(value);
      continue;
    }
    const origin = _normalizeOrigin(value);
    if (origin) normalized.add(origin);
    else rejected.push(value);
  }
  if (IS_PRODUCTION && rejected.length) {
    console.error(`[치명적 오류] CORS 허용 Origin 설정이 올바르지 않습니다: ${rejected.join(", ")}. https://도메인 형식으로 지정하고 '*'는 사용할 수 없습니다.`);
    process.exit(1);
  }
  return normalized;
}

const ALLOWED_CORS_ORIGINS = _buildAllowedOrigins();
// 2026-08-30 실사용자 신고로 발견: 위 _buildAllowedOrigins()의 설계 의도("같은
// 오리진에서 정적 파일+API를 함께 서빙하면 브라우저가 CORS 요청으로 취급하지 않아
// ALLOWED_ORIGINS 없이도 안전하다")는 실제로 틀렸다 — 최신 브라우저(Chrome/Firefox)는
// GET이 아닌 요청(POST/PUT/DELETE)에는 완전한 동일 출처 요청에도 `Origin` 헤더를
// 함께 보낸다(Fetch 표준의 관례). 그 결과 render.yaml이 의도한 대로 배포된(같은
// Render 서비스가 index.html과 API를 함께 서빙하는) 정상적인 상태에서도, `/login`·
// `/api/companies/register` 같은 POST 요청은 브라우저가 보낸 `Origin` 헤더가 있는데
// ALLOWED_ORIGINS를 아무도 설정하지 않아 그 헤더가 허용 목록에 없어 전부 403
// CORS_ORIGIN_DENIED로 거부되고 있었다(실측: 로그인·회사 만들기 둘 다 "허용되지 않은
// 요청 출처입니다" 배너만 뜨고 아무 것도 되지 않음) — 즉 CORS 하드코딩 도메인을 제거한
// 뒤 "진짜 같은 오리진"을 검증하는 로직을 추가하지 않아 생긴 회귀. Origin 헤더가 이
// 요청이 도착한 호스트 자신과 정확히 일치하면(req.protocol+req.get("host"), 위쪽의
// `app.set("trust proxy", 1)` 덕에 Render 등 리버스 프록시 뒤에서도 정확한 프로토콜을
// 본다) 명시적 환경변수 설정 없이도 항상 허용한다 — 이게 진짜 "같은 오리진"의 정의이고,
// ALLOWED_ORIGINS는 여전히 별도 오리진에서 서빙되는 프론트엔드를 위해 남겨둔다.
function _corsOptionsDelegate(req, callback) {
  const requestOrigin = req.headers.origin;
  const selfOrigin = requestOrigin ? _normalizeOrigin(`${req.protocol}://${req.get("host") || ""}`) : "";
  callback(null, {
    exposedHeaders: ["X-Request-ID"],
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (!IS_PRODUCTION && _isLoopbackOrigin(origin)) return cb(null, true);
      const normalized = _normalizeOrigin(origin);
      if (normalized && selfOrigin && normalized === selfOrigin) return cb(null, true);
      if (ALLOWED_CORS_ORIGINS.has(normalized)) return cb(null, true);
      const err = new Error("CORS_ORIGIN_DENIED");
      err.status = 403;
      return cb(err);
    },
  });
}

// 로그·APM이 없는 소규모 배포에서도 사용자가 전달한 오류와 서버 요청을 정확히 연결할
// 수 있도록 모든 응답에 요청 ID를 붙인다. 외부에서 받은 값은 로그/헤더 인젝션과 무한히
// 긴 식별자 남용을 막기 위해 제한된 문자와 길이를 만족할 때만 이어받는다.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
app.use((req, res, next) => {
  const incoming = String(req.get("x-request-id") || "").trim();
  req.requestId = REQUEST_ID_PATTERN.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader("X-Request-ID", req.requestId);
  next();
});
app.use(cors(_corsOptionsDelegate));
// CSP는 끈다: 프론트엔드(public/index.html)가 인라인 onclick 핸들러와 인라인 <script>를
// 전면적으로 사용하는 구조라 기본 CSP를 켜면 앱 전체가 깨진다. 나머지 기본 보안 헤더
// (X-Content-Type-Options, X-Frame-Options, HSTS 등)만 적용한다.
app.use(helmet({ contentSecurityPolicy: false }));

// HR/회계 응답과 SPA 문서는 브라우저·공용 프록시 캐시에 남기지 않는다. JS/CSS/이미지처럼
// 배포 버전으로 관리되는 정적 자산은 기존 캐시 동작을 유지해 성능 저하를 피한다.
// Permissions-Policy는 이 업무 앱이 사용하지 않는 센서·결제 기능을 명시적으로 차단한다.
app.use((req, res, next) => {
  const pathname = String(req.path || "/");
  const lower = pathname.toLowerCase();
  const dynamicOrSensitive = pathname === "/"
    || lower.endsWith(".html")
    || lower.startsWith("/api/")
    || lower.startsWith("/master/")
    || !path.extname(pathname);
  if (dynamicOrSensitive) {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
  }
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  next();
});

// 대형 /data 및 보고서 JSON을 전송할 때 네트워크 사용량을 줄인다. EventSource 스트림은
// 압축 버퍼가 실시간 이벤트 전달을 지연시킬 수 있으므로 반드시 원문 스트림으로 유지한다.
app.use(compression({
  threshold: 1024,
  filter: (req, res) => req.path.toLowerCase() !== "/events" && compression.filter(req, res),
}));

const CASE_SENSITIVE_API_PREFIXES = [
  "/api/accounting/",
  "/api/auth/",
  "/api/budget/",
  "/api/erp/",
  "/api/hr/",
  "/api/pms/",
  "/api/recruit/",
  "/master/",
];
const CASE_SENSITIVE_API_PATHS = new Set([
  "/data", "/save", "/status", "/login", "/events", "/online", "/lock", "/unlock", "/snapshots", "/restore",
]);

function _apiPathCaseMismatch(pathname) {
  if (!pathname || pathname === "/") return false;
  const lower = String(pathname).toLowerCase();
  if (CASE_SENSITIVE_API_PREFIXES.some(prefix => lower.startsWith(prefix) && !String(pathname).startsWith(prefix))) {
    return true;
  }
  return CASE_SENSITIVE_API_PATHS.has(lower) && pathname !== lower;
}

// API-like URL의 대소문자가 틀리면 SPA fallback으로 index.html을 주지 않고 JSON 404를
// 돌려준다. 이렇게 해야 `/API/...` 같은 요청이 보안 미들웨어를 비껴가거나, 모니터링에서
// "200 OK라 API가 살아있다"고 오인하지 않는다.
app.use((req, res, next) => {
  if (!_apiPathCaseMismatch(req.path)) return next();
  return res.status(404).json({
    ok: false,
    code: "API_PATH_CASE_MISMATCH",
    message: "API 경로 대소문자가 올바르지 않습니다.",
  });
});

// 모든 JSON 요청을 무조건 50MB까지 파싱하면, 인증되지 않은 공격자도 작은 수의 동시
// 요청만으로 V8 heap과 event loop를 오래 점유할 수 있다. 일반 API는 2MB로 낮추고 실제로
// 전체 상태를 전달하는 /save와 /restore만 별도 상한을 둔다. 환경변수는 바이트 단위이며,
// 양의 안전한 정수가 아니면 보수적인 기본값으로 돌아간다.
function _positiveEnvBytes(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
const JSON_BODY_LIMIT_DEFAULT = _positiveEnvBytes("JSON_BODY_LIMIT_DEFAULT_BYTES", 2 * 1024 * 1024);
const JSON_BODY_LIMIT_SAVE = _positiveEnvBytes("JSON_BODY_LIMIT_SAVE_BYTES", 32 * 1024 * 1024);
const JSON_BODY_LIMIT_RESTORE = _positiveEnvBytes("JSON_BODY_LIMIT_RESTORE_BYTES", 50 * 1024 * 1024);
// 구버전 채용 이력서 API는 15MB 바이너리를 data URL(Base64 약 4/3배)로 감싸 JSON으로
// 전송한다. 일반 2MB 제한을 그대로 적용하면 정상 파일도 파서에 도달하지 못하므로, 해당
// 네 경로에만 실제 이력서 상한의 Base64 크기 + JSON 여유분을 허용한다.
const _resumeBinaryLimitForJson = _positiveEnvBytes("RESUME_MAX_BYTES", 15 * 1024 * 1024);
const JSON_BODY_LIMIT_LEGACY_RESUME = _positiveEnvBytes(
  "JSON_BODY_LIMIT_LEGACY_RESUME_BYTES",
  Math.ceil(_resumeBinaryLimitForJson / 3) * 4 + 64 * 1024
);

function _isLegacyResumeJsonPath(pathname) {
  pathname = String(pathname || "").toLowerCase();
  return pathname === "/api/recruit/extract-pdf-text"
    || pathname === "/api/recruit/extract-docx-text"
    || pathname === "/api/recruit/extract-hwp-text"
    || pathname === "/api/recruit/extract-image-text";
}

// 전역 `case sensitive routing`+`_apiPathCaseMismatch` 404 미들웨어가 "/SAVE"/"/Restore"
// 같은 대소문자 변형을 이미 앞단에서 막으므로 이 경로가 실제로 도달할 일은 없지만,
// 혹시 그 방어선을 통과하는 경우에도 최소한 fail-closed(더 작은 2MB 한도로 오판)
// 방향이 되도록 소문자로 정규화해둔다(다른 게이팅 함수들과 판정 기준 통일).
function _jsonBodyLimitFor(req) {
  const p = req.path.toLowerCase();
  if (p === "/restore") return JSON_BODY_LIMIT_RESTORE;
  if (p === "/save") return JSON_BODY_LIMIT_SAVE;
  if (_isLegacyResumeJsonPath(p)) return JSON_BODY_LIMIT_LEGACY_RESUME;
  return JSON_BODY_LIMIT_DEFAULT;
}
function _isJsonContentType(req) {
  const contentType = String(req.get("content-type") || "").toLowerCase();
  return contentType.includes("application/json") || /\+json(?:\s*;|\s*$)/.test(contentType);
}
function _payloadTooLarge(res, maxBytes) {
  return res.status(413).json({
    ok: false,
    code: "PAYLOAD_TOO_LARGE",
    message: "요청 데이터가 허용 크기를 초과했습니다.",
    maxBytes,
  });
}

// Content-Length가 명시된 초과 요청은 body를 한 바이트도 읽거나 인증 DB를 조회하기 전에
// 즉시 거절한다. Content-Length가 없거나 조작된 chunked 요청은 아래 express.json의 실제
// 누적 바이트 제한이 다시 차단하므로 이 검사는 최적화일 뿐 유일한 방어선이 아니다.
app.use((req, res, next) => {
  if (!_isJsonContentType(req)) return next();
  const declaredLength = Number(req.get("content-length"));
  const maxBytes = _jsonBodyLimitFor(req);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return _payloadTooLarge(res, maxBytes);
  }
  next();
});

// 토큰 검증은 헤더만 사용하므로 JSON 파싱보다 먼저 수행할 수 있다. 이후의 쓰기 제한은
// 익명 요청은 IP, 로그인 요청은 회사+사용자 단위로 계산해 같은 사무실 NAT 뒤의 정상
// 사용자들이 서로의 한도를 소진하지 않게 한다.
app.use(authenticate);
// 작성자·확정자 이름을 body.user에서 받으면 유효한 관리자 토큰만으로도 "CEO" 등
// 다른 사람 명의의 감사 이력을 만들 수 있다. 인증된 요청은 모든 기존 라우트가 쓰는
// body.user를 서버 토큰 주체로 통일한다.
function _actorLabel(req) {
  return req?.auth?.loginId || (req?.auth?.empId != null ? `emp:${req.auth.empId}` : "system");
}
function _authenticatedActorKey(auth) {
  if (auth?.empId != null) return `emp:${auth.empId}`;
  // impersonation 토큰(POST /master/companies/:id/impersonate)은 empId/loginId를 의도적으로
  // null로, 실제 마스터 id는 masterId가 아니라 actingAsMaster에 담는다(3600행 참고) — 이걸
  // 놓치면 어떤 마스터가 어느 회사를 impersonate하든 전부 "system" 하나로 뭉개져, 서로 다른
  // 마스터가 같은 회사를 동시에 impersonate할 때 lock 소유권(actorKey 기준)이 충돌할 수
  // 있었다(실측 재현은 아니지만 코드상 명백한 충돌 지점 — 병행 세션 감사에서 발견).
  // actingAsMaster+companyId로 세분화해 서로 다른 (마스터,회사) 조합이 절대 겹치지 않게 한다.
  if (auth?.actingAsMaster != null) return `impersonate:${auth.actingAsMaster}:${auth.companyId || "none"}`;
  if (auth?.masterId != null) return `master:${auth.masterId}`;
  if (auth?.loginId) return `login:${auth.loginId}`;
  return "system";
}
function _authenticatedDisplayName(auth, employee) {
  return String(employee?.name || auth?.loginId || (auth?.empId != null ? `emp:${auth.empId}` : "master-admin"));
}
function _positiveEnvCount(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function _isReadOnlyRequest(req) {
  return req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
}
// 아래 8개 경로는 인증 토큰 없이도 호출되는(비로그인/자체 재검증) 쓰기 요청이면서, 이미
// 각자의 목적에 맞게 세밀히 튜닝된 전용 rate limiter(loginLimiter — 특히
// skipSuccessfulRequests:true로 "같은 IP에서 실패한 시도만" 카운트하도록 조정된 것,
// registerLimiter, masterLoginLimiter, bootstrapLimiter)를 이미 갖고 있다. 이 블랭킷
// anonymousWriteLimiter를 그 앞단에 무조건 얹으면(성공/실패 구분 없이 IP당 5분에 120회),
// 같은 사무실 공인 IP 뒤에서 여러 명이 정상적으로 로그인만 해도 loginLimiter가 도달하기도
// 전에 여기서 먼저 429가 나 — loginLimiter를 skipSuccessfulRequests로 고쳤던 이유였던
// "동시 로그인 다수 시 정상 사용자까지 차단" 문제가 이 앞단 한도 때문에 그대로 재발한다
// (2026-07-16 기록, 실측: 30명 동시 로그인 시 20명만 성공하던 것을 고쳤던 바로 그 문제).
// 이 경로들은 이미 보호돼 있으므로 이 블랭킷 한도에서는 제외하고, 그 외 전용 limiter가
// 없는 익명 쓰기 요청에 대한 안전망 역할만 하도록 좁힌다.
const _DEDICATED_LIMITER_PATHS = new Set([
  "/login", "/api/auth/change-password", "/api/auth/2fa/generate-secret", "/api/auth/2fa/verify-code", "/api/auth/2fa/settings",
  "/api/companies/register", "/master/login", "/api/bootstrap/admin", "/api/reset-all",
]);
const anonymousWriteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: _positiveEnvCount("INGRESS_RATE_LIMIT_ANON_MAX", 120),
  standardHeaders: true,
  legacyHeaders: false,
  skip: req => _isReadOnlyRequest(req) || Boolean(req.auth) || _DEDICATED_LIMITER_PATHS.has(req.path),
  message: { ok: false, code: "REQUEST_RATE_LIMITED", message: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." },
});
const authenticatedWriteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: _positiveEnvCount("INGRESS_RATE_LIMIT_AUTH_MAX", 600),
  standardHeaders: true,
  legacyHeaders: false,
  skip: req => _isReadOnlyRequest(req) || !req.auth,
  keyGenerator: req => `actor:${req.auth.companyId || "single"}:${req.auth.empId ?? req.auth.masterId ?? req.auth.loginId ?? "unknown"}`,
  message: { ok: false, code: "REQUEST_RATE_LIMITED", message: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." },
});
app.use(anonymousWriteLimiter);
app.use(authenticatedWriteLimiter);

const parseDefaultJson = express.json({ limit: JSON_BODY_LIMIT_DEFAULT });
const parseSaveJson = express.json({ limit: JSON_BODY_LIMIT_SAVE });
const parseRestoreJson = express.json({ limit: JSON_BODY_LIMIT_RESTORE });
const parseLegacyResumeJson = express.json({ limit: JSON_BODY_LIMIT_LEGACY_RESUME });
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  const parser = p === "/restore"
    ? parseRestoreJson
    : p === "/save"
      ? parseSaveJson
      : _isLegacyResumeJsonPath(p)
        ? parseLegacyResumeJson
        : parseDefaultJson;
  parser(req, res, next);
});
// Express의 기본 body-parser 오류 응답은 HTML이며 내부 파서 메시지가 섞일 수 있다.
// 크기 초과와 잘못된 JSON을 안정적인 JSON 계약으로 정규화한다.
app.use((err, req, res, next) => {
  if (err?.message === "CORS_ORIGIN_DENIED") {
    return res.status(403).json({ ok: false, code: "CORS_ORIGIN_DENIED", message: "허용되지 않은 요청 출처입니다." });
  }
  if (err?.type === "entity.too.large" || err?.status === 413) {
    return _payloadTooLarge(res, _jsonBodyLimitFor(req));
  }
  if (err instanceof SyntaxError && err?.status === 400 && Object.prototype.hasOwnProperty.call(err, "body")) {
    return res.status(400).json({ ok: false, code: "INVALID_JSON", message: "JSON 요청 형식이 올바르지 않습니다." });
  }
  return next(err);
});
app.use((req, res, next) => {
  if (req.auth && req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    req.body.user = _actorLabel(req);
  }
  next();
});
app.use(idempotencyMiddleware);
app.use(express.static(path.join(__dirname, "public")));
// 사업계획(팀별 작성 → 사업부장 승인 → 예산담당자+기획팀장 최종확정) 워크플로우가
// 요청자의 dept/team을 알아야 해서, budget.js가 자체적으로 갖지 못하는 employees 조회를
// 이 접근자로 주입한다. loadData()는 함수 선언(호이스팅)이라 이 시점(아직 텍스트상으로는
// 뒤에 정의됨)에 참조해도 실제 실행은 요청이 들어온 뒤라 안전하다.
async function getEmployeeProfileForBudget(companyId, empId) {
  if (empId == null) return null;
  const data = await loadData(companyId);
  const emp = (data.employees || []).find(e => String(e.id) === String(empId));
  if (!emp) return null;
  return { dept: emp.dept || "", team: emp.team || "", role: emp.role, name: emp.name };
}
// 팀명 → 그 팀이 실제로 소속된 부문/사업부/센터를 재직자 dept 필드로 역산한다. 예산
// 업로드 엑셀의 "비용 귀속" 컬럼에 팀이 스스로의 이름을 적어두는 관행이 있어(예:
// "인사팀"이 자기 이름을 비용귀속으로 표기), 그걸 그대로 별도 조직 버킷으로 쓰면
// "인사팀"이 그 팀의 실제 상위 조직("경영지원본부")과 나란한 별개 항목으로 잡혀 사업부
// 롤업이 쪼개지는 문제가 있었다(사용자 보고: "인사팀이 별도로 있어서 중복 합산되는 것
// 같다"). 재직자 중 그 팀 소속(가능하면 재직중인 사람 우선)의 dept 최빈값을 그 팀의
// 실제 소속으로 본다.
async function getTeamDeptForBudget(companyId, team) {
  if (!team) return null;
  const data = await loadData(companyId);
  // 예산 엑셀의 "팀명" 컬럼 표기와 실제 재직자 테이블의 team 필드 표기가 "팀" 접미사
  // 유무만 다른 경우가 실사용 파일에서 확인됨(예: 엑셀엔 "인사", 재직자 team엔 "인사팀"
  // 또는 그 반대) — 정확히 일치하는 재직자가 없으면 "팀" 접미사만 정규화해 한 번 더 시도.
  const norm = s => String(s || "").trim().replace(/팀$/, "");
  let emps = (data.employees || []).filter(e => (e.team || "") === team);
  if (!emps.length) emps = (data.employees || []).filter(e => norm(e.team) === norm(team));
  if (!emps.length) return null;
  const active = emps.filter(e => e.active);
  const pool = active.length ? active : emps;
  const counts = {};
  pool.forEach(e => { if (e.dept) counts[e.dept] = (counts[e.dept] || 0) + 1; });
  return Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || null;
}
// 예산 엑셀 업로드(예산 시트·조직별 비용 블록) 처리 중 "비용계정"을 자동으로 채우기
// 위한 회사 계정과목 목록 조회 — GET /api/accounting/accounts/expense-lite와 동일한
// 필터(비용 계정만)·동일한 파일/DB 분기를 그대로 재사용한다(회계 모듈 전체를 열어주지
// 않고 코드/이름만 budget.js에 넘김).
async function getExpenseAccountsForBudget(companyId) {
  let accounts;
  if (USE_JSON_FILE) {
    accounts = _fileAccounting.accounts;
  } else {
    const { rows } = await pool.query(
      "SELECT id, data FROM accounts WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id",
      [companyId]
    );
    accounts = rows.map(r => ({ id: r.id, ...r.data }));
  }
  return accounts.filter(a => a.type === "expense" && a.active !== false).map(a => ({ code: a.code, name: a.name }));
}
// P0-4 방어(2026-08-19 외부 감사): GET /api/budget/emp-pay-plan/by-ids가 요청자가 보낸
// ids를 검증 없이 그대로 조회하고 있었다 — 화면(addBpEmpDetailRows())은 항상 자기 팀/부문
// 소속 id만 골라 보내지만, 그건 클라이언트가 스스로를 제약하는 것일 뿐 서버는 아무 값이나
// 받아들였다(실측: 회사 전체 employees의 id를 나열해 보내면 전 직원의 개인별 급여상세
// (RSU·인센티브 등)를 한 번에 열람 가능). 요청자별 dept/team을 함께 내려줘 budget.js가
// "관리자는 무제한, director는 같은 dept, 그 외(leader/member)는 같은 dept+team, 항상
// 본인은 허용"으로 걸러내도록 한다.
async function getEmployeeScopesForBudget(companyId, ids) {
  const data = await loadData(companyId);
  const byId = new Map((data.employees || []).map(e => [String(e.id), { dept: e.dept || "", team: e.team || "" }]));
  const out = {};
  for (const id of ids) { const e = byId.get(String(id)); if (e) out[String(id)] = e; }
  return out;
}
app.use("/api/budget", budgetRouterFactory({
  getEmployeeProfile: getEmployeeProfileForBudget, getTeamDept: getTeamDeptForBudget,
  getExpenseAccounts: getExpenseAccountsForBudget, getEmployeeScopes: getEmployeeScopesForBudget,
}));

// /login 브루트포스 방어: IP당 15분에 20회로 제한(정상 사용자가 실수로 몇 번 틀리는
// 정도는 통과시키되, 자동화된 무차별 대입 시도는 차단).
// skipSuccessfulRequests 없이는 "성공한" 로그인도 카운트에 포함돼, 같은 사무실
// 공인IP 뒤에서 20명 넘는 직원이 15분 안에 정상적으로 로그인만 해도(월요일 출근
// 시간대 등) 뒤늦게 로그인하는 직원들이 429로 막히는 문제가 있었다(부하 테스트
// 에이전트가 실측: 같은 IP에서 30명 동시 로그인 시 20명만 성공, 11명 429).
// 브루트포스 방어의 목적은 "틀린 비밀번호 시도" 횟수를 제한하는 것이지 정상
// 로그인 총량을 제한하는 게 아니므로, 성공한 요청은 카운트에서 제외한다.
// 주의: /login은 성공/실패 모두 HTTP 200으로 응답하고 결과는 JSON body의 `ok`
// 필드로만 구분한다. skipSuccessfulRequests의 기본 판정 기준(requestWasSuccessful)은
// statusCode<400 여부만 보므로, 그 기본값 그대로 두면 모든 로그인 시도(비밀번호가
// 틀려도)가 "성공"으로 취급돼 카운트에서 전부 빠지고 브루트포스 방어가 완전히
// 무력화된다(회귀 재검증 에이전트가 실측: 같은 계정에 틀린 비밀번호 60회 연속
// 시도해도 429가 한 번도 발생하지 않음). /login 라우트가 실제 결과에 따라 채워주는
// res.locals.loginOk를 판정 기준으로 사용해 진짜 성공만 카운트에서 제외한다.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.locals.loginOk === true,
  message: { ok: false, message: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
});

// ── Core API ──────────────────────────────────────────────────────────────────

// GET /status
// 인증이 필수가 아닌 라우트(부트스트랩 이전에도 호출돼야 함)라 companyId를 모를 수 있다 —
// 이미 로그인해 유효한 토큰을 보내는 호출은 그 회사로 스코프하고, 그렇지 않으면(레거시
// 단일 회사 배포·최초 부트스트랩 전 등) 기존처럼 전체 합계를 반환한다.
app.get("/status", async (req, res) => {
  try {
    const companyId = req.auth?.companyId || null;
    // 로드밸런서/설치 확인에는 상태 코드와 저장 방식만 필요하다. 인증되지 않은 요청에
    // 전 회사 직원·KPI 건수, 접속자 수, 저장 시각을 공개하지 않는다.
    if (!req.auth) {
      return res.json({ ok: true, storageMode: USE_JSON_FILE ? "file" : "postgresql" });
    }
    if (USE_JSON_FILE) {
      return res.json({
        ok: true,
        version: _getVersion(companyId),
        storageMode: "file",
        meta: {
          lastSaved: _getLastSaved(companyId),
          empCount:  (_fileStore.employees  || []).length,
          kpiCount:  (_fileStore.kpiEntries || []).length,
        },
        onlineCount: _onlineCountFor(companyId),
      });
    }
    const [empRes, kpiRes] = await Promise.all([
      companyId
        ? pool.query("SELECT COUNT(*) FROM employees  WHERE is_deleted = FALSE AND company_id = $1", [companyId])
        : pool.query("SELECT COUNT(*) FROM employees  WHERE is_deleted = FALSE"),
      companyId
        ? pool.query("SELECT COUNT(*) FROM kpi_entries WHERE is_deleted = FALSE AND company_id = $1", [companyId])
        : pool.query("SELECT COUNT(*) FROM kpi_entries WHERE is_deleted = FALSE"),
    ]);
    res.json({
      ok: true,
      version: _getVersion(companyId),
      storageMode: "postgresql",
      meta: {
        lastSaved:  _getLastSaved(companyId),
        empCount:   parseInt(empRes.rows[0].count),
        kpiCount:   parseInt(kpiRes.rows[0].count),
      },
      onlineCount: _onlineCountFor(companyId),
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /healthz — 로드밸런서/외부 모니터용 생존 확인. 저장소를 건드리지 않고 프로세스가
// HTTP 요청을 받을 수 있는지만 확인한다. 회사 수·직원 수·버전·접속자 같은 운영 내부
// 정보는 공개하지 않는다.
app.get("/healthz", (req, res) => {
  res.json({
    ok: true,
    status: "live",
    storageMode: USE_JSON_FILE ? "file" : "postgresql",
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// GET /readyz — 배포 직후/장애 감지용 준비 상태 확인. healthz보다 한 단계 더 깊게
// PostgreSQL 또는 JSON 파일 저장소에 접근 가능한지만 확인한다. 이 라우트도 무인증으로
// 호출될 수 있으므로 상세 DB 오류·회사별 집계·파일 경로는 응답에 담지 않는다.
const READINESS_DB_TIMEOUT_MS = _positiveEnvCount("READINESS_DB_TIMEOUT_MS", 3000);
app.get("/readyz", async (req, res) => {
  try {
    if (USE_JSON_FILE) {
      const dir = path.dirname(JSON_FILE);
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      if (fs.existsSync(JSON_FILE)) fs.accessSync(JSON_FILE, fs.constants.R_OK | fs.constants.W_OK);
      return res.json({
        ok: true,
        status: "ready",
        storageMode: "file",
        checks: { process: "ok", storage: "ok" },
      });
    }
    await pool.query({ text: "SELECT 1", query_timeout: READINESS_DB_TIMEOUT_MS });
    res.json({
      ok: true,
      status: "ready",
      storageMode: "postgresql",
      checks: { process: "ok", database: "ok" },
    });
  } catch (e) {
    const detail = process.env.NODE_ENV === "production" ? undefined : _safeErrMsg(e);
    res.status(503).json({
      ok: false,
      status: "not_ready",
      storageMode: USE_JSON_FILE ? "file" : "postgresql",
      checks: { process: "ok", storage: "fail" },
      message: "저장소 준비 상태를 확인할 수 없습니다.",
      ...(detail ? { detail } : {}),
    });
  }
});

// GET /data
// 급여 명세서 PDF — 서버가 같은 계산식(public/payslip-calc.js)으로 금액을 만들어 PDF를 낸다.
// 본인 명세서는 메뉴 권한 "payslip", 타인 명세서는 관리자 + "payroll-mgmt"만 받을 수 있다.
// 저장된 명세서(확정 등)가 있으면 그 값을, 없으면 현재 설정·근태·수당으로 계산한 값을 쓴다.
app.get("/api/payroll/payslip.pdf", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const year = Number(req.query.year), month = Number(req.query.month);
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
    return res.status(400).json({ ok: false, message: "연도와 월을 확인해주세요." });
  }
  const empId = req.query.empId != null && req.query.empId !== "" ? String(req.query.empId) : String(req.auth.empId ?? "");
  if (!empId) return res.status(400).json({ ok: false, message: "직원을 지정해주세요." });
  const isSelf = req.auth.empId != null && String(req.auth.empId) === empId;
  if (isSelf) {
    if (!requirePage(req, res, "payslip")) return;
  } else {
    if (req.auth.role !== "admin") return res.status(403).json({ ok: false, message: "본인 명세서만 조회할 수 있습니다." });
    if (!requirePage(req, res, "payroll-mgmt")) return;
  }
  try {
    const data = await loadData(req.auth.companyId || null);
    const emp = (data.employees || []).find(e => String(e.id) === empId);
    if (!emp) return res.status(404).json({ ok: false, message: "직원 정보를 찾을 수 없습니다." });
    const ctx = {
      settings: data.settings || {},
      payrollAdjustments: data.payrollAdjustments || [],
      overtimeRequests: data.overtimeRequests || [],
      wageGarnishments: data.wageGarnishments || [],
      attendanceRecords: data.attendanceRecords || [],
    };
    const fresh = PayslipCalc.calcStandardPayslip(emp, year, month, ctx);
    let slip = (data.payslips || []).find(p => String(p.empId) === empId && p.year === year && p.month === month);
    if (!slip) slip = fresh;
    else if (slip.hourlyWage == null) {
      // 근무시간 필드가 없는 예전 저장본은 계산값으로 보충한다(클라이언트 _ensurePayslipHourFields와 동일).
      slip = { ...slip, standardMonthlyHours: fresh.standardMonthlyHours, hourlyWage: fresh.hourlyWage, overtimeHourlyWage: fresh.overtimeHourlyWage,
        stdDailyHours: fresh.stdDailyHours, regularHours: fresh.regularHours, overtimeHours: fresh.overtimeHours, overtimeAllowance: fresh.overtimeAllowance };
    }
    const pdf = await renderPayslipPdf({ slip, emp, companyName: (data.settings || {}).companyName || "" });
    const safeName = String(emp.name || "직원").replace(/[\\/:*?"<>|\r\n]/g, "_");
    const filename = `급여명세서_${safeName}_${year}-${String(month).padStart(2, "0")}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader("Cache-Control", "no-store");
    res.send(pdf);
  } catch (e) {
    console.error("[payslip-pdf]", e);
    res.status(500).json({ ok: false, message: "급여명세서 PDF를 만들지 못했습니다." });
  }
});

app.get("/data", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const data = await loadData(companyId);
    const employee = await _getStoredEmployeeForMenuPerms(req.auth);
    // master impersonation은 특정 직원의 menuPerms가 없으므로 기존 관리자 범위를 유지한다.
    if (req.auth.empId != null && !employee) {
      return res.status(401).json({ ok: false, code: "AUTH_EMPLOYEE_NOT_FOUND", message: "로그인 정보를 다시 확인해주세요." });
    }
    // companyFeatures — 회사가 명시적으로 끈 모듈 키만 담긴 맵(예: {acct:false}). 클라이언트
    // 사이드바가 이 값으로 해당 대분류/메뉴그룹 자체를 숨긴다(gotoPage() 직접 호출 우회는
    // 서버가 이미 requireFeature()/blob 필드 게이팅으로 막고 있으니, 이건 UX일 뿐).
    res.json({
      ok: true,
      data: filterDataForMenuPermissions(filterDataForRole(stripPwField(data), req.auth), employee?.menuPerms),
      version: _getVersion(companyId),
      companyFeatures: req.auth.companyFeatures || {},
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// POST /api/employees/next-id — see _getNextEmployeeId() for why this exists.
app.post("/api/employees/next-id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    res.json({ ok: true, id: await _getNextEmployeeId() });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 회사(테넌트) 식별 ────────────────────────────────────────────────────────
// 회사 코드(companies.slug)는 사람이 입력하므로 대소문자/공백 표기 차이를 흡수한다.
// 회사 가입(POST /api/companies/register)의 slug 생성과 로그인의 companyCode 조회 양쪽에서
// 동일한 정규화를 거쳐야 "가입 시 만든 코드로 로그인이 안 된다"는 불일치가 생기지 않는다.
function _slugify(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
function _maxCompaniesForSelfService() {
  // Render Free tier에서는 회사 수 자체가 직접 과금 항목은 아니지만, 셀프서브 가입을
  // 무제한으로 열어두면 trial 회사마다 기본 계정과목/창고/관리자 행이 쌓여 DB 1GB 한도와
  // 운영 화면 혼선을 불필요하게 키운다. 운영 기본값은 "실회사 1개 + 샘플 1개"를 전제로
  // 총 2개까지만 허용한다. 필요하면 MAX_COMPANIES=3 처럼 명시적으로 늘린다.
  // 테스트/개발은 멀티테넌트 회귀 테스트가 여러 회사를 만들어야 하므로 기본 무제한이다.
  const raw = process.env.MAX_COMPANIES;
  if (raw == null || raw === "") return process.env.NODE_ENV === "production" ? 2 : Infinity;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return process.env.NODE_ENV === "production" ? 2 : Infinity;
  return Math.floor(n);
}
async function _enforceCompanyRegistrationCap(client) {
  const maxCompanies = _maxCompaniesForSelfService();
  if (!Number.isFinite(maxCompanies)) return { ok: true, maxCompanies, currentCount: null };
  const { rows } = await client.query("SELECT COUNT(*)::int AS count FROM companies");
  const currentCount = Number(rows[0]?.count || 0);
  if (currentCount >= maxCompanies) {
    return { ok: false, maxCompanies, currentCount };
  }
  return { ok: true, maxCompanies, currentCount };
}
// slug(회사 코드) → company_id. JSON 파일 모드는 companies 테이블 자체가 없는 단일 회사
// 배포판이라 항상 null(호출부에서 무시됨).
async function _resolveCompanyId(companyCode) {
  if (USE_JSON_FILE || !companyCode) return null;
  const { rows } = await pool.query("SELECT id FROM companies WHERE slug = $1", [_slugify(companyCode)]);
  return rows.length ? rows[0].id : null;
}

// Verifies loginId/pw against server-stored (hashed or legacy-plaintext) records,
// scoped to a single company (companyId is a companies.id UUID in Postgres/SaaS
// mode, or null in JSON file mode where there's no company concept at all).
// Returns the matched employee (without pw) on success, or null on failure —
// null covers "company not found", "loginId not found", and "wrong password"
// alike, on purpose (계정 존재 여부를 추측할 수 없게 동일한 실패로 처리).
async function verifyCredentials(companyId, loginId, pw) {
  if (!loginId || !pw) return null;
  if (!USE_JSON_FILE && !companyId) return null; // Postgres/SaaS 모드는 회사가 반드시 있어야 함
  // 로그인 한 번에 전사 employees·KPI·설정 전체를 loadData()로 역직렬화하면 회사 데이터가
  // 커질수록 인증 시간이 선형으로 늘고, 동시에 여러 명이 로그인할 때 불필요한 DB 전송과
  // Node 힙 사용량도 함께 증가한다. PostgreSQL에서는 회사+loginId 한 행만 조회한다.
  // JSON 단일회사 모드는 이미 메모리에 올라온 배열을 그대로 사용하므로 기존 경로 유지.
  let emp;
  if (USE_JSON_FILE) {
    emp = (_fileStore.employees || []).find(e => e.loginId === loginId && e.active);
  } else {
    const { rows } = await pool.query(
      "SELECT data FROM employees WHERE company_id = $1 AND is_deleted = FALSE " +
      "AND data->>'loginId' = $2 AND COALESCE(data->>'active','true') <> 'false' LIMIT 1",
      [companyId, loginId]
    );
    emp = rows[0]?.data || null;
  }
  if (!emp || !emp.pw) return null;
  const valid = isHashedPw(emp.pw) ? await bcrypt.compare(pw, emp.pw) : emp.pw === pw;
  if (!valid) return null;
  // 2FA 검증에는 secret이 필요하지만 응답으로는 절대 노출하지 않는다. 비열거 속성으로
  // 내부 호출부에만 전달하면 JSON.stringify/객체 전개에서도 wire로 새지 않는다.
  const safe = omitPw(emp);
  Object.defineProperty(safe, "_twoFactorSecret", { value: emp.twoFactorSecret || "", enumerable: false });
  return safe;
}

// 관리자 운영센터에는 실패한 로그인도 보안 신호로 남기되, 존재 여부를 추측할 수 있는
// 원문 아이디는 저장하지 않는다. 앞 두 글자만 남겨 같은 계정에 대한 반복 시도인지
// 식별할 수 있게 하고 나머지는 마스킹한다.
function _maskedLoginIdForAudit(loginId) {
  const value = String(loginId || "").trim().slice(0, 80);
  if (!value) return "(미입력)";
  return `${value.slice(0, Math.min(2, value.length))}${"*".repeat(Math.max(3, value.length - 2))}`;
}

// 이메일 인증 코드 2차 인증(회사 설정 settings.loginEmailOtp.enabled). TOTP 2단계 인증을
// 쓰는 직원에게는 적용하지 않는다(그쪽이 우선). 코드 발급·확인 상태는 메모리에만 둔다
// (lib/email-otp.js 주석 참고).
const _loginEmailOtp = emailOtp.createEmailOtpStore({ secret: SESSION_SECRET });
const LOGIN_EMAIL_OTP_SUBJECT = "[인사시스템] 로그인 인증 코드";

// 비밀번호 검증이 끝난 뒤 호출된다. 응답을 이미 보냈으면 true, 로그인을 계속 진행하면 false.
async function _handleLoginEmailOtp(req, res, { companyId, loginId, employee }) {
  const stored = await loadData(companyId);
  if (stored.settings?.loginEmailOtp?.enabled !== true) return false;
  // 비밀번호가 맞았다는 사실은 성공으로 센다(TOTP 단계와 같은 기준). 코드 확인 실패만
  // 아래에서 loginOk=false로 두어 브루트포스 카운터에 들어가게 한다.
  res.locals.loginOk = true;
  const { emailChallengeId, emailCode } = req.body || {};

  if (emailChallengeId && emailCode) {
    const v = _loginEmailOtp.verify(emailChallengeId, { companyId, empId: employee.id }, emailCode);
    if (v.ok) return false;
    res.locals.loginOk = false;
    await _recordLoginActivity({ companyId, loginId, employee, action: "login_otp_failed", detail: "이메일 인증 코드 확인 실패" });
    if (v.reason === "INVALID") {
      res.json({ ok: false, requireEmailOtp: true, emailChallengeId, message: `인증 코드가 올바르지 않습니다. 남은 기회 ${v.attemptsLeft}번.` }); return true;
    }
    res.json({ ok: false, requireEmailOtp: true, message: "인증 코드가 만료되었거나 입력 횟수를 넘었습니다. 코드를 다시 받으세요." }); return true;
  }

  if (!mailer.getMailConfig().configured) {
    res.json({ ok: false, code: "EMAIL_OTP_UNAVAILABLE", message: "메일 서버가 설정되지 않아 인증 코드를 보낼 수 없습니다. 관리자에게 문의하세요." }); return true;
  }
  if (!mailer.isValidEmail(employee.email)) {
    res.json({ ok: false, code: "EMAIL_OTP_NO_ADDRESS", message: "등록된 이메일이 없어 인증 코드를 보낼 수 없습니다. 관리자에게 문의하세요." }); return true;
  }
  let issued;
  try {
    issued = _loginEmailOtp.issue({ companyId, empId: employee.id });
  } catch (e) {
    if (e.code === "EMAIL_OTP_COOLDOWN") {
      res.json({ ok: false, code: e.code, message: "인증 코드는 잠시 후 다시 받을 수 있습니다." }); return true;
    }
    throw e;
  }
  try {
    await mailer.sendMail({
      to: employee.email,
      subject: LOGIN_EMAIL_OTP_SUBJECT,
      text: `${employee.name || "회원"}님, 로그인 인증 코드는 ${issued.code} 입니다.\n\n코드는 5분 동안만 유효합니다.\n본인이 로그인을 시도하지 않았다면 이 메일을 무시하고 비밀번호를 바꾸세요.`,
    });
  } catch {
    _loginEmailOtp.cancel(issued.challengeId);
    res.json({ ok: false, code: "EMAIL_OTP_SEND_FAILED", message: "인증 코드 메일을 보내지 못했습니다. 잠시 후 다시 시도하세요." }); return true;
  }
  await _recordLoginActivity({ companyId, loginId, employee, action: "login_email_otp_sent", detail: "이메일 인증 코드 발송" });
  res.json({ ok: false, requireEmailOtp: true, emailChallengeId: issued.challengeId, message: `${emailOtp.maskEmail(employee.email)} 주소로 인증 코드를 보냈습니다.` });
  return true;
}

async function _recordLoginActivity({ companyId = null, loginId = "", employee = null, action, detail }) {
  // 잘못된 회사 코드는 어느 회사의 감사 로그에도 섞지 않는다. JSON 파일 모드는 단일 회사라
  // companyId가 원래 null인 것이 정상이다.
  if (!USE_JSON_FILE && !companyId) return;
  await addActivityLog({
    userId: employee?.id != null ? `emp:${employee.id}` : "anonymous",
    userName: employee?.name || _maskedLoginIdForAudit(loginId),
    action,
    target: "authentication",
    targetId: "",
    detail: String(detail || "").slice(0, 200),
    time: new Date().toISOString(),
  }, companyId);
}

// POST /login — verifies credentials against server-stored (hashed) passwords
// without exposing any employee's password hash to the client. If the account
// has 2FA enabled, a valid `otp` must also be supplied in the same request
// (stateless — no server-side session between the password and OTP steps).
// Postgres/SaaS 모드는 이제 companyCode(회사 코드, companies.slug)가 필수다 — 로그인이
// 이제 "회사 안에서" loginId/비밀번호를 검증하는 구조로 바뀌었기 때문(과거엔 loginId가
// 서버 전체에서 유일하다고 가정했음). JSON 파일 모드(단일 회사 자체 호스팅)는 companyCode를
// 아예 요구하지 않고 기존 그대로 동작한다.
app.post("/login", loginLimiter, async (req, res) => {
  // /login always answers with HTTP 200 (success/failure both live in the JSON body's
  // `ok` field, since that's what the client checks) — loginLimiter's
  // skipSuccessfulRequests relies on requestWasSuccessful, whose default just checks
  // `statusCode < 400`, so every attempt (right password or wrong) looked "successful"
  // and the brute-force counter never incremented at all. res.locals.loginOk lets
  // requestWasSuccessful (below) key off the real outcome instead of the status code.
  res.locals.loginOk = false;
  try {
    const { companyCode, loginId, pw, otp } = req.body || {};
    if (USE_JSON_FILE) {
      if (!loginId || !pw) return res.status(400).json({ ok: false, message: "아이디와 비밀번호를 입력하세요." });
    } else {
      if (!companyCode || !loginId || !pw) return res.status(400).json({ ok: false, message: "회사 코드, 아이디, 비밀번호를 입력하세요." });
    }
    // 회사를 못 찾아도(companyId === null) 여기서 바로 끊지 않고 verifyCredentials까지
    // 그대로 흘려보낸다 — "회사 없음"과 "아이디/비밀번호 틀림"을 같은 실패 메시지로
    // 응답해 계정·회사 존재 여부를 추측할 수 없게 하기 위함.
    const companyId = USE_JSON_FILE ? null : await _resolveCompanyId(companyCode);
    const employee = await verifyCredentials(companyId, loginId, pw);
    if (!employee) {
      await _recordLoginActivity({ companyId, loginId, action: "login_failed", detail: "아이디 또는 비밀번호 인증 실패" });
      return res.json({ ok: false, message: "아이디 또는 비밀번호가 올바르지 않습니다." });
    }
    if (employee.twoFactorEnabled) {
      if (!otp) { res.locals.loginOk = true; return res.json({ ok: true, requireOtp: true }); }
      if (!employee._twoFactorSecret || !totpVerify(employee._twoFactorSecret, otp)) {
        await _recordLoginActivity({ companyId, loginId, employee, action: "login_otp_failed", detail: "2단계 인증 코드 확인 실패" });
        return res.json({ ok: false, requireOtp: true, message: "인증 코드가 올바르지 않습니다." });
      }
    }
    // TOTP를 쓰지 않는 직원에게만, 회사가 이메일 인증 코드를 켰을 때 추가 단계를 거친다.
    if (!employee.twoFactorEnabled && await _handleLoginEmailOtp(req, res, { companyId, loginId, employee })) return;
    // 서버가 실제로 검증한 계정 정보로만 토큰을 발급한다(클라이언트가 보낸 role은 무시).
    // authVersion을 함께 실어 매 요청마다 authenticate()가 "그 사이 role/pw/active가
    // 바뀌지 않았는지" 대조할 수 있게 한다(P0-5, _nextAuthVersion 주석 참고).
    // 자격증명과 2FA는 이미 성공했으므로 이후 기능 상태 조회가 503이더라도 브루트포스
    // 실패 횟수에는 포함하지 않는다. 장애 복구 직후 정상 사용자가 429에 갇히는 것을 방지한다.
    res.locals.loginOk = true;
    // 회사가 정지(suspended)됐으면 자격증명이 맞아도 새 토큰을 내주지 않는다 —
    // authenticate()가 기존 토큰도 매 요청마다 같은 기준으로 끊지만, 로그인
    // 자체를 여기서 막아야 "이미 로그아웃된 사용자가 다시 로그인을 시도"하는
    // 가장 흔한 경로에서 곧바로 안내를 받는다(그 뒤 authenticate()에 도달할
    // 필요 없이). 자격증명 검증 이후에만 확인해 "회사 존재 여부"를 사전에
    // 흘리지 않는다(기존 anti-enumeration 설계 유지).
    if (!USE_JSON_FILE && companyId) {
      let companyStatus;
      try {
        companyStatus = await _getCompanyStatus(companyId);
      } catch {
        return _companyStatusUnavailable(res);
      }
      if (companyStatus === "suspended") {
        return res.json({ ok: false, code: "COMPANY_SUSPENDED", message: "이 회사는 현재 서비스가 일시 정지되었습니다. 관리자에게 문의하세요." });
      }
    }
    // companyFeatures — 로그인 직후(아직 GET /data를 부르기 전) 클라이언트가 사이드바를
    // 최초로 그릴 때부터 바로 반영할 수 있도록 여기서도 함께 내려준다.
    const companyFeatures = await _getCompanyFeatureMap(companyId);
    const token = signToken({ empId: employee.id, loginId: employee.loginId, role: employee.role, companyId, authVersion: employee.authVersion || 0 });
    await _recordLoginActivity({ companyId, loginId, employee, action: "login_succeeded", detail: employee.twoFactorEnabled ? "2단계 인증 로그인" : "비밀번호 로그인" });
    res.json({ ok: true, employee, token, companyFeatures });
  } catch (e) {
    if (e?.code === "FEATURE_STATE_UNAVAILABLE") return _featureStateUnavailable(res);
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

function _planEmployeeLoginIdNormalization(employeeRows) {
  // 퇴직자를 포함한 등록 직원 전체를 대상으로 한다. 퇴직자 ID를 무시하면 나중에
  // 재입사 처리할 때 이미 정규화된 현직자 ID와 충돌할 수 있고, "전체 직원"이라는
  // 관리자 화면의 영향 범위와도 어긋난다.
  const registered = (employeeRows || []).filter(Boolean);
  // "u/U로 시작하면 전부 사번으로 교체"가 아니라 "u/U 접두어를 뗀 나머지가 정확히
  // 사번과 같을 때만"으로 좁힌다 — 안 그러면 ujimin(사번 20260012)처럼 u로 시작할
  // 뿐 사번과 무관한 로그인ID(로마자 이름, upload-bot 같은 서비스 계정 등)까지
  // "U 접두어 제거"라는 버튼 설명과 다르게 전혀 다른 값으로 통째로 바뀌어버렸다.
  const targets = registered.filter(e => {
    const m = /^u(.+)$/i.exec(String(e.loginId || ""));
    const empNo = String(e.empNo || "").trim();
    return !!(m && empNo && m[1] === empNo);
  });
  const targetIds = new Set(targets.map(e => String(e.id)));
  const desiredOwners = new Map();
  const targetDesiredIds = new Set();
  const conflicts = [];
  for (const e of registered) {
    if (!targetIds.has(String(e.id)) && e.loginId) desiredOwners.set(String(e.loginId).toLowerCase(), e);
  }
  for (const e of targets) {
    const desired = String(e.empNo).trim();
    const key = desired.toLowerCase();
    const existing = desiredOwners.get(key);
    if (existing) conflicts.push({ employeeId: e.id, name: e.name || "", from: e.loginId, to: desired, reason: `${existing.name || existing.id} 계정이 이미 사용 중` });
    else if (targetDesiredIds.has(key)) conflicts.push({ employeeId: e.id, name: e.name || "", from: e.loginId, to: desired, reason: "변경 대상끼리 동일 사번 사용" });
    else targetDesiredIds.add(key);
  }
  return {
    targets: targets.map(e => ({ employeeId: e.id, name: e.name || "", empNo: e.empNo, from: e.loginId, to: String(e.empNo).trim() })),
    conflicts,
  };
}

app.get("/api/admin/employee-login-ids/normalize-preview", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const data = await loadData(req.auth.companyId || null);
    const plan = _planEmployeeLoginIdNormalization(data.employees || []);
    res.json({ ok: true, ...plan, canApply: plan.targets.length > 0 && plan.conflicts.length === 0 });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/admin/employee-login-ids/normalize", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (req.body?.confirm !== "REMOVE_U_PREFIX") return res.status(400).json({ ok: false, message: "확인 문구가 올바르지 않습니다." });
  const companyId = req.auth.companyId || null;
  const changedBy = `admin:${req.auth.loginId || req.auth.empId}`;
  try {
    if (USE_JSON_FILE) {
      return await _withSaveLock(async () => {
        const plan = _planEmployeeLoginIdNormalization(_fileStore.employees || []);
        if (plan.conflicts.length) return res.status(409).json({ ok: false, code: "LOGIN_ID_NORMALIZATION_CONFLICT", message: "중복되는 로그인 ID가 있어 변경하지 않았습니다.", ...plan });
        if (!plan.targets.length) return res.json({ ok: true, changed: 0, targets: [] });
        const byId = new Map(plan.targets.map(t => [String(t.employeeId), t]));
        const now = new Date().toISOString();
        _fileStore.employees = (_fileStore.employees || []).map(e => {
          const target = byId.get(String(e.id)); if (!target) return e;
          const next = { ...e, loginId: target.to, authVersion: (Number(e.authVersion) || 0) + 1, updatedAt: now };
          _fileHistory.employees.push({ id: e.id, action: "update", changedBy, changedAt: now, data: next });
          return next;
        });
        if (_fileHistory.employees.length > MAX_FILE_HISTORY) _fileHistory.employees.splice(0, _fileHistory.employees.length - MAX_FILE_HISTORY);
        const st = _bumpVersion(null); _fileStore._version = st.version;
        _atomicWriteFileSync(JSON_FILE, JSON.stringify(_fileStore, null, 2)); _saveFileHistory();
        return res.json({ ok: true, changed: plan.targets.length, targets: plan.targets });
      });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT id,data FROM employees WHERE company_id=$1 AND is_deleted=FALSE FOR UPDATE", [companyId]);
      const plan = _planEmployeeLoginIdNormalization(rows.map(r => ({ ...r.data, id: r.id })));
      if (plan.conflicts.length) { await client.query("ROLLBACK"); return res.status(409).json({ ok: false, code: "LOGIN_ID_NORMALIZATION_CONFLICT", message: "중복되는 로그인 ID가 있어 변경하지 않았습니다.", ...plan }); }
      const rowById = new Map(rows.map(r => [String(r.id), r.data]));
      const now = new Date().toISOString();
      for (const target of plan.targets) {
        const previous = rowById.get(String(target.employeeId));
        const next = { ...previous, loginId: target.to, authVersion: (Number(previous.authVersion) || 0) + 1, updatedAt: now };
        await client.query("UPDATE employees SET data=$3,updated_at=NOW() WHERE company_id=$1 AND id=$2", [companyId, target.employeeId, next]);
        await client.query("INSERT INTO employee_history (employee_id,action,changed_by,data,company_id) VALUES ($1,'update',$2,$3,$4)", [target.employeeId, changedBy, next, companyId]);
      }
      await client.query("COMMIT");
      res.json({ ok: true, changed: plan.targets.length, targets: plan.targets });
    } catch (e) { try { await client.query("ROLLBACK"); } catch {} throw e; }
    finally { client.release(); }
  } catch (e) {
    if (e?.code === "23505") return res.status(409).json({ ok: false, code: "LOGIN_ID_NORMALIZATION_CONFLICT", message: "로그인 ID 중복이 감지되어 전체 변경을 취소했습니다." });
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// 전체 employees 배열을 받는 레거시 /save에서는 일반 사용자가 role·권한·타인 계정을
// 바꿀 수 없도록 서버 저장본을 보존한다. 따라서 비밀번호 변경은 이처럼 현재 계정만
// 서버에서 읽고 검증·갱신하는 전용 경로로 처리한다.
app.post("/api/auth/change-password", loginLimiter, async (req, res) => {
  res.locals.loginOk = false;
  if (!requireAuth(req, res)) return;
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== "string" || typeof newPassword !== "string" ||
      Buffer.byteLength(newPassword, "utf8") < 8 || Buffer.byteLength(newPassword, "utf8") > 128) {
    return res.status(400).json({ ok: false, code: "INVALID_PASSWORD", message: "새 비밀번호는 8~128자여야 합니다." });
  }
  try {
    const companyId = req.auth.companyId || null;
    const stored = await loadData(companyId);
    const current = (stored.employees || []).find(e => String(e.id) === String(req.auth.empId) && e.active);
    const valid = current && current.pw && (isHashedPw(current.pw)
      ? await bcrypt.compare(currentPassword, current.pw)
      : currentPassword === current.pw);
    if (!valid) return res.status(403).json({ ok: false, code: "CURRENT_PASSWORD_INVALID", message: "현재 비밀번호가 올바르지 않습니다." });

    const now = new Date().toISOString();
    const nextPasswordHash = await hashPlaintextPw(newPassword);
    const nextData = {
      ...stored,
      employees: stored.employees.map(e => String(e.id) === String(current.id)
        ? { ...e, pw: nextPasswordHash, updatedAt: now }
        : e),
    };
    await persistData(nextData, `auth:${req.auth.loginId || req.auth.empId}`, companyId, req.auth);
    const refreshed = (await loadData(companyId)).employees.find(e => String(e.id) === String(current.id));
    const token = signToken({
      empId: refreshed.id, loginId: refreshed.loginId, role: refreshed.role,
      companyId, authVersion: Number(refreshed.authVersion || 0),
    });
    res.locals.loginOk = true;
    res.json({ ok: true, token });
  } catch (e) {
    res.status(500).json({ ok: false, code: "PASSWORD_CHANGE_FAILED", message: _safeErrMsg(e) });
  }
});

// ── 2단계 인증(TOTP) 설정 ──────────────────────────────────────────────────────
// 본인의 현재 비밀번호를 확인해 등록용 키만 발급한다. 실제 활성화는
// /settings가 비밀번호와 OTP를 함께 검증하고 저장한 뒤에 완료된다.
// 로그인 제한을 공유하며 대상 회사/계정은 인증된 세션에서만 선택한다.
app.post("/api/auth/2fa/generate-secret", loginLimiter, async (req, res) => {
  res.locals.loginOk = false;
  if (!requireAuth(req, res)) return;
  try {
    const { pw } = req.body || {};
    const companyId = req.auth.companyId || null;
    const employee = typeof pw === "string" && pw.length <= 128
      ? await verifyCredentials(companyId, req.auth.loginId, pw) : null;
    if (!employee || String(employee.id) !== String(req.auth.empId)) return res.status(403).json({ ok: false, message: "비밀번호가 올바르지 않습니다." });
    if (employee.twoFactorEnabled) return res.status(409).json({ ok: false, message: "이미 2단계 인증을 사용 중입니다." });
    res.locals.loginOk = true;
    const secret = generateTotpSecret();
    const otpauthUrl = `otpauth://totp/HR-ERP:${encodeURIComponent(employee.loginId)}?secret=${secret}&issuer=HR-ERP`;
    res.json({ ok: true, secret, otpauthUrl });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
// No browser-supplied employee ID or stored secret is trusted. Validation and
// mutation share the company save lock, including a fresh session-version check.
app.post("/api/auth/2fa/settings", loginLimiter, async (req, res) => {
  res.locals.loginOk = false;
  if (!requireAuth(req, res)) return;
  const { enabled, currentPassword, secret, otp } = req.body || {};
  if (typeof enabled !== "boolean" || typeof currentPassword !== "string" || !currentPassword || currentPassword.length > 128 ||
      typeof otp !== "string" || !/^\d{6}$/.test(otp) ||
      (enabled && (typeof secret !== "string" || !/^[A-Z2-7]{32}$/.test(secret)))) {
    return res.status(400).json({ ok: false, code: "INVALID_2FA_SETTINGS", message: "현재 비밀번호와 인증 앱의 6자리 코드를 확인하세요." });
  }
  try {
    const companyId = req.auth.companyId || null;
    const result = await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
      const stored = await loadData(companyId);
      const current = (stored.employees || []).find(e => String(e.id) === String(req.auth.empId));
      if (!current?.active || Number(current.authVersion || 0) !== Number(req.auth.authVersion || 0)) {
        throw httpError(401, "SESSION_REVOKED", "로그인이 만료되었습니다. 다시 로그인하세요.");
      }
      const validPassword = current.pw && (isHashedPw(current.pw)
        ? await bcrypt.compare(currentPassword, current.pw) : currentPassword === current.pw);
      if (!validPassword) throw httpError(403, "CURRENT_PASSWORD_INVALID", "현재 비밀번호가 올바르지 않습니다.");
      if (!!current.twoFactorEnabled === enabled) throw httpError(409, "TWO_FACTOR_STATE_CHANGED", "인증 설정이 이미 변경되었습니다. 화면을 새로고침하세요.");
      const verifiedSecret = enabled ? secret : current.twoFactorSecret;
      if (!verifiedSecret || !totpVerify(verifiedSecret, otp)) throw httpError(403, "INVALID_OTP", "인증 코드가 올바르지 않습니다.");
      const updatedAt = new Date(Math.max(Date.now(), (Date.parse(current.updatedAt || current.createdAt) || 0) + 1)).toISOString();
      const next = { ...current, twoFactorEnabled: enabled, twoFactorSecret: enabled ? secret : "",
        updatedAt, _rev: (Number(current._rev) || 0) + 1 };
      const nextData = { ...stored, employees: stored.employees.map(e => String(e.id) === String(current.id) ? next : e) };
      _assertLoginEmailOtpAdminGate(stored, nextData);
      await _persistDataLocked(nextData,
        `auth:2fa:${req.auth.empId}`, companyId, { ...req.auth, [_verifiedTwoFactorChange]: String(current.id) });
      const refreshed = (await loadData(companyId)).employees.find(e => String(e.id) === String(current.id));
      return { ok: true, twoFactorEnabled: !!refreshed.twoFactorEnabled, updatedAt: refreshed.updatedAt, revision: refreshed._rev,
        token: signToken({ empId: refreshed.id, loginId: refreshed.loginId, role: refreshed.role, companyId, authVersion: refreshed.authVersion }) };
    }));
    res.locals.loginOk = true;
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, code: e.code || "TWO_FACTOR_UPDATE_FAILED", message: _safeErrMsg(e) });
  }
});
// 세션 연장: 인증된 토큰을 같은 신원으로 다시 발급한다(만료 시각만 새로 계산한다). 매 요청의
// authenticate()가 계정 상태·세션 철회 여부를 이미 확인하므로 여기서는 추가 검사를 하지 않는다.
// 마스터 권한의 impersonation 세션은 연장하지 않는다 — 짧은 수명이 그 세션의 안전 장치이기 때문이다.
app.post("/api/auth/refresh", (req, res) => {
  if (!requireAuth(req, res)) return;
  if (req.auth.actingAsMaster || !req.auth.empId) {
    return res.status(409).json({ ok: false, code: "SESSION_NOT_EXTENDABLE", message: "이 세션은 연장할 수 없습니다. 다시 로그인하세요." });
  }
  const token = signToken({
    empId: req.auth.empId, loginId: req.auth.loginId, role: req.auth.role,
    companyId: req.auth.companyId || null, authVersion: req.auth.authVersion || 0,
  });
  res.json({ ok: true, token, expiresAt: new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString() });
});

// 퇴직자 개인정보 분리·파기. 퇴직 후 보관 기간(기본 36개월)이 지난 퇴직자만 대상이며, 관리자가
// 명시적으로 고른 사람만 익명화한다. 급여명세서·세무 기록은 별도 컬렉션이라 그대로 둔다(lib/retention.js).
const RETENTION_PURGE_MAX = 200;
app.get("/api/employees/retention", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "hr-retention")) return;
  try {
    const companyId = req.auth.companyId || null;
    const stored = await loadData(companyId);
    const months = retention.retentionMonths(stored.settings);
    const today = _kstToday();
    const employees = stored.employees || [];
    const candidates = employees
      .filter(e => retention.isPurgeEligible(e, months, today))
      .map(e => ({
        id: String(e.id), empNo: e.empNo || "", name: e.name || "", dept: e.dept || "", team: e.team || "",
        retireDate: e.retireDate || "", retireReason: e.retireReason || "",
      }))
      .sort((a, b) => a.retireDate.localeCompare(b.retireDate));
    res.json({
      ok: true, months, today, cutoff: retention.purgeCutoff(months, today), candidates,
      purgedCount: employees.filter(e => e.piiPurgedAt).length,
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/employees/retention/purge", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "hr-retention")) return;
  const { ids, confirm } = req.body || {};
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > RETENTION_PURGE_MAX ||
      ids.some(id => typeof id !== "string" && typeof id !== "number")) {
    return res.status(400).json({ ok: false, code: "INVALID_PURGE_REQUEST", message: `파기 대상을 1~${RETENTION_PURGE_MAX}명 사이로 선택하세요.` });
  }
  if (confirm !== "파기") {
    return res.status(400).json({ ok: false, code: "PURGE_CONFIRM_REQUIRED", message: "확인 문구 '파기'를 입력해야 합니다." });
  }
  try {
    const companyId = req.auth.companyId || null;
    const actor = req.auth;
    const result = await _withSaveLock(() => _withDistributedSaveLock(companyId, async client => {
      const stored = await loadData(companyId, client);
      const months = retention.retentionMonths(stored.settings);
      const today = _kstToday();
      const wanted = new Set(ids.map(String));
      const found = new Set();
      const purged = [], skipped = [];
      const actorName = (stored.employees || []).find(e => String(e.id) === String(actor.empId))?.name || "";
      const nextEmployees = (stored.employees || []).map(e => {
        if (!e || !wanted.has(String(e.id))) return e;
        found.add(String(e.id));
        if (!retention.isPurgeEligible(e, months, today)) {
          skipped.push({ id: String(e.id), reason: "보관 기간이 지나지 않았거나 파기할 수 없는 대상입니다." });
          return e;
        }
        purged.push(String(e.id));
        // 단조 증가하는 updatedAt — PostgreSQL 모드의 employees upsert는 더 새로운 값만 반영한다.
        const now = new Date(Math.max(Date.now(), (Date.parse(e.updatedAt || e.createdAt) || 0) + 1)).toISOString();
        return retention.anonymizeEmployee(e, { now, actorName });
      });
      for (const id of wanted) {
        if (!found.has(id)) skipped.push({ id, reason: "대상을 찾을 수 없습니다." });
      }
      if (!purged.length) return { purged, skipped, months };
      const label = `retention:purge:${actor.empId}`;
      const persistActor = { role: "admin", empId: actor.empId, companyId };
      if (client) {
        await client.query("BEGIN");
        try {
          await _persistDataLocked({ employees: nextEmployees }, label, companyId, persistActor, client);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
        _bumpVersion(companyId);
      } else {
        await _persistDataLocked({ employees: nextEmployees }, label, companyId, persistActor);
      }
      broadcastSSE("data_updated", { version: _getVersion(companyId), meta: {} }, null, companyId);
      return { purged, skipped, months, actorName };
    }));
    if (result.purged.length) {
      await addActivityLog({
        userId: _authenticatedActorKey(req.auth),
        userName: result.actorName || _authenticatedDisplayName(req.auth, null),
        action: "employee_pii_purged",
        target: "퇴직자 개인정보",
        targetId: result.purged.join(","),
        detail: `${result.purged.length}명 개인정보 파기(보관 ${result.months}개월)`,
        time: new Date().toISOString(),
      }, companyId);
    }
    res.json({ ok: true, purged: result.purged, skipped: result.skipped, months: result.months });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) });
  }
});

// 구형 클라이언트 호환용 순수 검증 API. 계정 설정은 변경하지 않는다.
// 실제 설정 변경/해제는 /settings에서 서버 저장값으로 검증한다.
app.post("/api/auth/2fa/verify-code", loginLimiter, async (req, res) => {
  try {
    const { secret, otp } = req.body || {};
    if (!secret || !otp) return res.status(400).json({ ok: false, message: "secret과 otp가 필요합니다." });
    res.locals.loginOk = totpVerify(secret, otp);
    res.json({ ok: res.locals.loginOk });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 셀프서브 회사 가입 ──────────────────────────────────────────────────────────
// 최소 loginLimiter(IP당 15분/20회)만큼, 계획 문서 지침대로 더 엄격하게 IP당 1시간/10회로
// 제한한다 — 앱스토어 유통 특성상 여러 사용자가 통신사 NAT 뒤에서 같은 공인 IP를 공유할 수
// 있어 정상 사용자를 과도하게 막지 않으면서도 자동화된 정크 회사 생성을 억제하는 값이다.
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." },
});

// POST /api/companies/register — 셀프서브 회사 가입. 유일하게 인증 없이 쓰기가 허용되는
// 경로다 — 과거 POST /save의 "직원이 0명이면 인증 없이 1회 허용"하던 부트스트랩 예외가
// 이 역할을 대신했지만, 두 번째 회사가 가입하는 순간 "서버에 직원이 0명 = 아직 아무도
// 안 만든 최초 상태"라는 가정 자체가 깨지므로(이미 다른 회사가 얼마든지 존재할 수 있음)
// 그 예외는 완전히 폐기했다(_employeesEmpty()/POST /save 주석 참고). Postgres/SaaS 전용 —
// companies 테이블이 아예 없는 JSON 파일 모드(자체 호스팅, 항상 단일 회사)에서는 이 개념
// 자체가 필요 없다.
//
// 회사 생성 → 관리자 1명 생성 → 토큰 발급까지 하나의 DB 트랜잭션 안에서 처리해 "회사는
// 만들어졌는데 관리자 계정이 없어 아무도 로그인할 수 없는" 반쪽짜리 상태가 남지 않게 한다.
app.post("/api/companies/register", registerLimiter, async (req, res) => {
  if (USE_JSON_FILE) {
    return res.status(400).json({ ok: false, message: "이 서버는 단일 회사 자체 호스팅 모드로 동작 중이라 회사 가입을 지원하지 않습니다." });
  }
  try {
    const { companyName, companyCode, adminName, loginId, password } = req.body || {};
    if (!companyName || !adminName || !loginId || !password) {
      return res.status(400).json({ ok: false, message: "회사명, 관리자 이름, 아이디, 비밀번호를 모두 입력하세요." });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ ok: false, message: "비밀번호는 8자 이상이어야 합니다." });
    }
    const baseSlug = _slugify(companyCode || companyName);
    if (!baseSlug) {
      return res.status(400).json({ ok: false, message: "회사 코드로 사용할 수 있는 문자가 없습니다(영문/숫자/한글을 포함해주세요)." });
    }

    // employees.id는 회사와 무관하게 여전히 전역 유일 시퀀스다(설계상 결정 — id 자체를
    // 복합키로 바꾸는 대규모 리라이트를 피하기 위함, 계획 문서 참고). 트랜잭션 밖에서 먼저
    // 발급받아도 안전하다(_getNextEmployeeId 자체가 원자적 증가라 이 트랜잭션의 성공 여부와
    // 무관하게 독립적으로 유효하다 — 트랜잭션이 실패하면 그 번호는 그냥 비게 될 뿐이다).
    const empId = await _getNextEmployeeId();

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // 회사 수 제한도 트랜잭션 advisory lock 안에서 확인한다. 그래야 동시에 두 가입 요청이
      // 들어와 둘 다 "아직 1개뿐"이라고 판단하고 총 3개 이상으로 늘어나는 레이스를 막을 수 있다.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["company-register-cap"]);
      const cap = await _enforceCompanyRegistrationCap(client);
      if (!cap.ok) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          ok: false,
          code: "COMPANY_LIMIT_REACHED",
          message: `현재 서버는 최대 ${cap.maxCompanies}개 회사까지만 가입할 수 있습니다. 운영회사 1개와 샘플 1개만 유지하려면 기존 테스트/샘플 회사를 정리한 뒤 다시 시도하세요.`,
          currentCount: cap.currentCount,
          maxCompanies: cap.maxCompanies,
        });
      }
      // 같은 baseSlug로 거의 동시에 가입 요청이 들어오면 아래 "빈 slug 찾기" 루프가
      // 레이스 컨디션을 겪을 수 있어(둘 다 "company-2"가 비어있다고 보고 동시에 시도) advisory
      // lock으로 같은 baseSlug의 가입 시도를 트랜잭션 안에서 직렬화한다.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`company-register:${baseSlug}`]);

      let slug = baseSlug, suffix = 1;
      for (;;) {
        const { rows } = await client.query("SELECT 1 FROM companies WHERE slug = $1", [slug]);
        if (!rows.length) break;
        suffix += 1;
        slug = `${baseSlug}-${suffix}`;
        if (suffix > 50) throw new Error("사용 가능한 회사 코드를 찾지 못했습니다. 다른 회사명을 입력해주세요.");
      }

      const companyRes = await client.query(
        "INSERT INTO companies (slug, name, status) VALUES ($1,$2,'trial') RETURNING id, slug, name, status",
        [slug, companyName]
      );
      const company = companyRes.rows[0];

      // 4단계(accounts/erp_locations에 company_id 적용)로 이 두 테이블도 회사별로 격리됐다 —
      // 예전엔 initDB()가 서버 최초 가동 시 전역으로 1회만 시딩했지만(위 initDB() 주석 참고),
      // 이제 그 전역 시딩은 구조적으로 불가능해져 제거됐다. 그 대신 회사가 새로 가입할 때마다
      // 이 트랜잭션 안에서 기초 계정과목/위치를 함께 시딩한다.
      const now = new Date().toISOString();
      const pwHash = await hashPlaintextPw(password);
      const adminEmp = {
        id: empId, loginId, pw: pwHash, name: adminName, empNo: "A001", role: "admin",
        dept: "", team: "", birth: "", gender: "", hire: now.slice(0, 10), retireDate: "", retireReason: "",
        jobGroup: "", rank: "", rankYear: 0, salary: 0, edu: "", eduSchool: "", totalCareer: 0,
        active: true, position: "", email: "", phone: "", address: "", customFields: {},
        careers: [], hrHistory: [], gradeResults: {}, createdAt: now, updatedAt: now, authVersion: 0,
      };
      await client.query(
        "INSERT INTO employees (id, data, company_id) VALUES ($1,$2,$3)",
        [String(empId), adminEmp, company.id]
      );
      await client.query(
        "INSERT INTO employee_history (employee_id, action, changed_by, data, company_id) VALUES ($1,'insert',$2,$3,$4)",
        [String(empId), "company-register", adminEmp, company.id]
      );
      await _seedCompanyDefaults(client, company.id);

      await client.query("COMMIT");

      // 서버가 방금 생성·검증한 값으로만 토큰을 발급한다(클라이언트가 보낸 role 등은 무시 —
      // 이 세션 전체에 이미 적용된 하드닝 기조와 동일).
      const token = signToken({ empId: adminEmp.id, loginId: adminEmp.loginId, role: adminEmp.role, companyId: company.id, authVersion: 0 });
      console.log(`[Companies] 신규 회사 가입: ${company.name} (slug=${company.slug}, id=${company.id})`);
      res.json({
        ok: true,
        company: { id: company.id, slug: company.slug, name: company.name, status: company.status },
        // companyCode를 최상위 필드로도 함께 내려준다 — 클라이언트(public/index.html의
        // submitCompanyRegister(), 별도 세션에서 동시 구현됨)가 응답의 slug를 그대로
        // 안내하는 대신 계획 문서 필드명 그대로 r.companyCode를 읽어 로컬 캐시(다음
        // 로그인 화면에 자동 채움)에 저장하도록 이미 작성돼 있어, company.slug 하나만
        // 내려주면 회사명에서 자동 생성됐거나(-2 접미사 등) 사용자가 입력한 것과 실제
        // 배정된 코드가 달라졌을 때 사용자가 그 코드를 알 방법이 없어진다.
        companyCode: company.slug,
        employee: omitPw(adminEmp),
        token,
        companyFeatures: {}, // 방금 만든 회사라 명시적으로 끈 모듈이 있을 수 없다(전부 기본 활성)
      });
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// ── 마스터 관리자(플랫폼 운영자) ──────────────────────────────────────────────
// 계획 문서 "마스터 관리자 + 회사별 기능 커스터마이징" 참고 — company_id/토큰 설계(1단계)
// 위에 얹는 후속 단계다. 완전히 SaaS(Postgres) 전용 개념이라 JSON 파일 모드(자체 호스팅,
// 항상 단일 회사)에서는 /master/* 전부 명시적으로 거부한다 — POST /api/companies/register가
// 쓰는 것과 동일한 가드 패턴을 그대로 따른다.
function _requireSaas(req, res) {
  if (USE_JSON_FILE) {
    res.status(400).json({ ok: false, message: "이 서버는 단일 회사 자체 호스팅 모드로 동작 중이라 마스터 관리자 기능을 지원하지 않습니다." });
    return false;
  }
  return true;
}
// companies.id는 UUID 컬럼이라, req.params.id가 UUID 형식이 아닌 채로 그대로
// pool.query에 넘기면 Postgres가 "invalid input syntax for type uuid"로 예외를
// 던져 의도한 404(존재하지 않는 회사) 대신 500이 나간다(실측 확인). 형식이 애초에
// UUID가 아니면 DB를 조회할 것도 없이 "존재하지 않는 회사"와 동일하게 404로
// 응답한다 — 아래 /master/companies/:id/* 라우트 3곳 모두에서 사용.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function _requireValidCompanyIdParam(req, res) {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ ok: false, message: "존재하지 않는 회사입니다." });
    return false;
  }
  return true;
}

// requireAdmin/requireRole과 동일한 시그니처·반환 컨벤션(성공 시 true, 실패 시 이 함수가
// 직접 res.status(...).json(...)을 쓰고 false를 반환)을 그대로 따른다. role==='master'인
// 토큰만 통과시킨다 — 회사 로그인(POST /login, POST /api/companies/register)이 발급하는
// 토큰은 role이 'admin'/'leader'/'director'/'member' 중 하나일 뿐 절대 'master'가 될 수
// 없으므로(아래 두 라우트의 signToken 호출부 참고), 위조되거나 impersonation으로 얻은 회사
// 토큰(role:'admin')으로 이 관문을 통과할 방법이 애초에 없다 — 새 우회 경로를 만들지 않기
// 위해 requireMaster는 requireAdmin과 별개로 role 문자열만 비교한다.
function requireMaster(req, res) {
  if (!requireAuth(req, res)) return false;
  if (req.auth.role !== "master") {
    res.status(403).json({ ok: false, message: "마스터 관리자만 사용할 수 있습니다." });
    return false;
  }
  return true;
}

// company_id 백필 때만 사용했던 임시 관리자 API는 작업 완료 후 제거했다. Express의
// SPA fallback이 존재하지 않는 URL에도 index.html과 HTTP 200을 돌려주지 않도록, 과거
// URL은 메서드·헤더와 무관하게 명시적으로 404 처리한다. 운영 진단은 읽기 전용 CLI
// (scripts/migrate-add-company-id.js --dry-run)와 DB 감사 절차를 사용한다.
for (const retiredAdminPath of [
  "/admin/fix-company-slug",
  "/admin/inspect-collection",
  "/admin/purge-company-collections",
]) {
  app.all(retiredAdminPath, (req, res) => res.status(404).end());
}

const masterLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.locals.masterLoginOk === true,
  message: { ok: false, message: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
});

// POST /master/login — {loginId, password}. companyCode가 없다: 마스터는 특정 회사에
// 속하지 않는 플랫폼 운영자 계정이라 회사 스코프 자체가 없다(platform_admins는
// employees와 완전히 분리된 테이블, 셀프서브 가입 없음 — 계정은 항상 SQL로 직접
// 발급, scripts/seed-master-admin.js 참고). 성공 시 발급하는 토큰의 payload 모양
// ({masterId, loginId, role:'master'})은 회사 토큰({empId, loginId, role, companyId})과
// 겹치는 필드가 없어(companyId/empId 부재) requireMaster가 role 문자열만 봐도 안전하다.
app.post("/master/login", masterLoginLimiter, async (req, res) => {
  res.locals.masterLoginOk = false;
  if (!_requireSaas(req, res)) return;
  try {
    const { loginId, password } = req.body || {};
    if (!loginId || !password) return res.status(400).json({ ok: false, message: "아이디와 비밀번호를 입력하세요." });
    const { rows } = await pool.query("SELECT id, login_id, pw_hash, name FROM platform_admins WHERE login_id = $1", [loginId]);
    const admin = rows[0];
    // /login과 동일한 하드닝 기조: "아이디 없음"과 "비밀번호 틀림"을 구분하지 않는 동일한
    // 실패 메시지로 응답해 계정 존재 여부를 추측할 수 없게 한다. 항상 hashPlaintextPw()로
    // 해시된 값만 pw_hash에 들어간다는 것을 시딩 경로(scripts/seed-master-admin.js)에서
    // 보장하므로, employees.pw와 달리 레거시 평문 허용 분기 없이 bcrypt.compare만 쓴다.
    const valid = admin ? await bcrypt.compare(password, admin.pw_hash) : false;
    if (!admin || !valid) return res.json({ ok: false, message: "아이디 또는 비밀번호가 올바르지 않습니다." });
    res.locals.masterLoginOk = true;
    const token = signToken({ masterId: admin.id, loginId: admin.login_id, role: "master" });
    res.json({ ok: true, master: { id: admin.id, loginId: admin.login_id, name: admin.name }, token });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /master/companies — 전 회사 목록 + 가벼운 통계(직원 수/KPI 건수, GET /status가
// 이미 쓰는 것과 동일한 집계 방식을 회사별로 한 번에 GROUP BY해 재사용).
app.get("/master/companies", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  try {
    const { rows: companies } = await pool.query(
      "SELECT id, slug, name, status, created_at FROM companies ORDER BY created_at DESC"
    );
    const [{ rows: empCounts }, { rows: kpiCounts }] = await Promise.all([
      pool.query("SELECT company_id, COUNT(*) FROM employees  WHERE is_deleted = FALSE AND company_id IS NOT NULL GROUP BY company_id"),
      pool.query("SELECT company_id, COUNT(*) FROM kpi_entries WHERE is_deleted = FALSE AND company_id IS NOT NULL GROUP BY company_id"),
    ]);
    const empMap = Object.fromEntries(empCounts.map(r => [r.company_id, parseInt(r.count, 10)]));
    const kpiMap = Object.fromEntries(kpiCounts.map(r => [r.company_id, parseInt(r.count, 10)]));
    const maxCompanies = _maxCompaniesForSelfService();
    res.json({
      ok: true,
      limits: {
        currentCount: companies.length,
        // null은 명시적 제한 없음(개발/테스트 환경 또는 MAX_COMPANIES 미제한 설정)을 뜻한다.
        maxCompanies: Number.isFinite(maxCompanies) ? maxCompanies : null,
      },
      companies: companies.map(c => ({
        id: c.id, slug: c.slug, name: c.name, status: c.status, createdAt: c.created_at,
        empCount: empMap[c.id] || 0, kpiCount: kpiMap[c.id] || 0,
      })),
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// PUT /master/companies/:id/status — {status: trial|active|suspended}. 지금까지 이
// 값은 회원가입 시 'trial'로 고정 기록되고 마스터 콘솔에 표시만 될 뿐, 바꿀 수 있는
// API가 전혀 없었다(실제 영향도 없었음 — authenticate()/POST /login의 enforcement가
// 이번에 함께 추가됨). feature-toggle(PUT /master/companies/:id/features/:key)과
// 동일한 가드·감사로그 패턴을 따른다.
app.put("/master/companies/:id/status", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  if (!_requireValidCompanyIdParam(req, res)) return;
  try {
    const companyId = req.params.id;
    const { status } = req.body || {};
    if (!["trial", "active", "suspended"].includes(status))
      return res.status(400).json({ ok: false, message: "status 값은 trial/active/suspended 중 하나여야 합니다." });
    const { rows: existing } = await pool.query("SELECT status FROM companies WHERE id = $1", [companyId]);
    if (!existing.length) return res.status(404).json({ ok: false, message: "존재하지 않는 회사입니다." });
    const fromStatus = existing[0].status;
    const { rows } = await pool.query(
      "UPDATE companies SET status = $1 WHERE id = $2 RETURNING id, slug, name, status",
      [status, companyId]
    );
    _invalidateCompanyStatusCache(companyId); // 다음 요청부터(또는 10초 뒤 자동으로) 반영
    await pool.query(
      "INSERT INTO master_audit_log (master_id, action, company_id, detail) VALUES ($1,'status_change',$2,$3)",
      [req.auth.masterId, companyId, JSON.stringify({ from: fromStatus, to: status })]
    );
    const row = rows[0];
    res.json({ ok: true, company: { id: row.id, slug: row.slug, name: row.name, status: row.status } });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// POST /master/companies/:id/impersonate — "이 회사로 들어가기". 계획 문서 설계 그대로:
// 새 인가 체계를 만들지 않고 1단계에서 이미 만든 회사 스코프 로직(모든 requireAuth/
// requireAdmin 라우트가 req.auth.companyId만 보고 동작)을 그대로 재사용한다 — 이 토큰이
// role:'admin'으로 발급되는 순간부터 나머지 100개 이상의 라우트는 이게 impersonation인지
// 실제 회사 admin 로그인인지 전혀 구분할 필요가 없다(actingAsMaster 필드는 감사 용도로만
// 쓰인다, 위 POST /save의 changedBy 보강 참고). 감사 로그 기록이 실패하면(예: DB 순단)
// 토큰 발급 자체도 실패해야 한다는 계획 문서 요구사항에 따라, INSERT를 signToken() 호출보다
// 먼저 실행하고 실패 시 그대로 예외를 던져(catch에서 500) 토큰을 절대 내주지 않는다.
app.post("/master/companies/:id/impersonate", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  if (!_requireValidCompanyIdParam(req, res)) return;
  try {
    const companyId = req.params.id;
    const { rows } = await pool.query("SELECT id, slug, name FROM companies WHERE id = $1", [companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "존재하지 않는 회사입니다." });
    const company = rows[0];

    await pool.query(
      "INSERT INTO master_audit_log (master_id, action, company_id, detail) VALUES ($1,'impersonate',$2,$3)",
      [req.auth.masterId, company.id, JSON.stringify({ masterLoginId: req.auth.loginId, companySlug: company.slug })]
    );

    // empId/loginId는 일부러 null — 이 토큰이 특정 직원 계정을 흉내내는 게 아니라 마스터가
    // "회사 관리자 권한으로" 들어가는 것임을 분명히 한다(그래도 role:'admin'이라 회사
    // 스코프 라우트는 정상 동작 — admin 권한이 필요한 대부분의 코드는 req.auth.role만 보지
    // empId가 실제 직원 레코드와 일치하는지는 요구하지 않는다). 1시간 만료로 세션 TTL을
    // 짧게 준다(기본 12시간보다 훨씬 민감한 권한이므로).
    const token = signToken(
      { empId: null, loginId: null, role: "admin", companyId: company.id, actingAsMaster: req.auth.masterId },
      60 * 60
    );
    res.json({ ok: true, company: { id: company.id, slug: company.slug, name: company.name }, token });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 회사별 기능 모듈 on/off ──────────────────────────────────────────────────
// 마스터 관리자가 회사별로 특정 모듈(회계·PMS·채용 등)을 끄면, 그 회사의 모든 사용자는
// (admin 포함) 그 모듈의 조회·쓰기 API에 접근할 수 없어야 한다 — menuPerms(개인별 메뉴
// 숨김, requirePage())와는 별개의 상위 게이트. 이 목록이 마스터 콘솔(아래 GET
// /master/feature-catalog)과 클라이언트 사이드바 양쪽이 참조하는 단일 소스다 — 새 모듈을
// 추가하려면 여기에 항목을 추가하고 해당 라우트/컬렉션에 requireFeature()를 배선하면
// 된다. "내 정보·근태"(마이페이지)와 "시스템"(관리자 설정)은 모든 회사가 반드시 써야
// 하는 기본 기능(로그인 후 자기 정보 조회, 권한 관리 등)이라 토글 대상에서 제외했다.
const COMPANY_FEATURE_CATALOG = [
  { key: "approval",  label: "전자결재",       desc: "품의서 등 전자결재 문서함 · 결재선 설정 · 결재 위임" },
  { key: "comm",      label: "커뮤니케이션",   desc: "게시판 · 공지사항 · 회의실 예약" },
  { key: "kpi",       label: "KPI 평가",       desc: "목표수립 · 자체평가 · 1차/2차 평가 · 등급 확정" },
  { key: "comp_eval", label: "역량·다면평가",  desc: "역량평가 · 다면평가 · 평가자 지정" },
  { key: "hr",        label: "인사관리",       desc: "직원 등록/목록 · 인사발령 · 변동이력" },
  { key: "recruit",   label: "채용",           desc: "채용공고 · 지원자 · 면접 일정/평가" },
  { key: "promotion", label: "승진관리",       desc: "승진 심사 대상/의결" },
  { key: "talent",    label: "인재관리",       desc: "핵심인재 Pool · 육성계획 · 저성과자 관리" },
  { key: "acct",      label: "회계",           desc: "전표 · 계정과목 · 세금계산서 · 고정자산 · RCPS" },
  { key: "bizplan",   label: "사업계획/예산",  desc: "팀별 사업계획 수립·승인 · 예산 취합" },
  { key: "sales",     label: "영업관리",       desc: "견적서 · 발주서 · 영업 실적" },
  { key: "inventory", label: "재고관리",       desc: "품목/창고 · 입출고 · 재고 실사" },
  { key: "pms",       label: "PMS",            desc: "프로젝트 · 투입률 · 업무일지" },
];
const COMPANY_FEATURE_KEYS = new Set(COMPANY_FEATURE_CATALOG.map(f => f.key));

// ── 회사별 모듈 on/off(blob 동기화 컬렉션 대상) ──────────────────────────────
// 회계·PMS·채용 등(REST 전용 API)은 requireFeature()로 라우트 자체를 막으면 되지만,
// 전자결재·게시판·KPI·역량평가·인재관리 등은 별도 REST API 없이 employees/kpiEntries와
// 함께 GET /data·POST /save로 통째 주고받는 blob 컬렉션이다(lib/collections.js의
// GENERIC_LIST_FIELDS/SINGLETON_FIELDS). "이 컬렉션 하나 때문에 전체 저장 요청을 401/403로
// 거부"할 수는 없는 구조라(같은 요청에 무관한 다른 필드의 정상 변경이 함께 실려온다),
// role/menuPerms 게이팅(_writeGateAllowed 등)과 동일한 발상으로 "그 컬렉션만 서버에 이미
// 저장된 값으로 되돌리기" 방식을 쓴다. "인사관리"(hr) 모듈은 employees 자체(로그인·조직
// 전반의 기반 데이터라 통째로 막으면 위험)는 대상에서 제외하고, 순수 부가 이력인
// orgChartHistory만 포함한다. "승진관리"(promotion)는 employees.rank/gradeResults +
// promotionSettings에서 매 화면 렌더링 시 즉석 계산되는 뷰일 뿐 별도 저장 컬렉션이 없어
// (마스터가 이 모듈을 꺼도 화면단 숨김(gotoPage 가드)만으로 충분) 여기 목록에는 없다.
const _BLOB_MODULE_FIELDS = {
  approval:  ["approvalDocs", "approvalTemplates", "approvalDelegations", "approvalChainSettings"],
  comm:      ["boardPosts", "roomReservations", "roomReservationTombstones", "personalTasks", "workReports", "engagementSurveys", "engagementResponses", "engagementActions", "engagementPulseSummary"],
  kpi:       ["kpiEntries", "changeRequests", "tieNotifications", "gradeAdjustHistory"],
  comp_eval: ["compSessions", "compResponses", "compGradeResults", "evaluatorConfig"],
  talent:    ["coreTalentPool", "talentDevPlans", "successionPlans", "jobSkillProfiles", "employeeSkillProfiles", "workforceScenarios", "lowPerfData", "coreTalentSettings"],
  recruit:   ["workforcePositions", "positionRequests"],
  hr:        ["orgChartHistory"],
  // 승진 처리 자체(employees[].rank 변경)는 hr와 동일한 이유로 대상 밖(핵심 인사 데이터라
  // 통째로 막으면 위험)이지만, 자격요건 설정값(promotionSettings — 직급별 최소연수·등급
  // 요건·법정교육 필드명 등)은 승진 화면 전용의 독립된 singleton이라 다른 12개 모듈과
  // 동일한 기준으로 게이팅 대상이어야 했는데 누락돼 있었다(2026-09-07 재검토로 발견) —
  // "화면단 숨김만으로 충분"이라던 과거 판단은 이 필드가 실제로는 순수 설정값이라는 점을
  // 놓친 것. `legalEduField`(교육 이수 시 채울 customFields 키 이름)는 필수교육 등록 등
  // 승진 화면 밖에서도 읽지만, 클라이언트 병합이 항상 partial merge(Object.assign)라
  // 비활성화로 내려오는 `{}`가 하드코딩된 기본값을 지우지 않아 그 경로는 영향받지 않음
  // (실측 확인).
  promotion: ["promotionSettings"],
};
// 저장 직전(POST /save)에 호출 — 비활성 모듈에 속한 필드가 요청 body에 들어있으면 통째로
// 지운다. `_persistDataLocked`의 모든 관련 분기(JSON 파일 모드의 _mergeProtectedField/
// mergeArrayById, Postgres 모드의 GENERIC_LIST_FIELDS·SINGLETON_FIELDS·kpi_entries 루프)가
// 이미 "이 필드가 요청에 없으면 기존 저장값을 그대로 둔다"는 동작을 하고 있어(다른 화면만
// 바꾸는 부분 저장이 매 순간 의존하는, 이미 충분히 검증된 동작), delete 하나로 "클라이언트가
// 이 컬렉션에 대해서는 애초에 아무 것도 안 보냈다"는 것과 동일한 효과를 낸다 — _persistDataLocked
// 내부의 촘촘한 각 필드별 로직을 새로 건드리지 않아 기존 동작과의 간섭을 최소화한다.
function _revertDisabledFeatureFields(data, companyFeatures) {
  if (!companyFeatures) return data;
  let out = data;
  for (const field of _disabledBlobFields(companyFeatures)) {
    if (out[field] === undefined) continue;
    if (out === data) out = { ...data };
    delete out[field];
  }
  return out;
}
// GET /data 응답에서 비활성 모듈의 컬렉션을 감춘다(filterDataForRole()과 같은 자리에서
// 함께 적용 — 3개 호출부(GET /data·POST /save의 merge 응답·POST /restore)가 자동으로
// 같이 커버된다). 쓰기 방어(위 _revertDisabledFeatureFields)와 달리 여기는 응답 모양을
// 맞추기 위해 undefined가 아니라 빈 값(배열은 [], 싱글톤은 {})으로 채운다 — 클라이언트
// 코드가 이 필드들을 항상 배열/객체로 가정하고 .length·Object.keys 등을 바로 쓰기 때문.
function _hideDisabledFeatureFields(data, companyFeatures) {
  if (!companyFeatures) return data;
  const out = { ...data };
  for (const field of _disabledBlobFields(companyFeatures)) {
    if (out[field] === undefined) continue;
    out[field] = Array.isArray(out[field]) ? [] : {};
  }
  return out;
}

// 인증 미들웨어(요청마다 실행)에서 회사 feature map을 매번 새로 쿼리하면 이미 있는
// 직원 조회(세션 철회 검사) 외에 DB 왕복이 하나 더 늘어난다 — 토글은 관리자가 가끔
// 누르는 관리 조작이라 최신성보다 지연시간이 중요하므로 짧은 TTL(10초) 인메모리
// 캐시를 둔다(다중 프로세스로 스케일아웃되면 프로세스별로 최대 10초 어긋날 수 있지만,
// 이 기능의 성격상 허용 가능한 지연으로 판단). PUT /master/companies/:id/features/:key가
// 토글 즉시 그 회사 캐시를 지워, 마스터가 방금 토글한 회사는 다음 요청부터 바로
// 반영된다.
const _companyFeatureCache = new Map(); // companyId -> {map, expiresAt}
const COMPANY_FEATURE_CACHE_TTL_MS = 10000;
async function _getCompanyFeatureMap(companyId) {
  if (USE_JSON_FILE || !companyId) return {};
  const cached = _companyFeatureCache.get(companyId);
  if (cached && cached.expiresAt > Date.now()) return cached.map;
  try {
    const { rows } = await pool.query(
      "SELECT feature_key, enabled FROM company_features WHERE company_id = $1", [companyId]
    );
    const map = {};
    rows.forEach(r => { map[r.feature_key] = r.enabled; });
    _companyFeatureCache.set(companyId, { map, expiresAt: Date.now() + COMPANY_FEATURE_CACHE_TTL_MS });
    return map;
  } catch (e) {
    // 회사 단위 킬스위치는 권한 경계다. 조회 실패를 빈 맵(=전부 활성)으로 바꾸면 DB
    // 순단·권한 오류·스키마 드리프트 순간에 명시적으로 끈 모듈이 다시 열리므로 반드시
    // fail-closed 한다. 호출부는 내부 오류를 노출하지 않는 안정적인 503 계약으로 바꾼다.
    console.error("[company-features] 조회 실패 — 기능 권한을 fail-closed 처리:", e.message);
    const err = new Error("Company feature state unavailable");
    err.code = "FEATURE_STATE_UNAVAILABLE";
    throw err;
  }
}
function _invalidateCompanyFeatureCache(companyId) { _companyFeatureCache.delete(companyId); }

// requirePage()(개인별 menuPerms)와 같은 자리에서 함께 쓰는, 회사 단위 상위 게이트.
// req.auth.companyFeatures는 authenticate() 미들웨어가 이미 채워둔 캐시된 맵이라 이
// 함수 자체는 추가 DB 조회 없이 동기적으로 판정한다. admin이라도 예외 없이 막는다 —
// "이 회사가 이 모듈을 아예 쓰지 않기로 했다"는 의미라 회사 내 어떤 역할도 우회할 수
// 없어야 한다(menuPerms처럼 개인별로 다시 켤 수 있는 성격이 아님).
function requireFeature(req, res, featureKey) {
  if (!requireAuth(req, res)) return false;
  const map = req.auth.companyFeatures || {};
  if (map[featureKey] === false) {
    res.status(403).json({ ok: false, message: "이 회사에서 비활성화된 기능입니다. 관리자에게 문의하세요.", code: "FEATURE_DISABLED" });
    return false;
  }
  return true;
}

// companies.status(trial/active/suspended) 조회 — _getCompanyFeatureMap과 동일한
// 10초 TTL 캐시+fail-closed 패턴(authenticate() 미들웨어에서 매 요청마다 쓰이므로
// DB 왕복을 줄이고, 조회 실패를 "정상(active)"으로 취급하면 DB 순단 동안 정지된
// 회사가 다시 열리는 셈이라 반드시 fail-closed 한다). 마스터 콘솔에서 상태를
// 바꾸면(PUT /master/companies/:id/status) 그 즉시 캐시를 지워 다음 요청부터
// 반영된다. 지금까지 이 값은 읽히는 곳이 전혀 없어(마스터 콘솔 목록 표시 용도뿐)
// trial→active/suspended 전환이 로그인·API 접근에 실제 영향을 주지 못했다.
const _companyStatusCache = new Map(); // companyId -> {status, expiresAt}
const COMPANY_STATUS_CACHE_TTL_MS = 10000;
async function _getCompanyStatus(companyId) {
  if (USE_JSON_FILE || !companyId) return "active";
  const cached = _companyStatusCache.get(companyId);
  if (cached && cached.expiresAt > Date.now()) return cached.status;
  try {
    const { rows } = await pool.query("SELECT status FROM companies WHERE id = $1", [companyId]);
    // 회사 자체가 안 보이면(삭제 등) 여기서 판단하지 않고 그대로 통과시킨다 — 그런
    // 토큰을 실제로 쓰는 다른 라우트들이 이미 각자 "존재하지 않는 회사" 404를 낸다.
    const status = rows.length ? rows[0].status : "active";
    _companyStatusCache.set(companyId, { status, expiresAt: Date.now() + COMPANY_STATUS_CACHE_TTL_MS });
    return status;
  } catch (e) {
    console.error("[company-status] 조회 실패 — fail-closed 처리:", e.message);
    const err = new Error("Company status unavailable");
    err.code = "COMPANY_STATUS_UNAVAILABLE";
    throw err;
  }
}
function _invalidateCompanyStatusCache(companyId) { _companyStatusCache.delete(companyId); }
function _companyStatusUnavailable(res) {
  return res.status(503).json({
    ok: false,
    code: "COMPANY_STATUS_UNAVAILABLE",
    message: "회사 상태를 확인할 수 없습니다. 잠시 후 다시 시도해주세요.",
  });
}

// /api/accounting/*·/api/pms/*·/api/recruit/* 전체와 /api/erp/*의 하위 경로별로(사이드바
// 대분류 기준 영업 vs 재고) requireFeature()를 일괄 적용한다. 개별 라우트마다 따로 넣는
// 대신 여기 하나로 100개 이상의 라우트를 한 번에 커버해, 새 라우트가 추가돼도 이 목록에
// 경로 패턴만 이미 맞으면 자동으로 게이팅된다(반대로 빠뜨리는 사고도 방지).
// app.use(prefix, fn) 대신 전역으로 등록해 req.path를 항상 원래 전체 경로 그대로 보고
// 판단한다(app.use(prefix,fn)도 라우터 마운트와 동일하게 req.path를 prefix 기준
// 상대경로로 바꿔버려 아래 문자열 검사가 헷갈리기 쉽다). requireFeature() 자신이 이미
// 401/403 응답을 보내므로, 여기서는 그 반환값만 보고 다음으로 넘길지 결정한다.
// /api/erp/items·/api/erp/locations는 의도적으로 제외 — 구매요청(PAGE_ROLES상 전 역할
// 개방)의 품목·창고 선택 드롭다운이 실제로 쓰는 참조 데이터라, "재고관리" 모듈이 꺼져도
// 구매요청 자체(inventory 모듈에 속함, 아래 정규식에 포함)를 껐다면 이미 그 상위에서
// 막히므로 items/locations까지 추가로 막을 실익이 없고, 잘못 막으면 무관한 화면(구매요청)
// 조회 자체가 깨질 위험만 있다.
function _erpRestModuleFeatureKey(pathname) {
  pathname = String(pathname || "").toLowerCase();
  if (/^\/api\/erp\/(quotations|purchase-orders|sales-dashboard|sales-targets)(\/|$)/.test(pathname)) return "sales";
  if (/^\/api\/erp\/(stock|purchase-requests)(\/|$)/.test(pathname)) return "inventory";
  return null;
}
app.use((req, res, next) => {
  // 발견 당시(Express 기본값 = 대소문자 무관 라우팅)에는 "/API/Accounting/Accounts"
  // 같은 요청이 실제 핸들러까지 도달하는데 이 게이팅의 문자열 비교만 실패해, 회사 단위
  // 모듈 킬스위치가 완전히 우회됐다(실측 확인: 비활성화된 회사에서도 대문자 경로로는
  // 200 응답 + 실제 쓰기까지 성공). 지금은 위쪽의 전역 `case sensitive routing`+
  // `_apiPathCaseMismatch` 404 미들웨어가 이 경로를 먼저 막아 도달 불가능하지만, 그
  // 방어선이 앞으로 바뀌더라도 이 미들웨어 자신이 안전하도록 소문자 정규화를 유지한다.
  const p = req.path.toLowerCase();
  let featureKey = null;
  if (p.startsWith("/api/accounting/")) featureKey = "acct";
  else if (p.startsWith("/api/pms/")) featureKey = "pms";
  else if (p.startsWith("/api/recruit/")) featureKey = "recruit";
  else if (p.startsWith("/api/erp/")) featureKey = _erpRestModuleFeatureKey(p);
  if (!featureKey) return next();
  if (!requireFeature(req, res, featureKey)) return;
  next();
});

// GET /master/feature-catalog — 회사별로 켜고 끌 수 있는 모듈의 고정 목록(키/이름/설명).
// 마스터 콘솔이 이 목록으로 체크박스를 그린다 — 예전엔 관리자가 임의 문자열을 직접
// 타이핑해 "기능 키"를 만들 수 있었는데(오타·중복·이 코드베이스 어디서도 검사하지 않는
// 유령 키가 쌓일 수 있는 구조였음), 이제는 실제로 라우트에 배선된 키만 고를 수 있다.
app.get("/master/feature-catalog", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  res.json({ ok: true, catalog: COMPANY_FEATURE_CATALOG });
});

// GET /master/companies/:id/features — 그 회사의 feature_key별 설정 전체.
app.get("/master/companies/:id/features", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  if (!_requireValidCompanyIdParam(req, res)) return;
  try {
    const companyId = req.params.id;
    const { rows: companyRows } = await pool.query("SELECT id FROM companies WHERE id = $1", [companyId]);
    if (!companyRows.length) return res.status(404).json({ ok: false, message: "존재하지 않는 회사입니다." });
    const { rows } = await pool.query(
      "SELECT feature_key, enabled, config, updated_at FROM company_features WHERE company_id = $1 ORDER BY feature_key",
      [companyId]
    );
    res.json({
      ok: true,
      features: rows.map(r => ({ featureKey: r.feature_key, enabled: r.enabled, config: r.config, updatedAt: r.updated_at })),
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// PUT /master/companies/:id/features/:key — {enabled, config?}. upsert + 감사 로그.
app.put("/master/companies/:id/features/:key", async (req, res) => {
  if (!_requireSaas(req, res)) return;
  if (!requireMaster(req, res)) return;
  if (!_requireValidCompanyIdParam(req, res)) return;
  try {
    const companyId = req.params.id;
    const featureKey = req.params.key;
    const { enabled, config } = req.body || {};
    if (typeof enabled !== "boolean")
      return res.status(400).json({ ok: false, message: "enabled(boolean)는 필수입니다." });
    // 고정 카탈로그에 없는 키는 거부 — 실제로 라우트에 배선된 모듈만 토글 가능하게 해
    // 아무 코드도 검사하지 않는 유령 feature_key가 쌓이는 것을 막는다(데이터 유효성).
    if (!COMPANY_FEATURE_KEYS.has(featureKey))
      return res.status(400).json({ ok: false, message: `알 수 없는 기능 키입니다: ${featureKey}` });
    const { rows: companyRows } = await pool.query("SELECT id FROM companies WHERE id = $1", [companyId]);
    if (!companyRows.length) return res.status(404).json({ ok: false, message: "존재하지 않는 회사입니다." });

    const { rows } = await pool.query(
      `INSERT INTO company_features (company_id, feature_key, enabled, config, updated_at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (company_id, feature_key) DO UPDATE SET enabled = $3, config = $4, updated_at = NOW()
       RETURNING feature_key, enabled, config, updated_at`,
      [companyId, featureKey, enabled, config || {}]
    );
    _invalidateCompanyFeatureCache(companyId); // 다음 요청부터 바로 반영되도록 캐시 무효화
    await pool.query(
      "INSERT INTO master_audit_log (master_id, action, company_id, detail) VALUES ($1,'feature_toggle',$2,$3)",
      [req.auth.masterId, companyId, JSON.stringify({ featureKey, enabled, config: config || {} })]
    );
    const row = rows[0];
    res.json({ ok: true, feature: { featureKey: row.feature_key, enabled: row.enabled, config: row.config, updatedAt: row.updated_at } });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 완전히 새로 배포된 서버는 직원이 0명이라 아무도 /login으로 토큰을 발급받을 수 없다
// (프론트엔드의 최초 admin 로그인은 클라이언트에 내장된 샘플 계정으로 로컬에서만
// 이뤄지고, 그 계정 데이터를 서버에 처음 올리는 것이 바로 이 /save 호출이기 때문).
// JSON 파일 모드(자체 호스팅, 항상 단일 회사)는 이 부트스트랩 예외를 아래 POST /save에서
// 여전히 그대로 사용한다. Postgres/SaaS 모드는 "서버에 직원이 0명 = 아직 아무도 안 만든
// 최초 상태"라는 가정이 두 번째 회사가 가입하는 순간 깨지므로(이미 다른 회사가 얼마든지
// 존재할 수 있음) 이 함수를 부트스트랩 예외의 근거로 더 이상 쓰지 않는다 — 최초 회사/관리자
// 계정 생성은 이제 POST /api/companies/register가 전담한다(아래 참고).
async function _employeesEmpty() {
  if (USE_JSON_FILE) return (_fileStore.employees || []).length === 0;
  const { rows } = await pool.query("SELECT COUNT(*) FROM employees WHERE is_deleted = FALSE");
  return parseInt(rows[0].count, 10) === 0;
}
// POST /save
function httpError(status, code, message, details) {
  return Object.assign(new Error(message), { status, code, details });
}

// P1-3: 운영 더미 데이터 차단. public/index.html의 generateDummyData()/
// execGenerateDummy()(관리자 화면 버튼으로 가짜 직원·KPI를 즉시 employees/kpiEntries에
// push하던 기능)는 브라우저 소스에서 완전히 제거했지만, 오래된 캐시된 페이지나
// DevTools 콘솔에서 과거 코드를 그대로 실행해 demo 마커가 붙은 레코드를 그대로
// /save로 보내는 경로까지는 UI 제거만으로 막을 수 없다 — 이게 서버 쪽 마지막
// 방어선이다. 이제 더미 데이터를 만드는 유일한 정상 경로인 scripts/seed-demo.js
// (lib/demo-data.js)가 생성하는 레코드는 항상 source:"demo" 또는 empNo:"DEMO-..."
// 표식을 남기므로, 운영(NODE_ENV=production) 환경에서 그 표식이 하나라도 섞여
// 들어오면 저장 자체를 거부한다. ALLOW_DEMO_DATA=true로 명시적으로 풀지 않는 한
// 항상 켜져 있다 — NODE_ENV가 production이 아닌 자체호스팅/오프라인/개발 배포는
// 애초에 이 게이트 대상이 아니다(그런 환경엔 seed-demo.js를 정상적으로 쓸 수 있어야
// 하므로). 더미 마커가 없는 평범한 저장(기존 직원 삭제 포함)은 이 게이트와 무관하게
// 그대로 통과한다 — "새로 demo 마커가 붙은 레코드가 섞여 들어오는 저장"만 막는다.
// 레거시 패턴: P1-3 이전(lib/demo-data.js로 옮기기 전)의 브라우저 내장
// generateDummyData()는 empNo를 "DM"+부서/팀 초성 2글자+3자리 숫자로 만들었다
// (예: 경영지원본부/인사팀 → "DM경인001"). 지금 저장 경로는 항상 "DEMO-"만
// 남기지만, 그 이전에 만들어진 스냅샷/백업 파일이 복원되거나 그대로 DATA_FILE로
// 지정되는 경로까지 막으려면 이 옛 패턴도 함께 봐야 한다.
const LEGACY_DEMO_EMPNO_RE = /^DM[^\d]{1,4}\d{2,4}$/i;
function _isDemoMarkedEmployee(e) {
  return !!(e && (e.source === "demo" || /^DEMO-/i.test(String(e.empNo || "")) || LEGACY_DEMO_EMPNO_RE.test(String(e.empNo || ""))));
}
// 이메일 인증 코드 로그인(settings.loginEmailOtp)과 관리자 TOTP의 관계를 서버에서 지킨다.
// 메일 장애로 이메일 단계가 막혀도 TOTP를 쓰는 관리자는 로그인해서 설정을 끌 수 있어야 하므로,
//  1) 켜는 순간에는 활성 관리자 전원이 2단계 인증(TOTP)을 써야 한다.
//  2) 켜 둔 동안에는 관리자의 TOTP를 새로 해제하거나, TOTP 없이 관리자를 새로 추가하지 못한다.
// 이미 TOTP가 없던 관리자는 건드리지 않는다 — 기존 상태 때문에 모든 저장이 막히는 일을 피하기 위해서다.
// 다면평가 그룹별 반영 비율(settings.compGroupWeights)은 있으면 합계 100의 올바른 형식이어야 한다.
// 잘못된 값은 점수 계산에서 조용히 균등 평균으로 바뀌므로, 저장 시점에 거부해 드러내게 한다.
function _assertCompGroupWeights(nextData) {
  const raw = nextData?.settings?.compGroupWeights;
  if (raw === undefined || raw === null) return;
  if (!CompScoring.normalizeWeights(raw)) {
    throw httpError(409, "COMP_GROUP_WEIGHTS_INVALID", "다면평가 반영 비율은 본인·팀 동료·팀 동료 외·상사·구성원 각각 0~100이고 합계가 100%여야 합니다.");
  }
}

function _assertLoginEmailOtpAdminGate(stored, nextData) {
  if (nextData?.settings?.loginEmailOtp?.enabled !== true) return;
  const wasOn = stored?.settings?.loginEmailOtp?.enabled === true;
  const admins = (nextData.employees || []).filter(e => e && e.role === "admin" && e.active !== false);
  const lacking = admins.filter(e => !e.twoFactorEnabled);
  if (!wasOn) {
    if (lacking.length) {
      throw httpError(409, "LOGIN_EMAIL_OTP_ADMIN_TOTP_REQUIRED",
        `이메일 인증 코드 로그인을 켜려면 관리자 전원이 2단계 인증(앱 코드)을 먼저 설정해야 합니다. 설정하지 않은 관리자: ${lacking.map(e => e.name || e.loginId).join(", ")}`);
    }
    return;
  }
  const storedById = new Map((stored?.employees || []).map(e => [String(e.id), e]));
  const newlyLacking = lacking.filter(e => {
    const prev = storedById.get(String(e.id));
    return !prev || prev.twoFactorEnabled;
  });
  if (newlyLacking.length) {
    throw httpError(409, "LOGIN_EMAIL_OTP_ADMIN_TOTP_REQUIRED",
      "이메일 인증 코드 로그인이 켜져 있어서 관리자의 2단계 인증을 해제하거나, 2단계 인증 없이 관리자를 추가할 수 없습니다.");
  }
}
function rejectDemoDataForProduction(data) {
  if (process.env.NODE_ENV !== "production" || process.env.ALLOW_DEMO_DATA === "true") return;
  const demoEmployee = (data?.employees || []).find(_isDemoMarkedEmployee);
  // employees 쪽은 전부 정상(예: 실제 직원 위에 KPI만 데모 배치로 잘못 얹힌 경우)이어도
  // kpiEntries에 source:"demo"가 섞여 있으면 그 자체로 운영에 있어서는 안 되는 데이터다
  // — employees만 검사하면 이 "KPI만 더미" 케이스를 조용히 통과시켜버린다.
  const demoKpi = (data?.kpiEntries || []).find(k => k?.source === "demo");
  if (demoEmployee || demoKpi) {
    throw httpError(403, "DEMO_DATA_FORBIDDEN", "운영 환경에는 더미 데이터를 저장할 수 없습니다.");
  }
}

// 파일 모드의 최초 관리자 생성은 전체 state를 받는 /save가 아니라, 별도의 1회성
// bootstrap endpoint만 사용한다. 빈/손상 볼륨에서 외부 첫 요청자가 임의 admin과 전사
// 설정을 주입할 수 있었던 anonymous /save 예외를 제거한다.
const bootstrapLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, code: "BOOTSTRAP_RATE_LIMITED", message: "초기화 시도가 너무 많습니다." },
});
function _validBootstrapSecret(req) {
  const expected = Buffer.from(process.env.BOOTSTRAP_SECRET || "", "utf8");
  const actual = Buffer.from(req.get("X-Bootstrap-Secret") || "", "utf8");
  return expected.length > 0 && actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
}
function _validBootstrapAdmin({ loginId, name, pw }) {
  return /^[A-Za-z0-9._-]{3,64}$/.test(String(loginId || "")) &&
    String(name || "").trim().length >= 1 && String(name).trim().length <= 100 &&
    Buffer.byteLength(String(pw || ""), "utf8") >= 12 && Buffer.byteLength(String(pw || ""), "utf8") <= 128;
}
app.post("/api/bootstrap/admin", bootstrapLimiter, async (req, res) => {
  if (!USE_JSON_FILE) return res.status(404).json({ ok: false, code: "BOOTSTRAP_NOT_SUPPORTED" });
  if (!process.env.BOOTSTRAP_SECRET) {
    return res.status(503).json({ ok: false, code: "BOOTSTRAP_UNAVAILABLE", message: "BOOTSTRAP_SECRET이 설정되지 않았습니다." });
  }
  if (!_validBootstrapSecret(req)) {
    return res.status(401).json({ ok: false, code: "BOOTSTRAP_UNAUTHORIZED", message: "초기화 권한이 없습니다." });
  }
  const { loginId, name, pw } = req.body || {};
  if (!_validBootstrapAdmin({ loginId, name, pw })) {
    return res.status(400).json({ ok: false, code: "INVALID_BOOTSTRAP_INPUT", message: "초기 관리자 정보를 확인하세요." });
  }
  try {
    await _withSaveLock(async () => {
      if (!(await _employeesEmpty())) throw httpError(409, "ALREADY_INITIALIZED", "이미 초기화되었습니다.");
      const now = new Date().toISOString();
      const id = `admin_${crypto.randomUUID()}`;
      const state = await loadData(null);
      state.employees = [{
        id, loginId: String(loginId), name: String(name).trim(), empNo: "A001", role: "admin", active: true,
        pw: await hashPlaintextPw(String(pw)), authVersion: 0,
        dept: "", team: "", birth: "", gender: "", hire: now.slice(0, 10), retireDate: "", retireReason: "",
        jobGroup: "", rank: "", rankYear: 0, salary: 0, edu: "", eduSchool: "", totalCareer: 0,
        position: "", email: "", phone: "", address: "", customFields: {}, careers: [], hrHistory: [], gradeResults: {},
        createdAt: now, updatedAt: now,
      }];
      state.kpiEntries = Array.isArray(state.kpiEntries) ? state.kpiEntries : [];
      await _persistDataLocked(state, "bootstrap", null, { role: "admin", empId: id });
    });
    res.status(201).json({ ok: true });
  } catch (e) {
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: status < 500 ? e.message : "초기화하지 못했습니다." });
  }
});

app.post("/save", async (req, res) => {
  // 전체 상태를 받는 /save에는 예외를 두지 않는다. 빈 파일 모드의 최초 관리자는
  // BOOTSTRAP_SECRET을 요구하는 전용 /api/bootstrap/admin으로만 생성한다.
  if (!requireAuth(req, res)) return;
  const companyId = req.auth?.companyId || null;
  const body = req.body;
  if (!body || typeof body !== "object")
    return res.status(400).json({ ok: false, message: "잘못된 데이터" });

  // getFullState() sends { _version, _action, data: { employees, kpiEntries, ... } }
  // Unwrap nested .data if present so persistData sees a flat structure
  const clientData = body.data
    ? { ...body.data, _version: body._version, _user: body._user, _singletonRevisions: body._singletonRevisions || body.data._singletonRevisions, _changedSingletonKeys: body._changedSingletonKeys, _recordCasVersion: body._recordCasVersion }
    : body;
  // 새 웹 클라이언트는 변경 키 목록을 항상 전송한다. 목록이 없는 레거시 백업/연동은
  // 기존 동작을 유지해 즉시 단절시키지 않고, 목록이 있는 요청에는 strict CAS를 강제한다.
  clientData._enforceSingletonCas = Array.isArray(clientData._changedSingletonKeys);

  try {
    const { savedState, visibleSavedState, merged, duplicateLoginIds, rejectedRecords, singletonRevisions, recordRevisions } = await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
      let finalData = clientData;
      let merged    = false;
      let serverData;
      const getServerData = async () => (serverData ??= await loadData(companyId));
      // Keep the unfiltered user intent.  Feature/menu gates and record-CAS may
      // legitimately turn individual fields back to their server values, but a
      // long-service payout must never leave only its HR-history half accepted.
      const longServiceBundleIntent = structuredClone(
        createLongServiceBundleIntent(await getServerData(), clientData)
      );

      // 새 웹 클라이언트는 레코드마다 서버가 발급한 _rev를 다시 보낸다. 수정 시점의
      // revision과 현재 서버 revision이 다르면 updatedAt이 더 최신이어도 덮어쓰지 않는다.
      // 레거시 백업/연동은 _recordCasVersion을 보내지 않으므로 기존 병합 계약을 유지한다.
      const intendedChanges = [];
      if (Number(clientData._recordCasVersion) === 1) {
        _applyRecordCas(await getServerData(), clientData, req.auth?.companyFeatures, intendedChanges);
      }

      // Re-checked *inside* the lock so a request that arrived while another
      // save was in flight sees the version that request just committed,
      // instead of a stale snapshot taken before either had run.
      // Was `< _dataVersion` only, which trusted the client-supplied _version to decide
      // whether a full-overwrite is safe. A client (even a non-admin one) sending a
      // _version larger than the server's current value skipped smartMerge entirely and
      // fell straight through to a full overwrite — in JSON-file mode that meant any
      // collection field simply omitted from the request body (kpiEntries, approvalDocs,
      // expenseClaims, ...) was silently deleted server-side (see _persistDataLocked).
      // Merging whenever the versions merely differ (not just when client is behind)
      // closes that gap; the client is always supposed to know the exact current
      // version it started editing from, so anything other than an exact match is
      // treated as "possibly stale/incomplete, merge to be safe."
      if (clientData._version !== undefined && clientData._version !== _getVersion(companyId)) {
        finalData = smartMerge(await getServerData(), clientData);
        merged    = true;
      }

      if (!_isPrivilegedStateWriter(req.auth)) {
        finalData = preserveServerOwnedStateForNonAdmin(finalData, await getServerData(), req.auth);
        finalData._changedSingletonKeys = [];
      }

      // changedBy는 원래부터 클라이언트가 보낸 문자열을 그대로 신뢰하는 필드였다(req.auth
      // 기반이 아님 — 기존 설계, 이번 작업 범위 밖). 다만 이 저장이 마스터 impersonation
      // 토큰(actingAsMaster가 실린 토큰, POST /master/companies/:id/impersonate 참고)으로
      // 이뤄졌다면, 클라이언트가 보낸 _user 값이 "관리자"처럼 평범해 보여도 employee_history/
      // kpi_history에는 실제로 마스터가 대신 쓴 것임을 남겨야 한다(계획 문서: impersonation으로
      // 이뤄진 쓰기 작업도 감사 대상). master_audit_log가 impersonate 발급 자체는 이미 기록하므로,
      // 여기서는 그 토큰으로 실제 어떤 저장이 일어났는지를 기존 변경이력에 얹기만 한다.
      const identity = `auth:${req.auth.loginId || req.auth.empId}`;
      const changedBy = req.auth?.actingAsMaster
        ? `master:${req.auth.actingAsMaster} as ${identity}`
        : identity;
      // persist하기 바로 직전에 게이트 — smartMerge()가 이미 끝난 뒤(finalData)라서,
      // 클라이언트가 직접 보낸 요청과 병합을 거친 요청 양쪽 모두 동일하게 걸린다.
      rejectDemoDataForProduction(finalData);
      _assertLoginEmailOtpAdminGate(await getServerData(), finalData);
      _assertCompGroupWeights(finalData);
      // 회사가 꺼둔 모듈의 컬렉션은 이 요청에 실려왔어도 저장하지 않는다(admin 포함 예외
      // 없음 — _revertDisabledFeatureFields 정의부 주석 참고). smartMerge/
      // preserveServerOwnedStateForNonAdmin 이후, _persistDataLocked 진입 직전에 적용해
      // 그 함수 내부의 세밀한 필드별 로직과 겹치지 않게 한다.
      finalData = _revertDisabledFeatureFields(finalData, req.auth?.companyFeatures);
      const before = await getServerData();
      const revisionPre = takePreImage(before, finalData, REVISION_TRACKED_FIELDS);
      const { duplicateLoginIds, rejectedRecords } = await _persistDataLocked(finalData, changedBy, companyId, req.auth || null, null,
        after => {
          // Runs before the JSON snapshot is published and before PostgreSQL
          // COMMIT, so throwing here rolls the whole linked workflow back.
          assertLongServiceBundleIntegrity(longServiceBundleIntent, after);
          return _prepareSaveEffects(companyId, before, after, revisionPre, changedBy, req.auth);
        });
      const savedState = await loadData(companyId);
      // /data와 같은 두 단계 필터를 /save의 병합 응답에도 적용한다. 그렇지 않으면
      // menuPerms로 숨긴 원장이 충돌/부분거부 시 mergedData에서 다시 노출된다.
      const visibleSavedState = filterDataForMenuPermissions(filterDataForRole(stripPwField(savedState), req.auth), req.auth?.menuPerms);
      // 명시적으로 거부 보고되지 않았는데 사용자가 바꾼 값이 저장본과 다르면(필드 단위 되돌림 등)
      // 침묵 대신 사유와 함께 알린다. 이미 보고된 레코드는 건너뛴다.
      const alreadyReported = new Set(rejectedRecords.map(r => `${r.field}\u0000${r.id}`));
      const finalIndex = new Map();
      const finalLookup = (field, id) => {
        if (!finalIndex.has(field)) finalIndex.set(field, new Map((visibleSavedState[field] || []).filter(r => r && r.id != null).map(r => [String(r.id), r])));
        return finalIndex.get(field).get(String(id));
      };
      const kpiSettings = savedState.settings;
      for (const silent of findSilentRejections(intendedChanges, finalLookup, alreadyReported, {
        notSavedReason: item => item.moduleDisabled ? "MODULE_DISABLED" : _silentNotSavedReason(item.field),
        partialReason: (item, finalRecord, keys) => _silentPartialReason(item, finalRecord, keys, kpiSettings),
      })) rejectedRecords.push(silent);
      return {
        savedState, visibleSavedState, merged, duplicateLoginIds, rejectedRecords,
        singletonRevisions: savedState._singletonRevisions || {},
        // 필터링 전 전체 revision map은 숨겨진 레코드 id의 존재를 노출할 수 있으므로
        // 현재 역할이 GET /data에서 볼 수 있는 레코드에 한해서만 반환한다.
        recordRevisions: _collectRecordRevisions(visibleSavedState),
      };
    }));

    const meta = {
      empCount:  (savedState.employees  || []).length,
      kpiCount:  (savedState.kpiEntries || []).length,
      lastSaved: _getLastSaved(companyId),
    };
    broadcastSSE("data_updated", { version: _getVersion(companyId), meta }, req.query.clientId, companyId);
    res.json({
      ok: true, version: _getVersion(companyId), merged, partial: rejectedRecords.length > 0,
      singletonRevisions,
      recordRevisions,
      mergedData: merged || rejectedRecords.length ? visibleSavedState : undefined,
      meta,
      warnings: duplicateLoginIds?.length || rejectedRecords.length ? { duplicateLoginIds, rejectedRecords } : undefined,
    });
  } catch (e) {
    // rejectDemoDataForProduction() 등 httpError()로 만든 오류는 e.status/e.code를
    // 갖고 있어 그 상태코드로 응답한다(예: 403 DEMO_DATA_FORBIDDEN) — 그 외의 예외는
    // 기존과 동일하게 500으로 처리한다(e.code가 없으면 JSON.stringify가 그 필드를
    // 조용히 생략하므로 기존 호출부의 응답 형태에 영향 없음).
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: _safeErrMsg(e), details: e.details });
  }
});

// 인재육성 계획의 제출/승인/반려는 전체 상태 저장(/save)에 맡기지 않는다. 전체 상태
// 저장만 쓰면 오래된 탭이 현재 status를 모른 채 덮어쓸 수 있고, 클라이언트의 역할 분기
// 또한 우회 가능하다. 이 전용 경로가 잠금 안에서 최신 레코드·조직 범위·허용 상태전이를
// 다시 검사하고 한 번에 저장한다.
app.post("/api/talent-dev/plans/:id/transition", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "talent-dev")) return;
  const companyId = req.auth?.companyId || null;
  const planId = String(req.params.id);
  const action = String(req.body?.action || "");
  const expectedUpdatedAt = req.body?.expectedUpdatedAt;
  const comment = String(req.body?.comment || "").trim().slice(0, 2000);
  if (!expectedUpdatedAt) {
    return res.status(428).json({ ok: false, code: "TD_REVISION_REQUIRED", message: "최신 계획서 정보가 필요합니다." });
  }
  if (!new Set(["submit", "approve", "reject"]).has(action)) {
    return res.status(400).json({ ok: false, code: "TD_INVALID_ACTION", message: "지원하지 않는 상태 변경입니다." });
  }
  try {
    const plan = await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
      const state = await loadData(companyId);
      const plans = Array.isArray(state.talentDevPlans) ? state.talentDevPlans : [];
      const index = plans.findIndex(p => String(p?.id) === planId);
      if (index < 0) throw httpError(404, "TD_PLAN_NOT_FOUND", "계획서를 찾을 수 없습니다.");
      const current = plans[index];
      if (String(current.updatedAt || "") !== String(expectedUpdatedAt)) {
        throw httpError(409, "TD_PLAN_CONFLICT", "다른 사용자가 먼저 처리했습니다.", { plan: current });
      }
      const actorEmp = (state.employees || []).find(e => String(e?.id) === String(req.auth.empId));
      const targetEmp = (state.employees || []).find(e => String(e?.id) === String(current.empId));
      if (!actorEmp || !targetEmp) throw httpError(403, "TD_SCOPE_FORBIDDEN", "처리할 수 없는 대상입니다.");
      const isAdmin = req.auth.role === "admin";
      const sameTeam = actorEmp.dept === targetEmp.dept && actorEmp.team === targetEmp.team;
      const sameDept = actorEmp.dept === targetEmp.dept;
      // 같은 밀리초 안에 연속 처리돼도 revision이 반드시 전진하도록 보장한다.
      const now = new Date(Math.max(Date.now(), (Date.parse(current.updatedAt || "") || 0) + 1)).toISOString();
      const next = { ...current, updatedAt: now };

      if (action === "submit") {
        if (current.status !== "draft") throw httpError(409, "TD_INVALID_TRANSITION", "초안 상태에서만 제출할 수 있습니다.", { plan: current });
        if (!isAdmin && String(req.auth.empId) !== String(current.empId)) throw httpError(403, "TD_SCOPE_FORBIDDEN", "본인의 계획서만 제출할 수 있습니다.");
        next.status = "submitted";
        next.submittedAt = now;
      } else if (action === "approve") {
        if (current.status === "submitted") {
          if (!isAdmin && !(req.auth.role === "leader" && sameTeam)) throw httpError(403, "TD_SCOPE_FORBIDDEN", "같은 팀의 팀장만 1차 승인할 수 있습니다.");
          next.status = "leader_approved";
          next.leaderComment = comment;
          next.leaderApprovedAt = now;
          next.leaderApprovedBy = actorEmp.name;
        } else if (current.status === "leader_approved") {
          if (!isAdmin && !(req.auth.role === "director" && sameDept)) throw httpError(403, "TD_SCOPE_FORBIDDEN", "같은 사업부의 사업부장만 최종 승인할 수 있습니다.");
          if (!comment) throw httpError(400, "TD_COMMENT_REQUIRED", "사업부장 Comment를 입력하세요.");
          next.status = "director_approved";
          next.directorComment = comment;
          next.directorApprovedAt = now;
          next.directorApprovedBy = actorEmp.name;
        } else {
          throw httpError(409, "TD_INVALID_TRANSITION", "현재 상태에서는 승인할 수 없습니다.", { plan: current });
        }
      } else {
        const canRejectSubmitted = current.status === "submitted" && (isAdmin || (req.auth.role === "leader" && sameTeam));
        const canRejectLeader = current.status === "leader_approved" && (isAdmin || (req.auth.role === "director" && sameDept));
        if (!canRejectSubmitted && !canRejectLeader) {
          if (!["submitted", "leader_approved"].includes(current.status)) throw httpError(409, "TD_INVALID_TRANSITION", "현재 상태에서는 반려할 수 없습니다.", { plan: current });
          throw httpError(403, "TD_SCOPE_FORBIDDEN", "이 계획서를 반려할 권한이 없습니다.");
        }
        if (!comment) throw httpError(400, "TD_COMMENT_REQUIRED", "반려 사유를 입력하세요.");
        next.status = "draft";
        next.rejectedReason = comment;
        next.rejectedAt = now;
        next.rejectedBy = actorEmp.name;
      }

      plans[index] = next;
      state.talentDevPlans = plans;
      const changedBy = `auth:${req.auth.loginId || req.auth.empId}`;
      await _persistDataLocked(state, changedBy, companyId, { ...req.auth, _talentTransition: true });
      return next;
    }));
    broadcastSSE("data_updated", { version: _getVersion(companyId) }, req.query.clientId, companyId);
    res.json({ ok: true, plan, version: _getVersion(companyId) });
  } catch (e) {
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: _safeErrMsg(e), ...(e.details || {}) });
  }
});

// 증원 요청 화면에는 대상 포지션 선택에 필요한 최소 정보만 제공한다. 전체 포지션
// 원장(재직자 배정 등)은 관리자 전용으로 유지하고, 팀장/사업부장은 자기 조직 범위의
// 활성 포지션만 조회할 수 있게 해 정보 노출과 임의 조직 증원 요청을 함께 막는다.
app.get("/api/workforce/positions/picker", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requireRole(req, res, ["admin", "leader", "director"])) return;
  if (!requirePage(req, res, "position-requests")) return;
  try {
    const companyId = req.auth?.companyId || null;
    const state = await loadData(companyId);
    const actor = (state.employees || []).find(e => String(e?.id) === String(req.auth.empId));
    if (!actor) return res.status(403).json({ ok: false, code: "POSITION_REQUEST_SCOPE_FORBIDDEN", message: "처리할 수 없는 사용자입니다." });
    const positions = (Array.isArray(state.workforcePositions) ? state.workforcePositions : [])
      .filter(p => p && p.status === "active")
      .filter(p => req.auth.role === "admin"
        || (req.auth.role === "director" && String(p.dept || "") === String(actor.dept || ""))
        || (req.auth.role === "leader" && String(p.dept || "") === String(actor.dept || "") && String(p.team || "") === String(actor.team || "")))
      .map(p => ({
        id: p.id,
        code: p.code,
        title: p.title,
        dept: p.dept,
        team: p.team || "",
        positionType: p.positionType || "regular",
        targetHeadcount: Number(p.targetHeadcount) || 0,
      }));
    res.json({ ok: true, positions });
  } catch (e) {
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// 확정 사업계획의 판관비 항목을 정원 요청용 최소 정보로 변환한다. 예산 원본을 요청
// 레코드에 복제하지 않고 planId+항목 지문만 저장하므로, 승인 시점에는 항상 최신 계획과
// 이미 승인된 요청을 다시 합산한다. 그 결과 두 관리자가 동시에 승인해도 회사별 저장
// 잠금 안에서 뒤 요청은 앞 요청의 사용액을 보고 초과 승인이 차단된다.
function _positionBudgetItemKey(plan, item, index) {
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    planId: String(plan?.id || ""), index,
    name: String(item?.name || ""), detail: String(item?.detail || ""),
    category: String(item?.category || ""), accountType: String(item?.accountType || ""),
    expenseAccount: String(item?.expenseAccount || ""), dept: String(item?.dept || ""),
    team: String(item?.team || ""), costDept: String(item?.costDept || ""),
    baseAmount: Number(item?.baseAmount) || 0,
  })).digest("hex").slice(0, 24);
  return `${index}:${fingerprint}`;
}

function _positionBudgetCatalog(state, budgetData, actorEmp, auth) {
  const requests = Array.isArray(state?.positionRequests) ? state.positionRequests : [];
  const plans = Array.isArray(budgetData?.businessPlans) ? budgetData.businessPlans : [];
  const isAdmin = auth?.role === "admin";
  const visible = [];
  for (const plan of plans) {
    if (!plan || plan.status !== "finalConfirmed") continue;
    const planDept = String(plan.dept || "");
    const planTeam = String(plan.team || "");
    if (!isAdmin) {
      const sameDept = planDept && planDept === String(actorEmp?.dept || "");
      const sameTeam = sameDept && planTeam === String(actorEmp?.team || "");
      if ((auth?.role === "director" && !sameDept) || (auth?.role === "leader" && !sameTeam)) continue;
    }
    const items = Array.isArray(plan.assumptions?.sgaItems) ? plan.assumptions.sgaItems : [];
    items.forEach((item, index) => {
      const budgetAmount = Number(item?.baseAmount) || 0;
      if (budgetAmount <= 0) return;
      const itemKey = _positionBudgetItemKey(plan, item, index);
      const linked = requests.filter(r => String(r?.businessPlanId || "") === String(plan.id) && String(r?.budgetItemKey || "") === itemKey);
      const committedAmount = linked.filter(r => r.status === "approved").reduce((sum, r) => sum + (Number(r.estimatedAnnualCost) || 0), 0);
      const pendingAmount = linked.filter(r => r.status === "submitted").reduce((sum, r) => sum + (Number(r.estimatedAnnualCost) || 0), 0);
      visible.push({
        businessPlanId: String(plan.id), budgetItemKey: itemKey,
        planName: String(plan.name || ""), baseYear: Number(plan.baseYear),
        dept: planDept, team: planTeam,
        itemName: String(item?.name || ""), detail: String(item?.detail || ""),
        category: String(item?.category || ""), accountType: String(item?.accountType || ""),
        expenseAccount: String(item?.expenseAccount || ""),
        budgetAmount, committedAmount, pendingAmount,
        remainingAmount: budgetAmount - committedAmount,
      });
    });
  }
  return visible;
}

app.get("/api/workforce/position-budget-items/picker", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requireRole(req, res, ["admin", "leader", "director"])) return;
  if (!requirePage(req, res, "position-requests")) return;
  try {
    const companyId = req.auth?.companyId || null;
    const state = await loadData(companyId);
    const actorEmp = (state.employees || []).find(e => String(e?.id) === String(req.auth.empId));
    if (!actorEmp) return res.status(403).json({ ok: false, code: "POSITION_REQUEST_SCOPE_FORBIDDEN", message: "처리할 수 없는 사용자입니다." });
    const budgetData = await budgetRouterFactory.readBudget(companyId);
    res.json({ ok: true, items: _positionBudgetCatalog(state, budgetData, actorEmp, req.auth) });
  } catch (e) {
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// 포지션 신설·증원 요청은 전체 상태 저장으로 상태를 바꾸지 않는다. 제출/승인/반려와
// 승인 시 실제 정원 반영을 같은 회사 잠금 안에서 처리해 이중 승인과 정원 중복 증가를 막는다.
app.post("/api/workforce/position-requests/:id/transition", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "position-requests")) return;
  const companyId = req.auth?.companyId || null;
  const requestId = String(req.params.id || "");
  const action = String(req.body?.action || "");
  const expectedUpdatedAt = String(req.body?.expectedUpdatedAt || "");
  const comment = String(req.body?.comment || "").trim().slice(0, 2000);
  const budgetReference = String(req.body?.budgetReference || "").trim().slice(0, 120);
  const budgetConfirmed = req.body?.budgetConfirmed === true;
  if (!expectedUpdatedAt) return res.status(428).json({ ok: false, code: "POSITION_REQUEST_REVISION_REQUIRED", message: "최신 요청 정보가 필요합니다." });
  if (!new Set(["submit", "approve", "reject"]).has(action)) return res.status(400).json({ ok: false, code: "POSITION_REQUEST_INVALID_ACTION", message: "지원하지 않는 상태 변경입니다." });

  try {
    const result = await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
      const state = await loadData(companyId);
      const requests = Array.isArray(state.positionRequests) ? state.positionRequests : [];
      const positions = Array.isArray(state.workforcePositions) ? state.workforcePositions : [];
      const index = requests.findIndex(r => String(r?.id) === requestId);
      if (index < 0) throw httpError(404, "POSITION_REQUEST_NOT_FOUND", "포지션 요청을 찾을 수 없습니다.");
      const current = requests[index];
      if (String(current.updatedAt || "") !== expectedUpdatedAt) throw httpError(409, "POSITION_REQUEST_CONFLICT", "다른 사용자가 먼저 처리했습니다.", { request: current });
      const actorEmp = (state.employees || []).find(e => String(e?.id) === String(req.auth.empId));
      if (!actorEmp) throw httpError(403, "POSITION_REQUEST_SCOPE_FORBIDDEN", "처리할 수 없는 사용자입니다.");
      const isAdmin = req.auth.role === "admin";
      const isOwner = String(current.requestedBy) === String(req.auth.empId);
      const now = new Date(Math.max(Date.now(), (Date.parse(current.updatedAt || "") || 0) + 1)).toISOString();
      const next = { ...current, updatedAt: now };
      let affectedPosition = null;

      if (action === "submit") {
        if (current.status !== "draft") throw httpError(409, "POSITION_REQUEST_INVALID_TRANSITION", "초안 상태에서만 제출할 수 있습니다.", { request: current });
        if (!isAdmin && (!isOwner || !["leader", "director"].includes(req.auth.role))) throw httpError(403, "POSITION_REQUEST_SCOPE_FORBIDDEN", "본인이 작성한 요청만 제출할 수 있습니다.");
        if (!_validateFieldValues("positionRequests", current)) throw httpError(400, "POSITION_REQUEST_INVALID", "요청 필수값과 예산 정보를 확인하세요.");
        if (!current.businessPlanId || !current.budgetItemKey) {
          throw httpError(400, "POSITION_REQUEST_BUDGET_LINK_REQUIRED", "최종확정된 사업계획 예산 항목을 선택하세요.");
        }
        // 화면의 선택 목록만 조직 범위로 줄여서는 API 직접 호출로 타 조직 코드/ID를
        // 주입할 수 있다. 제출 시점에도 요청 조직과 대상 포지션을 인증된 요청자 조직으로
        // 다시 검증한다(팀장=동일 부서·팀, 사업부장=동일 부서).
        if (!isAdmin) {
          const sameDept = String(current.dept || "") === String(actorEmp.dept || "");
          const sameTeam = sameDept && String(current.team || "") === String(actorEmp.team || "");
          if ((req.auth.role === "leader" && !sameTeam) || (req.auth.role === "director" && !sameDept)) {
            throw httpError(403, "POSITION_REQUEST_ORG_FORBIDDEN", "본인 조직의 정원만 요청할 수 있습니다.");
          }
        }
        if (current.requestType === "increase") {
          const target = positions.find(p => String(p?.id) === String(current.existingPositionId));
          if (!target || target.status !== "active") throw httpError(409, "POSITION_REQUEST_POSITION_UNAVAILABLE", "증원 대상 포지션이 없거나 비활성 상태입니다.");
          const targetSameDept = String(target.dept || "") === String(actorEmp.dept || "");
          const targetSameTeam = targetSameDept && String(target.team || "") === String(actorEmp.team || "");
          if (!isAdmin && ((req.auth.role === "leader" && !targetSameTeam) || (req.auth.role === "director" && !targetSameDept))) {
            throw httpError(403, "POSITION_REQUEST_ORG_FORBIDDEN", "본인 조직의 포지션만 증원 요청할 수 있습니다.");
          }
          if (String(current.title || "") !== String(target.title || "") || String(current.dept || "") !== String(target.dept || "") || String(current.team || "") !== String(target.team || "")) {
            throw httpError(409, "POSITION_REQUEST_POSITION_MISMATCH", "증원 대상 포지션 정보가 최신 원장과 일치하지 않습니다.");
          }
        }
        const budgetData = await budgetRouterFactory.readBudget(companyId);
        const budgetItem = _positionBudgetCatalog(state, budgetData, actorEmp, req.auth)
          .find(x => x.businessPlanId === String(current.businessPlanId) && x.budgetItemKey === String(current.budgetItemKey));
        if (!budgetItem) throw httpError(409, "POSITION_REQUEST_BUDGET_UNAVAILABLE", "선택한 예산 항목이 없거나 최종확정 상태가 아닙니다. 예산 항목을 다시 선택하세요.");
        const effectiveYear = Number(String(current.effectiveDate || "").slice(0, 4));
        if (!Number.isInteger(effectiveYear) || effectiveYear !== budgetItem.baseYear) {
          throw httpError(409, "POSITION_REQUEST_BUDGET_YEAR_MISMATCH", "적용 희망일과 사업계획 기준연도가 일치해야 합니다.", { budgetItem });
        }
        if (Number(current.estimatedAnnualCost) > budgetItem.remainingAmount) {
          throw httpError(409, "POSITION_REQUEST_BUDGET_EXCEEDED", "예상 연간 인건비가 현재 잔여 예산을 초과합니다.", { budgetItem });
        }
        next.budgetPlanName = budgetItem.planName;
        next.budgetPlanYear = budgetItem.baseYear;
        next.budgetItemName = budgetItem.itemName;
        next.budgetAmountSnapshot = budgetItem.budgetAmount;
        next.budgetRemainingAtSubmit = budgetItem.remainingAmount;
        next.status = "submitted";
        next.submittedAt = now;
        delete next.rejectedReason;
        delete next.rejectedAt;
        delete next.rejectedBy;
      } else if (action === "approve") {
        if (!isAdmin) throw httpError(403, "POSITION_REQUEST_SCOPE_FORBIDDEN", "관리자만 포지션 요청을 승인할 수 있습니다.");
        if (current.status !== "submitted") throw httpError(409, "POSITION_REQUEST_INVALID_TRANSITION", "제출된 요청만 승인할 수 있습니다.", { request: current });
        if (!budgetConfirmed || !budgetReference) throw httpError(400, "POSITION_REQUEST_BUDGET_REQUIRED", "예산 확인 여부와 예산 근거를 입력하세요.");
        const budgetData = await budgetRouterFactory.readBudget(companyId);
        const budgetItem = _positionBudgetCatalog(state, budgetData, actorEmp, req.auth)
          .find(x => x.businessPlanId === String(current.businessPlanId) && x.budgetItemKey === String(current.budgetItemKey));
        if (!budgetItem) throw httpError(409, "POSITION_REQUEST_BUDGET_UNAVAILABLE", "연결된 예산 항목이 없거나 더 이상 최종확정 상태가 아닙니다.");
        if (Number(current.estimatedAnnualCost) > budgetItem.remainingAmount) {
          throw httpError(409, "POSITION_REQUEST_BUDGET_EXCEEDED", "다른 승인으로 잔여 예산이 부족해졌습니다. 최신 예산을 확인하세요.", { budgetItem });
        }
        if (current.requestType === "new") {
          if (positions.some(p => String(p?.code || "").toLocaleLowerCase() === String(current.positionCode || "").toLocaleLowerCase())) {
            throw httpError(409, "POSITION_REQUEST_CODE_CONFLICT", "이미 사용 중인 포지션 코드입니다.");
          }
          affectedPosition = {
            id: `position-from-${current.id}`,
            code: current.positionCode,
            title: current.title,
            dept: current.dept,
            team: current.team || "",
            targetHeadcount: Number(current.headcount),
            incumbentIds: [],
            positionType: current.positionType || "regular",
            status: "active",
            effectiveDate: current.effectiveDate || now.slice(0, 10),
            note: `포지션 요청 ${current.id} 승인 · ${current.justification}`.slice(0, 500),
            sourceRequestId: current.id,
            createdAt: now,
            updatedAt: now,
          };
          positions.push(affectedPosition);
        } else {
          const pIndex = positions.findIndex(p => String(p?.id) === String(current.existingPositionId));
          if (pIndex < 0 || positions[pIndex].status !== "active") throw httpError(409, "POSITION_REQUEST_POSITION_UNAVAILABLE", "증원 대상 포지션이 없거나 비활성 상태입니다.");
          const nextTarget = Number(positions[pIndex].targetHeadcount) + Number(current.headcount);
          if (!Number.isInteger(nextTarget) || nextTarget > 1000) throw httpError(409, "POSITION_REQUEST_CAPACITY_INVALID", "승인 후 정원이 허용 범위를 초과합니다.");
          affectedPosition = { ...positions[pIndex], targetHeadcount: nextTarget, updatedAt: now, lastSourceRequestId: current.id };
          positions[pIndex] = affectedPosition;
        }
        next.status = "approved";
        next.approvedAt = now;
        next.approvedBy = String(req.auth.empId);
        next.approvedByName = actorEmp.name;
        next.approvalComment = comment;
        next.budgetConfirmed = true;
        next.budgetReference = budgetReference;
        next.budgetPlanName = budgetItem.planName;
        next.budgetPlanYear = budgetItem.baseYear;
        next.budgetItemName = budgetItem.itemName;
        next.budgetAmountSnapshot = budgetItem.budgetAmount;
        next.budgetCommittedBefore = budgetItem.committedAmount;
        next.budgetRemainingAfter = budgetItem.remainingAmount - Number(current.estimatedAnnualCost);
        next.affectedPositionId = affectedPosition.id;
      } else {
        if (!isAdmin) throw httpError(403, "POSITION_REQUEST_SCOPE_FORBIDDEN", "관리자만 포지션 요청을 반려할 수 있습니다.");
        if (current.status !== "submitted") throw httpError(409, "POSITION_REQUEST_INVALID_TRANSITION", "제출된 요청만 반려할 수 있습니다.", { request: current });
        if (!comment) throw httpError(400, "POSITION_REQUEST_COMMENT_REQUIRED", "반려 사유를 입력하세요.");
        next.status = "draft";
        next.rejectedReason = comment;
        next.rejectedAt = now;
        next.rejectedBy = actorEmp.name;
      }

      requests[index] = next;
      state.positionRequests = requests;
      state.workforcePositions = positions;
      await _persistDataLocked(state, `auth:${req.auth.loginId || req.auth.empId}`, companyId, { ...req.auth, _positionRequestTransition: true });
      return { request: next, position: affectedPosition };
    }));
    broadcastSSE("data_updated", { version: _getVersion(companyId) }, req.query.clientId, companyId);
    res.json({ ok: true, ...result, version: _getVersion(companyId) });
  } catch (e) {
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: _safeErrMsg(e), ...(e.details || {}) });
  }
});

// EventSource는 Authorization 헤더를 붙일 수 없으므로, 일반 API 토큰 대신 짧은 수명·SSE
// 전용 ticket만 URL에 허용한다. ticket이 프록시 로그 등에 남아도 다른 API에 재사용할 수 없다.
app.post("/events/token", (req, res) => {
  if (!requireAuth(req, res)) return;
  res.json({ ok: true, token: signToken({ ...req.auth, scope: "sse" }, 5 * 60) });
});

// GET /events — SSE
app.get("/events", async (req, res) => {
  // 브라우저 내장 EventSource는 커스텀 헤더(Authorization)를 붙일 수 없어 다른 라우트처럼
  // requireAuth를 그대로 쓸 수 없다 — 그래서 인증 자체가 아예 없었고, 로그인하지 않은
  // 상태로도 실시간 이벤트(잠금 상태에 포함된 편집자 이름, 접속/이탈 이벤트의 사용자명 등)를
  // 그대로 구독할 수 있었다. SSE에서 흔히 쓰는 방식대로 토큰을 쿼리스트링으로 전달받아
  // authenticate 미들웨어와 동일한 verifyToken()으로 검증한다.
  const ticketAuth = verifyToken(req.query.token);
  const auth = req.auth || (ticketAuth && ticketAuth.scope === "sse" ? ticketAuth : null);
  if (!auth) return res.status(401).json({ ok: false, message: "로그인이 필요합니다." });
  const employee = await _fetchCurrentEmployeeForAuth(auth);
  const authStillValid = await _employeeAuthStillValid(auth, employee);
  if (authStillValid === undefined) return _authStateUnavailable(res);
  if (!authStillValid) return res.status(401).json({ ok: false, message: "로그인이 필요합니다." });
  // companies.status enforcement(작업1) — 전역 authenticate() 미들웨어는 Authorization
  // 헤더가 있는 요청에만 적용되는데, 이 라우트는 EventSource의 제약 때문에 쿼리스트링
  // 티켓(scope:"sse")으로 그 미들웨어를 완전히 비껴간다(위 주석 참고) — 그래서 세션 철회는
  // 이 라우트가 직접 재구현했지만(바로 위 두 줄) companyStatus 재확인은 빠져 있었다. 그
  // 결과 회사가 정지된 뒤에도 이미 발급된 5분짜리 티켓이 유효한 동안은 실시간 이벤트
  // (잠금 보유자·접속자 이름 등 메타데이터, 실제 데이터는 아님)를 계속 받을 수 있었다
  // (작업6 재점검에서 실측 확인) — "즉시 무효화"라는 설계 의도와 어긋나 동일하게 맞춘다.
  if (auth.companyId && !auth.actingAsMaster) {
    let companyStatus;
    try { companyStatus = await _getCompanyStatus(auth.companyId); }
    catch { return _companyStatusUnavailable(res); }
    if (companyStatus === "suspended") {
      return res.status(403).json({ ok: false, code: "COMPANY_SUSPENDED", message: "이 회사는 현재 서비스가 일시 정지되었습니다. 관리자에게 문의하세요." });
    }
  }
  const companyId = auth.companyId || null;
  const clientId = req.query.clientId || `client_${Date.now()}`;
  // 접속자 표시명은 클라이언트 쿼리스트링이 아니라 인증된 토큰/서버 저장 직원명에서만 만든다.
  // 그렇지 않으면 로그인한 사용자가 /events?user=대표이사처럼 URL만 바꿔 온라인·잠금 알림에
  // 다른 사람으로 표시될 수 있다. 권한 우회는 아니지만 협업/감사 UI의 신뢰성을 해친다.
  const user     = _authenticatedDisplayName(auth, employee);

  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();

  // companyId는 항상 _scopeKey()로 정규화해 저장한다 — broadcastSSE/온라인 카운트가 같은
  // 정규화된 값끼리 비교하므로(JSON 모드는 전부 _GLOBAL_SCOPE로 수렴) 그래야 일치한다.
  _sseClients[clientId] = { res, user, companyId: _scopeKey(companyId), connectedAt: new Date().toISOString() };
  res.write(`event: connected\ndata: ${JSON.stringify({ clientId, version: _getVersion(companyId) })}\n\n`);
  // 다른 회사의 잠금 키가 섞여 들어오지 않도록 이 회사 소유분만(접두어를 벗겨) 전송한다.
  res.write(`event: locks_update\ndata: ${JSON.stringify(_locksForCompany(companyId))}\n\n`);
  broadcastSSE("user_online", { clientId, user, action: "join" }, clientId, companyId);

  const heartbeat = setInterval(() => {
    try { res.write(":heartbeat\n\n"); } catch { clearInterval(heartbeat); }
  }, 20000);

  req.on("close", () => {
    clearInterval(heartbeat);
    delete _sseClients[clientId];
    broadcastSSE("user_online", { clientId, user, action: "leave" }, null, companyId);
  });
});

// GET /online
app.get("/online", (req, res) => {
  if (!requireAuth(req, res)) return;
  const companyId = _scopeKey(req.auth.companyId || null);
  const users = Object.entries(_sseClients)
    .filter(([, c]) => c.companyId === companyId)
    .map(([cid, c]) => ({ clientId: cid, user: c.user, connectedAt: c.connectedAt }));
  res.json({ ok: true, users });
});

// POST /lock
app.post("/lock", (req, res) => {
  if (!requireAuth(req, res)) return;
  const companyId = req.auth.companyId || null;
  const { key, userId, targetLabel, ttlMs = 30 * 60 * 1000 } = req.body;
  if (!key || !userId)
    return res.status(400).json({ ok: false, message: "key, userId 필요" });
  // 잠금 키를 회사별로 완전히 분리한다 — 접두어 없이는 이론상 두 회사가 같은 키(예: "emp:123",
  // employee id는 전역 유일이라 실제로는 충돌하지 않지만 방어적으로) 로 서로의 잠금을
  // 덮어쓰거나 뺏을 수 있었다.
  const fullKey = `${_scopeKey(companyId)}:${key}`;
  const ownerKey = req.auth.actorKey || _authenticatedActorKey(req.auth);
  const clientId = String(userId);

  const ex = _locks[fullKey];
  if (ex && (ex.ownerKey !== ownerKey || ex.userId !== clientId) && Date.now() < ex.expiresAt)
    return res.json({ ok: false, lock: ex });

  // userId는 프론트의 탭별 clientId라 기존 UI 호환을 위해 유지하되, 실제 소유권 판단은
  // 인증된 계정에서 만든 ownerKey로 한다. userName은 body를 신뢰하지 않고 서버가 확인한
  // 직원명/로그인ID만 사용해 "대표이사" 등 표시명 위조를 막는다.
  _locks[fullKey] = {
    userId: clientId,
    ownerKey,
    userName: req.auth.displayName || _authenticatedDisplayName(req.auth),
    targetLabel,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + ttlMs,
  };
  broadcastSSE("locks_update", _locksForCompany(companyId), null, companyId);
  res.json({ ok: true, lock: _locks[fullKey] });
});

// POST /unlock
app.post("/unlock", (req, res) => {
  if (!requireAuth(req, res)) return;
  const companyId = req.auth.companyId || null;
  const { key, userId, force } = req.body;
  if (!key) return res.status(400).json({ ok: false });
  const fullKey = `${_scopeKey(companyId)}:${key}`;
  const ex = _locks[fullKey];
  // force:true는 아직 만료되지 않은(30분 이내) 남의 잠금을 강제로 뺏는 것이므로, 이미
  // 만료된 잠금(프론트가 "비활성 잠금"으로 판단해 일반 사용자에게도 버튼을 보여주는
  // 경우) 또는 admin에게만 허용한다. 그 외에는 예전에는 인증만 있으면 누구든 force로
  // 남의 진행 중인 편집 잠금을 강제로 풀 수 있었다.
  const isExpired = !ex || Date.now() >= ex.expiresAt;
  if (force && !isExpired && (!req.auth || req.auth.role !== "admin")) {
    return res.status(403).json({ ok: false, message: "관리자만 잠금을 강제 해제할 수 있습니다." });
  }
  const ownerKey = req.auth.actorKey || _authenticatedActorKey(req.auth);
  const clientId = userId != null ? String(userId) : "";
  const ownsLock = ex && ex.ownerKey
    ? ex.ownerKey === ownerKey && ex.userId === clientId
    : ex && ex.userId === clientId; // 배포 직전 메모리에 남은 구형 lock 호환
  if (ex && (ownsLock || force)) {
    delete _locks[fullKey];
    broadcastSSE("locks_update", _locksForCompany(companyId), null, companyId);
  }
  res.json({ ok: true });
});

// POST /log
// 클라이언트 조작 이력(누가 언제 무엇을 했는지)을 activity_log에 한 줄 남긴다.
// 다른 142개 라우트 핸들러와 달리 try/catch가 없어, addActivityLog() 내부의
// pool.query()가 던지면(DB 순단 등) 이 요청이 응답 없이 멈춰버리는 것을 다른
// 라우트들과 통일해 방지한다(Express 4는 async 핸들러의 미처리 reject를 자동으로
// 못 잡아 그대로 두면 hang된다 — 이 프로젝트에서 여러 번 재발한 버그 클래스).
//
// 이 라우트는 "실제로 일어난 사건을 서버가 확인"하지 않고 클라이언트가 보낸 action
// 문자열을 거의 그대로 믿는다(제어문자·형식만 검증) — 즉 인증된 사용자라면 누구나
// 자기 신원으로 "role_changed"/"menu_perm_changed" 같은 위조 감사기록을 남길 수
// 있었다. D1(권한변경로그) 기능이 보장하려던 감사 신뢰성을 무너뜨리는 구멍이라,
// 이 3개 권한류 action은 실제로 그 변경을 일으킬 수 있는 유일한 화면(권한
// 관리·직원 수정의 역할 변경)이 전부 관리자 전용이라는 사실에 맞춰 admin만
// 자가보고할 수 있도록 제한한다(그 외 action — 본인 KPI 제출·본인 PII 열람 등 —
// 은 "자신에 대한 사실 주장"이라 위조해도 보안 영향이 없어 그대로 둠).
const _PRIVILEGED_LOG_ACTIONS = new Set(["role_changed", "menu_perm_changed", "menu_perm_group_applied"]);
app.post("/log", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!req.body) return res.status(400).json({ ok: false });
  try {
    const employee = await _fetchCurrentEmployeeForAuth(req.auth);
    if (employee === undefined) return res.status(503).json({ ok: false, code: "AUTH_STATE_UNAVAILABLE", message: "로그인 상태를 확인할 수 없습니다." });
    if (req.auth.empId != null && !employee) return res.status(401).json({ ok: false, message: "로그인이 필요합니다." });
    // 감사 로그의 주체는 요청 본문(userName/userId)이 아니라 검증된 토큰과 현재 직원
    // 레코드로 확정한다. action/target/detail도 제어문자와 과도한 길이를 제거해 로그 화면
    // 변조·저장공간 남용을 막는다.
    const clean = (value, max) => String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
    const action = clean(req.body.action, 80);
    const target = clean(req.body.target, 120);
    if (!action || !/^[\p{L}\p{N}_.:\- ]+$/u.test(action))
      return res.status(400).json({ ok: false, message: "활동 유형이 올바르지 않습니다." });
    if (_PRIVILEGED_LOG_ACTIONS.has(action) && req.auth.role !== "admin")
      return res.status(403).json({ ok: false, message: "이 활동 유형은 관리자만 기록할 수 있습니다." });
    await addActivityLog({
      userId: _authenticatedActorKey(req.auth),
      userName: _authenticatedDisplayName(req.auth, employee),
      action,
      target,
      targetId: clean(req.body.targetId, 120),
      detail: clean(req.body.detail, 500),
      time: new Date().toISOString(),
    }, req.auth.companyId || null);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /activity
app.get("/activity", async (req, res) => {
  // "activity-log" 페이지는 PAGE_ROLES상 admin 전용인데 requireAuth만 있어 member 토큰으로도
  // 자유텍스트 target/detail이 담긴 활동 로그를 조회할 수 있었다(실측 확인).
  if (!requireAdmin(req, res)) return;
  const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 300, MAX_ACTIVITY_LOGS));
  if (USE_JSON_FILE) {
    return res.json({ ok: true, logs: _fileActivityLog.slice(0, limit) });
  }
  // 이전에는 _activityLog(process 메모리, 회사 구분 없는 단일 배열)를 그대로 반환해,
  // 회사 A의 관리자가 회사 B의 활동 로그(자유텍스트 target/detail 포함)를 함께 볼 수 있었다
  // — DB 영속성 감사 도중 함께 발견한 별도의 크로스테넌트 유출. DB에서 이 회사(레거시
  // company_id NULL 데이터 포함) 것만 조회한다.
  const companyId = req.auth.companyId || null;
  try {
    const { rows } = await pool.query(
      "SELECT data FROM activity_log WHERE (company_id = $1 OR ($1 IS NULL AND company_id IS NULL)) ORDER BY created_at DESC LIMIT $2",
      [companyId, limit]
    );
    return res.json({ ok: true, logs: rows.map(r => r.data) });
  } catch (e) {
    return res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// ── 외부 연동 웹훅(서버사이드 디스패치) ────────────────────────────────────────
// "연동 설정"(integrations, admin 전용 화면)이 등록하는 Slack/카카오워크 등 웹훅 URL은
// 비밀값(Slack Incoming Webhook URL은 경로 자체에 토큰이 박혀있어, 그 URL을 아는 사람은
// 누구나 영구히 그 채널에 직접 게시할 수 있다)인데, 2026-09-09에 도입된 "결재 상신/완료·
// 휴가신청/공지등록 시 자동 발송" 기능이 브라우저에서 직접 그 URL로 fetch하는 구조라
// integrationSettings 전체(webhooks[].url 포함)가 GET /data 응답에 실려 있어야만
// 작동했다 — filterDataForRole()이 다른 모든 비밀값(복지포인트·연봉 등)은 role별로
// 가리는데 이 필드만 가린 적이 없어, 로그인만 되어 있으면 어떤 role이든 그대로 URL을
// 읽어갈 수 있었다(실측 확인된 완전한 비밀값 노출 — 2026-09-25 주간점검에서 "서버사이드
// 발송으로 아키텍처 변경 필요"로 두 차례 명시적으로 미뤄졌던 항목).
// 디스패치 자체를 서버로 옮겨 해결한다 — 클라이언트는 이벤트id+문구만 보내고, 실제 webhook
// URL은 이 라우트 안에서만(서버가 loadData()로 직접 읽어) 쓰인다. 이제 non-admin의
// GET /data 응답에서는 webhooks 배열 자체를 제거하므로(filterDataForRole 참고) 그 URL을
// 알 방법이 구조적으로 사라진다. 부수적으로, 브라우저의 no-cors fetch는 응답을 전혀 읽을
// 수 없어 성공/실패를 영원히 구분 못 했던 기존 한계도 서버 쪽 fetch는 실제 HTTP 상태를
// 읽을 수 있어 함께 해소된다.
//
// 이 이전(브라우저가 직접 fetch)에는 admin이 webhook.url에 악의적인 내부 주소를 넣어도
// "피해자"가 각 직원의 브라우저(그 직원 PC가 속한 네트워크)뿐이었는데, 디스패치를 서버로
// 옮기면서 그 요청의 발신지가 이 앱이 실제로 떠 있는 호스팅 인프라 자체로 바뀐다 — 이제는
// admin(또는 탈취된 admin 계정)이 webhook URL을 클라우드 메타데이터 엔드포인트(예:
// 169.254.169.254)나 127.0.0.1의 내부 포트로 설정하면 우리 서버 프로세스가 그 내부
// 자원에 직접 요청을 보내게 된다(SSRF) — 이건 이 변경이 새로 만들어낸, 그래서 반드시
// 함께 막아야 하는 위험이다. 디스패치 직전에 각 webhook의 호스트를 실제로 DNS 조회해(도메인이
// 내부 IP로 리다이렉트/리바인딩되는 경우까지 포함) loopback·사설대역·링크로컬(클라우드
// 메타데이터 포함)이면 그 건만 조용히 건너뛴다(요청 전체를 막지 않음 — 같은 이벤트에 걸린
// 다른 정상 webhook은 그대로 발송).
function _isPrivateOrLoopbackIp(ip) {
  if (net.isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true; // 파싱 실패는 안전 쪽으로
    const [a, b] = parts;
    if (a === 127) return true;                       // loopback
    if (a === 10) return true;                         // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true;   // RFC1918
    if (a === 192 && b === 168) return true;            // RFC1918
    if (a === 169 && b === 254) return true;            // link-local(클라우드 메타데이터 169.254.169.254 포함)
    if (a === 0) return true;                           // 0.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true;   // CGNAT
    if (a === 192 && b === 0) return true;                // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true; // 벤치마크용 비공개 범위
    if (a >= 224) return true;                            // 멀티캐스트·예약 주소
    return false;
  }
  if (net.isIP(ip) === 6) {
    const low = ip.toLowerCase();
    // 공개 글로벌 유니캐스트(2000::/3)만 허용한다. ::ffff:c0a8:1처럼 16진수로
    // 표현된 IPv4 매핑 주소와 ::, fc00::/7, fe80::/10도 일괄 차단한다.
    const firstHextet = Number.parseInt(low.split(":", 1)[0], 16);
    return !Number.isInteger(firstHextet) || firstHextet < 0x2000 || firstHextet >= 0x4000;
  }
  return true; // IP도 아니면(파싱 실패) 안전 쪽으로 차단
}
// 테스트(e2e/API 테스트)는 이 가드가 지금 막으려는 대상(127.0.0.1의 mock 수신 서버)을
// 실제 디스패치 검증에 그대로 써야 하므로, 명시적으로 켠 경우에만(기본은 항상 가드 적용)
// 이 검사를 건너뛴다 — BOOTSTRAP_SECRET/ALLOW_DEMO_DATA와 동일하게 opt-in 환경변수로,
// 운영 배포는 이 값을 설정하지 않는 한 항상 보호된 상태로 시작한다.
const _ALLOW_LOCAL_WEBHOOK_TARGETS = process.env.NODE_ENV === "test" &&
  String(process.env.ALLOW_LOCAL_WEBHOOK_TARGETS || "").toLowerCase() === "true";
async function _resolveSafeWebhookTarget(urlString) {
  let u;
  try { u = new URL(urlString); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (_ALLOW_LOCAL_WEBHOOK_TARGETS) return { url: u, address: null };
  const hostname = u.hostname.replace(/^\[|\]$/g, ""); // IPv6 literal의 [] 벗기기
  if (net.isIP(hostname)) return _isPrivateOrLoopbackIp(hostname) ? false : { url: u, address: null };
  try {
    const addrs = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (!addrs.length) return false;
    if (!addrs.every(a => !_isPrivateOrLoopbackIp(a.address))) return false;
    // 검사 후 HTTP 클라이언트가 DNS를 다시 조회하면 리바인딩으로 다른 IP에 연결될 수 있다.
    // 실제 연결을 검사한 주소 중 하나에 고정하되 Host/SNI/인증서는 원래 호스트명으로 유지한다.
    return { url: u, address: addrs[0] };
  } catch {
    return false; // DNS 조회 실패는 안전 쪽으로 차단(요청 자체를 보내지 않음)
  }
}
function _postWebhookPinned(target, text) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ text });
    const options = {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      timeout: 5000,
    };
    if (target.address) {
      options.lookup = (_hostname, _options, callback) =>
        callback(null, target.address.address, target.address.family);
    }
    // http(s).request는 3xx를 자동으로 따라가지 않는다. 따라서 검증하지 않은
    // Location(사설 IP/메타데이터 엔드포인트 등)에 두 번째 요청을 보내지 않는다.
    const transport = target.url.protocol === "https:" ? https : http;
    const request = transport.request(target.url, options, response => {
      response.resume();
      resolve(response.statusCode || 0);
    });
    request.on("timeout", () => request.destroy(new Error("웹훅 연결 시간 초과")));
    request.on("error", reject);
    request.end(body);
  });
}
const INTEGRATION_EVENT_LABELS = {
  approval_request: "결재 요청 발생",
  approval_complete: "결재 완료/반려",
  leave_request: "휴가/근태 신청",
  notice_post: "공지사항 등록",
};
const _ATTENDANCE_TEMPLATE_IDS = new Set([
  "tpl-vacation", "tpl-halfday", "tpl-early", "tpl-sick", "tpl-funeral", "tpl-parental",
  "tpl-training", "tpl-biztrip", "tpl-flex", "tpl-holiday-work", "tpl-overtime", "tpl-remote",
]);
function _isRecentWebhookEventTime(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= Date.now() + 60_000 && Date.now() - time <= 24 * 60 * 60 * 1000;
}
function _safeWebhookLabel(value, max = 200) {
  // Slack-style markup/mentions must not be interpreted from a user-entered title.
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "＠");
}
function _webhookEventFromStoredRecord(data, auth, eventId, recordId) {
  const actorId = String(auth?.empId ?? "");
  if (!actorId || !recordId || recordId.length > 128) return null;
  if (eventId === "notice_post") {
    const post = (data.boardPosts || []).find(p => String(p?.id) === recordId);
    if (!post || post.categoryId !== "notice" || String(post.authorId) !== actorId) return null;
    if (!_isRecentWebhookEventTime(post.createdAt)) return null;
    return { key: `${eventId}:${recordId}`, text: `[공지사항] ${_safeWebhookLabel(post.title)}` };
  }
  const doc = (data.approvalDocs || []).find(d => String(d?.id) === recordId);
  if (!doc) return null;
  const title = _safeWebhookLabel(doc.title);
  if (eventId === "approval_request" || eventId === "leave_request") {
    if (String(doc.authorId) !== actorId || !["in_progress", "approved", "rejected"].includes(doc.status)) return null;
    if (!_isRecentWebhookEventTime(doc.createdAt)) return null;
    if (eventId === "leave_request") {
      const custom = (data.approvalTemplates || []).find(t => t?.id === doc.templateId);
      if (!_ATTENDANCE_TEMPLATE_IDS.has(doc.templateId) && custom?.category !== "attendance") return null;
    }
    const author = (data.employees || []).find(e => String(e?.id) === actorId);
    const label = eventId === "leave_request" ? "휴가/근태 신청" : "결재 상신";
    return { key: `${eventId}:${recordId}`, text: `[${label}] ${title} (신청자: ${_safeWebhookLabel(author?.name, 80)})` };
  }
  if (eventId === "approval_complete") {
    const deciders = Array.isArray(doc.approvers) ? doc.approvers : [];
    const decisive = doc.status === "rejected" ? deciders.find(a => a?.status === "rejected") : deciders.at(-1);
    if (!["approved", "rejected"].includes(doc.status) || String(decisive?.empId) !== actorId ||
        decisive?.status !== (doc.status === "rejected" ? "rejected" : "approved")) return null;
    if (!_isRecentWebhookEventTime(doc.updatedAt || doc.approvedAt)) return null;
    return { key: `${eventId}:${recordId}:${doc.status}`, text: `[결재 ${doc.status === "approved" ? "완료" : "반려"}] ${title} — ${doc.status === "approved" ? "최종 승인" : "반려"}되었습니다.` };
  }
  return null;
}
// Only accepted new records/state transitions generate notifications. A full
// state echo, restore, import of old records or a rejected write is not an event.
function _prepareSaveEffects(companyId, before, after, revisionPre, changedBy, actor, notify = true) {
  const events = [];
  const candidates = [];
  if (notify && actor?.empId != null) {
    const oldPosts = new Set((before.boardPosts || []).map(r => String(r.id)));
    for (const post of after.boardPosts || []) if (!oldPosts.has(String(post.id))) candidates.push(["notice_post", String(post.id)]);
    const oldDocs = new Map((before.approvalDocs || []).map(r => [String(r.id), r]));
    for (const doc of after.approvalDocs || []) {
      const old = oldDocs.get(String(doc.id));
      if ((!old || old.status === "draft") && doc.status === "in_progress") {
        candidates.push(["approval_request", String(doc.id)], ["leave_request", String(doc.id)]);
      }
      if (old && ["in_progress", "pending"].includes(old.status) && ["approved", "rejected"].includes(doc.status)) {
        candidates.push(["approval_complete", String(doc.id)]);
      }
    }
    for (const [eventId, recordId] of candidates) {
      const page = _webhookEventPage(eventId);
      if (!_menuPermsAllow(page, actor) || actor.companyFeatures?.[eventId === "notice_post" ? "comm" : "approval"] === false) continue;
      const source = _webhookEventFromStoredRecord(after, actor, eventId, recordId);
      if (!source) continue;
      for (const wh of after.integrationSettings?.webhooks || []) {
        if (!wh || wh.active === false || !Array.isArray(wh.events) || !wh.events.includes(eventId)) continue;
        events.push({ eventId, eventLabel: INTEGRATION_EVENT_LABELS[eventId], dedupeKey: source.key,
          webhookId: String(wh.id ?? wh.name), webhookName: wh.name, text: source.text,
          actorId: String(actor.empId), recordId });
      }
    }
  }
  return { id: crypto.randomUUID(), companyId: companyId || null, changedBy,
    events, revisions: diffRevisions(revisionPre, after).map(r => ({ ...r, revisionId: `rev-${crypto.randomUUID()}`, changedAt: new Date().toISOString() })) };
}
function _webhookEventPage(eventId) {
  return eventId === "notice_post" ? "board-notice" : eventId === "approval_complete" ? "approval-inbox" : "approval-draft";
}
async function _storeSaveEffects(effects, db = pool) {
  for (const event of effects.events) await _outboxEnqueue(effects.companyId, event, db, true);
  await _revisionAdd(effects.companyId, effects.revisions, effects.changedBy, db);
}
// JSON has no multi-file transaction. Commit a private journal with the business
// file, then replay it idempotently into sidecars. Clear it only after both writes.
// A crash before/after either sidecar write is recoverable on the next poll/read.
async function _drainSaveEffects() {
  if (!USE_JSON_FILE) return;
  await _withSaveLock(async () => {
    for (const effects of [...(_fileStore._pendingSaveEffects || [])]) {
      await _storeSaveEffects(effects);
      const next = { ..._fileStore, _pendingSaveEffects: _fileStore._pendingSaveEffects.filter(x => x.id !== effects.id) };
      await _atomicWriteFile(JSON_FILE, JSON.stringify(next, null, 2));
      _fileStore = next;
    }
  });
}
// ── 웹훅 발송 대기함(outbox) ────────────────────────────────────────────────
// 알림을 "보내기 전에" 먼저 영속 저장하고, 실패하면 지연을 늘려가며 서버가 재시도한다.
// (예전: 브라우저 메모리 대기열 + 1회 시도 + 실패해도 48시간 중복방지 선점 → 알림 영구 유실.)
// 중복 방지는 (회사, 이벤트 키, 웹훅) 단위의 UNIQUE로 처리하므로 재시도가 중복 발송이 되지 않는다.
const WEBHOOK_OUTBOX_FILE = JSON_FILE.replace(/\.json$/, "-webhook-outbox.json");
const WEBHOOK_RETRY_DELAYS = retryDelays(process.env.WEBHOOK_RETRY_DELAYS_MS);
const WEBHOOK_OUTBOX_POLL_MS = Math.max(200, Number(process.env.WEBHOOK_OUTBOX_POLL_MS) || 30_000);
const WEBHOOK_SENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WEBHOOK_DEAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let _fileOutbox = null;
let _outboxChain = Promise.resolve();
function _withOutboxLock(fn) { // JSON 파일 모드의 read-modify-write 직렬화
  const run = _outboxChain.then(fn, fn);
  _outboxChain = run.catch(() => {});
  return run;
}
function _loadFileOutbox() {
  if (_fileOutbox) return;
  let loaded = { entries: [] };
  if (fs.existsSync(WEBHOOK_OUTBOX_FILE)) {
    const d = _readExistingJsonFileOrFail(WEBHOOK_OUTBOX_FILE, "웹훅 발송 대기함");
    if (!Array.isArray(d?.entries)) throw new Error("웹훅 발송 대기함 형식이 올바르지 않습니다.");
    loaded = { entries: d.entries };
  }
  _fileOutbox = loaded;
}
function _saveFileOutbox() { _atomicWriteFileSync(WEBHOOK_OUTBOX_FILE, JSON.stringify(_fileOutbox)); }
function _outboxFromRow(r) {
  return { id: r.id, companyId: r.company_id || null, eventId: r.event_id, eventLabel: r.event_label || "", dedupeKey: r.dedupe_key,
    webhookId: r.webhook_id, webhookName: r.webhook_name || "", text: r.text, status: r.status, attempts: r.attempts, claimToken: r.claim_token || null,
    actorId: r.actor_id || null, recordId: r.record_id || null,
    nextAttemptAt: new Date(r.next_attempt_at).toISOString(), lastError: r.last_error || "",
    createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
    sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null };
}
// 접수: 이미 같은 (이벤트 키, 웹훅) 건이 있으면 null(중복). 접수 직후에는 'sending' 임대(lease)로 두어
// 호출자가 바로 보내는 동안 백그라운드 워커가 같은 건을 가로채지 않게 한다.
async function _outboxEnqueue(companyId, e, db = pool, pending = false) {
  const now = Date.now();
  const entry = { id: `whob-${crypto.randomUUID()}`, companyId: companyId || null, eventId: e.eventId, eventLabel: e.eventLabel || "",
    dedupeKey: e.dedupeKey, webhookId: String(e.webhookId), webhookName: String(e.webhookName || "").slice(0, 100), text: e.text,
    actorId: e.actorId || null, recordId: e.recordId || null,
    status: pending ? "pending" : "sending", attempts: 0, claimToken: pending ? null : crypto.randomUUID(), nextAttemptAt: new Date(now + (pending ? 0 : SENDING_LEASE_MS)).toISOString(), lastError: "",
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), sentAt: null };
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const scope = _scopeKey(companyId);
      if (_fileOutbox.entries.some(x => _scopeKey(x.companyId) === scope && x.dedupeKey === entry.dedupeKey && x.webhookId === entry.webhookId)) return null;
      const previous = _fileOutbox.entries;
      _fileOutbox.entries = [...previous, entry];
      try { _saveFileOutbox(); } catch (err) { _fileOutbox.entries = previous; throw err; }
      return { ...entry };
    });
  }
  const { rows } = await db.query(
    `INSERT INTO webhook_outbox (id,company_id,event_id,event_label,dedupe_key,webhook_id,webhook_name,text,status,attempts,next_attempt_at,claim_token,actor_id,record_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$11,0,$9,$10,$12,$13)
     ON CONFLICT (COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), dedupe_key, webhook_id) DO NOTHING RETURNING *`,
    [entry.id, entry.companyId, entry.eventId, entry.eventLabel, entry.dedupeKey, entry.webhookId, entry.webhookName, entry.text, entry.nextAttemptAt, entry.claimToken, entry.status, entry.actorId, entry.recordId]);
  return rows[0] ? _outboxFromRow(rows[0]) : null;
}
// 기한이 지난 건('pending' 또는 임대가 만료된 'sending')을 가져가며 임대를 갱신한다(다중 인스턴스 안전).
async function _outboxClaimNewEvent(companyId, dedupeKey, webhookId) {
  const claimToken = crypto.randomUUID();
  const lease = new Date(Date.now() + SENDING_LEASE_MS).toISOString();
  if (USE_JSON_FILE) return _withOutboxLock(() => {
    _loadFileOutbox();
    const row = _fileOutbox.entries.find(x => _scopeKey(x.companyId) === _scopeKey(companyId) &&
      x.dedupeKey === dedupeKey && x.webhookId === webhookId && x.status === "pending" && x.attempts === 0);
    if (!row) return null;
    Object.assign(row, { status: "sending", claimToken, nextAttemptAt: lease });
    _saveFileOutbox();
    return { ...row };
  });
  const { rows } = await pool.query(`UPDATE webhook_outbox SET status='sending', claim_token=$4, next_attempt_at=$5, updated_at=NOW()
    WHERE company_id IS NOT DISTINCT FROM $1 AND dedupe_key=$2 AND webhook_id=$3 AND status='pending' AND attempts=0 RETURNING *`,
    [companyId || null, dedupeKey, webhookId, claimToken, lease]);
  return rows[0] ? _outboxFromRow(rows[0]) : null;
}
async function _outboxClaimDue(limit) {
  const lease = new Date(Date.now() + SENDING_LEASE_MS * 2).toISOString();
  const claimToken = crypto.randomUUID();
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const now = Date.now();
      const due = _fileOutbox.entries.filter(x => (x.status === "pending" || x.status === "sending") && Date.parse(x.nextAttemptAt) <= now).slice(0, limit);
      for (const x of due) { x.status = "sending"; x.claimToken = claimToken; x.nextAttemptAt = lease; x.updatedAt = new Date(now).toISOString(); }
      if (due.length) _saveFileOutbox();
      return due.map(x => ({ ...x }));
    });
  }
  const { rows } = await pool.query(
    `UPDATE webhook_outbox SET status='sending', next_attempt_at=$2, claim_token=$3, updated_at=NOW()
      WHERE id IN (SELECT id FROM webhook_outbox WHERE status IN ('pending','sending') AND next_attempt_at<=NOW()
                   ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING *`, [limit, lease, claimToken]);
  return rows.map(_outboxFromRow);
}
// Renew only a live claim. Never revive a replaced/expired claim before HTTP I/O.
async function _outboxRenew(entry) {
  if (!entry.claimToken) return false;
  const lease = new Date(Date.now() + SENDING_LEASE_MS).toISOString();
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const row = _fileOutbox.entries.find(x => x.id === entry.id);
      if (!ownsOutboxClaim(row, entry, Date.now())) return false;
      Object.assign(row, { nextAttemptAt: lease, updatedAt: new Date().toISOString() });
      _saveFileOutbox();
      return true;
    });
  }
  const result = await pool.query(
    `UPDATE webhook_outbox SET next_attempt_at=$4, updated_at=NOW()
     WHERE id=$1 AND company_id IS NOT DISTINCT FROM $2 AND claim_token=$3
       AND status='sending' AND next_attempt_at>NOW()`,
    [entry.id, entry.companyId || null, entry.claimToken, lease]);
  return result.rowCount === 1;
}
async function _outboxFinish(entry, outcome, message) {
  if (!entry.claimToken) return null;
  const next = nextOutboxState(entry, outcome, message, Date.now(), WEBHOOK_RETRY_DELAYS);
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const row = _fileOutbox.entries.find(x => x.id === entry.id);
      if (!ownsOutboxClaim(row, entry, Date.now())) return null;
      Object.assign(row, next, { claimToken: null, updatedAt: new Date().toISOString() });
      _saveFileOutbox();
      return next;
    });
  } else {
    const result = await pool.query(
      `UPDATE webhook_outbox SET status=$2, attempts=$3, last_error=$4, next_attempt_at=$5,
       sent_at=COALESCE($6,sent_at), claim_token=NULL, updated_at=NOW()
       WHERE id=$1 AND company_id IS NOT DISTINCT FROM $7 AND claim_token=$8
         AND status='sending' AND next_attempt_at>NOW()`,
      [entry.id, next.status, next.attempts, next.lastError, next.nextAttemptAt, next.sentAt || null, entry.companyId || null, entry.claimToken]);
    if (result.rowCount !== 1) return null;
  }
  return next;
}
async function _outboxList(companyId, limit) {
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const scope = _scopeKey(companyId);
      return _fileOutbox.entries.filter(x => _scopeKey(x.companyId) === scope)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit).map(x => ({ ...x }));
    });
  }
  const { rows } = await pool.query("SELECT * FROM webhook_outbox WHERE company_id IS NOT DISTINCT FROM $1 ORDER BY created_at DESC LIMIT $2", [companyId || null, limit]);
  return rows.map(_outboxFromRow);
}
// 수동 재전송: 중단(dead)·취소(cancelled)·대기 중 건을 즉시 다시 대상으로 만든다.
async function _outboxManualRetry(companyId, id) {
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileOutbox();
      const scope = _scopeKey(companyId);
      const row = _fileOutbox.entries.find(x => x.id === id && _scopeKey(x.companyId) === scope);
      if (!row || row.status === "sent" || row.status === "sending") return null;
      Object.assign(row, { status: "pending", claimToken: null, attempts: 0, nextAttemptAt: new Date().toISOString(), lastError: "", updatedAt: new Date().toISOString() });
      _saveFileOutbox();
      return { ...row };
    });
  }
  const { rows } = await pool.query(
    `UPDATE webhook_outbox SET status='pending', claim_token=NULL, attempts=0, next_attempt_at=NOW(), last_error='', updated_at=NOW()
      WHERE id=$1 AND company_id IS NOT DISTINCT FROM $2 AND status IN ('pending','dead','cancelled') RETURNING *`, [id, companyId || null]);
  return rows[0] ? _outboxFromRow(rows[0]) : null;
}
async function _outboxPrune() {
  const sentBefore = new Date(Date.now() - WEBHOOK_SENT_RETENTION_MS).toISOString();
  const deadBefore = new Date(Date.now() - WEBHOOK_DEAD_RETENTION_MS).toISOString();
  if (USE_JSON_FILE) {
    await _withOutboxLock(() => {
      _loadFileOutbox();
      const before = _fileOutbox.entries.length;
      _fileOutbox.entries = _fileOutbox.entries.filter(x => !(x.status === "sent" && x.updatedAt < sentBefore) && !((x.status === "dead" || x.status === "cancelled") && x.updatedAt < deadBefore));
      if (_fileOutbox.entries.length !== before) _saveFileOutbox();
    });
    return;
  }
  await pool.query("DELETE FROM webhook_outbox WHERE (status='sent' AND updated_at<$1) OR (status IN ('dead','cancelled') AND updated_at<$2)", [sentBefore, deadBefore]);
}
async function _sendIntegrationWebhook(wh, text) {
  const target = await _resolveSafeWebhookTarget(wh.url);
  if (!target) return { webhookName: String(wh.name || "").slice(0, 100), status: "fail", message: "안전하지 않은 전송 대상(내부/루프백 주소)" };
  try {
    const statusCode = await _postWebhookPinned(target, text);
    return { webhookName: String(wh.name || "").slice(0, 100),
      status: statusCode >= 200 && statusCode < 300 ? "success" : "fail", message: `HTTP ${statusCode}` };
  } catch {
    // Transport errors can contain the credential-bearing webhook URL.
    return { webhookName: String(wh.name || "").slice(0, 100), status: "fail", message: "연결 실패 또는 전송 시간 초과" };
  }
}
async function _recordWebhookLogs(companyId, event, logs) {
  if (!logs.length) return [];
  const now = new Date().toISOString();
  const entries = logs.map(l => ({ ...l, id: `webhook-log-${crypto.randomUUID()}`, ts: now, event }));
  try {
    // Persist only new rows. The save merger preserves concurrent log additions.
    await persistData({ integrationLogs: entries }, "system:webhook-dispatch", companyId, { role: "admin", empId: null });
  } catch { console.warn("[webhook-dispatch] 전송 이력 기록 실패"); }
  return entries;
}
// 대기함 한 건을 실제로 보내고 결과를 반영한다. wh가 없거나 비활성/구독 해제된 연동이면 보내지 않고 취소한다.
async function _deliverOutboxEntry(entry, wh) {
  const superseded = { webhookName: entry.webhookName, status: "superseded", message: "작업 소유권이 변경되어 이전 결과를 반영하지 않았습니다." };
  // A queued job has no HTTP authentication middleware. Re-check the company
  // switch here as well, including manual retries and jobs from before shutdown.
  if ((await _getCompanyStatus(entry.companyId)) === "suspended" ||
      (await _getCompanyFeatureMap(entry.companyId))[entry.eventId === "notice_post" ? "comm" : "approval"] === false) {
    if (!await _outboxFinish(entry, "cancelled", "회사 또는 해당 기능이 비활성화되어 보내지 않았습니다.")) return superseded;
    return { webhookName: entry.webhookName, status: "cancelled", message: "회사/기능 비활성" };
  }
  if (!wh || wh.active === false || !Array.isArray(wh.events) || !wh.events.includes(entry.eventId)) {
    if (!await _outboxFinish(entry, "cancelled", "연동이 삭제·비활성화되었거나 이 이벤트 구독이 해제되어 보내지 않았습니다.")) return superseded;
    return { webhookName: entry.webhookName, status: "cancelled", message: "연동 삭제/비활성" };
  }
  const employee = entry.actorId ? await _fetchCurrentEmployeeForAuth({ empId: entry.actorId, companyId: entry.companyId }) : null;
  if (employee === undefined) throw new Error("알림 요청자의 현재 권한을 확인하지 못했습니다.");
  if (!employee || employee.active === false || !_menuPermsAllow(_webhookEventPage(entry.eventId), employee)) {
    if (!await _outboxFinish(entry, "cancelled", "요청자가 없거나 퇴사·메뉴 권한 변경으로 발송 권한이 없습니다.")) return superseded;
    return { webhookName: entry.webhookName, status: "cancelled", message: "요청자 권한 철회 또는 확인 불가" };
  }
  if (!await _outboxRenew(entry)) return superseded;
  const result = await _sendIntegrationWebhook(wh, entry.text);
  const ok = result.status === "success";
  const next = await _outboxFinish(entry, ok ? "sent" : "failed", result.message);
  if (!next) return superseded;
  return { ...result, retryScheduled: !ok && next.status === "pending", gaveUp: !ok && next.status === "dead" };
}
let _outboxWorkerRunning = false;
let _outboxLastPrune = 0;
// ── 예약발령 서버 스케줄러 ───────────────────────────────────────────────────────
// 발령일이 도래한 예약 인사발령(hrHistory applied:false)을 서버가 직접 반영한다. 계산 규칙은
// lib/scheduled-hr.js(클라이언트 _applyDueHRChanges와 같은 규칙 + pendingUpdates 허용 목록).
// 반영은 /save와 같은 저장 잠금 안에서 "읽기→계산→저장"을 한 번에 해 동시 편집을 덮어쓰지 않고,
// 일반 저장 경로(_persistDataLocked)를 그대로 써서 변경 이력·authVersion(세션 철회)·버전이 정상 처리된다.
const HR_SCHEDULER_POLL_MS = Math.max(200, Number(process.env.HR_SCHEDULER_POLL_MS) || 10 * 60_000);
let _hrSchedulerRunning = false;
function _kstToday() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
async function _applyScheduledHrChangesForCompany(companyId) {
  const { computeDueHrChanges } = require("./lib/scheduled-hr");
  return _withSaveLock(() => _withDistributedSaveLock(companyId, async client => {
    const stored = await loadData(companyId, client);
    const nowIso = new Date().toISOString();
    const { employees, applied } = computeDueHrChanges(stored.employees || [], _kstToday(), nowIso);
    if (!applied.length) return 0;
    const actor = { role: "admin", empId: null };
    if (client) {
      await client.query("BEGIN");
      try {
        // Suspension may have committed since this company was selected for the cycle.
        const eligible = await client.query("SELECT id FROM companies WHERE id = $1 AND status <> 'suspended' FOR SHARE", [companyId]);
        if (!eligible.rowCount) {
          await client.query("ROLLBACK");
          return 0;
        }
        await _persistDataLocked({ employees }, "system:scheduled-hr", companyId, actor, client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      _bumpVersion(companyId);
    } else {
      await _persistDataLocked({ employees }, "system:scheduled-hr", companyId, actor);
    }
    broadcastSSE("data_updated", { version: _getVersion(companyId), meta: {} }, null, companyId);
    return applied.length;
  }));
}
async function _runHrScheduler() {
  if (_hrSchedulerRunning) return 0;
  _hrSchedulerRunning = true;
  let total = 0;
  try {
    const companyIds = USE_JSON_FILE ? [null]
      // 예약발령(applied:false)이 있는 직원이 한 명이라도 있는 회사만 대상으로 한다. 이 필터가 없으면
      // 매 주기마다 모든 회사의 전체 데이터를 불러오게 되어 회사 수에 비례해 부담이 커진다.
      : (await pool.query(
          `SELECT c.id FROM companies c
            WHERE c.status <> 'suspended'
              AND EXISTS (SELECT 1 FROM employees e
                           WHERE e.company_id = c.id AND e.is_deleted = FALSE
                             AND e.data->'hrHistory' @> '[{"applied": false}]'::jsonb)`
        )).rows.map(r => r.id);
    for (const companyId of companyIds) {
      try { total += await _applyScheduledHrChangesForCompany(companyId); }
      catch (e) { console.warn("[hr-scheduler] 예약발령 반영 실패:", e.message); }
    }
  } finally { _hrSchedulerRunning = false; }
  return total;
}
// 연차 사용촉진 안내 메일(근로기준법 제61조 통보 기간: 1차 7/1~7/10, 2차 11/1~11/10).
// 회사가 설정(settings.leavePromotionMail.enabled)으로 켠 경우에만, 통보 기간 중 잔여 연차가 남은
// 재직자에게 SMTP로 한 번씩 보낸다. 발송한 사람은 leavePromotionNotices에 기록해 같은 연도·차수에
// 다시 보내지 않는다(보내기 실패 시 기록하지 않아 다음 주기에 재시도). 메일 서버가 없으면 아무것도 하지 않는다.
const LEAVE_PROMOTION_MAX_PER_RUN = 300;
function _leavePromotionToday() {
  // 테스트 전용 날짜 고정(운영 환경에서는 무시한다).
  const forced = process.env.NODE_ENV !== "production" ? process.env.LEAVE_PROMOTION_TEST_DATE : "";
  if (forced && /^\d{4}-\d{2}-\d{2}$/.test(forced)) return forced;
  return _kstToday();
}
function _leavePromotionMailText(t) {
  const round = t.round === 1 ? "1차(7월)" : "2차(11월)";
  const link = process.env.APP_BASE_URL ? `\n\n접속 주소: ${process.env.APP_BASE_URL}` : "";
  return `${t.name || "직원"}님, ${t.year}년도 미사용 연차가 ${t.remain}일 남아 있습니다.\n` +
    `근로기준법 제61조에 따른 연차 사용촉진 ${round} 통보 기간입니다. 시스템의 "연차 관리" 화면에서 ` +
    `사용 계획을 세워 주세요. 미사용 연차는 연말에 소멸될 수 있습니다.${link}\n\n※ 본 메일은 자동 발송되었습니다.`;
}
async function _sendLeavePromotionForCompany(companyId) {
  const { promotionWindow, computeLeavePromotionTargets } = require("./lib/leave-promotion");
  const today = _leavePromotionToday();
  if (!promotionWindow(today)) return 0;
  if (!mailer.getMailConfig().configured) return 0;
  const stored = await loadData(companyId);
  if (stored.settings?.leavePromotionMail?.enabled !== true) return 0;
  const sent = new Set((stored.leavePromotionNotices || []).map(n => n.id));
  const targets = computeLeavePromotionTargets(stored.employees || [], stored.approvalDocs || [], today)
    .filter(t => !sent.has(t.noticeId) && mailer.isValidEmail(t.email))
    .slice(0, LEAVE_PROMOTION_MAX_PER_RUN);
  if (!targets.length) return 0;
  const notices = [];
  let consecutiveFailures = 0;
  for (const t of targets) {
    try {
      const year = t.year;
      await mailer.sendMail({
        to: t.email,
        subject: `[HR 시스템] 연차 사용촉진 ${t.round === 1 ? "1차" : "2차"} 안내 (${year}년 잔여 ${t.remain}일)`,
        text: _leavePromotionMailText(t),
      });
      notices.push({ id: t.noticeId, year, round: t.round, empId: t.empId, remain: t.remain, sentAt: new Date().toISOString() });
      consecutiveFailures = 0;
    } catch (e) {
      consecutiveFailures++;
      console.warn("[leave-promotion] 메일 발송 실패:", e.message);
      // 메일 서버 장애로 보이면(연속 3건 실패) 이번 주기는 중단한다 — 나머지는 다음 주기에 재시도.
      if (consecutiveFailures >= 3) break;
    }
  }
  if (!notices.length) return 0;
  const actor = { role: "admin", empId: null };
  await _withSaveLock(() => _withDistributedSaveLock(companyId, async client => {
    if (client) {
      await client.query("BEGIN");
      try {
        const eligible = await client.query("SELECT id FROM companies WHERE id = $1 AND status <> 'suspended' FOR SHARE", [companyId]);
        if (!eligible.rowCount) { await client.query("ROLLBACK"); return; }
        await _persistDataLocked({ leavePromotionNotices: notices }, "system:leave-promotion", companyId, actor, client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    } else {
      await _persistDataLocked({ leavePromotionNotices: notices }, "system:leave-promotion", companyId, actor);
    }
  }));
  return notices.length;
}
let _leavePromotionRunning = false;
async function _runLeavePromotionNotices() {
  if (_leavePromotionRunning) return 0;
  if (!require("./lib/leave-promotion").promotionWindow(_leavePromotionToday())) return 0;
  _leavePromotionRunning = true;
  let total = 0;
  try {
    const companyIds = USE_JSON_FILE ? [null]
      // 메일 설정을 켠 회사만 대상으로 한다(정지된 회사는 제외). 통보 기간이 아닐 때는 위에서 바로 끝난다.
      : (await pool.query(
          `SELECT c.id FROM companies c
            WHERE c.status <> 'suspended'
              AND EXISTS (SELECT 1 FROM app_singletons s
                           WHERE s.company_id = c.id AND s.key = 'settings'
                             AND s.data->'leavePromotionMail'->>'enabled' = 'true')`
        )).rows.map(r => r.id);
    for (const companyId of companyIds) {
      try { total += await _sendLeavePromotionForCompany(companyId); }
      catch (e) { console.warn("[leave-promotion] 연차 촉진 메일 처리 실패:", e.message); }
    }
  } finally { _leavePromotionRunning = false; }
  return total;
}
async function _processWebhookOutbox() {
  if (_outboxWorkerRunning) return;
  _outboxWorkerRunning = true;
  try {
    await _drainSaveEffects();
    // Claim just before processing: later jobs must not sit in a preclaimed
    // batch while earlier slow HTTP requests consume their leases.
    for (let processed = 0; processed < 20; processed++) {
      const [entry] = await _outboxClaimDue(1);
      if (!entry) break;
      try {
        // Re-read each job's target: a slow earlier send may outlive a settings change.
        const targets = (await loadData(entry.companyId))?.integrationSettings?.webhooks || [];
        const wh = targets.find(w => w && String(w.id ?? w.name) === entry.webhookId);
        const result = await _deliverOutboxEntry(entry, wh);
        if (result.status !== "cancelled" && result.status !== "superseded") {
          await _recordWebhookLogs(entry.companyId, `${entry.eventLabel || entry.eventId} (재시도 ${entry.attempts + 1}회차)`, [result]);
        }
      } catch (e) {
        // 이 건만 다음 주기에 다시 시도되도록 대기 상태로 되돌린다(워커 전체는 계속 진행).
        try { await _outboxFinish(entry, "failed", "내부 오류로 전송하지 못했습니다."); } catch {}
        console.warn("[webhook-outbox] 처리 실패:", _safeErrMsg(e));
      }
    }
    if (Date.now() - _outboxLastPrune > 60 * 60 * 1000) { _outboxLastPrune = Date.now(); await _outboxPrune(); await _revisionPrune(); }
  } catch (e) {
    console.warn("[webhook-outbox] 워커 오류:", _safeErrMsg(e));
  } finally { _outboxWorkerRunning = false; }
}
const webhookTestLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
app.post("/api/integrations/webhooks/test", webhookTestLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "integrations")) return;
  const companyId = req.auth.companyId || null;
  const data = await loadData(companyId);
  const wh = (data.integrationSettings?.webhooks || []).find(w => w && String(w.id) === String(req.body?.webhookId));
  if (!wh) return res.status(404).json({ ok: false, message: "저장된 연동을 찾을 수 없습니다. 설정을 먼저 저장해 주세요." });
  const result = await _sendIntegrationWebhook(wh, `[HR시스템] ${_safeWebhookLabel(wh.name)} 연동 테스트 메시지입니다.`);
  const [log] = await _recordWebhookLogs(companyId, "테스트 전송", [result]);
  res.json({ ok: result.status === "success", delivered: result.status === "success", message: result.message, log });
});
app.post("/api/integrations/webhooks/dispatch", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const eventId = String(req.body?.eventId || "");
  if (!Object.prototype.hasOwnProperty.call(INTEGRATION_EVENT_LABELS, eventId))
    return res.status(400).json({ ok: false, message: "알 수 없는 이벤트입니다." });
  const pageId = eventId === "notice_post" ? "board-notice" : eventId === "approval_complete" ? "approval-inbox" : "approval-draft";
  if (!requireFeature(req, res, eventId === "notice_post" ? "comm" : "approval") || !requirePage(req, res, pageId)) return;
  const recordId = String(req.body?.recordId || "");
  try {
    const companyId = req.auth.companyId || null;
    await _drainSaveEffects();
    const data = await loadData(companyId);
    const source = _webhookEventFromStoredRecord(data, req.auth, eventId, recordId);
    if (!source) return res.status(403).json({ ok: false, code: "WEBHOOK_SOURCE_INVALID", message: "저장된 업무 기록과 발송 권한을 확인할 수 없습니다." });
    const webhooks = Array.isArray(data?.integrationSettings?.webhooks) ? data.integrationSettings.webhooks : [];
    const targets = webhooks.filter(w => w && w.active !== false && Array.isArray(w.events) && w.events.includes(eventId));
    if (!targets.length) return res.json({ ok: true, dispatched: 0 });
    // 웹훅마다 대기함에 먼저 영속 저장(중복이면 건너뜀)한 뒤 바로 한 번 보낸다. 실패한 건은 서버가 재시도한다.
    const queued = [];
    for (const wh of targets) {
      const entry = await _outboxClaimNewEvent(companyId, source.key, String(wh.id ?? wh.name)) ||
        await _outboxEnqueue(companyId, { eventId, eventLabel: INTEGRATION_EVENT_LABELS[eventId], dedupeKey: source.key,
          webhookId: String(wh.id ?? wh.name), webhookName: wh.name, text: source.text, actorId: String(req.auth.empId), recordId });
      if (entry) queued.push({ entry, wh });
    }
    if (!queued.length) return res.json({ ok: true, dispatched: 0, duplicate: true });
    const results = await Promise.allSettled(queued.map(({ entry, wh }) => _deliverOutboxEntry(entry, wh)));
    const logs = results.map(r => (r.status === "fulfilled" ? r.value : { webhookName: "-", status: "fail", message: "dispatch error" }));
    await _recordWebhookLogs(companyId, INTEGRATION_EVENT_LABELS[eventId], logs.filter(l => l.status !== "cancelled" && l.status !== "superseded"));
    res.json({ ok: true, dispatched: logs.filter(l => l.status === "success").length,
      failed: logs.filter(l => l.status === "fail").length, retryScheduled: logs.filter(l => l.retryScheduled).length });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/integrations/webhooks/outbox", async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "integrations")) return;
  try {
    await _drainSaveEffects();
    const entries = await _outboxList(req.auth.companyId || null, 100);
    const summary = { pending: 0, sent: 0, dead: 0, cancelled: 0 };
    for (const x of entries) { const k = x.status === "sending" ? "pending" : x.status; if (k in summary) summary[k]++; }
    res.json({ ok: true, summary, entries: entries.map(x => ({ id: x.id, eventLabel: x.eventLabel, webhookName: x.webhookName, text: x.text,
      status: x.status === "sending" ? "pending" : x.status, attempts: x.attempts, nextAttemptAt: x.nextAttemptAt, lastError: x.lastError, createdAt: x.createdAt, sentAt: x.sentAt })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/integrations/webhooks/outbox/:id/retry", async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "integrations")) return;
  try {
    const entry = await _outboxManualRetry(req.auth.companyId || null, String(req.params.id || ""));
    if (!entry) return res.status(404).json({ ok: false, message: "다시 보낼 수 있는 알림이 없습니다(이미 전송됨, 처리 중이거나 존재하지 않음)." });
    setImmediate(() => { _processWebhookOutbox().catch(() => {}); });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 수정·삭제 이력(복구용) 저장소 ─────────────────────────────────────────────
// 저장이 레코드를 바꾸거나 지울 때 "바뀌기 전" 모습을 보관하고, 관리자가 레코드 단위로 되돌린다.
// 레코드당 최근 KEEP_PER_RECORD건, 180일까지만 유지한다. 비밀번호 해시와 큰 첨부는 보관하지 않는다.
const REVISION_TRACKED_FIELDS = trackedFields(ID_KEYED_LIST_FIELDS);
const REVISION_FILE = JSON_FILE.replace(/\.json$/, "-record-revisions.json");
const REVISION_MAX_FILE_ENTRIES = 5000;
const REVISION_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
let _fileRevisions = null;
function _loadFileRevisions() {
  if (_fileRevisions) return;
  let loaded = { entries: [] };
  if (fs.existsSync(REVISION_FILE)) {
    const d = _readExistingJsonFileOrFail(REVISION_FILE, "수정·삭제 이력");
    if (!Array.isArray(d?.entries)) throw new Error("수정·삭제 이력 형식이 올바르지 않습니다.");
    loaded = { entries: d.entries };
  }
  _fileRevisions = loaded;
}
function _revisionFromRow(r) {
  return { id: r.id, companyId: r.company_id || null, field: r.field, recordId: r.record_id, operation: r.operation, title: r.title || "",
    snapshot: capSnapshot(r.snapshot), changedBy: r.changed_by || "", changedAt: new Date(r.changed_at).toISOString() };
}
async function _revisionAdd(companyId, entries, changedBy, db = pool) {
  if (!entries.length) return;
  const nowIso = new Date().toISOString();
  const rows = entries.map(e => ({ id: e.revisionId || `rev-${crypto.randomUUID()}`, companyId: companyId || null, field: e.field, recordId: e.recordId,
    operation: e.operation, title: e.title, snapshot: capSnapshot(e.snapshot), changedBy: String(changedBy || "").slice(0, 120), changedAt: e.changedAt || nowIso }));
  if (USE_JSON_FILE) {
    await _withOutboxLock(() => { // 직렬화 체인을 재사용(파일 read-modify-write 보호)
      _loadFileRevisions();
      const previous = _fileRevisions.entries;
      const ids = new Set(previous.map(x => x.id));
      _fileRevisions.entries = [...previous, ...rows.filter(x => !ids.has(x.id))];
      const counts = new Map();
      const keep = [];
      for (let i = _fileRevisions.entries.length - 1; i >= 0; i--) { // 최신부터 훑으며 레코드당 상한 적용
        const x = _fileRevisions.entries[i];
        const k = `${_scopeKey(x.companyId)}|${x.field}|${x.recordId}`;
        const n = (counts.get(k) || 0) + 1; counts.set(k, n);
        if (n <= KEEP_PER_RECORD) keep.push(x);
      }
      _fileRevisions.entries = keep.reverse().slice(-REVISION_MAX_FILE_ENTRIES);
      try { _atomicWriteFileSync(REVISION_FILE, JSON.stringify(_fileRevisions)); }
      catch (err) { _fileRevisions.entries = previous; throw err; }
    });
    return;
  }
  for (const r of rows) {
    await db.query(
      `INSERT INTO record_revisions (id,company_id,field,record_id,operation,title,snapshot,changed_by,changed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
      [r.id, r.companyId, r.field, r.recordId, r.operation, r.title, JSON.stringify(r.snapshot), r.changedBy, r.changedAt]);
  }
  // 같은 레코드의 오래된 이력을 상한까지만 남긴다(이번에 추가한 레코드만 정리).
  await db.query(
    `DELETE FROM record_revisions WHERE id IN (
       SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY field, record_id ORDER BY changed_at DESC, id DESC) rn
                       FROM record_revisions WHERE company_id IS NOT DISTINCT FROM $1 AND (field, record_id) IN (SELECT * FROM UNNEST($2::text[], $3::text[]))) x
       WHERE rn > $4)`,
    [companyId || null, rows.map(r => r.field), rows.map(r => r.recordId), KEEP_PER_RECORD]);
}
async function _revisionList(companyId, { field, operation, q, limit }) {
  await _drainSaveEffects();
  const lim = Math.max(1, Math.min(200, Number(limit) || 100));
  const needle = String(q || "").trim().toLowerCase();
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileRevisions();
      const scope = _scopeKey(companyId);
      return _fileRevisions.entries.filter(x => _scopeKey(x.companyId) === scope && (!field || x.field === field) && (!operation || x.operation === operation) &&
        (!needle || String(x.title).toLowerCase().includes(needle) || String(x.recordId).toLowerCase().includes(needle)))
        .sort((a, b) => String(b.changedAt).localeCompare(String(a.changedAt))).slice(0, lim);
    });
  }
  const params = [companyId || null]; const cond = ["company_id IS NOT DISTINCT FROM $1"];
  if (field) { params.push(field); cond.push(`field = $${params.length}`); }
  if (operation) { params.push(operation); cond.push(`operation = $${params.length}`); }
  if (needle) { params.push(`%${needle}%`); cond.push(`(LOWER(title) LIKE $${params.length} OR LOWER(record_id) LIKE $${params.length})`); }
  params.push(lim);
  const { rows } = await pool.query(`SELECT * FROM record_revisions WHERE ${cond.join(" AND ")} ORDER BY changed_at DESC LIMIT $${params.length}`, params);
  return rows.map(_revisionFromRow);
}
async function _revisionGet(companyId, id) {
  await _drainSaveEffects();
  if (USE_JSON_FILE) {
    return _withOutboxLock(() => {
      _loadFileRevisions(); const scope = _scopeKey(companyId);
      const entry = _fileRevisions.entries.find(x => x.id === id && _scopeKey(x.companyId) === scope);
      return entry ? { ...entry, snapshot: capSnapshot(entry.snapshot) } : null;
    });
  }
  const { rows } = await pool.query("SELECT * FROM record_revisions WHERE id=$1 AND company_id IS NOT DISTINCT FROM $2", [id, companyId || null]);
  return rows[0] ? _revisionFromRow(rows[0]) : null;
}
async function _revisionPrune() {
  const before = new Date(Date.now() - REVISION_RETENTION_MS).toISOString();
  if (USE_JSON_FILE) {
    await _withOutboxLock(() => {
      _loadFileRevisions();
      const n = _fileRevisions.entries.length;
      _fileRevisions.entries = _fileRevisions.entries.filter(x => x.changedAt >= before);
      if (_fileRevisions.entries.length !== n) _atomicWriteFileSync(REVISION_FILE, JSON.stringify(_fileRevisions));
    });
    return;
  }
  await pool.query("DELETE FROM record_revisions WHERE changed_at < $1", [before]);
}

// 보관된 한 시점의 레코드를 현재 상태로 되돌린다. 삭제된 레코드는 되살리고, 지금 값은 새 이력으로 남겨 복구도 되돌릴 수 있다.
function _revisionAccessAllowed(field, actor) {
  if (_disabledBlobFields(actor?.companyFeatures).has(field)) return false;
  if (!_menuPermsAllow(_WRITE_GATED_FIELDS[field]?.pageIds, actor)) return false;
  if (["trainingCourses", "trainingEnrollments"].includes(field) && !canManageTraining(actor)) return false;
  return true;
}
function _assertRevisionRestorable(revision, actor) {
  const field = revision.field;
  if (!REVISION_TRACKED_FIELDS.includes(field)) throw httpError(400, "FIELD_NOT_RESTORABLE", "복구할 수 없는 항목입니다.");
  if (!_revisionAccessAllowed(field, actor)) throw httpError(403, "REVISION_ACCESS_DENIED", "이 항목의 업무 권한이 없어 복구할 수 없습니다.");
  if (Array.isArray(revision.snapshot?._truncatedKeys) && revision.snapshot._truncatedKeys.length) {
    throw httpError(409, "REVISION_INCOMPLETE", "큰 본문이나 첨부가 생략된 이력입니다. 자료 유실을 막기 위해 복구하지 않았습니다. 전체 백업을 확인하세요.");
  }
  if ((revision.snapshot?._redactedKeys || []).some(key => field !== "employees" || !EMPLOYEE_AUTH_FIELDS.includes(key))) {
    throw httpError(409, "REVISION_REDACTED", "인증정보가 제외된 이력입니다. 현재 설정 유실을 막기 위해 자동 복구하지 않았습니다. 필요한 업무 내용만 직접 수정하세요.");
  }
}
function _revisionTargetToken(companyId, revision, current) {
  const existing = (current[revision.field] || []).find(r => String(r?.id) === String(revision.recordId)) || null;
  const tombstones = (current.recordTombstones?.[revision.field] || []).filter(r => String(r?.id) === String(revision.recordId));
  return crypto.createHash("sha256").update(JSON.stringify([companyId || null, revision.id, existing, tombstones])).digest("hex");
}
async function _restoreRevision(companyId, revision, actor, expectedToken) {
  _assertRevisionRestorable(revision, actor);
  const field = revision.field;
  if (typeof expectedToken !== "string" || !/^[a-f0-9]{64}$/.test(expectedToken)) {
    throw httpError(428, "REVISION_PREVIEW_REQUIRED", "복구 영향 범위를 먼저 확인해 주세요.");
  }
  return _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
    const current = await loadData(companyId);
    if (_revisionTargetToken(companyId, revision, current) !== expectedToken) {
      throw httpError(409, "REVISION_TARGET_CHANGED", "미리보기 이후 자료가 변경되었습니다. 최신 내용을 다시 확인해 주세요.");
    }
    const existing = (Array.isArray(current[field]) ? current[field] : []).find(r => r && String(r.id) === String(revision.recordId));
    // 복구본은 반드시 현재 저장본보다 "더 최근"이어야 병합 규칙(최신 updatedAt 우선)에서 이긴다 —
    // 서버/클라이언트 시계 차이로 현재 값의 updatedAt이 미래일 수 있어 그보다 1ms 뒤로 맞춘다.
    const existingTs = Date.parse(existing?.updatedAt || "");
    const now = new Date(Math.max(Date.now(), Number.isFinite(existingTs) ? existingTs + 1 : 0)).toISOString();
    const restored = { ...revision.snapshot, updatedAt: now };
    delete restored._truncatedKeys;
    delete restored._redactedKeys;
    if (existing && existing._rev !== undefined) restored._rev = existing._rev; else delete restored._rev;
    if (field === "employees") {
      for (const key of EMPLOYEE_AUTH_FIELDS) {
        delete restored[key];
        if (existing && Object.hasOwn(existing, key)) restored[key] = existing[key];
      }
      // 비밀번호·세션 버전은 이력에 보관하지 않으므로 현재 값을 유지한다. 삭제된 직원은 사용할 수 없는
      // 임의 비밀번호로 되살리고, 로그인하려면 관리자가 비밀번호를 다시 설정해야 한다.
      restored.pw = existing?.pw || await hashPlaintextPw(crypto.randomUUID());
      restored.authVersion = existing?.authVersion ?? 0;
    }
    const tombstones = { ...(current.recordTombstones || {}) };
    if (Array.isArray(tombstones[field])) tombstones[field] = tombstones[field].filter(t => String(t?.id) !== String(revision.recordId));
    // JSON employees/kpiEntries retain full-list persistence semantics.
    // Supply the current lists so restoring one employee cannot remove others.
    const data = USE_JSON_FILE
      ? { ...current, [field]: unionPreferSnapshot(current[field], [restored]), recordTombstones: tombstones }
      : { [field]: [restored], recordTombstones: tombstones };
    const pre = takePreImage(current, { [field]: [restored] }, [field]);
    const result = await _persistDataLocked(data, actor.changedBy, companyId, actor, null,
      after => _prepareSaveEffects(companyId, current, after, pre, actor.changedBy, actor, false));
    const after = await loadData(companyId);
    if (result.rejectedRecords?.some(r => r.field === field && String(r.id) === String(revision.recordId)) ||
        !(after[field] || []).some(r => String(r.id) === String(revision.recordId))) {
      throw httpError(409, "REVISION_RESTORE_REJECTED", "확정 상태·참조 자료 또는 현재 권한 때문에 복구되지 않았습니다. 최신 자료를 확인하세요.");
    }
    return { existed: !!existing };
  }));
}

app.get("/api/record-revisions", async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "history")) return;
  try {
    const field = String(req.query.field || "");
    if (field && !REVISION_TRACKED_FIELDS.includes(field)) return res.status(400).json({ ok: false, message: "알 수 없는 항목입니다." });
    const operation = ["update", "delete"].includes(String(req.query.operation)) ? String(req.query.operation) : "";
    const rows = await _revisionList(req.auth.companyId || null, { field, operation, q: req.query.q, limit: req.query.limit });
    res.json({ ok: true, revisions: rows.filter(x => _revisionAccessAllowed(x.field, req.auth)).map(x => ({ id: x.id, field: x.field, recordId: x.recordId, operation: x.operation, title: x.title, changedBy: x.changedBy, changedAt: x.changedAt })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/record-revisions/:id/restore", async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "history")) return;
  try {
    const companyId = req.auth.companyId || null;
    const revision = await _revisionGet(companyId, String(req.params.id || ""));
    if (!revision) return res.status(404).json({ ok: false, message: "복구할 이력을 찾을 수 없습니다." });
    const result = await _restoreRevision(companyId, revision, { ...req.auth, changedBy: `restore:${req.auth.loginId || req.auth.empId}` }, req.body?.expectedToken);
    broadcastSSE("data_updated", { version: _getVersion(companyId), meta: {} }, req.query.clientId, companyId);
    res.json({ ok: true, existed: result.existed });
  } catch (e) {
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: _safeErrMsg(e) });
  }
});
app.get("/api/record-revisions/:id/preview", async (req, res) => {
  if (!requireAdmin(req, res) || !requirePage(req, res, "history")) return;
  try {
    const companyId = req.auth.companyId || null;
    const revision = await _revisionGet(companyId, String(req.params.id || ""));
    if (!revision) return res.status(404).json({ ok: false, message: "복구할 이력을 찾을 수 없습니다." });
    _assertRevisionRestorable(revision, req.auth);
    const current = await loadData(companyId);
    const existing = (current[revision.field] || []).find(r => String(r?.id) === String(revision.recordId));
    res.json({ ok: true, expectedToken: _revisionTargetToken(companyId, revision, current),
      field: revision.field, title: revision.title, existed: !!existing, affectedRecords: 1,
      changedAt: revision.changedAt,
      changedFields: Object.keys(revision.snapshot || {}).filter(key => ![...EMPLOYEE_AUTH_FIELDS, "_rev", "updatedAt", "_truncatedKeys", "_redactedKeys"].includes(key) &&
        !isDeepStrictEqual(existing?.[key], revision.snapshot[key])) });
  } catch (e) { res.status(Number.isInteger(e.status) ? e.status : 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── Annual snapshots ──────────────────────────────────────────────────────────

// ── Snapshot helpers for JSON file mode ──────────────────────────────────────
function _saveFileSnapshots() {
  // Persist snapshots alongside the main data file
  const snapFile = JSON_FILE.replace(/\.json$/, "-snapshots.json");
  _atomicWriteFileSync(snapFile, JSON.stringify(_fileSnapshots, null, 2));
}

// ── Change history helpers for JSON file mode (audit trail) ──────────────────
function _recordFileHistory(kind, id, action, changedBy, data) {
  const list = _fileHistory[kind];
  list.push({ id: `${kind}_${list.length + 1}`, [kind === "employees" ? "employee_id" : "kpi_id"]: id, action, changed_by: changedBy, changed_at: new Date().toISOString(), data });
  if (list.length > MAX_FILE_HISTORY) list.splice(0, list.length - MAX_FILE_HISTORY);
}
function _saveFileHistory() {
  const histFile = JSON_FILE.replace(/\.json$/, "-history.json");
  _atomicWriteFileSync(histFile, JSON.stringify(_fileHistory, null, 2));
}

// GET /snapshots — list all annual snapshots
app.get("/snapshots", async (req, res) => {
  // "history" 페이지는 admin 전용이고, 목록 응답에도 admin이 입력한 notes(대외비 메모 등)가
  // 포함돼 있어 /snapshots/:year와 동일하게 requireAdmin으로 승격한다.
  if (!requireAdmin(req, res)) return;
  const companyId = req.auth.companyId || null;
  try {
    if (USE_JSON_FILE) {
      const snaps = Object.entries(_fileSnapshots).map(([y, s]) => ({
        eval_year: parseInt(y), emp_count: s.empCount, kpi_count: s.kpiCount,
        confirmed_by: s.confirmedBy, confirmed_at: s.createdAt, notes: s.label,
      })).sort((a, b) => b.eval_year - a.eval_year);
      return res.json({ ok: true, snapshots: snaps });
    }
    const { rows } = await pool.query(
      "SELECT id, eval_year, emp_count, kpi_count, confirmed_by, confirmed_at, notes FROM annual_snapshots WHERE (company_id = $1 OR company_id IS NULL) ORDER BY eval_year DESC",
      [companyId]
    );
    res.json({ ok: true, snapshots: rows });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// Every top-level field a full snapshot can contain, in the order they're
// listed for the "선택 복원" (partial restore) UI. "budget"은 loadData() 소관이 아니라
// budget.js의 별도 budget_store 저장소를 통째로 담는 특수 필드 — POST /restore에서
// 일반 필드(ID-keyed 병합 또는 싱글턴 통째 교체)와 다르게 updateBudget()으로 별도 처리된다.
const SNAPSHOT_FIELDS = ["employees", "kpiEntries", ...GENERIC_LIST_FIELDS, ...SINGLETON_FIELDS, "budget"];

// Summarizes which fields a snapshot actually has data for, with a record
// count for array fields, so the client can offer a "필요한 부분만 복원" picker.
function describeSnapshotFields(snapshotData) {
  return SNAPSHOT_FIELDS
    .filter(f => snapshotData[f] !== undefined)
    .map(f => ({ field: f, count: Array.isArray(snapshotData[f]) ? snapshotData[f].length : undefined }));
}

function buildRestorePlan(snapshotData, current, requestedFields, deleteExtras) {
  const targetFields = requestedFields || describeSnapshotFields(snapshotData).map(f => f.field);
  const restoreBudget = targetFields.includes("budget") && snapshotData.budget !== undefined;
  const dataToPersist = { ...current };
  const restoredFields = [];
  const extrasByField = {};
  for (const f of targetFields) {
    if (f === "budget" || snapshotData[f] === undefined) continue;
    if (Array.isArray(snapshotData[f]) && ID_KEYED_LIST_FIELDS.includes(f)) {
      if (deleteExtras) {
        extrasByField[f] = extraIdsNotInSnapshot(current[f], snapshotData[f]);
        dataToPersist[f] = snapshotData[f];
      } else {
        dataToPersist[f] = unionPreferSnapshot(current[f], snapshotData[f]);
      }
    } else {
      dataToPersist[f] = snapshotData[f];
    }
    restoredFields.push(f);
  }
  return { dataToPersist, restoredFields, extrasByField, restoreBudget };
}

async function deleteRestoreExtras(db, extrasByField, companyId) {
  for (const [field, extraIds] of Object.entries(extrasByField)) {
    if (!extraIds.length) continue;
    if (field === "employees") {
      await db.query(
        "INSERT INTO employee_history (employee_id, action, changed_by, data, company_id) SELECT id, 'delete', $2, data, company_id FROM employees WHERE id = ANY($1) AND (company_id = $3 OR $3 IS NULL)",
        [extraIds, "restore", companyId]
      );
      await db.query("DELETE FROM employees WHERE id = ANY($1) AND (company_id = $2 OR $2 IS NULL)", [extraIds, companyId]);
    } else if (field === "kpiEntries") {
      await db.query(
        "INSERT INTO kpi_history (kpi_id, action, changed_by, data, company_id) SELECT id, 'delete', $2, data, company_id FROM kpi_entries WHERE id = ANY($1) AND (company_id = $3 OR $3 IS NULL)",
        [extraIds, "restore", companyId]
      );
      await db.query("DELETE FROM kpi_entries WHERE id = ANY($1) AND (company_id = $2 OR $2 IS NULL)", [extraIds, companyId]);
    } else {
      await db.query(
        "DELETE FROM app_collections WHERE collection = $1 AND id = ANY($2) AND (company_id = $3 OR $3 IS NULL)",
        [field, extraIds, companyId]
      );
    }
  }
}

// POST /snapshots — create a full-DB confirmed snapshot, tagged by year
// annual_snapshots는 company_id 컬럼(NULL 잔여가 없으면 NOT NULL)과 UNIQUE(company_id,
// eval_year) 복합 제약으로 이미 마이그레이션돼 있다(schema.sql 참고) — 두 회사가 같은
// 연도에 각자 스냅샷을 만들어도 서로 충돌·덮어쓰기 없이 공존한다. loadData(companyId)가
// 반환하는 employees/kpiEntries/app_collections/app_singletons 유래 필드도 전부 이
// 회사로 스코프된 데이터라 스냅샷 내용물 역시 정확히 이 회사 것만 담긴다.
app.post("/snapshots", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { year = new Date().getFullYear(), confirmedBy = "admin", notes = "" } = req.body || {};
  const companyId = req.auth.companyId || null;
  try {
    const data = await loadData(req.auth.companyId);
    // budget_store(사업계획/예산/개인별급여상세)는 loadData()가 다루는 employees/kpiEntries/
    // app_collections/app_singletons 계열과 완전히 별도의 테이블·저장소(budget.js 전담)라
    // 기존 스냅샷에서 통째로 빠져있었다(사용자 보고) — readBudget()으로 함께 읽어 스냅샷
    // 본문(JSONB/파일 blob)에 "budget" 키로 얹는다. annual_snapshots 스키마 변경 불필요:
    // snapshot_data 자체가 이미 JSONB라 새 키를 추가로 담는 데 제약이 없다.
    data.budget = await budgetRouterFactory.readBudget(req.auth.companyId);
    const yr = parseInt(year);
    const empCount = (data.employees || []).length;
    const kpiCount = (data.kpiEntries || []).length;
    if (USE_JSON_FILE) {
      _fileSnapshots[yr] = { data, empCount, kpiCount, confirmedBy, label: notes || `${yr}년 확정 스냅샷`, createdAt: new Date().toISOString() };
      _saveFileSnapshots();
      return res.json({ ok: true, year: yr, empCount, kpiCount });
    }
    await pool.query(
      // annual_snapshots는 company_id NOT NULL + UNIQUE(company_id, eval_year)로 이미
      // 업그레이드돼 있는데 INSERT는 예전 그대로 company_id를 넣지 않고
      // `ON CONFLICT (eval_year)`를 쓰고 있어, Postgres(운영) 모드에서 스냅샷/백업 생성이
      // 100% 500 에러로 실패했다("there is no unique or exclusion constraint matching
      // the ON CONFLICT", 실측 확인). 컬럼과 충돌 대상을 현재 스키마에 맞춘다.
      `INSERT INTO annual_snapshots (company_id, eval_year, snapshot_data, emp_count, kpi_count, confirmed_by, notes)
       VALUES ($7,$1,$2,$3,$4,$5,$6)
       ON CONFLICT (company_id, eval_year) DO UPDATE
         SET snapshot_data = $2, emp_count = $3, kpi_count = $4,
             confirmed_by = $5, confirmed_at = NOW(), notes = $6`,
      [yr, JSON.stringify(data), empCount, kpiCount, confirmedBy, notes, companyId]
    );
    res.json({ ok: true, year: yr, empCount, kpiCount });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /snapshots/:year — retrieve a specific year's snapshot, including a
// `fields` summary (name + record count) so the client can pick which parts
// to restore instead of always restoring everything.
app.get("/snapshots/:year", async (req, res) => {
  // /data·/save·/restore와 달리 이 라우트만 filterDataForRole()을 거치지 않아 taken
  // member 토큰으로도 스냅샷 안의 타 직원 payslips(급여)·kpiEntries(평가 코멘트)가 그대로
  // 반환되고 있었다(실측 확인) — "연도별 스냅샷" 기능 자체가 PAGE_ROLES상 admin 전용
  // ("history" 페이지)이므로 requireAuth를 requireAdmin으로 승격해 원천 차단한다.
  if (!requireAdmin(req, res)) return;
  try {
    const yr = parseInt(req.params.year);
    if (USE_JSON_FILE) {
      const s = _fileSnapshots[yr];
      if (!s) return res.status(404).json({ ok: false, message: "스냅샷 없음" });
      return res.json({ ok: true, snapshot: { eval_year: yr, ...s, snapshot_data: stripPwField(s.data), data: stripPwField(s.data), fields: describeSnapshotFields(s.data) } });
    }
    const { rows } = await pool.query(
      "SELECT * FROM annual_snapshots WHERE eval_year = $1 AND (company_id = $2 OR company_id IS NULL)", [yr, req.auth.companyId || null]
    );
    if (!rows.length) return res.status(404).json({ ok: false, message: "스냅샷 없음" });
    res.json({ ok: true, snapshot: { ...rows[0], snapshot_data: stripPwField(rows[0].snapshot_data), fields: describeSnapshotFields(rows[0].snapshot_data) } });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── Backups (alias → snapshots, backward compat with existing frontend) ───────

// GET /backups
app.get("/backups", async (req, res) => {
  // /snapshots의 별칭이며 동일하게 admin이 입력한 label(=notes)이 포함돼 있어 동일 기준 적용.
  if (!requireAdmin(req, res)) return;
  const companyId = req.auth.companyId || null;
  try {
    if (USE_JSON_FILE) {
      const backups = Object.entries(_fileSnapshots).map(([y, s]) => ({
        name: `snapshot_${y}.json`, label: s.label, type: "annual",
        createdAt: s.createdAt, empCount: s.empCount, kpiCount: s.kpiCount,
      })).sort((a, b) => b.name.localeCompare(a.name));
      return res.json({ ok: true, backups });
    }
    const { rows } = await pool.query(
      "SELECT id, eval_year, emp_count AS \"empCount\", kpi_count AS \"kpiCount\", confirmed_by, confirmed_at AS \"createdAt\", notes FROM annual_snapshots WHERE (company_id = $1 OR company_id IS NULL) ORDER BY eval_year DESC",
      [companyId]
    );
    const backups = rows.map(r => ({
      name:      `snapshot_${r.eval_year}.json`,
      label:     r.notes || `${r.eval_year}년 확정 스냅샷`,
      type:      "annual",
      createdAt: r.createdAt,
      empCount:  r.empCount,
      kpiCount:  r.kpiCount,
    }));
    res.json({ ok: true, backups });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// POST /backups/create — create a full-DB snapshot for the current year
app.post("/backups/create", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { label = "수동 스냅샷", type = "manual" } = req.body || {};
  const year = parseInt(req.body.year || new Date().getFullYear());
  const companyId = req.auth.companyId || null;
  try {
    const data = await loadData(req.auth.companyId);
    if (!data.employees.length && !data.kpiEntries.length)
      return res.status(404).json({ ok: false, message: "데이터 없음" });
    // POST /snapshots와 동일하게 budget_store도 함께 담는다(위 주석 참고).
    data.budget = await budgetRouterFactory.readBudget(req.auth.companyId);

    const empCount = data.employees.length;
    const kpiCount = (data.kpiEntries || []).length;
    if (USE_JSON_FILE) {
      _fileSnapshots[year] = { data, empCount, kpiCount, confirmedBy: "admin", label, createdAt: new Date().toISOString() };
      _saveFileSnapshots();
      return res.json({ ok: true, name: `snapshot_${year}.json` });
    }
    await pool.query(
      // annual_snapshots는 company_id NOT NULL + UNIQUE(company_id, eval_year)로 이미
      // 업그레이드돼 있는데 INSERT는 예전 그대로 company_id를 넣지 않고
      // `ON CONFLICT (eval_year)`를 쓰고 있어, Postgres(운영) 모드에서 스냅샷/백업 생성이
      // 100% 500 에러로 실패했다("there is no unique or exclusion constraint matching
      // the ON CONFLICT", 실측 확인). 컬럼과 충돌 대상을 현재 스키마에 맞춘다.
      `INSERT INTO annual_snapshots (company_id, eval_year, snapshot_data, emp_count, kpi_count, confirmed_by, notes)
       VALUES ($7,$1,$2,$3,$4,$5,$6)
       ON CONFLICT (company_id, eval_year) DO UPDATE
         SET snapshot_data = $2, emp_count = $3, kpi_count = $4,
             confirmed_by = $5, confirmed_at = NOW(), notes = $6`,
      [year, JSON.stringify(data), empCount, kpiCount, "admin", label, companyId]
    );
    res.json({ ok: true, name: `snapshot_${year}.json` });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function loadSnapshotData(year, companyId) {
  if (USE_JSON_FILE) {
    const s = _fileSnapshots[year];
    return s ? s.data : null;
  }
  // 복원은 현재 데이터를 통째로 덮어쓰는 파괴적 동작이라 회사 범위를 반드시 좁혀야 한다
  // (좁히지 않으면 다른 회사의 스냅샷으로 복원돼 전 직원 데이터가 남의 것으로 바뀐다).
  const { rows } = await pool.query(
    "SELECT snapshot_data FROM annual_snapshots WHERE eval_year = $1 AND (company_id = $2 OR company_id IS NULL)",
    [year, companyId]
  );
  return rows.length ? rows[0].snapshot_data : null;
}

// ids present in `curArr` (current live data) but absent from `snapArr` (the
// snapshot) — these are the records a restore would otherwise silently keep,
// since persistData only inserts/updates and never deletes on its own.
function extraIdsNotInSnapshot(curArr, snapArr) {
  if (!Array.isArray(curArr) || !Array.isArray(snapArr)) return [];
  const snapIds = new Set(snapArr.filter(x => x && x.id != null).map(x => String(x.id)));
  return curArr.filter(x => x && x.id != null && !snapIds.has(String(x.id))).map(x => String(x.id));
}

// snapshot wins for ids present in both; ids only in `curArr` are kept as-is
// (used when the caller does NOT want extras deleted).
function unionPreferSnapshot(curArr, snapArr) {
  if (!Array.isArray(snapArr)) return Array.isArray(curArr) ? curArr : [];
  if (!Array.isArray(curArr)) return snapArr;
  const map = {};
  for (const item of curArr)  if (item && item.id != null) map[item.id] = item;
  for (const item of snapArr) if (item && item.id != null) map[item.id] = item;
  return Object.values(map);
}

// GET /snapshots/:year/diff?fields=a,b,c — for each field, reports how many
// records currently exist that are NOT in the snapshot. Lets the client warn
// "복원 시 N건이 삭제됩니다" before the admin opts into deleteExtras.
app.get("/snapshots/:year/diff", async (req, res) => {
  // 같은 "연도별 스냅샷"(admin 전용) 기능의 일부 — /snapshots/:year와 동일하게 승격.
  if (!requireAdmin(req, res)) return;
  try {
    const yr = parseInt(req.params.year);
    const fields = (req.query.fields || "").split(",").map(f => f.trim()).filter(Boolean);
    if (!fields.length) return res.status(400).json({ ok: false, message: "fields 쿼리 필요" });

    const snapshotData = await loadSnapshotData(yr, req.auth.companyId || null);
    if (!snapshotData) return res.status(404).json({ ok: false, message: "스냅샷 없음" });
    const current = await loadData(req.auth.companyId);

    const diff = fields.map(f => {
      const extraIds = extraIdsNotInSnapshot(current[f], snapshotData[f]);
      return { field: f, extraCount: extraIds.length, extraIds };
    });
    res.json({ ok: true, diff });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// POST /restore — restore from a snapshot year. By default restores every
// field in the snapshot; pass `fields: ["employees", "attendanceRecords", ...]`
// to restore only those parts, leaving everything else untouched. Pass
// `deleteExtras: true` to also remove records that exist now but weren't in
// the snapshot (a true point-in-time restore); without it, those extra
// records are simply left in place (snapshot data is merged in, not swapped).
app.post("/restore", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const name = req.body.name || "";
  const fields = Array.isArray(req.body.fields) && req.body.fields.length ? req.body.fields : null;
  const deleteExtras = !!req.body.deleteExtras;
  const yearMatch = name.match(/(\d{4})/);
  if (!yearMatch) return res.status(400).json({ ok: false, message: "name에서 연도를 찾을 수 없음" });
  const year = parseInt(yearMatch[1]);
  const companyId = req.auth.companyId || null;
  try {
    const snapshotData = await loadSnapshotData(year, companyId);
    if (!snapshotData) return res.status(404).json({ ok: false, message: "스냅샷 없음" });

    const restoreActor = `auth:${req.auth.loginId || req.auth.empId || "admin"}`;

    // PostgreSQL은 HR 본문, deleteExtras, budget_store를 반드시 하나의 트랜잭션으로
    // 처리한다. 이전 구현은 각각 별도 커넥션/COMMIT이어서, 예산 복원에서 실패하면 HR만
    // 과거 시점으로 돌아가는 부분 복원이 남았다.
    if (!USE_JSON_FILE) {
      const result = await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const current = await loadData(companyId);
          const plan = buildRestorePlan(snapshotData, current, fields, deleteExtras);
          rejectDemoDataForProduction(plan.dataToPersist);
          _assertLoginEmailOtpAdminGate(current, plan.dataToPersist);
          if (deleteExtras) await deleteRestoreExtras(client, plan.extrasByField, companyId);
          const persisted = await _persistDataLocked(plan.dataToPersist, restoreActor, companyId, { ...req.auth, _trustedRestore: true }, client);
          if (plan.restoreBudget) {
            await budgetRouterFactory.updateBudget(companyId, async (data) => {
              Object.keys(data).forEach(k => { delete data[k]; });
              Object.assign(data, snapshotData.budget);
              return data;
            }, client);
            plan.restoredFields.push("budget");
          }
          await client.query("COMMIT");
          _setVersion(companyId, persisted.version);
          return { restoredFields: plan.restoredFields, version: persisted.version };
        } catch (e) {
          try { await client.query("ROLLBACK"); } catch {}
          throw e;
        } finally {
          client.release();
        }
      }));
      const finalData = await loadData(companyId);
      broadcastSSE("data_restored", { name, fields: result.restoredFields, deletedExtras: deleteExtras, version: result.version }, null, companyId);
      return res.json({ ok: true, version: result.version, restoredFields: result.restoredFields, deletedExtras: deleteExtras,
        data: filterDataForMenuPermissions(filterDataForRole(stripPwField(finalData), req.auth), req.auth?.menuPerms) });
    }

    const current = await loadData(companyId);
    const { dataToPersist, restoredFields, extrasByField, restoreBudget } = buildRestorePlan(snapshotData, current, fields, deleteExtras);
    // 운영 환경의 더미 스냅샷은 어떤 삭제보다 먼저 거부한다.
    rejectDemoDataForProduction(dataToPersist);
    _assertLoginEmailOtpAdminGate(current, dataToPersist);

    // JSON 파일 모드에서 HR 본문과 budget-data.json은 서로 다른 파일이라 하나의
    // transaction으로 commit할 수 없다. HR 파일 교체 뒤 예산 파일 쓰기가 실패하거나
    // 프로세스가 종료되면 부분 복원이 영구 노출되므로, 안전한 bundle journal/recovery가
    // 없는 현재는 두 파일을 함께 복원하는 요청을 어떤 쓰기보다 먼저 거부한다.
    // HR-only 복원은 기존의 단일 파일 atomic rename 경로를 그대로 지원한다.
    if (restoreBudget) {
      return res.status(409).json({
        ok: false,
        code: "JSON_BUDGET_RESTORE_REQUIRES_POSTGRES",
        message: "JSON 파일 모드에서는 HR과 예산을 원자적으로 함께 복원할 수 없습니다. 예산 포함 복원은 PostgreSQL 모드에서 실행하세요.",
      });
    }

    // JSON 파일 모드는 파일 두 개(HR 본문·budget_store)를 하나의 DB 트랜잭션으로 묶을 수
    // 없으므로, 기존의 원자 파일 교체 경로를 유지한다. 운영 다중 사용자 배포는 위의
    // PostgreSQL 경로를 사용한다.
    await persistData(dataToPersist, restoreActor, companyId, { ...req.auth, _trustedRestore: true });

    // budget_store(사업계획/예산/개인별급여상세)는 위 일반 필드 병합 루프에서 제외했으므로
    // (persistData 소관 밖) 별도로 복원한다 — 다른 singleton 필드와 동일하게 "스냅샷이
    // 통째로 이긴다"(부분 병합 아님): budget_store 전체를 스냅샷 시점 값으로 교체한다.
    // updateBudget()이 이미 락(JSON 모드는 동기 원자성, Postgres 모드는 SELECT...FOR UPDATE)을
    // 쥐고 있어 이 복원 자체가 동시 사업계획 저장과 경합하지 않는다.
    if (restoreBudget) {
      await budgetRouterFactory.updateBudget(companyId, async (data) => {
        Object.keys(data).forEach(k => { delete data[k]; });
        Object.assign(data, snapshotData.budget);
        return data;
      });
      restoredFields.push("budget");
    }

    const finalData = await loadData(companyId);
    broadcastSSE("data_restored", { name, fields: restoredFields, deletedExtras: deleteExtras, version: _getVersion(companyId) }, null, companyId);
    res.json({ ok: true, version: _getVersion(companyId), restoredFields, deletedExtras: deleteExtras,
      data: filterDataForMenuPermissions(filterDataForRole(stripPwField(finalData), req.auth), req.auth?.menuPerms) });
  } catch (e) {
    // rejectDemoDataForProduction()이 httpError()로 만든 오류는 e.status/e.code를 갖고
    // 있다(예: 403 DEMO_DATA_FORBIDDEN) — POST /save와 동일하게 그 상태코드로 응답한다.
    // 이 검사가 없으면 정당한 403 거부가 500(서버 오류)으로 뭉개져, 클라이언트가
    // "게이트에 걸림"과 "진짜 서버 오류"를 구분할 수 없었다.
    const status = Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({ ok: false, code: e.code, message: _safeErrMsg(e) });
  }
});

// ── History endpoints ─────────────────────────────────────────────────────────
// In JSON file mode, change history is persisted to hr-data-history.json (see _fileHistory).

// GET /history/employee/:id
// company_id로 스코프한다 — employee_history에 company_id 컬럼이 붙은(2026-07-20) 이후에도
// 이 라우트는 그 필터가 없어, 회사 A의 admin이 회사 B 직원의 id만 알면(다른 API의 목록
// 등을 통해 유추 가능) 변경이력 전체(과거 연락처·주소·연봉 등 PII 포함)를 조회할 수 있었다
// — company_id를 모르는 legacy 단일 회사 배포/과거 데이터(NULL)는 그대로 보여준다.
app.get("/history/employee/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (USE_JSON_FILE) {
    const history = (_fileHistory.employees || [])
      .filter(h => h.employee_id === req.params.id)
      .slice(-500).reverse()
      .map(h => ({ history_id: h.id, action: h.action, changed_by: h.changed_by, changed_at: h.changed_at, data: omitPw(h.data) }));
    return res.json({ ok: true, history });
  }
  try {
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      `SELECT history_id, action, changed_by, changed_at, data
       FROM employee_history WHERE employee_id = $1 AND (company_id = $2 OR company_id IS NULL)
       ORDER BY changed_at DESC LIMIT 500`,
      [req.params.id, companyId]
    );
    res.json({ ok: true, history: rows.map(r => ({ ...r, data: omitPw(r.data) })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /history/kpi/:id — 위 /history/employee/:id와 동일한 이유로 company_id 스코프.
app.get("/history/kpi/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (USE_JSON_FILE) {
    const history = (_fileHistory.kpi || [])
      .filter(h => h.kpi_id === req.params.id)
      .slice(-500).reverse()
      .map(h => ({ history_id: h.id, action: h.action, changed_by: h.changed_by, changed_at: h.changed_at, data: h.data }));
    return res.json({ ok: true, history });
  }
  try {
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      `SELECT history_id, action, changed_by, changed_at, data
       FROM kpi_history WHERE kpi_id = $1 AND (company_id = $2 OR company_id IS NULL)
       ORDER BY changed_at DESC LIMIT 500`,
      [req.params.id, companyId]
    );
    res.json({ ok: true, history: rows });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// GET /history/changes?since=ISO_DATE&table=employees|kpi_entries
// 위 두 라우트보다 더 심각한 형태의 같은 문제 — company_id 필터가 없으면 단건 조회가 아니라
// 전 회사의 변경이력을 한 번에 벌크로 덤프해줘 버린다(회사 A의 admin이 회사 B~Z 전체의
// 직원·평가 변경이력을 그대로 받아볼 수 있었음).
app.get("/history/changes", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const since = req.query.since || new Date(Date.now() - 30 * 86400 * 1000).toISOString();
  const table = req.query.table;
  if (USE_JSON_FILE) {
    const results = {};
    if (!table || table === "employees") {
      results.employeeChanges = (_fileHistory.employees || [])
        .filter(h => h.changed_at >= since)
        .map(h => ({ history_id: h.id, employee_id: h.employee_id, action: h.action, changed_by: h.changed_by, changed_at: h.changed_at, data: omitPw(h.data) }))
        .slice(-1000).reverse();
    }
    if (!table || table === "kpi_entries") {
      results.kpiChanges = (_fileHistory.kpi || [])
        .filter(h => h.changed_at >= since)
        .map(h => ({ history_id: h.id, kpi_id: h.kpi_id, action: h.action, changed_by: h.changed_by, changed_at: h.changed_at, data: h.data }))
        .slice(-1000).reverse();
    }
    return res.json({ ok: true, ...results });
  }
  try {
    const companyId = req.auth.companyId || null;
    const results = {};
    if (!table || table === "employees") {
      const { rows } = await pool.query(
        "SELECT * FROM employee_history WHERE changed_at >= $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY changed_at DESC LIMIT 1000",
        [since, companyId]
      );
      results.employeeChanges = rows.map(r => ({ ...r, data: omitPw(r.data) }));
    }
    if (!table || table === "kpi_entries") {
      const { rows } = await pool.query(
        "SELECT * FROM kpi_history WHERE changed_at >= $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY changed_at DESC LIMIT 1000",
        [since, companyId]
      );
      results.kpiChanges = rows;
    }
    res.json({ ok: true, ...results });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── Accounting module (계정과목 / 전표 / 세금계산서) ──────────────────────────
// Unlike employees/kpiEntries (client computes full state, server merges),
// this module is server-authoritative: the server assigns sequential numbers,
// validates 차변/대변 balance, and makes posted/issued records immutable.
// JSON file mode keeps everything in `_fileAccounting`; PostgreSQL mode uses
// dedicated tables (see schema.sql).

function _saveFileAccounting() {
  const acctFile = JSON_FILE.replace(/\.json$/, "-accounting.json");
  _atomicWriteFileSync(acctFile, JSON.stringify(_fileAccounting, null, 2));
}
function _saveFileAcctRcps() {
  const rcpsFile = JSON_FILE.replace(/\.json$/, "-rcps.json");
  _atomicWriteFileSync(rcpsFile, JSON.stringify(_fileAcctRcps, null, 2));
}
function _saveFileAcctFixedAssets() {
  const faFile = JSON_FILE.replace(/\.json$/, "-fixedassets.json");
  _atomicWriteFileSync(faFile, JSON.stringify(_fileAcctFixedAssets, null, 2));
}
function _nextAcctSeq(kind, year) {
  if (!_fileAccounting[kind]) _fileAccounting[kind] = {};
  const next = (_fileAccounting[kind][year] || 0) + 1;
  _fileAccounting[kind][year] = next;
  return next;
}
// 과거에는 req.body.role(클라이언트가 그대로 적어 보낸 값)을 그대로 신뢰했으나,
// 이는 누구든 body에 role:"admin"만 넣어 보내면 인가를 우회할 수 있는 구조였다.
// 이제는 /login에서 서버가 발급한 토큰(req.auth, authenticate 미들웨어가 검증)만 신뢰한다.
function requireAdmin(req, res) {
  if (!requireAuth(req, res)) return false;
  if (req.auth.role !== "admin") {
    res.status(403).json({ ok: false, message: "관리자만 사용할 수 있습니다." });
    return false;
  }
  return true;
}
function requireRole(req, res, allowed) {
  if (!requireAuth(req, res)) return false;
  if (!allowed.includes(req.auth.role)) {
    res.status(403).json({ ok: false, message: "이 작업을 수행할 권한이 없습니다." });
    return false;
  }
  return true;
}
// 회계 메뉴는 UI에서만 숨기면 브라우저가 이미 내려받은 목록을 개발자도구/API 호출로
// 그대로 읽거나 수정할 수 있다. 회계 API는 별도 저장소를 쓰므로 GET /data에 적용되는
// filterDataForRole()로는 보호되지 않는다. 요청 시점의 저장된 직원 menuPerms를 다시
// 확인해 토큰 발급 뒤 관리자가 권한을 바꾼 경우도 다음 요청부터 즉시 반영한다.
//
// menuPerms에 항목이 아예 없는 기존 회사/직원은 기존 동작(허용)을 유지한다. 명시적으로
// false인 경우만 차단한다. 마스터 관리자 impersonation 토큰은 특정 직원의 메뉴 설정을
// 갖지 않으므로 회사 복구/점검 권한과 동일하게 전체 회계 접근을 허용한다.
const ACCOUNTING_MENU_BY_PATH = [
  ["/accounts", "acct-accounts"],
  ["/voucher-templates", "acct-vouchers"],
  ["/vouchers", "acct-vouchers"],
  ["/tax-invoices", "acct-tax-invoices"],
  ["/payments", "acct-receivables"],
  ["/partners", "acct-partners"],
  ["/cost-statement", "acct-cost-statement"],
  ["/rcps", "acct-rcps"],
  ["/vat-report", "acct-vat-report"],
  ["/fixed-assets", "acct-fixed-assets"],
];

function _accountingMenuForPath(pathname) {
  // 발견 당시(Express 기본값 = 대소문자 무관 라우팅)에는 대문자 경로로 이 게이팅 자체를
  // 통째로 우회할 수 있었다(실측 확인). 지금은 위쪽의 전역 `case sensitive routing`+
  // `_apiPathCaseMismatch` 404 미들웨어가 먼저 막지만, 이 함수 자신도 소문자로
  // 정규화해 그 방어선과 무관하게 항상 안전하도록 한다(다중 방어).
  pathname = String(pathname || "").toLowerCase();
  // 사업계획은 모든 인증 사용자가 비용 계정의 id/code/name만 참조해야 하므로, 회계
  // 원장 접근 권한과 분리된 최소 DTO API는 이 정책에서 제외한다.
  if (["/accounts/expense-lite", "/accounts/picker", "/partners/picker"].includes(pathname)) return null;
  const found = ACCOUNTING_MENU_BY_PATH.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  return found ? found[1] : null;
}

async function _getStoredEmployeeForMenuPerms(auth) {
  if (!auth || auth.empId == null) return null;
  if (USE_JSON_FILE) {
    return (_fileStore.employees || []).find(e => String(e.id) === String(auth.empId)) || null;
  }
  const companyId = auth.companyId || null;
  const { rows } = await pool.query(
    "SELECT data FROM employees WHERE id = $1 AND is_deleted = FALSE AND company_id IS NOT DISTINCT FROM $2 LIMIT 1",
    [auth.empId, companyId]
  );
  return rows[0] ? rows[0].data : null;
}

async function requireStoredMenuPermission(req, res, menuId) {
  if (!requireAuth(req, res)) return false;
  if (req.auth.empId == null && req.auth.actingAsMaster) return true;
  try {
    const employee = await _getStoredEmployeeForMenuPerms(req.auth);
    if (!employee) {
      // 인증 미들웨어와 DB 상태가 어긋났을 때는 민감한 회계 데이터를 열어 주지 않는다.
      res.status(401).json({ ok: false, code: "AUTH_EMPLOYEE_NOT_FOUND", message: "로그인 정보를 다시 확인해주세요." });
      return false;
    }
    const perms = employee.menuPerms && typeof employee.menuPerms === "object" ? employee.menuPerms : {};
    if (perms[menuId] === false) {
      res.status(403).json({ ok: false, code: "MENU_ACCESS_DENIED", menuId, message: "이 메뉴에 접근할 권한이 없습니다." });
      return false;
    }
    return true;
  } catch (e) {
    // 권한 원본을 읽지 못한 경우에는 fail-closed로 처리한다. 빈 배열(200)을 보내면
    // '실제 데이터가 없음'과 '권한 없음'을 구별할 수 없어 대시보드가 0으로 오인한다.
    res.status(503).json({ ok: false, code: "MENU_PERMISSION_CHECK_FAILED", message: "메뉴 권한을 확인할 수 없습니다. 잠시 후 다시 시도해주세요." });
    return false;
  }
}

// 회계 메뉴 권한은 단순 UI 숨김이 아니라 서버의 모듈 인가다. GET만 막으면 메뉴가 꺼진
// 관리자가 개발자도구/스크립트로 POST·DELETE를 호출해 전표, 세금계산서, 수금·지급을
// 생성·확정·삭제할 수 있다. 따라서 모든 HTTP method에 같은 정책을 적용한다. 급여·경비
// 같은 다른 업무에서 회계 기록이 필요하면 사용자 토큰으로 범용 회계 API를 호출하지 말고,
// 별도 capability와 검증을 가진 업무 전용 명령 API로 분리해야 한다.
//
// 이 미들웨어가 ACCOUNTING_MENU_BY_PATH에 매칭되는 경로·메서드 전체를 이미 매 요청마다
// DB에서 새로 읽은 menuPerms로 막으므로(요청이 각 라우트 핸들러에 도달하기도 전에), 그
// 아래 라우트 본문에 같은 menuId로 requirePage(req,res,"acct-*")를 또 넣는 것은 항상 참인
// 조건(이미 통과했으므로)을 하나 더 확인하는 죽은 코드다 — 실제로 22곳에 이런 중복이
// 남아있었는데, 회계 메뉴권한을 도입한 PR과 이 블랭킷 미들웨어를 도입한 PR이 서로 다른
// 시점에 독립적으로(서로의 변경을 못 본 채) 병합되며 생긴 흔적이었다(둘 다 정확한
// menuId로 막고 있어 취약점은 아니었음). 정리하며 제거했다 — 새 회계 라우트를 추가할
// 때는 여기 대신 개별 라우트에 requirePage를 넣지 말고 ACCOUNTING_MENU_BY_PATH에 경로만
// 추가하면 된다(단, /reports처럼 이 표에 없는 예외 경로는 라우트 자신이 계속 직접
// requirePage를 호출해야 한다 — _accountingMenuForPath의 excluded 목록 참고).
app.use("/api/accounting", async (req, res, next) => {
  const menuId = _accountingMenuForPath(String(req.path || "").toLowerCase());
  if (!menuId) return next();
  if (!await requireAccountingMenu(req, res, menuId)) return;
  next();
});

const MODULE_MENU_BY_PATH = {
  "/api/erp": [["/items", "inv-items"], ["/locations", "inv-locations"], ["/quotations", "sales-quotations"], ["/purchase-orders", "sales-purchase-orders"], ["/purchase-requests", "inv-purchase-requests"], ["/stock", "inv-stock"], ["/sales-targets", "sales-dashboard"]],
  // "/allocations"의 GET은 이 목록의 유일한 클라이언트 소비처인 "가동률 현황" 화면 자신이
  // 이미 pms-utilization으로 정확히 게이팅한다(아래 GET /api/pms/allocations 라우트 참고).
  // 여기서 그와 무관한 pms-allocation까지 함께 요구하면, pms-utilization은 켜져 있지만
  // pms-allocation(내 투입률 입력)만 개인적으로 꺼둔 사용자가 열람 권한이 있는 가동률
  // 현황에서 잘못된 403을 받는다(서로 다른 병행 세션이 각자 추가하며 생긴 충돌, 실측
  // 확인). GET만 이 목록에서 제외해 라우트 자신의 체크만 적용되게 하고, 실제로 자기
  // 투입률을 등록/삭제하는 POST/DELETE는 그대로 pms-allocation으로 막는다.
  "/api/pms": [["/projects", "pms-projects"], ["/allocations", "pms-allocation", ["POST", "DELETE", "PUT", "PATCH"]], ["/worklogs", "pms-worklog"]],
  "/api/recruit": [["/jobs", "recruit-jobs"], ["/candidates", "recruit-candidates"], ["/extract-", "recruit-candidates"], ["/parse-resume-llm", "recruit-candidates"], ["/suggest-career-companies", "recruit-candidates"], ["/interviews", "recruit-eval"], ["/dashboard", "recruit-dashboard"]],
};
function _moduleMenuForPath(prefix, pathname, method) {
  // _accountingMenuForPath와 동일한 이유(대문자 경로로 게이팅을 우회할 수 있었던 실측
  // 확인된 문제)로 소문자 정규화 — 지금은 전역 `case sensitive routing`+
  // `_apiPathCaseMismatch` 이른 단계 404 미들웨어가 먼저 막지만, 이 함수도 그 방어선과
  // 무관하게 안전하도록 소문자로 정규화한다(다중 방어).
  pathname = String(pathname || "").toLowerCase();
  const found = (MODULE_MENU_BY_PATH[prefix] || []).find(([path, , methods]) => {
    if (pathname !== path && !pathname.startsWith(`${path}/`)) return false;
    return !methods || methods.includes(method);
  });
  return found ? found[1] : null;
}
// 모듈별 기존 역할/업무 스코프 검사는 각 라우트가 계속 담당한다. 여기서는 명시적으로
// 꺼진 메뉴만 추가로 fail-closed 해 UI 숨김을 API 우회로 무력화하지 못하게 한다.
for (const prefix of Object.keys(MODULE_MENU_BY_PATH)) {
  app.use(prefix, async (req, res, next) => {
    const menuId = _moduleMenuForPath(prefix, String(req.path || "").toLowerCase(), req.method);
    if (!menuId) return next();
    if (!await requireStoredMenuPermission(req, res, menuId)) return;
    next();
  });
}
// "권한 관리" 화면(개인별로 특정 메뉴를 role 기본값과 별개로 추가 제한)은 지금까지
// 클라이언트에서만 검사됐다(사이드바 숨김 + gotoPage() 가드) — 서버는 전혀 확인하지
// 않아 브라우저 개발자도구로 그 화면이 쓰는 API를 직접 호출하면 그대로 통과됐다
// (2026-08-21 사용자 지적, 실측 확인 — menuPerms 기능 자체가 원래 그렇게 설계돼 있던
// 것으로, 이번에 새로 생긴 약점은 아님). 전용 REST API를 가진 화면(회계/PMS/채용/재고/
// 영업/사업계획 등)에 한해 서버측으로도 강제한다 — role 기반 requireAdmin/requireRole과
// 나란히 개인 단위 추가 체크로 동작. authenticate()가 이미 req.auth.menuPerms에 실어둔
// 값을 그대로 쓰므로 이 함수 자체는 추가 조회를 하지 않는다. 클라이언트 gotoPage()와
// 동일하게 role과 무관하게(admin 포함) menuPerms[pageId]===false면 차단한다 — 클라이언트
// 쪽 관례를 그대로 반영.
//
// 적용 범위: 전용 REST 엔드포인트를 가진 화면들에만 적용했다. KPI/역량평가/직원정보처럼
// 요청 하나(POST /save)에 여러 화면의 변경사항이 뒤섞여 오는 전체상태 blob 저장 방식
// 화면들은, 이 요청이 어느 "페이지"에서 왔는지 서버가 구분할 방법이 구조적으로 없어
// 이번 범위에서 제외했다(어설프게 흉내내면 오히려 다른 화면의 정상 저장까지 함께
// 막는 새 버그를 만들 위험이 큼 — CLAUDE.md 기록 참고).
function requirePage(req, res, pageId) {
  if (!requireAuth(req, res)) return false;
  const perms = req.auth.menuPerms || {};
  if (perms[pageId] === false) {
    res.status(403).json({ ok: false, message: "이 메뉴에 대한 접근 권한이 없습니다." });
    return false;
  }
  return true;
}
function _round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
// ERP 출고/입고는 세금계산서를 서버에서 자동 생성하지만, ERP 권한만 있는 사용자가
// 거래처 사업자번호·품목·금액까지 받으면 세금계산서 메뉴 차단을 우회하게 된다.
// 완료 안내에 필요한 식별자만 반환한다.
function _taxInvoiceReference(invoice) {
  return invoice ? { id: invoice.id, invoiceNo: invoice.invoiceNo, status: invoice.status } : null;
}

// ── 계정과목 (Chart of accounts) ────────────────────────────────────────────
app.get("/api/accounting/accounts", async (req, res) => {
  // 회계 모듈 조회 전체가 PAGE_ROLES상 admin 전용("acct-*")인데 requireAuth만 있어 member
  // 토큰으로도 API 직접호출 시 전표·거래처·세금계산서 등 전체 조회가 가능했다(실측 확인).
  if (!requireAdmin(req, res)) return;
  // 계정과목 전체 조회(변경이력·원가구분 등 민감정보 포함)는 "acct-accounts" 페이지 전용 —
  // 전표 작성(acct-vouchers)·급여전표(payroll-mgmt) 등 계정 "선택"만 필요한 다른 화면은
  // 전부 GET .../accounts/picker(인증만 있으면 조회 가능)로 이전됐으므로 이 게이팅이
  // 그 화면들에 영향을 주지 않는다.
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, accounts: _fileAccounting.accounts });
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM accounts WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id",
      [companyId]
    );
    res.json({ ok: true, accounts: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 기본 계정과목 일괄등록 — DEFAULT_ACCOUNTS(급여/복리후생비/여비교통비 등 일반적으로
// 쓰는 계정)는 신규 회사 가입 시 자동 시딩되지만, 그 이전부터 있던 회사는 이 목록이
// 확장돼도 소급 적용되지 않는다. code가 아직 없는 항목만 추가해 기존 계정과목을
// 덮어쓰지 않는다(이미 같은 code로 직접 만들어 쓰고 있는 회사는 그대로 유지).
app.post("/api/accounting/accounts/seed-defaults", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const now = new Date().toISOString();
    const user = (req.body && req.body.user) || req.auth.loginId || "unknown";
    if (USE_JSON_FILE) {
      const existingCodes = new Set(_fileAccounting.accounts.map(a => a.code));
      const toAdd = DEFAULT_ACCOUNTS.filter(a => !existingCodes.has(a.code));
      toAdd.forEach(a => {
        _fileAccounting.accounts.push({
          id: `acc_seed_${a.code}_${Date.now()}`, ...a, active: true,
          history: [{ action: "create", user, at: now }],
        });
      });
      if (toAdd.length) _saveFileAccounting();
      return res.json({ ok: true, added: toAdd.length, accounts: toAdd });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT data->>'code' AS code FROM accounts WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)",
      [companyId]
    );
    const existingCodes = new Set(rows.map(r => r.code));
    const toAdd = DEFAULT_ACCOUNTS.filter(a => !existingCodes.has(a.code));
    for (const a of toAdd) {
      const accId = `acc_seed_${a.code}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const acc = { id: accId, ...a, active: true, history: [{ action: "create", user, at: now }] };
      await pool.query(
        "INSERT INTO accounts (id, company_id, data) VALUES ($1,$2,$3) ON CONFLICT (company_id, id) DO NOTHING",
        [accId, companyId, acc]
      );
    }
    res.json({ ok: true, added: toAdd.length, accounts: toAdd });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 비용계정 선택용 최소 조회 — 사업계획(전 역할 공개) 작성 화면의 "비용계정" 검색선택
// 필드가 실제 회계 계정과목을 참조해야 하는데, 전체 계정과목 조회(위 GET .../accounts)는
// 회계 모듈 전체가 admin 전용이라 그대로 재사용하면 일반 직원은 사업계획을 작성할 수
// 없게 된다. 비용(type==="expense") 계정의 코드/이름만 반환해 회계 모듈의 다른 민감
// 정보(원가구분·변경이력 등)는 노출하지 않는다.
app.get("/api/accounting/accounts/expense-lite", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    let accounts;
    if (USE_JSON_FILE) {
      accounts = _fileAccounting.accounts;
    } else {
      const companyId = req.auth.companyId || null;
      const { rows } = await pool.query(
        "SELECT id, data FROM accounts WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id",
        [companyId]
      );
      accounts = rows.map(r => ({ id: r.id, ...r.data }));
    }
    const lite = accounts
      .filter(a => a.type === "expense" && a.active !== false)
      .map(a => ({ id: a.id, code: a.code, name: a.name }));
    res.json({ ok: true, accounts: lite });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 계정과목 선택용 최소 조회(전 유형) — 급여 전표 생성(payroll-mgmt)·경비 지급 처리
// (expense-admin) 등 회계 모듈 밖의 여러 화면이 "계정을 하나 고른다"는 목적만으로
// 전체 계정과목 조회(GET .../accounts, admin+"acct-accounts" 페이지 전용)에 의존하고
// 있었다 — 그 화면 이용자가 "계정과목 관리" 메뉴 자체는 개인적으로 꺼져 있어도
// 전표 작성은 계속 가능해야 하므로, 원가구분·변경이력 등 민감 정보를 뺀 최소
// 필드만 반환하는 별도 엔드포인트로 분리한다(expense-lite의 전 유형 버전).
app.get("/api/accounting/accounts/picker", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const accounts = await _getAccountsList(companyId);
    const lite = accounts
      .filter(a => a.active !== false)
      .map(a => ({ id: a.id, code: a.code, name: a.name, type: a.type }));
    res.json({ ok: true, accounts: lite });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 거래처 선택용 최소 조회 — 세금계산서 발행·견적서·발주서·급여/경비 전표 등 여러 화면이
// "거래처를 하나 고른다"는 목적만으로 전체 거래처 조회(GET .../partners, admin+
// "acct-partners" 페이지 전용)에 의존하고 있었다. 연락처(담당자명/전화/이메일/주소) 등
// 개인정보 성격 필드는 빼고, 사업자등록번호(bizNo)는 남긴다 — 세금계산서 수동 발행
// 모달이 거래처 선택 시 사업자번호를 자동 채우는 기존 동작(POST .../tax-invoices는
// 클라이언트가 보낸 partnerBizNo를 그대로 신뢰하는 구조라 서버가 대신 채워주지 않음)이
// 이 목록 데이터에 의존하고, 사업자등록번호 자체는 개인정보라기보다 공개된 사업자 식별
// 정보라 다른 연락처 필드보다 민감도가 낮다고 판단.
app.get("/api/accounting/partners/picker", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const partners = await _getPartnersList(companyId);
    const lite = partners
      .filter(p => p.active !== false)
      .map(p => ({ id: p.id, name: p.name, bizNo: p.bizNo || "" }));
    res.json({ ok: true, partners: lite });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 계정과목/거래처 마스터데이터는 admin이 폼 전체를 다시 제출하는 방식(부분 PATCH 아님)이라,
// 두 admin이 같은 레코드를 거의 동시에 열어 서로 다른 필드를 고치면 나중 저장이 먼저 저장을
// 통째로 덮어쓴다(2026-09-01 감사에서 발견 — vouchers는 create-only/FOR UPDATE 상태전이라
// 해당 없음을 확인, accounts/partners만 실제로 이 lost-update 위험이 있었다). PMS 프로젝트
// 수정(`/api/pms/projects/:id`)이 이미 쓰는 것과 동일한 `expectedUpdatedAt` 옵트인 CAS
// 패턴을 그대로 따른다 — 안 보내는(구버전) 클라이언트는 기존과 동일하게 동작한다.
function _acctConflict(res, kind, key, record) {
  return res.status(409).json({
    ok: false, code: kind,
    message: "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.",
    [key]: record,
  });
}
// ── 회계 마스터 수정의 낙관적 락 필수화 ─────────────────────────────────────────
// 계정과목·거래처·전표 템플릿의 "기존 레코드 수정"은 화면이 열릴 때 본 revision(updatedAt)을
// 반드시 함께 보내야 한다. 예전에는 expectedUpdatedAt이 없으면 조건 없이 덮어썼는데(구버전
// 캐시 탭·API 직접 호출), 그 경우 두 관리자가 동시에 같은 레코드를 고치면 앞선 변경이
// 조용히 사라졌다. 키 자체가 없으면 428, 값이 다르면 409(최신본 포함). updatedAt이 아직
// 없는 레거시 레코드는 빈 문자열("")이 "최신"이므로 화면은 `updatedAt ?? ""`를 보낸다.
function _acctRevisionMissing(expected) { return expected === undefined || expected === null; }
function _acctRevisionMatches(current, expected) { return String(current?.updatedAt ?? "") === String(expected ?? ""); }
function _acctRevisionRequired(res, label) {
  return res.status(428).json({ ok: false, code: "ACCT_REVISION_REQUIRED",
    message: `${label} 수정에는 화면을 연 시점의 최신 정보(expectedUpdatedAt)가 필요합니다. 화면을 새로고침한 뒤 다시 시도하세요.` });
}
app.post("/api/accounting/accounts", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const { id, code, name, type, category, costCategory: costCategoryRaw, costSubType: costSubTypeRaw, active = true, user, expectedUpdatedAt } = req.body || {};
    const normalizedCode = String(code || "").trim();
    const normalizedName = String(name || "").trim();
    const normalizedCategory = String(category || "").trim();
    const allowedTypes = new Set(["asset", "liability", "equity", "revenue", "expense"]);
    if (!normalizedCode || !normalizedName || !type)
      return res.status(400).json({ ok: false, message: "계정코드, 계정명, 구분은 필수입니다." });
    if (!/^[A-Za-z0-9._-]{1,30}$/.test(normalizedCode))
      return res.status(400).json({ ok: false, message: "계정코드는 영문·숫자·점·밑줄·하이픈으로 30자 이내여야 합니다." });
    if (normalizedName.length > 80 || normalizedCategory.length > 80)
      return res.status(400).json({ ok: false, message: "계정명과 분류는 각각 80자 이내로 입력하세요." });
    if (!allowedTypes.has(type))
      return res.status(400).json({ ok: false, message: "지원하지 않는 계정 구분입니다." });
    // 원가구분: "mfg"(제조원가)|"sga"(판관비)|null. costSubType은 costCategory가 "mfg"일 때만
    // 의미가 있으므로 그 외에는 항상 null로 정규화한다(원가명세서 집계 로직이 이 불변조건에 의존).
    const costCategory = ["mfg", "sga"].includes(costCategoryRaw) ? costCategoryRaw : null;
    const costSubType = costCategory === "mfg" && ["material", "labor", "overhead"].includes(costSubTypeRaw) ? costSubTypeRaw : null;
    const accId = id || `acc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (USE_JSON_FILE) {
      const idx = _fileAccounting.accounts.findIndex(a => a.id === accId);
      // 계정코드는 회사 내에서 유일해야 한다 — 그렇지 않으면 같은 코드를 가리키는
      // 서로 다른 계정이 여러 개 생겨(예: "TEST-100"이 3건) 전표 계정 선택·집계에서
      // 어느 것을 골랐는지 알 수 없는 혼란이 생긴다(실측 재현으로 발견).
      const dup = _fileAccounting.accounts.find(a => a.id !== accId && !a.isDeleted && String(a.code).toLowerCase() === normalizedCode.toLowerCase());
      if (dup) return res.status(400).json({ ok: false, message: `이미 사용 중인 계정코드입니다: ${normalizedCode} (${dup.name})` });
      if (idx >= 0 && _acctRevisionMissing(expectedUpdatedAt)) return _acctRevisionRequired(res, "계정과목");
      if (idx >= 0 && !_acctRevisionMatches(_fileAccounting.accounts[idx], expectedUpdatedAt)) {
        return _acctConflict(res, "ACCT_ACCOUNT_CONFLICT", "account", _fileAccounting.accounts[idx]);
      }
      const prevHist = idx >= 0 ? (_fileAccounting.accounts[idx].history || []) : [];
      const histEntry = { action: idx >= 0 ? "update" : "create", user: user || "unknown", at: new Date().toISOString() };
      const acc = { id: accId, code: normalizedCode, name: normalizedName, type, category: normalizedCategory, costCategory, costSubType, active: active !== false, history: [...prevHist, histEntry], updatedAt: histEntry.at };
      if (idx >= 0) _fileAccounting.accounts[idx] = acc; else _fileAccounting.accounts.push(acc);
      _saveFileAccounting();
      return res.json({ ok: true, account: acc });
    }
    const companyId = req.auth.companyId || null;
    const { rows: dupRows } = await pool.query(
      "SELECT data FROM accounts WHERE id <> $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL) AND LOWER(data->>'code') = LOWER($3) LIMIT 1",
      [accId, companyId, normalizedCode]
    );
    if (dupRows.length) return res.status(400).json({ ok: false, message: `이미 사용 중인 계정코드입니다: ${normalizedCode} (${dupRows[0].data.name})` });
    const { rows: prevRows } = await pool.query(
      "SELECT data FROM accounts WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [accId, companyId]
    );
    if (prevRows.length && _acctRevisionMissing(expectedUpdatedAt)) return _acctRevisionRequired(res, "계정과목");
    const prevHist = prevRows.length ? (prevRows[0].data.history || []) : [];
    const histEntry = { action: prevRows.length ? "update" : "create", user: user || "unknown", at: new Date().toISOString() };
    const acc = { id: accId, code: normalizedCode, name: normalizedName, type, category: normalizedCategory, costCategory, costSubType, active: active !== false, history: [...prevHist, histEntry], updatedAt: histEntry.at };
    if (prevRows.length) {
      // 위 SELECT는 조기 오류 메시지용일 뿐, 진짜 CAS는 이 UPDATE의 WHERE절이 원자적으로
      // 담당한다(PMS 프로젝트 수정과 동일한 원칙) — SELECT와 쓰기 사이의 시간차 동안 다른
      // 요청이 끼어드는 race는 WHERE절 자체가 그 순간의 실제 행 상태를 다시 확인하므로
      // 안전하다. expectedUpdatedAt을 안 보낸(구버전) 요청은 위에서 428로 거부한다.
      const updateParams = [accId, acc, companyId];
      let sql = "UPDATE accounts SET data = $2, updated_at = NOW() WHERE id = $1 AND (company_id = $3 OR company_id IS NULL)";
      updateParams.push(String(expectedUpdatedAt ?? "")); sql += " AND COALESCE(data->>'updatedAt','') = $4";
      const result = await pool.query(sql, updateParams);
      if (!result.rowCount) {
        const { rows: latestRows } = await pool.query(
          "SELECT data FROM accounts WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [accId, companyId]
        );
        return _acctConflict(res, "ACCT_ACCOUNT_CONFLICT", "account", latestRows[0]?.data || null);
      }
    } else {
      await pool.query("INSERT INTO accounts (id, company_id, data) VALUES ($1,$2,$3)", [accId, companyId, acc]);
    }
    res.json({ ok: true, account: acc });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/accounts/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    if (USE_JSON_FILE) {
      const used = _fileAccounting.vouchers.some(v => (v.lines || []).some(l => l.accountId === id));
      if (used) return res.status(400).json({ ok: false, message: "전표에서 사용 중인 계정과목은 삭제할 수 없습니다. 비활성화를 이용하세요." });
      _fileAccounting.accounts = _fileAccounting.accounts.filter(a => a.id !== id);
      _saveFileAccounting();
      return res.json({ ok: true });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT 1 FROM vouchers WHERE data->'lines' @> $1::jsonb AND (company_id = $2 OR company_id IS NULL) LIMIT 1",
      [JSON.stringify([{ accountId: id }]), companyId]
    );
    if (rows.length) return res.status(400).json({ ok: false, message: "전표에서 사용 중인 계정과목은 삭제할 수 없습니다. 비활성화를 이용하세요." });
    await pool.query(
      "UPDATE accounts SET is_deleted = TRUE WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 전표 (Journal vouchers) ──────────────────────────────────────────────────
// dbClient: 호출부가 이미 FOR UPDATE 잠금을 쥔 트랜잭션 안에서 이 함수를 호출하는 경우
// (예: RCPS/고정자산 상각전표 발행이 _issuePostedVoucher()에 externalClient를 넘길 때) 그
// client를 그대로 재사용해야 한다 — 항상 pool.query()로 새 커넥션을 요청하면, 동시 요청이
// 많아 풀(max 20)이 전부 그 잠금 트랜잭션들로 채워졌을 때 이 추가 조회가 빈 커넥션을 영원히
// 기다리는 자기교착에 빠진다(채용 모듈 _pgLockedUpdate·budget.js getTeamDept()에서 이미
// 겪은 것과 동일한 클래스 — 실측: 동시 25건 발행 시 24건이 5초 뒤 커넥션 타임아웃으로 실패).
async function _getAccountsList(companyId, dbClient) {
  if (USE_JSON_FILE) return _fileAccounting.accounts;
  const { rows } = await (dbClient || pool).query(
    "SELECT id, data FROM accounts WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId || null]
  );
  return rows.map(r => ({ id: r.id, ...r.data }));
}
async function _getPartnersList(companyId, dbClient) {
  if (USE_JSON_FILE) return _fileAccounting.partners;
  const { rows } = await (dbClient || pool).query(
    "SELECT id, data FROM partners WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId || null]
  );
  return rows.map(r => ({ id: r.id, ...r.data }));
}
// 견적서 출고/발주서 입고 시 자동 발행되는 세금계산서에 거래처 마스터의 사업자번호를 채워 넣는다.
// (수동 발행 세금계산서는 클라이언트가 거래처 선택 시 자동으로 채워 보내지만, 자동 발행 경로는
// 거래처 마스터를 조회하지 않고 항상 빈 문자열을 넣고 있어 거래처 정보 불일치가 발생했었다.)
async function _lookupPartnerBizNo(partnerId, companyId, dbClient) {
  if (!partnerId) return "";
  if (USE_JSON_FILE) {
    const p = _fileAccounting.partners.find(p => p.id === partnerId);
    return p?.bizNo || "";
  }
  const { rows } = await (dbClient || pool).query(
    "SELECT data FROM partners WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [partnerId, companyId || null]
  );
  return rows[0]?.data?.bizNo || "";
}
// 전표 유형(category) — 기본 카테고리(general/purchase/sales/payroll/expense/adjustment) 중
// 하나이거나, 사용자가 "기타" 선택 후 직접 입력한 자유 텍스트도 그대로 허용한다(고정된 값만
// 강제하면 회사마다 다른 전표 관행을 못 담으므로 "기본값 있음 + 커스텀 가능" 원칙을 따른다).
// 값이 없거나 비정상(문자열이 아님 등)이면 "일반"(general)으로 안전하게 기본값 처리한다.
function _normalizeVoucherCategory(category) {
  if (typeof category !== "string") return "general";
  const trimmed = category.trim();
  return trimmed ? trimmed.slice(0, 30) : "general";
}
function _validateVoucherLines(lines, accounts) {
  if (!Array.isArray(lines) || lines.length < 2) return "전표에는 2개 이상의 분개 라인이 필요합니다.";
  if (lines.length > 50) return "전표 분개 라인은 최대 50개까지 입력할 수 있습니다.";
  const accById = new Map(accounts.map(a => [a.id, a]));
  for (const l of lines) {
    const acc = accById.get(l.accountId);
    if (!acc) return `존재하지 않는 계정과목입니다: ${l.accountId}`;
    if (acc.active === false) return `미사용 처리된 계정과목은 전표에 사용할 수 없습니다: ${acc.code} ${acc.name}`;
    const debit = Number(l.debit || 0), credit = Number(l.credit || 0);
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) return "차변·대변은 0 이상의 숫자로 입력하세요.";
    if (debit > 999999999999 || credit > 999999999999) return "한 라인의 금액은 999,999,999,999 이하로 입력하세요.";
    if (debit > 0 && credit > 0) return "한 라인에 차변과 대변을 동시에 입력할 수 없습니다.";
    if (debit <= 0 && credit <= 0) return "각 분개 라인에는 차변 또는 대변 금액이 필요합니다.";
    if (String(l.memo || "").length > 120) return "분개 비고는 120자 이내로 입력하세요.";
  }
  const debitSum = _round2(lines.reduce((s, l) => s + (Number(l.debit) || 0), 0));
  const creditSum = _round2(lines.reduce((s, l) => s + (Number(l.credit) || 0), 0));
  if (debitSum !== creditSum) return `차변 합계(${debitSum})와 대변 합계(${creditSum})가 일치하지 않습니다.`;
  if (debitSum <= 0) return "전표 금액은 0보다 커야 합니다.";
  return null;
}

function _sanitizeVoucherTemplate(body, accounts, previous) {
  const name = String(body?.name || "").trim();
  const description = String(body?.description || "").trim();
  const category = String(body?.category || "기타").trim();
  const rawLines = Array.isArray(body?.lines) ? body.lines : [];
  if (name.length < 2 || name.length > 80) return { error: "템플릿명은 2~80자로 입력하세요." };
  if (description.length > 300 || category.length > 40) return { error: "설명 또는 카테고리가 너무 깁니다." };
  if (rawLines.length < 2 || rawLines.length > 20) return { error: "분개 템플릿은 2~20개 라인으로 구성하세요." };
  const activeByCode = new Map(accounts.filter(a => a.active !== false).map(a => [String(a.code), a]));
  const lines = [];
  for (const line of rawLines) {
    const accountCode = String(line?.accountCode || "").trim();
    const side = line?.side === "credit" ? "credit" : line?.side === "debit" ? "debit" : "";
    const memo = String(line?.memo || "").trim();
    if (!activeByCode.has(accountCode)) return { error: `사용 가능한 계정코드가 아닙니다: ${accountCode || "(비어 있음)"}` };
    if (!side) return { error: "각 템플릿 라인의 차변/대변 구분을 선택하세요." };
    if (memo.length > 120) return { error: "라인 비고는 120자 이내로 입력하세요." };
    lines.push({ accountCode, side, memo });
  }
  if (!lines.some(l => l.side === "debit") || !lines.some(l => l.side === "credit")) {
    return { error: "템플릿에는 차변과 대변 라인이 각각 하나 이상 필요합니다." };
  }
  const now = new Date().toISOString();
  return { template: {
    id: previous?.id || `vt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name, description, category, lines,
    createdAt: previous?.createdAt || now, createdBy: previous?.createdBy || String(body?.user || "unknown"),
    updatedAt: now, updatedBy: String(body?.user || "unknown"),
  } };
}

app.get("/api/accounting/voucher-templates", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, templates: _fileAccounting.voucherTemplates || [] });
    const { rows } = await pool.query(
      "SELECT data FROM accounting_templates WHERE company_id = $1 AND is_deleted = FALSE ORDER BY data->>'category', data->>'name'",
      [req.auth.companyId]
    );
    res.json({ ok: true, templates: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/voucher-templates", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const id = req.body?.id ? String(req.body.id) : null;
    const accounts = await _getAccountsList(companyId);
    if (USE_JSON_FILE) {
      const previous = id ? (_fileAccounting.voucherTemplates || []).find(t => t.id === id) : null;
      if (id && !previous) return res.status(404).json({ ok: false, message: "전표 템플릿을 찾을 수 없습니다." });
      if (previous && _acctRevisionMissing(req.body?.expectedUpdatedAt)) return _acctRevisionRequired(res, "전표 템플릿");
      if (previous && !_acctRevisionMatches(previous, req.body?.expectedUpdatedAt)) {
        return res.status(409).json({ ok: false, code: "VOUCHER_TEMPLATE_CONFLICT", message: "다른 사용자가 템플릿을 먼저 수정했습니다.", template: previous });
      }
      const built = _sanitizeVoucherTemplate({ ...req.body, user: req.auth.loginId || req.auth.empId }, accounts, previous);
      if (built.error) return res.status(400).json({ ok: false, message: built.error });
      const list = _fileAccounting.voucherTemplates || (_fileAccounting.voucherTemplates = []);
      const idx = previous ? list.findIndex(t => t.id === previous.id) : -1;
      if (idx >= 0) list[idx] = built.template; else list.push(built.template);
      _saveFileAccounting();
      return res.json({ ok: true, template: built.template });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let previous = null;
      if (id) {
        const { rows } = await client.query(
          "SELECT data FROM accounting_templates WHERE company_id = $1 AND id = $2 AND is_deleted = FALSE FOR UPDATE", [companyId, id]
        );
        if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: "전표 템플릿을 찾을 수 없습니다." }); }
        previous = rows[0].data;
        if (_acctRevisionMissing(req.body?.expectedUpdatedAt)) { await client.query("ROLLBACK"); return _acctRevisionRequired(res, "전표 템플릿"); }
        if (!_acctRevisionMatches(previous, req.body?.expectedUpdatedAt)) {
          await client.query("ROLLBACK");
          return res.status(409).json({ ok: false, code: "VOUCHER_TEMPLATE_CONFLICT", message: "다른 사용자가 템플릿을 먼저 수정했습니다.", template: previous });
        }
      }
      const built = _sanitizeVoucherTemplate({ ...req.body, user: req.auth.loginId || req.auth.empId }, accounts, previous);
      if (built.error) { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: built.error }); }
      await client.query(
        `INSERT INTO accounting_templates (company_id,id,data,is_deleted,updated_at) VALUES ($1,$2,$3,FALSE,NOW())
         ON CONFLICT (company_id,id) DO UPDATE SET data=$3,is_deleted=FALSE,updated_at=NOW()`,
        [companyId, built.template.id, built.template]
      );
      await client.query("COMMIT");
      return res.json({ ok: true, template: built.template });
    } catch (e) { try { await client.query("ROLLBACK"); } catch {} throw e; }
    finally { client.release(); }
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.delete("/api/accounting/voucher-templates/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = String(req.params.id);
    if (USE_JSON_FILE) {
      const before = (_fileAccounting.voucherTemplates || []).length;
      _fileAccounting.voucherTemplates = (_fileAccounting.voucherTemplates || []).filter(t => t.id !== id);
      if (_fileAccounting.voucherTemplates.length === before) return res.status(404).json({ ok: false, message: "전표 템플릿을 찾을 수 없습니다." });
      _saveFileAccounting(); return res.json({ ok: true });
    }
    const result = await pool.query(
      "UPDATE accounting_templates SET is_deleted=TRUE,updated_at=NOW() WHERE company_id=$1 AND id=$2 AND is_deleted=FALSE",
      [req.auth.companyId, id]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, message: "전표 템플릿을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 경비 지급은 전표 생성과 청구 상태 변경을 하나의 업무 명령으로 처리한다.
// PostgreSQL은 동일 트랜잭션, JSON 파일 모드는 전표에 sourceExpenseClaimId를 남겨
// 두 파일 사이에서 프로세스가 종료되어도 재시도 시 기존 전표를 찾아 완료한다.
app.post("/api/hr/expense-claims/:id/pay", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!await requireStoredMenuPermission(req, res, "expense-admin")) return;
  const companyId = req.auth.companyId || null;
  const claimId = String(req.params.id || "");
  const date = req.body?.date;
  const method = req.body?.method;
  const makeVoucher = req.body?.makeVoucher === true;
  if (!claimId || claimId.length > 100 || !_isValidDateStr(date) || !["계좌이체", "급여 합산", "현금"].includes(method)) {
    return res.status(400).json({ ok: false, message: "지급일 또는 지급 방법이 올바르지 않습니다." });
  }
  if (makeVoucher && !requireFeature(req, res, "acct")) return;
  if (makeVoucher && !await requireStoredMenuPermission(req, res, "acct-vouchers")) return;
  const debitAccountId = String(req.body?.debitAccountId || "");
  const creditAccountId = String(req.body?.creditAccountId || "");
  if (makeVoucher && (!debitAccountId || !creditAccountId || debitAccountId === creditAccountId)) {
    return res.status(400).json({ ok: false, message: "차변·대변 계정과목을 각각 선택하세요." });
  }
  const responseFor = (claim, voucher, version) => ({ ok: true, claim, voucher: voucher || null, version });
  const hasPayableAmount = claim => {
    const amount = Number(claim.total);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999 || _round2(amount) !== amount) return false;
    if (!Array.isArray(claim.items) || !claim.items.length) return true; // 레거시 청구의 합계 기록도 지원
    const itemAmounts = claim.items.map(item => Number(item?.amount));
    return itemAmounts.every(value => Number.isFinite(value) && value > 0 && _round2(value) === value) &&
      _round2(itemAmounts.reduce((sum, value) => sum + value, 0)) === amount;
  };
  const buildPayment = (claim, voucher) => ({
    ...claim, status: "paid", paidAt: date, payMethod: method, paidBy: _actorLabel(req),
    // 임시 전표에는 아직 확정 번호가 없다. 표시용 문자열을 원장 데이터에 저장하지 않는다.
    voucherId: voucher?.id || null, voucherNo: voucher?.voucherNo || null,
    updatedAt: new Date().toISOString(),
  });
  const buildVoucher = claim => {
    const amount = Number(claim.total);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999 || _round2(amount) !== amount) return null;
    const title = String(claim.title || "");
    const empName = String(claim.empName || "");
    return {
      id: `v_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`,
      voucherNo: null, status: "draft", date,
      description: `경비정산 - ${empName} ${title}`.trim().slice(0, 200),
      partner: empName.slice(0, 120), partnerId: null, category: "expense",
      lines: [
        { accountId: debitAccountId, debit: amount, credit: 0, memo: title.slice(0, 120) },
        { accountId: creditAccountId, debit: 0, credit: amount, memo: `경비지급(${method})` },
      ], amount, sourceExpenseClaimId: claimId,
      createdBy: req.auth.loginId || req.auth.empId || "unknown", createdAt: new Date().toISOString(),
    };
  };
  const matchesExistingVoucher = (voucher, claim) => !voucher || (
    voucher.status !== "void" && Number(voucher.amount) === Number(claim.total) &&
    voucher.date === date &&
    String(voucher.lines?.[0]?.accountId) === debitAccountId &&
    String(voucher.lines?.[1]?.accountId) === creditAccountId &&
    voucher.lines?.[1]?.memo === `경비지급(${method})`
  );
  const matchesPaidResult = (claim, voucher) => claim.paidAt === date && claim.payMethod === method &&
    Boolean(voucher) === makeVoucher && (!voucher || matchesExistingVoucher(voucher, claim));
  const validatePaymentVoucher = (voucher, accounts) => {
    const lineError = _validateVoucherLines(voucher.lines, accounts);
    if (lineError) return lineError;
    const debitAccount = accounts.find(a => String(a.id) === debitAccountId);
    const creditAccount = accounts.find(a => String(a.id) === creditAccountId);
    if (debitAccount?.type !== "expense" || !["asset", "liability"].includes(creditAccount?.type)) {
      return "경비 차변은 비용 계정, 대변은 자산 또는 부채 계정이어야 합니다.";
    }
    return null;
  };
  try {
    await _withSaveLock(() => _withDistributedSaveLock(companyId, async lockClient => {
      if (USE_JSON_FILE) {
        const claim = (_fileStore.expenseClaims || []).find(c => String(c.id) === claimId);
        if (!claim) return res.status(404).json({ ok: false, message: "경비 청구를 찾을 수 없습니다." });
        const existing = _fileAccounting.vouchers.find(v => String(v.sourceExpenseClaimId) === claimId);
        if (claim.status === "paid") {
          const voucher = _fileAccounting.vouchers.find(v => v.id === claim.voucherId) || existing;
          if (!matchesPaidResult(claim, voucher)) return res.status(409).json({ ok: false, message: "이미 처리된 지급 조건과 다릅니다. 지급 내역을 확인하세요." });
          return res.json(responseFor(claim, voucher, _getVersion(companyId)));
        }
        if (claim.status !== "approved") return res.status(409).json({ ok: false, message: "승인된 청구만 지급할 수 있습니다." });
        if (!hasPayableAmount(claim)) return res.status(400).json({ ok: false, message: "청구 금액이 올바르지 않습니다." });
        if (claim.voucherId && !existing) return res.status(409).json({ ok: false, message: "기존 연결 전표를 확인한 뒤 다시 시도하세요." });
        if (existing && !matchesExistingVoucher(existing, claim))
          return res.status(409).json({ ok: false, message: "기존 전표와 지급 조건이 달라 수동 확인이 필요합니다." });
        if (existing && !makeVoucher) return res.status(409).json({ ok: false, message: "이미 생성된 전표가 있습니다. 전표를 포함해 지급을 재시도하세요." });
        let voucher = existing || null;
        if (makeVoucher && !voucher) {
          voucher = buildVoucher(claim);
          if (!voucher) return res.status(400).json({ ok: false, message: "청구 금액이 올바르지 않습니다." });
          const lineError = validatePaymentVoucher(voucher, await _getAccountsList(companyId));
          if (lineError) return res.status(400).json({ ok: false, message: lineError });
          _fileAccounting.vouchers.push(voucher);
          try { _saveFileAccounting(); }
          catch (e) { _fileAccounting.vouchers.pop(); throw e; }
          if (process.env.NODE_ENV === "test" && req.get("X-Test-Expense-Pay-Fail-After-Voucher") === "1") {
            throw new Error("TEST_EXPENSE_PAY_FAIL_AFTER_VOUCHER");
          }
        }
        const paid = buildPayment(claim, voucher);
        const nextVersion = _getVersion(companyId) + 1;
        const nextStore = { ..._fileStore,
          expenseClaims: (_fileStore.expenseClaims || []).map(c => String(c.id) === claimId ? paid : c),
          _version: nextVersion };
        _atomicWriteFileSync(JSON_FILE, JSON.stringify(nextStore, null, 2));
        _fileStore = nextStore;
        _setVersion(companyId, nextVersion, new Date().toISOString());
        broadcastSSE("data_updated", { version: nextVersion }, null, companyId);
        return res.json(responseFor(paid, voucher, nextVersion));
      }
      await _runPgIdempotentCommand(req, res, async client => {
        const { rows } = await client.query(
          "SELECT data FROM app_collections WHERE company_id=$1 AND collection='expenseClaims' AND id=$2 FOR UPDATE",
          [companyId, claimId]
        );
        const claim = rows[0]?.data;
        if (!claim) return { status: 404, body: { ok: false, message: "경비 청구를 찾을 수 없습니다." } };
        const prior = await client.query(
          "SELECT data FROM vouchers WHERE company_id=$1 AND data->>'sourceExpenseClaimId'=$2 LIMIT 1",
          [companyId, claimId]
        );
        const existing = prior.rows[0]?.data || null;
        if (claim.status === "paid") {
          if (!matchesPaidResult(claim, existing)) return { status: 409, body: { ok: false, message: "이미 처리된 지급 조건과 다릅니다. 지급 내역을 확인하세요." } };
          return { body: responseFor(claim, existing, _getVersion(companyId)) };
        }
        if (claim.status !== "approved") return { status: 409, body: { ok: false, message: "승인된 청구만 지급할 수 있습니다." } };
        if (!hasPayableAmount(claim)) return { status: 400, body: { ok: false, message: "청구 금액이 올바르지 않습니다." } };
        if (claim.voucherId && !existing) return { status: 409, body: { ok: false, message: "기존 연결 전표를 확인한 뒤 다시 시도하세요." } };
        if (existing && !matchesExistingVoucher(existing, claim))
          return { status: 409, body: { ok: false, message: "기존 전표와 지급 조건이 달라 수동 확인이 필요합니다." } };
        if (existing && !makeVoucher) return { status: 409, body: { ok: false, message: "이미 생성된 전표가 있습니다. 전표를 포함해 지급을 재시도하세요." } };
        let voucher = existing;
        if (makeVoucher && !voucher) {
          voucher = buildVoucher(claim);
          if (!voucher) return { status: 400, body: { ok: false, message: "청구 금액이 올바르지 않습니다." } };
          const lineError = validatePaymentVoucher(voucher, await _getAccountsList(companyId, client));
          if (lineError) return { status: 400, body: { ok: false, message: lineError } };
          await client.query(
            "INSERT INTO vouchers (id, voucher_no, voucher_date, status, data, company_id) VALUES ($1,$2,$3,'draft',$4,$5)",
            [voucher.id, `DRAFT-${voucher.id}`, date, voucher, companyId]
          );
        }
        const paid = buildPayment(claim, voucher);
        await client.query(
          "UPDATE app_collections SET data=$3, updated_at=NOW() WHERE company_id=$1 AND collection='expenseClaims' AND id=$2",
          [companyId, claimId, paid]
        );
        const versionResult = await client.query(
          "INSERT INTO app_meta (key,value) VALUES ($1,'1') ON CONFLICT (key) DO UPDATE SET value=(app_meta.value::bigint+1)::text RETURNING value",
          [`data_version:${_scopeKey(companyId)}`]
        );
        return { body: responseFor(paid, voucher, Number(versionResult.rows[0].value)) };
      }, lockClient);
      await _refreshVersionFromDb(companyId, lockClient);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        broadcastSSE("data_updated", { version: _getVersion(companyId) }, null, companyId);
      }
    }));
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 500).json({ ok: false, code: e.code || "EXPENSE_PAYMENT_FAILED", message: e.status ? e.message : _safeErrMsg(e) });
  }
});

app.get("/api/accounting/vouchers", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const year = req.query.year ? parseInt(req.query.year) : null;
    if (USE_JSON_FILE) {
      let list = _fileAccounting.vouchers;
      if (year) list = list.filter(v => new Date(v.date).getFullYear() === year);
      return res.json({ ok: true, vouchers: list.sort((a, b) => b.date.localeCompare(a.date)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = year
      ? await pool.query("SELECT data FROM vouchers WHERE EXTRACT(YEAR FROM voucher_date) = $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY voucher_date DESC", [year, companyId])
      : await pool.query("SELECT data FROM vouchers WHERE (company_id = $1 OR company_id IS NULL) ORDER BY voucher_date DESC", [companyId]);
    res.json({ ok: true, vouchers: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/vouchers", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { date, description, partner, partnerId, lines, category } = req.body || {};
    const createdBy = req.auth.loginId || req.auth.empId || "unknown";
    if (!_isValidDateStr(date))
      return res.status(400).json({ ok: false, message: "전표일자를 올바른 날짜 형식으로 입력하세요." });
    if (!String(description || "").trim()) return res.status(400).json({ ok: false, message: "전표 내용은 필수입니다." });
    if (String(description).trim().length > 200) return res.status(400).json({ ok: false, message: "전표 내용은 200자 이내로 입력하세요." });
    if (String(partner || "").trim().length > 120) return res.status(400).json({ ok: false, message: "거래처명은 120자 이내로 입력하세요." });
    const accounts = await _getAccountsList(companyId);
    const err = _validateVoucherLines(lines, accounts);
    if (err) return res.status(400).json({ ok: false, message: err });
    const debitSum = _round2(lines.reduce((s, l) => s + (Number(l.debit) || 0), 0));
    const voucher = {
      id: `v_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      voucherNo: null, status: "draft",
      date, description: String(description).trim(), partner: String(partner || "").trim(), partnerId: partnerId || null,
      category: _normalizeVoucherCategory(category),
      lines: lines.map(l => ({ accountId: l.accountId, debit: _round2(l.debit) || 0, credit: _round2(l.credit) || 0, memo: l.memo || "" })),
      amount: debitSum,
      createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
    };
    if (USE_JSON_FILE) {
      _fileAccounting.vouchers.push(voucher);
      _saveFileAccounting();
      return res.json({ ok: true, voucher });
    }
    return await _runPgIdempotentCommand(req, res, async client => {
      await client.query("INSERT INTO vouchers (id, voucher_no, voucher_date, status, data, company_id) VALUES ($1,$2,$3,'draft',$4,$5)",
        [voucher.id, `DRAFT-${voucher.id}`, date, voucher, companyId]);
      return { status: 200, body: { ok: true, voucher } };
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

function _syncExpenseVoucherNumberFile(voucher, companyId) {
  if (voucher?.status !== "posted" || !voucher.voucherNo) return false;
  const claims = _fileStore.expenseClaims || [];
  if (!claims.some(c => c?.status === "paid" && String(c.voucherId) === String(voucher.id) && c.voucherNo !== voucher.voucherNo)) return false;
  const nextVersion = _getVersion(companyId) + 1;
  const nextStore = { ..._fileStore, _version: nextVersion,
    expenseClaims: claims.map(c => c?.status === "paid" && String(c.voucherId) === String(voucher.id)
      ? { ...c, voucherNo: voucher.voucherNo } : c) };
  _atomicWriteFileSync(JSON_FILE, JSON.stringify(nextStore, null, 2));
  _fileStore = nextStore;
  _setVersion(companyId, nextVersion, new Date().toISOString());
  broadcastSSE("data_updated", { version: nextVersion }, null, companyId);
  return true;
}
app.post("/api/accounting/vouchers/:id/post", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const actorId = req.auth.loginId || req.auth.empId || "unknown";
    if (USE_JSON_FILE) {
      return await _withSaveLock(async () => {
      const v = _fileAccounting.vouchers.find(v => v.id === id);
      if (!v) return res.status(404).json({ ok: false, message: "전표를 찾을 수 없습니다." });
      if (v.status !== "draft") {
        // 회계 파일 저장 후 경비 파일 반영 전에 프로세스가 중단됐다면, 같은 전표의
        // 재요청에서 번호만 안전하게 복구한다. 확정 동작 자체는 반복하지 않는다.
        if (_syncExpenseVoucherNumberFile(v, companyId)) return res.json({ ok: true, voucher: v, reconciled: true });
        return res.status(400).json({ ok: false, message: "임시 저장 상태의 전표만 확정할 수 있습니다." });
      }
      if (!_isValidDateStr(v.date)) return res.status(400).json({ ok: false, message: "전표일자가 올바르지 않습니다." });
      const year = Number(v.date.slice(0, 4));
      const seq = _nextAcctSeq("voucherSeq", year);
      v.voucherNo = `JE-${year}-${String(seq).padStart(6, "0")}`;
      v.status = "posted";
      v.postedBy = actorId;
      v.postedAt = new Date().toISOString();
      _saveFileAccounting();
      _syncExpenseVoucherNumberFile(v, companyId);
      return res.json({ ok: true, voucher: v });
      });
    }
    let claimVersion = null;
    await _withDistributedSaveLock(companyId, async lockClient => {
      await _runPgIdempotentCommand(req, res, async client => {
        const { rows } = await client.query("SELECT data, status FROM vouchers WHERE id = $1 AND (company_id = $2 OR company_id IS NULL) FOR UPDATE", [id, companyId]);
        if (!rows.length) return { status: 404, body: { ok: false, message: "전표를 찾을 수 없습니다." } };
        if (rows[0].status !== "draft") return { status: 400, body: { ok: false, message: "임시 저장 상태의 전표만 확정할 수 있습니다." } };
        if (!_isValidDateStr(rows[0].data?.date)) return { status: 400, body: { ok: false, message: "전표일자가 올바르지 않습니다." } };
        const year = Number(rows[0].data.date.slice(0, 4));
        const { rows: seqRows } = await client.query(
          "INSERT INTO voucher_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = voucher_seq.seq + 1 RETURNING seq",
          [companyId, year]
        );
        const voucherNo = `JE-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
        const v = { ...rows[0].data, voucherNo, status: "posted", postedBy: actorId, postedAt: new Date().toISOString() };
        await client.query("UPDATE vouchers SET voucher_no = $2, status = 'posted', data = $3, updated_at = NOW() WHERE id = $1", [id, voucherNo, v]);
        const synced = await client.query(
          `UPDATE app_collections SET data=jsonb_set(data,'{voucherNo}',to_jsonb($3::text),true), updated_at=NOW()
           WHERE company_id=$2 AND collection='expenseClaims' AND data->>'voucherId'=$1
             AND data->>'status'='paid' AND data->>'voucherNo' IS DISTINCT FROM $3`,
          [id, companyId, voucherNo]
        );
        if (synced.rowCount) {
          const versionResult = await client.query(
            "INSERT INTO app_meta (key,value) VALUES ($1,'1') ON CONFLICT (key) DO UPDATE SET value=(app_meta.value::bigint+1)::text RETURNING value",
            [`data_version:${_scopeKey(companyId)}`]
          );
          claimVersion = Number(versionResult.rows[0].value);
        }
        return { status: 200, body: { ok: true, voucher: v } };
      }, lockClient);
      if (claimVersion !== null) {
        _setVersion(companyId, claimVersion, new Date().toISOString());
        broadcastSSE("data_updated", { version: claimVersion }, null, companyId);
      }
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 감가상각(고정자산)·유효이자율 상각(RCPS) 전표는 발행 시 해당 회차 스케줄을
// status:"posted" + voucherId로 표시한다. 그런데 전표 취소(void)는 전표 status만 바꾸고
// 스케줄은 건드리지 않아, 취소된 전표를 가리키는 스케줄이 영구히 "posted"로 남았다 —
// 그 회차는 재발행도 안 되고("이미 전표가 발행된 연도입니다"), 자산 삭제·취득조건 수정도
// "발행된 전표가 있다"는 이유로 막혀, 화면에서 되돌릴 방법이 전혀 없는 상태가 됐다.
// 전표를 취소하면 그 전표가 만든 스케줄 표시도 함께 되돌린다(취소의 자연스러운 역연산).
function _unpostScheduleRowsJson(voucherId) {
  let n = 0;
  for (const [store, save] of [[_fileAcctFixedAssets, _saveFileAcctFixedAssets], [_fileAcctRcps, _saveFileAcctRcps]]) {
    if (!store || !Array.isArray(store.schedule)) continue;
    let touched = false;
    for (const s of store.schedule) {
      if (s.voucherId === voucherId) {
        s.status = "pending"; s.voucherId = null; touched = true; n++;
      }
    }
    if (touched) save();
  }
  return n;
}
async function _unpostScheduleRowsPg(voucherId, companyId, client) {
  let n = 0;
  for (const table of ["fixed_asset_depreciation_schedule", "rcps_amortization_schedule"]) {
    const r = await client.query(
      `UPDATE ${table} SET data = data || jsonb_build_object('status','pending','voucherId',NULL), updated_at = NOW()
       WHERE data->>'voucherId' = $1 AND (company_id = $2 OR company_id IS NULL)`,
      [voucherId, companyId]
    );
    n += r.rowCount || 0;
  }
  return n;
}
app.post("/api/accounting/vouchers/:id/void", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const actorId = req.auth.loginId || req.auth.empId || "unknown";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason || reason.length > 500) return res.status(400).json({ ok: false, message: "취소 사유를 1~500자로 입력하세요." });
    if (USE_JSON_FILE) {
      const v = _fileAccounting.vouchers.find(v => v.id === id);
      if (!v) return res.status(404).json({ ok: false, message: "전표를 찾을 수 없습니다." });
      if (v.status !== "posted") return res.status(400).json({ ok: false, message: "확정된 전표만 취소할 수 있습니다." });
      if (v.sourceExpenseClaimId) return res.status(409).json({ ok: false, message: "경비 지급 전표는 청구 기록과 연결되어 있어 일반 취소할 수 없습니다." });
      v.status = "void"; v.voidReason = reason; v.voidedBy = actorId; v.voidedAt = new Date().toISOString();
      _saveFileAccounting();
      const unposted = _unpostScheduleRowsJson(id);
      return res.json({ ok: true, voucher: v, unpostedSchedules: unposted });
    }
    // 전표 취소와 스케줄 되돌리기는 한 트랜잭션이어야 한다 — 중간에 실패해 전표만 취소되면
    // 원래 고치려던 "되돌릴 수 없는 상태"가 그대로 다시 만들어진다.
    return await _runPgIdempotentCommand(req, res, async client => {
      const { rows } = await client.query("SELECT data FROM vouchers WHERE id = $1 AND status = 'posted' AND (company_id = $2 OR company_id IS NULL) FOR UPDATE", [id, companyId]);
      if (!rows.length) return { status: 400, body: { ok: false, message: "확정된 전표만 취소할 수 있습니다." } };
      if (rows[0].data.sourceExpenseClaimId) return { status: 409, body: { ok: false, message: "경비 지급 전표는 청구 기록과 연결되어 있어 일반 취소할 수 없습니다." } };
      const v = { ...rows[0].data, status: "void", voidReason: reason, voidedBy: actorId, voidedAt: new Date().toISOString() };
      await client.query("UPDATE vouchers SET status = 'void', data = $2, updated_at = NOW() WHERE id = $1", [id, v]);
      const unposted = await _unpostScheduleRowsPg(id, companyId, client);
      return { status: 200, body: { ok: true, voucher: v, unpostedSchedules: unposted } };
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.delete("/api/accounting/vouchers/:id", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    if (USE_JSON_FILE) {
      const v = _fileAccounting.vouchers.find(v => v.id === id);
      if (!v) return res.status(404).json({ ok: false, message: "전표를 찾을 수 없습니다." });
      if (v.status !== "draft") return res.status(400).json({ ok: false, message: "임시 저장 상태의 전표만 삭제할 수 있습니다." });
      if (v.sourceExpenseClaimId) return res.status(409).json({ ok: false, message: "경비 지급 전표는 청구 기록과 연결되어 있어 일반 삭제할 수 없습니다." });
      _fileAccounting.vouchers = _fileAccounting.vouchers.filter(v => v.id !== id);
      _saveFileAccounting();
      return res.json({ ok: true });
    }
    const deleted = await pool.query(
      "DELETE FROM vouchers WHERE id=$1 AND status='draft' AND (company_id=$2 OR company_id IS NULL) AND NOT (data ? 'sourceExpenseClaimId') RETURNING id",
      [id, companyId]
    );
    if (!deleted.rowCount) return res.status(409).json({ ok: false, message: "전표가 임시 상태가 아니거나 경비 청구와 연결되어 있어 삭제할 수 없습니다." });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 세금계산서 (사내 발행용) ──────────────────────────────────────────────────
// 품목별 할인율(%, 견적서 라인의 discountRate) — 공급가액 = 수량 × 단가 × (1 − 할인율).
function _lineDiscountRate(it) {
  const r = Number(it && it.discountRate);
  return Number.isFinite(r) && r > 0 ? Math.min(r, 100) : 0;
}
function _lineSupplyAmount(qty, unitPrice, rate) {
  return _round2((Number(qty) || 0) * (Number(unitPrice) || 0) * (1 - (Number(rate) || 0) / 100));
}
function _buildTaxInvoiceTotals(items) {
  const lines = (items || []).map(it => {
    const rate = _lineDiscountRate(it);
    const supplyAmount = _lineSupplyAmount(it.qty, it.unitPrice, rate);
    const taxAmount = _round2(supplyAmount * 0.1);
    const line = { name: it.name || "", qty: Number(it.qty) || 0, unitPrice: Number(it.unitPrice) || 0, supplyAmount, taxAmount };
    if (rate) line.discountRate = rate;
    return line;
  });
  const supplyTotal = _round2(lines.reduce((s, l) => s + l.supplyAmount, 0));
  const taxTotal = _round2(lines.reduce((s, l) => s + l.taxAmount, 0));
  return { lines, supplyTotal, taxTotal, grandTotal: _round2(supplyTotal + taxTotal) };
}

app.get("/api/accounting/tax-invoices", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const year = req.query.year ? parseInt(req.query.year) : null;
    if (USE_JSON_FILE) {
      let list = _fileAccounting.taxInvoices;
      if (year) list = list.filter(t => new Date(t.issueDate).getFullYear() === year);
      return res.json({ ok: true, taxInvoices: list.sort((a, b) => b.issueDate.localeCompare(a.issueDate)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = year
      ? await pool.query("SELECT data FROM tax_invoices WHERE EXTRACT(YEAR FROM issue_date) = $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY issue_date DESC", [year, companyId])
      : await pool.query("SELECT data FROM tax_invoices WHERE (company_id = $1 OR company_id IS NULL) ORDER BY issue_date DESC", [companyId]);
    res.json({ ok: true, taxInvoices: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/tax-invoices", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { issueDate, partnerId, partnerName, partnerBizNo, items, user: createdBy } = req.body || {};
    if (!issueDate || !partnerName) return res.status(400).json({ ok: false, message: "발행일과 거래처명은 필수입니다." });
    // 발행일이 "존재하기만 하면" 통과시키고 있어 파싱 불가능한 값도 그대로 들어왔다(고정자산
    // 취득일과 동일한 클래스의 버그, _isValidDateStr 주석 참고) — 실측: issueDate:"not-a-date"로
    // 발행하면 year=NaN이 되어 invoiceNo가 "TI-NaN-000001"로 발급되고, 조회(GET .../tax-invoices?
    // year=)의 연도 필터(new Date(t.issueDate).getFullYear()===year)가 NaN과는 절대 일치하지
    // 않아 이 세금계산서가 어떤 연도별 조회·부가세 신고자료(vat-report)에도 잡히지 않는
    // "존재하지만 영원히 안 보이는" 세금계산서가 됐다. YYYY-MM-DD 형식 검증 + 1900~2100년
    // 범위(실제 세금계산서 발행일로 있을 수 없는 극단값 차단, 정상 소급/미래 발행은 허용)로 제한.
    if (!_isValidDateStr(issueDate)) return res.status(400).json({ ok: false, message: "발행일이 올바른 날짜가 아닙니다(YYYY-MM-DD)." });
    const issueYear = new Date(issueDate).getFullYear();
    if (issueYear < 1900 || issueYear > 2100) return res.status(400).json({ ok: false, message: "발행일이 유효한 범위를 벗어났습니다(1900~2100년)." });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ ok: false, message: "품목을 1개 이상 입력하세요." });
    // 견적서·발주서·구매요청이 이미 쓰는 것과 동일한 검증(_validateItemLines) — 세금계산서만
    // 이 검사가 빠져있어 수량 0/음수·단가 음수인 품목도 그대로 통과해 마이너스 공급가액
    // 세금계산서가 발행될 수 있었다(2026-08-07 감사에서 견적/발주 쪽만 고쳤던 것과 같은 결함).
    const _itemErr = _validateItemLines(items);
    if (_itemErr) return res.status(400).json({ ok: false, message: _itemErr });
    const totals = _buildTaxInvoiceTotals(items);
    const year = new Date(issueDate).getFullYear();
    const direction = req.body.direction === "purchase" ? "purchase" : "sales";
    const inv = {
      id: `ti_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      invoiceNo: null, status: "issued", direction,
      issueDate, partnerId: partnerId || null, partnerName, partnerBizNo: partnerBizNo || "",
      ...totals,
      createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
    };
    if (USE_JSON_FILE) {
      const seq = _nextAcctSeq("taxInvoiceSeq", year);
      inv.invoiceNo = `TI-${year}-${String(seq).padStart(6, "0")}`;
      _fileAccounting.taxInvoices.push(inv);
      _saveFileAccounting();
      return res.json({ ok: true, taxInvoice: inv });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: seqRows } = await client.query(
        "INSERT INTO tax_invoice_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = tax_invoice_seq.seq + 1 RETURNING seq",
        [companyId, year]
      );
      inv.invoiceNo = `TI-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
      await client.query("INSERT INTO tax_invoices (id, invoice_no, issue_date, status, data, company_id) VALUES ($1,$2,$3,'issued',$4,$5)",
        [inv.id, inv.invoiceNo, issueDate, inv, companyId]);
      await client.query("COMMIT");
      res.json({ ok: true, taxInvoice: inv });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 반품과 연결된 수정세금계산서를 취소하면 재고는 이미 되돌아갔는데 세액만 원복돼 장부가 어긋난다.
const AMENDMENT_VOID_MSG = "반품 수정세금계산서는 취소할 수 없습니다. 반품 처리를 정정하려면 관리자에게 문의하세요.";
app.post("/api/accounting/tax-invoices/:id/void", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const reason = (req.body || {}).reason;
    if (!reason) return res.status(400).json({ ok: false, message: "취소 사유를 입력하세요." });
    if (USE_JSON_FILE) {
      const inv = _fileAccounting.taxInvoices.find(t => t.id === id);
      if (!inv) return res.status(404).json({ ok: false, message: "세금계산서를 찾을 수 없습니다." });
      if (inv.status !== "issued") return res.status(400).json({ ok: false, message: "발행된 세금계산서만 취소할 수 있습니다." });
      if (inv.invoiceKind === "amendment") return res.status(400).json({ ok: false, message: AMENDMENT_VOID_MSG });
      inv.status = "void"; inv.voidReason = reason; inv.voidedBy = req.body.user || "unknown"; inv.voidedAt = new Date().toISOString();
      _saveFileAccounting();
      return res.json({ ok: true, taxInvoice: inv });
    }
    const { rows } = await pool.query("SELECT data FROM tax_invoices WHERE id = $1 AND status = 'issued' AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    if (!rows.length) return res.status(400).json({ ok: false, message: "발행된 세금계산서만 취소할 수 있습니다." });
    if (rows[0].data.invoiceKind === "amendment") return res.status(400).json({ ok: false, message: AMENDMENT_VOID_MSG });
    const inv = { ...rows[0].data, status: "void", voidReason: reason, voidedBy: req.body.user || "unknown", voidedAt: new Date().toISOString() };
    await pool.query("UPDATE tax_invoices SET status = 'void', data = $2, updated_at = NOW() WHERE id = $1", [id, inv]);
    res.json({ ok: true, taxInvoice: inv });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 수금/지급 (AR/AP payments — 거래처별 미수·미지급 관리) ────────────────────
// JSON 모드: _fileAccounting.payments / PG 모드: app_collections(acctPayments)
// company_id (2단계, 2026-07-21 발견·수정): 이 3개 라우트는 loadData()/_persistDataLocked()를
// 거치지 않고 app_collections를 직접 쿼리하고 있어, 회사 스코프 배선 대상에서 완전히 누락돼
// 있었다 — 회사 B의 admin이 자기 회사에 로그인한 채로 이 API를 호출하면 회사 A를 포함한
// 전 회사의 수금/지급 내역(거래처명·금액)을 그대로 보고 삭제까지 할 수 있는 상태였다.
// acctPayments는 id에 `pay_${Date.now()}_${random}`을 쓰므로 회사 간 id 충돌 가능성은 사실상
// 없지만(실사용상 문제였던 건 id 충돌이 아니라 스코프 누락 그 자체), 그래도 다른 라우트들과
// 동일한 컬럼 구조(company_id가 PK의 일부)를 그대로 쓰므로 조회/쓰기/삭제 모두 일관되게
// company_id를 채워 넣는다.
app.get("/api/accounting/payments", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, payments: _fileAccounting.payments || [] });
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT data FROM app_collections WHERE collection = 'acctPayments' AND (company_id = $1 OR company_id IS NULL) ORDER BY created_at",
      [companyId]
    );
    res.json({ ok: true, payments: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/accounting/payments", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const { direction, date, partnerId, partnerName, amount, method, memo, taxInvoiceId, user } = req.body || {};
    if (!["in", "out"].includes(direction)) return res.status(400).json({ ok: false, message: "direction은 in(수금) 또는 out(지급)이어야 합니다." });
    if (!date || !partnerName || !(Number(amount) > 0)) return res.status(400).json({ ok: false, message: "일자, 거래처, 금액(0보다 큼)은 필수입니다." });
    if (!_isValidDateStr(date)) return res.status(400).json({ ok: false, message: "일자는 실제 존재하는 YYYY-MM-DD 형식이어야 합니다." });
    const payment = {
      id: `pay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      direction, date, partnerId: partnerId || null, partnerName,
      amount: _round2(amount), method: method || "계좌이체", memo: memo || "",
      taxInvoiceId: taxInvoiceId || null,
      createdBy: user || "unknown", createdAt: new Date().toISOString(),
    };
    if (USE_JSON_FILE) {
      if (!_fileAccounting.payments) _fileAccounting.payments = [];
      _fileAccounting.payments.push(payment);
      _saveFileAccounting();
      return res.json({ ok: true, payment });
    }
    const companyId = req.auth.companyId || null;
    await pool.query(
      "INSERT INTO app_collections (collection, id, company_id, data, updated_at) VALUES ('acctPayments',$1,$2,$3,NOW())",
      [payment.id, companyId, payment]
    );
    res.json({ ok: true, payment });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/accounting/payments/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    // 존재하지 않는 id로 삭제해도 200 {ok:true}를 돌려주고 있어(다른 모듈은 전부 404),
    // 화면은 "삭제되었습니다"를 띄우는데 실제로는 아무것도 지워지지 않은 상태와
    // 정상 삭제를 구분할 수 없었다. 실제로 지운 건수를 보고 판정한다.
    if (USE_JSON_FILE) {
      const before = (_fileAccounting.payments || []).length;
      _fileAccounting.payments = (_fileAccounting.payments || []).filter(p => p.id !== id);
      if (_fileAccounting.payments.length === before) {
        return res.status(404).json({ ok: false, message: "수금/지급 내역을 찾을 수 없습니다." });
      }
      _saveFileAccounting();
      return res.json({ ok: true });
    }
    const companyId = req.auth.companyId || null;
    const delRes = await pool.query(
      "DELETE FROM app_collections WHERE collection = 'acctPayments' AND id = $1 AND (company_id = $2 OR $2 IS NULL)",
      [id, companyId]
    );
    if (!delRes.rowCount) return res.status(404).json({ ok: false, message: "수금/지급 내역을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 거래처 (Business partners — customer/vendor master data) ─────────────────
app.get("/api/accounting/partners", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // 거래처 전체 조회(연락처·주소 등 개인정보 포함)는 "acct-partners" 페이지 전용 — 세금계산서
  // (acct-tax-invoices)·견적서/발주서(sales-quotations/sales-purchase-orders)·구매요청 전환
  // (inv-purchase-requests)·수금지급(acct-receivables)·전표(acct-vouchers) 등 거래처 "선택"만
  // 필요한 다른 화면은 전부 GET .../partners/picker(인증만 있으면 조회 가능)로 이전됐다.
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, partners: _fileAccounting.partners });
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM partners WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id", [companyId]
    );
    res.json({ ok: true, partners: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/partners", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { id, name, bizNo, ceoName, type, address, contactName, phone, email, registerReason, attachments, active = true, user, expectedUpdatedAt } = req.body || {};
    if (!name || !type)
      return res.status(400).json({ ok: false, message: "거래처명, 거래유형은 필수입니다." });
    // 사업자등록번호·이메일은 입력했을 때만(선택 항목이라 공란은 통과) 형식을 검증한다 —
    // 화면에서 놓친 오타를 여기서 한 번 더 걸러 "무엇을 어떻게 고쳐야 하는지" 구체적으로 안내한다.
    if (bizNo && !/^\d{3}-?\d{2}-?\d{5}$/.test(String(bizNo).trim()))
      return res.status(400).json({ ok: false, message: "사업자등록번호 형식이 올바르지 않습니다. 숫자 10자리(예: 123-45-67890)로 입력해주세요." });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim()))
      return res.status(400).json({ ok: false, message: "이메일 형식이 올바르지 않습니다. (예: name@company.com)" });
    const partnerId = id || `partner_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (USE_JSON_FILE) {
      const idx = _fileAccounting.partners.findIndex(p => p.id === partnerId);
      if (idx >= 0 && _acctRevisionMissing(expectedUpdatedAt)) return _acctRevisionRequired(res, "거래처");
      if (idx >= 0 && !_acctRevisionMatches(_fileAccounting.partners[idx], expectedUpdatedAt)) {
        return _acctConflict(res, "ACCT_PARTNER_CONFLICT", "partner", _fileAccounting.partners[idx]);
      }
      const prevHist = idx >= 0 ? (_fileAccounting.partners[idx].history || []) : [];
      const histEntry = { action: idx >= 0 ? "update" : "create", user: user || "unknown", at: new Date().toISOString() };
      const partner = {
        id: partnerId, name, bizNo: bizNo || "", ceoName: ceoName || "", type,
        address: address || "", contactName: contactName || "", phone: phone || "", email: email || "",
        registerReason: registerReason || (idx >= 0 ? _fileAccounting.partners[idx].registerReason : "") || "",
        attachments: attachments || (idx >= 0 ? _fileAccounting.partners[idx].attachments : []) || [],
        active, history: [...prevHist, histEntry], updatedAt: histEntry.at,
      };
      if (idx >= 0) _fileAccounting.partners[idx] = partner; else _fileAccounting.partners.push(partner);
      _saveFileAccounting();
      return res.json({ ok: true, partner });
    }
    const { rows: prevRows } = await pool.query(
      "SELECT data FROM partners WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [partnerId, companyId]
    );
    if (prevRows.length && _acctRevisionMissing(expectedUpdatedAt)) return _acctRevisionRequired(res, "거래처");
    const prevHist = prevRows.length ? (prevRows[0].data.history || []) : [];
    const histEntry = { action: prevRows.length ? "update" : "create", user: user || "unknown", at: new Date().toISOString() };
    const partner = {
      id: partnerId, name, bizNo: bizNo || "", ceoName: ceoName || "", type,
      address: address || "", contactName: contactName || "", phone: phone || "", email: email || "",
      registerReason: registerReason || (prevRows[0]?.data.registerReason) || "",
      attachments: attachments || (prevRows[0]?.data.attachments) || [],
      active, history: [...prevHist, histEntry], updatedAt: histEntry.at,
    };
    if (prevRows.length) {
      // accounts와 동일 원칙 — 진짜 CAS는 이 UPDATE의 WHERE절이 원자적으로 담당한다.
      const updateParams = [partnerId, partner, companyId];
      let sql = "UPDATE partners SET data = $2, updated_at = NOW() WHERE id = $1 AND (company_id = $3 OR company_id IS NULL)";
      updateParams.push(String(expectedUpdatedAt ?? "")); sql += " AND COALESCE(data->>'updatedAt','') = $4";
      const result = await pool.query(sql, updateParams);
      if (!result.rowCount) {
        const { rows: latestRows } = await pool.query(
          "SELECT data FROM partners WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [partnerId, companyId]
        );
        return _acctConflict(res, "ACCT_PARTNER_CONFLICT", "partner", latestRows[0]?.data || null);
      }
    } else {
      await pool.query("INSERT INTO partners (id, company_id, data) VALUES ($1,$2,$3)", [partnerId, companyId, partner]);
    }
    res.json({ ok: true, partner });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/partners/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    if (USE_JSON_FILE) {
      const used = _fileAccounting.vouchers.some(v => v.partnerId === id) || _fileAccounting.taxInvoices.some(t => t.partnerId === id);
      if (used) return res.status(400).json({ ok: false, message: "전표 또는 세금계산서에서 사용 중인 거래처는 삭제할 수 없습니다. 비활성화를 이용하세요." });
      _fileAccounting.partners = _fileAccounting.partners.filter(p => p.id !== id);
      _saveFileAccounting();
      return res.json({ ok: true });
    }
    const { rows: vRows } = await pool.query("SELECT 1 FROM vouchers WHERE data->>'partnerId' = $1 AND (company_id = $2 OR company_id IS NULL) LIMIT 1", [id, companyId]);
    const { rows: tRows } = await pool.query("SELECT 1 FROM tax_invoices WHERE data->>'partnerId' = $1 AND (company_id = $2 OR company_id IS NULL) LIMIT 1", [id, companyId]);
    if (vRows.length || tRows.length) return res.status(400).json({ ok: false, message: "전표 또는 세금계산서에서 사용 중인 거래처는 삭제할 수 없습니다. 비활성화를 이용하세요." });
    await pool.query("UPDATE partners SET is_deleted = TRUE WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 원가명세서 (Cost statement) ───────────────────────────────────────────────
// 계정과목에 태깅된 원가구분(costCategory/costSubType)을 기준으로, 확정(posted)된 전표의
// 분개 라인 중 원가계정에 해당하는 것만(costCategory가 null이 아닌 계정) 차변 금액으로 집계한다.
// 회계 리포트(시산표/월별 손익/거래처별 집계) — 예전엔 클라이언트가 이미 벌크로딩해둔
// acctVouchers/acctAccounts/acctTaxInvoices를 그대로 재계산했는데, 그 벌크로딩(GET
// .../vouchers 등)을 menuPerms로 좁히려면 이 리포트가 원본 레코드가 아니라 이미 집계된
// 결과만 받도록 먼저 바꿔야 한다(원가명세서/cost-statement가 이미 같은 패턴).
app.get("/api/accounting/reports", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "acct-reports")) return;
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const companyId = req.auth.companyId || null;
    let vouchers, invoices;
    if (USE_JSON_FILE) {
      vouchers = _fileAccounting.vouchers.filter(v => v.status === "posted" && new Date(v.date).getFullYear() === year);
      invoices = _fileAccounting.taxInvoices.filter(t => t.status === "issued" && new Date(t.issueDate).getFullYear() === year);
    } else {
      const { rows: vRows } = await pool.query(
        "SELECT data FROM vouchers WHERE status = 'posted' AND EXTRACT(YEAR FROM voucher_date) = $1 AND (company_id = $2 OR company_id IS NULL)",
        [year, companyId]
      );
      vouchers = vRows.map(r => r.data);
      const { rows: tRows } = await pool.query(
        "SELECT data FROM tax_invoices WHERE status = 'issued' AND EXTRACT(YEAR FROM issue_date) = $1 AND (company_id = $2 OR company_id IS NULL)",
        [year, companyId]
      );
      invoices = tRows.map(r => r.data);
    }
    const accounts = await _getAccountsList(companyId);
    const accById = new Map(accounts.map(a => [a.id, a]));
    const TYPE_LABEL = { asset: "자산", liability: "부채", equity: "자본", revenue: "수익", expense: "비용" };

    const trialSums = new Map();
    for (const v of vouchers) {
      for (const l of (v.lines || [])) {
        const prev = trialSums.get(l.accountId) || { debit: 0, credit: 0 };
        prev.debit = _round2(prev.debit + (Number(l.debit) || 0));
        prev.credit = _round2(prev.credit + (Number(l.credit) || 0));
        trialSums.set(l.accountId, prev);
      }
    }
    const trial = Array.from(trialSums.entries()).map(([accId, s]) => {
      const a = accById.get(accId);
      return { code: a?.code || "?", name: a?.name || accId, type: TYPE_LABEL[a?.type] || a?.type || "-", debit: s.debit, credit: s.credit };
    }).sort((a, b) => String(a.code).localeCompare(String(b.code)));

    const pnlByMonth = new Map();
    const partnerMap = new Map();
    for (const t of invoices) {
      const m = String(t.issueDate).slice(0, 7);
      const pm = pnlByMonth.get(m) || { sales: 0, purchase: 0 };
      const supply = t.supplyTotal || 0;
      if (t.direction === "purchase") pm.purchase = _round2(pm.purchase + supply);
      else pm.sales = _round2(pm.sales + supply);
      pnlByMonth.set(m, pm);

      const key = t.partnerName || "(미지정)";
      const pp = partnerMap.get(key) || { name: key, sales: 0, purchase: 0, salesCnt: 0, purchaseCnt: 0 };
      const grand = t.grandTotal || 0;
      if (t.direction === "purchase") { pp.purchase = _round2(pp.purchase + grand); pp.purchaseCnt++; }
      else { pp.sales = _round2(pp.sales + grand); pp.salesCnt++; }
      partnerMap.set(key, pp);
    }
    const pnl = Array.from(pnlByMonth.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, d]) => ({ month, sales: d.sales, purchase: d.purchase, profit: _round2(d.sales - d.purchase) }));
    const partners = Array.from(partnerMap.values()).sort((a, b) => (b.sales + b.purchase) - (a.sales + a.purchase));

    res.json({ ok: true, year, trial, pnl, partners });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/cost-statement", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ ok: false, message: "from, to 날짜 범위는 필수입니다." });
    const companyId = req.auth.companyId || null;
    let vouchers;
    if (USE_JSON_FILE) {
      vouchers = _fileAccounting.vouchers.filter(v => v.status === "posted" && v.date >= from && v.date <= to);
    } else {
      const { rows } = await pool.query(
        "SELECT data FROM vouchers WHERE status = 'posted' AND voucher_date BETWEEN $1 AND $2 AND (company_id = $3 OR company_id IS NULL)",
        [from, to, companyId]
      );
      vouchers = rows.map(r => r.data);
    }
    const accounts = await _getAccountsList(companyId);
    const accById = new Map(accounts.map(a => [a.id, a]));
    const mfg = { material: 0, labor: 0, overhead: 0, total: 0 };
    const sga = { total: 0 };
    const byAccountMap = new Map();
    for (const v of vouchers) {
      for (const l of (v.lines || [])) {
        const acc = accById.get(l.accountId);
        if (!acc || !acc.costCategory) continue;
        const amount = _round2(l.debit) || 0;
        if (amount === 0) continue;
        if (acc.costCategory === "mfg") {
          mfg.total = _round2(mfg.total + amount);
          if (["material", "labor", "overhead"].includes(acc.costSubType)) {
            mfg[acc.costSubType] = _round2(mfg[acc.costSubType] + amount);
          }
        } else if (acc.costCategory === "sga") {
          sga.total = _round2(sga.total + amount);
        } else {
          continue; // 알 수 없는 원가구분 값은 집계에서 제외
        }
        const prev = byAccountMap.get(l.accountId) || {
          accountId: l.accountId, code: acc.code, name: acc.name,
          costCategory: acc.costCategory, costSubType: acc.costSubType || null, amount: 0,
        };
        prev.amount = _round2(prev.amount + amount);
        byAccountMap.set(l.accountId, prev);
      }
    }
    res.json({ ok: true, from, to, mfg, sga, byAccount: Array.from(byAccountMap.values()) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── RCPS(상환전환우선주) 발행·유효이자율법 상각·공정가치평가 ──────────────────────
// 연 1회 이자지급·연단위 상각을 가정하는 단순화 모델이다(반기/월할 계산은 다루지 않음).
// company_id는 이 모듈의 3개 테이블 모두 NOT NULL(레거시 데이터 없음, 백필 불필요)이므로
// req.auth.companyId를 항상 그대로 채워 넣는다 — accounts/vouchers류처럼 "OR company_id IS NULL"
// 로 레거시 단일회사 데이터를 함께 허용할 필요가 없다.
function _yearsBetween(d1, d2) {
  const ms = new Date(d2) - new Date(d1);
  return Math.round(ms / (365.25 * 86400000));
}
function _addYearsStr(dateStr, k) {
  const d = new Date(dateStr);
  d.setUTCFullYear(d.getUTCFullYear() + k);
  return d.toISOString().slice(0, 10);
}
// 전표를 곧바로 "확정(posted)" 상태로 생성한다 — 기존 POST vouchers(draft 생성) +
// POST vouchers/:id/post(확정) 2단계 흐름과 완전히 동일한 company_id 스코프·차대검증
// (_validateVoucherLines)·voucher_seq 채번 로직을 그대로 재사용해, RCPS 자동 전표(상각/평가손익)를
// 한 번의 호출로 발행한다. 검증 실패 시 statusCode:400을 실어 던진다(호출부에서 그대로 응답).
// externalClient: 호출부가 이미 트랜잭션을 열어둔 pg client가 있으면(예: 다른 행에 FOR UPDATE
// 잠금을 건 상태) 그 커넥션을 그대로 재사용해 INSERT까지 처리한다 — 잠금을 쥔 채로 별도
// pool.connect()를 또 호출하면(동시 요청이 많을 때 잠금 대기자들이 커넥션 풀을 다 점유해)
// 커넥션 풀 고갈로 데드락에 준하는 상태에 빠질 수 있어, 이 경우 BEGIN/COMMIT/release는
// 호출부 책임으로 남기고 여기서는 쿼리만 실행한다.
async function _issuePostedVoucher(companyId, { date, description, partnerId, partner, lines, user, category, meta }, externalClient) {
  const accounts = await _getAccountsList(companyId, externalClient);
  const err = _validateVoucherLines(lines, accounts);
  if (err) throw Object.assign(new Error(err), { statusCode: 400 });
  const debitSum = _round2(lines.reduce((s, l) => s + (Number(l.debit) || 0), 0));
  const year = new Date(date).getFullYear();
  const baseVoucher = {
    ...(meta && typeof meta === "object" ? meta : {}), // 출처 표식(예: source:"stock_valuation") — 아래 핵심 필드가 항상 우선한다
    id: `v_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    date, description: description || "", partner: partner || "", partnerId: partnerId || null,
    category: _normalizeVoucherCategory(category),
    lines: lines.map(l => ({ accountId: l.accountId, debit: _round2(l.debit) || 0, credit: _round2(l.credit) || 0, memo: l.memo || "" })),
    amount: debitSum,
    createdBy: user || "unknown", createdAt: new Date().toISOString(),
  };
  if (USE_JSON_FILE) {
    const seq = _nextAcctSeq("voucherSeq", year);
    const voucher = { ...baseVoucher, voucherNo: `JE-${year}-${String(seq).padStart(6, "0")}`, status: "posted", postedBy: user || "unknown", postedAt: new Date().toISOString() };
    _fileAccounting.vouchers.push(voucher);
    _saveFileAccounting();
    return voucher;
  }
  if (externalClient) {
    const { rows: seqRows } = await externalClient.query(
      "INSERT INTO voucher_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = voucher_seq.seq + 1 RETURNING seq",
      [companyId, year]
    );
    const voucherNo = `JE-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
    const voucher = { ...baseVoucher, voucherNo, status: "posted", postedBy: user || "unknown", postedAt: new Date().toISOString() };
    await externalClient.query("INSERT INTO vouchers (id, voucher_no, voucher_date, status, data, company_id) VALUES ($1,$2,$3,'posted',$4,$5)",
      [voucher.id, voucherNo, date, voucher, companyId]);
    return voucher; // BEGIN/COMMIT/ROLLBACK/release는 호출부 책임
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: seqRows } = await client.query(
      "INSERT INTO voucher_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = voucher_seq.seq + 1 RETURNING seq",
      [companyId, year]
    );
    const voucherNo = `JE-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
    const voucher = { ...baseVoucher, voucherNo, status: "posted", postedBy: user || "unknown", postedAt: new Date().toISOString() };
    await client.query("INSERT INTO vouchers (id, voucher_no, voucher_date, status, data, company_id) VALUES ($1,$2,$3,'posted',$4,$5)",
      [voucher.id, voucherNo, date, voucher, companyId]);
    await client.query("COMMIT");
    return voucher;
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}

app.post("/api/accounting/rcps/issuances", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { name, issueDate, faceAmount, sharesIssued, parValue, couponRate, effectiveRate, maturityDate, user } = req.body || {};
    let { redemptionAmount } = req.body || {};
    if (!name || !issueDate || !(Number(faceAmount) > 0) || couponRate === undefined || couponRate === null ||
        effectiveRate === undefined || effectiveRate === null || !maturityDate) {
      return res.status(400).json({ ok: false, message: "name, issueDate, faceAmount, couponRate, effectiveRate, maturityDate는 필수입니다." });
    }
    if (!(new Date(maturityDate) > new Date(issueDate))) {
      return res.status(400).json({ ok: false, message: "만기일은 발행일 이후여야 합니다." });
    }
    const faceAmt = Number(faceAmount);
    const coupon = Number(couponRate);
    const eff = Number(effectiveRate);
    // couponRate/effectiveRate는 소수 표기(예: 5%→0.05)를 가정한다. 음수(비정상적인 이자율)나
    // 1 이상(예: "150%"를 "1.5" 대신 "150"으로 잘못 입력)의 값은 계산 자체는 되지만 결과가
    // 명백히 무의미해지므로(예: 유효이자율 15000%) 여기서 막는다.
    if (!(coupon >= 0 && coupon < 1)) {
      return res.status(400).json({ ok: false, message: "couponRate는 0 이상 1 미만의 소수여야 합니다(예: 연 5% → 0.05)." });
    }
    if (!(eff >= 0 && eff < 1)) {
      return res.status(400).json({ ok: false, message: "effectiveRate는 0 이상 1 미만의 소수여야 합니다(예: 연 8% → 0.08)." });
    }
    redemptionAmount = _round2(redemptionAmount != null && redemptionAmount !== "" ? Number(redemptionAmount) : faceAmt);
    const N = _yearsBetween(issueDate, maturityDate);
    if (N < 1) return res.status(400).json({ ok: false, message: "발행일과 만기일 사이는 최소 1년 이상이어야 합니다." });

    // 유효이자율법 현재가치 계산: 매 회차 표시이자(statedInterestAmt) + 만기 상환금액을
    // 유효이자율로 할인 → 부채요소 최초 인식액. 발행총액과의 차액이 자본/파생상품 요소.
    const statedInterestAmt = _round2(faceAmt * coupon);
    let liabilityInitial = 0;
    for (let t = 1; t <= N; t++) liabilityInitial += statedInterestAmt / Math.pow(1 + eff, t);
    liabilityInitial += redemptionAmount / Math.pow(1 + eff, N);
    liabilityInitial = _round2(liabilityInitial);
    const equityResidual = _round2(faceAmt - liabilityInitial);

    const issuanceId = `rcps_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const issuance = {
      id: issuanceId, name, issueDate, faceAmount: faceAmt,
      sharesIssued: sharesIssued != null && sharesIssued !== "" ? Number(sharesIssued) : null,
      parValue: parValue != null && parValue !== "" ? Number(parValue) : null,
      couponRate: coupon, effectiveRate: eff, maturityDate, redemptionAmount,
      liabilityInitial, equityResidual, status: "active", isDeleted: false,
      createdBy: user || "unknown", createdAt: new Date().toISOString(),
    };

    // 상각표 생성: 마지막 회차는 반올림 누적오차 보정을 위해 amortization을
    // (redemptionAmount - beginningBalance)로 강제해 endingBalance가 정확히 상환금액과 일치하게 만든다.
    const schedule = [];
    let beginningBalance = liabilityInitial;
    for (let seq = 1; seq <= N; seq++) {
      let effectiveInterest = _round2(beginningBalance * eff);
      const statedInterest = statedInterestAmt;
      let amortization = _round2(effectiveInterest - statedInterest);
      let endingBalance = _round2(beginningBalance + amortization);
      // periodDate는 원칙적으로 issueDate+seq년(연 1회 이자지급 가정)이지만, 마지막 회차만은
      // maturityDate가 정확히 그 연배수가 아닐 수 있어(N이 반올림으로 정해지므로) issueDate+N년이
      // 실제 만기일과 몇 달씩 어긋날 수 있다 — 그대로 두면 상환 시점보다 앞/뒤로 몇 달 어긋난
      // 날짜에 마지막 상각전표가 잡혀 실제 만기와 안 맞는다. endingBalance를 redemptionAmount로
      // 강제 보정하는 것과 동일한 취지로, 마지막 회차의 periodDate는 항상 실제 maturityDate로 맞춘다.
      const periodDate = seq === N ? maturityDate : _addYearsStr(issueDate, seq);
      if (seq === N) {
        amortization = _round2(redemptionAmount - beginningBalance);
        effectiveInterest = _round2(amortization + statedInterest);
        endingBalance = redemptionAmount;
      }
      schedule.push({
        id: `rcpssch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${seq}`,
        issuanceId, seq, periodDate,
        beginningBalance, statedInterest, effectiveInterest, amortization, endingBalance,
        status: "pending", voucherId: null,
      });
      beginningBalance = endingBalance;
    }

    if (USE_JSON_FILE) {
      _fileAcctRcps.issuances.push(issuance);
      _fileAcctRcps.schedule.push(...schedule);
      _saveFileAcctRcps();
      return res.json({ ok: true, issuance, schedule });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO rcps_issuances (id, company_id, data) VALUES ($1,$2,$3)", [issuanceId, companyId, issuance]);
      for (const s of schedule) {
        await client.query(
          "INSERT INTO rcps_amortization_schedule (id, issuance_id, company_id, seq, data) VALUES ($1,$2,$3,$4,$5)",
          [s.id, issuanceId, companyId, s.seq, s]
        );
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ ok: true, issuance, schedule });
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/rcps/issuances", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    if (USE_JSON_FILE) {
      return res.json({ ok: true, issuances: _fileAcctRcps.issuances.filter(i => !i.isDeleted).sort((a, b) => b.issueDate.localeCompare(a.issueDate)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM rcps_issuances WHERE is_deleted = FALSE AND company_id = $1 ORDER BY data->>'issueDate' DESC",
      [companyId]
    );
    res.json({ ok: true, issuances: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/rcps/issuances/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id;
    if (USE_JSON_FILE) {
      const issuance = _fileAcctRcps.issuances.find(i => i.id === id && !i.isDeleted);
      if (!issuance) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
      const schedule = _fileAcctRcps.schedule.filter(s => s.issuanceId === id).sort((a, b) => a.seq - b.seq);
      const valuations = _fileAcctRcps.valuations.filter(v => v.issuanceId === id).sort((a, b) => a.valuationDate.localeCompare(b.valuationDate));
      return res.json({ ok: true, issuance, schedule, valuations });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT data FROM rcps_issuances WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
    const issuance = { id, ...rows[0].data };
    const { rows: schedRows } = await pool.query("SELECT data FROM rcps_amortization_schedule WHERE issuance_id = $1 AND company_id = $2 ORDER BY seq", [id, companyId]);
    const { rows: valRows } = await pool.query("SELECT data FROM rcps_fair_value_valuations WHERE issuance_id = $1 AND company_id = $2 ORDER BY data->>'valuationDate'", [id, companyId]);
    res.json({ ok: true, issuance, schedule: schedRows.map(r => r.data), valuations: valRows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/rcps/issuances/:id/schedule", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id;
    if (USE_JSON_FILE) {
      return res.json({ ok: true, schedule: _fileAcctRcps.schedule.filter(s => s.issuanceId === id).sort((a, b) => a.seq - b.seq) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT data FROM rcps_amortization_schedule WHERE issuance_id = $1 AND company_id = $2 ORDER BY seq", [id, companyId]);
    res.json({ ok: true, schedule: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/rcps/issuances/:id/valuations", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id;
    if (USE_JSON_FILE) {
      return res.json({ ok: true, valuations: _fileAcctRcps.valuations.filter(v => v.issuanceId === id).sort((a, b) => a.valuationDate.localeCompare(b.valuationDate)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT data FROM rcps_fair_value_valuations WHERE issuance_id = $1 AND company_id = $2 ORDER BY data->>'valuationDate'", [id, companyId]);
    res.json({ ok: true, valuations: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/rcps/issuances/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    if (USE_JSON_FILE) {
      const issuance = _fileAcctRcps.issuances.find(i => i.id === id && !i.isDeleted);
      if (!issuance) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
      const hasPosted = _fileAcctRcps.schedule.some(s => s.issuanceId === id && s.status === "posted");
      const hasValuation = _fileAcctRcps.valuations.some(v => v.issuanceId === id);
      if (hasPosted || hasValuation) return res.status(400).json({ ok: false, message: "이미 회계처리가 진행된 발행 건은 삭제할 수 없습니다." });
      issuance.isDeleted = true;
      _saveFileAcctRcps();
      return res.json({ ok: true });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT 1 FROM rcps_issuances WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
    const { rows: postedRows } = await pool.query(
      "SELECT 1 FROM rcps_amortization_schedule WHERE issuance_id = $1 AND company_id = $2 AND data->>'status' = 'posted' LIMIT 1", [id, companyId]
    );
    const { rows: valRows } = await pool.query(
      "SELECT 1 FROM rcps_fair_value_valuations WHERE issuance_id = $1 AND company_id = $2 LIMIT 1", [id, companyId]
    );
    if (postedRows.length || valRows.length) return res.status(400).json({ ok: false, message: "이미 회계처리가 진행된 발행 건은 삭제할 수 없습니다." });
    await pool.query("UPDATE rcps_issuances SET is_deleted = TRUE WHERE id = $1 AND company_id = $2", [id, companyId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// scheduleId 단위로 "동시에 처리 중"인 요청을 직렬화하기 위한 가드. JSON 파일 모드는
// (Postgres의 FOR UPDATE 잠금과 달리) 여러 요청이 각자 await 지점 사이에 인터리빙되며 같은
// scheduleId를 동시에 통과할 수 있어 — 상태 확인은 동기적이지만 전표 발행(_issuePostedVoucher)이
// 비동기라 그 사이에 다른 요청이 끼어들 수 있음 — 별도의 동기적 in-flight Set으로 막는다.
const _rcpsSchedulePostInFlight = new Set();

app.post("/api/accounting/rcps/schedule/:scheduleId/post", async (req, res) => {
  const scheduleId = req.params.scheduleId;
  let lockedJsonMode = false;
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { user, interestExpenseAccountId, cashAccountId, rcpsLiabilityAccountId } = req.body || {};
    if (!interestExpenseAccountId || !cashAccountId || !rcpsLiabilityAccountId) {
      return res.status(400).json({ ok: false, message: "이자비용, 현금, RCPS부채 계정과목은 모두 필수입니다." });
    }
    if (!USE_JSON_FILE) {
      return await _runPgIdempotentCommand(req, res, async pgClient => {
        const { rows } = await pgClient.query(
        "SELECT data FROM rcps_amortization_schedule WHERE id = $1 AND company_id = $2 FOR UPDATE",
        [scheduleId, companyId]
        );
        if (!rows.length) return { status: 404, body: { ok: false, message: "상각 스케줄을 찾을 수 없습니다." } };
        const scheduleRow = rows[0].data;
        if (scheduleRow.status === "posted") return { status: 400, body: { ok: false, message: "이미 전표가 발행된 회차입니다." } };
        const { rows: issRows } = await pgClient.query(
          "SELECT data FROM rcps_issuances WHERE id = $1 AND company_id = $2",
          [scheduleRow.issuanceId, companyId]
        );
        const issuance = issRows[0]?.data;
        if (!issuance) return { status: 404, body: { ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." } };
        const { effectiveInterest, statedInterest, amortization } = scheduleRow;
        const lines = amortization >= 0
          ? [
              { accountId: interestExpenseAccountId, debit: effectiveInterest, credit: 0 },
              { accountId: cashAccountId, debit: 0, credit: statedInterest },
              { accountId: rcpsLiabilityAccountId, debit: 0, credit: amortization },
            ]
          : [
              { accountId: interestExpenseAccountId, debit: effectiveInterest, credit: 0 },
              { accountId: cashAccountId, debit: 0, credit: statedInterest },
              { accountId: rcpsLiabilityAccountId, debit: Math.abs(amortization), credit: 0 },
            ];
        const voucher = await _issuePostedVoucher(companyId, {
          date: scheduleRow.periodDate,
          description: `RCPS 상각 (${issuance.name} ${scheduleRow.seq}회차)`,
          lines, user, category: "adjustment",
        }, pgClient);
        const updatedSchedule = { ...scheduleRow, status: "posted", voucherId: voucher.id };
        await pgClient.query(
          "UPDATE rcps_amortization_schedule SET data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2",
          [scheduleId, companyId, updatedSchedule]
        );
        return { body: { ok: true, schedule: updatedSchedule, voucher } };
      });
    }

    // JSON 파일 모드는 프로세스 내 잠금 + 파일 멱등성 기록을 사용한다.
    if (_rcpsSchedulePostInFlight.has(scheduleId)) {
      return res.status(409).json({ ok: false, message: "이 회차는 다른 요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요." });
    }
    _rcpsSchedulePostInFlight.add(scheduleId);
    lockedJsonMode = true;
    const scheduleRow = _fileAcctRcps.schedule.find(s => s.id === scheduleId);
    if (!scheduleRow) return res.status(404).json({ ok: false, message: "상각 스케줄을 찾을 수 없습니다." });
    if (scheduleRow.status === "posted") return res.status(400).json({ ok: false, message: "이미 전표가 발행된 회차입니다." });
    const issuance = _fileAcctRcps.issuances.find(i => i.id === scheduleRow.issuanceId);
    if (!issuance) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });

    try {
      const { effectiveInterest, statedInterest, amortization } = scheduleRow;
      // amortization>=0(할인발행 상각, 부채 증가)이면 세 번째 라인이 RCPS부채 대변, amortization<0
      // (할증발행 상각, 부채 감소)이면 차변으로 뒤집는다. effectiveInterest는 이미 상각표 생성 시점에
      // statedInterest+amortization으로 계산돼 있어 첫 번째 라인의 차변 금액은 두 경우 모두 동일하게
      // 쓰면 자동으로 차대가 맞는다(할증발행: effectiveInterest+|amortization| = statedInterest = 대변합계).
      const lines = amortization >= 0
        ? [
            { accountId: interestExpenseAccountId, debit: effectiveInterest, credit: 0 },
            { accountId: cashAccountId, debit: 0, credit: statedInterest },
            { accountId: rcpsLiabilityAccountId, debit: 0, credit: amortization },
          ]
        : [
            { accountId: interestExpenseAccountId, debit: effectiveInterest, credit: 0 },
            { accountId: cashAccountId, debit: 0, credit: statedInterest },
            { accountId: rcpsLiabilityAccountId, debit: Math.abs(amortization), credit: 0 },
          ];

      const voucher = await _issuePostedVoucher(companyId, {
        date: scheduleRow.periodDate,
        description: `RCPS 상각 (${issuance.name} ${scheduleRow.seq}회차)`,
        lines, user, category: "adjustment",
      });

      const updatedSchedule = { ...scheduleRow, status: "posted", voucherId: voucher.id };
      const idx = _fileAcctRcps.schedule.findIndex(s => s.id === scheduleId);
      _fileAcctRcps.schedule[idx] = updatedSchedule;
      _saveFileAcctRcps();
      res.json({ ok: true, schedule: updatedSchedule, voucher });
    } catch (e) {
      throw e;
    }
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, message: _safeErrMsg(e) }); }
  finally {
    if (lockedJsonMode) _rcpsSchedulePostInFlight.delete(scheduleId);
  }
});

app.post("/api/accounting/rcps/valuations", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { issuanceId, valuationDate, fairValue, method, memo, gainAccountId, lossAccountId, derivativeLiabilityAccountId, user } = req.body || {};
    if (!issuanceId || !valuationDate || fairValue === undefined || fairValue === null || fairValue === "") {
      return res.status(400).json({ ok: false, message: "issuanceId, valuationDate, fairValue는 필수입니다." });
    }
    if (!Number.isFinite(Number(fairValue)) || Number(fairValue) < 0) {
      return res.status(400).json({ ok: false, message: "fairValue는 0 이상의 숫자여야 합니다." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(valuationDate)) || Number.isNaN(Date.parse(valuationDate))) {
      return res.status(400).json({ ok: false, message: "valuationDate는 YYYY-MM-DD 형식이어야 합니다." });
    }
    let issuance, priorList;
    if (USE_JSON_FILE) {
      issuance = _fileAcctRcps.issuances.find(i => i.id === issuanceId && !i.isDeleted);
      if (!issuance) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
      priorList = _fileAcctRcps.valuations.filter(v => v.issuanceId === issuanceId).sort((a, b) => b.valuationDate.localeCompare(a.valuationDate));
    } else {
      const { rows } = await pool.query("SELECT data FROM rcps_issuances WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [issuanceId, companyId]);
      if (!rows.length) return res.status(404).json({ ok: false, message: "RCPS 발행 건을 찾을 수 없습니다." });
      issuance = rows[0].data;
      const { rows: valRows } = await pool.query(
        "SELECT data FROM rcps_fair_value_valuations WHERE issuance_id = $1 AND company_id = $2 ORDER BY data->>'valuationDate' DESC", [issuanceId, companyId]
      );
      priorList = valRows.map(r => r.data);
    }
    const priorCarrying = priorList.length ? Number(priorList[0].fairValue) : Number(issuance.equityResidual);
    const gainLoss = _round2(Number(fairValue) - priorCarrying);

    let voucher = null;
    if (gainLoss > 0) {
      // 부채(파생상품) 장부금액 증가 = 평가손실
      if (!lossAccountId || !derivativeLiabilityAccountId) {
        return res.status(400).json({ ok: false, message: "평가손실 발생 시 lossAccountId, derivativeLiabilityAccountId는 필수입니다." });
      }
      voucher = await _issuePostedVoucher(companyId, {
        date: valuationDate,
        description: `RCPS 공정가치평가 (${issuance.name})`,
        lines: [
          { accountId: lossAccountId, debit: gainLoss, credit: 0 },
          { accountId: derivativeLiabilityAccountId, debit: 0, credit: gainLoss },
        ],
        user, category: "adjustment",
      });
    } else if (gainLoss < 0) {
      // 부채(파생상품) 장부금액 감소 = 평가이익
      if (!gainAccountId || !derivativeLiabilityAccountId) {
        return res.status(400).json({ ok: false, message: "평가이익 발생 시 gainAccountId, derivativeLiabilityAccountId는 필수입니다." });
      }
      voucher = await _issuePostedVoucher(companyId, {
        date: valuationDate,
        description: `RCPS 공정가치평가 (${issuance.name})`,
        lines: [
          { accountId: derivativeLiabilityAccountId, debit: Math.abs(gainLoss), credit: 0 },
          { accountId: gainAccountId, debit: 0, credit: Math.abs(gainLoss) },
        ],
        user, category: "adjustment",
      });
    }

    const valuation = {
      id: `rcpsval_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      issuanceId, valuationDate, priorCarrying, fairValue: Number(fairValue), gainLoss,
      method: method || "", memo: memo || "", voucherId: voucher ? voucher.id : null,
      createdBy: user || "unknown", createdAt: new Date().toISOString(),
    };
    if (USE_JSON_FILE) {
      _fileAcctRcps.valuations.push(valuation);
      _saveFileAcctRcps();
    } else {
      await pool.query(
        "INSERT INTO rcps_fair_value_valuations (id, issuance_id, company_id, data) VALUES ($1,$2,$3,$4)",
        [valuation.id, issuanceId, companyId, valuation]
      );
    }
    res.json({ ok: true, valuation, voucher });
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 부가세 신고자료 (기존 tax_invoices 집계, 신규 테이블 없음) ───────────────────
// 국세청 홈택스 신고서 양식이 아니라 사내 참고용 집계다. 발행(issued) 상태의 세금계산서만
// 대상으로 하며(취소분 제외), direction별(매출/매입) 합계·거래처별·월별 브레이크다운을 계산한다.
app.get("/api/accounting/vat-report", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { from, to } = req.query || {};
    if (!from || !to) return res.status(400).json({ ok: false, message: "from, to(YYYY-MM-DD)는 필수입니다." });
    if (!_isValidDateStr(from) || !_isValidDateStr(to)) return res.status(400).json({ ok: false, message: "from, to는 실제 존재하는 YYYY-MM-DD 형식이어야 합니다." });
    if (from > to) return res.status(400).json({ ok: false, message: "from은 to보다 이후일 수 없습니다." });
    let list;
    if (USE_JSON_FILE) {
      list = _fileAccounting.taxInvoices.filter(t => t.status === "issued" && t.issueDate >= from && t.issueDate <= to);
    } else {
      const companyId = req.auth.companyId || null;
      const { rows } = await pool.query(
        "SELECT data FROM tax_invoices WHERE status = 'issued' AND issue_date >= $1 AND issue_date <= $2 AND (company_id = $3 OR company_id IS NULL) ORDER BY issue_date",
        [from, to, companyId]
      );
      list = rows.map(r => r.data);
    }
    const sales = list.filter(t => t.direction !== "purchase");
    const purchase = list.filter(t => t.direction === "purchase");
    const sum = (arr, key) => _round2(arr.reduce((s, t) => s + (Number(t[key]) || 0), 0));

    function _breakdown(arr) {
      const byPartner = {}, byMonth = {};
      for (const t of arr) {
        const pk = t.partnerName || "(미상)";
        if (!byPartner[pk]) byPartner[pk] = { partnerName: pk, supplyTotal: 0, taxTotal: 0, count: 0 };
        byPartner[pk].supplyTotal = _round2(byPartner[pk].supplyTotal + (Number(t.supplyTotal) || 0));
        byPartner[pk].taxTotal = _round2(byPartner[pk].taxTotal + (Number(t.taxTotal) || 0));
        byPartner[pk].count += 1;
        const mk = String(t.issueDate || "").slice(0, 7);
        if (!byMonth[mk]) byMonth[mk] = { month: mk, supplyTotal: 0, taxTotal: 0, count: 0 };
        byMonth[mk].supplyTotal = _round2(byMonth[mk].supplyTotal + (Number(t.supplyTotal) || 0));
        byMonth[mk].taxTotal = _round2(byMonth[mk].taxTotal + (Number(t.taxTotal) || 0));
        byMonth[mk].count += 1;
      }
      return {
        byPartner: Object.values(byPartner).sort((a, b) => b.supplyTotal - a.supplyTotal),
        byMonth: Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month)),
      };
    }

    const salesSupply = sum(sales, "supplyTotal"), salesTax = sum(sales, "taxTotal");
    const purchaseSupply = sum(purchase, "supplyTotal"), purchaseTax = sum(purchase, "taxTotal");
    res.json({
      ok: true, from, to,
      sales: { supplyTotal: salesSupply, taxTotal: salesTax, count: sales.length, ..._breakdown(sales) },
      purchase: { supplyTotal: purchaseSupply, taxTotal: purchaseTax, count: purchase.length, ..._breakdown(purchase) },
      vatPayable: _round2(salesTax - purchaseTax), // 매출세액(예수금) - 매입세액(대급금). 양수면 납부, 음수면 환급.
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 고정자산 관리 (취득·감가상각·처분) ────────────────────────────────────────
// RCPS 모듈과 동일한 이유로 신규 기능(레거시 NULL 데이터 없음) — company_id NOT NULL.
// 감가상각 스케줄은 RCPS 상각표와 동일하게 등록 시점에 내용연수만큼 일괄 생성해 영속화하고,
// 이후 "상각전표 발행" 액션(연도 단위)으로 개별 확정한다. 동시발행 방지는 RCPS
// (rcps/schedule/:scheduleId/post)와 완전히 동일한 패턴(JSON모드: in-flight Set,
// Postgres모드: SELECT ... FOR UPDATE)을 재사용한다.
function _isValidDateStr(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [year, month, day] = v.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}
function _buildDepreciationSchedule(assetId, asset) {
  const cost = Number(asset.acquisitionCost) || 0;
  const salvage = Math.max(0, Math.min(Number(asset.salvageValue) || 0, cost));
  const life = Math.max(1, Math.round(Number(asset.usefulLifeYears) || 1));
  const startYear = new Date(asset.acquisitionDate).getFullYear();
  const method = asset.depreciationMethod === "declining" ? "declining" : "straight";
  // 정률법 상각률: 잔존가액이 있으면 표준 공식(1-(잔존/취득)^(1/내용연수)), 잔존가액이 0이면
  // 그 공식이 성립하지 않아(첫 회차에 100% 상각) "간단한 고정 상각률" 요구사항에 맞춰
  // 실무에서 흔히 쓰는 정액법의 2배(double-declining) 상각률로 대체한다.
  const rate = method === "declining"
    ? (salvage > 0 && cost > 0 ? 1 - Math.pow(salvage / cost, 1 / life) : Math.min(1, 2 / life))
    : 0;
  const schedule = [];
  let beginning = cost;
  for (let seq = 1; seq <= life; seq++) {
    const year = startYear + seq - 1;
    let expense = method === "straight" ? _round2((cost - salvage) / life) : _round2(beginning * rate);
    let ending = _round2(beginning - expense);
    if (seq === life) {
      // 마지막 회차는 반올림 누적오차를 보정해 기말장부가액이 정확히 잔존가액과 일치하게 한다
      // (RCPS 상각표 마지막 회차 보정과 동일한 취지).
      expense = _round2(beginning - salvage);
      ending = salvage;
    }
    schedule.push({
      id: `fasch_${assetId}_${year}`, assetId, year, seq,
      beginningValue: beginning, depreciationExpense: expense, endingValue: ending,
      status: "pending", voucherId: null,
    });
    beginning = ending;
  }
  return schedule;
}

async function requireAccountingMenu(req, res, menuId) {
  if (!requireAdmin(req, res)) return false;
  return requireStoredMenuPermission(req, res, menuId);
}

// JSON 파일 모드는 단일 worker만 허용하지만, 한 요청이 await(전표 생성 등)로 양보한
// 사이에 같은 자산의 수정·처분·삭제·상각전표 발행 요청이 끼어들 수 있다. 자산 단위로
// mutation을 직렬화해 "상각표를 재생성한 직후 다른 요청이 이전 회차를 확정"하는 상태를
// 막는다. PostgreSQL 모드는 DB 행 잠금이 담당하고, 이 가드는 파일 모드에만 적용된다.
const _faAssetMutationInFlight = new Set();
app.use("/api/accounting/fixed-assets/:id", (req, res, next) => {
  if (!USE_JSON_FILE || req.method === "GET" || req.method === "HEAD") return next();
  const assetId = req.params.id;
  if (_faAssetMutationInFlight.has(assetId)) {
    return res.status(409).json({ ok: false, code: "FIXED_ASSET_BUSY", message: "이 고정자산은 다른 변경 요청이 처리 중입니다. 잠시 후 다시 시도해주세요." });
  }
  _faAssetMutationInFlight.add(assetId);
  const release = () => _faAssetMutationInFlight.delete(assetId);
  res.once("finish", release);
  res.once("close", release);
  next();
});

app.post("/api/accounting/fixed-assets", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { name, assetNumber, category, acquisitionDate, acquisitionCost, usefulLifeYears, salvageValue, depreciationMethod, locationId, user } = req.body || {};
    if (!name || !acquisitionDate || !(Number(acquisitionCost) > 0) || !(Number(usefulLifeYears) > 0)) {
      return res.status(400).json({ ok: false, message: "자산명, 취득일, 취득원가(0보다 큼), 내용연수(0보다 큼)는 필수입니다." });
    }
    // 취득일이 "존재하기만 하면" 통과시키고 있어 파싱 불가능한 값도 그대로 들어왔다.
    // _buildDepreciationSchedule의 new Date(...).getFullYear()가 NaN이 되면 상각 연도가 전부
    // NaN이 되어 스케줄 id(fasch_<자산>_NaN)가 회차마다 똑같아지고(JSON모드에선 중복 id로
    // 저장), Postgres모드에선 year 컬럼 INSERT가 깨져 DB 원문 오류가 그대로 500으로 나갔다.
    if (!_isValidDateStr(acquisitionDate)) {
      return res.status(400).json({ ok: false, message: "취득일이 올바른 날짜가 아닙니다(YYYY-MM-DD)." });
    }
    const salvage = Number(salvageValue) || 0;
    if (salvage < 0 || salvage > Number(acquisitionCost)) {
      return res.status(400).json({ ok: false, message: "잔존가액은 0 이상 취득원가 이하이어야 합니다." });
    }
    const method = depreciationMethod === "declining" ? "declining" : "straight";
    const assetId = `fa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const asset = {
      id: assetId, name, assetNumber: assetNumber || "", category: category || "",
      acquisitionDate, acquisitionCost: Number(acquisitionCost), usefulLifeYears: Math.round(Number(usefulLifeYears)),
      salvageValue: salvage, depreciationMethod: method, locationId: locationId || null,
      status: "in_use", disposalDate: null, isDeleted: false,
      createdBy: user || "unknown", createdAt: new Date().toISOString(),
    };
    const schedule = _buildDepreciationSchedule(assetId, asset);
    if (USE_JSON_FILE) {
      _fileAcctFixedAssets.assets.push(asset);
      _fileAcctFixedAssets.schedule.push(...schedule);
      _saveFileAcctFixedAssets();
      return res.json({ ok: true, asset, schedule });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO fixed_assets (id, company_id, data) VALUES ($1,$2,$3)", [assetId, companyId, asset]);
      for (const s of schedule) {
        await client.query(
          "INSERT INTO fixed_asset_depreciation_schedule (id, asset_id, company_id, year, data) VALUES ($1,$2,$3,$4,$5)",
          [s.id, assetId, companyId, s.year, s]
        );
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ ok: true, asset, schedule });
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/fixed-assets", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    if (USE_JSON_FILE) {
      return res.json({ ok: true, assets: _fileAcctFixedAssets.assets.filter(a => !a.isDeleted).sort((a, b) => b.acquisitionDate.localeCompare(a.acquisitionDate)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM fixed_assets WHERE is_deleted = FALSE AND company_id = $1 ORDER BY data->>'acquisitionDate' DESC",
      [companyId]
    );
    res.json({ ok: true, assets: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/fixed-assets/:id", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id;
    if (USE_JSON_FILE) {
      const asset = _fileAcctFixedAssets.assets.find(a => a.id === id && !a.isDeleted);
      if (!asset) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
      const schedule = _fileAcctFixedAssets.schedule.filter(s => s.assetId === id).sort((a, b) => a.year - b.year);
      return res.json({ ok: true, asset, schedule });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT data FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
    const asset = { id, ...rows[0].data };
    const { rows: schedRows } = await pool.query("SELECT data FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2 ORDER BY year", [id, companyId]);
    res.json({ ok: true, asset, schedule: schedRows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/accounting/fixed-assets/:id/depreciation-schedule", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id;
    if (USE_JSON_FILE) {
      return res.json({ ok: true, schedule: _fileAcctFixedAssets.schedule.filter(s => s.assetId === id).sort((a, b) => a.year - b.year) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query("SELECT data FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2 ORDER BY year", [id, companyId]);
    res.json({ ok: true, schedule: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/fixed-assets/:id", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const body = req.body || {};
    let asset, schedule;
    if (USE_JSON_FILE) {
      asset = _fileAcctFixedAssets.assets.find(a => a.id === id && !a.isDeleted);
      if (!asset) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
      schedule = _fileAcctFixedAssets.schedule.filter(s => s.assetId === id);
    } else {
      const { rows } = await pool.query("SELECT data FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
      if (!rows.length) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
      asset = rows[0].data;
      const { rows: schedRows } = await pool.query("SELECT data FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2", [id, companyId]);
      schedule = schedRows.map(r => r.data);
    }
    if (body.acquisitionDate !== undefined && !_isValidDateStr(body.acquisitionDate)) {
      return res.status(400).json({ ok: false, message: "취득일이 올바른 날짜가 아닙니다(YYYY-MM-DD)." });
    }
    const hasPosted = schedule.some(s => s.status === "posted");
    const DEPR_FIELDS = ["acquisitionDate", "acquisitionCost", "usefulLifeYears", "salvageValue", "depreciationMethod"];
    const changingDepr = DEPR_FIELDS.some(f => body[f] !== undefined && String(body[f]) !== String(asset[f]));
    if (changingDepr && hasPosted) {
      return res.status(400).json({ ok: false, message: "이미 상각전표가 발행된 자산은 취득원가·내용연수·잔존가액·상각방법·취득일을 변경할 수 없습니다." });
    }
    const updated = {
      ...asset,
      name: body.name !== undefined ? body.name : asset.name,
      assetNumber: body.assetNumber !== undefined ? body.assetNumber : asset.assetNumber,
      category: body.category !== undefined ? body.category : asset.category,
      locationId: body.locationId !== undefined ? body.locationId : asset.locationId,
      acquisitionDate: body.acquisitionDate !== undefined ? body.acquisitionDate : asset.acquisitionDate,
      acquisitionCost: body.acquisitionCost !== undefined ? Number(body.acquisitionCost) : asset.acquisitionCost,
      usefulLifeYears: body.usefulLifeYears !== undefined ? Math.round(Number(body.usefulLifeYears)) : asset.usefulLifeYears,
      salvageValue: body.salvageValue !== undefined ? Number(body.salvageValue) : asset.salvageValue,
      depreciationMethod: body.depreciationMethod !== undefined ? (body.depreciationMethod === "declining" ? "declining" : "straight") : asset.depreciationMethod,
      updatedBy: body.user || "unknown", updatedAt: new Date().toISOString(),
    };
    let newSchedule = schedule;
    if (changingDepr) newSchedule = _buildDepreciationSchedule(id, updated);
    if (USE_JSON_FILE) {
      const idx = _fileAcctFixedAssets.assets.findIndex(a => a.id === id);
      _fileAcctFixedAssets.assets[idx] = updated;
      if (changingDepr) _fileAcctFixedAssets.schedule = _fileAcctFixedAssets.schedule.filter(s => s.assetId !== id).concat(newSchedule);
      _saveFileAcctFixedAssets();
      return res.json({ ok: true, asset: updated, schedule: newSchedule });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // 감가상각 전표 발행도 같은 순서(자산 → 상각표)로 잠근다. 수정 요청이 처음 읽은
      // 상각표와, 실제 삭제/재생성 직전의 상각표 사이에 새 posted 전표가 생기지 않도록
      // 반드시 트랜잭션 안에서 다시 확인한다.
      const { rows: lockedAssetRows } = await client.query(
        "SELECT 1 FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE FOR UPDATE",
        [id, companyId]
      );
      if (!lockedAssetRows.length) throw httpError(404, "ASSET_NOT_FOUND", "고정자산을 찾을 수 없습니다.");
      const { rows: lockedScheduleRows } = await client.query(
        "SELECT data FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2 FOR UPDATE",
        [id, companyId]
      );
      if (changingDepr && lockedScheduleRows.some(r => r.data && r.data.status === "posted")) {
        throw httpError(409, "DEPRECIATION_ALREADY_POSTED", "상각전표가 발행되어 취득원가·내용연수·잔존가액·상각방법·취득일을 변경할 수 없습니다.");
      }
      await client.query("UPDATE fixed_assets SET data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, companyId, updated]);
      if (changingDepr) {
        await client.query("DELETE FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2", [id, companyId]);
        for (const s of newSchedule) {
          await client.query(
            "INSERT INTO fixed_asset_depreciation_schedule (id, asset_id, company_id, year, data) VALUES ($1,$2,$3,$4,$5)",
            [s.id, id, companyId, s.year, s]
          );
        }
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ ok: true, asset: updated, schedule: newSchedule });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/fixed-assets/:id/dispose", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { disposalDate, user } = req.body || {};
    if (!disposalDate) return res.status(400).json({ ok: false, message: "처분일은 필수입니다." });
    let asset;
    if (USE_JSON_FILE) {
      asset = _fileAcctFixedAssets.assets.find(a => a.id === id && !a.isDeleted);
    } else {
      const { rows } = await pool.query("SELECT data FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
      asset = rows[0]?.data;
    }
    if (!asset) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
    if (asset.status === "disposed") return res.status(400).json({ ok: false, message: "이미 처분된 자산입니다." });
    if (new Date(disposalDate) < new Date(asset.acquisitionDate)) return res.status(400).json({ ok: false, message: "처분일은 취득일 이후여야 합니다." });
    const updated = { ...asset, status: "disposed", disposalDate, disposedBy: user || "unknown", disposedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    if (USE_JSON_FILE) {
      const idx = _fileAcctFixedAssets.assets.findIndex(a => a.id === id);
      _fileAcctFixedAssets.assets[idx] = updated;
      _saveFileAcctFixedAssets();
      return res.json({ ok: true, asset: updated });
    }
    await pool.query("UPDATE fixed_assets SET data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, companyId, updated]);
    res.json({ ok: true, asset: updated });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/accounting/fixed-assets/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    if (USE_JSON_FILE) {
      const asset = _fileAcctFixedAssets.assets.find(a => a.id === id && !a.isDeleted);
      if (!asset) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
      const hasPosted = _fileAcctFixedAssets.schedule.some(s => s.assetId === id && s.status === "posted");
      if (hasPosted) return res.status(400).json({ ok: false, message: "이미 상각전표가 발행된 자산은 삭제할 수 없습니다." });
      asset.isDeleted = true;
      _saveFileAcctFixedAssets();
      return res.json({ ok: true });
    }
    const { rows } = await pool.query("SELECT 1 FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
    const { rows: postedRows } = await pool.query(
      "SELECT 1 FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND company_id = $2 AND data->>'status' = 'posted' LIMIT 1", [id, companyId]
    );
    if (postedRows.length) return res.status(400).json({ ok: false, message: "이미 상각전표가 발행된 자산은 삭제할 수 없습니다." });
    await pool.query("UPDATE fixed_assets SET is_deleted = TRUE WHERE id = $1 AND company_id = $2", [id, companyId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// scheduleId(RCPS)와 동일한 이유로, assetId+year 단위 in-flight 가드가 필요하다.
const _faSchedulePostInFlight = new Set();

app.post("/api/accounting/fixed-assets/:id/depreciation-schedule/:year/post", async (req, res) => {
  const assetId = req.params.id;
  const year = parseInt(req.params.year);
  const lockKey = `${assetId}:${year}`;
  let lockedJsonMode = false;
  try {
    if (!requireAdmin(req, res)) return;
    const companyId = req.auth.companyId || null;
    const { user, depreciationExpenseAccountId, accumulatedDepreciationAccountId } = req.body || {};
    if (!depreciationExpenseAccountId || !accumulatedDepreciationAccountId) {
      return res.status(400).json({ ok: false, message: "감가상각비, 감가상각누계액 계정과목은 모두 필수입니다." });
    }
    if (!USE_JSON_FILE) {
      return await _runPgIdempotentCommand(req, res, async pgClient => {
        // 자산 → 상각표 순서로 잠가 수정 API와 lock ordering을 맞춘다.
        const { rows: assetRows } = await pgClient.query(
        "SELECT data FROM fixed_assets WHERE id = $1 AND company_id = $2 AND is_deleted = FALSE FOR UPDATE",
        [assetId, companyId]
        );
        if (!assetRows.length) return { status: 404, body: { ok: false, message: "고정자산을 찾을 수 없습니다." } };
        const asset = assetRows[0].data;
        const { rows } = await pgClient.query(
          "SELECT data FROM fixed_asset_depreciation_schedule WHERE asset_id = $1 AND year = $2 AND company_id = $3 FOR UPDATE",
          [assetId, year, companyId]
        );
        if (!rows.length) return { status: 404, body: { ok: false, message: "해당 연도의 상각 스케줄을 찾을 수 없습니다." } };
        const scheduleRow = rows[0].data;
        if (scheduleRow.status === "posted") return { status: 400, body: { ok: false, message: "이미 전표가 발행된 연도입니다." } };
        if (asset.status === "disposed" && asset.disposalDate && year > new Date(asset.disposalDate).getFullYear()) {
          return { status: 400, body: { ok: false, message: "처분일 이후 연도의 감가상각비는 발행할 수 없습니다." } };
        }
        const voucher = await _issuePostedVoucher(companyId, {
          date: `${year}-12-31`,
          description: `감가상각비 (${asset.name} ${year}년)`,
          lines: [
            { accountId: depreciationExpenseAccountId, debit: scheduleRow.depreciationExpense, credit: 0 },
            { accountId: accumulatedDepreciationAccountId, debit: 0, credit: scheduleRow.depreciationExpense },
          ],
          user, category: "adjustment",
        }, pgClient);
        const updatedSchedule = { ...scheduleRow, status: "posted", voucherId: voucher.id };
        await pgClient.query(
          "UPDATE fixed_asset_depreciation_schedule SET data = $4, updated_at = NOW() WHERE asset_id = $1 AND year = $2 AND company_id = $3",
          [assetId, year, companyId, updatedSchedule]
        );
        return { body: { ok: true, schedule: updatedSchedule, voucher } };
      });
    }

    // JSON 파일 모드는 프로세스 내 잠금 + 파일 멱등성 기록을 사용한다.
    if (_faSchedulePostInFlight.has(lockKey)) {
      return res.status(409).json({ ok: false, message: "이 연도는 다른 요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요." });
    }
    _faSchedulePostInFlight.add(lockKey);
    lockedJsonMode = true;
    const scheduleRow = _fileAcctFixedAssets.schedule.find(s => s.assetId === assetId && s.year === year);
    if (!scheduleRow) return res.status(404).json({ ok: false, message: "해당 연도의 상각 스케줄을 찾을 수 없습니다." });
    if (scheduleRow.status === "posted") return res.status(400).json({ ok: false, message: "이미 전표가 발행된 연도입니다." });
    const asset = _fileAcctFixedAssets.assets.find(a => a.id === assetId);
    if (!asset) return res.status(404).json({ ok: false, message: "고정자산을 찾을 수 없습니다." });
    if (asset.status === "disposed" && asset.disposalDate && year > new Date(asset.disposalDate).getFullYear()) {
      return res.status(400).json({ ok: false, message: "처분일 이후 연도의 감가상각비는 발행할 수 없습니다." });
    }

    try {
      const voucher = await _issuePostedVoucher(companyId, {
        date: `${year}-12-31`,
        description: `감가상각비 (${asset.name} ${year}년)`,
        lines: [
          { accountId: depreciationExpenseAccountId, debit: scheduleRow.depreciationExpense, credit: 0 },
          { accountId: accumulatedDepreciationAccountId, debit: 0, credit: scheduleRow.depreciationExpense },
        ],
        user, category: "adjustment",
      });

      const updatedSchedule = { ...scheduleRow, status: "posted", voucherId: voucher.id };
      const idx = _fileAcctFixedAssets.schedule.findIndex(s => s.assetId === assetId && s.year === year);
      _fileAcctFixedAssets.schedule[idx] = updatedSchedule;
      _saveFileAcctFixedAssets();
      res.json({ ok: true, schedule: updatedSchedule, voucher });
    } catch (e) {
      throw e;
    }
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, message: _safeErrMsg(e) }); }
  finally {
    if (lockedJsonMode) _faSchedulePostInFlight.delete(lockKey);
  }
});

// ── 영업/재고 모듈 (품목 / 위치 / 견적서 / 발주서 / 재고 입출고) ──────────────────
// 회계 모듈과 동일하게 서버-권위형: 번호 발급·상태 전환·발주 입고 시 재고 반영을
// 서버가 직접 처리한다. JSON 파일 모드는 `_fileErp`, PostgreSQL 모드는 전용 테이블 사용.

function _erpAccountingPaths() {
  return [JSON_FILE.replace(/\.json$/, "-erp.json"), JSON_FILE.replace(/\.json$/, "-accounting.json")];
}
function _recoverFileErpAccounting(publish = true) {
  const paths = _erpAccountingPaths();
  const recovered = require("./lib/json-pair-transaction").recoverJsonPair(paths,
    JSON_FILE + ".erp-accounting-journal", _atomicWriteFileSync);
  if (recovered && publish) {
    _fileErp = { ..._fileErp, ...JSON.parse(fs.readFileSync(paths[0], "utf8")) };
    _fileAccounting = { ..._fileAccounting, ...JSON.parse(fs.readFileSync(paths[1], "utf8")) };
  }
}
function _commitFileErpAccounting(erp, accounting) {
  require("./lib/json-pair-transaction").commitJsonPair(_erpAccountingPaths(),
    JSON_FILE + ".erp-accounting-journal", [erp, accounting], _atomicWriteFileSync);
  _fileErp = erp;
  _fileAccounting = accounting;
}
function _commitFileErp(state) {
  const erpFile = JSON_FILE.replace(/\.json$/, "-erp.json");
  _atomicWriteFileSync(erpFile, JSON.stringify(state, null, 2));
  _fileErp = state;
}
function _commitFileErpMaster(collection, id, row, restore = false) {
  const stored = _fileErp[collection];
  const deletedIds = new Set(_fileErp.masterTombstones?.[collection] || []);
  if (row && deletedIds.has(id) && !restore) throw _erpMasterDeleted();
  const rows = row ? stored.slice() : stored.filter(entry => entry.id !== id);
  if (row) {
    const index = rows.findIndex(entry => entry.id === id);
    if (index < 0) rows.push(row);
    else rows[index] = row;
  }
  if (row) deletedIds.delete(id);
  else if (stored.some(entry => entry.id === id)) deletedIds.add(id);
  _commitFileErp({ ..._fileErp, [collection]: rows,
    masterTombstones: { ..._fileErp.masterTombstones, [collection]: [...deletedIds] } });
}
function _erpMasterDeleted() {
  return httpError(409, "ERP_MASTER_DELETED", "다른 작업에서 삭제된 자료입니다. 현재 입력 내용으로 복원할지 확인해 주세요.");
}
const ERP_MASTER_TABLES = new Map([
  ["items", "erp_items"], ["locations", "erp_locations"], ["salesTargets", "erp_sales_targets"],
]);
function _erpMasterConflict() {
  return httpError(409, "ERP_MASTER_CONFLICT", "다른 작업에서 변경된 자료입니다. 입력 내용은 유지됩니다. 최신 자료를 다시 확인해 주세요.");
}
function _validateErpMasterRevision(expectedRevision) {
  if (expectedRevision !== undefined && (typeof expectedRevision !== "string" ||
      !/^(legacy|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(expectedRevision))) {
    throw httpError(400, "ERP_MASTER_REVISION_INVALID", "편집 버전이 올바르지 않습니다. 자료를 다시 열어 주세요.");
  }
}
async function _saveErpMaster(collection, id, companyId, row, restore, expectedRevision) {
  _validateErpMasterRevision(expectedRevision);
  const saved = { ...row, _rev: crypto.randomUUID() };
  if (USE_JSON_FILE) {
    const current = _fileErp[collection].find(entry => entry.id === id);
    const deleted = (_fileErp.masterTombstones?.[collection] || []).includes(id);
    if (deleted && restore !== true) throw _erpMasterDeleted();
    if (current ? (current._rev || "legacy") !== expectedRevision : !deleted && expectedRevision !== undefined) throw _erpMasterConflict();
    _commitFileErpMaster(collection, id, saved, restore === true);
    return saved;
  }
  const table = ERP_MASTER_TABLES.get(collection);
  if (!table) throw new Error("Unknown ERP master type");
  // The revision comparison runs inside the conflicting row's update lock.
  // Supplying an edit revision must never create a missing record.
  const result = await pool.query(
    `INSERT INTO ${table} (id, company_id, data)
     SELECT $1,$2,$3 WHERE $5::text IS NULL OR EXISTS (SELECT 1 FROM ${table} WHERE id=$1 AND company_id=$2)
     ON CONFLICT (company_id, id) DO UPDATE SET data = $3, is_deleted = FALSE, updated_at = NOW()
     WHERE (${table}.is_deleted = TRUE AND $4::boolean)
        OR (${table}.is_deleted = FALSE AND COALESCE(${table}.data->>'_rev', 'legacy') = $5::text)
     RETURNING id`,
    [id, companyId, saved, restore === true, expectedRevision ?? null]);
  if (!result.rowCount) {
    const current = await pool.query(`SELECT is_deleted FROM ${table} WHERE id=$1 AND company_id=$2`, [id, companyId]);
    if (current.rows[0]?.is_deleted) throw _erpMasterDeleted();
    throw _erpMasterConflict();
  }
  return saved;
}
// Only single-document changes use this helper. Shipping, receiving and conversion
// keep their wider transactions so the inventory, invoice and document commit together.
const ERP_DOCUMENT_TABLES = new Map([
  ["quotations", "erp_quotations"], ["purchaseOrders", "erp_purchase_orders"], ["purchaseRequests", "erp_purchase_requests"],
]);
async function _changeErpDocument(kind, id, companyId, { from, patch, message, ownerId }) {
  const table = ERP_DOCUMENT_TABLES.get(kind);
  if (!table) throw new Error("Unknown ERP document type");
  function validate(record, status) {
    if (!record) throw httpError(404, "ERP_DOCUMENT_NOT_FOUND", "문서를 찾을 수 없습니다.");
    if (ownerId !== undefined && String(record.requestedById) !== String(ownerId)) {
      throw httpError(403, "ERP_NOT_OWNER", "본인 요청만 삭제할 수 있습니다.");
    }
    if (!from.includes(status)) throw httpError(400, "ERP_DOCUMENT_STATE", message);
    if (!patch && kind === "purchaseOrders" && record.sourcePurchaseRequestId) {
      throw httpError(409, "ERP_ORDER_LINKED", "구매요청에서 전환된 발주서입니다. 이력을 유지하려면 삭제 대신 취소하세요.");
    }
  }
  if (USE_JSON_FILE) {
    const rows = _fileErp[kind], current = rows.find(row => row.id === id);
    validate(current, current?.status);
    const next = patch ? { ...current, ...patch } : null;
    const state = { ..._fileErp, [kind]: next ? rows.map(r => r === current ? next : r) : rows.filter(r => r !== current) };
    _commitFileErp(state);
    return next || current;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT data, status FROM ${table} WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
    const current = rows[0]?.data;
    validate(current, rows[0]?.status);
    const next = patch ? { ...current, ...patch } : null;
    if (next) await client.query(`UPDATE ${table} SET status=$3, data=$4, updated_at=NOW() WHERE id=$1 AND company_id=$2`, [id, companyId, next.status, next]);
    else await client.query(`DELETE FROM ${table} WHERE id=$1 AND company_id=$2`, [id, companyId]);
    await client.query("COMMIT");
    return next || current;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally { client.release(); }
}
function _saveFilePms() {
  const pmsFile = JSON_FILE.replace(/\.json$/, "-pms.json");
  _atomicWriteFileSync(pmsFile, JSON.stringify(_filePms, null, 2));
}
function _saveFileRecruit() {
  const recruitFile = JSON_FILE.replace(/\.json$/, "-recruit.json");
  _atomicWriteFileSync(recruitFile, JSON.stringify(_fileRecruit, null, 2));
}
function _issueFileErpNumber(collection, current, patch, seqKey, numberField, prefix, year) {
  const seq = (_fileErp[seqKey]?.[year] || 0) + 1;
  const issued = { ...current, ...patch, [numberField]: `${prefix}-${year}-${String(seq).padStart(6, "0")}` };
  _commitFileErp({
    ..._fileErp,
    [seqKey]: { ..._fileErp[seqKey], [year]: seq },
    [collection]: _fileErp[collection].map(row => row === current ? issued : row),
  });
  return issued;
}
// 수량·단가에 음수가 들어와도 아무 검증 없이 통과해, 견적서 → 출고(재고 차감) → 세금계산서
// 발행까지 그대로 흘러갔다. 그 결과 마이너스 공급가액 세금계산서가 만들어지고 부가세
// 신고자료(/api/accounting/vat-report)의 매출세액 집계가 왜곡되며, 출고 시에는 "음수 출고"가
// 사실상 입고로 작용해 있지도 않은 재고가 늘어난다. 금액을 되돌리는 것은 반품·수정 전표로
// 해야 할 일이지 음수 라인으로 할 일이 아니므로, 입력 단계에서 거부한다.
// 재고 원장은 itemId/locationId를 참조만 하고 존재 검증은 하지 않아, 오타나 연동 실수로
// 없는 id를 보내면 어떤 품목·창고 화면에도 안 보이는 유령 원장 행이 조용히 쌓였다
// (재고 합계에는 잡히므로 "품목명이 빈 칸인 수량"으로만 드러난다).
function _fileErpRefsError(itemIds, locationIds) {
  if (itemIds.filter(Boolean).some(id => !_fileErp.items.some(row => row.id === id))) return "품목을 찾을 수 없습니다.";
  if (locationIds.filter(Boolean).some(id => !_fileErp.locations.some(row => row.id === id))) return "위치(창고)를 찾을 수 없습니다.";
  return null;
}
async function _erpRefsExist(itemId, locationIds, companyId, externalClient) {
  const locs = locationIds.filter(Boolean);
  if (USE_JSON_FILE) return _fileErpRefsError([itemId], locs);
  const db = externalClient || pool;
  const lock = externalClient ? " FOR SHARE" : "";
  if (itemId) {
    const { rows } = await db.query(
      `SELECT 1 FROM erp_items WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)${lock}`, [itemId, companyId]
    );
    if (!rows.length) return "품목을 찾을 수 없습니다.";
  }
  for (const l of locs) {
    const { rows } = await db.query(
      `SELECT 1 FROM erp_locations WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)${lock}`, [l, companyId]
    );
    if (!rows.length) return "위치(창고)를 찾을 수 없습니다.";
  }
  return null;
}
function _checkErpStockDocument(record) {
  if (!record.locationId || !Array.isArray(record.lines) || !record.lines.length || record.lines.some(line => !line || !line.itemId)) {
    throw httpError(400, "ERP_STOCK_REFERENCE_REQUIRED", "재고를 반영하려면 모든 라인에 등록된 품목과 창고가 연결되어야 합니다. 품목 연결을 확인해 주세요.");
  }
  const error = _validateItemLines(record.lines);
  if (error) throw httpError(400, "ERP_INVALID_STOCK_LINES", error);
}
function _checkFileErpDocumentRefs(record) {
  const error = _fileErpRefsError((record.lines || []).map(line => line.itemId), [record.locationId]);
  if (error) throw httpError(400, "ERP_REFERENCE_NOT_FOUND", error);
}
async function _lockErpDocumentRefs(client, companyId, record) {
  for (const itemId of [...new Set((record.lines || []).map(line => line.itemId).filter(Boolean))].sort()) {
    const error = await _erpRefsExist(itemId, [], companyId, client);
    if (error) throw httpError(400, "ERP_REFERENCE_NOT_FOUND", error);
  }
  const error = await _erpRefsExist(null, [record.locationId], companyId, client);
  if (error) throw httpError(400, "ERP_REFERENCE_NOT_FOUND", error);
}
async function _insertErpDocument(kind, record, companyId) {
  const table = ERP_DOCUMENT_TABLES.get(kind);
  if (!table) throw new Error("Unknown ERP document type");
  if (USE_JSON_FILE) {
    _checkFileErpDocumentRefs(record);
    _commitFileErp({ ..._fileErp, [kind]: [..._fileErp[kind], record] });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await _lockErpDocumentRefs(client, companyId, record);
    await client.query(`INSERT INTO ${table} (id, doc_date, status, data, company_id) VALUES ($1,$2,$3,$4,$5)`, [record.id, record.date, record.status, record, companyId]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
async function _deleteErpMaster(collection, id, companyId, expectedRevision) {
  _validateErpMasterRevision(expectedRevision);
  const table = ERP_MASTER_TABLES.get(collection);
  if (!table) throw new Error("Unsupported ERP master deletion");
  const hasReferences = collection !== "salesTargets";
  const item = collection === "items";
  const message = "재고 이력 또는 문서에서 사용 중인 자료는 삭제할 수 없습니다. 비활성화를 이용하세요.";
  if (USE_JSON_FILE) {
    const current = _fileErp[collection].find(row => row.id === id);
    if (!current) return;
    if ((current._rev || "legacy") !== expectedRevision) throw _erpMasterConflict();
    const used = hasReferences && (_fileErp.stockLedger.some(row => (item ? row.itemId : row.locationId) === id) ||
      ["quotations", "purchaseOrders", "purchaseRequests"].some(kind => _fileErp[kind].some(doc =>
        item ? (doc.lines || []).some(line => line.itemId === id) : doc.locationId === id)));
    if (used) throw httpError(400, "ERP_MASTER_IN_USE", message);
    _commitFileErpMaster(collection, id, null);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // FOR UPDATE conflicts with the FOR SHARE locks held by creators, including
    // soft deletion (a non-key update). Check references only after obtaining it.
    const target = await client.query(`SELECT id, data, is_deleted FROM ${table} WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
    if (target.rowCount && !target.rows[0].is_deleted) {
      if ((target.rows[0].data._rev || "legacy") !== expectedRevision) throw _erpMasterConflict();
      if (hasReferences) {
        const checks = [...ERP_DOCUMENT_TABLES.values()].map(docTable => item
          ? `EXISTS (SELECT 1 FROM ${docTable} d WHERE (d.company_id=$2 OR d.company_id IS NULL) AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.data->'lines','[]'::jsonb)) ln WHERE ln->>'itemId'=$1))`
          : `EXISTS (SELECT 1 FROM ${docTable} d WHERE (d.company_id=$2 OR d.company_id IS NULL) AND d.data->>'locationId'=$1)`);
        const used = await client.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM erp_stock_ledger WHERE ${item ? "item_id" : "location_id"}=$1 AND (company_id=$2 OR company_id IS NULL)) OR ${checks.join(" OR ")}`, [id, companyId]);
        if (used.rowCount) throw httpError(400, "ERP_MASTER_IN_USE", message);
      }
      await client.query(`UPDATE ${table} SET is_deleted=TRUE, updated_at=NOW() WHERE id=$1 AND company_id=$2`, [id, companyId]);
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

function _validateItemLines(items) {
  for (const it of (items || [])) {
    const q = Number(it.qty), p = Number(it.unitPrice);
    if (!Number.isFinite(q) || q <= 0) return `수량은 0보다 큰 숫자여야 합니다(${it.name || it.itemId || "품목"}).`;
    if (!Number.isFinite(p) || p < 0) return `단가는 0 이상의 숫자여야 합니다(${it.name || it.itemId || "품목"}).`;
    if (it.discountRate !== undefined && it.discountRate !== null && it.discountRate !== "") {
      const d = Number(it.discountRate);
      if (!Number.isFinite(d) || d < 0 || d > 100) return `할인율은 0~100% 사이여야 합니다(${it.name || it.itemId || "품목"}).`;
    }
  }
  return null;
}
// allowDiscount: 견적서만 품목별 할인율을 쓴다(발주서·구매요청은 요청에 실려도 무시).
function _buildItemLineTotals(items, allowDiscount = false) {
  const lines = (items || []).map(it => {
    const rate = allowDiscount ? _lineDiscountRate(it) : 0;
    const supplyAmount = _lineSupplyAmount(it.qty, it.unitPrice, rate);
    const taxAmount = _round2(supplyAmount * 0.1);
    const line = { itemId: it.itemId || null, name: it.name || "", qty: Number(it.qty) || 0, unitPrice: Number(it.unitPrice) || 0, supplyAmount, taxAmount };
    if (rate) line.discountRate = rate;
    return line;
  });
  const supplyTotal = _round2(lines.reduce((s, l) => s + l.supplyAmount, 0));
  const taxTotal = _round2(lines.reduce((s, l) => s + l.taxAmount, 0));
  return { lines, supplyTotal, taxTotal, grandTotal: _round2(supplyTotal + taxTotal) };
}

// ── 품목 마스터 ───────────────────────────────────────────────────────────────
app.get("/api/erp/items", async (req, res) => {
  // 다른 회사 품목이 보이면 안 되므로 company_id로 필터하되, role 제약은 그대로 requireAuth
  // 유지 — member도 구매요청(inv-purchase-requests) 등록을 위해 이 품목 목록을 조회해야 한다.
  if (!requireAuth(req, res)) return;
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, items: _fileErp.items });
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM erp_items WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id", [companyId]
    );
    res.json({ ok: true, items: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/items", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-items")) return;
    const companyId = req.auth.companyId || null;
    const { id, code, name, productName, assetNo, unit, category, safetyStock = 0, unitCost = 0, leadTimeDays = 0, active = true } = req.body || {};
    if (!code || !name) return res.status(400).json({ ok: false, message: "품목코드, 품목명은 필수입니다." });
    const itemId = id || `item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    // leadTimeDays: 발주~입고까지 걸리는 평균 일수(미설정/0 = 재주문점 계산에서 리드타임을
    // 반영하지 않고 기존 단순 부족분(안전재고-현재재고) 방식으로 폴백) — 음수는 의미가
    // 없으므로 0 이상으로 clamp.
    const item = { id: itemId, code, name, productName: productName || "", assetNo: assetNo || "", unit: unit || "EA", category: category || "", safetyStock: Number(safetyStock) || 0, unitCost: Number(unitCost) || 0, leadTimeDays: Math.max(0, Number(leadTimeDays) || 0), active };
    const saved = await _saveErpMaster("items", itemId, req.auth.companyId || null, item, req.body.restore, req.body._rev);
    res.json({ ok: true, item: saved });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/items/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-items")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    await _deleteErpMaster("items", id, companyId, req.body?._rev);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── 창고/위치 마스터 ─────────────────────────────────────────────────────────
app.get("/api/erp/locations", async (req, res) => {
  // items와 동일하게 role은 requireAuth 유지, company_id 필터만 추가.
  if (!requireAuth(req, res)) return;
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, locations: _fileErp.locations });
    const companyId = req.auth.companyId || null;
    const { rows } = await pool.query(
      "SELECT id, data FROM erp_locations WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id", [companyId]
    );
    res.json({ ok: true, locations: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/locations", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-locations")) return;
    const companyId = req.auth.companyId || null;
    const { id, name, address, active = true } = req.body || {};
    if (!name) return res.status(400).json({ ok: false, message: "위치명은 필수입니다." });
    const locId = id || `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const loc = { id: locId, name, address: address || "", active };
    const saved = await _saveErpMaster("locations", locId, req.auth.companyId || null, loc, req.body.restore, req.body._rev);
    res.json({ ok: true, location: saved });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/locations/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-locations")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    await _deleteErpMaster("locations", id, companyId, req.body?._rev);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── 견적서 (Quotations) ─────────────────────────────────────────────────────
app.get("/api/erp/quotations", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // 견적서 전체 조회는 "sales-quotations" 페이지 전용 — 영업 실적 대시보드(sales-dashboard)는
  // 원본 견적서 레코드 대신 GET .../erp/sales-dashboard(서버 집계)를 쓰도록 이전됐다.
  if (!requirePage(req, res, "sales-quotations")) return;
  try {
    const year = req.query.year ? parseInt(req.query.year) : null;
    if (USE_JSON_FILE) {
      let list = _fileErp.quotations;
      if (year) list = list.filter(q => new Date(q.date).getFullYear() === year);
      return res.json({ ok: true, quotations: list.sort((a, b) => b.date.localeCompare(a.date)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = year
      ? await pool.query("SELECT data FROM erp_quotations WHERE EXTRACT(YEAR FROM doc_date) = $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY doc_date DESC", [year, companyId])
      : await pool.query("SELECT data FROM erp_quotations WHERE (company_id = $1 OR company_id IS NULL) ORDER BY doc_date DESC", [companyId]);
    res.json({ ok: true, quotations: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/quotations", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const companyId = req.auth.companyId || null;
    const { date, validUntil, partnerId, partnerName, locationId, items, memo, user: createdBy } = req.body || {};
    if (!date || !partnerName) return res.status(400).json({ ok: false, message: "견적일자와 거래처명은 필수입니다." });
    if (!_isValidDateStr(date)) return res.status(400).json({ ok: false, code: "INVALID_QUOTATION_DATE", message: "견적일자는 실제 존재하는 날짜를 YYYY-MM-DD 형식으로 입력하세요." });
    if (validUntil != null && validUntil !== "" && (!_isValidDateStr(validUntil) || validUntil < date)) {
      return res.status(400).json({ ok: false, code: "INVALID_QUOTATION_EXPIRY", message: "유효기한은 견적일자와 같거나 이후인 유효한 날짜를 입력하세요." });
    }
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ ok: false, message: "품목을 1개 이상 입력하세요." });
    const _lineErr = _validateItemLines(items);
    if (_lineErr) return res.status(400).json({ ok: false, message: _lineErr });
    const totals = _buildItemLineTotals(items, true);
    const quote = {
      id: `qt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      quoteNo: null, status: "draft",
      date, validUntil: validUntil || "", partnerId: partnerId || null, partnerName, locationId: locationId || null,
      ...totals, memo: memo || "",
      createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
    };
    await _insertErpDocument("quotations", quote, companyId);
    res.json({ ok: true, quotation: quote });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// 견적서 복사 — 기존 견적서의 거래처·위치·품목(할인율 포함)으로 새 임시 저장 견적서를 만든다.
// 출고·반품·세금계산서 이력은 복사하지 않는다. 견적일은 오늘(한국)이고, 유효기한은 원본과
// 같은 기간만큼 뒤로 잡는다.
app.post("/api/erp/quotations/:id/copy", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const companyId = req.auth.companyId || null;
    let src;
    if (USE_JSON_FILE) src = _fileErp.quotations.find(q => q.id === req.params.id);
    else {
      const { rows } = await pool.query("SELECT data FROM erp_quotations WHERE id = $1 AND company_id = $2", [req.params.id, companyId]);
      src = rows[0] && rows[0].data;
    }
    if (!src) return res.status(404).json({ ok: false, message: "견적서를 찾을 수 없습니다." });
    const date = req.body && req.body.date ? String(req.body.date) : _erpTodayKst();
    if (!_isValidDateStr(date)) return res.status(400).json({ ok: false, code: "INVALID_QUOTATION_DATE", message: "견적일자는 실제 존재하는 날짜를 YYYY-MM-DD 형식으로 입력하세요." });
    let validUntil = "";
    if (src.validUntil && src.date && _isValidDateStr(src.validUntil) && _isValidDateStr(src.date)) {
      const span = Math.round((Date.parse(src.validUntil) - Date.parse(src.date)) / 86400000);
      if (span >= 0) validUntil = new Date(Date.parse(date) + span * 86400000).toISOString().slice(0, 10);
    }
    const items = (src.lines || []).map(l => ({ itemId: l.itemId, name: l.name, qty: l.qty, unitPrice: l.unitPrice, discountRate: l.discountRate }));
    const totals = _buildItemLineTotals(items, true);
    const quote = {
      id: `qt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      quoteNo: null, status: "draft",
      date, validUntil, partnerId: src.partnerId || null, partnerName: src.partnerName, locationId: src.locationId || null,
      ...totals, memo: src.memo || "",
      copiedFromId: src.id, copiedFromNo: src.quoteNo || "",
      createdBy: (req.body && req.body.user) || "unknown", createdAt: new Date().toISOString(),
    };
    await _insertErpDocument("quotations", quote, companyId);
    res.json({ ok: true, quotation: quote });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/quotations/:id/send", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const year = new Date().getFullYear();
    if (USE_JSON_FILE) {
      const q = _fileErp.quotations.find(q => q.id === id);
      if (!q) return res.status(404).json({ ok: false, message: "견적서를 찾을 수 없습니다." });
      if (q.status !== "draft") return res.status(400).json({ ok: false, message: "임시 저장 상태의 견적서만 발송할 수 있습니다." });
      const quotation = _issueFileErpNumber("quotations", q, {
        status: "sent", sentBy: req.body.user || "unknown", sentAt: new Date().toISOString(),
      }, "quoteSeq", "quoteNo", "QT", year);
      return res.json({ ok: true, quotation });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT data, status FROM erp_quotations WHERE id = $1 AND company_id = $2 FOR UPDATE", [id, companyId]);
      if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: "견적서를 찾을 수 없습니다." }); }
      if (rows[0].status !== "draft") { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: "임시 저장 상태의 견적서만 발송할 수 있습니다." }); }
      const { rows: seqRows } = await client.query(
        "INSERT INTO erp_quote_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = erp_quote_seq.seq + 1 RETURNING seq", [companyId, year]
      );
      const quoteNo = `QT-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
      const q = { ...rows[0].data, quoteNo, status: "sent", sentBy: req.body.user || "unknown", sentAt: new Date().toISOString() };
      await client.query("UPDATE erp_quotations SET status = 'sent', data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, companyId, q]);
      await client.query("COMMIT");
      res.json({ ok: true, quotation: q });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/quotations/:id/accept", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const q = await _changeErpDocument("quotations", id, companyId, {
      from: ["sent"],
      patch: { status: "accepted", acceptedBy: req.body.user || "unknown", acceptedAt: new Date().toISOString() },
      message: "발송된 견적서만 수주 확정할 수 있습니다.",
    });
    res.json({ ok: true, quotation: q });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// erp_stock_ledger는 append-only 원장이라(현재고 = item+location의 모든 행 합) 그
// item+location에 이미 존재하는 행만 잠그는 `SELECT ... FOR UPDATE`로는 동시성을 막을 수
// 없다 — 동시에 들어오는 다른 트랜잭션의 새 INSERT는 그 잠금의 대상이 아니기 때문("phantom"
// 문제). 실측 확인: FOR UPDATE를 쓰던 ship/transfer조차 재고가 마이너스로 내려갈 만큼
// 동시 출고가 겹쳐 처리됐다. pg_advisory_xact_lock은 "그 시점에 존재하는 행"이 아니라
// item+location이라는 논리적 키 자체에 잠금을 걸어, 그 조합을 다루는 모든 동시 요청을
// 트랜잭션이 끝날 때까지 확실히 순번대로 세운다(요청 시점에 해당 행이 있었는지와 무관).
// 여러 키를 한 트랜잭션에서 잠글 때는 항상 정렬된 순서로 잠가야 서로 다른 순서로 잠그는
// 두 트랜잭션이 맞물려 교착(deadlock)되는 것을 막을 수 있다.
// companyId를 키 문자열 앞에 붙여, 서로 다른 회사가 우연히 같은 itemId/locationId(레거시
// 데이터 등)를 갖더라도 advisory lock이 회사 간에 섞이지 않게 한다.
async function _lockStockKeys(client, companyId, pairs) {
  const keys = [...new Set(pairs.map(([itemId, locationId]) => `stock:${companyId || ""}:${itemId}:${locationId}`))].sort();
  for (const k of keys) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [k]);
}

// ── 부분 출고·입고 + 반품 (견적서 출고 / 발주서 입고 공용 흐름) ─────────────────────
// 한 문서를 여러 회차(fulfillments[])로 나눠 출고(견적서)·입고(발주서)할 수 있고, 회차마다
// 재고 원장과 세금계산서가 따로 만들어진다. 반품(returns[])은 특정 회차의 처리분 안에서만
// 가능하며 재고를 되돌리고 원본 세금계산서를 가리키는 음수 금액의 수정세금계산서를 발행한다.
// 예전(회차 개념이 없던) 문서는 status가 완료(shipped/received)면 전량 1회차로 간주한다.
const _ERP_FLOWS = {
  quotation: {
    collection: "quotations", table: "erp_quotations", noField: "quoteNo", responseKey: "quotation",
    allowed: ["accepted", "partially_shipped"], partial: "partially_shipped", done: "shipped",
    notFound: "견적서를 찾을 수 없습니다.", badStatus: "수주 확정된 견적서만 출고 처리할 수 있습니다.",
    noReturnMsg: "출고된 이력이 있는 견적서만 반품 처리할 수 있습니다.",
    noLocationMsg: "출고 위치가 지정되지 않은 견적서입니다.",
    direction: "sales", stockType: "out", returnStockType: "in",
    refType: "quotation", returnRefType: "quotation_return",
    memo: "견적 출고", returnMemo: "견적 반품 입고", doneBy: ["shippedBy", "shippedAt"],
  },
  po: {
    collection: "purchaseOrders", table: "erp_purchase_orders", noField: "poNo", responseKey: "purchaseOrder",
    allowed: ["ordered", "partially_received"], partial: "partially_received", done: "received",
    notFound: "발주서를 찾을 수 없습니다.", badStatus: "발주 확정 상태의 발주서만 입고 처리할 수 있습니다.",
    noReturnMsg: "입고된 이력이 있는 발주서만 반품 처리할 수 있습니다.",
    noLocationMsg: null,
    direction: "purchase", stockType: "in", returnStockType: "out",
    refType: "po", returnRefType: "po_return",
    memo: "발주 입고", returnMemo: "발주 반품 출고", doneBy: ["receivedBy", "receivedAt"],
  },
};
function _erpTodayKst() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
// 문서의 처리 회차 목록. 회차 기록이 없는 예전 완료 문서는 전량 1회차로 합성한다.
function _erpDocFulfillments(flow, doc) {
  if (Array.isArray(doc.fulfillments)) return doc.fulfillments;
  if (doc.status === flow.done) {
    return [{
      round: 1, at: doc[flow.doneBy[1]] || "", by: doc[flow.doneBy[0]] || "",
      lines: (doc.lines || []).map((l, index) => ({ index, qty: Number(l.qty) || 0 })),
      taxInvoiceId: doc.taxInvoiceId || null, taxInvoiceNo: doc.taxInvoiceNo || "", legacy: true,
    }];
  }
  return [];
}
function _erpQtyMap(records) {
  const map = new Map();
  for (const rec of records) for (const l of (rec.lines || [])) map.set(l.index, _round2((map.get(l.index) || 0) + (Number(l.qty) || 0)));
  return map;
}
// 처리 계획: 요청 본문의 lines([{index,qty}])를 검증한다. 생략하면 잔여 수량 전부.
function _erpPlanFulfill(flow, doc, body) {
  const done = _erpQtyMap(_erpDocFulfillments(flow, doc));
  const remaining = (doc.lines || []).map((l, i) => _round2((Number(l.qty) || 0) - (done.get(i) || 0)));
  let picks;
  if (body.lines === undefined || body.lines === null) {
    picks = remaining.map((qty, index) => ({ index, qty })).filter(p => p.qty > 0);
  } else {
    if (!Array.isArray(body.lines) || !body.lines.length) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "처리할 품목 수량을 입력하세요.");
    const seen = new Set();
    picks = [];
    for (const raw of body.lines) {
      const index = Number(raw?.index), qty = Number(raw?.qty);
      if (!Number.isInteger(index) || index < 0 || index >= remaining.length) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "존재하지 않는 품목 라인입니다.");
      if (seen.has(index)) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "같은 품목 라인을 중복해서 입력할 수 없습니다.");
      seen.add(index);
      if (!Number.isFinite(qty) || qty <= 0) throw httpError(400, "ERP_FULFILL_LINES_INVALID", `수량은 0보다 큰 숫자여야 합니다(${doc.lines[index].name || doc.lines[index].itemId}).`);
      if (_round2(qty) > remaining[index]) throw httpError(400, "ERP_FULFILL_QTY_EXCEEDED", `잔여 수량(${remaining[index]})을 초과했습니다(${doc.lines[index].name || doc.lines[index].itemId}).`);
      picks.push({ index, qty: _round2(qty) });
    }
  }
  if (!picks.length) throw httpError(400, "ERP_NOTHING_TO_FULFILL", "처리할 잔여 수량이 없습니다.");
  return picks;
}
// 반품 계획: 선택한 회차의 처리분 중 아직 반품되지 않은 수량 안에서만 허용한다.
function _erpPlanReturn(flow, doc, body) {
  const rounds = _erpDocFulfillments(flow, doc);
  if (!rounds.length) throw httpError(400, "ERP_NO_FULFILLMENT", flow.noReturnMsg);
  const roundNo = Number(body.round);
  const round = rounds.find(r => r.round === roundNo);
  if (!round) throw httpError(400, "ERP_ROUND_NOT_FOUND", "반품할 회차를 선택하세요.");
  if (!Array.isArray(body.lines) || !body.lines.length) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "반품할 품목 수량을 입력하세요.");
  const returned = _erpQtyMap((doc.returns || []).filter(r => r.round === roundNo));
  const base = _erpQtyMap([round]);
  const seen = new Set();
  const picks = [];
  for (const raw of body.lines) {
    const index = Number(raw?.index), qty = Number(raw?.qty);
    if (!Number.isInteger(index) || !base.has(index)) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "해당 회차에 처리되지 않은 품목입니다.");
    if (seen.has(index)) throw httpError(400, "ERP_FULFILL_LINES_INVALID", "같은 품목 라인을 중복해서 입력할 수 없습니다.");
    seen.add(index);
    const name = doc.lines[index]?.name || doc.lines[index]?.itemId;
    if (!Number.isFinite(qty) || qty <= 0) throw httpError(400, "ERP_FULFILL_LINES_INVALID", `수량은 0보다 큰 숫자여야 합니다(${name}).`);
    const returnable = _round2(base.get(index) - (returned.get(index) || 0));
    if (_round2(qty) > returnable) throw httpError(400, "ERP_RETURN_QTY_EXCEEDED", `반품 가능 수량(${returnable})을 초과했습니다(${name}).`);
    picks.push({ index, qty: _round2(qty) });
  }
  return { round, picks };
}
function _erpPickLines(doc, picks) {
  return picks.map(p => ({ ...doc.lines[p.index], qty: p.qty }));
}
function _erpLedgerRows(flow, doc, picks, ctx) {
  return _erpPickLines(doc, picks).map(l => {
    const row = {
      itemId: l.itemId, locationId: doc.locationId, type: ctx.type, qty: l.qty,
      refType: ctx.refType, refId: doc.id, refNo: doc[flow.noField], round: ctx.round,
      memo: `${ctx.memo} (${doc[flow.noField]})${ctx.showRound ? ` ${ctx.round}차` : ""}`,
      createdBy: ctx.user, createdAt: ctx.now,
    };
    // 발주 입고는 발주 단가를 재고평가용 취득단가로 남긴다(재고평가는 이 값을 읽는다).
    if (ctx.type === "in" && ctx.refType === "po") row.unitCost = Math.max(0, Number(l.unitPrice) || 0);
    return row;
  });
}
function _erpNewId(prefix) { return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`; }
// 회차 세금계산서(양수) 또는 반품 수정세금계산서(음수 수량 → 음수 금액).
function _erpBuildInvoice(flow, doc, ctx) {
  const sign = ctx.amend ? -1 : 1;
  const totals = _buildTaxInvoiceTotals(_erpPickLines(doc, ctx.picks).map(l => ({ ...l, qty: l.qty * sign })));
  const inv = {
    id: _erpNewId("ti"), invoiceNo: ctx.invoiceNo, status: "issued", direction: flow.direction,
    issueDate: ctx.issueDate, partnerId: doc.partnerId || null, partnerName: doc.partnerName, partnerBizNo: ctx.partnerBizNo || "",
    ...totals,
    createdBy: ctx.user, createdAt: ctx.now,
    sourceType: ctx.amend ? flow.returnRefType : flow.refType, sourceId: doc.id, sourceNo: doc[flow.noField], round: ctx.round,
  };
  if (ctx.amend) {
    inv.invoiceKind = "amendment";
    inv.amendsInvoiceId = ctx.original?.id || ctx.round_taxInvoiceId || null;
    inv.amendsInvoiceNo = ctx.original?.invoiceNo || ctx.round_taxInvoiceNo || "";
    inv.amendReason = ctx.reason;
    inv.returnId = ctx.returnId;
  }
  return inv;
}
function _erpFulfilledDoc(flow, doc, picks, ctx) {
  const fulfillments = [..._erpDocFulfillments(flow, doc), {
    round: ctx.round, at: ctx.now, by: ctx.user, date: ctx.issueDate, lines: picks,
    taxInvoiceId: ctx.invoice.id, taxInvoiceNo: ctx.invoice.invoiceNo,
  }];
  const doneQty = _erpQtyMap(fulfillments);
  const complete = (doc.lines || []).every((l, i) => _round2((Number(l.qty) || 0) - (doneQty.get(i) || 0)) <= 0);
  return {
    ...doc, fulfillments, status: complete ? flow.done : flow.partial,
    [flow.doneBy[0]]: ctx.user, [flow.doneBy[1]]: ctx.now,
    taxInvoiceId: ctx.invoice.id, taxInvoiceNo: ctx.invoice.invoiceNo,
  };
}
function _erpReturnedDoc(doc, round, picks, ctx) {
  const returns = [...(doc.returns || []), {
    id: ctx.returnId, round, at: ctx.now, by: ctx.user, date: ctx.issueDate, reason: ctx.reason, lines: picks,
    taxInvoiceId: ctx.invoice.id, taxInvoiceNo: ctx.invoice.invoiceNo,
  }];
  return { ...doc, returns };
}
function _erpCurrentStock(rows, itemId, locationId) {
  return rows.filter(s => s.itemId === itemId && s.locationId === locationId)
    .reduce((sum, s) => sum + (s.type === "out" ? -Math.abs(s.qty) : Math.abs(s.qty)), 0);
}

async function _handleErpFulfill(flow, req, res) {
  const id = req.params.id;
  const companyId = req.auth.companyId || null;
  const body = req.body || {};
  const user = body.user || "unknown";
  const now = new Date().toISOString();
  if (body.date !== undefined && body.date !== null && body.date !== "" && !_isValidDateStr(body.date)) {
    return res.status(400).json({ ok: false, message: "처리일자는 실제 존재하는 YYYY-MM-DD 형식이어야 합니다." });
  }
  if (USE_JSON_FILE) {
    const erp = structuredClone(_fileErp), accounting = structuredClone(_fileAccounting);
    const doc = erp[flow.collection].find(d => d.id === id);
    if (!doc) return res.status(404).json({ ok: false, message: flow.notFound });
    if (!flow.allowed.includes(doc.status)) return res.status(400).json({ ok: false, message: flow.badStatus });
    if (flow.noLocationMsg && !doc.locationId) return res.status(400).json({ ok: false, message: flow.noLocationMsg });
    _checkErpStockDocument(doc);
    _checkFileErpDocumentRefs(doc);
    const picks = _erpPlanFulfill(flow, doc, body);
    const round = _erpDocFulfillments(flow, doc).length + 1;
    if (flow.stockType === "out") {
      for (const l of _requiredShipmentStock(_erpPickLines(doc, picks))) {
        const current = _erpCurrentStock(erp.stockLedger, l.itemId, doc.locationId);
        if (current < l.qty) return res.status(400).json({ ok: false, message: `재고 부족: ${l.name || l.itemId} (현재 ${current} / 필요 ${l.qty})` });
      }
    }
    for (const row of _erpLedgerRows(flow, doc, picks, { type: flow.stockType, refType: flow.refType, memo: flow.memo, round, showRound: round > 1, user, now })) {
      erp.stockLedger.push({ id: _erpNewId("sl"), ...row });
    }
    const issueDate = body.date || doc.date;
    const year = new Date(issueDate).getFullYear();
    accounting.taxInvoiceSeq ||= {};
    const seq = (accounting.taxInvoiceSeq[year] || 0) + 1;
    accounting.taxInvoiceSeq[year] = seq;
    const invoiceNo = `TI-${year}-${String(seq).padStart(6, "0")}`;
    const invoice = _erpBuildInvoice(flow, doc, {
      picks, round, user, now, invoiceNo, issueDate,
      partnerBizNo: accounting.partners.find(p => p.id === doc.partnerId)?.bizNo || "",
    });
    accounting.taxInvoices.push(invoice);
    const updated = _erpFulfilledDoc(flow, doc, picks, { round, user, now, issueDate, invoice });
    Object.assign(doc, updated);
    _commitFileErpAccounting(erp, accounting);
    return res.json({ ok: true, [flow.responseKey]: doc, taxInvoice: _taxInvoiceReference(invoice) });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT data, status FROM ${flow.table} WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId]);
    if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: flow.notFound }); }
    if (!flow.allowed.includes(rows[0].status)) { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: flow.badStatus }); }
    const doc = rows[0].data;
    if (flow.noLocationMsg && !doc.locationId) { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: flow.noLocationMsg }); }
    _checkErpStockDocument(doc);
    await _lockErpDocumentRefs(client, companyId, doc);
    const picks = _erpPlanFulfill(flow, doc, body);
    const round = _erpDocFulfillments(flow, doc).length + 1;
    if (flow.stockType === "out") {
      const required = _requiredShipmentStock(_erpPickLines(doc, picks));
      await _lockStockKeys(client, companyId, required.map(l => [l.itemId, doc.locationId]));
      for (const l of required) {
        const { rows: ledgerRows } = await client.query(
          "SELECT data FROM erp_stock_ledger WHERE item_id = $1 AND location_id = $2 AND company_id = $3 FOR UPDATE", [l.itemId, doc.locationId, companyId]
        );
        const current = ledgerRows.reduce((sum, r) => sum + (r.data.type === "out" ? -Math.abs(r.data.qty) : Math.abs(r.data.qty)), 0);
        if (current < l.qty) { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: `재고 부족: ${l.name || l.itemId} (현재 ${current} / 필요 ${l.qty})` }); }
      }
    }
    for (const row of _erpLedgerRows(flow, doc, picks, { type: flow.stockType, refType: flow.refType, memo: flow.memo, round, showRound: round > 1, user, now })) {
      await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [_erpNewId("sl"), row.itemId, row.locationId, row, companyId]);
    }
    const issueDate = body.date || doc.date;
    const year = new Date(issueDate).getFullYear();
    const { rows: seqRows } = await client.query(
      "INSERT INTO tax_invoice_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = tax_invoice_seq.seq + 1 RETURNING seq", [companyId, year]
    );
    const invoiceNo = `TI-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
    const invoice = _erpBuildInvoice(flow, doc, { picks, round, user, now, invoiceNo, issueDate, partnerBizNo: await _lookupPartnerBizNo(doc.partnerId, companyId, client) });
    await client.query("INSERT INTO tax_invoices (id, invoice_no, issue_date, status, data, company_id) VALUES ($1,$2,$3,'issued',$4,$5)", [invoice.id, invoiceNo, issueDate, invoice, companyId]);
    const updated = _erpFulfilledDoc(flow, doc, picks, { round, user, now, issueDate, invoice });
    await client.query(`UPDATE ${flow.table} SET status = $3, data = $4, updated_at = NOW() WHERE id = $1 AND company_id = $2`, [id, companyId, updated.status, updated]);
    await client.query("COMMIT");
    res.json({ ok: true, [flow.responseKey]: updated, taxInvoice: _taxInvoiceReference(invoice) });
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}

async function _handleErpReturn(flow, req, res) {
  const id = req.params.id;
  const companyId = req.auth.companyId || null;
  const body = req.body || {};
  const user = body.user || "unknown";
  const now = new Date().toISOString();
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (!reason) return res.status(400).json({ ok: false, message: "반품 사유를 입력하세요." });
  if (body.date !== undefined && body.date !== null && body.date !== "" && !_isValidDateStr(body.date)) {
    return res.status(400).json({ ok: false, message: "반품일자는 실제 존재하는 YYYY-MM-DD 형식이어야 합니다." });
  }
  const issueDate = body.date || _erpTodayKst();
  const year = new Date(issueDate).getFullYear();
  const returnId = _erpNewId("ret");
  const voidedOriginal = () => res.status(409).json({ ok: false, code: "ERP_ORIGINAL_INVOICE_VOID", message: "원본 세금계산서가 취소되어 반품 수정세금계산서를 발행할 수 없습니다." });
  if (USE_JSON_FILE) {
    const erp = structuredClone(_fileErp), accounting = structuredClone(_fileAccounting);
    const doc = erp[flow.collection].find(d => d.id === id);
    if (!doc) return res.status(404).json({ ok: false, message: flow.notFound });
    _checkErpStockDocument(doc);
    _checkFileErpDocumentRefs(doc);
    const { round, picks } = _erpPlanReturn(flow, doc, body);
    if (flow.returnStockType === "out") {
      for (const l of _requiredShipmentStock(_erpPickLines(doc, picks))) {
        const current = _erpCurrentStock(erp.stockLedger, l.itemId, doc.locationId);
        if (current < l.qty) return res.status(400).json({ ok: false, message: `재고 부족: ${l.name || l.itemId} (현재 ${current} / 필요 ${l.qty})` });
      }
    }
    const original = round.taxInvoiceId ? accounting.taxInvoices.find(t => t.id === round.taxInvoiceId) : null;
    if (original && original.status === "void") return voidedOriginal();
    for (const row of _erpLedgerRows(flow, doc, picks, { type: flow.returnStockType, refType: flow.returnRefType, memo: flow.returnMemo, round: round.round, showRound: true, user, now })) {
      erp.stockLedger.push({ id: _erpNewId("sl"), ...row });
    }
    accounting.taxInvoiceSeq ||= {};
    const seq = (accounting.taxInvoiceSeq[year] || 0) + 1;
    accounting.taxInvoiceSeq[year] = seq;
    const invoiceNo = `TI-${year}-${String(seq).padStart(6, "0")}`;
    const invoice = _erpBuildInvoice(flow, doc, {
      picks, round: round.round, user, now, invoiceNo, issueDate, amend: true, original, reason, returnId,
      round_taxInvoiceId: round.taxInvoiceId, round_taxInvoiceNo: round.taxInvoiceNo,
      partnerBizNo: accounting.partners.find(p => p.id === doc.partnerId)?.bizNo || "",
    });
    accounting.taxInvoices.push(invoice);
    Object.assign(doc, _erpReturnedDoc(doc, round.round, picks, { returnId, user, now, issueDate, reason, invoice }));
    _commitFileErpAccounting(erp, accounting);
    return res.json({ ok: true, [flow.responseKey]: doc, taxInvoice: _taxInvoiceReference(invoice) });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT data, status FROM ${flow.table} WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId]);
    if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: flow.notFound }); }
    const doc = rows[0].data;
    _checkErpStockDocument(doc);
    await _lockErpDocumentRefs(client, companyId, doc);
    const { round, picks } = _erpPlanReturn(flow, doc, body);
    if (flow.returnStockType === "out") {
      const required = _requiredShipmentStock(_erpPickLines(doc, picks));
      await _lockStockKeys(client, companyId, required.map(l => [l.itemId, doc.locationId]));
      for (const l of required) {
        const { rows: ledgerRows } = await client.query(
          "SELECT data FROM erp_stock_ledger WHERE item_id = $1 AND location_id = $2 AND company_id = $3 FOR UPDATE", [l.itemId, doc.locationId, companyId]
        );
        const current = ledgerRows.reduce((sum, r) => sum + (r.data.type === "out" ? -Math.abs(r.data.qty) : Math.abs(r.data.qty)), 0);
        if (current < l.qty) { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: `재고 부족: ${l.name || l.itemId} (현재 ${current} / 필요 ${l.qty})` }); }
      }
    }
    let original = null;
    if (round.taxInvoiceId) {
      const found = await client.query("SELECT data FROM tax_invoices WHERE id = $1 AND (company_id = $2 OR company_id IS NULL) FOR SHARE", [round.taxInvoiceId, companyId]);
      original = found.rows[0]?.data || null;
    }
    if (original && original.status === "void") { await client.query("ROLLBACK"); return voidedOriginal(); }
    for (const row of _erpLedgerRows(flow, doc, picks, { type: flow.returnStockType, refType: flow.returnRefType, memo: flow.returnMemo, round: round.round, showRound: true, user, now })) {
      await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [_erpNewId("sl"), row.itemId, row.locationId, row, companyId]);
    }
    const { rows: seqRows } = await client.query(
      "INSERT INTO tax_invoice_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = tax_invoice_seq.seq + 1 RETURNING seq", [companyId, year]
    );
    const invoiceNo = `TI-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
    const invoice = _erpBuildInvoice(flow, doc, {
      picks, round: round.round, user, now, invoiceNo, issueDate, amend: true, original, reason, returnId,
      round_taxInvoiceId: round.taxInvoiceId, round_taxInvoiceNo: round.taxInvoiceNo,
      partnerBizNo: await _lookupPartnerBizNo(doc.partnerId, companyId, client),
    });
    await client.query("INSERT INTO tax_invoices (id, invoice_no, issue_date, status, data, company_id) VALUES ($1,$2,$3,'issued',$4,$5)", [invoice.id, invoiceNo, issueDate, invoice, companyId]);
    const updated = _erpReturnedDoc(doc, round.round, picks, { returnId, user, now, issueDate, reason, invoice });
    await client.query(`UPDATE ${flow.table} SET data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2`, [id, companyId, updated]);
    await client.query("COMMIT");
    res.json({ ok: true, [flow.responseKey]: updated, taxInvoice: _taxInvoiceReference(invoice) });
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}

// 출고/매출 처리: 수주 확정된 견적서를 기준으로 재고 출고(원장 차감)와 세금계산서 발행을
// 회차 단위로 처리한다. body.lines([{index,qty}])를 생략하면 잔여 수량 전부를 출고한다.
// 재고 부족 시 거부, 모든 품목이 출고되면 'shipped', 일부만 출고되면 'partially_shipped'.
function _requiredShipmentStock(lines) {
  const required = new Map();
  for (const line of lines) {
    const key = String(line.itemId);
    const item = required.get(key);
    if (item) item.qty += Number(line.qty);
    else required.set(key, { itemId: line.itemId, name: line.name, qty: Number(line.qty) });
  }
  return [...required.values()];
}
app.post("/api/erp/quotations/:id/ship", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    await _handleErpFulfill(_ERP_FLOWS.quotation, req, res);
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});
app.post("/api/erp/quotations/:id/return", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    await _handleErpReturn(_ERP_FLOWS.quotation, req, res);
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/quotations/:id/reject", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const reason = (req.body || {}).reason;
    if (!reason) return res.status(400).json({ ok: false, message: "반려/실주 사유를 입력하세요." });
    const q = await _changeErpDocument("quotations", id, companyId, {
      from: ["sent"],
      patch: { status: "rejected", rejectReason: reason, rejectedBy: req.body.user || "unknown", rejectedAt: new Date().toISOString() },
      message: "발송된 견적서만 처리할 수 있습니다.",
    });
    res.json({ ok: true, quotation: q });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.delete("/api/erp/quotations/:id", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-quotations")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    await _changeErpDocument("quotations", id, companyId, {
      from: ["draft"], patch: null,
      message: "임시 저장 상태의 견적서만 삭제할 수 있습니다.",
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── 발주서 (Purchase orders) ────────────────────────────────────────────────
app.get("/api/erp/purchase-orders", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // 발주서 전체 조회는 "sales-purchase-orders" 페이지 전용 — 구매요청→발주전환
  // (inv-purchase-requests)은 이 목록을 조회하지 않고 새 발주 id만 자기 캐시에 추가한다.
  if (!requirePage(req, res, "sales-purchase-orders")) return;
  try {
    const year = req.query.year ? parseInt(req.query.year) : null;
    if (USE_JSON_FILE) {
      let list = _fileErp.purchaseOrders;
      if (year) list = list.filter(p => new Date(p.date).getFullYear() === year);
      return res.json({ ok: true, purchaseOrders: list.sort((a, b) => b.date.localeCompare(a.date)) });
    }
    const companyId = req.auth.companyId || null;
    const { rows } = year
      ? await pool.query("SELECT data FROM erp_purchase_orders WHERE EXTRACT(YEAR FROM doc_date) = $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY doc_date DESC", [year, companyId])
      : await pool.query("SELECT data FROM erp_purchase_orders WHERE (company_id = $1 OR company_id IS NULL) ORDER BY doc_date DESC", [companyId]);
    res.json({ ok: true, purchaseOrders: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-orders", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    const companyId = req.auth.companyId || null;
    const { date, deliveryDate, partnerId, partnerName, locationId, items, memo, user: createdBy } = req.body || {};
    if (!date || !partnerName) return res.status(400).json({ ok: false, message: "발주일자와 거래처명은 필수입니다." });
    if (!locationId) return res.status(400).json({ ok: false, message: "입고 위치를 선택하세요." });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ ok: false, message: "품목을 1개 이상 입력하세요." });
    if (items.some(it => !it.itemId)) return res.status(400).json({ ok: false, message: "모든 라인에 품목을 선택하세요." });
    const _lineErr = _validateItemLines(items);
    if (_lineErr) return res.status(400).json({ ok: false, message: _lineErr });
    const totals = _buildItemLineTotals(items);
    const po = {
      id: `po_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      poNo: null, status: "draft",
      date, deliveryDate: deliveryDate || "", partnerId: partnerId || null, partnerName, locationId,
      ...totals, memo: memo || "",
      createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
    };
    await _insertErpDocument("purchaseOrders", po, companyId);
    res.json({ ok: true, purchaseOrder: po });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-orders/:id/confirm", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const year = new Date().getFullYear();
    if (USE_JSON_FILE) {
      const po = _fileErp.purchaseOrders.find(p => p.id === id);
      if (!po) return res.status(404).json({ ok: false, message: "발주서를 찾을 수 없습니다." });
      if (po.status !== "draft") return res.status(400).json({ ok: false, message: "임시 저장 상태의 발주서만 발주 확정할 수 있습니다." });
      const purchaseOrder = _issueFileErpNumber("purchaseOrders", po, {
        status: "ordered", orderedBy: req.body.user || "unknown", orderedAt: new Date().toISOString(),
      }, "poSeq", "poNo", "PO", year);
      return res.json({ ok: true, purchaseOrder });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT data, status FROM erp_purchase_orders WHERE id = $1 AND company_id = $2 FOR UPDATE", [id, companyId]);
      if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: "발주서를 찾을 수 없습니다." }); }
      if (rows[0].status !== "draft") { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: "임시 저장 상태의 발주서만 발주 확정할 수 있습니다." }); }
      const { rows: seqRows } = await client.query(
        "INSERT INTO erp_po_seq (company_id, year, seq) VALUES ($1,$2,1) ON CONFLICT (company_id, year) DO UPDATE SET seq = erp_po_seq.seq + 1 RETURNING seq", [companyId, year]
      );
      const poNo = `PO-${year}-${String(seqRows[0].seq).padStart(6, "0")}`;
      const po = { ...rows[0].data, poNo, status: "ordered", orderedBy: req.body.user || "unknown", orderedAt: new Date().toISOString() };
      await client.query("UPDATE erp_purchase_orders SET status = 'ordered', data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, companyId, po]);
      await client.query("COMMIT");
      res.json({ ok: true, purchaseOrder: po });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 입고 처리: 발주 확정된 발주서를 기준으로 재고 입고와 매입 세금계산서 발행을 회차 단위로
// 처리한다(body.lines 생략 시 잔여 수량 전부). 일부만 입고하면 'partially_received'.
app.post("/api/erp/purchase-orders/:id/receive", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    await _handleErpFulfill(_ERP_FLOWS.po, req, res);
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});
app.post("/api/erp/purchase-orders/:id/return", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    await _handleErpReturn(_ERP_FLOWS.po, req, res);
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-orders/:id/cancel", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    const reason = (req.body || {}).reason;
    if (!reason) return res.status(400).json({ ok: false, message: "취소 사유를 입력하세요." });
    const po = await _changeErpDocument("purchaseOrders", req.params.id, req.auth.companyId || null, {
      from: ["draft", "ordered"],
      patch: { status: "cancelled", cancelReason: reason, cancelledBy: req.body.user || "unknown", cancelledAt: new Date().toISOString() },
      message: "이미 입고 또는 취소 처리된 발주서는 취소할 수 없습니다.",
    });
    res.json({ ok: true, purchaseOrder: po });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.delete("/api/erp/purchase-orders/:id", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-purchase-orders")) return;
    await _changeErpDocument("purchaseOrders", req.params.id, req.auth.companyId || null, {
      from: ["draft"], message: "임시 저장 상태의 발주서만 삭제할 수 있습니다.",
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── 구매요청 (Purchase requests — 구성원이 요청, admin이 승인/반려/발주전환) ─────
app.get("/api/erp/purchase-requests", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "inv-purchase-requests")) return;
  try {
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    if (USE_JSON_FILE) {
      let list = _fileErp.purchaseRequests;
      if (role !== "admin") list = list.filter(r => String(r.requestedById) === String(userId));
      return res.json({ ok: true, purchaseRequests: list.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
    }
    const { rows } = role === "admin"
      ? await pool.query("SELECT data FROM erp_purchase_requests WHERE (company_id = $1 OR company_id IS NULL) ORDER BY created_at DESC", [companyId])
      : await pool.query("SELECT data FROM erp_purchase_requests WHERE data->>'requestedById' = $1 AND (company_id = $2 OR company_id IS NULL) ORDER BY created_at DESC", [String(userId), companyId]);
    res.json({ ok: true, purchaseRequests: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-requests", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "inv-purchase-requests")) return;
  try {
    const { empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { date, items, memo, user: requestedBy } = req.body || {};
    if (!date) return res.status(400).json({ ok: false, message: "요청일자는 필수입니다." });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ ok: false, message: "품목을 1개 이상 입력하세요." });
    if (items.some(it => !it.itemId)) return res.status(400).json({ ok: false, message: "모든 라인에 품목을 선택하세요." });
    const _lineErr = _validateItemLines(items);
    if (_lineErr) return res.status(400).json({ ok: false, message: _lineErr });
    const totals = _buildItemLineTotals(items);
    const pr = {
      id: `pr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      status: "pending",
      date, ...totals, memo: memo || "",
      // 과거에는 req.body.userId(클라이언트가 그대로 적어 보낸 값)를 그대로 신뢰해, member
      // 토큰으로도 userId만 admin의 id로 바꿔 보내면 admin 명의로 구매요청이 등록되고
      // (아래 DELETE 라우트의 본인 소유권 검사가 이 값을 근거로 판단하므로) 실제 요청자가
      // 삭제 권한까지 스푸핑할 수 있었다(실측 확인). 서버가 검증한 로그인 토큰(req.auth)만 신뢰한다.
      requestedById: String(userId), requestedBy: requestedBy || "unknown",
      createdAt: new Date().toISOString(),
    };
    await _insertErpDocument("purchaseRequests", pr, companyId);
    res.json({ ok: true, purchaseRequest: pr });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-requests/:id/approve", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-purchase-requests")) return;
    const pr = await _changeErpDocument("purchaseRequests", req.params.id, req.auth.companyId || null, {
      from: ["pending"],
      patch: { status: "approved", approvedBy: req.body.user || "unknown", approvedAt: new Date().toISOString() },
      message: "대기 중인 요청만 승인할 수 있습니다.",
    });
    res.json({ ok: true, purchaseRequest: pr });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-requests/:id/reject", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-purchase-requests")) return;
    const reason = (req.body || {}).reason;
    if (!reason) return res.status(400).json({ ok: false, message: "반려 사유를 입력하세요." });
    const pr = await _changeErpDocument("purchaseRequests", req.params.id, req.auth.companyId || null, {
      from: ["pending"],
      patch: { status: "rejected", rejectReason: reason, rejectedBy: req.body.user || "unknown", rejectedAt: new Date().toISOString() },
      message: "대기 중인 요청만 반려할 수 있습니다.",
    });
    res.json({ ok: true, purchaseRequest: pr });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/purchase-requests/:id/convert-to-po", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-purchase-requests")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { partnerId, partnerName, locationId, user: createdBy } = req.body || {};
    if (!partnerName) return res.status(400).json({ ok: false, message: "거래처명은 필수입니다." });
    if (!locationId) return res.status(400).json({ ok: false, message: "입고 위치를 선택하세요." });
    if (USE_JSON_FILE) {
      const erp = structuredClone(_fileErp);
      const pr = erp.purchaseRequests.find(r => r.id === id);
      if (!pr) return res.status(404).json({ ok: false, message: "구매요청을 찾을 수 없습니다." });
      if (pr.status !== "approved") return res.status(400).json({ ok: false, message: "승인된 요청만 발주로 전환할 수 있습니다." });
      const po = {
        id: `po_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        poNo: null, status: "draft",
        date: new Date().toISOString().slice(0, 10), deliveryDate: "", partnerId: partnerId || null, partnerName, locationId,
        lines: pr.lines, supplyTotal: pr.supplyTotal, taxTotal: pr.taxTotal, grandTotal: pr.grandTotal,
        memo: pr.memo, createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
        sourcePurchaseRequestId: pr.id,
      };
      _checkErpStockDocument(po);
      _checkFileErpDocumentRefs(po);
      erp.purchaseOrders.push(po);
      pr.status = "converted"; pr.convertedPoId = po.id; pr.convertedAt = new Date().toISOString();
      _commitFileErp(erp);
      return res.json({ ok: true, purchaseOrder: po, purchaseRequest: pr });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT data, status FROM erp_purchase_requests WHERE id = $1 AND company_id = $2 FOR UPDATE", [id, companyId]);
      if (!rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ ok: false, message: "구매요청을 찾을 수 없습니다." }); }
      if (rows[0].status !== "approved") { await client.query("ROLLBACK"); return res.status(400).json({ ok: false, message: "승인된 요청만 발주로 전환할 수 있습니다." }); }
      const pr0 = rows[0].data;
      const po = {
        id: `po_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        poNo: null, status: "draft",
        date: new Date().toISOString().slice(0, 10), deliveryDate: "", partnerId: partnerId || null, partnerName, locationId,
        lines: pr0.lines, supplyTotal: pr0.supplyTotal, taxTotal: pr0.taxTotal, grandTotal: pr0.grandTotal,
        memo: pr0.memo, createdBy: createdBy || "unknown", createdAt: new Date().toISOString(),
        sourcePurchaseRequestId: pr0.id,
      };
      _checkErpStockDocument(po);
      await _lockErpDocumentRefs(client, companyId, po);
      await client.query("INSERT INTO erp_purchase_orders (id, doc_date, status, data, company_id) VALUES ($1,$2,'draft',$3,$4)", [po.id, po.date, po, companyId]);
      const pr = { ...pr0, status: "converted", convertedPoId: po.id, convertedAt: new Date().toISOString() };
      await client.query("UPDATE erp_purchase_requests SET status = 'converted', data = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, companyId, pr]);
      await client.query("COMMIT");
      res.json({ ok: true, purchaseOrder: po, purchaseRequest: pr });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.delete("/api/erp/purchase-requests/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "inv-purchase-requests")) return;
  try {
    const { role, empId: userId } = req.auth;
    await _changeErpDocument("purchaseRequests", req.params.id, req.auth.companyId || null, {
      from: ["pending"], ownerId: role === "admin" ? undefined : String(userId),
      message: "대기 중인 요청만 삭제할 수 있습니다.",
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// ── 재고 (Stock — computed from ledger, plus manual adjustment) ──────────────
app.get("/api/erp/stock", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // 재고 현황 전체 조회는 "inv-stock" 페이지 전용 — 견적서 출고/발주서 입고·구매요청 전환
  // 등 다른 화면의 재고 캐시 새로고침(`if(rs?.ok)`로 방어됨)은 각자의 쓰기 API가 서버에서
  // 직접 재고를 반영하므로 이 조회가 막혀도 그 화면 자체의 기능은 그대로 동작한다.
  if (!requirePage(req, res, "inv-stock")) return;
  try {
    let ledger;
    if (USE_JSON_FILE) {
      ledger = _fileErp.stockLedger;
    } else {
      const { rows } = await pool.query("SELECT data FROM erp_stock_ledger WHERE company_id = $1", [req.auth.companyId]);
      ledger = rows.map(r => r.data);
    }
    const balances = new Map();
    for (const l of ledger) {
      const itemId = String(l.itemId), locationId = String(l.locationId);
      const key = JSON.stringify([itemId, locationId]);
      const delta = l.type === "out" ? -Math.abs(l.qty) : Math.abs(l.qty);
      const balance = balances.get(key);
      if (balance) balance.qty += delta;
      else balances.set(key, { itemId, locationId, qty: delta });
    }
    res.json({ ok: true, stock: [...balances.values()] });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/erp/stock/ledger", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "inv-stock")) return;
  try {
    const { itemId, locationId } = req.query;
    let ledger;
    if (USE_JSON_FILE) {
      ledger = _fileErp.stockLedger;
    } else {
      const { rows } = await pool.query("SELECT id, data FROM erp_stock_ledger WHERE company_id = $1", [req.auth.companyId]);
      ledger = rows.map(r => ({ ...r.data, id: r.id }));
    }
    if (itemId) ledger = ledger.filter(l => l.itemId === itemId);
    if (locationId) ledger = ledger.filter(l => l.locationId === locationId);
    res.json({ ok: true, ledger: ledger.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 재고평가 입력(원장·품목·창고 이름)을 읽는다 — 조회와 전표 발행이 같은 데이터를 쓴다.
async function _loadErpValuationInputs(companyId) {
  if (USE_JSON_FILE) {
    return { ledger: _fileErp.stockLedger, items: _fileErp.items, locations: _fileErp.locations };
  }
  const led = await pool.query("SELECT data, created_at FROM erp_stock_ledger WHERE company_id = $1 ORDER BY created_at, id", [companyId]);
  const ledger = led.rows.map(r => ({ ...r.data, createdAt: r.data.createdAt || r.created_at.toISOString() }));
  const it = await pool.query("SELECT id, data FROM erp_items WHERE company_id = $1", [companyId]);
  const loc = await pool.query("SELECT id, data FROM erp_locations WHERE company_id = $1", [companyId]);
  return { ledger, items: it.rows.map(r => ({ ...r.data, id: r.id })), locations: loc.rows.map(r => ({ ...r.data, id: r.id })) };
}
function _erpLocationNameMap(locations) {
  const names = {};
  (locations || []).forEach(l => { names[String(l.id)] = l.name || ""; });
  return names;
}

// 재고평가: 품목별 재고 금액을 이동평균·FIFO 두 방식으로 함께 계산한다(참고용 즉석 계산, 저장 안 함).
// ?by=location 이면 창고(위치)별 평가(`byLocation`)를 함께 돌려준다.
app.get("/api/erp/stock/valuation", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "inv-stock")) return;
  try {
    const asOf = String(req.query.asOf || "");
    if (asOf && !_isValidDateStr(asOf)) return res.status(400).json({ ok: false, message: "기준일은 YYYY-MM-DD 형식의 실제 날짜여야 합니다." });
    const { ledger, items, locations } = await _loadErpValuationInputs(req.auth.companyId);
    const body = { ok: true, ...computeStockValuation(ledger, items, { asOf }) };
    if (String(req.query.by || "") === "location") {
      body.byLocation = computeLocationValuation(ledger, items, { asOf, locationNames: _erpLocationNameMap(locations) });
    }
    res.json(body);
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 재고평가 회계 반영: 기준일의 평가 금액과 "직전에 반영한 평가 금액"의 차이를 재고자산 조정 전표로
// 발행한다. 재고 입출고는 회계 전표로 자동 분개되지 않으므로, 이 전표는 평가 결과를 장부 재고자산
// 계정에 맞추는 결산 조정 한 건이다. 같은 방식·기준일은 한 번만 반영할 수 있고, 이미 더 늦은 기준일의
// 반영이 있으면 거절한다(순서가 뒤집히면 차이 계산이 틀어진다). 취소(void)된 전표는 없던 것으로 본다.
const _stockValuationPostInFlight = new Set();
function _planStockValuationVoucher(existingVouchers, { asOf, method, total }) {
  const mine = existingVouchers.filter(v => v && v.source === "stock_valuation" && v.status !== "void" && v.valuation && v.valuation.method === method);
  if (mine.some(v => v.valuation.asOf === asOf)) return { status: 409, code: "STOCK_VALUATION_ALREADY_POSTED", message: "같은 기준일·방식의 재고평가 전표가 이미 있습니다. 필요하면 해당 전표를 취소한 뒤 다시 발행하세요." };
  if (mine.some(v => String(v.valuation.asOf) > asOf)) return { status: 409, code: "STOCK_VALUATION_LATER_EXISTS", message: "더 늦은 기준일의 재고평가 전표가 이미 있어 이 기준일은 발행할 수 없습니다." };
  const prev = mine.slice().sort((a, b) => String(b.valuation.asOf).localeCompare(String(a.valuation.asOf)))[0];
  const previousValue = prev ? Number(prev.valuation.totalValue) || 0 : 0;
  const delta = _round2(total - previousValue);
  if (!delta) return { status: 400, code: "STOCK_VALUATION_NO_DELTA", message: "직전에 반영한 평가 금액과 같아 조정할 금액이 없습니다." };
  return { previousValue, delta };
}
app.post("/api/erp/stock/valuation/post-voucher", async (req, res) => {
  const lockKey = `${req.auth?.companyId || "_"}`;
  let locked = false;
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-stock")) return;
    if (!requireFeature(req, res, "acct")) return;
    if (!requirePage(req, res, "acct-vouchers")) return;
    const companyId = req.auth.companyId || null;
    const { asOf, method, inventoryAccountId, adjustmentAccountId } = req.body || {};
    if (!_isValidDateStr(String(asOf || ""))) return res.status(400).json({ ok: false, message: "기준일은 YYYY-MM-DD 형식의 실제 날짜여야 합니다." });
    if (!["avg", "fifo"].includes(method)) return res.status(400).json({ ok: false, message: "평가 방식은 avg(이동평균) 또는 fifo 중 하나여야 합니다." });
    if (!inventoryAccountId || !adjustmentAccountId || String(inventoryAccountId) === String(adjustmentAccountId)) {
      return res.status(400).json({ ok: false, message: "재고자산 계정과 평가손익 계정을 서로 다르게 선택하세요." });
    }
    const { ledger, items } = await _loadErpValuationInputs(companyId);
    const total = computeStockValuation(ledger, items, { asOf }).totals[method];
    const user = _authenticatedDisplayName(req.auth, null);
    const issue = async (plan, client) => {
      const amount = Math.abs(plan.delta);
      const up = plan.delta > 0;
      return _issuePostedVoucher(companyId, {
        date: asOf,
        description: `재고자산 평가 조정 (${method === "avg" ? "이동평균" : "FIFO"}, ${asOf})`,
        lines: [
          { accountId: up ? inventoryAccountId : adjustmentAccountId, debit: amount, credit: 0 },
          { accountId: up ? adjustmentAccountId : inventoryAccountId, debit: 0, credit: amount },
        ],
        user, category: "adjustment",
        meta: { source: "stock_valuation", valuation: { asOf, method, totalValue: total, previousValue: plan.previousValue, delta: plan.delta } },
      }, client);
    };
    if (USE_JSON_FILE) {
      if (_stockValuationPostInFlight.has(lockKey)) return res.status(409).json({ ok: false, message: "다른 재고평가 전표 발행이 처리 중입니다. 잠시 후 다시 시도하세요." });
      _stockValuationPostInFlight.add(lockKey); locked = true;
      const plan = _planStockValuationVoucher(_fileAccounting.vouchers, { asOf, method, total });
      if (plan.status) return res.status(plan.status).json({ ok: false, code: plan.code, message: plan.message });
      const voucher = await issue(plan);
      return res.json({ ok: true, voucher, valuation: voucher.valuation });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`stockval:${companyId}`]);
      const { rows } = await client.query(
        "SELECT data FROM vouchers WHERE company_id = $1 AND data->>'source' = 'stock_valuation'", [companyId]);
      const plan = _planStockValuationVoucher(rows.map(r => r.data), { asOf, method, total });
      if (plan.status) { await client.query("ROLLBACK"); return res.status(plan.status).json({ ok: false, code: plan.code, message: plan.message }); }
      const voucher = await issue(plan, client);
      await client.query("COMMIT");
      res.json({ ok: true, voucher, valuation: voucher.valuation });
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  } catch (e) { if (!res.headersSent) res.status(e.statusCode || 500).json({ ok: false, message: e.statusCode ? e.message : _safeErrMsg(e) }); }
  finally { if (locked) _stockValuationPostInFlight.delete(lockKey); }
});

app.post("/api/erp/stock/adjust", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-stock")) return;
    const companyId = req.auth.companyId || null;
    const { itemId, locationId, type, qty, memo, user } = req.body || {};
    if (!itemId || !locationId) return res.status(400).json({ ok: false, message: "품목과 위치를 선택하세요." });
    if (!["in", "out"].includes(type)) return res.status(400).json({ ok: false, message: "입고/출고 구분이 올바르지 않습니다." });
    // 수동 입고의 취득 단가(선택). 재고평가에만 쓰이며 비우면 품목 마스터 단가로 추정한다.
    let manualUnitCost;
    if (type === "in" && req.body.unitCost !== undefined && req.body.unitCost !== null && req.body.unitCost !== "") {
      manualUnitCost = Number(req.body.unitCost);
      if (!Number.isFinite(manualUnitCost) || manualUnitCost < 0) return res.status(400).json({ ok: false, message: "입고 단가는 0 이상의 숫자여야 합니다." });
    }
    // Math.abs()로 감싸고 있어 qty:-5를 보내면 조용히 5로 바뀌어 처리됐다 — 입고/출고 방향은
    // type이 정하므로 음수 수량은 사용자의 오입력이거나 연동 버그이지 "절대값으로 처리하라"는
    // 뜻이 아니다. 조용히 고치지 말고 거부한다.
    const qtyRaw = Number(qty);
    if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) return res.status(400).json({ ok: false, message: "수량은 0보다 큰 숫자여야 합니다." });
    const qtyNum = qtyRaw;
    const entry = {
      id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      itemId, locationId, type, qty: qtyNum, refType: "manual", refId: null, refNo: null,
      memo: memo || "", createdBy: user || "unknown", createdAt: new Date().toISOString(),
    };
    if (manualUnitCost !== undefined) entry.unitCost = manualUnitCost;
    if (USE_JSON_FILE) {
      const refErr = _fileErpRefsError([itemId], [locationId]);
      if (refErr) return res.status(404).json({ ok: false, message: refErr });
      const current = _fileErp.stockLedger.filter(l => l.itemId === itemId && l.locationId === locationId)
        .reduce((s, l) => s + (l.type === "out" ? -Math.abs(l.qty) : Math.abs(l.qty)), 0);
      if (type === "out" && current < qtyNum) return res.status(400).json({ ok: false, message: `현재 재고(${current})보다 많은 수량을 출고할 수 없습니다.` });
      _commitFileErp({ ..._fileErp, stockLedger: [..._fileErp.stockLedger, entry] });
      return res.json({ ok: true, entry });
    }
    return await _runPgIdempotentCommand(req, res, async client => {
      const refErr = await _erpRefsExist(itemId, [locationId], companyId, client);
      if (refErr) return { status: 404, body: { ok: false, message: refErr } };
      await _lockStockKeys(client, companyId, [[itemId, locationId]]);
      const { rows } = await client.query("SELECT data FROM erp_stock_ledger WHERE item_id = $1 AND location_id = $2 AND company_id = $3", [itemId, locationId, companyId]);
      const current = rows.reduce((s, r) => s + (r.data.type === "out" ? -Math.abs(r.data.qty) : Math.abs(r.data.qty)), 0);
      if (type === "out" && current < qtyNum) {
        return { status: 400, body: { ok: false, message: `현재 재고(${current})보다 많은 수량을 출고할 수 없습니다.` } };
      }
      await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [entry.id, itemId, locationId, entry, companyId]);
      return { body: { ok: true, entry } };
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 재고 실사: 여러 품목의 실사 수량을 한 번에 접수해 시스템 재고와의 차이만큼
// 조정 원장(refType:"count")을 생성한다. 차이가 0인 품목은 원장을 남기지 않는다.
app.post("/api/erp/stock/count", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-stock")) return;
    const companyId = req.auth.companyId || null;
    const { locationId, lines, user } = req.body || {};
    if (!locationId || !Array.isArray(lines) || !lines.length)
      return res.status(400).json({ ok: false, message: "위치와 실사 항목이 필요합니다." });
    const itemIds = new Set();
    for (const line of lines) {
      const id = line?.itemId, qty = line?.countedQty;
      if (!id || !["number","string"].includes(typeof id) || !String(id).trim())
        return res.status(400).json({ ok: false, message: "각 실사 항목의 품목을 선택하세요." });
      if (itemIds.has(String(id)))
        return res.status(400).json({ ok: false, message: "같은 창고의 한 품목은 실사표에 한 번만 입력하세요." });
      if (!["number","string"].includes(typeof qty) || !String(qty).trim() || !Number.isFinite(Number(qty)) || Number(qty) < 0)
        return res.status(400).json({ ok: false, message: "실사 수량은 0 이상이어야 합니다. 빈칸 없이 숫자를 입력하세요." });
      itemIds.add(String(id));
    }
    if (USE_JSON_FILE) {
      const locErr = _fileErpRefsError([], [locationId]);
      if (locErr) return res.status(404).json({ ok: false, message: locErr });
      for (const l of lines) {
        const itemErr = _fileErpRefsError([l.itemId], []);
        if (itemErr) return res.status(404).json({ ok: false, message: itemErr });
      }
    }
    const now = new Date().toISOString();
    const countId = `count_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    function buildCountEntries(ledger) {
      const balances = new Map();
      for (const row of ledger) {
        if (row.locationId !== locationId) continue;
        const delta = row.type === "out" ? -Math.abs(row.qty) : Math.abs(row.qty);
        balances.set(row.itemId, (balances.get(row.itemId) || 0) + delta);
      }
      const entries = [];
      for (const { itemId, countedQty } of lines) {
        const current = balances.get(itemId) || 0;
        const diff = Number(countedQty) - current;
        if (diff === 0) continue;
        entries.push({
          id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${entries.length}`,
          itemId, locationId, type: diff > 0 ? "in" : "out", qty: Math.abs(diff),
          refType: "count", refId: countId, refNo: null,
          memo: `재고실사 조정 (시스템 ${current} → 실사 ${countedQty})`,
          createdBy: user || "unknown", createdAt: now,
        });
      }
      return entries;
    }
    if (USE_JSON_FILE) {
      const entries = buildCountEntries(_fileErp.stockLedger);
      _commitFileErp({ ..._fileErp, stockLedger: [..._fileErp.stockLedger, ...entries] });
      return res.json({ ok: true, adjusted: entries.length, entries });
    }
    return await _runPgIdempotentCommand(req, res, async client => {
      const locErr = await _erpRefsExist(null, [locationId], companyId, client);
      if (locErr) return { status: 404, body: { ok: false, message: locErr } };
      for (const l of lines) {
        const itemErr = await _erpRefsExist(l.itemId, [], companyId, client);
        if (itemErr) return { status: 404, body: { ok: false, message: itemErr } };
      }
      await _lockStockKeys(client, companyId, lines.map(l => [l.itemId, locationId]));
      const { rows } = await client.query("SELECT data FROM erp_stock_ledger WHERE location_id = $1 AND company_id = $2", [locationId, companyId]);
      const entries = buildCountEntries(rows.map(r => r.data));
      for (const e of entries) {
        await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [e.id, e.itemId, e.locationId, e, companyId]);
      }
      return { body: { ok: true, adjusted: entries.length, entries } };
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 창고 간 이동: 출발 위치에서 출고(out)하고 도착 위치에 입고(in)하는 원장 쌍을 생성한다.
// 두 항목은 같은 transferId/refType:"transfer"로 묶여 이동 이력으로 함께 조회할 수 있다.
app.post("/api/erp/stock/transfer", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "inv-stock")) return;
    const companyId = req.auth.companyId || null;
    const { itemId, fromLocationId, toLocationId, qty, memo, user } = req.body || {};
    if (!itemId || !fromLocationId || !toLocationId) return res.status(400).json({ ok: false, message: "품목과 출발/도착 위치를 선택하세요." });
    if (fromLocationId === toLocationId) return res.status(400).json({ ok: false, message: "출발 위치와 도착 위치가 같을 수 없습니다." });
    const qtyRawT = Number(qty);
    if (!Number.isFinite(qtyRawT) || qtyRawT <= 0) return res.status(400).json({ ok: false, message: "수량은 0보다 큰 숫자여야 합니다." });
    const qtyNum = qtyRawT;
    const transferId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const createdBy = user || "unknown";
    if (USE_JSON_FILE) {
      const refErrT = _fileErpRefsError([itemId], [fromLocationId, toLocationId]);
      if (refErrT) return res.status(404).json({ ok: false, message: refErrT });
      const current = _fileErp.stockLedger.filter(l => l.itemId === itemId && l.locationId === fromLocationId)
        .reduce((s, l) => s + (l.type === "out" ? -Math.abs(l.qty) : Math.abs(l.qty)), 0);
      if (current < qtyNum) return res.status(400).json({ ok: false, message: `출발 위치 재고 부족 (현재 ${current} / 이동 요청 ${qtyNum})` });
      const outEntry = { id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, itemId, locationId: fromLocationId, type: "out", qty: qtyNum, refType: "transfer", refId: transferId, refNo: null, memo: memo || "", createdBy, createdAt: now };
      const inEntry = { id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, itemId, locationId: toLocationId, type: "in", qty: qtyNum, refType: "transfer", refId: transferId, refNo: null, memo: memo || "", createdBy, createdAt: now };
      _commitFileErp({ ..._fileErp, stockLedger: [..._fileErp.stockLedger, outEntry, inEntry] });
      return res.json({ ok: true, transferId, outEntry, inEntry });
    }
    return await _runPgIdempotentCommand(req, res, async client => {
      const refErrT = await _erpRefsExist(itemId, [fromLocationId, toLocationId], companyId, client);
      if (refErrT) return { status: 404, body: { ok: false, message: refErrT } };
      await _lockStockKeys(client, companyId, [[itemId, fromLocationId], [itemId, toLocationId]]);
      const { rows: ledgerRows } = await client.query("SELECT data FROM erp_stock_ledger WHERE item_id = $1 AND location_id = $2 AND company_id = $3", [itemId, fromLocationId, companyId]);
      const current = ledgerRows.reduce((s, r) => s + (r.data.type === "out" ? -Math.abs(r.data.qty) : Math.abs(r.data.qty)), 0);
      if (current < qtyNum) {
        return { status: 400, body: { ok: false, message: `출발 위치 재고 부족 (현재 ${current} / 이동 요청 ${qtyNum})` } };
      }
      const outEntry = { id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, itemId, locationId: fromLocationId, type: "out", qty: qtyNum, refType: "transfer", refId: transferId, refNo: null, memo: memo || "", createdBy, createdAt: now };
      const inEntry = { id: `sl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, itemId, locationId: toLocationId, type: "in", qty: qtyNum, refType: "transfer", refId: transferId, refNo: null, memo: memo || "", createdBy, createdAt: now };
      await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [outEntry.id, itemId, fromLocationId, outEntry, companyId]);
      await client.query("INSERT INTO erp_stock_ledger (id, item_id, location_id, data, company_id) VALUES ($1,$2,$3,$4,$5)", [inEntry.id, itemId, toLocationId, inEntry, companyId]);
      return { body: { ok: true, transferId, outEntry, inEntry } };
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── ERP: 영업 목표 (Sales targets — admin only CRUD, actuals computed client-side) ──
app.get("/api/erp/sales-targets", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // 이 원본 목록의 유일한 클라이언트 소비처였던 영업 실적 대시보드의 "목표 대비 실적" 탭은
  // GET .../erp/sales-dashboard(서버 집계)로 이전됐다 — 이 라우트는 더 이상 클라이언트가
  // 호출하지 않지만 API 표면으로는 남겨두고 동일 기준으로 게이팅한다.
  if (!requirePage(req, res, "sales-dashboard")) return;
  try {
    if (USE_JSON_FILE) return res.json({ ok: true, salesTargets: _fileErp.salesTargets });
    const { rows } = await pool.query(
      "SELECT id, data FROM erp_sales_targets WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY id", [req.auth.companyId || null]
    );
    res.json({ ok: true, salesTargets: rows.map(r => ({ id: r.id, ...r.data })) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/sales-targets", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-dashboard")) return;
    const { id, year, month, employeeId, employeeName, targetAmount, memo } = req.body || {};
    if (!year) return res.status(400).json({ ok: false, message: "연도는 필수입니다." });
    if (targetAmount == null || isNaN(Number(targetAmount))) return res.status(400).json({ ok: false, message: "목표 금액은 필수입니다." });
    const targetId = id || `target_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const target = {
      id: targetId,
      year: Number(year), month: month != null && month !== "" ? Number(month) : null,
      employeeId: employeeId != null ? String(employeeId) : null, employeeName: employeeName || "",
      targetAmount: Number(targetAmount), memo: memo || "",
      updatedAt: new Date().toISOString(),
    };
    const saved = await _saveErpMaster("salesTargets", targetId, req.auth.companyId || null, target, req.body.restore, req.body._rev);
    res.json({ ok: true, salesTarget: saved });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/erp/sales-targets/:id/delete", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "sales-dashboard")) return;
    const id = req.params.id;
    await _deleteErpMaster("salesTargets", id, req.auth.companyId || null, req.body?._rev);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, code: e.code, message: _safeErrMsg(e) }); }
});

// 영업 대시보드(목표대비실적/거래처별/파이프라인/담당자별) — 예전엔 클라이언트가 이미
// 벌크로딩된 erpQuotations/erpSalesTargets 전체를 그대로 재계산했는데, GET .../quotations를
// menuPerms로 좁히려면(다른 여러 화면이 "견적서를 하나 고른다"는 목적 없이 sales-dashboard만
// 원본 견적서 레코드를 필요로 하므로) 이 화면이 원본 레코드가 아니라 서버가 집계한 결과만
// 받도록 먼저 바꿔야 한다(회계 리포트/원가명세서와 동일한 이유·동일한 패턴).
// 견적서의 순 출고 공급가액(출고 회차 합계 - 반품 합계). 회차 기록이 없는 예전 출고완료 문서는 합계 그대로.
function _erpNetShippedSupply(q) {
  const price = index => (Number(q.lines?.[index]?.unitPrice) || 0) * (1 - _lineDiscountRate(q.lines?.[index]) / 100);
  const sum = records => (records || []).reduce((s, r) => s + (r.lines || []).reduce((a, l) => a + (Number(l.qty) || 0) * price(l.index), 0), 0);
  const returned = sum(q.returns);
  const shipped = Array.isArray(q.fulfillments) ? sum(q.fulfillments) : (q.status === "shipped" ? Number(q.supplyTotal) || 0 : 0);
  return _round2(shipped - returned);
}
app.get("/api/erp/sales-dashboard", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!requirePage(req, res, "sales-dashboard")) return;
  try {
    const companyId = req.auth.companyId || null;
    let quotations, salesTargets;
    if (USE_JSON_FILE) {
      quotations = _fileErp.quotations;
      salesTargets = _fileErp.salesTargets;
    } else {
      const { rows: qRows } = await pool.query("SELECT data FROM erp_quotations WHERE (company_id = $1 OR company_id IS NULL)", [companyId]);
      quotations = qRows.map(r => r.data);
      const { rows: tRows } = await pool.query("SELECT id, data FROM erp_sales_targets WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId]);
      salesTargets = tRows.map(r => ({ id: r.id, ...r.data }));
    }
    const supplyOf = q => Number(q.supplyTotal) || 0;
    // 매출은 실제 출고된 분(회차 합계)에서 반품분을 뺀 순매출이다. 부분 출고 견적서도 출고된 만큼 잡힌다.
    const isOrder = q => q.status === "accepted" || q.status === "partially_shipped" || q.status === "shipped";
    const hasRevenue = q => q.status === "partially_shipped" || q.status === "shipped";
    const revenueOf = q => hasRevenue(q) ? _erpNetShippedSupply(q) : 0;

    const targetsByYear = {};
    for (const t of salesTargets) {
      const actual = quotations
        .filter(isOrder)
        .filter(q => new Date(q.date).getFullYear() === Number(t.year)
          && (t.month ? new Date(q.date).getMonth() + 1 === Number(t.month) : true)
          && (t.employeeId ? q.createdBy === t.employeeName : true))
        .reduce((s, q) => s + supplyOf(q), 0);
      const rate = t.targetAmount ? Math.round((actual / t.targetAmount) * 100) : 0;
      (targetsByYear[t.year] = targetsByYear[t.year] || []).push({
        id: t.id, _rev: t._rev || "legacy", year: t.year, month: t.month, employeeName: t.employeeName || "", targetAmount: t.targetAmount,
        actual, rate, memo: t.memo || "",
      });
    }

    const partnerMap = new Map();
    for (const q of quotations.filter(hasRevenue)) {
      const k = q.partnerName || "(미지정)";
      partnerMap.set(k, (partnerMap.get(k) || 0) + revenueOf(q));
    }
    const partnerRanking = Array.from(partnerMap.entries()).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);

    const STAGES = [["draft", "임시"], ["sent", "발송"], ["accepted", "수주확정"], ["partially_shipped", "부분출고"], ["shipped", "출고/매출완료"], ["rejected", "실주"]];
    const pipeline = STAGES.map(([status, label]) => {
      const list = quotations.filter(q => q.status === status);
      return { status, label, count: list.length, amount: list.reduce((s, q) => s + supplyOf(q), 0) };
    });

    const repMap = new Map();
    for (const q of quotations) {
      const k = q.createdBy || "unknown";
      const cur = repMap.get(k) || { name: k, count: 0, order: 0, revenue: 0 };
      cur.count++;
      if (isOrder(q)) cur.order += supplyOf(q);
      cur.revenue += revenueOf(q);
      repMap.set(k, cur);
    }
    const repRanking = Array.from(repMap.values()).sort((a, b) => b.revenue - a.revenue);

    // 월별 추이 — 선택 연도(?year=, 기본 올해)와 전년을 월 단위로 비교한다.
    // 수주액은 수주확정+출고완료, 매출액은 출고완료 기준(목표 대비 실적과 같은 정의).
    // 견적일(q.date)은 "YYYY-MM-DD" 문자열이라 타임존에 흔들리지 않도록 문자열로 연/월을 읽는다.
    const ymOf = q => {
      const m = /^(\d{4})-(\d{2})/.exec(String(q.date || ""));
      if (m) {
        const month = Number(m[2]);
        return month >= 1 && month <= 12 ? [Number(m[1]), month] : null;
      }
      const d = new Date(q.date);
      return Number.isNaN(d.getTime()) ? null : [d.getFullYear(), d.getMonth() + 1];
    };
    const thisYear = new Date().getFullYear();
    const reqYear = Number.parseInt(req.query.year, 10);
    const trendYear = Number.isInteger(reqYear) && reqYear >= 2000 && reqYear <= 2100 ? reqYear : thisYear;
    const bucket = () => Array.from({ length: 12 }, (_, i) => ({ month: i + 1, count: 0, orderCount: 0, order: 0, revenue: 0 }));
    const cur = bucket(), prev = bucket();
    const yearSet = new Set([thisYear, trendYear]); // 선택한 연도는 데이터가 없어도 선택지에 남겨 select가 엉뚱한 값을 보여주지 않게 한다
    // 담당자 필터(?rep=) — 견적서 작성자(createdBy) 이름과 정확히 일치하는 건만 집계한다.
    // 담당자 목록은 필터와 무관하게 전체 견적서 기준으로 만들어, 필터를 건 뒤에도 다른 담당자로 바꿀 수 있게 한다.
    const repFilter = String(req.query.rep || "").trim().slice(0, 100);
    const repNames = new Set();
    for (const q of quotations) {
      const ym = ymOf(q);
      if (q.createdBy) repNames.add(q.createdBy);
      if (!ym) continue;
      yearSet.add(ym[0]);
      if (repFilter && (q.createdBy || "") !== repFilter) continue;
      const target = ym[0] === trendYear ? cur : ym[0] === trendYear - 1 ? prev : null;
      if (!target) continue;
      const b = target[ym[1] - 1];
      b.count++;
      if (isOrder(q)) { b.order += supplyOf(q); b.orderCount++; }
      b.revenue += revenueOf(q);
    }
    if (repFilter) repNames.add(repFilter);
    const monthlyTrend = {
      year: trendYear,
      rep: repFilter,
      reps: Array.from(repNames).sort((a, b) => String(a).localeCompare(String(b), "ko")),
      years: Array.from(yearSet).sort((a, b) => b - a),
      months: cur.map((b, i) => ({
        ...b,
        prevOrder: prev[i].order,
        prevRevenue: prev[i].revenue,
        // 전년 동월이 0이면 증감률은 정의할 수 없으므로 null(화면에서 "-")
        revenueGrowthPct: prev[i].revenue > 0 ? Math.round(((b.revenue - prev[i].revenue) / prev[i].revenue) * 100) : null,
      })),
    };

    res.json({ ok: true, targetsByYear, partnerRanking, pipeline, repRanking, monthlyTrend });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── PMS: 프로젝트 투입률 관리 (Projects / monthly allocation %) ────────────────
// PMS 데이터에는 거래처·메모·투입 인원이 포함된다. 화면에서만 숨기면 API 호출로
// 다른 팀 프로젝트를 읽거나 수정할 수 있으므로, 조회/변경 권한을 서버에서 판정한다.
function _pmsMemberIds(project) {
  return new Set([
    ...(Array.isArray(project?.members) ? project.members : []),
    project?.pmId,
    project?.createdById,
  ].filter(Boolean).map(String));
}

async function _pmsEmployeeMap(companyId) {
  const data = await loadData(companyId);
  return new Map((data.employees || []).map(employee => [String(employee.id), employee]));
}

function _pmsCanViewProject(project, auth, employeesById) {
  if (!project || !auth) return false;
  if (auth.role === "admin") return true;
  const actorId = String(auth.empId);
  const members = _pmsMemberIds(project);
  if (members.has(actorId)) return true;

  const actor = employeesById.get(actorId);
  if (!actor) return false;
  const participants = [...members].map(id => employeesById.get(id)).filter(Boolean);
  if (auth.role === "leader") {
    return participants.some(employee => employee.dept === actor.dept && employee.team === actor.team);
  }
  if (auth.role === "director") {
    return participants.some(employee => employee.dept === actor.dept);
  }
  return false;
}

function _pmsCanManageProject(project, auth) {
  if (!project || !auth) return false;
  if (auth.role === "admin") return true;
  // 팀장은 자신이 생성했거나 PM으로 지정된 프로젝트만 변경할 수 있다. 단순히
  // 같은 팀이라는 이유만으로 다른 팀장의 프로젝트를 변경하지 않도록 한다.
  return auth.role === "leader" && (
    String(project.pmId || "") === String(auth.empId) ||
    String(project.createdById || "") === String(auth.empId)
  );
}

function _pmsNormalizeMembers(members, pmId, createdById) {
  return [...new Set([
    ...(Array.isArray(members) ? members : []),
    pmId,
    createdById,
  ].filter(Boolean).map(String))];
}

function _pmsConflict(res, project) {
  return res.status(409).json({
    ok: false,
    code: "PMS_PROJECT_CONFLICT",
    message: "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.",
    project,
  });
}

app.get("/api/pms/projects", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const employeesById = await _pmsEmployeeMap(companyId);
    let projects;
    if (USE_JSON_FILE) {
      projects = _filePms.projects;
    } else {
      const { rows } = await pool.query(
        "SELECT id, data FROM pms_projects WHERE is_deleted = FALSE AND company_id IS NOT DISTINCT FROM $1 ORDER BY created_at DESC",
        [companyId]
      );
      projects = rows.map(r => ({ id: r.id, ...r.data }));
    }
    const visible = projects
      .filter(project => _pmsCanViewProject(project, req.auth, employeesById))
      .map(project => ({ ...project, canManage: _pmsCanManageProject(project, req.auth) }));
    res.json({ ok: true, projects: visible });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader"])) return;
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const { id, name, startDate, endDate, partnerId, pmId, memo, members, budgetPlanned } = req.body || {};
    if (!name) return res.status(400).json({ ok: false, message: "프로젝트명은 필수입니다." });
    // 생성 API를 upsert로 두면 id만 아는 사용자가 기존 프로젝트를 덮어쓸 수 있다.
    if (id) return res.status(400).json({ ok: false, message: "프로젝트 ID는 서버가 생성합니다." });
    const projectId = `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const createdById = String(req.auth.empId);
    const employeesById = await _pmsEmployeeMap(companyId);
    const creator = employeesById.get(createdById);
    const effectivePmId = String(pmId || createdById);
    const safeBudgetPlanned = Number.isFinite(Number(budgetPlanned)) ? Number(budgetPlanned) : 0;
    if (USE_JSON_FILE) {
      const project = {
        id: projectId, name, startDate: startDate || "", endDate: endDate || "",
        partnerId: partnerId || null, pmId: effectivePmId,
        status: "active", memo: memo || "", budgetPlanned: safeBudgetPlanned,
        members: _pmsNormalizeMembers(members, effectivePmId, createdById),
        createdById, createdByName: creator?.name || "unknown", createdBy: creator?.name || "unknown",
        createdAt: now, updatedAt: now,
      };
      _filePms.projects.push(project);
      _saveFilePms();
      return res.json({ ok: true, project });
    }
    const project = {
      id: projectId, name, startDate: startDate || "", endDate: endDate || "",
      partnerId: partnerId || null, pmId: effectivePmId,
      status: "active", memo: memo || "", budgetPlanned: safeBudgetPlanned,
      members: _pmsNormalizeMembers(members, effectivePmId, createdById),
      createdById, createdByName: creator?.name || "unknown", createdBy: creator?.name || "unknown",
      createdAt: now, updatedAt: now,
    };
    await pool.query(
      "INSERT INTO pms_projects (id, company_id, data) VALUES ($1,$2,$3)",
      [projectId, companyId, project]
    );
    res.json({ ok: true, project });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader"])) return;
    if (!requirePage(req, res, "pms-projects")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { name, startDate, endDate, partnerId, pmId, status, memo, members, budgetPlanned, expectedUpdatedAt } = req.body || {};
    if (USE_JSON_FILE) {
      const project = _filePms.projects.find(p => p.id === id);
      if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
      if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트를 변경할 권한이 없습니다." });
      if (expectedUpdatedAt && project.updatedAt !== expectedUpdatedAt) return _pmsConflict(res, project);
      if (name != null) project.name = name;
      if (startDate != null) project.startDate = startDate;
      if (endDate != null) project.endDate = endDate;
      if (partnerId != null) project.partnerId = partnerId;
      if (pmId != null) project.pmId = String(pmId);
      if (status != null) project.status = status;
      if (memo != null) project.memo = memo;
      if (budgetPlanned != null && Number.isFinite(Number(budgetPlanned))) project.budgetPlanned = Number(budgetPlanned);
      project.members = _pmsNormalizeMembers(Array.isArray(members) ? members : project.members, project.pmId, project.createdById);
      project.updatedAt = new Date().toISOString();
      _saveFilePms();
      return res.json({ ok: true, project });
    }
    const { rows } = await pool.query("SELECT data FROM pms_projects WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    const project = { ...rows[0].data };
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트를 변경할 권한이 없습니다." });
    if (expectedUpdatedAt && project.updatedAt !== expectedUpdatedAt) return _pmsConflict(res, project);
    if (name != null) project.name = name;
    if (startDate != null) project.startDate = startDate;
    if (endDate != null) project.endDate = endDate;
    if (partnerId != null) project.partnerId = partnerId;
    if (pmId != null) project.pmId = String(pmId);
    if (status != null) project.status = status;
    if (memo != null) project.memo = memo;
    if (budgetPlanned != null && Number.isFinite(Number(budgetPlanned))) project.budgetPlanned = Number(budgetPlanned);
    project.members = _pmsNormalizeMembers(Array.isArray(members) ? members : project.members, project.pmId, project.createdById);
    project.updatedAt = new Date().toISOString();
    // id는 tenant마다 재사용될 수 있다(pms_projects PK = company_id + id). company_id 없이
    // 갱신하면 다른 회사의 동일 id 프로젝트까지 함께 덮어쓰는 교차-tenant 데이터 손상이 난다.
    const updateParams = [id, project, companyId];
    let sql = "UPDATE pms_projects SET data = $2, updated_at = NOW() WHERE id = $1 AND company_id IS NOT DISTINCT FROM $3";
    if (expectedUpdatedAt) { updateParams.push(expectedUpdatedAt); sql += " AND data->>'updatedAt' = $4"; }
    const result = await pool.query(sql, updateParams);
    if (!result.rowCount) {
      const latest = await _pmsProjectById(id, companyId);
      return _pmsConflict(res, latest);
    }
    res.json({ ok: true, project });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id/close", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader"])) return;
    if (!requirePage(req, res, "pms-projects")) return;
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { expectedUpdatedAt } = req.body || {};
    if (USE_JSON_FILE) {
      const project = _filePms.projects.find(p => p.id === id);
      if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
      if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트를 종료할 권한이 없습니다." });
      if (expectedUpdatedAt && project.updatedAt !== expectedUpdatedAt) return _pmsConflict(res, project);
      project.status = "closed";
      project.updatedAt = new Date().toISOString();
      _saveFilePms();
      return res.json({ ok: true, project });
    }
    const { rows } = await pool.query("SELECT data FROM pms_projects WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2 AND is_deleted = FALSE", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    const current = rows[0].data;
    if (!_pmsCanManageProject(current, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트를 종료할 권한이 없습니다." });
    if (expectedUpdatedAt && current.updatedAt !== expectedUpdatedAt) return _pmsConflict(res, current);
    const project = { ...current, status: "closed", updatedAt: new Date().toISOString() };
    const updateParams = [id, project, companyId];
    let sql = "UPDATE pms_projects SET data = $2, updated_at = NOW() WHERE id = $1 AND company_id IS NOT DISTINCT FROM $3";
    if (expectedUpdatedAt) { updateParams.push(expectedUpdatedAt); sql += " AND data->>'updatedAt' = $4"; }
    const result = await pool.query(sql, updateParams);
    if (!result.rowCount) {
      const latest = await _pmsProjectById(id, companyId);
      return _pmsConflict(res, latest);
    }
    res.json({ ok: true, project });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 직원별 월간 투입률(%) 배정 — 본인 또는 admin만 등록/삭제 가능, 합계 100% 초과 금지
async function _allocationMonthTotal(employeeId, year, month, excludeId) {
  if (USE_JSON_FILE) {
    return _filePms.allocations
      .filter(a => String(a.employeeId) === String(employeeId) && Number(a.year) === Number(year) && Number(a.month) === Number(month) && a.id !== excludeId)
      .reduce((s, a) => s + (Number(a.percent) || 0), 0);
  }
  const { rows } = await pool.query(
    "SELECT data FROM pms_allocations WHERE employee_id = $1 AND year = $2 AND month = $3 AND is_deleted = FALSE AND id != $4",
    [employeeId, year, month, excludeId || ""]
  );
  return rows.reduce((s, r) => s + (Number(r.data.percent) || 0), 0);
}

app.get("/api/pms/allocations", async (req, res) => {
  if (!requireAuth(req, res)) return;
  // 이 목록의 유일한 클라이언트 소비처였던 "가동률 현황"(pms-utilization)이 일일 업무
  // 투입 기록(GET .../pms/worklogs) 합산으로 이미 재구현돼(2026-07-27) 더 이상 클라이언트가
  // 호출하지 않지만, API 표면으로는 남겨두고 원래 용도였던 페이지 기준으로 게이팅한다.
  if (!requirePage(req, res, "pms-utilization")) return;
  try {
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let { year, month, employeeId } = req.query;
    // "가동률 현황"(pms-utilization) 화면은 PAGE_ROLES상 admin/director/leader 전용인데
    // 이 API는 requireAuth만 있어 member 토큰으로 ?employeeId=<타인 id>를 직접 넣으면
    // 무관 부서 타 직원의 프로젝트 투입률까지 그대로 조회됐다(실측 확인). member는
    // 쿼리로 무엇을 보내든 본인 employeeId로 강제한다.
    if (role === "member") employeeId = String(userId);
    if (USE_JSON_FILE) {
      let list = _filePms.allocations;
      if (year) list = list.filter(a => Number(a.year) === Number(year));
      if (month) list = list.filter(a => Number(a.month) === Number(month));
      if (employeeId) list = list.filter(a => String(a.employeeId) === String(employeeId));
      return res.json({ ok: true, allocations: list });
    }
    const conditions = ["is_deleted = FALSE", "(company_id = $1 OR company_id IS NULL)"];
    const params = [companyId];
    if (year) { params.push(Number(year)); conditions.push(`year = $${params.length}`); }
    if (month) { params.push(Number(month)); conditions.push(`month = $${params.length}`); }
    if (employeeId) { params.push(Number(employeeId)); conditions.push(`employee_id = $${params.length}`); }
    const { rows } = await pool.query(`SELECT data FROM pms_allocations WHERE ${conditions.join(" AND ")} ORDER BY year, month`, params);
    res.json({ ok: true, allocations: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function _pmsProjectById(projectId, companyId) {
  if (USE_JSON_FILE) return _filePms.projects.find(p => p.id === projectId) || null;
  const { rows } = await pool.query(
    "SELECT data FROM pms_projects WHERE id = $1 AND is_deleted = FALSE AND company_id IS NOT DISTINCT FROM $2", [projectId, companyId || null]
  );
  return rows[0] ? rows[0].data : null;
}

// ── PMS: 프로젝트 작업(Task)/마일스톤 ─────────────────────────────────────────
// 조회는 _pmsCanViewProject(), 변경(생성/수정/삭제)은 _pmsCanManageProject() — 프로젝트
// 자신의 CRUD와 동일한 권한 모델을 그대로 재사용한다(별도 세분 권한 설계 없음). id는
// 항상 서버 생성(pms_worklogs와 동일한 단순 PK 패턴, schema.sql 참고).
const PMS_TASK_STATUSES = ["todo", "in_progress", "done", "blocked"];
const PMS_TASK_PRIORITIES = ["low", "normal", "high"];
const PMS_MILESTONE_STATUSES = ["pending", "done"];

app.get("/api/pms/projects/:id/tasks", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    const employeesById = await _pmsEmployeeMap(companyId);
    if (!_pmsCanViewProject(project, req.auth, employeesById)) return res.status(403).json({ ok: false, message: "이 프로젝트를 조회할 권한이 없습니다." });
    let tasks;
    if (USE_JSON_FILE) {
      tasks = _filePms.tasks.filter(t => t.projectId === project.id);
    } else {
      const { rows } = await pool.query(
        "SELECT data FROM pms_tasks WHERE project_id = $1 AND company_id = $2 AND is_deleted = FALSE ORDER BY created_at",
        [project.id, companyId]
      );
      tasks = rows.map(r => r.data);
    }
    res.json({ ok: true, tasks });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id/tasks", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 작업을 추가할 권한이 없습니다." });
    const { title, assigneeId, status, dueDate, priority } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ ok: false, message: "작업명은 필수입니다." });
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const task = {
      id: taskId, projectId: project.id, title: String(title).trim().slice(0, 200),
      assigneeId: assigneeId != null && assigneeId !== "" ? String(assigneeId) : null,
      status: PMS_TASK_STATUSES.includes(status) ? status : "todo",
      dueDate: dueDate || "",
      priority: PMS_TASK_PRIORITIES.includes(priority) ? priority : "normal",
      createdById: String(req.auth.empId), createdAt: now, updatedAt: now,
    };
    if (USE_JSON_FILE) {
      _filePms.tasks.push(task);
      _saveFilePms();
      return res.json({ ok: true, task });
    }
    await pool.query("INSERT INTO pms_tasks (id, project_id, company_id, data) VALUES ($1,$2,$3,$4)", [taskId, project.id, companyId, task]);
    res.json({ ok: true, task });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

function _pmsApplyTaskFields(task, body) {
  const { title, assigneeId, status, dueDate, priority } = body || {};
  if (title != null) task.title = String(title).trim().slice(0, 200);
  if (assigneeId !== undefined) task.assigneeId = assigneeId != null && assigneeId !== "" ? String(assigneeId) : null;
  if (status != null && PMS_TASK_STATUSES.includes(status)) task.status = status;
  if (dueDate != null) task.dueDate = dueDate;
  if (priority != null && PMS_TASK_PRIORITIES.includes(priority)) task.priority = priority;
  task.updatedAt = new Date().toISOString();
  return task;
}

app.post("/api/pms/projects/:id/tasks/:taskId", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 작업을 변경할 권한이 없습니다." });
    const { expectedUpdatedAt } = req.body || {};
    const taskId = req.params.taskId;
    if (USE_JSON_FILE) {
      const task = _filePms.tasks.find(t => t.id === taskId && t.projectId === project.id);
      if (!task) return res.status(404).json({ ok: false, message: "작업을 찾을 수 없습니다." });
      if (expectedUpdatedAt && task.updatedAt !== expectedUpdatedAt) {
        return res.status(409).json({ ok: false, code: "PMS_TASK_CONFLICT", message: "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.", task });
      }
      _pmsApplyTaskFields(task, req.body);
      _saveFilePms();
      return res.json({ ok: true, task });
    }
    let task;
    try {
      task = await _pgLockedUpdate("pms_tasks", taskId, async (t) => {
        if (t.projectId !== project.id) throw new _RecruitRouteError(404, "작업을 찾을 수 없습니다.");
        if (expectedUpdatedAt && t.updatedAt !== expectedUpdatedAt) throw new _RecruitRouteError(409, "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.");
        return _pmsApplyTaskFields({ ...t }, req.body);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, code: e.status === 409 ? "PMS_TASK_CONFLICT" : undefined, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, task });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id/tasks/:taskId/delete", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 작업을 삭제할 권한이 없습니다." });
    const taskId = req.params.taskId;
    if (USE_JSON_FILE) {
      const idx = _filePms.tasks.findIndex(t => t.id === taskId && t.projectId === project.id);
      if (idx < 0) return res.status(404).json({ ok: false, message: "작업을 찾을 수 없습니다." });
      _filePms.tasks.splice(idx, 1);
      _saveFilePms();
      return res.json({ ok: true });
    }
    const result = await pool.query("UPDATE pms_tasks SET is_deleted = TRUE WHERE id = $1 AND project_id = $2 AND company_id = $3", [taskId, project.id, companyId]);
    if (!result.rowCount) return res.status(404).json({ ok: false, message: "작업을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/pms/projects/:id/milestones", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    const employeesById = await _pmsEmployeeMap(companyId);
    if (!_pmsCanViewProject(project, req.auth, employeesById)) return res.status(403).json({ ok: false, message: "이 프로젝트를 조회할 권한이 없습니다." });
    let milestones;
    if (USE_JSON_FILE) {
      milestones = _filePms.milestones.filter(m => m.projectId === project.id);
    } else {
      const { rows } = await pool.query(
        "SELECT data FROM pms_milestones WHERE project_id = $1 AND company_id = $2 AND is_deleted = FALSE ORDER BY created_at",
        [project.id, companyId]
      );
      milestones = rows.map(r => r.data);
    }
    res.json({ ok: true, milestones });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id/milestones", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 마일스톤을 추가할 권한이 없습니다." });
    const { title, dueDate, status, description } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ ok: false, message: "마일스톤명은 필수입니다." });
    const msId = `ms_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const milestone = {
      id: msId, projectId: project.id, title: String(title).trim().slice(0, 200),
      dueDate: dueDate || "", status: PMS_MILESTONE_STATUSES.includes(status) ? status : "pending",
      description: (description || "").slice(0, 1000),
      createdById: String(req.auth.empId), createdAt: now, updatedAt: now,
    };
    if (USE_JSON_FILE) {
      _filePms.milestones.push(milestone);
      _saveFilePms();
      return res.json({ ok: true, milestone });
    }
    await pool.query("INSERT INTO pms_milestones (id, project_id, company_id, data) VALUES ($1,$2,$3,$4)", [msId, project.id, companyId, milestone]);
    res.json({ ok: true, milestone });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

function _pmsApplyMilestoneFields(milestone, body) {
  const { title, dueDate, status, description } = body || {};
  if (title != null) milestone.title = String(title).trim().slice(0, 200);
  if (dueDate != null) milestone.dueDate = dueDate;
  if (status != null && PMS_MILESTONE_STATUSES.includes(status)) milestone.status = status;
  if (description != null) milestone.description = String(description).slice(0, 1000);
  milestone.updatedAt = new Date().toISOString();
  return milestone;
}

app.post("/api/pms/projects/:id/milestones/:msId", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 마일스톤을 변경할 권한이 없습니다." });
    const { expectedUpdatedAt } = req.body || {};
    const msId = req.params.msId;
    if (USE_JSON_FILE) {
      const milestone = _filePms.milestones.find(m => m.id === msId && m.projectId === project.id);
      if (!milestone) return res.status(404).json({ ok: false, message: "마일스톤을 찾을 수 없습니다." });
      if (expectedUpdatedAt && milestone.updatedAt !== expectedUpdatedAt) {
        return res.status(409).json({ ok: false, code: "PMS_MILESTONE_CONFLICT", message: "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.", milestone });
      }
      _pmsApplyMilestoneFields(milestone, req.body);
      _saveFilePms();
      return res.json({ ok: true, milestone });
    }
    let milestone;
    try {
      milestone = await _pgLockedUpdate("pms_milestones", msId, async (m) => {
        if (m.projectId !== project.id) throw new _RecruitRouteError(404, "마일스톤을 찾을 수 없습니다.");
        if (expectedUpdatedAt && m.updatedAt !== expectedUpdatedAt) throw new _RecruitRouteError(409, "다른 사용자가 먼저 수정했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.");
        return _pmsApplyMilestoneFields({ ...m }, req.body);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, code: e.status === 409 ? "PMS_MILESTONE_CONFLICT" : undefined, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, milestone });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/projects/:id/milestones/:msId/delete", async (req, res) => {
  try {
    if (!requirePage(req, res, "pms-projects")) return;
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (!_pmsCanManageProject(project, req.auth)) return res.status(403).json({ ok: false, message: "이 프로젝트의 마일스톤을 삭제할 권한이 없습니다." });
    const msId = req.params.msId;
    if (USE_JSON_FILE) {
      const idx = _filePms.milestones.findIndex(m => m.id === msId && m.projectId === project.id);
      if (idx < 0) return res.status(404).json({ ok: false, message: "마일스톤을 찾을 수 없습니다." });
      _filePms.milestones.splice(idx, 1);
      _saveFilePms();
      return res.json({ ok: true });
    }
    const result = await pool.query("UPDATE pms_milestones SET is_deleted = TRUE WHERE id = $1 AND project_id = $2 AND company_id = $3", [msId, project.id, companyId]);
    if (!result.rowCount) return res.status(404).json({ ok: false, message: "마일스톤을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 프로젝트 예산(참고용 자동산정) — 계획예산(project.budgetPlanned, 관리자 직접 입력)과 달리
// 실적비용은 저장하지 않고 조회 시점에 즉석 계산한다(2026-10 사업계획 라운드에서 확립한
// "항상 최신 계산식으로 재계산" 원칙과 동일 — 계산식이 바뀌어도 기존 데이터 재저장 없이
// 소급 적용됨). 이 프로젝트의 전 직원 업무일지(blocks[].projectId 일치)를 모아 분을 합산,
// 각 직원의 "월급÷표준근무시간" 추정 시급을 곱해 합산한다. 원본 업무일지 레코드는 응답에
// 노출하지 않고 집계값만 반환(회계 리포트/원가명세서와 동일한 "서버가 계산한 결과만" 원칙).
function _wlMinServer(t) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(t || ""));
  if (!m) return NaN;
  const hour = Number(m[1]), minute = Number(m[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? hour * 60 + minute : NaN;
}
app.get("/api/pms/projects/:id/budget", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const companyId = req.auth.companyId || null;
    const project = await _pmsProjectById(req.params.id, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    const data = await loadData(companyId);
    const employeesById = new Map((data.employees || []).map(e => [String(e.id), e]));
    if (!_pmsCanViewProject(project, req.auth, employeesById)) return res.status(403).json({ ok: false, message: "이 프로젝트를 조회할 권한이 없습니다." });
    let worklogs;
    if (USE_JSON_FILE) {
      worklogs = _filePms.worklogs;
    } else {
      const { rows } = await pool.query("SELECT data FROM pms_worklogs WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId]);
      worklogs = rows.map(r => r.data);
    }
    const standardMonthlyHours = Number(data.settings?.pmsStandardMonthlyHours) > 0 ? Number(data.settings.pmsStandardMonthlyHours) : 174;
    let totalMinutes = 0;
    const minutesByEmployee = {};
    for (const w of worklogs) {
      for (const b of (w.blocks || [])) {
        if (String(b.projectId) !== String(project.id)) continue;
        const s = _wlMinServer(b.startTime), e = _wlMinServer(b.endTime);
        if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
        const mins = e - s;
        totalMinutes += mins;
        minutesByEmployee[w.employeeId] = (minutesByEmployee[w.employeeId] || 0) + mins;
      }
    }
    let actualCost = 0;
    for (const [empId, mins] of Object.entries(minutesByEmployee)) {
      const emp = employeesById.get(String(empId));
      const monthlySalary = Math.round((Number(emp?.salary) || 0) / 12);
      const hourlyRate = monthlySalary / standardMonthlyHours;
      actualCost += (mins / 60) * hourlyRate;
    }
    res.json({
      ok: true,
      budgetPlanned: Number(project.budgetPlanned) || 0,
      actualCost: Math.round(actualCost),
      totalHours: Math.round((totalMinutes / 60) * 10) / 10,
      standardMonthlyHours,
    });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/allocations", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "pms-allocation")) return;
  try {
    const { id, employeeId, year, month, projectId, percent, memo } = req.body || {};
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    if (!employeeId || !year || !month || !projectId) return res.status(400).json({ ok: false, message: "직원, 연도, 월, 프로젝트는 필수입니다." });
    const percentNum = Number(percent);
    if (isNaN(percentNum) || percentNum <= 0) return res.status(400).json({ ok: false, message: "투입률은 0보다 큰 숫자여야 합니다." });
    // 화면은 셀렉트로 월을 고르지만 서버는 값을 전혀 보지 않아 month=99 같은 값이 그대로
    // 저장됐다 — 그런 행은 어떤 월별 집계에도 잡히지 않아 조용히 유실된 것처럼 보인다.
    const yearNum = Number(year), monthNum = Number(month);
    if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) {
      return res.status(400).json({ ok: false, message: "월은 1~12 사이여야 합니다." });
    }
    if (!Number.isInteger(yearNum) || yearNum < 1900 || yearNum > 2200) {
      return res.status(400).json({ ok: false, message: "연도가 올바르지 않습니다." });
    }
    if (role !== "admin" && String(employeeId) !== String(userId)) return res.status(403).json({ ok: false, message: "본인 투입률만 등록할 수 있습니다." });
    if (id && role !== "admin") return res.status(403).json({ ok: false, message: "확정된 투입률은 관리자만 변경할 수 있습니다." });
    // 프로젝트 존재 검증은 원래 non-admin 분기 안에만 있어, admin은 존재하지 않는 projectId로도
    // 투입률을 만들 수 있었다(화면에서 프로젝트명이 빈 칸으로 보이는 유령 행) — 존재 검증은
    // 역할과 무관하게 항상 하고, "멤버여야 한다"는 제약만 non-admin에 남긴다.
    const project = await _pmsProjectById(projectId, companyId);
    if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
    if (project.status !== "active") return res.status(409).json({ ok: false, message: "종료된 프로젝트에는 투입률을 등록할 수 없습니다." });
    if (role !== "admin") {
      if (!(project.members || []).map(String).includes(String(employeeId))) {
        return res.status(403).json({ ok: false, message: "투입 인원으로 등록된 프로젝트만 선택할 수 있습니다." });
      }
    }
    const allocId = id || `alloc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const alloc = {
      id: allocId, employeeId: String(employeeId), year: Number(year), month: Number(month),
      projectId, percent: percentNum, memo: memo || "", updatedAt: new Date().toISOString(),
    };
    if (USE_JSON_FILE) {
      const otherTotal = await _allocationMonthTotal(employeeId, year, month, allocId);
      if (otherTotal + percentNum > 100) return res.status(400).json({ ok: false, message: `투입률 합계가 100%를 초과합니다 (기존 ${otherTotal}% + 신규 ${percentNum}%).` });
      const idx = _filePms.allocations.findIndex(a => a.id === allocId);
      if (idx >= 0) _filePms.allocations[idx] = alloc; else _filePms.allocations.push(alloc);
      _saveFilePms();
      return res.json({ ok: true, allocation: alloc });
    }
    // 여러 요청이 같은 직원·같은 달의 투입률을 거의 동시에 등록하면, 각자 "합계 조회 →
    // 100% 이하인지 확인 → 등록"을 순서 보장 없이 수행해(check-then-act) 합계가 100%를
    // 넘게 등록될 수 있었다(실측: 15건 동시 등록 시 캡이 완전히 무력화되어 합계 120%까지
    // 초과). employeeId+year+month 조합에 advisory lock을 걸어 같은 달을 다루는 요청을
    // 확실히 순번대로 세운다. companyId를 키 앞에 붙여 회사 간 잠금 충돌을 막는다.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`alloc:${companyId || ""}:${employeeId}:${year}:${month}`]);
      const { rows } = await client.query(
        "SELECT data FROM pms_allocations WHERE employee_id = $1 AND year = $2 AND month = $3 AND is_deleted = FALSE AND id != $4 AND (company_id = $5 OR company_id IS NULL)",
        [employeeId, year, month, allocId, companyId]
      );
      const otherTotal = rows.reduce((s, r) => s + (Number(r.data.percent) || 0), 0);
      if (otherTotal + percentNum > 100) {
        await client.query("ROLLBACK");
        return res.status(400).json({ ok: false, message: `투입률 합계가 100%를 초과합니다 (기존 ${otherTotal}% + 신규 ${percentNum}%).` });
      }
      await client.query(
        "INSERT INTO pms_allocations (id, employee_id, year, month, data, company_id) VALUES ($1,$2,$3,$4,$5,$6) " +
        "ON CONFLICT (company_id, id) DO UPDATE SET data = $5, employee_id = $2, year = $3, month = $4, updated_at = NOW()",
        [allocId, Number(employeeId), Number(year), Number(month), alloc, companyId]
      );
      await client.query("COMMIT");
      res.json({ ok: true, allocation: alloc });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/allocations/:id/delete", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "pms-allocation")) return;
  try {
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    if (req.auth.role !== "admin") return res.status(403).json({ ok: false, message: "확정된 투입률은 관리자만 삭제할 수 있습니다." });
    if (USE_JSON_FILE) {
      const alloc = _filePms.allocations.find(a => a.id === id);
      if (!alloc) return res.status(404).json({ ok: false, message: "배정 내역을 찾을 수 없습니다." });
      _filePms.allocations = _filePms.allocations.filter(a => a.id !== id);
      _saveFilePms();
      return res.json({ ok: true });
    }
    const { rows } = await pool.query("SELECT data FROM pms_allocations WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "배정 내역을 찾을 수 없습니다." });
    await pool.query("UPDATE pms_allocations SET is_deleted = TRUE WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 직원별 일일 업무 투입(분단위 타임라인) — 본인 또는 admin만 등록 가능, 하루 24시간/겹침 검증
function _worklogBlocksValid(blocks) {
  if (!Array.isArray(blocks)) return "blocks 형식이 올바르지 않습니다.";
  // Number("abc") || 0 이면 "abc:00"가 00:00으로 조용히 바뀌고 25:00도
  // 통과한다. 업무일지는 집계·중복판정의 근거이므로 시각은 엄격한 HH:mm만 허용한다.
  const toMin = (t) => {
    const m = /^(\d{2}):(\d{2})$/.exec(String(t || ""));
    if (!m) return NaN;
    const hour = Number(m[1]), minute = Number(m[2]);
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? hour * 60 + minute : NaN;
  };
  const sorted = [...blocks].sort((a, b) => toMin(a.startTime) - toMin(b.startTime));
  let total = 0;
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i];
    const s = toMin(b.startTime), e = toMin(b.endTime);
    if (!b.projectId || !b.task || isNaN(s) || isNaN(e) || e <= s) return "프로젝트, 업무명과 시작·종료 시간을 확인하세요.";
    if (i > 0 && s < toMin(sorted[i - 1].endTime)) return "업무 시간이 중복됩니다.";
    total += (e - s);
  }
  if (total > 1440) return "하루 합계가 24시간을 초과합니다.";
  return null;
}

app.get("/api/pms/worklogs", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let { employeeId, date, year, month } = req.query;
    // "팀 전체" 보기(_pmsWorklogViewTabs)는 admin/leader/director에게만 노출되는데, 이
    // API는 requireAuth만 있어 member가 employeeId 쿼리를 생략하거나 타인 id를 넣으면
    // 전 직원의 업무일지가 그대로 조회됐다(실측 확인). member는 본인 employeeId로 강제한다.
    if (role === "member") employeeId = String(userId);
    if (USE_JSON_FILE) {
      let list = _filePms.worklogs;
      if (employeeId) list = list.filter(w => String(w.employeeId) === String(employeeId));
      if (date) list = list.filter(w => w.date === date);
      if (year) list = list.filter(w => w.date && w.date.slice(0, 4) === String(year));
      if (month) list = list.filter(w => w.date && Number(w.date.slice(5, 7)) === Number(month));
      return res.json({ ok: true, worklogs: list });
    }
    const conditions = ["is_deleted = FALSE", "(company_id = $1 OR company_id IS NULL)"];
    const params = [companyId];
    if (employeeId) { params.push(Number(employeeId)); conditions.push(`employee_id = $${params.length}`); }
    if (date) { params.push(date); conditions.push(`work_date = $${params.length}`); }
    if (year) { params.push(String(year)); conditions.push(`EXTRACT(YEAR FROM work_date)::text = $${params.length}`); }
    if (month) { params.push(Number(month)); conditions.push(`EXTRACT(MONTH FROM work_date) = $${params.length}`); }
    const { rows } = await pool.query(`SELECT data FROM pms_worklogs WHERE ${conditions.join(" AND ")} ORDER BY work_date`, params);
    res.json({ ok: true, worklogs: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/pms/worklogs", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "pms-worklog")) return;
  try {
    const { employeeId, date, blocks, expectedUpdatedAt } = req.body || {};
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    if (!employeeId || !date) return res.status(400).json({ ok: false, message: "직원, 날짜는 필수입니다." });
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date));
    const workDate = dateMatch && new Date(Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3])));
    if (!workDate || workDate.getUTCFullYear() !== Number(dateMatch[1]) || workDate.getUTCMonth() !== Number(dateMatch[2]) - 1 || workDate.getUTCDate() !== Number(dateMatch[3])) {
      return res.status(400).json({ ok: false, message: "업무일자는 YYYY-MM-DD 형식의 실제 날짜여야 합니다." });
    }
    if (role !== "admin" && String(employeeId) !== String(userId)) return res.status(403).json({ ok: false, message: "본인 업무 기록만 등록할 수 있습니다." });
    const err = _worklogBlocksValid(blocks || []);
    if (err) return res.status(400).json({ ok: false, message: err });
    for (const b of (blocks || [])) {
      const project = await _pmsProjectById(b.projectId, companyId);
      if (!project) return res.status(404).json({ ok: false, message: "프로젝트를 찾을 수 없습니다." });
      if (project.status !== "active") return res.status(409).json({ ok: false, message: "종료된 프로젝트에는 업무 기록을 등록할 수 없습니다." });
      if (role !== "admin" && !(project.members || []).map(String).includes(String(employeeId))) {
          return res.status(403).json({ ok: false, message: "투입 인원으로 등록된 프로젝트만 선택할 수 있습니다." });
      }
    }
    const id = `wl_${employeeId}_${date}`;
    const record = { id, employeeId: String(employeeId), date, blocks, updatedAt: new Date().toISOString() };
    // 이 레코드는 하루치 blocks 배열 전체를 매번 통째로 재전송하는 구조라(항목별 id가
    // 없음), 같은 사용자가 두 탭을 열어두고 서로 다른 블록을 거의 동시에 추가하면
    // 뒤에 끝난 요청이 앞선 요청이 방금 추가한 블록을 그대로 덮어써 조용히 사라진다
    // (실측: 09:00 블록 저장 직후 11:00 블록을 동시 저장 → 09:00 블록 소멸). 여러
    // 사용자가 함께 쓰는 레코드가 아니라 락으로 순서를 정해도(먼저 쓴 요청의 결과를
    // 나중 요청이 모른 채 자기 스냅샷으로 그대로 이어쓰므로) 근본 해결이 안 된다 —
    // 클라이언트가 조회 시점의 updatedAt을 함께 보내면, 그 사이 다른 저장이 먼저
    // 끼어들었는지 서버가 판별해 충돌 시 명시적으로 거부(침묵 유실 대신 사용자가
    // 새로고침 후 재시도하도록)한다. expectedUpdatedAt을 안 보내는 구버전 클라이언트는
    // 기존처럼 무조건 덮어쓴다(하위호환).
    if (USE_JSON_FILE) {
      const idx = _filePms.worklogs.findIndex(w => w.id === id);
      const existing = idx >= 0 ? _filePms.worklogs[idx] : null;
      if (expectedUpdatedAt !== undefined) {
        const currentTs = existing ? existing.updatedAt : null;
        if ((currentTs || null) !== (expectedUpdatedAt || null)) {
          return res.status(409).json({ ok: false, message: "다른 저장으로 데이터가 변경되었습니다. 새로고침 후 다시 시도해주세요.", conflict: true, worklog: existing });
        }
      }
      if (idx >= 0) _filePms.worklogs[idx] = record; else _filePms.worklogs.push(record);
      _saveFilePms();
      return res.json({ ok: true, worklog: record });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // "SELECT ... FOR UPDATE"만으로는 부족하다 — 이 레코드가 아직 한 번도 저장된 적이
      // 없으면(가장 흔한 최초 저장 경합) 잠글 행 자체가 없어 두 트랜잭션 모두 existing=null을
      // 보고 그대로 통과해버린다(실측: 동시 최초저장 2건이 expectedUpdatedAt(둘 다 null)
      // 검사를 둘 다 통과해 하나가 침묵 유실). PMS 투입률 캡과 동일한 패턴으로 이 id
      // 자체에 advisory lock을 걸어 "행이 존재하든 안 하든" 같은 id를 다루는 요청을
      // 확실히 순번대로 세운다.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`wl:${companyId || ""}:${id}`]);
      const { rows } = await client.query(
        "SELECT data FROM pms_worklogs WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL) FOR UPDATE",
        [id, companyId]
      );
      const existing = rows.length ? rows[0].data : null;
      if (expectedUpdatedAt !== undefined) {
        const currentTs = existing ? existing.updatedAt : null;
        if ((currentTs || null) !== (expectedUpdatedAt || null)) {
          await client.query("ROLLBACK");
          return res.status(409).json({ ok: false, message: "다른 저장으로 데이터가 변경되었습니다. 새로고침 후 다시 시도해주세요.", conflict: true, worklog: existing });
        }
      }
      await client.query(
        "INSERT INTO pms_worklogs (id, employee_id, work_date, data, company_id) VALUES ($1,$2,$3,$4,$5) " +
        "ON CONFLICT (id) DO UPDATE SET data = $4, updated_at = NOW()",
        [id, Number(employeeId), date, record, companyId]
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true, worklog: record });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 채용 관리: 채용공고 ────────────────────────────────────────────────────────
// company_id: 이 채용 모듈 helper들은 서로를 호출하며 얽혀 있어(job→emp→candidate→interview),
// 아래에서 회사 범위를 빠짐없이 관통시키지 않으면 부서 스코프 검사(_recruitCanViewJob 등)
// 이전에 다른 회사 데이터 자체가 조회돼버릴 수 있다 — companyId를 모든 helper의 첫/마지막
// 인자로 일관되게 추가한다.
// cache: _pgLockedUpdate의 트랜잭션 안에서는 절대 새 pool 커넥션을 요청하면 안 된다.
// 락을 잡은 요청이 이미 풀 클라이언트 1개를 점유한 채로 mutate 콜백 안에서 또 pool.query를
// 부르면, 같은 행에 요청이 몰릴 때 풀(max 20)이 전부 트랜잭션에 묶이고 그 안의 중첩 쿼리가
// 남은 커넥션을 영원히 기다려 자기교착에 빠진다(실측: 같은 면접에 동시 평가 40건 → 20건이
// "timeout exceeded when trying to connect"로 실패, 그동안 채용과 무관한 다른 요청까지 4.8초
// 지연). 풀은 프로세스 전역 공유라 피해가 이 모듈 밖으로 번진다. 2026-08-05에 budget.js에서
// 고친 "락 안에서 getTeamDept() 호출" 데드락과 같은 클래스다.
// 해법도 같다 — 필요한 조회를 락 진입 "전"에 끝내 cache에 담고, 락 안에서는 그 cache만 본다.
async function _recruitBuildCache(companyId, need = {}) {
  const cache = { companyId };
  const tasks = [];
  if (need.employees) tasks.push(_recruitAllEmployees(companyId).then(v => { cache.employees = v; }));
  if (need.jobs) tasks.push(_recruitAllJobs(companyId).then(v => { cache.jobs = v; }));
  if (need.interviews) tasks.push(_recruitAllInterviews(companyId).then(v => { cache.interviews = v; }));
  if (need.candidates) tasks.push(_recruitAllCandidates(companyId).then(v => { cache.candidates = v; }));
  await Promise.all(tasks);
  return cache;
}
async function _recruitAllEmployees(companyId, cache) {
  if (cache && cache.employees) return cache.employees;
  if (USE_JSON_FILE) return _fileStore.employees || [];
  const { rows } = await pool.query(
    "SELECT data FROM employees WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId || null]
  );
  return rows.map(r => r.data);
}
async function _recruitEmpById(empId, companyId, cache) {
  const emps = await _recruitAllEmployees(companyId, cache);
  return emps.find(e => String(e.id) === String(empId)) || null;
}
// 채용공고 열람 권한: 관리자, 등록자, 해당 부서 팀장/사업부장, 인사팀장, 관리자가 지정한 담당자
async function _recruitCanViewJob(job, userId, role, companyId, cache) {
  if (!job) return false;
  if (role === "admin") return true;
  if (String(job.createdBy) === String(userId)) return true;
  if (Array.isArray(job.viewerIds) && job.viewerIds.map(String).includes(String(userId))) return true;
  const emp = await _recruitEmpById(userId, companyId, cache);
  if (!emp) return false;
  if (emp.role === "director" && emp.dept === job.department) return true;
  if (emp.role === "leader" && emp.dept === job.department && (!job.team || emp.team === job.team)) return true;
  if (emp.role === "leader" && String(emp.dept || "").includes("인사")) return true;
  return false;
}
async function _workforcePositionById(positionId, companyId) {
  if (!positionId) return null;
  if (USE_JSON_FILE) return (_fileStore.workforcePositions || []).find(p => String(p.id) === String(positionId)) || null;
  const { rows } = await pool.query(
    "SELECT data FROM app_collections WHERE collection = 'workforcePositions' AND id = $1 AND (company_id = $2 OR company_id IS NULL)",
    [String(positionId), companyId || null]
  );
  return rows.length ? rows[0].data : null;
}
async function _validateRecruitPositionLink(job, companyId) {
  if (!job.positionId) return { ok: true, position: null };
  const position = await _workforcePositionById(job.positionId, companyId);
  if (!position || position.status !== "active") return { ok: false, status: 409, message: "사용 가능한 승인 포지션이 아닙니다." };
  const target = Number(position.targetHeadcount) || 0;
  // 퇴직·비활성 직원은 현재 재직 정원을 점유하지 않는다. UI와 서버가 같은 기준을 써야
  // 잔여 정원이 화면과 API에서 서로 다르게 보이지 않는다.
  const employees = await _recruitAllEmployees(companyId);
  const activeEmployeeIds = new Set(employees.filter(e => e && e.active !== false).map(e => String(e.id)));
  const assigned = new Set((position.incumbentIds || []).map(String).filter(id => activeEmployeeIds.has(id))).size;
  const jobs = await _recruitAllJobs(companyId);
  const reserved = jobs.filter(j => j.status === "open" && String(j.positionId || "") === String(position.id) && String(j.id) !== String(job.id))
    .reduce((sum, j) => sum + (Number(j.headcount) || 0), 0);
  const available = Math.max(0, target - assigned - reserved);
  if (Number(job.headcount) > available) {
    return { ok: false, status: 409, message: `잔여 승인 정원(${available}명)을 초과해 채용공고를 만들 수 없습니다.`, available };
  }
  return { ok: true, position, available };
}
app.get("/api/recruit/jobs", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let jobs;
    if (USE_JSON_FILE) {
      jobs = _fileRecruit.jobs;
    } else {
      const { rows } = await pool.query("SELECT id, data FROM recruit_jobs WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY created_at DESC", [companyId]);
      jobs = rows.map(r => ({ id: r.id, ...r.data }));
    }
    if (userId && role && role !== "admin") {
      const filtered = [];
      for (const job of jobs) { if (await _recruitCanViewJob(job, userId, role, companyId)) filtered.push(job); }
      jobs = filtered;
    }
    res.json({ ok: true, jobs });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/jobs", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-jobs")) return;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
    const { id, title, department, team, headcount, positionId, stages, status, description, purpose, responsibilities, requiredYears, keywords, docFile, viewerIds, user: createdBy, userId: createdById } = req.body || {};
    if (!title) return res.status(400).json({ ok: false, message: "채용공고 제목은 필수입니다." });
    if (headcount != null && headcount !== "") {
      const hc = Number(headcount);
      if (!Number.isInteger(hc) || hc < 1 || hc > 9999) {
        return res.status(400).json({ ok: false, message: "채용 인원은 1 이상의 정수여야 합니다." });
      }
    }
    const jobId = id || `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const defaultStages = ["서류전형", "1차면접", "2차면접", "최종합격"];
    const normalizedKeywords = keywords == null ? null : [...new Map((Array.isArray(keywords) ? keywords : String(keywords).split(","))
      .map(v => String(v || "").trim()).filter(Boolean).map(v => [v.toLocaleLowerCase("ko-KR"), v.slice(0, 60)])).values()].slice(0, 30);
    // 이 라우트는 생성/수정을 겸하는데, 이전에는 department/team/headcount/status를 요청에
    // 안 실어보내면(예: 부분 수정 폼) 무조건 기본값으로 덮어써서 기존 값이 조용히 날아갔다
    // (실측: team "영업1팀"→"", headcount 2→1) — requiredYears/docFile/viewerIds/stages와
    // 동일하게 "값이 안 왔으면 기존 값 유지" 패턴으로 통일한다.
    const buildJob = (existing) => ({
      id: jobId, title,
      department: department != null ? department : (existing ? existing.department : ""),
      team: team != null ? team : (existing ? existing.team : ""),
      headcount: headcount != null && headcount !== "" ? (Number(headcount) || 1) : (existing ? existing.headcount : 1),
      positionId: positionId != null ? String(positionId) : (existing ? existing.positionId || "" : ""),
      stages: Array.isArray(stages) && stages.length ? stages : (existing ? existing.stages : defaultStages),
      status: status != null ? status : (existing ? existing.status : "open"),
      description: description != null ? String(description) : (existing ? existing.description || "" : ""),
      purpose: purpose != null ? String(purpose) : (existing ? existing.purpose || "" : ""),
      responsibilities: responsibilities != null ? String(responsibilities) : (existing ? existing.responsibilities || "" : ""),
      keywords: normalizedKeywords !== null ? normalizedKeywords : (existing ? existing.keywords || [] : []),
      requiredYears: requiredYears != null && requiredYears !== "" ? Number(requiredYears) : (existing ? existing.requiredYears : null),
      docFile: docFile && docFile.fileName ? { fileName: docFile.fileName, type: docFile.type || "", data: docFile.data || "" } : (existing ? existing.docFile : null),
      viewerIds: Array.isArray(viewerIds) ? viewerIds.map(String) : (existing ? existing.viewerIds : []),
      createdBy: existing ? existing.createdBy : (createdBy || createdById || "unknown"),
      createdAt: existing ? existing.createdAt : now, updatedAt: now,
    });
    if (USE_JSON_FILE) {
      const existing = _fileRecruit.jobs.find(j => j.id === jobId);
      // GET /api/recruit/jobs는 이미 _recruitCanViewJob으로 부서 스코프를 걸고 있는데,
      // 같은 리소스를 수정하는 이 라우트는 role만 확인하고 그 검사가 없어 무관 부서
      // 리더/디렉터도 다른 부서 공고를 수정할 수 있었다(실측 확인). 신규 생성(existing
      // 없음)은 스코프 검사 대상이 아니므로 기존 공고를 수정하는 경우에만 적용한다.
      if (existing && !(await _recruitCanViewJob(existing, userId, role, companyId))) {
        return res.status(403).json({ ok: false, message: "수정 권한이 없습니다." });
      }
      const job = buildJob(existing);
      const link = await _validateRecruitPositionLink(job, companyId);
      if (!link.ok) return res.status(link.status).json({ ok: false, code: "POSITION_CAPACITY_EXCEEDED", message: link.message, available: link.available });
      if (link.position) { job.department = link.position.dept; job.team = link.position.team || ""; job.positionCode = link.position.code; }
      const idx = _fileRecruit.jobs.findIndex(j => j.id === jobId);
      if (idx >= 0) _fileRecruit.jobs[idx] = job; else _fileRecruit.jobs.push(job);
      _saveFileRecruit();
      return res.json({ ok: true, job });
    }
    const { rows } = await pool.query("SELECT data FROM recruit_jobs WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [jobId, companyId]);
    const existing = rows[0] ? rows[0].data : null;
    if (existing && !(await _recruitCanViewJob(existing, userId, role, companyId))) {
      return res.status(403).json({ ok: false, message: "수정 권한이 없습니다." });
    }
    const job = buildJob(existing);
    const link = await _validateRecruitPositionLink(job, companyId);
    if (!link.ok) return res.status(link.status).json({ ok: false, code: "POSITION_CAPACITY_EXCEEDED", message: link.message, available: link.available });
    if (link.position) { job.department = link.position.dept; job.team = link.position.team || ""; job.positionCode = link.position.code; }
    await pool.query(
      "INSERT INTO recruit_jobs (id, company_id, data) VALUES ($1,$2,$3) ON CONFLICT (company_id, id) DO UPDATE SET data = $3, updated_at = NOW()",
      [jobId, companyId, job]
    );
    res.json({ ok: true, job });
    }));
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/jobs/:id/close", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-jobs")) return;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const id = req.params.id;
    if (USE_JSON_FILE) {
      const job = _fileRecruit.jobs.find(j => j.id === id);
      if (!job) return res.status(404).json({ ok: false, message: "채용공고를 찾을 수 없습니다." });
      if (!(await _recruitCanViewJob(job, userId, role, companyId))) return res.status(403).json({ ok: false, message: "마감 권한이 없습니다." });
      job.status = "closed";
      job.updatedAt = new Date().toISOString();
      _saveFileRecruit();
      return res.json({ ok: true, job });
    }
    const { rows } = await pool.query("SELECT data FROM recruit_jobs WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "채용공고를 찾을 수 없습니다." });
    if (!(await _recruitCanViewJob(rows[0].data, userId, role, companyId))) return res.status(403).json({ ok: false, message: "마감 권한이 없습니다." });
    const job = { ...rows[0].data, status: "closed", updatedAt: new Date().toISOString() };
    // recruit_jobs의 PK는 (company_id, id) 복합키라 서로 다른 회사가 같은 id 문자열을
    // 각자 가질 수 있다(클라이언트가 job 생성 시 id를 직접 지정할 수 있어 실제로 재현됨) —
    // 이 UPDATE가 company_id 없이 id만으로 걸리면 우연히(또는 의도적으로) 같은 id를 가진
    // 다른 회사의 채용공고까지 함께 덮어써버린다(실측: 공고 close 한 번으로 다른 회사의
    // 공고 제목·부서·상태가 이 회사 값으로 전부 뒤바뀜). SELECT와 동일하게 company_id로 스코프.
    await pool.query("UPDATE recruit_jobs SET data = $3, updated_at = NOW() WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId, job]);
    res.json({ ok: true, job });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function _recruitAllJobs(companyId) {
  if (USE_JSON_FILE) return _fileRecruit.jobs;
  const { rows } = await pool.query(
    "SELECT id, data FROM recruit_jobs WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId || null]
  );
  return rows.map(r => ({ id: r.id, ...r.data }));
}
async function _recruitJobById(jobId, companyId, cache) {
  if (cache && cache.jobs) return cache.jobs.find(j => String(j.id) === String(jobId)) || null;
  if (USE_JSON_FILE) return _fileRecruit.jobs.find(j => j.id === jobId) || null;
  const { rows } = await pool.query(
    "SELECT data FROM recruit_jobs WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [jobId, companyId || null]
  );
  return rows[0] ? rows[0].data : null;
}

// ── 채용 관리: 지원자(이력서/평가) ──────────────────────────────────────────────
async function _recruitAllCandidates(companyId) {
  if (USE_JSON_FILE) return _fileRecruit.candidates;
  const { rows } = await pool.query(
    "SELECT data FROM recruit_candidates WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY created_at DESC", [companyId || null]
  );
  return rows.map(r => r.data);
}
function _recruitStripResume(c) { return { ...c, resume: c.resume ? { fileName: c.resume.fileName, type: c.resume.type } : null }; }
async function _recruitVisibleCandidates(userId, role, companyId) {
  const all = await _recruitAllCandidates(companyId);
  if (!userId || !role || role === "admin") return all;
  const interviews = await _recruitAllInterviews(companyId);
  const interviewerCandidateIds = new Set(
    interviews.filter(iv => (iv.interviewerIds || []).map(String).includes(String(userId))).map(iv => String(iv.candidateId))
  );
  const visible = [];
  for (const c of all) {
    if (interviewerCandidateIds.has(String(c.id))) { visible.push(c); continue; }
    const job = await _recruitJobById(c.jobId, companyId);
    if (job && await _recruitCanViewJob(job, userId, role, companyId)) visible.push(c);
  }
  return visible;
}
app.get("/api/recruit/candidates", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const { status, jobId, q } = req.query;
    const { role, empId: userId } = req.auth;
    let list = await _recruitVisibleCandidates(userId, role, req.auth.companyId || null);
    if (status) list = list.filter(c => c.status === status);
    if (jobId) list = list.filter(c => String(c.jobId) === String(jobId));
    if (q) {
      const needle = String(q).toLowerCase();
      list = list.filter(c => [c.name, c.email, c.phone].some(v => String(v || "").toLowerCase().includes(needle)));
    }
    res.json({ ok: true, candidates: list.map(_recruitStripResume) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/recruit/candidates/export", async (req, res) => {
  if (!requireAuth(req, res)) return;
  // 이 CSV 내보내기는 "지원자 관리"(recruit-candidates) 화면에서만 쓰인다(다른 화면과
  // 공유되지 않음) — GET /candidates 목록·candidates/:id·interviews처럼 recruit-eval 등
  // 여러 화면이 정당하게 공유해야 하는 조회와는 다르므로 이 화면 기준으로 게이팅한다.
  if (!requirePage(req, res, "recruit-candidates")) return;
  try {
    const { jobId } = req.query;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let list = await _recruitVisibleCandidates(userId, role, companyId);
    if (jobId) list = list.filter(c => String(c.jobId) === String(jobId));
    const jobTitleOf = async (id) => { const j = await _recruitJobById(id, companyId); return j ? j.title : ""; };
    // CSV/formula injection(CWE-1236) 방지: 지원자가 직접 입력한 이름·경력·메모 등
    // 자유텍스트가 =,+,-,@ 또는 탭/캐리지리턴으로 시작하면 Excel이 수식으로 해석해
    // 이 CSV를 여는 관리자 PC에서 실행될 수 있다 — 값 앞에 작은따옴표를 붙여 무력화한다
    // (OWASP CSV Injection 표준 완화책, public/index.html의 _csvSafeCell과 동일 로직).
    const esc = (v) => {
      const s = String(v == null ? "" : v);
      const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const header = ["채용공고", "지원자명", "연락처", "이메일", "지원 경로", "전형단계", "지원일", "최종학력", "경력사항", "마지막연봉", "희망연봉", "학력·경력 공백", "교육/대외활동", "이력서 요약", "메모"];
    const lines = [header.map(esc).join(",")];
    for (const c of list) {
      lines.push([await jobTitleOf(c.jobId), c.name, c.phone || "", c.email || "", c.source || "", c.status, (c.appliedAt || "").slice(0, 10), c.finalEducation || "", c.careerHistory || "", c.lastSalary || "", c.desiredSalary || "", c.careerGaps || "", c.activities || "", c.resumeSummary || "", c.memo || ""].map(esc).join(","));
    }
    res.json({ ok: true, csv: "﻿" + lines.join("\n") });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 리스트 조회(_recruitVisibleCandidates)와 동일한 열람 권한 규칙을 단건 조회에도 적용한다.
// (과거엔 목록 API만 부서별 열람 제한이 걸려 있었고, id로 직접 조회하는 이 엔드포인트에는
// 아무 권한 검사가 없어 지원자 ID만 알면 타 부서 지원자 정보까지 그대로 열람 가능했음)
async function _recruitCanViewCandidate(candidate, userId, role, companyId, cache) {
  if (!candidate) return false;
  if (!userId || !role || role === "admin") return true;
  const interviews = await _recruitAllInterviews(companyId, cache);
  const isInterviewer = interviews.some(iv => String(iv.candidateId) === String(candidate.id) && (iv.interviewerIds || []).map(String).includes(String(userId)));
  if (isInterviewer) return true;
  const job = await _recruitJobById(candidate.jobId, companyId, cache);
  return job ? await _recruitCanViewJob(job, userId, role, companyId, cache) : false;
}
app.get("/api/recruit/candidates/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let candidate;
    if (USE_JSON_FILE) {
      candidate = _fileRecruit.candidates.find(c => c.id === id);
    } else {
      const { rows } = await pool.query("SELECT data FROM recruit_candidates WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
      candidate = rows[0] ? rows[0].data : null;
    }
    if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
    if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "열람 권한이 없습니다." });
    const job = await _recruitJobById(candidate.jobId, companyId);
    res.json({ ok: true, candidate, job });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 이력서 추출 두 경로(채용의 legacy dataUrl, 신규 직원의 multipart)가 같은 자원 예산을
// 사용하도록 제한값과 limiter를 공통으로 둔다. legacy 경로는 전역 JSON parser를 이미
// 지난 뒤 실행되지만, 디코딩/OCR 전에 실제 바이트·형식·압축/픽셀·동시 실행을 제한한다.
const RESUME_MAX_BYTES = Number(process.env.RESUME_MAX_BYTES) || 15 * 1024 * 1024;
const RESUME_MAX_TEXT_CHARS = Number(process.env.RESUME_MAX_TEXT_CHARS) || 12000;
const RESUME_AI_TIMEOUT_MS = Number(process.env.RESUME_AI_TIMEOUT_MS) || 30000;
const RESUME_ZIP_MAX_ENTRIES = Number(process.env.RESUME_ZIP_MAX_ENTRIES) || 200;
const RESUME_ZIP_MAX_UNCOMPRESSED_BYTES = Number(process.env.RESUME_ZIP_MAX_UNCOMPRESSED_BYTES) || 30 * 1024 * 1024;
const RESUME_IMAGE_MAX_PIXELS = Number(process.env.RESUME_IMAGE_MAX_PIXELS) || 40_000_000;
const RESUME_MAX_CONCURRENT = Number(process.env.RESUME_MAX_CONCURRENT) || 3;
let _resumeInFlight = 0;
const resumeParseLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.auth && req.auth.empId != null) ? `emp:${req.auth.empId}` : rateLimit.ipKeyGenerator(req.ip),
  handler: (req, res) => res.status(429).json({ ok: false, code: "RESUME_RATE_LIMITED", message: "이력서 분석 요청이 너무 많습니다. 잠시 후 다시 시도하세요." }),
});
const legacyResumeExtractionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.auth && req.auth.empId != null) ? `emp:${req.auth.empId}` : rateLimit.ipKeyGenerator(req.ip),
  handler: (req, res) => res.status(429).json({ ok: false, code: "RESUME_RATE_LIMITED", message: "이력서 추출 요청이 너무 많습니다. 잠시 후 다시 시도하세요." }),
});
const AI_API_TIMEOUT_MS = Number(process.env.AI_API_TIMEOUT_MS) || 30000;
const AI_API_MAX_CONCURRENT = Number(process.env.AI_API_MAX_CONCURRENT) || 4;
const AI_API_MAX_INPUT_CHARS = Number(process.env.AI_API_MAX_INPUT_CHARS) || 12000;
// 아래 6개 AI 보조기능(_groqParseResume/_groqSuggestCareerCompanies/_groqSummarizePeople/
// _groqAnalyzeOrgData/_groqDraftKpiGoal/_groqDraftEvalComment)이 공유하는 Groq 호출
// 주소 — HR_RESUME_GROQ_URL_OVERRIDE(별도 이력서 OCR 파서용)와 동일한 테스트용 override
// 관례를 그대로 따른다. 운영에서는 항상 실제 Groq 주소로 폴백해 동작 변화가 없다.
const GROQ_API_URL = process.env.GROQ_API_URL_OVERRIDE || "https://api.groq.com/openai/v1/chat/completions";
let _aiApiInFlight = 0;
const aiApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AI_API_RATE_MAX) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    if (req.auth) return `company:${req.auth.companyId || "file"}:emp:${req.auth.empId ?? req.auth.masterId ?? "unknown"}`;
    return rateLimit.ipKeyGenerator(req.ip);
  },
  handler: (req, res) => res.status(429).json({ ok: false, code: "AI_RATE_LIMITED", message: "AI 요청이 너무 많습니다. 잠시 후 다시 시도하세요." }),
});
function _boundedAiText(value, max = AI_API_MAX_INPUT_CHARS) {
  return typeof value === "string" ? value.slice(0, max) : "";
}
async function _groqFetch(url, options, timeoutMs = AI_API_TIMEOUT_MS) {
  if (_aiApiInFlight >= AI_API_MAX_CONCURRENT) {
    const e = new Error("AI 요청이 동시에 너무 많습니다."); e.code = "AI_CONCURRENCY_LIMIT"; throw e;
  }
  _aiApiInFlight++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    if (e && e.name === "AbortError") { const te = new Error("AI 응답 시간 초과"); te.code = "TIMEOUT"; throw te; }
    throw e;
  } finally {
    clearTimeout(timer);
    _aiApiInFlight = Math.max(0, _aiApiInFlight - 1);
  }
}

function _legacyResumeExtractionGuard(kind) {
  return async (req, res, next) => {
    const { dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ ok: false, message: "파일 데이터가 없습니다." });
    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    // base64 문자열 단계에서 먼저 상한을 적용해 거대한 Buffer 할당 자체를 피한다.
    if (base64.length > Math.ceil(RESUME_MAX_BYTES / 3) * 4 + 4) {
      return res.status(413).json({ ok: false, code: "RESUME_FILE_TOO_LARGE", message: `이력서 파일은 ${Math.floor(RESUME_MAX_BYTES / (1024 * 1024))}MB 이하만 업로드할 수 있습니다.` });
    }
    const buffer = Buffer.from(base64, "base64");
    if (!buffer.length || buffer.length > RESUME_MAX_BYTES) return res.status(413).json({ ok: false, code: "RESUME_FILE_TOO_LARGE", message: "이력서 파일 크기가 허용 범위를 벗어났습니다." });

    try {
      if (kind === "pdf") {
        const sniff = _sniffResumeFileType(buffer, "resume.pdf");
        if (sniff.kind !== "pdf" || !sniff.ok) throw Object.assign(new Error(), { code: "INVALID_TYPE" });
      } else if (kind === "docx") {
        const sniff = _sniffResumeFileType(buffer, "resume.docx");
        if (sniff.kind !== "docx") throw Object.assign(new Error(), { code: "INVALID_TYPE" });
        await _validateDocxZip(buffer);
      } else if (kind === "image") {
        const mime = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,/i)?.[1]?.toLowerCase().replace("jpg", "jpeg");
        if (!mime) throw Object.assign(new Error(), { code: "INVALID_TYPE" });
        const sniff = _sniffResumeFileType(buffer, `resume.${mime === "jpeg" ? "jpg" : mime}`);
        const dims = sniff.kind === "image" ? _getImageDimensions(buffer, sniff.mime) : null;
        if (!dims || dims.width * dims.height > RESUME_IMAGE_MAX_PIXELS) throw Object.assign(new Error(), { code: dims ? "TOO_LARGE" : "INVALID_TYPE" });
      } else if (kind === "hwp") {
        const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
        if (buffer.length < ole.length || !buffer.subarray(0, ole.length).equals(ole)) throw Object.assign(new Error(), { code: "INVALID_TYPE" });
      }
    } catch (e) {
      const tooLarge = e && e.code === "TOO_LARGE";
      return res.status(tooLarge ? 413 : 400).json({ ok: false, code: tooLarge ? "RESUME_FILE_TOO_LARGE" : "RESUME_FILE_INVALID", message: tooLarge ? "압축 해제 또는 이미지 크기가 너무 큽니다." : "파일 내용과 형식이 일치하지 않습니다." });
    }

    if (_resumeInFlight >= RESUME_MAX_CONCURRENT) return res.status(429).json({ ok: false, code: "RESUME_CONCURRENCY_LIMIT", message: "이력서 분석 요청이 동시에 너무 많습니다. 잠시 후 다시 시도하세요." });
    _resumeInFlight++;
    let released = false;
    const release = () => { if (!released) { released = true; _resumeInFlight = Math.max(0, _resumeInFlight - 1); } };
    res.on("finish", release);
    res.on("close", release);
    req._legacyResumeBuffer = buffer;
    next();
  };
}

// ── 채용 관리: 이력서 파일 텍스트 추출 + AI 필드 자동입력(구버전 dataUrl 방식) ────
// 지원자 등록 화면에서 업로드한 이력서 파일(PDF/DOCX/HWP/이미지)의 형식별 텍스트 추출
// 4개 라우트(extract-pdf-text/-docx-text/-hwp-text/-image-text)와, 추출된 텍스트를
// Groq LLM에 보내 이름/연락처/학력/경력 등 구조화된 필드로 뽑아내는 parse-resume-llm
// 라우트로 구성된다. 아래 "HR 신규 직원 등록: AI 이력서 자동입력(P1)" 섹션은 같은
// 텍스트 추출 헬퍼(_execFileP/_ocrImageBuffer 등)를 재사용하는 별도의 최신 multipart
// 엔드포인트(POST /api/hr/resume-parse)로, 직원 등록 화면 전용이다 — 서로 다른 화면
// (채용 지원자 등록 vs 신규 직원 등록)이 같은 파일-텍스트-추출 로직을 각자의 API
// 계약(dataUrl JSON vs multipart)으로 감싸 쓰는 구조이니 혼동하지 말 것.
function _execFileP(cmd, args) {
  const { execFile } = require("child_process");
  return new Promise((resolve, reject) => {
    // OMP_THREAD_LIMIT=1: tesseract가 프로세스당 다수 스레드를 만들면 여러 페이지
    // 동시 처리 시 CPU 경합으로 사실상 멈추는 문제 방지 (제한된 컨테이너 환경)
    execFile(cmd, args, { maxBuffer: 1024 * 1024 * 20, timeout: 60000, env: { ...process.env, OMP_THREAD_LIMIT: "1" } }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}
async function _ocrPdfBuffer(buffer) {
  const execFileP = _execFileP;
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "resume-ocr-"));
  const pdfPath = path.join(tmpDir, "in.pdf");
  const pagePrefix = path.join(tmpDir, "page");
  try {
    await fs.promises.writeFile(pdfPath, buffer);
    // 4페이지 → 2페이지로 제한(해상도는 200dpi 유지) — Render Free 플랜(0.1 CPU)에서
    // 8페이지는 실측 60초 이상 걸려 클라이언트/플랫폼 타임아웃으로 응답 자체가
    // 유실된다(2026-07-22 Docker 런타임 전환 후 실측 확인). 처음엔 dpi를 150으로
    // 낮춰봤으나 속도 개선은 미미한 반면(페이지 수가 진짜 원인) 이메일 등 작은
    // 글자의 OCR 정확도가 떨어져(예: "artvita@naver.com"이 "artvita@na"로 잘림)
    // 200dpi 그대로 두고 페이지 수만 줄이는 쪽으로 확정했다(실측 4~5초로 충분히 빠름).
    await execFileP("pdftoppm", ["-png", "-r", "200", "-l", "2", pdfPath, pagePrefix]);
    const files = (await fs.promises.readdir(tmpDir)).filter(f => f.startsWith("page") && f.endsWith(".png")).sort();
    const texts = [];
    for (const f of files) texts.push(await execFileP("tesseract", [path.join(tmpDir, f), "stdout", "-l", "kor+eng"]));
    return texts.join("\n");
  } finally {
    fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
async function _ocrPdfPages(buffer, lastPage) {
  // 마스킹된 인쇄용 PDF 보강 OCR — 연락처·회사명이 이미지로만 렌더링된 경우 사용.
  // 페이지 수/해상도 선택 이유는 위 _ocrPdfBuffer 주석 참고 — 200dpi 유지, 호출부에서
  // lastPage를 2로 줄여 Render Free 플랜(0.1 CPU)에서도 타임아웃 없이 완료되게 한다.
  const execFileP = _execFileP;
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "resume-ocr1-"));
  const pdfPath = path.join(tmpDir, "in.pdf");
  const pagePrefix = path.join(tmpDir, "page");
  try {
    await fs.promises.writeFile(pdfPath, buffer);
    await execFileP("pdftoppm", ["-png", "-r", "200", "-f", "1", "-l", String(lastPage || 1), pdfPath, pagePrefix]);
    const files = (await fs.promises.readdir(tmpDir)).filter(f => f.startsWith("page") && f.endsWith(".png")).sort();
    if (!files.length) return "";
    const texts = [];
    for (const f of files) texts.push(await execFileP("tesseract", [path.join(tmpDir, f), "stdout", "-l", "kor+eng"]));
    return texts.join("\n");
  } finally {
    fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
app.post("/api/recruit/extract-pdf-text", legacyResumeExtractionLimiter, _legacyResumeExtractionGuard("pdf"), async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ ok: false, message: "파일 데이터가 없습니다." });
    const buffer = req._legacyResumeBuffer;
    const { PDFParse } = require("pdf-parse");
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    let text = result.text || "";
    if (text.replace(/--\s*\d+\s*of\s*\d+\s*--/g, "").trim().length < 20) {
      try {
        text = await _ocrPdfBuffer(buffer);
      } catch (ocrErr) {
        return res.json({ ok: true, text: "", ocrFailed: true, message: "스캔된 PDF로 보이며 OCR 처리에 실패했습니다(서버에 poppler-utils/tesseract-ocr 필요): " + ocrErr.message });
      }
    } else {
      // 텍스트 레이어는 있지만 연락처(휴대폰/이메일)가 없는 경우 — 잡코리아 등
      // 채용 사이트 인쇄용 PDF는 개인정보(연락처)와 회사명을 이미지로만 렌더링하므로
      // 텍스트 추출로는 절대 나오지 않는다. 이때 앞 2페이지를 OCR해 보강 섹션으로 첨부한다
      // (프론트엔드 파서는 이 섹션에서 연락처를 찾고, 회사명이 빈 경력 항목을 채운다).
      // 연락처는 사실상 항상 1페이지에 있어 2페이지로도 충분하고, 4페이지는 Render
      // Free 플랜(0.1 CPU)에서 타임아웃으로 응답이 통째로 유실되는 위험이 더 컸다
      // (아래 _ocrPdfPages 주석 참고).
      const hasPhone = /01[0-9][-.\s]{0,2}\d{3,4}[-.\s]{0,2}\d{4}/.test(text);
      const hasEmail = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(text);
      if (!hasPhone || !hasEmail) {
        try {
          const ocrText = await _ocrPdfPages(buffer, 2);
          if (ocrText && ocrText.trim()) text += "\n\n[OCR 보강 텍스트]\n" + ocrText;
        } catch (e) { /* OCR 도구 미설치 등 — 텍스트 추출 결과만 반환 */ }
      }
    }
    res.json({ ok: true, text });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
app.post("/api/recruit/extract-docx-text", legacyResumeExtractionLimiter, _legacyResumeExtractionGuard("docx"), async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ ok: false, message: "파일 데이터가 없습니다." });
    const buffer = req._legacyResumeBuffer;
    const mammoth = require("mammoth");
    const result = await mammoth.extractRawText({ buffer });
    res.json({ ok: true, text: result.value || "" });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
async function _extractHwpBuffer(buffer) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "resume-hwp-"));
  const hwpPath = path.join(tmpDir, "in.hwp");
  const outDir = path.join(tmpDir, "out");
  try {
    await fs.promises.writeFile(hwpPath, buffer);
    await _execFileP("hwp5html", ["--output", outDir, hwpPath]);
    const html = await fs.promises.readFile(path.join(outDir, "index.xhtml"), "utf8");
    const text = html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, "\n")
      .replace(/&#13;/g, "\n")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{2,}/g, "\n")
      .trim();
    return text;
  } finally {
    fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
app.post("/api/recruit/extract-hwp-text", legacyResumeExtractionLimiter, _legacyResumeExtractionGuard("hwp"), async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ ok: false, message: "파일 데이터가 없습니다." });
    const buffer = req._legacyResumeBuffer;
    let text = "";
    try {
      text = await _extractHwpBuffer(buffer);
    } catch (hwpErr) {
      return res.json({ ok: true, text: "", message: "HWP 파일에서 텍스트를 추출하지 못했습니다(서버에 pyhwp 필요): " + hwpErr.message });
    }
    res.json({ ok: true, text });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});
async function _ocrImageBuffer(buffer, ext) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "resume-img-"));
  const imgPath = path.join(tmpDir, "in." + (ext || "png"));
  try {
    await fs.promises.writeFile(imgPath, buffer);
    return await _execFileP("tesseract", [imgPath, "stdout", "-l", "kor+eng"]);
  } finally {
    fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
app.post("/api/recruit/extract-image-text", legacyResumeExtractionLimiter, _legacyResumeExtractionGuard("image"), async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ ok: false, message: "파일 데이터가 없습니다." });
    const mimeM = dataUrl.match(/^data:image\/(\w+);base64,/);
    const ext = mimeM ? mimeM[1].replace("jpeg", "jpg") : "png";
    const buffer = req._legacyResumeBuffer;
    let text = "";
    try {
      text = await _ocrImageBuffer(buffer, ext);
    } catch (ocrErr) {
      return res.json({ ok: true, text: "", message: "이미지에서 텍스트를 추출하지 못했습니다(서버에 tesseract-ocr 필요): " + ocrErr.message });
    }
    res.json({ ok: true, text });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

const RESUME_FIELDS_SCHEMA_PROMPT = `너는 한국어 이력서 텍스트에서 정보를 추출하는 도우미다. 아래 텍스트(OCR/문서 추출 결과라 줄바꿈이 깨지거나 표가 뒤섞여 있을 수 있음)를 읽고, 다음 JSON 스키마로만 응답해라. 마크다운이나 설명 없이 JSON 객체 하나만 출력해라. 모르거나 이력서에 없는 값은 빈 문자열 ""로 둔다.
{
  "name": "지원자 이름",
  "email": "이메일",
  "phone": "전화번호",
  "finalEducation": "최종학력 (학교명 / 전공 / 졸업년도 / 학점 형식으로, 가장 높은 학위 기준)",
  "careerHistory": "경력사항. 이력서에 나온 회사마다 한 줄씩, 반드시 다음 형식으로: 'N. 재직기간 | 회사명 | 직급 | 주요업무'. 재직기간은 'YYYY.MM~YYYY.MM' 또는 'YYYY.MM~현재' 형식. 직급이 없으면 빈칸으로 두되 구분자 |는 유지. 주요업무가 없으면 '업무내용 미기재'. 학력/병역/자격증/어학 등 경력과 무관한 내용은 절대 포함하지 말 것. 회사가 여러 개면 줄바꿈으로 구분하고, 재직기간이 가장 최근(현재 재직중 또는 종료일이 늦은 순)인 회사부터 먼저 나열하고 오래된 회사를 마지막에 나열할 것(최근순). 회사명 칸에는 지원자가 실제로 재직/소속되어 급여를 받은 회사만 적을 것 — 프리랜서·SI 경력에서 주요업무 문장에 자주 등장하는 '~프로젝트 수행', '~시스템 구축' 등의 대상 기업(발주처/고객사)은 재직 회사가 아니니 절대 회사명 칸에 넣지 말 것. 재직 회사명을 원문에서 확실히 찾을 수 없으면 그 항목의 회사명 칸은 빈 문자열로 남길 것(발주처명으로 채우지 말 것)",
  "lastSalary": "마지막(최근/현재) 연봉. 없으면 빈 문자열",
  "desiredSalary": "희망연봉. 없으면 빈 문자열",
  "activities": "정규 경력 외 교육/연수/대외활동/프로젝트 등 요약",
  "careerGaps": "경력 사이에 3개월 이상 공백이 있으면 \\"YYYY.MM ~ YYYY.MM (n개월 공백)\\" 형식으로, 없으면 빈 문자열",
  "resumeSummary": "경력 사항이 아닌 자기소개서(성장과정/장단점/특이한 경험/지원동기/포부) 또는 자기소개 내용을 2~4문장으로 요약. 자기소개서가 없으면 전체 이력서를 간단히 요약",
  "notableInfo": "메모로 남길 만한 기타 특이사항(예: 장기 공백 사유, 해외 경험, 수상/특이 경력, 입사 가능 시기, 병역 특이사항 등). 없으면 빈 문자열"
}`;
async function _groqParseResume(text) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: RESUME_FIELDS_SCHEMA_PROMPT },
        { role: "user", content: _boundedAiText(text) },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  return JSON.parse(content);
}
app.post("/api/recruit/parse-resume-llm", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { text } = req.body || {};
    if (!text || typeof text !== "string" || text.trim().length < 20) {
      return res.json({ ok: false, message: "분석할 텍스트가 부족합니다." });
    }
    if (text.length > AI_API_MAX_INPUT_CHARS) return res.status(413).json({ ok: false, code: "AI_INPUT_TOO_LARGE", message: "AI 분석 입력이 너무 큽니다." });
    let fields;
    try {
      fields = await _groqParseResume(text);
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 분석에 실패했습니다.") });
    }
    if (!fields) return res.json({ ok: false, message: "AI 분석 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, fields });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── HR 신규 직원 등록: AI 이력서 자동입력(P1) ───────────────────────────────────
// 기존에는 public/index.html의 handleResumeFile()이 브라우저에서 직접
// https://api.anthropic.com/v1/messages를 인증 헤더 없이 호출하고 있어(브라우저에는
// API 키를 둘 방법이 없으므로 이 호출은 항상 인증 실패로 끝난다 — 신규 직원 등록의
// 이력서 자동입력 기능 자체가 애초부터 동작한 적이 없었다) 이 단일 multipart
// 엔드포인트로 대체한다. 위 채용(recruit) 모듈이 이미 갖춘 서버측 텍스트 추출
// (PDF 텍스트레이어+OCR/DOCX/이미지 OCR) 저수준 버퍼 헬퍼(_ocrPdfBuffer/
// _ocrPdfPages/_ocrImageBuffer, 위에서 정의됨)를 그대로 재사용하되, dataUrl(JSON
// body) 기반 기존 /api/recruit/extract-*-text·parse-resume-llm 라우트도 채용 흐름의
// 기존 응답 계약은 유지하되, 위 공통 제한을 적용한다.
// DOCX(zip)는 multer의 fileSize 제한(원본 파일 크기)만으로는 압축 폭탄을 막지
// 못한다 — 15MB짜리 zip이 안에 수백 개 항목이나 수백 MB로 압축 해제되는 내용을
// 담을 수 있다. jszip은 loadAsync() 시점에는 각 항목을 실제로 해제(inflate)하지
// 않고 중앙 디렉터리 메타데이터(선언된 압축해제크기)만 읽으므로, 이 값을 실제
// 해제 전에 먼저 검사해 거부할 수 있다.
// 이미지도 마찬가지로 파일 바이트 자체는 작아도(png/webp는 고압축률) 디코드하면
// 거대한 픽셀 배열이 될 수 있어(압축 폭탄과 동일한 부류의 위험) tesseract에
// 넘기기 전에 헤더만 읽어(전체 디코드 없이) 픽셀 수를 먼저 확인한다.
// 이력서 분석은 OCR/AI 호출이 있어 요청 하나가 몇 초~수십 초씩 서버 리소스(CPU/
// 프로세스 슬롯)를 붙잡는다 — resumeParseLimiter(시간창 기준 총 호출 수)와 별개로,
// "지금 동시에 처리 중인 개수"도 제한해야 짧은 시간에 몰린 요청들이 서버를 과부하
// 상태로 몰아넣는 것을 막을 수 있다.
const hrResumeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: RESUME_MAX_BYTES, files: 1, fields: 0 } });

// 사용자별 호출 한도(과다 AI 호출로 인한 비용/부하 남용 방지) — /login과 달리 IP가
// 아니라 로그인 계정 기준으로 센다(사무실 공인IP 뒤에서 여러 관리자가 동시에 써도
// 서로의 한도를 갉아먹지 않도록, 이 프로젝트의 기존 loginLimiter 설계 이유와 동일).
// 비로그인 요청(토큰이 없거나 무효)만 IP로 폴백하는데, express-rate-limit은 커스텀
// keyGenerator가 req.ip를 직접 문자열로 쓰면(IPv6 정규화 없이) 같은 /64 대역 안에서
// 주소를 바꿔가며 한도를 우회할 수 있다고 정적 소스 검사로 경고한다(ERR_ERL_KEY_GEN_IPV6,
// 실측: 실제로 요청은 막지 않고 매 기동 시 콘솔에 경고만 남기지만, 지적 자체는 타당하므로
// 라이브러리가 제공하는 rateLimit.ipKeyGenerator()로 정규화한다.
// 확장자만이 아니라 실제 파일 시그니처(매직바이트)로 형식을 판정한다 — 확장자를
// 위장한 파일(예: 실행파일을 .pdf로 이름만 바꾼 경우)을 그대로 통과시키지 않기 위함.
function _sniffResumeFileType(buffer, filename) {
  const ext = (filename || "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", ok: ext === "pdf" };
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return { kind: "image", mime: "png", ok: ext === "png" };
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { kind: "image", mime: "jpeg", ok: ext === "jpg" || ext === "jpeg" };
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mime: "webp", ok: ext === "webp" };
  // DOCX(OOXML)는 ZIP 컨테이너 — 로컬 파일 헤더(PK\x03\x04) 또는 빈 아카이브(PK\x05\x06)
  // 시그니처로 판별한다(내부 word/document.xml 존재 여부까지는 확인하지 않음 — 실제
  // Word 문서가 아닌 zip을 올리면 뒤이은 mammoth 파싱 단계에서 RESUME_TEXT_UNREADABLE로
  // 자연스럽게 걸러진다).
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05) && (buffer[3] === 0x04 || buffer[3] === 0x06)) return { kind: "docx", ok: ext === "docx" };
  return { kind: null, ok: false };
}

// 헤더만 읽어 픽셀 크기를 판정한다(전체 디코드 없이) — 40MP 제한(RESUME_IMAGE_MAX_PIXELS)을
// 실제 디코드/OCR 전에 먼저 적용하기 위함. 셋 다 표준 파일 포맷 스펙을 그대로 따른
// 순수 JS 구현이라 별도 이미지 라이브러리(sharp 등) 의존성이 필요 없다.
function _pngDimensions(buf) {
  if (buf.length < 24 || buf.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
function _jpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) { offset++; continue; } // 마커 정렬이 어긋났으면 재동기화
    const marker = buf[offset + 1];
    // 페이로드가 없는 마커(SOI/RST0-7/TEM 등)는 길이 필드가 없으니 바로 다음으로.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue; }
    if (offset + 4 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset + 2);
    // SOF0~SOF15(DHT/JPG/DAC 제외) 마커에 높이/너비가 들어있다.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > buf.length) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    if (marker === 0xda) return null; // Start-Of-Scan 이후엔 더 이상 헤더 세그먼트가 없음
    offset += 2 + segLen;
  }
  return null;
}
function _webpDimensions(buf) {
  if (buf.length < 30 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return null;
  const fourcc = buf.toString("latin1", 12, 16);
  if (fourcc === "VP8X") { // 확장 포맷: 24비트 리틀엔디언 (캔버스크기-1)
    return { width: (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1, height: (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1 };
  }
  if (fourcc === "VP8 ") { // 손실(lossy): 14비트 값 2개(리틀엔디언), 상위 2비트는 스케일 플래그
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (fourcc === "VP8L") { // 무손실: signature 0x2f 다음 4바이트에 (너비-1)/(높이-1)이 비트팩됨
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
    return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
  }
  return null;
}
function _getImageDimensions(buffer, mime) {
  if (mime === "png") return _pngDimensions(buffer);
  if (mime === "jpeg") return _jpegDimensions(buffer);
  if (mime === "webp") return _webpDimensions(buffer);
  return null;
}

// DOCX(OOXML)가 실제로 OOXML 구조([Content_Types].xml + word/document.xml)를
// 갖췄는지, 그리고 압축 해제 시 항목 수/총 크기가 정상 범위인지 확인한다 —
// 일반 zip(예: 안에 아무 텍스트 파일 하나만 넣고 확장자만 .docx로 바꾼 것)이나
// zip 폭탄이 magic-byte 검사(둘 다 PK 시그니처로 시작하므로)만으로는 걸러지지
// 않기 때문에 한 단계 더 깊이 검사한다. JSZip.loadAsync()는 중앙 디렉터리
// 메타데이터만 읽고 각 항목을 실제로 inflate하지 않으므로, 폭탄 판정 자체가
// 압축 해제로 인한 자원 소모 없이 이뤄진다.
async function _validateDocxZip(buffer) {
  const JSZip = require("jszip");
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (e) {
    const err = new Error("잘못된 ZIP/DOCX 구조"); err.code = "NOT_DOCX"; throw err;
  }
  const names = Object.keys(zip.files);
  if (names.length > RESUME_ZIP_MAX_ENTRIES) {
    const err = new Error("압축 파일 항목이 너무 많습니다"); err.code = "TOO_LARGE"; throw err;
  }
  let totalUncompressed = 0;
  for (const name of names) {
    totalUncompressed += (zip.files[name]._data && zip.files[name]._data.uncompressedSize) || 0;
    if (totalUncompressed > RESUME_ZIP_MAX_UNCOMPRESSED_BYTES) {
      const err = new Error("압축 해제 크기가 너무 큽니다"); err.code = "TOO_LARGE"; throw err;
    }
  }
  if (!names.includes("[Content_Types].xml") || !names.includes("word/document.xml")) {
    const err = new Error("DOCX 구조가 아닙니다"); err.code = "NOT_DOCX"; throw err;
  }
}

const HR_RESUME_FIELDS_SCHEMA_PROMPT = `너는 한국어 이력서 텍스트에서 정보를 추출하는 도우미다. 아래 텍스트(문서 추출/OCR 결과라 줄바꿈이 깨지거나 표가 뒤섞여 있을 수 있음)를 읽고, 다음 JSON 스키마로만 응답해라. 마크다운이나 설명 없이 JSON 객체 하나만 출력해라. 모르거나 이력서에 없는 값은 빈 문자열(배열은 빈 배열, 숫자는 null)로 둔다.
{
  "name": "이름",
  "birth": "생년월일 YYYY-MM-DD 형식, 모르면 빈 문자열",
  "gender": "남 또는 여, 모르면 빈 문자열",
  "totalCareer": 총 경력년수(소수 가능한 숫자, 모르면 null),
  "edu": "최종학력 — 반드시 다음 중 하나: 고등학교 졸업/전문대 졸업/대학교 졸업/대학원 석사/대학원 박사. 모르면 빈 문자열",
  "eduSchool": "최종학력 학교명 (졸업년도가 있으면 괄호로 병기)",
  "jobGroup": "직군 — 반드시 다음 중 하나: 관리직/영업직/개발직/연구직/생산직/서비스직/기타. 모르면 빈 문자열",
  "careers": [{"co":"회사명","start":"YYYY-MM","end":"YYYY-MM 또는 현재","pos":"직위","desc":"주요업무 한줄요약"}],
  "email": "이메일",
  "phone": "전화번호"
}`;
// 테스트 전용 오버라이드 — 실제 Groq 엔드포인트를 하드코딩하지 않고 이 상수 하나만
// 거치게 해, 자동화 테스트가 502(provider 실패)/504(timeout) 응답 매핑을 실제
// Groq API 키 없이도 로컬 mock 서버로 검증할 수 있게 한다(test/api/file-mode.test.js
// 참고). 프로덕션에서는 이 환경변수를 설정하지 않으므로 항상 실제 Groq 엔드포인트를
// 그대로 쓴다 — 채용 모듈(_groqParseResume 등)의 기존 Groq 호출은 이 오버라이드와
// 무관하게 손대지 않았다(기존 계약 유지).
const HR_RESUME_GROQ_URL = process.env.HR_RESUME_GROQ_URL_OVERRIDE || "https://api.groq.com/openai/v1/chat/completions";
// 채용 모듈의 _groqParseResume()과 스키마·용도가 다르므로(신규 직원 등록 폼 필드
// vs 채용 지원자 카드 필드) 별도 함수로 둔다 — provider 실패(502)/timeout(504)/
// 키 미설정(503)을 호출부가 구분할 수 있도록 e.code에 원인을 실어 던진다.
async function _hrResumeGroqParse(text) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) { const e = new Error("GROQ_API_KEY 미설정"); e.code = "NOT_CONFIGURED"; throw e; }
  let resp;
  try {
    resp = await _groqFetch(HR_RESUME_GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: HR_RESUME_FIELDS_SCHEMA_PROMPT },
          { role: "user", content: text.slice(0, RESUME_MAX_TEXT_CHARS) },
        ],
      }),
    }, RESUME_AI_TIMEOUT_MS);
  } catch (e) {
    if (e.code === "TIMEOUT") throw e;
    const fe = new Error("AI 호출 실패: " + e.message); fe.code = "PROVIDER_FAILED"; throw fe;
  }
  if (!resp.ok) { const e = new Error("Groq API 오류 " + resp.status); e.code = "PROVIDER_FAILED"; throw e; }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  try { return JSON.parse(content); }
  catch (e) { const pe = new Error("AI 응답 파싱 실패"); pe.code = "PROVIDER_FAILED"; throw pe; }
}

// AI가 스키마를 어겨도(예: edu에 목록에 없는 값, birth에 자유형식 날짜) 그 값을 폼에
// 그대로 흘려보내면 <select>는 일치하는 옵션이 없어 조용히 빈 값/첫 옵션이 되고,
// <input type="date">는 잘못된 형식이면 빈 값이 된다 — 여기서 미리 화이트리스트/형식
// 검증을 거쳐, 스키마를 벗어난 값은 서버 단계에서 빈 문자열로 정규화한다.
const HR_EDU_VALUES = new Set(["고등학교 졸업", "전문대 졸업", "대학교 졸업", "대학원 석사", "대학원 박사"]);
const HR_JOBGROUP_VALUES = new Set(["관리직", "영업직", "개발직", "연구직", "생산직", "서비스직", "기타"]);
// AI가 "YYYY-MM-DD" 형식은 맞지만 실존하지 않는 날짜(2024-99-99, 2024-02-30 등)를
// 만들어낼 수 있어(모델이 형식만 흉내내고 실제 달력을 검증하지 않음) 정규식만으로는
// 못 거른다 — 자릿수/범위를 먼저 보고, 그다음 Date로 왕복 변환해 실제로 그 날짜가
// 존재하는지(예: 2월 30일이 3월 2일로 밀리지 않는지) 확인한다.
function _isValidCalendarDateStr(s) {
  return _isValidDateStr(s);
}
const HR_YEARMONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
function _sanitizeHrResumeFields(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const birth = str(f.birth);
  const gender = str(f.gender);
  const edu = str(f.edu);
  const jobGroup = str(f.jobGroup);
  const totalCareer = Number(f.totalCareer);
  const careers = Array.isArray(f.careers) ? f.careers.slice(0, 30).map(c => {
    const start = str(c && c.start).slice(0, 20);
    const end = str(c && c.end).slice(0, 20);
    return {
      co: str(c && c.co).slice(0, 200),
      // 형식이 맞아도(YYYY-MM) "2024-13"처럼 존재하지 않는 달은 정규식 자체가
      // 이미 01~12 범위로 제한하므로 별도 왕복검증이 필요 없다(연-월은 항상 1일로
      // 취급해 윤년/말일 이슈가 없음 — 연-월-일 조합인 birth와의 차이).
      start: HR_YEARMONTH_RE.test(start) ? start : "",
      end: (end === "현재" || HR_YEARMONTH_RE.test(end)) ? end : "",
      pos: str(c && c.pos).slice(0, 100), desc: str(c && c.desc).slice(0, 500),
    };
  }).filter(c => c.co || c.start || c.end || c.pos) : [];
  return {
    name: str(f.name).slice(0, 100),
    birth: _isValidCalendarDateStr(birth) ? birth : "",
    gender: gender === "남" || gender === "여" ? gender : "",
    // 총 경력년수는 사람의 실제 근로 가능 기간을 벗어날 수 없다 — AI가 이력서를
    // 잘못 읽어 -1(파싱 오류)이나 999(단위 착각 등) 같은 값을 내놓아도 그대로
    // 폼에 흘려보내면 눈에 띄지 않는 오염된 값으로 저장될 위험이 있어 범위를 둔다.
    totalCareer: (Number.isFinite(totalCareer) && totalCareer >= 0 && totalCareer <= 70) ? totalCareer : null,
    edu: HR_EDU_VALUES.has(edu) ? edu : "",
    eduSchool: str(f.eduSchool).slice(0, 200),
    jobGroup: HR_JOBGROUP_VALUES.has(jobGroup) ? jobGroup : "",
    careers,
    email: str(f.email).slice(0, 200),
    phone: str(f.phone).slice(0, 50),
  };
}

// execFile이 실행 파일 자체를 못 찾을 때(poppler-utils/tesseract-ocr 미설치)의 에러
// 코드는 항상 "ENOENT"다 — 이 경우와 "설치는 돼있지만 이 문서를 못 읽음"을 구분해,
// 전자는 "환경이 준비되지 않음"(503 RESUME_OCR_UNAVAILABLE), 후자는 "이 파일을 못
// 읽음"(422 RESUME_TEXT_UNREADABLE)으로 서로 다르게 응답한다.
function _isOcrToolMissing(e) { return !!(e && e.code === "ENOENT"); }

app.post("/api/hr/resume-parse",
  // 이력서(개인정보) 관련 응답은 성공·실패를 막론하고 중간 프록시·브라우저 캐시에
  // 남지 않도록 한다 — 체인의 다른 어느 단계에서 응답이 끝나든(권한 거부·rate limit·
  // 파일 오류·AI 오류·성공) 항상 적용되도록 가장 먼저 실행한다.
  (req, res, next) => { res.set("Cache-Control", "no-store"); next(); },
  resumeParseLimiter,
  // 권한 검사를 multer(파일 파싱)보다 먼저 실행한다 — 인가되지 않은 요청은 서버가
  // 대용량 multipart 본문을 메모리에 버퍼링하기 전에 즉시 거부된다(전역 authenticate
  // 미들웨어가 이미 req.auth를 채워둔 상태이므로 파일을 읽지 않고도 판단 가능).
  (req, res, next) => { if (!requireAdmin(req, res)) return; next(); },
  aiApiLimiter,
  // 동시 처리 개수 제한 — multer가 파일을 버퍼링하기 전에 게이트해, 이미 정원이
  // 찬 상태에서는 대용량 본문을 굳이 메모리에 올리지 않는다. 브라우저 연결이 먼저
  // 끊겨도 OCR/AI 작업은 잠시 계속될 수 있으므로 close에서 바로 슬롯을 반납하면
  // 재시도로 동시 제한을 우회할 수 있다. 실제 작업 handler의 finally에서 반납한다.
  (req, res, next) => {
    if (_resumeInFlight >= RESUME_MAX_CONCURRENT) {
      return res.status(429).json({ ok: false, code: "RESUME_CONCURRENCY_LIMIT", message: "이력서 분석 요청이 동시에 너무 많습니다. 잠시 후 다시 시도하세요." });
    }
    _resumeInFlight++;
    let released = false;
    const release = () => { if (released) return; released = true; _resumeInFlight = Math.max(0, _resumeInFlight - 1); };
    res.on("finish", release);
    req._releaseResumeSlot = release;
    req._resumeTaskStarted = false;
    req.on("aborted", () => { if (!req._resumeTaskStarted) release(); });
    next();
  },
  (req, res, next) => {
    hrResumeUpload.single("file")(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ ok: false, code: "RESUME_FILE_TOO_LARGE", message: `이력서 파일은 ${Math.floor(RESUME_MAX_BYTES / (1024*1024))}MB 이하만 업로드할 수 있습니다.` });
      return res.status(400).json({ ok: false, code: "RESUME_FILE_INVALID", message: "이력서 파일을 처리할 수 없습니다." });
    });
  },
  async (req, res) => {
    req._resumeTaskStarted = true;
    try {
      const file = req.file;
      if (!file) return res.status(400).json({ ok: false, code: "RESUME_FILE_REQUIRED", message: "파일을 선택해주세요." });
      const sniff = _sniffResumeFileType(file.buffer, file.originalname);
      if (!sniff.kind) return res.status(400).json({ ok: false, code: "RESUME_TYPE_UNSUPPORTED", message: "PDF, DOCX, PNG, JPG, WEBP 파일만 지원합니다." });
      if (!sniff.ok) return res.status(400).json({ ok: false, code: "RESUME_FILE_INVALID", message: "파일 내용이 확장자와 일치하지 않습니다." });

      let text = "";
      let extraction = "text";
      const warnings = [];
      if (sniff.kind === "pdf") {
        const { PDFParse } = require("pdf-parse");
        try {
          const parser = new PDFParse({ data: file.buffer });
          const result = await parser.getText();
          text = result.text || "";
        } catch (e) {
          return res.status(422).json({ ok: false, code: "RESUME_TEXT_UNREADABLE", message: "PDF에서 텍스트를 추출할 수 없습니다." });
        }
        if (text.replace(/--\s*\d+\s*of\s*\d+\s*--/g, "").trim().length < 20) {
          try {
            text = await _ocrPdfBuffer(file.buffer);
            extraction = "ocr";
          } catch (ocrErr) {
            if (_isOcrToolMissing(ocrErr)) return res.status(503).json({ ok: false, code: "RESUME_OCR_UNAVAILABLE", message: "OCR 기능을 사용할 수 없습니다(서버에 OCR 도구가 설치되지 않았습니다). 관리자에게 문의하세요." });
            return res.status(422).json({ ok: false, code: "RESUME_TEXT_UNREADABLE", message: "스캔된 PDF에서 텍스트를 추출하지 못했습니다." });
          }
        } else {
          const hasPhone = /01[0-9][-.\s]{0,2}\d{3,4}[-.\s]{0,2}\d{4}/.test(text);
          const hasEmail = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(text);
          if (!hasPhone || !hasEmail) {
            // 연락처 보강용 OCR은 실패해도 이미 확보한 텍스트 레이어 결과가 있으니
            // 요청 전체를 실패시키지 않고 조용히 건너뛴다(핵심 정보는 이미 있을 수 있음).
            try {
              const ocrText = await _ocrPdfPages(file.buffer, 2);
              if (ocrText && ocrText.trim()) { text += "\n\n" + ocrText; warnings.push("일부 정보는 OCR로 보강했습니다."); }
            } catch (e) { /* poppler/tesseract 미설치 등 — 텍스트 추출 결과만 사용 */ }
          }
        }
      } else if (sniff.kind === "docx") {
        // magic-byte 검사는 "PK로 시작하는 zip"이라는 것만 확인했을 뿐, 실제 워드
        // 문서 구조인지·압축 해제 시 정상 범위인지는 아직 모른다 — mammoth에 넘기기
        // 전에 먼저 확인한다(hello.txt 하나만 담긴 zip을 확장자만 .docx로 바꿔 올린
        // 경우 400, zip 폭탄 성격의 항목수/크기 초과는 413).
        try {
          await _validateDocxZip(file.buffer);
        } catch (zipErr) {
          if (zipErr.code === "TOO_LARGE") return res.status(413).json({ ok: false, code: "RESUME_FILE_TOO_LARGE", message: "DOCX 파일의 압축 해제 크기가 너무 큽니다." });
          return res.status(400).json({ ok: false, code: "RESUME_FILE_INVALID", message: "파일 내용이 확장자와 일치하지 않습니다." });
        }
        try {
          const mammoth = require("mammoth");
          const result = await mammoth.extractRawText({ buffer: file.buffer });
          text = result.value || "";
        } catch (e) {
          return res.status(422).json({ ok: false, code: "RESUME_TEXT_UNREADABLE", message: "DOCX에서 텍스트를 추출할 수 없습니다." });
        }
      } else if (sniff.kind === "image") {
        // 디코드(OCR) 전에 헤더만 읽어 픽셀 수를 먼저 확인한다 — 파일 바이트 자체는
        // 작아도 디코드하면 거대한 픽셀 배열이 되는 이미지(png/webp 압축 폭탄 부류)를
        // tesseract에 넘기기 전에 걸러낸다. 헤더를 못 읽으면(포맷은 맞는데 구조가
        // 손상됨) 안전하게 거부한다 — 판정 불가 상태로 큰 이미지를 그냥 통과시키지 않는다.
        const dims = _getImageDimensions(file.buffer, sniff.mime);
        if (!dims) return res.status(400).json({ ok: false, code: "RESUME_FILE_INVALID", message: "이미지 파일을 읽을 수 없습니다." });
        if (dims.width * dims.height > RESUME_IMAGE_MAX_PIXELS) {
          return res.status(413).json({ ok: false, code: "RESUME_IMAGE_TOO_LARGE", message: `이미지 해상도가 너무 큽니다(최대 ${Math.floor(RESUME_IMAGE_MAX_PIXELS / 1_000_000)}MP).` });
        }
        try {
          text = await _ocrImageBuffer(file.buffer, sniff.mime === "jpeg" ? "jpg" : sniff.mime);
          extraction = "ocr";
        } catch (ocrErr) {
          if (_isOcrToolMissing(ocrErr)) return res.status(503).json({ ok: false, code: "RESUME_OCR_UNAVAILABLE", message: "OCR 기능을 사용할 수 없습니다(서버에 OCR 도구가 설치되지 않았습니다). 관리자에게 문의하세요." });
          return res.status(422).json({ ok: false, code: "RESUME_TEXT_UNREADABLE", message: "이미지에서 텍스트를 추출할 수 없습니다." });
        }
      }

      if (!text || text.trim().length < 20) {
        return res.status(422).json({ ok: false, code: "RESUME_TEXT_UNREADABLE", message: "문서에서 읽을 수 있는 내용이 너무 적습니다." });
      }

      let fields;
      try {
        const raw = await _hrResumeGroqParse(text);
        fields = _sanitizeHrResumeFields(raw);
      } catch (aiErr) {
        if (aiErr.code === "NOT_CONFIGURED") return res.status(503).json({ ok: false, code: "RESUME_AI_UNAVAILABLE", message: "이력서 자동분석 기능이 설정되지 않았습니다(관리자에게 문의하세요)." });
        if (aiErr.code === "TIMEOUT") return res.status(504).json({ ok: false, code: "RESUME_AI_TIMEOUT", message: "이력서 분석 시간이 초과됐습니다. 다시 시도해주세요." });
        return res.status(502).json({ ok: false, code: "RESUME_AI_FAILED", message: "이력서 분석 중 오류가 발생했습니다." });
      }

      // 원문 파일/텍스트는 응답에 절대 포함하지 않는다(fields만 반환) — 개인정보(이력서
      // 원문)가 클라이언트 콘솔/네트워크 로그에 불필요하게 남지 않도록.
      res.json({ ok: true, fields, meta: { fileType: sniff.kind, extraction, warnings } });
    } catch (e) {
      res.status(500).json({ ok: false, code: "RESUME_UNKNOWN_ERROR", message: "이력서 처리 중 오류가 발생했습니다." });
    } finally {
      req._releaseResumeSlot?.();
    }
  }
);

// ── AI 보조 기능 모음(Groq LLM 호출, GROQ_API_KEY 미설정 시 각 라우트가 자체적으로
// null/기본값 폴백) — 이력서 경력 회사명 추정(suggest-career-companies), 조직도
// AI 요약(analyze-summary/analyze-org), KPI 목표·평가 코멘트 초안 생성(draft-kpi-goal/
// draft-eval-comment) 5개 라우트. 전부 "AI가 초안만 제시하고 사람이 검토 후 승인해야
// 실제 데이터가 된다"는 동일한 설계 원칙을 따른다.
// 경력표에서 회사명이 빈 항목(대개 인쇄용 이력서 PDF가 회사명을 이미지로만 렌더링해
// OCR 좌표 매칭으로도 못 찾은 경우, 2026-07-22 실측)에 한해 AI에게 후보를 물어보는
// 용도. 클라이언트는 이 응답을 절대 입력칸에 자동으로 채우지 않고 "AI 추정값 —
// 클릭하여 적용" 형태로만 보여준다(정규식/OCR 추출값과 달리 AI는 확신이 없어도
// 그럴듯한 값을 지어낼 수 있어, 사람이 확인 후 직접 승인해야 실제 데이터가 되도록
// 설계). 그래서 프롬프트도 "모르면 반드시 빈 문자열"을 강하게 요구한다.
async function _groqSuggestCareerCompanies(text, entries) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const targetIdx = entries.filter((e) => !String(e.company || "").trim()).map((e) => e.idx);
  if (!targetIdx.length) return [];
  const system = `너는 한국어 이력서 원문을 읽고, 회사명이 비어있는 경력 항목의 회사명을 추정하는 도우미다.
아래 JSON의 entries는 이 지원자의 경력사항 전체를 이력서에 기재된 순서(최근 회사부터 과거 순) 그대로 담고 있다. 각 항목은 idx/period(재직기간)/duties(주요업무)와, 이미 확정된 값이 있으면 company(회사명)를 포함한다.
company가 이미 채워진 항목은 정규식/OCR로 이미 확정된 정답이니 절대 건드리지 말고, **오직 targetIdx 목록에 있는(=company가 빈 문자열인) 항목에 대해서만** 회사명을 추정해라.

**핵심 힌트 — entries의 순서를 앵커로 써라**: 이력서 원문 안에는 여러 회사명이 등장하지만, OCR/텍스트 추출 과정에서 표 레이아웃이 깨져 회사명이 실제로 속한 재직기간과 다른 위치로 밀려 보일 수 있다. 그래서 원문에서 그럴듯한 회사명을 찾았다고 바로 답하지 말고, 반드시 company가 이미 채워진 앞뒤 항목들의 위치(=시간 순서)를 기준으로, 그 사이 시간대에 맞는 회사명 후보를 원문에서 찾아 배정해라. 예를 들어 idx 2의 company가 "A"이고 idx 5의 company가 "B"로 이미 확정되어 있다면, idx 3·4(빈 항목)에 들어갈 회사명은 원문에서 A와 B "사이"에 등장하는 회사명이어야 한다 — A나 B와 같은 이름을 다시 쓰거나, A보다 앞(더 최근)이나 B보다 뒤(더 과거)에 나오는 회사명을 엉뚱하게 배정하지 마라.

**중요 — 발주처/고객사와 재직 회사를 혼동하지 마라**: 프리랜서·SI 경력이 많은 이력서에서는 업무내용(duties) 문장 자체에 "삼성전기 MES 구축", "한국선급 시스템 프로젝트", "GS칼텍스 파트너시스템 프로젝트" 처럼 그 프로젝트를 발주한 고객사 이름이 등장하는 경우가 매우 흔하다. 이런 문장 속 기업명은 지원자가 프로젝트를 수행해 준 대상(고객사)일 뿐, 지원자가 소속되어 급여를 받은 회사가 아니다. 재직 회사명은 보통 그 경력 항목의 재직기간 바로 옆이나 위쪽에 별도의 짧은 회사명 형태(예: "㈜", "주식회사", "…기술", "…정보", "…솔루션", 영문 약칭 등)로 독립적으로 등장한다. duties 문장 안에서 그럴듯한 기업명을 발견했다고 그것을 회사명으로 쓰지 말고, 반드시 원문 다른 위치에서 그 항목의 "재직 회사명" 자체가 독립적으로 언급된 경우에만 답하라.

원문에서 확실히 찾을 수 없거나 확신이 없으면 절대 추측해서 지어내지 말고 반드시 빈 문자열로 남겨라. 특히 위에서 설명한 고객사/발주처 이름이나, 순서상 맞지 않는 다른 항목의 회사명을 재활용하는 것은 틀린 답이니 하지 마라.
반드시 다음 JSON 스키마로만 응답해라(마크다운이나 설명 금지):
{"suggestions": [{"idx": 0, "company": "회사명 또는 빈 문자열"}]}
idx는 반드시 targetIdx 목록에 있는 값이어야 하고, targetIdx 개수만큼 정확히 응답해라. company가 이미 채워진 항목의 idx로는 응답하지 마라.`;
  const userContent = JSON.stringify({ resumeText: text.slice(0, 12000), entries, targetIdx });
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: userContent },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  return Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
}
app.post("/api/recruit/suggest-career-companies", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const { text, entries } = req.body || {};
    if (!text || typeof text !== "string" || text.trim().length < 20) {
      return res.json({ ok: false, message: "분석할 텍스트가 부족합니다." });
    }
    if (!Array.isArray(entries) || !entries.length) {
      return res.json({ ok: true, suggestions: [] });
    }
    if (text.length > AI_API_MAX_INPUT_CHARS || entries.length > 100) return res.status(413).json({ ok: false, code: "AI_INPUT_TOO_LARGE", message: "AI 분석 입력이 너무 큽니다." });
    let suggestions;
    try {
      suggestions = await _groqSuggestCareerCompanies(text, entries);
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 분석에 실패했습니다.") });
    }
    if (suggestions === null) return res.json({ ok: false, message: "AI 분석 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, suggestions });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function _groqSummarizePeople(kind, people) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const KIND_LABEL = { core: "핵심인재", low: "저성과자", block9: "9-Block 인재" };
  const label = KIND_LABEL[kind] || "인재";
  const system = `너는 한국어 인사(HR) 데이터를 분석하는 도우미다. 아래 ${label} 명단(JSON 배열, 각 항목은 이름/부서/KPI등급/역량등급/연도별 평가이력 등)을 보고, 각 인원별로 다음 JSON 스키마로만 응답해라. 마크다운이나 설명 없이 JSON 객체 하나만 출력해라.
{
  "summaries": [
    { "empId": "직원ID(입력값 그대로)", "name": "이름", "summary": "이 인원이 왜 이 명단에 해당하는지 평가 데이터 근거를 2~3문장으로 요약. 추측하지 말고 주어진 데이터만 근거로 작성" }
  ]
}`;
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify(people).slice(0, 12000) },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  return JSON.parse(content).summaries || [];
}
app.post("/api/hr/analyze-summary", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    const { kind, people } = req.body || {};
    if (!["core", "low", "block9"].includes(kind)) return res.status(400).json({ ok: false, message: "kind 값이 올바르지 않습니다." });
    if (!Array.isArray(people) || !people.length) return res.json({ ok: false, message: "분석할 인원 데이터가 없습니다." });
    if (people.length > 200 || JSON.stringify(people).length > AI_API_MAX_INPUT_CHARS * 2) return res.status(413).json({ ok: false, code: "AI_INPUT_TOO_LARGE", message: "AI 분석 입력이 너무 큽니다." });
    let summaries;
    try {
      summaries = await _groqSummarizePeople(kind, people);
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 분석에 실패했습니다.") });
    }
    if (!summaries) return res.json({ ok: false, message: "AI 분석 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, summaries });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function _groqDraftKpiGoal(jobRole, itemName) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const system = `너는 한국 기업의 인사(HR) KPI 목표 설정을 돕는 도우미다. 아래 직무에 해당하는 사람이 작성할 법한 KPI 목표 설정 초안을 작성해라. 마크다운이나 설명 없이 아래 JSON 스키마 객체 하나만 출력해라.
{
  "item": "KPI 항목명 (간결하게)",
  "goal": "당해년도 목표 (구체적, 측정 가능하게)",
  "strategy": "달성 전략 (2~3문장)",
  "evalCriteria": "평가 기준 (측정 방법/기준)"
}`;
  const userMsg = `직무: ${jobRole}${itemName ? `\nKPI 항목명(참고): ${itemName}` : ""}`;
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: userMsg },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  return JSON.parse(content);
}
async function _groqAnalyzeOrgData(kind, data) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const KIND_LABEL = { stats: "인사 통계(인원현황/입퇴사/근속/조직구성)", promotion: "승진 심사 현황" };
  const label = KIND_LABEL[kind] || "인사 데이터";
  const system = `너는 한국 기업의 인사(HR) 데이터를 분석하는 컨설턴트다. 아래 ${label} 데이터(JSON)를 보고 조직 운영상 문제가 될 수 있는 이슈를 찾아내고 대응 방안 초안을 제시해라. 데이터에 실제로 나타난 수치/패턴에 근거해서만 작성하고, 데이터에 없는 사실을 추측하거나 단정하지 마라. 이슈가 뚜렷하지 않으면 issues를 빈 배열로 둬라. 마크다운이나 설명 없이 아래 JSON 스키마 객체 하나만 출력해라.
{
  "overview": "전체 데이터에 대한 종합 분석 요약 (3~5문장)",
  "issues": [
    { "title": "이슈 제목 (간결하게)", "detail": "이슈 내용과 근거 데이터 (2~3문장)", "action": "대응 방안 초안 (2~3문장, 구체적 실행 방안)", "severity": "high|medium|low" }
  ]
}`;
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify(data).slice(0, 12000) },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const respData = await resp.json();
  const content = respData?.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  return { overview: parsed.overview || "", issues: Array.isArray(parsed.issues) ? parsed.issues : [] };
}
app.post("/api/hr/analyze-org", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    const { kind, data } = req.body || {};
    if (!["stats", "promotion"].includes(kind)) return res.status(400).json({ ok: false, message: "kind 값이 올바르지 않습니다." });
    if (!data) return res.json({ ok: false, message: "분석할 데이터가 없습니다." });
    if (JSON.stringify(data).length > AI_API_MAX_INPUT_CHARS * 2) return res.status(413).json({ ok: false, code: "AI_INPUT_TOO_LARGE", message: "AI 분석 입력이 너무 큽니다." });
    let analysis;
    try {
      analysis = await _groqAnalyzeOrgData(kind, data);
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 분석에 실패했습니다.") });
    }
    if (!analysis) return res.json({ ok: false, message: "AI 분석 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, ...analysis });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/hr/draft-kpi-goal", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director", "member"])) return;
    if (!_menuPermsAllow(["kpi", "kpi-results"], req.auth)) return res.status(403).json({ ok: false, code: "MENU_ACCESS_DENIED", message: "KPI 메뉴에 접근할 권한이 없습니다." });
    const { jobRole, itemName } = req.body || {};
    if (!jobRole || typeof jobRole !== "string") return res.status(400).json({ ok: false, message: "jobRole 값이 필요합니다." });
    let draft;
    try {
      draft = await _groqDraftKpiGoal(_boundedAiText(jobRole, 500), _boundedAiText(itemName, 500));
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 초안 생성에 실패했습니다.") });
    }
    if (!draft) return res.json({ ok: false, message: "AI 초안 생성 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, draft });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

async function _groqDraftEvalComment(stage, memberName, kpis) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const stageLabel = stage === "second" ? "2차(사업부장)" : "1차(팀장)";
  const system = `너는 한국 기업의 ${stageLabel} 인사평가 의견 작성을 돕는 도우미다. 아래 직원의 KPI 항목별 목표/실적/점수 데이터(JSON 배열)를 보고, 평가자가 작성할 법한 종합 평가 의견 초안을 작성해라. 주어진 데이터만 근거로 작성하고 추측하지 마라. 마크다운이나 설명 없이 아래 JSON 스키마 객체 하나만 출력해라.
{
  "comment": "종합 평가 의견 (4~6문장, 성과/역량/발전가능성/개선점을 포함)"
}`;
  const userMsg = `직원: ${memberName}\nKPI 데이터: ${JSON.stringify(kpis).slice(0, 8000)}`;
  const resp = await _groqFetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: userMsg },
      ],
    }),
  });
  if (!resp.ok) throw new Error("Groq API 오류 " + resp.status + ": " + (await resp.text()).slice(0, 300));
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  return JSON.parse(content).comment || "";
}
app.post("/api/hr/draft-eval-comment", aiApiLimiter, async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    const { stage, memberName, kpis } = req.body || {};
    if (!["first", "second"].includes(stage)) return res.status(400).json({ ok: false, message: "stage 값이 올바르지 않습니다." });
    if (!requirePage(req, res, stage === "second" ? "second-eval" : "first-eval")) return;
    if (!Array.isArray(kpis) || !kpis.length) return res.json({ ok: false, message: "평가할 KPI 데이터가 없습니다." });
    if (kpis.length > 100 || JSON.stringify(kpis).length > AI_API_MAX_INPUT_CHARS) return res.status(413).json({ ok: false, code: "AI_INPUT_TOO_LARGE", message: "AI 분석 입력이 너무 큽니다." });
    let comment;
    try {
      comment = await _groqDraftEvalComment(stage, _boundedAiText(memberName, 200), kpis.slice(0, 100));
    } catch (e) {
      return res.json({ ok: false, message: _safeErrMsg(e, "AI 초안 생성에 실패했습니다.") });
    }
    if (!comment) return res.json({ ok: false, message: "AI 초안 생성 기능이 설정되지 않았습니다(GROQ_API_KEY 필요)." });
    res.json({ ok: true, comment });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// The recruit routes below (candidates/:id, candidates/:id/status, interviews/:id,
// interviews/:id/cancel, interviews/:id/evaluation, interviews/:id/verdict) all used to do
// a plain `SELECT data ...` (no lock) → mutate the JS object → `UPDATE ... SET data = $2`
// in Postgres mode, with no protection against two requests targeting the same row at
// nearly the same time. Confirmed by concurrency testing: 10 interviewers submitting
// evaluations for the same interview nearly simultaneously left only the last commit's
// evaluation — the other 9 vanished silently (every request still got HTTP 200). JSON-file
// mode happened to be safe only because it mutates a shared in-memory object with no
// `await` in between (Node's single-threaded event loop can't interleave it), which is an
// accident of implementation, not a design guarantee — Postgres mode's real `await` between
// the SELECT and UPDATE is exactly the window where a second request's own SELECT..UPDATE
// can interleave and silently lose the first request's write.
// `SELECT ... FOR UPDATE` inside a transaction closes that window: a second request's
// SELECT for the same row blocks until the first request's transaction commits, then reads
// the already-merged data instead of a stale pre-commit snapshot.
class _RecruitRouteError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function _recruitAssertFresh(record, expectedUpdatedAt) {
  if (expectedUpdatedAt !== undefined && (record?.updatedAt || null) !== (expectedUpdatedAt || null)) {
    throw new _RecruitRouteError(409, "다른 사용자가 먼저 변경했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.");
  }
}
// companyId: recruit_candidates/recruit_interviews는 nullable 단순 company_id 컬럼이라
// (레거시 NULL 데이터 포함) 다른 회사 소유 id로는 아예 잠글 수 없도록 필터한다 — 회사가
// 다르면 부서 스코프 검사(mutate 콜백 안의 _recruitCanViewCandidate 등) 이전에 404.
async function _pgLockedUpdate(table, id, mutate, companyId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT data FROM ${table} WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL) FOR UPDATE`, [id, companyId || null]
    );
    if (!rows.length) throw new _RecruitRouteError(404, "레코드를 찾을 수 없습니다.");
    const data = await mutate(rows[0].data);
    // recruit_candidates/recruit_interviews의 id는 (jobs와 달리) 단일컬럼 PK라 서버가
    // 생성한 값만 쓰이고 클라이언트가 지정할 수 없어 현재는 회사간 id 충돌이 사실상
    // 불가능하지만, 위 SELECT와 동일하게 company_id로 UPDATE도 스코프해 이 함수가 잠근
    // 것과 실제로 쓰는 행이 항상 같은 행이도록 방어한다(jobs close 라우트에서 발견된
    // "SELECT는 스코프됐는데 UPDATE는 안 됨" 클래스의 버그 재발 방지).
    await client.query(`UPDATE ${table} SET data = $2, updated_at = NOW() WHERE id = $1 AND (company_id = $3 OR company_id IS NULL)`, [id, data, companyId || null]);
    await client.query("COMMIT");
    return data;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

app.post("/api/recruit/candidates", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const companyId = req.auth.companyId || null;
    const { jobId, name, email, phone, resume, memo, resumeSummary, strengths, weaknesses, finalEducation, careerHistory, lastSalary, desiredSalary, activities, careerGaps, source, user: createdBy } = req.body || {};
    if (!jobId || !name) return res.status(400).json({ ok: false, message: "채용공고, 지원자명은 필수입니다." });
    const job = await _recruitJobById(jobId, companyId);
    if (!job) return res.status(404).json({ ok: false, message: "채용공고를 찾을 수 없습니다." });
    if (!(await _recruitCanViewJob(job, req.auth.empId, req.auth.role, companyId))) {
      return res.status(403).json({ ok: false, message: "해당 채용공고에 지원자를 등록할 권한이 없습니다." });
    }
    if (job.status !== "open") return res.status(409).json({ ok: false, message: "마감된 채용공고에는 지원자를 등록할 수 없습니다." });
    const candidateId = `cand_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const candidate = {
      id: candidateId, jobId, name, email: email || "", phone: phone || "",
      status: job.stages[0], memo: memo || "", source: String(source || "").slice(0, 50),
      resumeSummary: resumeSummary || "", strengths: strengths || "", weaknesses: weaknesses || "",
      finalEducation: finalEducation || "", careerHistory: careerHistory || "", lastSalary: lastSalary || "", desiredSalary: desiredSalary || "", activities: activities || "", careerGaps: careerGaps || "",
      resume: resume && resume.fileName ? { fileName: resume.fileName, type: resume.type || "", data: resume.data || "" } : null,
      // employeeId: "최종합격" 지원자를 직원으로 전환하면(candidates/:id/convert) 채워진다 —
      // 중복 전환 방지(이미 전환된 지원자는 버튼이 비활성화됨)와 추적용 역참조.
      employeeId: null,
      evaluations: [], appliedAt: now, createdBy: createdBy || "unknown",
      createdAt: now, updatedAt: now,
    };
    if (USE_JSON_FILE) {
      _fileRecruit.candidates.push(candidate);
      _saveFileRecruit();
      return res.json({ ok: true, candidate: _recruitStripResume(candidate) });
    }
    await pool.query(
      "INSERT INTO recruit_candidates (id, job_id, data, company_id) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET data = $3, updated_at = NOW()",
      [candidateId, jobId, candidate, companyId]
    );
    res.json({ ok: true, candidate: _recruitStripResume(candidate) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/candidates/:id", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { name, email, phone, memo, resumeSummary, strengths, weaknesses, finalEducation, careerHistory, lastSalary, desiredSalary, activities, careerGaps, resume, source, expectedUpdatedAt } = req.body || {};
    const applyEdits = (candidate) => {
      _recruitAssertFresh(candidate, expectedUpdatedAt);
      if (name != null) candidate.name = name;
      if (email != null) candidate.email = email;
      if (phone != null) candidate.phone = phone;
      if (memo != null) candidate.memo = memo;
      if (source != null) candidate.source = String(source).slice(0, 50);
      if (resumeSummary != null) candidate.resumeSummary = resumeSummary;
      if (strengths != null) candidate.strengths = strengths;
      if (weaknesses != null) candidate.weaknesses = weaknesses;
      if (finalEducation != null) candidate.finalEducation = finalEducation;
      if (careerHistory != null) candidate.careerHistory = careerHistory;
      if (lastSalary != null) candidate.lastSalary = lastSalary;
      if (desiredSalary != null) candidate.desiredSalary = desiredSalary;
      if (activities != null) candidate.activities = activities;
      if (careerGaps != null) candidate.careerGaps = careerGaps;
      if (resume && resume.fileName) candidate.resume = { fileName: resume.fileName, type: resume.type || "", data: resume.data || "" };
      candidate.updatedAt = new Date().toISOString();
      return candidate;
    };
    if (USE_JSON_FILE) {
      const candidate = _fileRecruit.candidates.find(c => c.id === id);
      if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
      if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "수정 권한이 없습니다." });
      try { applyEdits(candidate); }
      catch (e) { if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, candidate, message: _safeErrMsg(e) }); throw e; }
      _saveFileRecruit();
      return res.json({ ok: true, candidate: _recruitStripResume(candidate) });
    }
    let candidate;
    try {
      // 락 진입 전에 권한 판정에 필요한 조회를 전부 끝낸다(_recruitBuildCache 주석 참고).
      const rc = await _recruitBuildCache(companyId, { employees: true, jobs: true, interviews: true });
      candidate = await _pgLockedUpdate("recruit_candidates", id, async (c) => {
        if (!(await _recruitCanViewCandidate(c, userId, role, companyId, rc))) throw new _RecruitRouteError(403, "수정 권한이 없습니다.");
        return applyEdits(c);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, candidate: _recruitStripResume(candidate) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/recruit/candidates/:id/resume", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let candidate;
    if (USE_JSON_FILE) {
      candidate = _fileRecruit.candidates.find(c => c.id === id);
    } else {
      const { rows } = await pool.query("SELECT data FROM recruit_candidates WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
      candidate = rows[0] ? rows[0].data : null;
    }
    if (!candidate || !candidate.resume) return res.status(404).json({ ok: false, message: "이력서를 찾을 수 없습니다." });
    if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "열람 권한이 없습니다." });
    res.json({ ok: true, resume: candidate.resume });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/candidates/:id/status", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { status, reason, expectedUpdatedAt } = req.body || {};
    if (!status) return res.status(400).json({ ok: false, message: "변경할 전형 단계는 필수입니다." });
    const RECRUIT_PASS_SCORE = 15;
    const checkReasonRequired = async (candidate, job, cache) => {
      const stages = job.stages || [];
      const curIdx = stages.indexOf(candidate.status);
      const newIdx = stages.indexOf(status);
      if (newIdx <= curIdx) return false;
      const interviews = await _recruitAllInterviews(companyId, cache);
      const evals = interviews.filter(iv => String(iv.candidateId) === String(candidate.id) && iv.status !== "canceled").flatMap(iv => iv.evaluations || []);
      if (!evals.length) return false;
      const avg = evals.reduce((s, e) => s + (e.totalScore || 0), 0) / evals.length;
      return avg < RECRUIT_PASS_SCORE;
    };
    if (USE_JSON_FILE) {
      const candidate = _fileRecruit.candidates.find(c => c.id === id);
      if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
      if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "수정 권한이 없습니다." });
      try { _recruitAssertFresh(candidate, expectedUpdatedAt); }
      catch (e) { return res.status(e.status).json({ ok: false, conflict: true, candidate, message: _safeErrMsg(e) }); }
      const job = await _recruitJobById(candidate.jobId, companyId);
      if (!job || !job.stages.includes(status)) return res.status(400).json({ ok: false, message: "해당 채용공고에 없는 전형 단계입니다." });
      if (await checkReasonRequired(candidate, job) && !String(reason || "").trim()) {
        return res.status(400).json({ ok: false, message: "통과 기준 미만 점수로 다음 단계 진행 시 사유를 입력해야 합니다." });
      }
      candidate.status = status;
      candidate.statusReason = reason || "";
      candidate.updatedAt = new Date().toISOString();
      _saveFileRecruit();
      return res.json({ ok: true, candidate });
    }
    let candidate;
    try {
      const rc = await _recruitBuildCache(companyId, { employees: true, jobs: true, interviews: true });
      candidate = await _pgLockedUpdate("recruit_candidates", id, async (c) => {
        _recruitAssertFresh(c, expectedUpdatedAt);
        if (!(await _recruitCanViewCandidate(c, userId, role, companyId, rc))) throw new _RecruitRouteError(403, "수정 권한이 없습니다.");
        const job = await _recruitJobById(c.jobId, companyId, rc);
        if (!job || !job.stages.includes(status)) throw new _RecruitRouteError(400, "해당 채용공고에 없는 전형 단계입니다.");
        if (await checkReasonRequired(c, job, rc) && !String(reason || "").trim()) {
          throw new _RecruitRouteError(400, "통과 기준 미만 점수로 다음 단계 진행 시 사유를 입력해야 합니다.");
        }
        c.status = status;
        c.statusReason = reason || "";
        c.updatedAt = new Date().toISOString();
        return c;
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, candidate });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 지원자→직원 전환(반자동) — admin이 기존 "신규 직원 등록" 폼(renderHRRegister/
// submitHRForm)을 지원자 데이터로 미리 채워 열고 검토 후 직접 제출하는 흐름의
// 마지막 단계. 직원 레코드 자체는 employees 전체상태 블롭(/save)에 이미 저장된
// 뒤 그 결과 id만 이 라우트로 넘어온다 — recruit_candidates는 전용 REST 테이블이라
// employees(블롭 동기화)와 저장 아키텍처가 완전히 달라, 두 쓰기를 한 트랜잭션으로
// 묶을 수 없다(두 번째 쓰기인 이 호출이 실패해도 이미 만들어진 직원 레코드를
// 되돌리지 않음 — 클라이언트가 "직원은 등록됐지만 지원자 상태 반영에 실패했다"는
// 것을 사번과 함께 안내해 관리자가 수동으로 확인할 수 있게 한다).
app.post("/api/recruit/candidates/:id/convert", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { employeeId } = req.body || {};
    if (!employeeId) return res.status(400).json({ ok: false, message: "employeeId는 필수입니다." });
    const emp = await _recruitEmpById(employeeId, companyId);
    if (!emp) return res.status(404).json({ ok: false, message: "해당 직원 레코드를 찾을 수 없습니다." });
    const applyConvert = (candidate) => {
      // employeeId 존재 여부를 먼저 확인한다 — 전환이 성공하면 status가 "최종합격"에서
      // "입사"로 바뀌므로, 순서를 바꾸면 재전환 시도가 이미 전환됐다는 구체적 안내 대신
      // "최종합격 상태만" 이라는 혼란스러운 메시지로 되돌아간다.
      if (candidate.employeeId) throw new _RecruitRouteError(409, "이미 직원으로 등록된 지원자입니다.");
      if (candidate.status !== "최종합격") throw new _RecruitRouteError(409, "최종합격 상태인 지원자만 직원으로 전환할 수 있습니다.");
      candidate.status = "입사";
      candidate.employeeId = String(employeeId);
      candidate.convertedAt = new Date().toISOString();
      candidate.updatedAt = new Date().toISOString();
      return candidate;
    };
    if (USE_JSON_FILE) {
      const candidate = _fileRecruit.candidates.find(c => c.id === id);
      if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
      if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "권한이 없습니다." });
      try { applyConvert(candidate); }
      catch (e) { if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, message: _safeErrMsg(e) }); throw e; }
      _saveFileRecruit();
      return res.json({ ok: true, candidate: _recruitStripResume(candidate) });
    }
    let candidate;
    try {
      // 락 진입 전에 권한 판정에 필요한 조회를 전부 끝낸다(_recruitBuildCache 주석 참고
      // — 락 안에서 추가 커넥션이 필요한 조회를 하면 부하 상황에서 자기교착 위험).
      const rc = await _recruitBuildCache(companyId, { employees: true, jobs: true, interviews: true });
      candidate = await _pgLockedUpdate("recruit_candidates", id, async (c) => {
        if (!(await _recruitCanViewCandidate(c, userId, role, companyId, rc))) throw new _RecruitRouteError(403, "권한이 없습니다.");
        return applyConvert(c);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, candidate: _recruitStripResume(candidate) });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── 메일 발송 설정 상태/테스트 (관리자 전용) ─────────────────────────────────────
// 설정(SMTP_HOST 등)은 환경변수로만 하며, 화면에는 비밀번호·계정 없이 요약만 보여준다.
app.get("/api/mail/status", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, mail: mailer.publicMailStatus() });
});
app.post("/api/mail/test", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const to = String((req.body || {}).to || "").trim();
    if (!mailer.isValidEmail(to)) return res.status(400).json({ ok: false, message: "받는 사람 이메일 형식이 올바르지 않습니다." });
    if (!mailer.getMailConfig().configured) return res.status(503).json({ ok: false, code: "MAIL_NOT_CONFIGURED", message: "메일 서버가 설정되지 않았습니다. 서버 환경변수(SMTP_HOST, SMTP_FROM 등)를 확인해주세요." });
    try {
      await mailer.sendMail({ to, subject: "[HR 시스템] 메일 발송 테스트", text: "이 메일은 HR 시스템의 메일 발송 설정 확인용입니다.\n수신하셨다면 설정이 정상입니다." });
    } catch (e) {
      console.error("[mail] 테스트 메일 발송 실패:", e && e.code ? e.code : "", e && e.message);
      return res.status(502).json({ ok: false, code: "MAIL_SEND_FAILED", message: "테스트 메일 발송에 실패했습니다. 메일 서버 설정을 확인해주세요." });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// 채용 합격/불합격 통보 — 이 앱에는 이메일(SMTP) 발송 기능이 전혀 없어(server.js
// 전체에 nodemailer/SMTP 참조 0건, 확인됨) 서버가 지원자에게 직접 메일을 보낼
// 방법이 없다. 대신 인사발령장(printHRLetter)·증명서(printCertificate)와 동일한
// "그 자리에서 인쇄 가능한 통보서를 생성 + 발급 이력을 서버에 남긴다" 패턴을
// 재사용 — 담당자가 통보서를 인쇄해 우편·수기 전달하거나, 내용을 복사해 별도
// 메일 클라이언트로 보내는 방식. 이력을 남기는 이유: 같은 지원자에게 통보서를
// 중복 발급했는지, 누가 언제 발급했는지 추적할 수 있어야 하기 때문.
// 선택 옵션 sendEmail:true — 서버에 저장된 지원자 이메일로 통보 메일을 실제로 발송한다
// (lib/mailer.js, SMTP 설정이 있을 때만). 수신 주소는 클라이언트가 보낸 값이 아니라
// 서버에 저장된 지원자 이메일만 쓰고, 발송 성공 시에만 이력에 emailedTo를 남긴다.
// 메일 발송(네트워크 I/O)은 행 잠금 트랜잭션 밖에서 먼저 끝낸다(풀 점유 방지).
async function _sendRecruitNoticeMail(candidate, result, message, companyId) {
  if (!mailer.getMailConfig().configured) throw httpError(503, "MAIL_NOT_CONFIGURED", "메일 서버가 설정되지 않아 이메일을 보낼 수 없습니다.");
  if (!mailer.isValidEmail(candidate.email)) throw httpError(400, "CANDIDATE_EMAIL_MISSING", "지원자의 이메일 주소가 없거나 형식이 올바르지 않습니다.");
  const job = await _recruitJobById(candidate.jobId, companyId);
  const jobTitle = String((job && job.title) || "채용").replace(/[\r\n]+/g, " ").slice(0, 80);
  const subject = `[채용 결과 안내] ${jobTitle} - ${result === "pass" ? "합격" : "불합격"}`;
  try {
    await mailer.sendMail({ to: candidate.email.trim(), subject, text: message });
  } catch (e) {
    console.error("[mail] 채용 통보 메일 발송 실패:", e && e.code ? e.code : "", e && e.message);
    throw httpError(502, "MAIL_SEND_FAILED", "이메일 발송에 실패했습니다. 메일 서버 설정을 확인한 뒤 다시 시도해주세요.");
  }
  return candidate.email.trim();
}
app.post("/api/recruit/candidates/:id/notice", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { result, message, sendEmail } = req.body || {};
    if (!["pass", "fail"].includes(result)) return res.status(400).json({ ok: false, message: "통보 결과는 pass 또는 fail이어야 합니다." });
    const noticeEntry = { result, message: String(message || "").slice(0, 2000), issuedBy: userId, issuedAt: new Date().toISOString() };
    if (sendEmail === true && !String(message || "").trim()) return res.status(400).json({ ok: false, message: "이메일로 보낼 통보 내용을 입력해주세요." });
    if (USE_JSON_FILE) {
      const candidate = _fileRecruit.candidates.find(c => c.id === id);
      if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
      if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "발급 권한이 없습니다." });
      if (sendEmail === true) noticeEntry.emailedTo = await _sendRecruitNoticeMail(candidate, result, noticeEntry.message, companyId);
      candidate.noticeHistory = [...(candidate.noticeHistory || []), noticeEntry].slice(-20);
      // 다른 모든 지원자 변경 지점(상태변경·수정 등)과 동일하게 updatedAt을 갱신해,
      // 결과통보 발급도 _recruitAssertFresh() 낙관적 동시성 검사의 대상이 되도록 한다
      // (그러지 않으면 결과통보가 그 지원자의 열려있는 다른 편집 화면의 "최신 상태"
      // 판단 밖에 남아, 발급 이력이 향후 리팩터에서 조용히 유실될 위험이 있다).
      candidate.updatedAt = noticeEntry.issuedAt;
      _saveFileRecruit();
      return res.json({ ok: true, candidate });
    }
    let candidate;
    try {
      if (sendEmail === true) {
        // 잠금 밖 사전 조회: 권한 확인 → 메일 발송 → (성공 시) 이력 저장.
        const { rows } = await pool.query(
          "SELECT data FROM recruit_candidates WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [id, companyId]
        );
        if (!rows[0]) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
        if (!(await _recruitCanViewCandidate(rows[0].data, userId, role, companyId))) return res.status(403).json({ ok: false, message: "발급 권한이 없습니다." });
        noticeEntry.emailedTo = await _sendRecruitNoticeMail(rows[0].data, result, noticeEntry.message, companyId);
      }
      candidate = await _pgLockedUpdate("recruit_candidates", id, async (c) => {
        if (!(await _recruitCanViewCandidate(c, userId, role, companyId))) throw new _RecruitRouteError(403, "발급 권한이 없습니다.");
        c.noticeHistory = [...(c.noticeHistory || []), noticeEntry].slice(-20);
        c.updatedAt = noticeEntry.issuedAt;
        return c;
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, candidate });
  } catch (e) { res.status(e && e.status ? e.status : 500).json({ ok: false, code: e && e.code, message: _safeErrMsg(e) }); }
});

// ── HR 알림 메일: 근로계약서 서명 요청 / 급여명세서 확정 안내 ──────────────────────
// 수신 주소는 항상 서버에 저장된 직원 이메일만 쓴다(클라이언트가 보낸 주소는 무시).
// 메일에는 금액·계약 본문 같은 민감 내용을 싣지 않고 "시스템에서 확인하라"는 안내만 보낸다
// (이메일은 전송 구간·보관 구간이 사내 시스템만큼 안전하지 않기 때문).
// 급여명세서 금액은 클라이언트가 계산하므로 서버가 내용을 보낼 수도 없다 — 서버는 저장된
// 확정(confirmed) 명세서가 실제로 있는 직원에게만 안내를 보낸다.
// 같은 대상에 대한 반복 클릭 스팸을 막으려고 대상별 1분 간격 제한을 둔다(인스턴스 메모리).
const _hrMailCooldown = new Map();
const HR_MAIL_COOLDOWN_MS = 60 * 1000;
const HR_MAIL_MAX_RECIPIENTS = 1000;
function _hrMailCooldownBlock(key) {
  const now = Date.now();
  for (const [k, t] of _hrMailCooldown) if (now - t > HR_MAIL_COOLDOWN_MS) _hrMailCooldown.delete(k);
  if (_hrMailCooldown.has(key)) throw httpError(429, "MAIL_COOLDOWN", "같은 안내 메일을 방금 보냈습니다. 1분 뒤에 다시 시도해주세요.");
  _hrMailCooldown.set(key, now);
}
function _hrMailRequireConfigured() {
  if (!mailer.getMailConfig().configured) throw httpError(503, "MAIL_NOT_CONFIGURED", "메일 서버가 설정되지 않아 이메일을 보낼 수 없습니다. 서버 환경변수(SMTP_HOST, SMTP_FROM 등)를 확인해주세요.");
}
function _hrMailOneLine(v, max) { return String(v == null ? "" : v).replace(/[\r\n]+/g, " ").trim().slice(0, max); }
function _hrMailLoginHint() {
  const base = String(process.env.APP_BASE_URL || "").trim();
  return /^https?:\/\/[^\s]+$/i.test(base) ? `\n접속 주소: ${base}` : "";
}
async function _sendHrNoticeMail(to, subject, text) {
  try { await mailer.sendMail({ to, subject, text }); return true; }
  catch (e) { console.error("[mail] HR 알림 메일 발송 실패:", e && e.code ? e.code : "", e && e.message); return false; }
}
app.post("/api/labor-contracts/:id/notify-email", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "labor-contracts")) return;
    _hrMailRequireConfigured();
    const companyId = req.auth.companyId || null;
    const data = await loadData(companyId);
    const contract = (data.laborContracts || []).find(c => String(c.id) === String(req.params.id));
    if (!contract) return res.status(404).json({ ok: false, message: "계약서를 찾을 수 없습니다." });
    if (contract.status !== "sent") return res.status(409).json({ ok: false, code: "CONTRACT_NOT_PENDING", message: "서명 대기 중인 계약서에만 안내 메일을 보낼 수 있습니다." });
    const emp = (data.employees || []).find(e => String(e.id) === String(contract.empId));
    if (!emp || emp.active === false) return res.status(409).json({ ok: false, code: "EMPLOYEE_INACTIVE", message: "대상 직원이 재직 중이 아닙니다." });
    if (!mailer.isValidEmail(emp.email)) return res.status(400).json({ ok: false, code: "EMPLOYEE_EMAIL_MISSING", message: "대상 직원의 이메일 주소가 없거나 형식이 올바르지 않습니다." });
    _hrMailCooldownBlock(`${companyId}:contract:${contract.id}`);
    const title = _hrMailOneLine(contract.title, 100);
    const ok = await _sendHrNoticeMail(String(emp.email).trim(), `[근로계약 서명 요청] ${title}`,
      `${_hrMailOneLine(emp.name, 50)}님,\n\n근로계약서 '${title}'이(가) 발송되었습니다.\nHR 시스템에 로그인하여 [내 근로계약] 메뉴에서 내용을 확인하고 서명(또는 거절)해 주세요.${_hrMailLoginHint()}\n\n※ 보안을 위해 계약 내용은 메일에 포함하지 않습니다.`);
    if (!ok) { _hrMailCooldown.delete(`${companyId}:contract:${contract.id}`); throw httpError(502, "MAIL_SEND_FAILED", "이메일 발송에 실패했습니다. 메일 서버 설정을 확인한 뒤 다시 시도해주세요."); }
    await addActivityLog({ userId: _authenticatedActorKey(req.auth), userName: _authenticatedDisplayName(req.auth), action: "labor_contract_mail_sent", target: "근로계약", detail: `${_hrMailOneLine(emp.name, 50)} / ${title}` }, companyId).catch(() => {});
    res.json({ ok: true, emailedTo: String(emp.email).trim() });
  } catch (e) { res.status(e && e.status ? e.status : 500).json({ ok: false, code: e && e.code, message: _safeErrMsg(e) }); }
});

app.post("/api/payroll/notify-email", async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!requirePage(req, res, "payroll-mgmt")) return;
    _hrMailRequireConfigured();
    const year = Number(req.body && req.body.year), month = Number(req.body && req.body.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12)
      return res.status(400).json({ ok: false, message: "귀속 연도와 월을 올바르게 지정해주세요." });
    const companyId = req.auth.companyId || null;
    const data = await loadData(companyId);
    const empById = new Map((data.employees || []).map(e => [String(e.id), e]));
    const confirmedIds = [...new Set((data.payslips || []).filter(p => p.confirmed === true && Number(p.year) === year && Number(p.month) === month).map(p => String(p.empId)))];
    if (!confirmedIds.length) return res.status(409).json({ ok: false, code: "NO_CONFIRMED_PAYSLIPS", message: `${year}년 ${month}월에 확정된 급여명세서가 없습니다. 먼저 명세서를 확정해주세요.` });
    if (confirmedIds.length > HR_MAIL_MAX_RECIPIENTS) return res.status(413).json({ ok: false, message: `한 번에 ${HR_MAIL_MAX_RECIPIENTS}명까지만 보낼 수 있습니다.` });
    _hrMailCooldownBlock(`${companyId}:payroll:${year}-${month}`);
    const result = { sent: 0, noEmail: 0, inactive: 0, failed: 0, total: confirmedIds.length };
    let consecutiveFailures = 0;
    for (const id of confirmedIds) {
      const emp = empById.get(id);
      if (!emp || emp.active === false) { result.inactive++; continue; }
      if (!mailer.isValidEmail(emp.email)) { result.noEmail++; continue; }
      if (consecutiveFailures >= 3) { result.failed++; continue; } // 메일 서버 장애로 보고 나머지는 시도하지 않는다
      const ok = await _sendHrNoticeMail(String(emp.email).trim(), `[급여명세서 확정 안내] ${year}년 ${month}월`,
        `${_hrMailOneLine(emp.name, 50)}님,\n\n${year}년 ${month}월 급여명세서가 확정되었습니다.\nHR 시스템에 로그인하여 [급여명세서] 메뉴에서 확인해 주세요.${_hrMailLoginHint()}\n\n※ 보안을 위해 급여 금액은 메일에 포함하지 않습니다.`);
      if (ok) { result.sent++; consecutiveFailures = 0; } else { result.failed++; consecutiveFailures++; }
    }
    if (result.sent === 0) _hrMailCooldown.delete(`${companyId}:payroll:${year}-${month}`);
    await addActivityLog({ userId: _authenticatedActorKey(req.auth), userName: _authenticatedDisplayName(req.auth), action: "payroll_mail_sent", target: "급여명세서", detail: `${year}-${month} 발송 ${result.sent}/${result.total}` }, companyId).catch(() => {});
    res.json({ ok: true, ...result });
  } catch (e) { res.status(e && e.status ? e.status : 500).json({ ok: false, code: e && e.code, message: _safeErrMsg(e) }); }
});

// ── 채용 관리: 면접 일정/평가 (1차·2차 구분, 면접관별 비공개 평가) ────────────────
const RECRUIT_SCORE_CATEGORIES = ["태도", "전문지식", "적극성", "의사소통능력", "조직적합성"];
const RECRUIT_SCORE_MIN = 1, RECRUIT_SCORE_MAX = 5;
// 면접 열람 권한: 관리자, 인사팀장, 면접 대상 채용공고를 볼 수 있는 등록자/담당자, 또는 본인이 면접관으로 지정된 경우
async function _recruitIsInterviewPrivileged(interview, userId, role, companyId, cache) {
  if (role === "admin") return true;
  const job = await _recruitJobById(interview.jobId, companyId, cache);
  if (job && await _recruitCanViewJob(job, userId, role, companyId, cache)) return true;
  return false;
}
function _recruitFilterInterviewForViewer(interview, userId, privileged) {
  if (privileged) return interview;
  return { ...interview, evaluations: (interview.evaluations || []).filter(e => String(e.interviewerId) === String(userId)) };
}
async function _recruitAllInterviews(companyId, cache) {
  if (cache && cache.interviews) return cache.interviews;
  if (USE_JSON_FILE) return _fileRecruit.interviews;
  const { rows } = await pool.query(
    "SELECT data FROM recruit_interviews WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY created_at DESC", [companyId || null]
  );
  return rows.map(r => r.data);
}
app.get("/api/recruit/interviews", async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    const { jobId, candidateId } = req.query;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let list = await _recruitAllInterviews(companyId);
    if (jobId) list = list.filter(i => String(i.jobId) === String(jobId));
    if (candidateId) list = list.filter(i => String(i.candidateId) === String(candidateId));
    const out = [];
    for (const interview of list) {
      const privileged = await _recruitIsInterviewPrivileged(interview, userId, role, companyId);
      const isInterviewer = (interview.interviewerIds || []).map(String).includes(String(userId));
      if (!privileged && !isInterviewer) continue;
      out.push(_recruitFilterInterviewForViewer(interview, userId, privileged));
    }
    res.json({ ok: true, interviews: out });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/interviews", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-eval")) return;
    const companyId = req.auth.companyId || null;
    const { jobId, candidateId, round, schedule, interviewerIds, location, leadInterviewerId } = req.body || {};
    if (!jobId || !candidateId || !round || !Array.isArray(interviewerIds) || !interviewerIds.length) {
      return res.status(400).json({ ok: false, message: "채용공고, 지원자, 면접 회차, 면접관은 필수입니다." });
    }
    // round는 전형 단계 인덱스로 쓰이므로(평가 시 stages[round] 비교) 음수/소수가 들어가면
    // 단계 판정이 어긋난다 — 서버가 값을 전혀 보지 않아 round:-5가 그대로 저장됐다.
    const roundNum = Number(round);
    if (!Number.isInteger(roundNum) || roundNum < 1 || roundNum > 20) {
      return res.status(400).json({ ok: false, message: "면접 회차는 1~20 사이의 정수여야 합니다." });
    }
    const job = await _recruitJobById(jobId, companyId);
    if (!job) return res.status(404).json({ ok: false, message: "채용공고를 찾을 수 없습니다." });
    if (!(await _recruitCanViewJob(job, req.auth.empId, req.auth.role, companyId))) {
      return res.status(403).json({ ok: false, message: "해당 채용공고에 면접을 등록할 권한이 없습니다." });
    }
    if (job.status !== "open") return res.status(409).json({ ok: false, message: "마감된 채용공고에는 면접을 등록할 수 없습니다." });
    const candidate = (await _recruitAllCandidates(companyId)).find(c => String(c.id) === String(candidateId));
    if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
    if (String(candidate.jobId) !== String(jobId)) return res.status(400).json({ ok: false, message: "지원자가 선택한 채용공고와 일치하지 않습니다." });
    if (!Array.isArray(job.stages) || roundNum >= job.stages.length) {
      return res.status(400).json({ ok: false, message: "채용공고의 전형 단계 범위를 벗어난 면접 회차입니다." });
    }
    const id = `iv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const normInterviewerIds = interviewerIds.map(String);
    const interview = {
      id, jobId, candidateId, round: roundNum, schedule: schedule || "", location: location || "",
      status: "scheduled", interviewerIds: normInterviewerIds,
      leadInterviewerId: (leadInterviewerId && normInterviewerIds.includes(String(leadInterviewerId))) ? String(leadInterviewerId) : "",
      finalVerdict: null, evaluations: [], createdAt: now, updatedAt: now,
    };
    if (USE_JSON_FILE) {
      _fileRecruit.interviews.push(interview);
      _saveFileRecruit();
      return res.json({ ok: true, interview });
    }
    await pool.query(
      "INSERT INTO recruit_interviews (id, job_id, candidate_id, data, company_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET data = $4, updated_at = NOW()",
      [id, jobId, candidateId, interview, companyId]
    );
    res.json({ ok: true, interview });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/interviews/:id", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-eval")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { round, schedule, interviewerIds, location, leadInterviewerId, expectedUpdatedAt } = req.body || {};
    const applyEdits = (interview) => {
      _recruitAssertFresh(interview, expectedUpdatedAt);
      if (round != null) interview.round = Number(round);
      if (schedule != null) interview.schedule = schedule;
      if (location != null) interview.location = location;
      if (Array.isArray(interviewerIds) && interviewerIds.length) interview.interviewerIds = interviewerIds.map(String);
      if (leadInterviewerId !== undefined) {
        interview.leadInterviewerId = (leadInterviewerId && interview.interviewerIds.includes(String(leadInterviewerId))) ? String(leadInterviewerId) : "";
      } else if (interview.leadInterviewerId && !interview.interviewerIds.includes(String(interview.leadInterviewerId))) {
        interview.leadInterviewerId = "";
      }
      interview.updatedAt = new Date().toISOString();
      return interview;
    };
    if (USE_JSON_FILE) {
      const interview = _fileRecruit.interviews.find(i => i.id === id);
      if (!interview) return res.status(404).json({ ok: false, message: "면접 일정을 찾을 수 없습니다." });
      if (!(await _recruitIsInterviewPrivileged(interview, userId, role, companyId))) return res.status(403).json({ ok: false, message: "수정 권한이 없습니다." });
      try { applyEdits(interview); }
      catch (e) { if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: true, interview, message: _safeErrMsg(e) }); throw e; }
      _saveFileRecruit();
      return res.json({ ok: true, interview });
    }
    let interview;
    try {
      const rc = await _recruitBuildCache(companyId, { employees: true, jobs: true });
      interview = await _pgLockedUpdate("recruit_interviews", id, async (iv) => {
        if (!(await _recruitIsInterviewPrivileged(iv, userId, role, companyId, rc))) throw new _RecruitRouteError(403, "수정 권한이 없습니다.");
        return applyEdits(iv);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, interview });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/interviews/:id/cancel", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-eval")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    const { reason, expectedUpdatedAt } = req.body || {};
    const applyCancel = (interview) => {
      _recruitAssertFresh(interview, expectedUpdatedAt);
      interview.status = "canceled";
      interview.cancelReason = reason || "";
      interview.canceledAt = new Date().toISOString();
      interview.updatedAt = interview.canceledAt;
      return interview;
    };
    if (USE_JSON_FILE) {
      const interview = _fileRecruit.interviews.find(i => i.id === id);
      if (!interview) return res.status(404).json({ ok: false, message: "면접 일정을 찾을 수 없습니다." });
      if (!(await _recruitIsInterviewPrivileged(interview, userId, role, companyId))) return res.status(403).json({ ok: false, message: "취소 권한이 없습니다." });
      try { applyCancel(interview); }
      catch (e) { if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: true, interview, message: _safeErrMsg(e) }); throw e; }
      _saveFileRecruit();
      return res.json({ ok: true, interview });
    }
    let interview;
    try {
      const rc = await _recruitBuildCache(companyId, { employees: true, jobs: true });
      interview = await _pgLockedUpdate("recruit_interviews", id, async (iv) => {
        if (!(await _recruitIsInterviewPrivileged(iv, userId, role, companyId, rc))) throw new _RecruitRouteError(403, "취소 권한이 없습니다.");
        return applyCancel(iv);
      }, companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, interview });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/interviews/:id/evaluation", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "recruit-eval")) return;
  try {
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { interviewerId, scores, comment } = req.body || {};
    const { role, empId: authUserId } = req.auth;
    if (!interviewerId || !scores || typeof scores !== "object") {
      return res.status(400).json({ ok: false, message: "면접관, 평가 점수는 필수입니다." });
    }
    // 화면 폼은 1~5 셀렉트라 정상 경로로는 벗어날 수 없지만, 서버는 값 범위를 전혀 보지 않아
    // API 직접 호출로 9999/-500 같은 값이 그대로 저장됐다(총점 9511). 이 총점은 다중 심사위원
    // 편차 경고(_ivScoreSpread, 8점 기준)와 전형 단계 통과 기준(RECRUIT_PASS_SCORE) 판정에
    // 그대로 쓰이므로, 오염되면 채용 의사결정 자체가 왜곡된다.
    const _badScore = RECRUIT_SCORE_CATEGORIES.find(k => {
      if (scores[k] === undefined || scores[k] === null || scores[k] === "") return false;
      const n = Number(scores[k]);
      return !Number.isFinite(n) || n < RECRUIT_SCORE_MIN || n > RECRUIT_SCORE_MAX;
    });
    if (_badScore) {
      return res.status(400).json({ ok: false, message: `평가 점수는 ${RECRUIT_SCORE_MIN}~${RECRUIT_SCORE_MAX} 사이여야 합니다(${_badScore}).` });
    }
    const _unknownKey = Object.keys(scores).find(k => !RECRUIT_SCORE_CATEGORIES.includes(k));
    if (_unknownKey) {
      return res.status(400).json({ ok: false, message: `평가 항목이 올바르지 않습니다: ${_unknownKey}` });
    }
    // 각 면접관의 평가는 evaluations 배열 안 자기 interviewerId 항목만 upsert하는
    // 구조라, 여러 면접관이 거의 동시에 제출하면(락 없는 SELECT→mutate→UPDATE) 나중에
    // commit된 한 명의 평가만 남고 나머지는 조용히 사라졌다(실측: 10명 동시 제출 시
    // 1명만 생존) — interview row를 _pgLockedUpdate로 잠가 순번대로 처리한다.
    const applyEvaluation = async (interview, rc) => {
      if (role !== "admin" && !interview.interviewerIds.map(String).includes(String(interviewerId))) {
        throw new _RecruitRouteError(403, "지정된 면접관만 평가를 입력할 수 있습니다.");
      }
      // interviewerId는 "누구의 평가로 기록할지"를 정하는 값이라 role만 검증해서는
      // 다른 지정 면접관 행세로 남의 평가를 덮어쓸 수 있었다 — 본인 명의로만 입력 가능해야 한다.
      if (role !== "admin" && String(interviewerId) !== String(authUserId)) {
        throw new _RecruitRouteError(403, "본인 명의로만 평가를 입력할 수 있습니다.");
      }
      const candidate = rc && rc.candidates
        ? rc.candidates.find(c => String(c.id) === String(interview.candidateId))
        : (USE_JSON_FILE
          ? _fileRecruit.candidates.find(c => c.id === interview.candidateId)
          : (await pool.query("SELECT data FROM recruit_candidates WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [interview.candidateId, companyId])).rows[0]?.data);
      const job = candidate ? await _recruitJobById(candidate.jobId, companyId, rc) : null;
      if (candidate && job) {
        const stages = (job.stages && job.stages.length) ? job.stages : [];
        const statusIdx = stages.indexOf(candidate.status);
        const roundStageIdx = Math.min(interview.round, stages.length - 1);
        if (statusIdx >= 0 && statusIdx > roundStageIdx) {
          throw new _RecruitRouteError(400, "전형 단계가 진행되어 평가를 수정할 수 없습니다.");
        }
      }
      const totalScore = RECRUIT_SCORE_CATEGORIES.reduce((s, k) => s + (Number(scores[k]) || 0), 0);
      const evaluation = { interviewerId: String(interviewerId), scores, totalScore, comment: comment || "", updatedAt: new Date().toISOString() };
      const idx = (interview.evaluations || []).findIndex(e => String(e.interviewerId) === String(interviewerId));
      if (idx >= 0) interview.evaluations[idx] = evaluation; else (interview.evaluations || (interview.evaluations = [])).push(evaluation);
      interview.updatedAt = new Date().toISOString();
      return interview;
    };
    if (USE_JSON_FILE) {
      const interview = _fileRecruit.interviews.find(i => i.id === id);
      if (!interview) return res.status(404).json({ ok: false, message: "면접 일정을 찾을 수 없습니다." });
      try {
        await applyEvaluation(interview);
      } catch (e) {
        if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, message: _safeErrMsg(e) });
        throw e;
      }
      _saveFileRecruit();
      return res.json({ ok: true, interview });
    }
    let interview;
    try {
      const rc = await _recruitBuildCache(companyId, { jobs: true, candidates: true });
      interview = await _pgLockedUpdate("recruit_interviews", id, (iv) => applyEvaluation(iv, rc), companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, interview });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

const RECRUIT_VERDICTS = ["pass", "hold", "fail"];
app.post("/api/recruit/interviews/:id/verdict", async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (!requirePage(req, res, "recruit-eval")) return;
  try {
    const id = req.params.id;
    const companyId = req.auth.companyId || null;
    const { verdict, comment, expectedUpdatedAt } = req.body || {};
    const { role, empId: userId } = req.auth;
    if (!RECRUIT_VERDICTS.includes(verdict)) {
      return res.status(400).json({ ok: false, message: "판정 값이 올바르지 않습니다." });
    }
    const applyVerdict = (interview) => {
      if (expectedUpdatedAt !== undefined && (interview.updatedAt || null) !== (expectedUpdatedAt || null)) {
        throw new _RecruitRouteError(409, "다른 사용자가 먼저 면접 정보를 변경했습니다. 최신 내용을 불러온 뒤 다시 시도하세요.");
      }
      if (interview.status === "canceled") {
        throw new _RecruitRouteError(409, "취소된 면접에는 최종 판정을 입력할 수 없습니다.");
      }
      if (!interview.leadInterviewerId) {
        throw new _RecruitRouteError(400, "심사위원장이 지정되지 않아 최종 판정을 입력할 수 없습니다.");
      }
      if (role !== "admin" && String(userId) !== String(interview.leadInterviewerId)) {
        throw new _RecruitRouteError(403, "지정된 심사위원장만 최종 판정을 입력할 수 있습니다.");
      }
      interview.finalVerdict = { verdict, comment: comment || "", decidedBy: String(userId), decidedAt: new Date().toISOString() };
      interview.updatedAt = new Date().toISOString();
      return interview;
    };
    if (USE_JSON_FILE) {
      const interview = _fileRecruit.interviews.find(i => i.id === id);
      if (!interview) return res.status(404).json({ ok: false, message: "면접 일정을 찾을 수 없습니다." });
      try {
        applyVerdict(interview);
      } catch (e) {
        if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, interview, message: _safeErrMsg(e) });
        throw e;
      }
      _saveFileRecruit();
      return res.json({ ok: true, interview });
    }
    let interview;
    try {
      interview = await _pgLockedUpdate("recruit_interviews", id, async (iv) => applyVerdict(iv), companyId);
    } catch (e) {
      if (e instanceof _RecruitRouteError) return res.status(e.status).json({ ok: false, conflict: e.status === 409, message: _safeErrMsg(e) });
      throw e;
    }
    res.json({ ok: true, interview });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.post("/api/recruit/candidates/:id/delete", async (req, res) => {
  try {
    if (!requireRole(req, res, ["admin", "leader", "director"])) return;
    if (!requirePage(req, res, "recruit-candidates")) return;
    const id = req.params.id;
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    if (USE_JSON_FILE) {
      const candidate = _fileRecruit.candidates.find(c => c.id === id);
      if (!candidate) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
      if (!(await _recruitCanViewCandidate(candidate, userId, role, companyId))) return res.status(403).json({ ok: false, message: "삭제 권한이 없습니다." });
      _fileRecruit.candidates = _fileRecruit.candidates.filter(c => c.id !== id);
      _saveFileRecruit();
      return res.json({ ok: true });
    }
    const { rows } = await pool.query("SELECT data FROM recruit_candidates WHERE id = $1 AND is_deleted = FALSE AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    if (!rows.length) return res.status(404).json({ ok: false, message: "지원자를 찾을 수 없습니다." });
    if (!(await _recruitCanViewCandidate(rows[0].data, userId, role, companyId))) return res.status(403).json({ ok: false, message: "삭제 권한이 없습니다." });
    await pool.query("UPDATE recruit_candidates SET is_deleted = TRUE WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)", [id, companyId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

app.get("/api/recruit/dashboard", async (req, res) => {
  if (!requireAuth(req, res)) return;
  // "채용 현황 대시보드"(recruit-dashboard) 자기 자신만 쓰는 집계 API — 다른 화면과 공유되지 않는다.
  if (!requirePage(req, res, "recruit-dashboard")) return;
  try {
    const { role, empId: userId } = req.auth;
    const companyId = req.auth.companyId || null;
    let jobs, candidates, interviews;
    if (USE_JSON_FILE) {
      jobs = _fileRecruit.jobs;
      candidates = _fileRecruit.candidates;
      interviews = _fileRecruit.interviews;
    } else {
      const jobRows = await pool.query("SELECT data FROM recruit_jobs WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL) ORDER BY created_at DESC", [companyId]);
      jobs = jobRows.rows.map(r => r.data);
      const candRows = await pool.query("SELECT data FROM recruit_candidates WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId]);
      candidates = candRows.rows.map(r => r.data);
      const intRows = await pool.query("SELECT data FROM recruit_interviews WHERE is_deleted = FALSE AND (company_id = $1 OR company_id IS NULL)", [companyId]);
      interviews = intRows.rows.map(r => r.data);
    }
    // /api/recruit/jobs·/candidates는 이미 _recruitCanViewJob으로 부서 스코프를 거는데
    // 이 대시보드는 그 필터가 없어, 무관 부서 리더가 GET으로는 원래 안 보이던 공고의 id를
    // 여기서 알아낸 뒤 그 id로 지원자 상세(이름/이메일/휴대폰)까지 열람할 수 있었다(실측
    // 확인, jobs 쓰기라우트 스코프 누락과 결합해 end-to-end로 재현됨). 동일한 필터 적용.
    if (userId && role && role !== "admin") {
      const filtered = [];
      for (const job of jobs) { if (await _recruitCanViewJob(job, userId, role, companyId)) filtered.push(job); }
      jobs = filtered;
    }
    const stats = jobs.map(job => {
      const jobCandidates = candidates.filter(c => String(c.jobId) === String(job.id));
      const stageStats = job.stages.map(stage => {
        const inStage = jobCandidates.filter(c => c.status === stage);
        const scores = inStage.flatMap(c => (interviews || [])
          .filter(iv => String(iv.candidateId) === String(c.id))
          .flatMap(iv => (iv.evaluations || []).map(e => e.totalScore))
          .filter(n => n != null));
        const avgScore = scores.length ? _round2(scores.reduce((s, n) => s + n, 0) / scores.length) : null;
        return { stage, count: inStage.length, avgScore };
      });
      return { jobId: job.id, title: job.title, status: job.status, totalCandidates: jobCandidates.length, stages: stageStats };
    });
    // 소스추적(지원 경로)별 집계 — 위에서 이미 부서 스코프로 걸러진 jobs에 속한
    // 지원자만 대상으로 한다(회사 전체가 아니라, 위 스코프 필터와 동일한 경계 유지).
    const visibleJobIds = new Set(jobs.map(j => String(j.id)));
    const visibleCandidates = candidates.filter(c => visibleJobIds.has(String(c.jobId)));
    const sourceCounts = {};
    for (const c of visibleCandidates) {
      const src = c.source || "미입력";
      sourceCounts[src] = (sourceCounts[src] || 0) + 1;
    }
    const bySource = Object.entries(sourceCounts).map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count);
    res.json({ ok: true, stats, bySource });
  } catch (e) { res.status(500).json({ ok: false, message: _safeErrMsg(e) }); }
});

// ── Reset All Data ────────────────────────────────────────────────────────────
// 전체 데이터 삭제라는 파괴적 동작을 비밀번호 검증만으로 허용하는데 rate limit이 없어
// 무제한 비밀번호 추측이 가능했다(실측 확인) — /login과 동일한 loginLimiter 적용.
// Postgres/SaaS 모드: verifyCredentials가 이제 회사 스코프라 이 라우트도 companyId가
// 필요하다(이미 로그인된 세션의 토큰에서 우선 가져오고, 없으면 body의 companyCode로
// 보조 — /api/auth/2fa/generate-secret과 동일한 패턴). 삭제 자체도 반드시 그 회사의
// employees/kpi_entries만 지우도록 company_id로 필터한다 — 예전에는 회사 구분이 없어
// "전체 데이터 삭제"가 정말 DB 전체(모든 회사)를 지웠는데, 멀티테넌트에서 그대로 두면
// 한 회사의 admin이 자기 비밀번호만으로 다른 모든 회사의 데이터까지 지울 수 있는 셈이라
// 반드시 회사 범위로 좁혀야 한다. annual_snapshots는 company_id 컬럼을 갖고 있지만
// (schema.sql 참고), "전체 초기화"는 현재 진행중인 업무 데이터를 지우는 기능이지 이미
// 확정된 연도별 아카이브까지 지우는 기능이 아니므로 의도적으로 건드리지 않는다 — 예전
// 동작과 달리 이제 reset-all은 스냅샷을 지우지 않는다.
app.post("/api/reset-all", loginLimiter, async (req, res) => {
  res.locals.loginOk = false;
  try {
    const { loginId, pw, companyCode } = req.body || {};
    const companyId = USE_JSON_FILE ? null : (req.auth?.companyId || await _resolveCompanyId(companyCode));
    const admin = await verifyCredentials(companyId, loginId, pw);
    if (!admin || admin.role !== "admin")
      return res.status(403).json({ ok: false, message: "관리자 인증이 필요합니다." });
    res.locals.loginOk = true;
    if (USE_JSON_FILE) {
      _fileStore = { employees: [], kpiEntries: [] };
      _fileSnapshots = {};
      _fileHistory = { employees: [], kpi: [] };
      _setVersion(null, 0);
      await persistData(_fileStore);
      const snapFile = JSON_FILE.replace(/\.json$/, "-snapshots.json");
      await fs.promises.writeFile(snapFile, JSON.stringify({}, null, 2), "utf8");
      const histFile = JSON_FILE.replace(/\.json$/, "-history.json");
      await fs.promises.writeFile(histFile, JSON.stringify({ employees: [], kpi: [] }, null, 2), "utf8");
    } else {
      // "전체 초기화"가 employees/kpi_entries(및 이력)만 지우고 app_collections/
      // app_singletons(approvalDocs·attendanceRecords·settings·orgDB 등 GENERIC_LIST_FIELDS/
      // SINGLETON_FIELDS 전체, lib/collections.js 참고)는 그대로 남겨두고 있었다
      // (2026-08-19 외부 감사 P1). JSON 파일 모드는 `_fileStore = {employees:[],
      // kpiEntries:[]}`로 이 필드들이 전부 같은 객체의 속성이라 자연스럽게 함께 비워지는데,
      // Postgres 모드는 이 필드들이 별도 테이블에 있어 빠져 있었던 것 — 초기화 직후에도
      // 이전 결재문서·근태기록 등이 서버에 그대로 남아 있다가 다음 조회 시 되살아나는
      // 것처럼 보였다. accounting/ERP/PMS/채용/budget_store는 이 버튼의 기존 범위 밖(JSON
      // 파일 모드도 별도 파일이라 건드리지 않음)이라 그대로 유지한다. 여러 테이블에 걸친
      // 파괴적 삭제라 중간 실패 시 절반만 지워진 상태로 남지 않도록 트랜잭션으로 묶는다.
      await _withSaveLock(() => _withDistributedSaveLock(companyId, async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("DELETE FROM kpi_history WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM employee_history WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM kpi_entries WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM employees WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM app_collections WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM app_singletons WHERE company_id = $1", [companyId]);
          await client.query("DELETE FROM app_meta WHERE key = $1", [`data_version:${_scopeKey(companyId)}`]);
          await client.query("COMMIT");
          // DB commit이 성공한 뒤에만 프로세스 캐시를 초기화한다. rollback 뒤 메모리만
          // 0이 되거나, 동시 /save가 reset 직후 데이터를 되살리는 일을 막는다.
          _setVersion(companyId, 0);
        } catch (e) {
          try { await client.query("ROLLBACK"); } catch {}
          throw e;
        } finally {
          client.release();
        }
      }));
    }
    console.log(`[Reset] Company data cleared (companyId=${companyId || "(json-file/global)"})`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, message: _safeErrMsg(e) });
  }
});

// ── Fallback SPA ──────────────────────────────────────────────────────────────
if (process.env.NODE_ENV === "test") {
  app.get("/__test__/async-route-error", async () => { throw new Error("TEST_ASYNC_ROUTE_ERROR"); });
}
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.use((err, req, res, next) => {
  console.error(`[request-error] ${req.method} ${req.path}:`, err);
  if (res.headersSent) return next(err);
  res.status(Number(err?.status) >= 400 && Number(err?.status) < 500 ? Number(err.status) : 500)
    .json({ ok: false, code: err?.code && Number(err?.status) < 500 ? err.code : "INTERNAL_ERROR",
      message: Number(err?.status) >= 400 && Number(err?.status) < 500 ? String(err.message || "요청 오류") : "요청을 처리하지 못했습니다." });
});

// ── Local IP helper ───────────────────────────────────────────────────────────
function getLocalIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const iface of Object.values(nets)) {
    for (const addr of iface) {
      if (addr.family === "IPv4" && !addr.internal) ips.push(addr.address);
    }
  }
  return ips;
}

// ── Start ─────────────────────────────────────────────────────────────────────
initDB()
  .then(() => {
    const server = app.listen(PORT, "0.0.0.0", () => {
      const localIPs = getLocalIPs();
      console.log("\n╔══════════════════════════════════════════════╗");
      console.log("║      HR 인사평가 시스템 서버 시작됨          ║");
      console.log("╠══════════════════════════════════════════════╣");
      console.log(`║  저장 방식: ${USE_JSON_FILE ? "JSON 파일 (오프라인)" : "PostgreSQL (DB)  "}      ║`);
      // 버전은 이제 회사별로 분리돼 있어(멀티테넌트) 배너에는 단일 스칼라 대신 추적 중인
      // 스코프(회사) 수를 보여준다. JSON 파일 모드는 여전히 하나의 전역 버전뿐이다.
      const versionLabel = USE_JSON_FILE ? String(_getVersion(null)) : `회사 ${_versionState.size}개 추적 중`;
      console.log(`║  데이터 버전: ${versionLabel.padEnd(31)}║`);
      console.log("╠══════════════════════════════════════════════╣");
      console.log(`║  이 PC에서 접속:                             ║`);
      console.log(`║    http://localhost:${PORT}                     ║`);
      if (localIPs.length) {
        console.log(`║                                              ║`);
        console.log(`║  같은 네트워크(Wi-Fi)의 다른 기기에서 접속: ║`);
        localIPs.forEach(ip => {
          const url = `http://${ip}:${PORT}`.padEnd(44);
          console.log(`║    ${url}║`);
        });
      }
      console.log("╚══════════════════════════════════════════════╝\n");
      if (USE_JSON_FILE) {
        console.log(`[저장 파일] ${JSON_FILE}`);
        console.log("[안내] 서버를 종료해도 데이터는 파일에 보존됩니다.\n");
      }
      // PostgreSQL 모드에서는 budget_store 테이블을 사용해 BUDGET_DATA_FILE이 무시된다.
      // JSON 파일 모드에서만 별도 예산 파일 경로가 영속 디스크를 가리키는지 경고한다.
      if (USE_JSON_FILE && !process.env.BUDGET_DATA_FILE) {
        console.log("⚠️  [경고] BUDGET_DATA_FILE 환경변수가 설정되지 않았습니다 — 사업계획/예산 데이터(budget-data.json)가 영속 디스크가 아닌 앱 소스 경로에 저장되어, 코드 재배포(재빌드)마다 초기화됩니다.");
        console.log("    render.yaml의 envVars에 BUDGET_DATA_FILE=<DATA_FILE과 동일한 영속 디스크 경로>/budget-data.json 을 추가하세요.\n");
      }
    });
    // 웹훅 발송 대기함 워커: 실패·미전송 알림을 주기적으로 재시도한다(서버 재시작 후에도 이어짐).
    setInterval(() => { _processWebhookOutbox().catch(() => {}); }, WEBHOOK_OUTBOX_POLL_MS).unref();
    // 예약발령 워커: 발령일이 도래한 예약 인사발령을 접속자 없이도 반영한다.
    setTimeout(() => { _runHrScheduler().catch(() => {}); }, 5000).unref();
    setInterval(() => { _runHrScheduler().catch(() => {}); }, HR_SCHEDULER_POLL_MS).unref();
    setInterval(() => { _runLeavePromotionNotices().catch(() => {}); }, HR_SCHEDULER_POLL_MS).unref();
    server.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        console.error(`\n[오류] 포트 ${PORT}가 이미 사용 중입니다.`);
        console.error(`다른 포트를 사용하려면: PORT=3001 node server.js\n`);
      } else {
        console.error("[오류]", err.message);
      }
      process.exit(1);
    });
  })
  .catch((err) => {
    console.error("[치명적 오류] 서버 초기화 실패:", err.message);
    process.exit(1);
  });
