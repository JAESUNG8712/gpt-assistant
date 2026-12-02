const { test, expect } = require("./fixtures");

// 퇴직자 개인정보 파기 화면과 세션 만료 안내·연장 배너.
// 파기 판정·익명화는 test/api-retention-session.test.js가 서버에서 검증하므로, 여기서는
// 화면에서 대상이 보이고, 확인 문구를 거쳐 파기가 서버에 반영되는지를 확인한다.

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
  await page.evaluate(() => loadFromServer());
  await page.evaluate(() => {
    loadFromServer = async () => {};
  });
}

test.describe("퇴직자 개인정보 파기 화면", () => {
  test("보관 기간이 지난 퇴직자만 대상으로 보이고, 확인 후 서버에서 익명화된다", async ({ page }) => {
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await loginAsAdmin(page);

    await page.evaluate(async () => {
      employees.push(
        { id: "rt-old", empNo: "RT-OLD", name: "파기대상퇴직자", role: "member", active: false, dept: "영업본부", team: "영업1팀", hire: "2019-01-01", retireDate: "2022-01-10", retireReason: "개인 사정", email: "rt-old@company.test", phone: "010-0000-1111", salary: 50000000, pw: "" },
        { id: "rt-new", empNo: "RT-NEW", name: "보관기간내퇴직자", role: "member", active: false, dept: "영업본부", team: "영업1팀", hire: "2019-01-01", retireDate: "2026-06-01", retireReason: "이직", email: "rt-new@company.test", pw: "" },
      );
      await _doSave(true);
    });

    await page.evaluate(() => gotoPage("hr-retention"));
    await expect(page.locator("td", { hasText: "파기대상퇴직자" })).toBeVisible();
    await expect(page.locator("td", { hasText: "보관기간내퇴직자" })).toHaveCount(0);

    await page.locator("td", { hasText: "파기대상퇴직자" }).locator("xpath=..").locator(".ret-pick").check();
    await page.fill("#ret-confirm", "파기");
    await page.getByRole("button", { name: "선택 대상 개인정보 파기" }).click();
    const modal = page.locator('[role="dialog"][aria-modal="true"]');
    await expect(modal).toContainText("퇴직자 개인정보 파기");
    await modal.getByRole("button", { name: "파기", exact: true }).click();

    await expect(page.locator(".toast").last()).toContainText("1명의 개인정보를 파기했습니다");
    const after = await page.evaluate(async () => (await serverRequest("GET", "/data")).data.employees.find((e) => e.id === "rt-old"));
    expect(after.name).toMatch(/^퇴직자\(/);
    expect(after.email).toBeUndefined();
    expect(after.salary).toBeUndefined();
    expect(pageErrors).toEqual([]);
  });
});

test.describe("세션 만료 안내·연장", () => {
  test("만료 5분 전이면 배너가 뜨고, '세션 연장'으로 새 토큰을 받는다", async ({ page }) => {
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await loginAsAdmin(page);

    const result = await page.evaluate(() => {
      const realToken = _authToken;
      const b64url = (obj) => btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const soonToken = `${b64url({ empId: "x", exp: Date.now() + 4 * 60 * 1000 })}.sig`;
      const savedSave = _doSave;
      // 배너가 띄우는 자동 저장은 이 검사에서 필요 없으므로 막는다(가짜 토큰으로 서버를 호출하지 않도록).
      _doSave = async () => ({ status: "saved" });
      _authToken = soonToken;
      const status = _checkSessionExpiry();
      _authToken = realToken;
      _doSave = savedSave;
      return { status, realToken };
    });
    expect(result.status).toBe("warn");

    const banner = page.locator("#session-banner");
    await expect(banner).toContainText("세션이 약");
    await expect(banner.getByRole("button", { name: "세션 연장" })).toBeVisible();

    await banner.getByRole("button", { name: "세션 연장" }).click();
    await expect(page.locator(".toast").last()).toContainText("세션을 연장했습니다");
    await expect(page.locator("#session-banner")).toHaveCount(0);
    const newToken = await page.evaluate(() => _authToken);
    expect(newToken).not.toBe(result.realToken);
    expect(pageErrors).toEqual([]);
  });
});
