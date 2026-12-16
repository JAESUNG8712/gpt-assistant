"use strict";
// 이메일 인증 코드 로그인과 관리자 TOTP의 관계:
// - 켜려면 활성 관리자 전원이 2단계 인증(TOTP)을 써야 한다.
// - 켜 둔 동안 관리자의 TOTP를 해제하거나 TOTP 없이 관리자를 추가할 수 없다.
// - 메일 장애(SMTP 미설정)로 이메일 단계가 막혀도 TOTP 관리자는 로그인해서 설정을 끌 수 있다.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startServer, bootstrapAdminAndLogin } = require("./support/start-server");

function base32Decode(s) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.replace(/=+$/, "")) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
// RFC 6238(30초, 6자리) — 서버의 totpVerify와 같은 규격.
function totp(secret, t = Date.now()) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = crypto.createHmac("sha1", base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = (((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3]) % 1000000;
  return String(code).padStart(6, "0");
}

const json = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});

// 2단계 인증은 실제 설정 경로로만 켠다(/save로는 TOTP 필드를 바꿀 수 없다): 비밀번호로 비밀키를 받고,
// 앱 코드로 활성화한다. 활성화 뒤에는 새 토큰이 나오므로 그 토큰을 돌려준다.
async function enableTotp(api, login, loginId, pw) {
  const first = await login(loginId, pw);
  assert.equal(first.ok, true, "TOTP 설정 전 로그인");
  const gen = await (await api("/api/auth/2fa/generate-secret", json(first.token, "POST", { loginId, pw }))).json();
  assert.equal(gen.ok, true, JSON.stringify(gen));
  const r = await (await api("/api/auth/2fa/settings", json(first.token, "POST", {
    enabled: true, currentPassword: pw, secret: gen.secret, otp: totp(gen.secret),
  }))).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  return { token: r.token, secret: gen.secret };
}

// adminTotp: 기본 관리자(admin1)가 2단계 인증을 쓰는지. extraAdmin: TOTP 없는 관리자 추가 여부.
// otpOn: 이메일 인증 코드 로그인 설정을 켠 상태로 시작할지(켜는 저장도 실제 경로로 한다).
async function setup(t, { adminTotp, extraAdmin = false, otpOn = false, env = { SMTP_HOST: "" } }) {
  const server = await startServer({ env });
  t.after(() => server.stop());
  const api = (path, options) => fetch(server.baseUrl + path, options);
  const login = (loginId, pw, extra) => api("/login", json(null, "POST", { loginId, pw, ...extra })).then(r => r.json());
  const boot = await bootstrapAdminAndLogin(server, { loginId: "admin1", pw: "admin1-test-pw", name: "관리자1" });
  const initial = await (await api("/data", { headers: { Authorization: `Bearer ${boot.token}` } })).json();
  const employees = initial.data.employees.map(e => e.loginId === "admin1" ? { ...e, email: "admin1@company.test" } : e);
  employees.push({ id: "member1", loginId: "member1", pw: "member1-test-pw", name: "일반직원", role: "member", active: true, dept: "영업본부", team: "영업1팀", email: "member1@company.test", menuPerms: {} });
  if (extraAdmin) employees.push({ id: "admin2", loginId: "admin2", pw: "admin2-test-pw", name: "관리자2", role: "admin", active: true, dept: "경영지원", team: "", email: "admin2@company.test", menuPerms: {} });
  const settings = { ...initial.data.settings, loginEmailOtp: { enabled: false } };
  const seed = await api("/save", json(boot.token, "POST", { _version: initial.version, data: { ...initial.data, employees, settings } }));
  assert.equal(seed.status, 200, await seed.clone().text());
  let adminToken = boot.token;
  let adminSecret = null;
  if (adminTotp) ({ token: adminToken, secret: adminSecret } = await enableTotp(api, login, "admin1", "admin1-test-pw"));
  if (otpOn) {
    const state = await (await api("/data", { headers: { Authorization: `Bearer ${adminToken}` } })).json();
    const on = await api("/save", json(adminToken, "POST", {
      _version: state.version,
      data: { ...state.data, settings: { ...state.data.settings, loginEmailOtp: { enabled: true } } },
    }));
    assert.equal(on.status, 200, await on.clone().text());
  }
  return { api, login, adminToken, adminSecret, boot };
}

async function currentState(api, token) {
  const r = await (await api("/data", { headers: { Authorization: `Bearer ${token}` } })).json();
  return r;
}

