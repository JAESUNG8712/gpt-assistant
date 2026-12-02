// 퇴직자 개인정보 파기의 PostgreSQL 경로: 회사 단위 조회·익명화·급여 기록 보존·감사 기록.
// TEST_DATABASE_URL/DATABASE_URL이 없으면 건너뛴다.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { startServer } = require("./support/start-server");

const ADMIN_DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const auth = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});

if (!ADMIN_DATABASE_URL) {
  test("퇴직자 개인정보 파기 PostgreSQL 경로 (skipped: DATABASE_URL/TEST_DATABASE_URL not set)", { skip: true }, () => {});
} else {
  test("퇴직자 개인정보 파기: PG 회사에서 익명화·급여 보존·회사 격리", async t => {
    const dbName = `hrtest_retention_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const base = ADMIN_DATABASE_URL.replace(/\/[^/]*(\?.*)?$/, "");
    const admin = new Client({ connectionString: ADMIN_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    t.after(async () => {
      try {
        await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [dbName]);
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally { await admin.end(); }
    });
    const server = await startServer({ env: { DATABASE_URL: `${base}/${dbName}` } });
    t.after(() => server.stop());
    const api = (p, o) => fetch(server.baseUrl + p, o);

    const reg = await (await api("/api/companies/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companyName: "파기검증회사", adminName: "관리자", loginId: "retention_admin_pg", password: "TestPassword123" }),
    })).json();
    assert.equal(reg.ok, true, JSON.stringify(reg));
    const token = reg.token;

    const initial = await (await api("/data", { headers: { Authorization: `Bearer ${token}` } })).json();
    const now = new Date().toISOString();
    const base0 = { role: "member", dept: "영업본부", team: "영업1팀", hire: "2019-01-01", menuPerms: {}, updatedAt: now };
    const employees = [
      ...initial.data.employees,
      { ...base0, id: "pg-old", loginId: "pg-old", pw: "", name: "PG파기대상", email: "pg-old@company.test", phone: "010-7777-0000", active: false, retireDate: "2022-01-10", retireReason: "개인 사정" },
      { ...base0, id: "pg-new", loginId: "pg-new", pw: "", name: "PG보관내", email: "pg-new@company.test", active: false, retireDate: "2026-06-01" },
    ];
    const seed = await api("/save", auth(token, "POST", {
      _version: initial.version, employees,
      payslips: [{ id: "pg-ps-1", empId: "pg-old", year: 2023, month: 12, netPay: 3000000 }],
    }));
    assert.equal(seed.status, 200);

    const list = await (await api("/api/employees/retention", { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.deepEqual(list.candidates.map(c => c.id), ["pg-old"]);

    const purge = await (await api("/api/employees/retention/purge", auth(token, "POST", { ids: ["pg-old", "pg-new"], confirm: "파기" }))).json();
    assert.equal(purge.ok, true);
    assert.deepEqual(purge.purged, ["pg-old"]);
    assert.deepEqual(purge.skipped.map(s => s.id), ["pg-new"]);

    const data = await (await api("/data", { headers: { Authorization: `Bearer ${token}` } })).json();
    const old = data.data.employees.find(e => e.id === "pg-old");
    assert.match(old.name, /^퇴직자\(/);
    assert.equal(old.email, undefined);
    assert.equal(old.phone, undefined);
    assert.equal(data.data.employees.find(e => e.id === "pg-new").name, "PG보관내", "보관 기간 안은 그대로");
    assert.ok(data.data.payslips.some(p => p.id === "pg-ps-1"), "급여 기록은 보존");

    // 다른 회사에서는 이 직원이 보이지 않는다(회사 격리)
    const other = await (await api("/api/companies/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companyName: "다른회사", adminName: "관리자B", loginId: "retention_admin_b", password: "TestPassword123" }),
    })).json();
    assert.ok(other.token, `두 번째 회사 가입 실패: ${JSON.stringify(other)}`);
    const otherList = await (await api("/api/employees/retention", { headers: { Authorization: `Bearer ${other.token}` } })).json();
    assert.equal(otherList.ok, true, `다른 회사 조회 실패: ${JSON.stringify(otherList)}`);
    assert.deepEqual(otherList.candidates, []);
  });
}
