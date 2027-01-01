const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({
  javaScriptEnabled: true,
  timezoneId: "Asia/Kolkata",
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
  actionTimeout: 10000,
  navigationTimeout: 20000,
  trace: "off",
});

const hold = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("my_slot_hold")));
const timeGrid = (page) => page.locator(".booking-slot-grid");
const timeButton = (page, name) => timeGrid(page).getByRole("button", { name, exact: true });
const dayButton = (page, date) =>
  page.locator(".booking-calendar-grid button").filter({ hasText: new RegExp(`^${Number(date.slice(-2))}$`) });

const addSecondDay = (flow) => {
  const first = flow.state.slots[0].date;
  const day = Number(first.slice(-2));
  const other = `${first.slice(0, 8)}${String(day < 28 ? day + 1 : day - 1).padStart(2, "0")}`;
  flow.state.slots.push({ date: other, times: ["10:00", "11:00"] });
  return [first, other].sort();
};

async function expectPressedTime(page, pressed) {
  for (const name of ["10:00 AM", "11:00 AM"]) {
    await expect(timeButton(page, name)).toHaveAttribute("aria-pressed", String(name === pressed));
  }
  await expect(timeGrid(page).locator('[aria-pressed="true"]')).toHaveCount(pressed ? 1 : 0);
}

async function expectPressedDay(page, date) {
  const grid = page.locator(".booking-calendar-grid");
  await expect(grid.locator("button")).not.toHaveCount(0);
  if (date) await expect(dayButton(page, date)).toHaveAttribute("aria-pressed", "true");
  await expect(grid.locator('[aria-pressed="true"]')).toHaveCount(date ? 1 : 0);
}

async function reserveReleasedSlotAgain(page, flow) {
  const first = await hold(page);
  await page.getByRole("button", { name: "Release Slot", exact: true }).click();
  await expect.poll(() => hold(page)).toBeNull();
  await page.route("**/api/holdSlot", (route) => route.fulfill({ json: {
    ok: true, holdId: first.holdId, holdToken: "fixture-token-second", expiresAt: new Date(Date.now() + 1200000).toISOString(),
  } }));
  await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).last().click();
  await flow.details("second@example.invalid");
  await page.getByRole("button", { name: "Review before payment", exact: true }).click();
}

async function expectNoPaymentWarning(page) {
  const payment = page.locator(".booking-payment");
  await expect(payment.getByRole("heading", { name: "Payment Method", exact: true })).toBeVisible();
  await expect(page.getByText(/Refunds will not be issued/)).toHaveCount(0);
  await expect(page.getByText(/unsupported\/custom parts/)).toHaveCount(0);
}

test.describe("Max payment warning", () => {
  for (const route of ["/upgrade-xoc", "/upgrade/max"]) {
    test(`upgrade from ${route} shows no refund warning on the payment page`, async ({ page, flow }) => {
      await flow.upgrade(route);
      await page.getByRole("button", { name: "Check eligibility", exact: true }).click();
      await page.getByRole("button", { name: "Proceed to Payment", exact: true }).click();
      await expect(page).toHaveURL(/\/payment$/);
      await expectNoPaymentWarning(page);
      await page.reload();
      await expectNoPaymentWarning(page);
      expect(flow.state.calls.filter(({ path }) => path === "/api/payment/start")).toEqual([]);
    });
  }

  test("a new Max booking shows no refund warning across Back and Forward", async ({ page, flow }) => {
    await page.goto("/packages");
    await page.locator(".ri-package-card", { hasText: "Performance Vertex Max" })
      .getByRole("link", { name: "Book Now" }).click();
    await page.getByRole("button", { name: /^Earliest available:/ }).click();
    await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await flow.details();
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    await flow.payment();
    await expectNoPaymentWarning(page);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
    await page.goForward();
    await expectNoPaymentWarning(page);
  });
});

