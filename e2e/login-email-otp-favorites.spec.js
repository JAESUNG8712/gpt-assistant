// 로그인 이메일 인증 코드 화면 흐름과 즐겨찾기 메뉴를 브라우저에서 확인한다.
// - 이메일 인증 단계: 서버 응답을 page.route로 흉내 내어 입력창·재발송·재제출 요청 내용을 본다
//   (메일 서버를 띄우지 않아도 화면 로직을 검증할 수 있게 하기 위함).
// - 설정 토글과 즐겨찾기: 실제 서버·실제 저장소 상태로 확인한다.
const { test, expect } = require("./fixtures");

async function loginAsAdmin(page) {
  await page.goto("/");
  await page.fill("#l-id", "e2e_admin");
  await page.fill("#l-pw", "E2eTestPw123");
  // 로그인 직후 백그라운드 재동기화가 이 테스트의 시딩 상태를 덮어쓰지 않게 막는다.
  await page.evaluate(() => {
    autoSaveDebounced = () => {};
    loadFromServer = async () => {};
    loadAccountingFromServer = async () => {};
    connectSSE = async () => {};
  });
  await page.click(".login-card button.btn-primary");
  await expect(page.locator("#main")).toBeVisible({ timeout: 10000 });
}

test.describe("로그인 이메일 인증 코드 화면", () => {
  test("코드 입력 단계가 보이고, 재발송과 재제출이 올바른 요청을 보낸다", async ({ page }) => {
    const bodies = [];
    let call = 0;
    await page.route("**/login", async route => {
      const body = route.request().postDataJSON();
      bodies.push(body);
      call += 1;
      const reply = call <= 2
        ? { ok: false, requireEmailOtp: true, emailChallengeId: `ch-${call}`, message: "me*****@company.test 주소로 인증 코드를 보냈습니다." }
        : { ok: false, requireEmailOtp: true, message: "인증 코드가 올바르지 않습니다. 남은 기회 4번." };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(reply) });
    });
    await page.goto("/");
    await page.fill("#l-id", "member1");
    await page.fill("#l-pw", "member1-pw");
    await page.click(".login-card button.btn-primary");

    const input = page.locator("#l-email-otp");
    await expect(input).toBeVisible();
    await expect(page.locator("#login-err")).toContainText("me*****@company.test");
    expect(bodies[0].emailCode).toBeUndefined();

    await page.getByRole("button", { name: "코드 다시 받기" }).click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[1].emailCode).toBeUndefined();
    expect(bodies[1].emailChallengeId).toBeUndefined();

    await input.fill("123456");
    await input.press("Enter");
    await expect.poll(() => bodies.length).toBe(3);
    expect(bodies[2].emailCode).toBe("123456");
    expect(bodies[2].emailChallengeId).toBe("ch-2");
    await expect(page.locator("#login-err")).toContainText("올바르지 않습니다");
    await expect(page.locator("#l-email-otp")).toBeVisible();
  });
});

test.describe("회사 설정의 이메일 인증 토글", () => {
  test("메일 서버가 없으면 켜지 못하고, 설정은 꺼진 채로 남는다", async ({ page }) => {
    await loginAsAdmin(page);
    await page.evaluate(() => gotoPage("settings"));
    const card = page.locator(".card", { hasText: "이메일 인증 코드 로그인" });
    await expect(card).toBeVisible();
    await card.locator("input[type=checkbox]").check();
    await expect(page.locator(".toast").last()).toContainText("메일 서버(SMTP)를 먼저 설정");
    expect(await page.evaluate(() => settings.loginEmailOtp?.enabled === true)).toBe(false);
    await expect(card.locator("input[type=checkbox]")).not.toBeChecked();
  });
});

test.describe("즐겨찾기 메뉴", () => {
  test("현재 메뉴를 즐겨찾기에 넣으면 사이드바 상단에 나타나고, 해제하면 사라진다", async ({ page }) => {
    await loginAsAdmin(page);
    await page.evaluate(() => gotoPage("acct-accounts"));
    const btn = page.locator("#fav-toggle-btn");
    await expect(btn).toBeVisible();
    await expect(btn).toHaveText("☆ 즐겨찾기");

    await btn.click();
    await expect(btn).toHaveText("★ 즐겨찾기 해제");
    await expect(btn).toHaveAttribute("aria-pressed", "true");
    const fav = page.locator("#sidebar .sb-leaf", { hasText: "계정과목" });
    await expect(page.locator("#sidebar")).toContainText("⭐ 즐겨찾기");
    await expect(fav.first()).toBeVisible();

    // 다른 화면으로 가도 즐겨찾기 목록은 그대로 남는다.
    await page.evaluate(() => gotoPage("dashboard"));
    await expect(page.locator("#sidebar")).toContainText("⭐ 즐겨찾기");
    // 대시보드도 사이드바에 보이는 메뉴라 버튼은 보이고, 아직 즐겨찾기가 아니므로 "추가" 상태다.
    await expect(btn).toHaveText("☆ 즐겨찾기");

    await page.evaluate(() => gotoPage("acct-accounts"));
    await page.locator("#fav-toggle-btn").click();
    await expect(page.locator("#fav-toggle-btn")).toHaveText("☆ 즐겨찾기");
    await expect(page.locator("#sidebar")).not.toContainText("⭐ 즐겨찾기");
  });

  test("즐겨찾기는 최대 10개까지이고, 넘으면 안내한다", async ({ page }) => {
    await loginAsAdmin(page);
    const count = await page.evaluate(() => {
      const ids = ["dashboard", "hr-list", "hr-changes", "hr-stats", "approval-inbox", "approval-outbox",
        "approval-completed", "attendance", "leave-mgmt", "payslip", "orgchart", "board"];
      // 저장 키 형식은 앱 내부 규칙이므로 직접 쓰는 대신 toggle로 하나씩 추가한다.
      ids.forEach(id => { currentPage = id; toggleCurrentPageFavorite(); });
      return getFavoriteMenus().length;
    });
    expect(count).toBe(10);
    await page.evaluate(() => gotoPage("acct-accounts"));
    await page.locator("#fav-toggle-btn").click();
    await expect(page.locator(".toast").last()).toContainText("최대 10개");
    expect(await page.evaluate(() => getFavoriteMenus().length)).toBe(10);
  });
});
