const { evaluateBrowserTask } = require("./fixtures/browser-task.cjs");
const { waitForRouteCommitted } = require("./fixtures/react-hydration.cjs");
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");

let fixture;
let restoreGuard;

test.skip(process.env.TOOLING_CREATOR_PORTAL !== "1", "Select the creator fixture with npm run test:creator:portal.");

test.use({ javaScriptEnabled: true, trace: "retain-on-failure", video: "off" });
test.beforeAll(async ({ baseURL }) => {
  fixture = await import("./fixtures/api-routes.mjs");
  const { installNetworkGuard, refuseEnvFiles } = await import("../scripts/lib/test-target-safety.mjs");
  refuseEnvFiles();
  restoreGuard = installNetworkGuard([baseURL, fixture.apiFixtureOrigin(baseURL)]);
  fs.mkdirSync("test-results/creator-portal", { recursive: true });
});
test.afterAll(() => restoreGuard?.());
test.beforeEach(async ({ baseURL, context }) => {
  await fixture.configureApiFixture(baseURL, { reset: true });
  await configure(baseURL, { reset: true });
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL, fixture.apiFixtureOrigin(baseURL)]);
});

async function configure(baseURL, data) {
  const response = await fixture.requestRoute(fixture.apiFixtureOrigin(baseURL), "/__portal", { data });
  if (response.status !== 200) throw new Error(`Creator portal fixture configuration failed (${response.status}): ${await response.text()}`);
  return response;
}
async function signIn(context, baseURL) {
  await context.addCookies([{ name: "ref_session", value: fixture.referralSessionCookie(), url: baseURL, httpOnly: true, sameSite: "Lax" }]);
}
async function openForm(page, pathname, effectPath) {
  const ready = page.waitForResponse((response) => new URL(response.url()).pathname === effectPath);
  await page.goto(pathname);
  const response = await ready;
  expect(response.status()).toBe(200);
  await response.finished();
  await waitForRouteCommitted(page);
  await evaluateBrowserTask(page, () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function submitRegistration(page, email = "new@fixture.invalid", code = "new-creator") {
  await page.getByLabel("Discord Username", { exact: true }).fill("synthetic-user");
  await page.getByLabel("Login Email", { exact: true }).fill(email);
  await page.getByLabel("PayPal Email (for payouts)", { exact: true }).fill("payout@fixture.invalid");
  await page.getByLabel("Referral Code", { exact: true }).fill(code);
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-password1!");
  await page.getByLabel("Confirm Password", { exact: true }).fill("Synthetic-password1!");
  await page.getByRole("button", { name: "Register", exact: true }).click();
}

test("creator session follows login and logout", async ({ page, context }) => {
  await page.goto("/referrals/login");
  await page.locator("#ref-login-identifier").fill("fixture-creator");
  await page.locator("#ref-login-password").fill("Synthetic-password1!");
  const loginResponse = page.waitForResponse((response) => response.url().endsWith("/api/ref/login"));
  await page.getByRole("button", { name: "Login", exact: true }).click();
  expect((await loginResponse).status()).toBe(200);
  await expect.poll(async () => (await context.cookies()).some((cookie) => cookie.name === "ref_session")).toBe(true);
  const logout = await evaluateBrowserTask(page, async () => (await fetch("/api/ref/logout", { method: "POST" })).status);
  expect(logout).toBe(200);
  expect((await context.cookies()).some((cookie) => cookie.name === "ref_session")).toBe(false);
});

test("reset acknowledgment persists without clearing or resending the email", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let sends = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/ref/forgot") sends += 1;
  });
  const message = "If an account matches that email, we've sent a reset link. Check your inbox and spam folder.";
  for (const email of ["creator@fixture.invalid", "unknown@fixture.invalid"]) {
    await page.goto("/referrals/forgot");
    await page.getByLabel("Creator Email", { exact: true }).fill(email);
    const sent = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/ref/forgot");
    await page.getByRole("button", { name: "Send Reset Link", exact: true }).click();
    expect((await sent).status()).toBe(200);
    await expect(page.getByRole("status").filter({ hasText: message })).toBeVisible();
    await expect(page.getByLabel("Creator Email", { exact: true })).toHaveValue(email);
  }
  expect(sends).toBe(2);
});

