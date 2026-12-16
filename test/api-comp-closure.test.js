// 다면평가 반영 비율(settings.compGroupWeights)과 마감 상태(settings.compEvalClosedYears)의
// 서버 측 방어를 검증한다.
//  - 반영 비율은 있으면 합계 100의 올바른 형식이어야 한다(잘못된 값은 조용히 균등 평균으로 바뀌므로 거부).
//  - 설정은 관리자만 쓸 수 있으므로 마감·반영 비율을 non-admin이 바꾸면 저장본으로 되돌려진다.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, bootstrapAdminAndLogin } = require("./support/start-server");

async function login(api, loginId, pw) {
  const r = await (await api("/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ loginId, pw }),
  })).json();
  assert.equal(r.ok, true, `${loginId} 로그인 실패`);
  return r.token;
}

function auth(token, method, body) {
  return {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
}

async function getData(api, token) {
  const r = await (await api("/data", { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(r.ok, true);
  return r;
}

test("다면평가 반영 비율·마감 상태 — 형식 검증과 관리자 전용 쓰기", async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const api = (path, options) => fetch(server.baseUrl + path, options);

  const boot = await bootstrapAdminAndLogin(server, { loginId: "admin", pw: "admin-test-pw-1", name: "관리자" });
  const adminToken = boot.token;
  const initial = await getData(api, adminToken);
  const employees = [
    ...initial.data.employees,
    { id: "mem1", loginId: "mem1", pw: "mem1-pw-1", name: "팀원1", role: "member", active: true, dept: "개발본부", team: "A팀", menuPerms: {} },
  ];
  const seed = await api("/save", auth(adminToken, "POST", {
    _version: initial.version, employees,
    settings: { stage: "goal", evalYear: 2026 },
  }));
  assert.equal(seed.status, 200);
  const memToken = await login(api, "mem1", "mem1-pw-1");

  await t.test("합계 100의 올바른 반영 비율은 저장된다", async () => {
    const d = await getData(api, adminToken);
    const weights = { self: 0, team: 50, crossTeam: 30, boss: 20 };
    const r = await api("/save", auth(adminToken, "POST", {
      _version: d.version, settings: { ...d.data.settings, compGroupWeights: weights, compSelfEvalEnabled: true },
    }));
    assert.equal(r.status, 200);
    const check = await getData(api, adminToken);
    assert.deepEqual(check.data.settings.compGroupWeights, weights);
    assert.equal(check.data.settings.compSelfEvalEnabled, true);
  });

  await t.test("합계가 100이 아니면 409 COMP_GROUP_WEIGHTS_INVALID로 거부되고 저장되지 않는다", async () => {
    const d = await getData(api, adminToken);
    const r = await api("/save", auth(adminToken, "POST", {
      _version: d.version, settings: { ...d.data.settings, compGroupWeights: { team: 60, boss: 20 } },
    }));
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.code, "COMP_GROUP_WEIGHTS_INVALID");
    const check = await getData(api, adminToken);
    assert.deepEqual(check.data.settings.compGroupWeights, { self: 0, team: 50, crossTeam: 30, boss: 20 });
  });

  await t.test("알 수 없는 그룹 키나 범위 밖 값도 거부된다", async () => {
    for (const bad of [{ friend: 100 }, { team: 150, boss: -50 }, "abc"]) {
      const d = await getData(api, adminToken);
      const r = await api("/save", auth(adminToken, "POST", {
        _version: d.version, settings: { ...d.data.settings, compGroupWeights: bad },
      }));
      assert.equal(r.status, 409, `거부되어야 함: ${JSON.stringify(bad)}`);
    }
  });

  await t.test("비우면(null) 기존 균등 평균 규칙으로 되돌아간다", async () => {
    const d = await getData(api, adminToken);
    const r = await api("/save", auth(adminToken, "POST", {
      _version: d.version, settings: { ...d.data.settings, compGroupWeights: null },
    }));
    assert.equal(r.status, 200);
    const check = await getData(api, adminToken);
    assert.equal(check.data.settings.compGroupWeights, null);
  });

  await t.test("관리자가 마감한 연도 상태는 구성원(member)이 지워도 복구된다", async () => {
    const d = await getData(api, adminToken);
    const closed = { "2026": { closedAt: "2026-12-01T00:00:00.000Z", closedBy: "admin", closedByName: "관리자" } };
    const r = await api("/save", auth(adminToken, "POST", {
      _version: d.version, settings: { ...d.data.settings, compEvalClosedYears: closed },
    }));
    assert.equal(r.status, 200);

    const memData = await getData(api, memToken);
    const forged = { ...memData.data.settings, compEvalClosedYears: {}, compGroupWeights: { team: 100 } };
    const forgedRes = await api("/save", auth(memToken, "POST", { _version: memData.version, settings: forged }));
    assert.ok(forgedRes.status === 200 || forgedRes.status === 409, `응답 코드: ${forgedRes.status}`);

    const check = await getData(api, adminToken);
    assert.deepEqual(check.data.settings.compEvalClosedYears, closed, "구성원은 마감 상태를 풀 수 없어야 한다");
    assert.equal(check.data.settings.compGroupWeights, null, "구성원은 반영 비율을 바꿀 수 없어야 한다");
  });
});
