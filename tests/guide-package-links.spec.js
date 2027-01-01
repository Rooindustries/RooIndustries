const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", viewport: { width: 390, height: 844 } });

const storedReferral = page => page.evaluate(() => sessionStorage.getItem("referral_session"));

for (const guide of ["/tools", "/benchmarks"]) {
  test(`${guide} serves its packages link without JavaScript`, async ({ page }) => {
    const html = await (await page.request.get(guide)).text();
    expect(html).toMatch(/<a[^>]*href="\/packages"[^>]*>See the packages<\/a>/);
  });

  test(`${guide} links to the packages and a creator's code survives to the booking`, async ({ page, flow }) => {
    await page.goto(`${guide}?ref=friend`);
    await expect.poll(() => storedReferral(page)).toBe("friend");
    await page.getByRole("link", { name: "See the packages", exact: true }).click();
    await expect(page).toHaveURL(/\/packages$/);
    await expect(page.locator(".ri-package-card").first()).toBeVisible();
    expect(await storedReferral(page)).toBe("friend");
    await flow.review();
    await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toBeVisible();
  });
}

test("/BIOSGuide hands a creator's code to the site link and the booking credits the creator", async ({ page, flow }) => {
  await page.goto("/BIOSGuide?ref=friend");
  const link = page.getByRole("link", { name: "Visit RooIndustries.com", exact: true });
  await expect(link).toHaveAttribute("href", "/?ref=friend");
  expect(await storedReferral(page)).toBeNull();
  await link.evaluate((node) => node.removeAttribute("target"));
  await link.click();
  await expect.poll(() => storedReferral(page)).toBe("friend");
  await flow.review();
  await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toBeVisible();
  await flow.payment();
  await expect.poll(() => flow.state.calls.filter(({ path }) => path === "/api/payment/quote").at(-1)?.body.referralCode).toBe("friend");
});
