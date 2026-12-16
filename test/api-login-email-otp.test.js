"use strict";
// 로그인 이메일 인증 코드(2차 인증): 회사 설정이 켜진 경우의 로그인 단계, 코드 확인·재발송 제한,
// 메일 서버 미설정·이메일 없음 안내, 일반 직원의 설정 변경 차단.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startServer, bootstrapAdminAndLogin } = require("./support/start-server");

function base32Decode(v) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of v.replace(/=+$/, "")) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totp(secret, t = Date.now()) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = crypto.createHmac("sha1", base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  return String((((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3]) % 1000000).padStart(6, "0");
}
const { startMockSmtp, parseMessage } = require("./support/mock-smtp");

const json = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});

async function setup(t, { otpOn, smtpEnv }) {
  const server = await startServer({ env: smtpEnv });
  t.after(() => server.stop());
  const api = (path, options) => fetch(server.baseUrl + path, options);
  const boot = await bootstrapAdminAndLogin(server, { loginId: "admin1", pw: "admin1-test-pw", name: "관리자1" });
  const initial = await (await api("/data", { headers: { Authorization: `Bearer ${boot.token}` } })).json();
  const employees = [
    ...initial.data.employees,
    { id: "member1", loginId: "member1", pw: "member1-test-pw", name: "일반직원", role: "member", active: true, dept: "영업본부", team: "영업1팀", email: "member1@company.test", menuPerms: {} },
    { id: "member2", loginId: "member2", pw: "member2-test-pw", name: "무메일", role: "member", active: true, dept: "영업본부", team: "영업1팀", menuPerms: {} },
  ];
  // 이메일 인증을 켜려면 관리자 전원이 2단계 인증(TOTP)을 먼저 써야 한다(서버 규칙). 그래서 먼저 TOTP를
  // 실제 경로로 켜고, 그 다음 설정을 켠다.
  const settings = { ...initial.data.settings, loginEmailOtp: { enabled: false } };
  const seed = await api("/save", json(boot.token, "POST", { _version: initial.version, data: { ...initial.data, employees, settings } }));
  assert.equal(seed.status, 200);
  const login = (loginId, pw, extra) => api("/login", json(null, "POST", { loginId, pw, ...extra })).then(r => r.json());
  let adminToken = boot.token;
  if (otpOn) {
    const first = await login("admin1", "admin1-test-pw");
    const gen = await (await api("/api/auth/2fa/generate-secret", json(first.token, "POST", { loginId: "admin1", pw: "admin1-test-pw" }))).json();
    const enabled = await (await api("/api/auth/2fa/settings", json(first.token, "POST", {
      enabled: true, currentPassword: "admin1-test-pw", secret: gen.secret, otp: totp(gen.secret),
    }))).json();
    assert.equal(enabled.ok, true, JSON.stringify(enabled));
    adminToken = enabled.token;
    const state = await (await api("/data", { headers: { Authorization: `Bearer ${adminToken}` } })).json();
    const on = await api("/save", json(adminToken, "POST", {
      _version: state.version,
      data: { ...state.data, settings: { ...state.data.settings, loginEmailOtp: { enabled: true } } },
    }));
    assert.equal(on.status, 200, await on.clone().text());
  }
  return { api, login, adminToken };
}

const mailEnv = smtp => ({ SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port), SMTP_FROM: "hr@company.test" });

test("이메일 인증 코드 설정이 꺼져 있으면 비밀번호 로그인만으로 바로 로그인된다", async t => {
  const { login } = await setup(t, { otpOn: false, smtpEnv: { SMTP_HOST: "" } });
  const r = await login("member1", "member1-test-pw");
  assert.equal(r.ok, true);
  assert.ok(r.token);
  assert.equal(r.requireEmailOtp, undefined);
});