test.describe("booking hold, release, and recovery", () => {
  for (const failure of [503, "timeout"]) {
    test(`release ${failure} retains reservation and details for retry`, async ({ page, flow }) => {
      await flow.reserve();
      await flow.details();
      const original = await hold(page);
      flow.state.failures["/api/releaseHold"] = failure;
      await page.getByRole("button", { name: "Release Slot", exact: true }).click();
      await expect(page.getByRole("alert").filter({ hasText: /could not release|couldn't release|unable to release/i })).toBeVisible({ timeout: 12000 });
      expect(await hold(page)).toEqual(original);
      await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveValue("visitor@example.invalid");
      delete flow.state.failures["/api/releaseHold"];
      await page.getByRole("button", { name: "Release Slot", exact: true }).click();
      await expect.poll(() => hold(page)).toBeNull();
    });
  }

  test("release 503 still replaces a slot using previous credentials and 403 clears a refused hold", async ({
    page, flow,
  }) => {
    await flow.reserve();
    await flow.details();
    const original = await hold(page);
    flow.state.failures["/api/releaseHold"] = 503;
    await page.getByRole("button", { name: "Back", exact: true }).last().click();
    await page.getByRole("button", { name: "11:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveValue("visitor@example.invalid", { timeout: 12000 });
    const calls = flow.state.calls.filter(({ path }) => path === "/api/holdSlot");
    expect(calls[1].body).toMatchObject({ previousHoldId: original.holdId, previousHoldToken: original.holdToken });

    flow.state.failures["/api/releaseHold"] = 403;
    await page.getByRole("button", { name: "Release Slot", exact: true }).click();
    await expect.poll(() => hold(page)).toBeNull();
  });

  test("release 409 keeps credentials and allows retry once unblocked", async ({ page, flow }) => {
    await flow.reserve();
    await flow.details();
    const original = await hold(page);
    await page.route("**/api/releaseHold", (route) => route.fulfill({
      status: 409, contentType: "application/json",
      body: JSON.stringify({ ok: false, message: "This hold belongs to an active payment session." }),
    }));
    await page.getByRole("button", { name: "Release Slot", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "This hold belongs to an active payment session." })).toBeVisible();
    expect(await hold(page)).toEqual(original);
    await page.unroute("**/api/releaseHold");
    await page.getByRole("button", { name: "Release Slot", exact: true }).click();
    await expect.poll(() => hold(page)).toBeNull();
  });

  for (const failure of [503, 404]) {
    test(`other-tab Check again handles ${failure} without trapping the customer`, async ({ page, flow }) => {
      await flow.reserve();
      await flow.details();
      const original = { ...await hold(page), phase: "payment_pending", paymentStartedElsewhere: true };
      await page.evaluate((value) => {
        sessionStorage.setItem("my_slot_hold", JSON.stringify(value));
        sessionStorage.removeItem("checkout_booking_state");
      }, original);
      await page.reload();
      flow.state.failures["/api/holdSlot"] = failure;
      await page.getByRole("button", { name: "Check again", exact: true }).click();
      if (failure === 503) {
        await expect(page.getByRole("alert").filter({ hasText: "Could not reserve this slot" })).toBeVisible();
        delete flow.state.failures["/api/holdSlot"];
        await page.getByRole("button", { name: "Check again", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveValue("visitor@example.invalid");
      } else {
        await expect.poll(() => hold(page)).toBeNull();
        await expect(page.getByRole("button", { name: "Next", exact: true }).last()).toBeVisible();
      }
    });
  }

  test("same-slot refresh failure retains credentials and confirmed release + 409 clears hold", async ({ page, flow }) => {
    await flow.reserve();
    await flow.details();
    const original = await hold(page);
    flow.state.failures["/api/holdSlot"] = 503;
    await page.getByRole("button", { name: "Back", exact: true }).last().click();
    await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("alert").filter({ hasText: /could not reserve.*try again/i })).toBeVisible();
    expect(await hold(page)).toEqual(original);
    delete flow.state.failures["/api/holdSlot"];
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveValue("visitor@example.invalid");

    flow.state.failures["/api/holdSlot"] = 409;
    await page.getByRole("button", { name: "Back", exact: true }).last().click();
    await page.getByRole("button", { name: "11:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("alert").filter({ hasText: /slot was just taken/i })).toBeVisible();
    expect(await hold(page)).toBeNull();
  });

  test("release timeout and replacement 409 preserve and revalidate the original slot", async ({ page, flow }) => {
    await flow.reserve();
    await flow.details();
    const original = await hold(page);
    flow.state.bookedSlots = [{ startTimeUTC: original.startTimeUTC, isHold: true, holdId: original.holdId }];
    flow.state.failures["/api/releaseHold"] = "timeout";
    flow.state.failures["/api/holdSlot"] = 409;
    await page.getByRole("button", { name: "Back", exact: true }).last().click();
    await page.getByRole("button", { name: "11:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("alert").filter({ hasText: /slot was just taken/i })).toBeVisible({ timeout: 20000 });
    expect(await hold(page)).toEqual(original);
    delete flow.state.failures["/api/holdSlot"];
    await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveValue("visitor@example.invalid");
  });
});

test.describe("codes, quote retry, email validation, and upgrade", () => {
  test("code validation outage allows full-price payment and referral-first collisions apply on retry", async ({
    page, flow,
  }) => {
    await flow.review();
    flow.state.failures["/api/ref/validateReferral"] = 503;
    await flow.codeInput("save20");
    await expect(page.getByRole("alert").filter({ hasText: /validation.*unavailable|unable to validate/i })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();

    delete flow.state.failures["/api/ref/validateReferral"];
    flow.state.collision = true;
    await flow.codeInput("  FrIeNd  ");
    await flow.payment();
    await expect.poll(() => flow.state.calls.filter(({ path }) => path === "/api/payment/quote").length).toBeGreaterThan(0);
    const quote = flow.state.calls.filter(({ path }) => path === "/api/payment/quote").at(-1).body;
    expect(quote.referralCode).toBe("friend");
    expect(quote.couponCode || "").toBe("");
  });

  test("a coupon removed after the hold is refreshed stays removed on reload", async ({ page, flow }) => {
    const removeCoupon = page.getByRole("button", { name: /^Remove coupon/ });
    await flow.review();
    await flow.payment();
    await page.locator("#payment-coupon-code").fill("save20");
    await page.locator("#payment-coupon-code").locator("..").getByRole("button", { name: "Apply", exact: true }).click();
    await expect(removeCoupon).toBeVisible();
    await page.goBack();
    await expect(removeCoupon).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    const { holdId, holdToken } = await hold(page);
    await page.getByRole("dialog").getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    const refreshed = await hold(page);
    expect(refreshed.holdId).toBe(holdId);
    expect(refreshed.holdToken).not.toBe(holdToken);
    await removeCoupon.click();
    await expect(removeCoupon).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
    await expect(removeCoupon).toHaveCount(0);
  });

  test("a code for a new reservation of a released slot leaves the earlier checkout untouched", async ({ page, flow }) => {
    const checkout = () => page.evaluate(() => sessionStorage.getItem("checkout_booking_state"));
    await flow.review();
    await flow.payment();
    await page.goBack();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
    const first = await hold(page);
    const earlier = await checkout();
    expect(JSON.parse(earlier)).toMatchObject({ slotHoldId: first.holdId, slotHoldToken: first.holdToken });
    await reserveReleasedSlotAgain(page, flow);
    await flow.codeInput("save20");
    await expect(page.getByRole("button", { name: /^Remove coupon/ })).toBeVisible();
    expect((await hold(page)).holdToken).toBe("fixture-token-second");
    expect(await checkout()).toBe(earlier);
  });

  for (const [type, code] of [["coupon", "save20"], ["referral", "friend"]]) {
    test(`a ${type} code removed on payment stays removed after the slot is released and reserved again`, async ({ page, flow }) => {
      const remove = page.getByRole("button", { name: new RegExp(`^Remove ${type}`) });
      await flow.review();
      await flow.codeInput(code);
      await expect(remove).toBeVisible();
      await flow.payment();
      await remove.click();
      await expect(remove).toHaveCount(0);
      await page.goBack();
      await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
      await expect(remove).toHaveCount(0);
      await reserveReleasedSlotAgain(page, flow);
      await page.reload();
      await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
      await expect(remove).toHaveCount(0);
    });
  }

  test("refreshing a slot another tab released leaves the earlier checkout's token alone", async ({ page, flow }) => {
    const checkout = () => page.evaluate(() => sessionStorage.getItem("checkout_booking_state"));
    await flow.review();
    await flow.payment();
    await page.goBack();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
    const first = await hold(page);
    const earlier = await checkout();
    await page.evaluate(({ holdId, holdToken }) => fetch("/api/releaseHold", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ holdId, holdToken }),
    }), first);
    expect(flow.state.holds.size).toBe(0);
    await page.route("**/api/holdSlot", (route) => route.fulfill({ json: {
      ok: true, holdId: first.holdId, holdToken: "fixture-token-second", expiresAt: new Date(Date.now() + 1200000).toISOString(),
    } }));
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(async () => (await hold(page)).holdToken).toBe("fixture-token-second");
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    expect(await checkout()).toBe(earlier);
  });

  test("a referral removed in booking and applied again on payment survives Back", async ({ page, flow }) => {
    const removeReferral = page.getByRole("button", { name: "Remove referral code friend", exact: true });
    await flow.review();
    await flow.codeInput("friend");
    await removeReferral.click();
    await expect(removeReferral).toHaveCount(0);
    await flow.payment();
    await page.locator("#payment-referral-code").fill("friend");
    await page.locator("#payment-referral-code").locator("..").getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page.getByRole("button", { name: "Remove referral code", exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
    await expect(removeReferral).toBeVisible();
    await removeReferral.click();
    await page.reload();
    await expect(page.getByRole("button", { name: "Continue to payment", exact: true })).toBeEnabled();
    await expect(removeReferral).toHaveCount(0);
  });

  test("quote 503 keeps Retry price check actionable until retry succeeds", async ({ page, flow }) => {
    await flow.review();
    flow.state.failures["/api/payment/quote"] = 503;
    await flow.payment();
    const retry = page.getByRole("button", { name: "Retry price check", exact: true });
    await expect(retry).toBeVisible();
    await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeDisabled();
    delete flow.state.failures["/api/payment/quote"];
    await retry.click();
    await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeEnabled();
  });

  test("malformed email stays on details with focused error and checkout timeout retries cleanly", async ({
    page, flow,
  }) => {
    await flow.reserve();
    await flow.details("not-an-email");
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    const input = page.getByRole("textbox", { name: "Booking email", exact: true });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await input.fill("  visitor@example.invalid  ");
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    await flow.payment();

    const pay = page.getByRole("button", { name: "Pay your way", exact: true });
    flow.state.failures["/api/payment/start"] = "timeout";
    await pay.click();
    await expect(page.getByRole("alert").filter({ hasText: /checkout.*timed out.*try again/i })).toBeVisible({ timeout: 20000 });
    delete flow.state.failures["/api/payment/start"];
    await pay.click();
    await expect(page.getByRole("heading", { name: "Checkout handoff", exact: true })).toBeVisible();
  });

  test("upgrade link failure retries in place and eligibility timeout recovers cleanly", async ({ page, flow }) => {
    flow.state.failures["/api/content/upgrade-link"] = 503;
    await page.goto("/upgrade/max");
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await page.locator("input[type=email]").fill("visitor@example.invalid");
    await page.getByPlaceholder("e.g. 1a2b3c4d5e6f7g8h9i", { exact: true }).fill("fixture-order");
    delete flow.state.failures["/api/content/upgrade-link"];
    await retry.click();
    await expect(page.getByText("Fixture upgrade", { exact: true })).toBeVisible();

    flow.state.failures["/api/ref/getUpgradeInfo"] = "timeout";
    const check = page.getByRole("button", { name: "Check eligibility", exact: true });
    await check.click();
    await expect(check).toBeEnabled({ timeout: 20000 });
    await expect(page.getByText(/went wrong while checking/)).toBeVisible();
    delete flow.state.failures["/api/ref/getUpgradeInfo"];
    await check.click();
    await expect(page.getByRole("heading", { name: "Upgrade Summary", exact: true })).toBeVisible();
  });

  test("missing required details show alert, focus first invalid field, and clear when filled", async ({
    page, flow,
  }) => {
    const message = "Please fill out all required fields.";
    await flow.reserve();
    await page.getByRole("textbox", { name: "Discord username", exact: true }).fill("fixture_visitor");
    await page.getByRole("textbox", { name: "Booking email", exact: true }).fill("visitor@example.invalid");
    await page.getByRole("textbox", { name: "Main game or application", exact: true }).fill("CS2");
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
    const specs = page.getByRole("textbox", { name: "PC specifications", exact: true });
    await expect(specs).toBeFocused();
    await expect(specs).toHaveAttribute("aria-invalid", "true");
    await specs.fill("Ryzen 7700 / RTX 4070");
    await expect(specs).not.toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("alert").filter({ hasText: message })).toHaveCount(0);
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
  });

  test("Checking code lock blocks review controls and stale code reply ignores closed dialog", async ({
    page, flow,
  }) => {
    const holdValidation = async () => {
      let release;
      let requested;
      const gate = new Promise((resolve) => { release = resolve; });
      const request = new Promise((resolve) => { requested = resolve; });
      const response = page.waitForResponse("**/api/ref/validateReferral?*");
      response.catch(() => {});
      await page.route("**/api/ref/validateReferral?*", async (route) => {
        requested();
        await gate;
        await route.fallback();
      });
      return {
        request,
        release,
        response,
        finish: async () => {
          release();
          await response.then((res) => res.finished()).catch(() => {});
          await page.unroute("**/api/ref/validateReferral?*");
        },
      };
    };

    await flow.review();
    const held = await holdValidation();
    try {
      await flow.codeInput("friend");
      await held.request;
      await expect(page.getByRole("button", { name: "Checking code...", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Edit details", exact: true })).toBeDisabled({ timeout: 1000 });
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.getByRole("button", { name: "Continue booking", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
      held.release();
      await (await held.response).finished();
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => sessionStorage.getItem("referral_session"))).toBeNull();
      await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toHaveCount(0);
    } finally {
      await held.finish();
    }
  });
});

test.describe("slot selection state and daylight saving time", () => {
  test("selected day and time update pressed state across days, Back, reload, and release", async ({ page, flow }) => {
    const [earlier, later] = addSecondDay(flow);
    await flow.booking();
    await expectPressedDay(page, earlier);
    await expectPressedTime(page, "10:00 AM");
    await timeButton(page, "11:00 AM").click();
    await expectPressedTime(page, "11:00 AM");
    await dayButton(page, later).click();
    await expectPressedDay(page, later);
    await expectPressedTime(page, null);

    await flow.reserve();
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Back", exact: true }).last().click();
    await expectPressedTime(page, "10:00 AM");
    await page.getByRole("button", { name: "Next", exact: true }).last().click();
    await page.getByRole("button", { name: "Release Slot", exact: true }).click();
    await expect.poll(() => hold(page)).toBeNull();
    await expectPressedTime(page, null);
  });

  test.describe("daylight saving time", () => {
    test.use({ timezoneId: "America/New_York" });

    test("repeated local times keep distinct zone labels through review and reload", async ({ page, flow }) => {
      const year = new Date().getFullYear() + 1;
      const first = new Date(Date.UTC(year, 10, 1));
      first.setUTCDate(1 + (7 - first.getUTCDay()) % 7);
      flow.state.slots = [{ date: first.toISOString().slice(0, 10), times: ["11:00", "12:00"] }];
      await flow.booking();
      await expect(page.getByRole("button", { name: "1:30 AM EDT", exact: true })).toBeVisible();
      const est = page.getByRole("button", { name: "1:30 AM EST", exact: true });
      await est.click();
      await page.getByRole("button", { name: "Next", exact: true }).last().click();
      await expect(page.getByText(/Slot 1:30 AM EST is reserved/)).toBeVisible();
      await flow.details();
      await page.getByRole("button", { name: "Review before payment", exact: true }).click();
      await expect(page.getByText(/1:30 AM EST \(America\/New_York\)/)).toBeVisible();
      await page.reload();
      await expect(page.getByText(/Slot 1:30 AM EST is reserved/)).toBeVisible();
      await flow.payment();
      expect((await hold(page)).startTimeUTC).toBe(`${first.toISOString().slice(0, 10)}T06:30:00.000Z`);
    });
  });
});