test("관리자 전원이 TOTP를 쓰지 않으면 이메일 인증 코드 로그인을 켤 수 없다(서버가 거부한다)", async t => {
  const { api, adminToken } = await setup(t, { adminTotp: false, extraAdmin: true });
  const state = await currentState(api, adminToken);
  const res = await api("/save", json(adminToken, "POST", {
    _version: state.version,
    data: { ...state.data, settings: { ...state.data.settings, loginEmailOtp: { enabled: true } } },
  }));
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.code, "LOGIN_EMAIL_OTP_ADMIN_TOTP_REQUIRED");
  assert.match(body.message, /관리자1, 관리자2/);
  const after = await currentState(api, adminToken);
  assert.equal(after.data.settings.loginEmailOtp.enabled, false);
});

test("관리자 전원이 TOTP를 쓰면 켤 수 있고, 메일 장애 때도 TOTP 관리자는 로그인해서 끌 수 있다", async t => {
  const { api, login, adminToken, adminSecret } = await setup(t, { adminTotp: true, extraAdmin: false, otpOn: false });
  // 켜기: SMTP가 없는 상태라도 서버 규칙(관리자 TOTP)만 만족하면 저장은 된다 — 메일 설정 확인은 화면에서 한다.
  let state = await currentState(api, adminToken);
  const on = await api("/save", json(adminToken, "POST", {
    _version: state.version,
    data: { ...state.data, settings: { ...state.data.settings, loginEmailOtp: { enabled: true } } },
  }));
  assert.equal(on.status, 200);

  // 메일이 없으니 TOTP가 없는 직원은 코드를 받을 수 없다.
  const member = await login("member1", "member1-test-pw");
  assert.equal(member.code, "EMAIL_OTP_UNAVAILABLE");

  // 관리자는 TOTP 코드로 로그인된다(이메일 단계를 건너뜀).
  const adminStep1 = await login("admin1", "admin1-test-pw");
  assert.equal(adminStep1.requireOtp, true);
  const adminLogin = await login("admin1", "admin1-test-pw", { otp: totp(adminSecret) });
  assert.equal(adminLogin.ok, true);
  assert.ok(adminLogin.token);

  // 그 토큰으로 설정을 끌 수 있다.
  state = await currentState(api, adminLogin.token);
  const off = await api("/save", json(adminLogin.token, "POST", {
    _version: state.version,
    data: { ...state.data, settings: { ...state.data.settings, loginEmailOtp: { enabled: false } } },
  }));
  assert.equal(off.status, 200);
  const check = await currentState(api, adminLogin.token);
  assert.equal(check.data.settings.loginEmailOtp.enabled, false);
  const memberNow = await login("member1", "member1-test-pw");
  assert.equal(memberNow.ok, true, "설정을 끄면 직원은 비밀번호만으로 다시 로그인된다");
});

test("켜 둔 동안 관리자는 자신의 2단계 인증을 해제할 수 없다", async t => {
  const { api, login, adminToken, adminSecret } = await setup(t, { adminTotp: true, otpOn: true });
  const adminLogin = await login("admin1", "admin1-test-pw", { otp: totp(adminSecret) });
  assert.equal(adminLogin.ok, true);
  const res = await api("/api/auth/2fa/settings", json(adminLogin.token, "POST", {
    enabled: false, currentPassword: "admin1-test-pw", otp: totp(adminSecret),
  }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "LOGIN_EMAIL_OTP_ADMIN_TOTP_REQUIRED");
  const state = await currentState(api, adminToken);
  const admin = state.data.employees.find(e => e.loginId === "admin1");
  assert.equal(admin.twoFactorEnabled, true);
});

test("켜 둔 동안 TOTP 없는 관리자를 새로 추가할 수 없다", async t => {
  const { api, adminToken } = await setup(t, { adminTotp: true, otpOn: true });
  const state = await currentState(api, adminToken);
  const res = await api("/save", json(adminToken, "POST", {
    _version: state.version,
    data: {
      ...state.data,
      employees: [...state.data.employees, { id: "admin3", loginId: "admin3", pw: "admin3-test-pw", name: "새관리자", role: "admin", active: true, dept: "경영지원", team: "", menuPerms: {} }],
    },
  }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "LOGIN_EMAIL_OTP_ADMIN_TOTP_REQUIRED");
});

test("이메일 인증 코드 설정이 꺼져 있으면 관리자 TOTP 규칙을 적용하지 않는다(기존 동작 유지)", async t => {
  const { api, adminToken } = await setup(t, { adminTotp: false, extraAdmin: true, otpOn: false });
  const state = await currentState(api, adminToken);
  const res = await api("/save", json(adminToken, "POST", {
    _version: state.version,
    data: { ...state.data, employees: state.data.employees.map(e => ({ ...e })) },
  }));
  assert.equal(res.status, 200);
});