test.describe("desktop portal flows", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("healthy dashboard displays server balances, percentages, and handles payment dialog focus", async ({
    page, context, baseURL,
  }) => {
    await signIn(context, baseURL);
    await page.goto("/referrals/dashboard");
    await expect(page.getByText("Auto-updated", { exact: true })).toBeVisible();
    for (const [label, expected] of [["Total earned", "$21.50"], ["Total paid", "$15.25"], ["Remaining owed", "$6.25"]]) {
      await expect(page.getByText(label, { exact: true }).locator("..")).toContainText(expected);
    }
    await expect(page.getByText("Commission (%)", { exact: true }).locator("..")).toContainText("7.25%");
    await expect(page.getByText("Viewer Discount (%)", { exact: true }).locator("..")).toContainText("2.75%");

    await page.getByRole("button", { name: "View my payment logs", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    const inside = await page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]")));
    expect(inside).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "View my payment logs", exact: true })).toBeFocused();
  });

  test("transient dashboard read failure keeps creator signed in and recovers on retry", async ({
    page, context, baseURL,
  }) => {
    await signIn(context, baseURL);
    await configure(baseURL, { settings: { creatorReadUnavailable: true } });
    await page.addInitScript(() => sessionStorage.setItem("creatorId", "synthetic-existing-state"));
    await page.goto("/referrals/dashboard");
    await expect(page.locator("#main-content").getByRole("alert")).toContainText("Server error");
    await expect(page).toHaveURL("/referrals/dashboard");
    expect((await context.cookies()).some((cookie) => cookie.name === "ref_session")).toBe(true);

    await configure(baseURL, { settings: { creatorReadUnavailable: false } });
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Welcome, Synthetic Creator" })).toBeVisible();
    await expect(page.getByText("Total earned", { exact: true }).locator("..")).toContainText("$21.50");
  });

  test("payouts are requested while the account is still loading", async ({ page, context, baseURL }) => {
    await signIn(context, baseURL);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/ref/getData*", async (route) => { await held; await route.continue(); });
    const payouts = page.waitForRequest("**/api/ref/payouts");
    await page.goto("/referrals/dashboard");
    await payouts;
    release();
    await expect(page.getByText("Total earned", { exact: true }).locator("..")).toContainText("$21.50");
  });

  test("failed logout retains session and retries cleanly", async ({ page, context, baseURL }) => {
    await signIn(context, baseURL);
    await page.goto("/referrals/dashboard");
    await expect(page.getByRole("button", { name: "Log Out", exact: true })).toBeVisible();
    await page.route("**/api/ref/logout", (route) => route.fulfill({ status: 503, json: { ok: false, error: "Synthetic logout outage." } }));
    await page.getByRole("button", { name: "Log Out", exact: true }).click();
    const alert = page.locator("#main-content").getByRole("alert");
    await expect(alert).toContainText(/sign out|try again/i);
    expect((await context.cookies()).some((cookie) => cookie.name === "ref_session")).toBe(true);

    await page.unroute("**/api/ref/logout");
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Referral Creator Login", exact: true })).toBeVisible();
    expect((await context.cookies()).some((cookie) => cookie.name === "ref_session")).toBe(false);
  });

  test("decimal percentage adjustment saves and locked creator splits stay disabled", async ({
    page, context, baseURL,
  }) => {
    await configure(baseURL, { documents: [{ _id: "tooling-referral", currentCommissionPercent: 1.1, currentDiscountPercent: 0 }] });
    await signIn(context, baseURL);
    await page.goto("/referrals/dashboard");
    const controls = page.getByText("Commission (%)", { exact: true }).locator("..");
    await controls.getByRole("button", { name: "–", exact: true }).click();
    const responsePromise = page.waitForResponse((r) => r.url().endsWith("/api/ref/updateSplit"));
    await page.getByRole("button", { name: "Save Settings", exact: true }).click();
    expect((await responsePromise).status()).toBe(200);

    await configure(baseURL, { documents: [{ _id: "tooling-referral", successfulReferrals: 2 }] });
    await page.reload();
    await expect(page.getByRole("button", { name: "Save Settings", exact: true })).toBeDisabled();
  });

  test("registration verifies into a working dashboard and pending codes reject collisions", async ({
    page, context, baseURL,
  }) => {
    await openForm(page, "/referrals/register", "/api/auth/identities");
    const responsePromise = page.waitForResponse((r) => r.url().endsWith("/api/ref/register") && r.request().method() === "POST");
    await submitRegistration(page, "new@fixture.invalid", " New-Creator ");
    expect((await responsePromise).status()).toBe(202);
    await expect(page.getByText("Check your email and use the confirmation link to finish creating your account.")).toBeVisible();

    const state = await (await configure(baseURL, {})).json();
    const dispatch = state.requests.find((request) =>
      request.path.endsWith("/roo_enqueue_referral_email_mutation") && request.body.p_dispatch_kind === "registration_verification",
    );
    await page.goto(`/referrals/verify#token=${dispatch.body.p_delivery_payload.token}`);
    await expect(page.getByRole("status")).toContainText("Email confirmed");
    await page.getByRole("button", { name: "Open dashboard" }).click();
    await expect(page.getByRole("heading", { name: "Welcome, synthetic-user" })).toBeVisible();
    await expect(page.getByText("new-creator", { exact: true })).toBeVisible();

    await context.clearCookies();
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await openForm(page, "/referrals/register", "/api/auth/identities");
    const collisionPromise = page.waitForResponse((r) => r.url().endsWith("/api/ref/register") && r.request().method() === "POST");
    await submitRegistration(page, "another@fixture.invalid", "pending-code");
    expect((await collisionPromise).status()).toBe(409);
  });

  test("unauthorized reads return to login, login errors retain identifier, and verification outage retries", async ({
    page,
  }) => {
    await page.goto("/referrals/dashboard");
    await expect(page.getByRole("heading", { name: "Referral Creator Login", exact: true })).toBeVisible();

    await openForm(page, "/referrals/login", "/api/ref/sessionStatus");
    await page.getByLabel("Referral code or login email", { exact: true }).fill("fixture-creator");
    await page.getByLabel("Password", { exact: true }).fill("wrong-password");
    const loginResp = page.waitForResponse((r) => r.url().endsWith("/api/ref/login") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Login", exact: true }).click();
    expect((await loginResp).status()).toBe(401);
    await expect(page.locator("form").getByRole("alert")).toContainText("Invalid login details");
    await expect(page.getByLabel("Referral code or login email", { exact: true })).toHaveValue("fixture-creator");

    await page.route("**/api/ref/verifyRegistration", (route) => route.fulfill({
      status: 503, json: { ok: false, error: "Account confirmation is temporarily unavailable. Please try again." },
    }));
    await page.goto(`/referrals/verify#token=${"b".repeat(43)}`);
    await expect(page.getByRole("status")).toContainText("temporarily unavailable");
    expect(await page.evaluate(() => Boolean(sessionStorage.getItem("referral_registration_verification")))).toBe(true);
    await page.unroute("**/api/ref/verifyRegistration");
    await page.reload();
    await expect(page.getByRole("status")).toContainText("Email confirmed");
  });
});

