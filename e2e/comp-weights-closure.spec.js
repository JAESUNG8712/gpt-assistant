// 다면평가 반영 비율·마감 흐름의 화면 검증.
//  - 본인 응답은 반영 비율이 0%면 점수에 들어가지 않고, 비율을 주면 그룹별로 합산된다.
//  - 관리자는 마감(확정)으로 점수·등급을 고정하고, 사유를 남겨야만 마감을 풀 수 있다.
// 서버 검증(형식·관리자 전용 쓰기)은 test/api-comp-closure.test.js가 이미 다룬다.
const { test, expect } = require("./fixtures");

async function loginAsAdmin(page) {
  await page.goto("/");
  await page.fill("#l-id", "e2e_admin");
  await page.fill("#l-pw", "E2eTestPw123");
  await page.evaluate(() => {
    autoSaveDebounced = () => {};
    connectSSE = async () => {};
  });
  await page.click(".login-card button.btn-primary");
  await expect(page.locator("#main")).toBeVisible({ timeout: 10000 });
  // 설정 singleton의 revision을 서버와 맞춘 뒤에 마감 상태를 저장해야 충돌하지 않는다.
  await page.evaluate(() => loadFromServer());
}

// 같은 팀 동료(team), 다른 팀(crossTeam), 본인(self) 응답을 시딩한다. 응답 값은
// 그룹마다 다르게(team=5, crossTeam=1, self=1) 두어 반영 비율의 차이가 드러나게 한다.
const SEED = `(() => {
  const target = { id: "t1", loginId: "t1", name: "대상자", role: "member", active: true, dept: "개발본부", team: "A팀" };
  employees = [...employees.filter(e => e.id !== "t1" && e.id !== "e1" && e.id !== "e2"),
    target,
    { id: "e1", loginId: "e1", name: "팀동료", role: "member", active: true, dept: "개발본부", team: "A팀" },
    { id: "e2", loginId: "e2", name: "타팀", role: "member", active: true, dept: "개발본부", team: "B팀" },
  ];
  const items = compEvalItems();
  const answers = v => Object.fromEntries(items.map(i => [i.id, v]));
  const sid = 9101;
  compSessions = [...compSessions.filter(s => s.id !== sid), { id: sid, year: 2026, targetId: "t1", type: "comp", evaluatorIds: ["e1", "e2"], status: "open", createdAt: new Date().toISOString() }];
  compResponses = compResponses.filter(r => r.sessionId !== sid).concat([
    { id: 1, sessionId: sid, targetId: "t1", evaluatorId: "e1", year: 2026, type: "comp", answers: answers(5), submittedAt: new Date().toISOString() },
    { id: 2, sessionId: sid, targetId: "t1", evaluatorId: "e2", year: 2026, type: "comp", answers: answers(1), submittedAt: new Date().toISOString() },
    { id: 3, sessionId: sid, targetId: "t1", evaluatorId: "t1", year: 2026, type: "comp", answers: answers(1), submittedAt: new Date().toISOString() },
  ]);
  return sid;
})()`;

test("반영 비율 — 본인 응답 제외(기본)와 그룹별 합산이 점수에 정확히 반영된다", async ({ page }) => {
  await loginAsAdmin(page);
  const seeded = await page.evaluate(SEED);
  expect(seeded).toBe(9101);

  const scores = await page.evaluate(() => {
    settings.compGroupWeights = null;               // 기본: 본인 제외 균등 평균(팀 5 + 타팀 1 = 3)
    const legacy = calcCompScore(9101);
    settings.compGroupWeights = { self: 0, team: 100, crossTeam: 0, boss: 0 };
    const teamOnly = calcCompScore(9101);          // 팀 동료 응답(5)만 → 최고 점수
    settings.compGroupWeights = { self: 50, team: 50, crossTeam: 0, boss: 0 };
    const withSelf = calcCompScore(9101);          // 본인(1)과 팀 동료(5)를 절반씩 → 3점, 균등 평균과 같다
    settings.compGroupWeights = { self: 100, team: 0, crossTeam: 0, boss: 0 };
    const selfOnly = calcCompScore(9101);          // 본인 응답(1)만 반영 → 가장 낮다
    settings.compGroupWeights = null;
    return { legacy, teamOnly, withSelf, selfOnly };
  });
  expect(scores.teamOnly).toBeGreaterThan(scores.legacy);
  expect(scores.withSelf).toBe(scores.legacy);
  expect(scores.selfOnly).toBeLessThan(scores.legacy);
});

test("마감 — 관리자가 마감하면 점수·등급이 고정되고, 사유 없이는 마감을 풀 수 없다", async ({ page }) => {
  await loginAsAdmin(page);
  await page.evaluate(SEED);
  await page.evaluate(() => { compSelYear = 2026; compTab = "overview"; gotoPage("comp-eval"); });
  await expect(page.getByRole("button", { name: "🔒 마감(확정)" })).toBeVisible();

  await page.getByRole("button", { name: "🔒 마감(확정)" }).click();
  await page.locator(".modal-ov button:has-text('확인')").last().click();
  await expect(page.locator("button:has-text('마감 해제')").first()).toBeVisible();
  expect(await page.evaluate(() => isCompYearClosed(2026))).toBe(true);

  // 마감 후 등급 조정은 차단된다.
  const before = await page.evaluate(() => getCompGradeResult("t1", 2026)?.grade ?? null);
  await page.evaluate(() => adjustCompGrade("t1", 2026, "S", "마감 후 조정 시도"));
  const after = await page.evaluate(() => getCompGradeResult("t1", 2026)?.grade ?? null);
  expect(after).toBe(before);

  // 사유 없이 마감 해제는 되지 않는다.
  await page.locator("button:has-text('마감 해제')").first().click();
  await page.locator(".modal-ov button:has-text('마감 해제')").last().click();
  await expect(page.locator(".toast").last()).toContainText("해제 사유");
  expect(await page.evaluate(() => isCompYearClosed(2026))).toBe(true);

  // 사유를 채운 뒤 같은 모달에서 다시 확인한다(모달이 열린 채로 남아 있다).
  await page.fill("#cmp-reopen-reason", "평가자 누락 확인 후 재조정");
  await page.locator(".modal-ov button:has-text('마감 해제')").last().click();
  await expect(page.locator("button:has-text('마감(확정)')").first()).toBeVisible();
  expect(await page.evaluate(() => isCompYearClosed(2026))).toBe(false);
  expect(await page.evaluate(() => settings.compEvalLog.filter(l => l.action === "reopen").at(-1).reason)).toBe("평가자 누락 확인 후 재조정");
});
