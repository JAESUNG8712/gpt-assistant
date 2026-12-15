"use strict";
// 이메일 인증 코드(로그인 2차 인증) 저장소.
//
// 역할: 비밀번호가 맞은 직원에게 6자리 코드를 메일로 보내고, 그 코드를 확인할 때까지
// 짧은 수명의 "도전(challenge)"을 기억한다. 코드 원문은 저장하지 않고 HMAC 값만 둔다.
// 도전은 발급받은 직원(회사+직원 id) 범위에서만 유효하다 — 다른 직원의 challengeId를
// 알아도 확인할 수 없다.
//
// 주의: 메모리에만 보관한다(프로세스 재시작 시 모두 사라진다). 단일 인스턴스 운영을
// 전제로 하며, 다중 인스턴스로 확장하면 공유 저장소로 옮겨야 한다.
const crypto = require("node:crypto");

const CODE_TTL_MS = 5 * 60 * 1000;      // 코드 유효 시간 5분
const MAX_ATTEMPTS = 5;                  // 한 도전당 틀린 입력 허용 횟수
const RESEND_COOLDOWN_MS = 60 * 1000;    // 같은 직원에게 재발송까지 최소 간격
const MAX_CHALLENGES = 5000;             // 메모리 상한(넘으면 만료분부터 정리)

function createEmailOtpStore({
  secret,
  now = () => Date.now(),
  ttlMs = CODE_TTL_MS,
  maxAttempts = MAX_ATTEMPTS,
  cooldownMs = RESEND_COOLDOWN_MS,
} = {}) {
  if (!secret) throw new Error("createEmailOtpStore: secret이 필요합니다.");
  const byId = new Map();               // challengeId -> { scope, digest, expiresAt, attempts }
  const lastIssuedByScope = new Map();  // scope -> 마지막 발급 시각

  const scopeKey = scope => `${scope.companyId || ""}|${String(scope.empId)}`;
  const mac = (challengeId, code) =>
    crypto.createHmac("sha256", secret).update(`${challengeId}\n${code}`).digest();

  function sweep(t) {
    for (const [id, rec] of byId) if (rec.expiresAt <= t) byId.delete(id);
    for (const [key, ts] of lastIssuedByScope) if (t - ts >= cooldownMs) lastIssuedByScope.delete(key);
  }

  // 새 코드를 발급한다. 같은 직원에게 쿨다운 안에 다시 발급하면 EMAIL_OTP_COOLDOWN을 던진다.
  function issue(scope) {
    const t = now();
    if (byId.size >= MAX_CHALLENGES) sweep(t);
    const key = scopeKey(scope);
    const last = lastIssuedByScope.get(key);
    if (last !== undefined && t - last < cooldownMs) {
      const err = new Error("인증 코드는 잠시 후 다시 받을 수 있습니다.");
      err.code = "EMAIL_OTP_COOLDOWN";
      err.retryAfterMs = cooldownMs - (t - last);
      throw err;
    }
    const challengeId = crypto.randomBytes(24).toString("base64url");
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    byId.set(challengeId, { scope: key, digest: mac(challengeId, code), expiresAt: t + ttlMs, attempts: 0 });
    lastIssuedByScope.set(key, t);
    return { challengeId, code, expiresAt: t + ttlMs };
  }

  // 코드를 확인한다. 성공하면 도전을 지워 한 번만 쓰이게 한다.
  // 결과: { ok:true } | { ok:false, reason:"NOT_FOUND"|"EXPIRED"|"ATTEMPTS_EXCEEDED"|"INVALID", attemptsLeft? }
  function verify(challengeId, scope, code) {
    const t = now();
    const id = String(challengeId || "");
    const rec = byId.get(id);
    if (!rec || rec.scope !== scopeKey(scope)) return { ok: false, reason: "NOT_FOUND" };
    if (rec.expiresAt <= t) { byId.delete(id); return { ok: false, reason: "EXPIRED" }; }
    if (rec.attempts >= maxAttempts) { byId.delete(id); return { ok: false, reason: "ATTEMPTS_EXCEEDED" }; }
    const given = mac(id, String(code || "").trim());
    if (crypto.timingSafeEqual(given, rec.digest)) { byId.delete(id); return { ok: true }; }
    rec.attempts += 1;
    if (rec.attempts >= maxAttempts) { byId.delete(id); return { ok: false, reason: "ATTEMPTS_EXCEEDED" }; }
    return { ok: false, reason: "INVALID", attemptsLeft: maxAttempts - rec.attempts };
  }

  // 메일 발송이 실패했을 때 방금 발급한 도전을 지운다(받지 못한 코드가 유효하게 남지 않도록).
  function cancel(challengeId) {
    const id = String(challengeId || "");
    const rec = byId.get(id);
    if (rec) {
      byId.delete(id);
      lastIssuedByScope.delete(rec.scope);
    }
  }

  return { issue, verify, cancel, size: () => byId.size };
}

// 표시용 이메일 마스킹: "minsu.kim@company.test" -> "mi******@company.test"
function maskEmail(email) {
  const s = String(email || "");
  const at = s.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = s.slice(0, at);
  const keep = Math.min(2, Math.max(1, local.length - 4));
  return `${local.slice(0, keep)}${"*".repeat(Math.max(3, local.length - keep))}${s.slice(at)}`;
}

module.exports = { createEmailOtpStore, maskEmail, CODE_TTL_MS, MAX_ATTEMPTS, RESEND_COOLDOWN_MS };