test("session probes distinguish unavailable verification from rejected sessions and API validates inputs", async ({
  baseURL,
}) => {
  const cookie = `ref_session=${fixture.referralSessionCookie()}`;
  for (const session of ["unavailable", "network_error", "malformed_response", "valid"]) {
    await fixture.configureApiFixture(baseURL, { session });
    const response = await fixture.requestRoute(baseURL, "/api/ref/sessionStatus", { headers: { cookie } });
    const body = await response.json();
    expect(response.status).toBe(session === "valid" ? 200 : 503);
    if (session === "valid") expect(body.authenticated).toBe(true);
    else expect(body.ok).toBe(false);
  }

  const valid = { discordUsername: "Synthetic user", email: "new@fixture.invalid", paypalEmail: "payout@fixture.invalid", slug: "new-code", password: "Synthetic-password1!" };
  for (const [data, expected] of [
    [{}, 400], [{ ...valid, email: "invalid" }, 400], [{ ...valid, slug: "invalid code" }, 400],
    [{ ...valid, password: "short" }, 400], [{ ...valid, email: " CREATOR@FIXTURE.INVALID " }, 409],
    [{ ...valid, slug: " FIXTURE-CREATOR " }, 409], [{ ...valid, slug: "pending-code" }, 409],
    [{ ...valid, email: "pending@fixture.invalid", slug: "pending-code" }, 202],
  ]) {
    await fixture.configureApiFixture(baseURL, { reset: true });
    await configure(baseURL, { reset: true });
    const response = await fixture.requestRoute(baseURL, "/api/ref/register", { data });
    expect(response.status).toBe(expected);
  }

  for (const badCookie of ["", "invalid.invalid", fixture.referralSessionCookie({ exp: 1 }), fixture.referralSessionCookie({ sv: 2 })]) {
    const response = await fixture.requestRoute(baseURL, "/api/ref/sessionStatus", { headers: { cookie: `ref_session=${badCookie}` } });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.authenticated).toBe(false);
  }
});

test.describe("payment timestamps in western time zones", () => {
  test.use({ timezoneId: "America/Los_Angeles", viewport: { width: 1440, height: 900 } });

  test("calendar payout dates keep their day while timestamps use the local day", async ({
    page, context, baseURL,
  }) => {
    await configure(baseURL, { documents: [{ _id: "tooling-referral", vertexPayments: [{ _key: "timestamp", amount: 5.25, paidOn: "2026-10-10T00:00:00Z", note: "UTC timestamp payout" }] }] });
    await signIn(context, baseURL);
    await page.goto("/referrals/dashboard");
    await page.getByRole("button", { name: "View my payment logs", exact: true }).click();
    await expect(page.getByText("Date-only payout", { exact: true }).locator("../..")).toContainText("Oct 10, 2026");
    await expect(page.getByText("UTC timestamp payout", { exact: true }).locator("../..")).toContainText("Oct 9, 2026");
  });
});
