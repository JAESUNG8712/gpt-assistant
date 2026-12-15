"use strict";
// lib/email-otp.js 단위 테스트: 만료·시도 제한·재발송 쿨다운·범위(직원) 분리·메일 실패 취소·마스킹.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEmailOtpStore, maskEmail, CODE_TTL_MS, MAX_ATTEMPTS, RESEND_COOLDOWN_MS } = require("../lib/email-otp");

function clockStore(opts = {}) {
  let t = 1_000_000;
  const store = createEmailOtpStore({ secret: "unit-test-secret", now: () => t, ...opts });
  return { store, advance: ms => { t += ms; } };
}
const scope = { companyId: "c1", empId: "e1" };

test("발급한 6자리 코드만 확인되고, 도전은 한 번만 쓰인다", () => {
  const { store } = clockStore();
  const { challengeId, code } = store.issue(scope);
  assert.match(code, /^\d{6}$/);
  assert.deepEqual(store.verify(challengeId, scope, code), { ok: true });
  assert.equal(store.verify(challengeId, scope, code).reason, "NOT_FOUND");
});

test("틀린 코드는 남은 기회를 알려주고, 최대 횟수를 넘으면 도전이 사라진다", () => {
  const { store } = clockStore();
  const { challengeId, code } = store.issue(scope);
  const wrong = code === "000000" ? "111111" : "000000";
  let last;
  for (let i = 1; i < MAX_ATTEMPTS; i += 1) {
    last = store.verify(challengeId, scope, wrong);
    assert.equal(last.reason, "INVALID");
    assert.equal(last.attemptsLeft, MAX_ATTEMPTS - i);
  }
  assert.equal(store.verify(challengeId, scope, wrong).reason, "ATTEMPTS_EXCEEDED");
  assert.equal(store.verify(challengeId, scope, code).reason, "NOT_FOUND", "횟수를 넘긴 뒤에는 맞는 코드도 소용없다");
});

test("유효 시간이 지나면 만료되고, 쿨다운이 지나야 재발급된다", () => {
  const { store, advance } = clockStore();
  const { challengeId, code } = store.issue(scope);
  advance(CODE_TTL_MS);
  assert.equal(store.verify(challengeId, scope, code).reason, "EXPIRED");
  advance(RESEND_COOLDOWN_MS);
  assert.ok(store.issue(scope).challengeId);
});

test("같은 직원은 쿨다운 안에 다시 발급받을 수 없다", () => {
  const { store, advance } = clockStore();
  store.issue(scope);
  assert.throws(() => store.issue(scope), err => err.code === "EMAIL_OTP_COOLDOWN" && err.retryAfterMs > 0);
  advance(RESEND_COOLDOWN_MS - 1);
  assert.throws(() => store.issue(scope), err => err.code === "EMAIL_OTP_COOLDOWN");
  advance(1);
  assert.ok(store.issue(scope).challengeId);
});

test("다른 직원(또는 다른 회사)의 범위에서는 같은 도전을 확인할 수 없다", () => {
  const { store } = clockStore();
  const { challengeId, code } = store.issue(scope);
  assert.equal(store.verify(challengeId, { companyId: "c1", empId: "e2" }, code).reason, "NOT_FOUND");
  assert.equal(store.verify(challengeId, { companyId: "c2", empId: "e1" }, code).reason, "NOT_FOUND");
  assert.equal(store.verify(challengeId, scope, code).ok, true);
});

test("메일 발송 실패로 취소한 도전은 코드가 있어도 쓸 수 없고, 쿨다운도 풀린다", () => {
  const { store } = clockStore();
  const first = store.issue(scope);
  store.cancel(first.challengeId);
  assert.equal(store.verify(first.challengeId, scope, first.code).reason, "NOT_FOUND");
  assert.ok(store.issue(scope).challengeId, "취소하면 바로 다시 발급할 수 있다");
});

test("비밀값이 없으면 저장소를 만들 수 없다", () => {
  assert.throws(() => createEmailOtpStore({}), /secret/);
});

test("이메일 주소는 앞부분을 가린 형태로만 표시된다", () => {
  assert.equal(maskEmail("member1@company.test"), "me*****@company.test");
  assert.equal(maskEmail("ab@x.kr"), "a***@x.kr");
  assert.equal(maskEmail("없음"), "***");
});
