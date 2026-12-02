// 퇴직자 개인정보 파기 + 세션 연장. 실제 서버 자식 프로세스(JSON 파일 모드)로 검증한다.
// 파기는 관리자가 고른 "보관 기간이 지난 퇴직자"만 익명화하고, 급여 기록과 최근 퇴직자는 건드리지 않아야 한다.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, bootstrapAdminAndLogin } = require("./support/start-server");

const auth = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});

test("세션 연장: 같은 신원으로 새 토큰을 받고, 잘못된 토큰은 거부된다", async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const api = (p, o) => fetch(server.baseUrl + p, o);
  const boot = await bootstrapAdminAndLogin(server, { loginId: "admin1", pw: "admin1-test-pw", name: "관리자1" });
  const initial = await (await api("/data", { headers: { Authorization: `Bearer ${boot.token}` } })).json();
  await api("/save", auth(boot.token, "POST", {
    _version: initial.version,
    employees: [...initial.data.employees, { id: "m1", loginId: "m1", pw: "m1-test-pw", name: "직원1", role: "member", active: true, dept: "영업본부", team: "영업1팀", menuPerms: {} }],
  }));
  const login = await (await api("/login", auth(null, "POST", { loginId: "m1", pw: "m1-test-pw" }))).json();
  assert.equal(login.ok, true);

  const refreshed = await (await api("/api/auth/refresh", auth(login.token, "POST", {}))).json();
  assert.equal(refreshed.ok, true);
  assert.notEqual(refreshed.token, login.token, "새 토큰이 발급되어야 함");
  assert.ok(Date.parse(refreshed.expiresAt) > Date.now() + 11 * 3600_000, "약 12시간 뒤 만료");
  const check = await api("/data", { headers: { Authorization: `Bearer ${refreshed.token}` } });
  assert.equal(check.status, 200, "연장된 토큰으로 API가 동작해야 함");

  assert.equal((await api("/api/auth/refresh", auth(null, "POST", {}))).status, 401);
  assert.equal((await api("/api/auth/refresh", auth("bad.token", "POST", {}))).status, 401);
});

test("퇴직자 개인정보 파기: 보관 기간 경과자만 익명화, 급여·최근 퇴직자·감사 기록", async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const api = (p, o) => fetch(server.baseUrl + p, o);
  const boot = await bootstrapAdminAndLogin(server, { loginId: "admin1", pw: "admin1-test-pw", name: "관리자1" });
  const adminAuth = { Authorization: `Bearer ${boot.token}` };

  const base = { role: "member", dept: "영업본부", team: "영업1팀", hire: "2019-01-01", menuPerms: {} };
  const oldRetiree = { ...base, id: "ret-old", loginId: "ret-old", pw: "ret-old-test-pw", name: "오래된퇴직자", email: "old@company.test", phone: "010-1111-2222", birth: "1980-05-05", address: "서울 어딘가", salary: 60000000, active: true };
  const recentRetiree = { ...base, id: "ret-new", loginId: "ret-new", pw: "ret-new-test-pw", name: "최근퇴직자", email: "new@company.test", active: true };
  const stayer = { ...base, id: "stay", loginId: "stay", pw: "stay-test-pw", name: "재직자", email: "stay@company.test", active: true };

  const initial = await (await api("/data", { headers: adminAuth })).json();
  const seed = await api("/save", auth(boot.token, "POST", {
    _version: initial.version,
    employees: [...initial.data.employees, oldRetiree, recentRetiree, stayer],
    payslips: [{ id: "ps-old-1", empId: "ret-old", year: 2023, month: 12, netPay: 3000000 }],
  }));
  assert.equal(seed.status, 200);

  // 퇴직 처리: 오래된 퇴직자는 2022년, 최근 퇴직자는 올해 퇴직으로 바꾼다(실제 퇴직 처리와 같은 필드).
  const afterRetire = await (await api("/data", { headers: adminAuth })).json();
  const retired = afterRetire.data.employees.map(e => {
    if (e.id === "ret-old") return { ...e, active: false, retireDate: "2022-01-10", retireReason: "개인 사정" };
    if (e.id === "ret-new") return { ...e, active: false, retireDate: "2026-06-01", retireReason: "이직" };
    return e;
  });
  assert.equal((await api("/save", auth(boot.token, "POST", { _version: afterRetire.version, employees: retired }))).status, 200);

  // 권한: 직원은 대상 조회·파기 모두 불가
  const memberLogin = await (await api("/login", auth(null, "POST", { loginId: "stay", pw: "stay-test-pw" }))).json();
  assert.equal((await api("/api/employees/retention", auth(memberLogin.token))).status, 403);

  const list = await (await api("/api/employees/retention", { headers: adminAuth })).json();
  assert.equal(list.ok, true);
  assert.equal(list.months, 36);
  const candidateIds = list.candidates.map(c => c.id);
  assert.deepEqual(candidateIds, ["ret-old"], "36개월이 지난 퇴직자만 대상");

  // 확인 문구 없이는 파기하지 않는다
  assert.equal((await api("/api/employees/retention/purge", auth(boot.token, "POST", { ids: ["ret-old"] }))).status, 400);

  const purge = await (await api("/api/employees/retention/purge", auth(boot.token, "POST", {
    ids: ["ret-old", "ret-new", "no-such-person"], confirm: "파기",
  }))).json();
  assert.equal(purge.ok, true);
  assert.deepEqual(purge.purged, ["ret-old"]);
  const skippedIds = purge.skipped.map(s => s.id).sort();
  assert.deepEqual(skippedIds, ["no-such-person", "ret-new"]);

  const data = await (await api("/data", { headers: adminAuth })).json();
  const anonymized = data.data.employees.find(e => e.id === "ret-old");
  assert.match(anonymized.name, /^퇴직자\(/);
  assert.equal(anonymized.email, undefined, "이메일은 지워짐");
  assert.equal(anonymized.phone, undefined, "연락처는 지워짐");
  assert.equal(anonymized.birth, undefined, "생년월일은 지워짐");
  assert.equal(anonymized.address, undefined, "주소는 지워짐");
  assert.equal(anonymized.salary, undefined, "연봉은 지워짐");
  assert.equal(anonymized.active, false);
  assert.equal(anonymized.retireDate, "2022-01-10", "퇴직일은 통계용으로 남음");
  assert.ok(anonymized.piiPurgedAt, "파기 시각이 기록됨");
  assert.notEqual(anonymized.loginId, "ret-old", "로그인 아이디가 바뀜");

  const recent = data.data.employees.find(e => e.id === "ret-new");
  assert.equal(recent.name, "최근퇴직자", "보관 기간 안의 퇴직자는 그대로");
  assert.equal(recent.email, "new@company.test");

  const stillPaid = data.data.payslips.find(p => p.id === "ps-old-1");
  assert.ok(stillPaid, "급여 기록은 파기 대상이 아님(법정 보존)");

  const activity = await (await api("/activity?limit=50", { headers: adminAuth })).json();
  const logs = activity.logs || activity.data || [];
  assert.ok(logs.some(l => l.action === "employee_pii_purged" && String(l.targetId).includes("ret-old")), "감사 기록이 남음");
});