test("설정을 켜면 코드 메일을 보내고, 맞는 코드를 입력해야만 로그인된다", async t => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.stop());
  const { api, login } = await setup(t, { otpOn: true, smtpEnv: mailEnv(smtp) });

  const step1 = await login("member1", "member1-test-pw");
  assert.equal(step1.ok, false);
  assert.equal(step1.requireEmailOtp, true);
  assert.ok(step1.emailChallengeId);
  assert.equal(step1.token, undefined, "코드 확인 전에는 토큰이 없어야 한다");
  assert.match(step1.message, /me\*+@company\.test/, "주소는 마스킹되어 안내된다");
  assert.equal(smtp.received.length, 1);
  assert.deepEqual(smtp.received[0].to, ["member1@company.test"]);
  const code = parseMessage(smtp.received[0].raw).body.match(/\b(\d{6})\b/)[1];

  const wrong = await login("member1", "member1-test-pw", { emailChallengeId: step1.emailChallengeId, emailCode: code === "000000" ? "111111" : "000000" });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.requireEmailOtp, true);
  assert.equal(wrong.emailChallengeId, step1.emailChallengeId, "틀려도 같은 도전으로 다시 입력할 수 있다");
  assert.match(wrong.message, /올바르지 않습니다/);

  const ok = await login("member1", "member1-test-pw", { emailChallengeId: step1.emailChallengeId, emailCode: code });
  assert.equal(ok.ok, true);
  assert.ok(ok.token);
  const data = await api("/data", { headers: { Authorization: `Bearer ${ok.token}` } });
  assert.equal(data.status, 200);

  const reuse = await login("member1", "member1-test-pw", { emailChallengeId: step1.emailChallengeId, emailCode: code });
  assert.equal(reuse.ok, false, "같은 코드는 한 번만 쓸 수 있다");
});

test("1분 안에는 코드를 다시 보내지 않고, 메일도 추가로 나가지 않는다", async t => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.stop());
  const { login } = await setup(t, { otpOn: true, smtpEnv: mailEnv(smtp) });
  const first = await login("member1", "member1-test-pw");
  assert.equal(first.requireEmailOtp, true);
  const again = await login("member1", "member1-test-pw");
  assert.equal(again.ok, false);
  assert.equal(again.code, "EMAIL_OTP_COOLDOWN");
  assert.equal(smtp.received.length, 1);
});

test("메일 서버가 설정되지 않았으면 코드를 만들지 않고 안내한다", async t => {
  const { login } = await setup(t, { otpOn: true, smtpEnv: { SMTP_HOST: "" } });
  const r = await login("member1", "member1-test-pw");
  assert.equal(r.ok, false);
  assert.equal(r.code, "EMAIL_OTP_UNAVAILABLE");
  assert.equal(r.requireEmailOtp, undefined);
});

test("등록된 이메일이 없는 직원은 코드를 받을 수 없다고 안내된다", async t => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.stop());
  const { login } = await setup(t, { otpOn: true, smtpEnv: mailEnv(smtp) });
  const r = await login("member2", "member2-test-pw");
  assert.equal(r.ok, false);
  assert.equal(r.code, "EMAIL_OTP_NO_ADDRESS");
  assert.equal(smtp.received.length, 0);
});

test("일반 직원이 이메일 인증 설정을 바꿔도 저장되지 않는다", async t => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.stop());
  const { api, login, adminToken } = await setup(t, { otpOn: true, smtpEnv: mailEnv(smtp) });
  const step = await login("member1", "member1-test-pw");
  assert.equal(step.requireEmailOtp, true);
  const code = parseMessage(smtp.received[0].raw).body.match(/\b(\d{6})\b/)[1];
  const mine = await login("member1", "member1-test-pw", { emailChallengeId: step.emailChallengeId, emailCode: code });
  const current = await (await api("/data", { headers: { Authorization: `Bearer ${mine.token}` } })).json();
  await api("/save", json(mine.token, "POST", {
    _version: current.version,
    data: { ...current.data, settings: { ...current.data.settings, loginEmailOtp: { enabled: false } } },
  }));
  const admin = await (await api("/data", { headers: { Authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(admin.data.settings.loginEmailOtp.enabled, true, "직원의 저장으로 회사 설정이 꺼지면 안 된다");
});
