const { waitForRouteCommitted } = require("./fixtures/react-hydration.cjs");
const { test, expect, cookieBanner, settleIdle } = require("./fixtures/booking-flow.cjs");

const bookingUrl = /\/booking(\?package=[a-z-]+)?$/;
const firstBookingLink = (page) => page.locator('a[href^="/booking"]').first();
const expectPackage = (page, title) => expect(page.locator(".ri-booking-package-title")).toHaveText(title);

test.use({
  javaScriptEnabled: true,
  timezoneId: "Asia/Kolkata",
  reducedMotion: "reduce",
  actionTimeout: 10000,
  navigationTimeout: 30000,
  trace: "off",
  video: "off",
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const layout = window.__bookingDialogLayout = { shifts: [], sizes: [] };
    const selector = '[role="dialog"].ri-booking';
    const watched = new WeakSet();
    const sizeObserver = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (!target.isConnected) continue;
        layout.sizes.push({
          time: performance.now(),
          width: Math.round(contentRect.width),
          height: Math.round(contentRect.height),
        });
      }
    });
    new MutationObserver(() => {
      const dialog = document.querySelector(selector);
      if (!dialog || watched.has(dialog)) return;
      watched.add(dialog);
      sizeObserver.observe(dialog);
    }).observe(document, { childList: true, subtree: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        layout.shifts.push({
          value: entry.value,
          time: entry.startTime,
          hadRecentInput: entry.hadRecentInput,
          sources: entry.sources.map((source) => {
            const node = source.node?.nodeType === Node.TEXT_NODE ? source.node.parentElement : source.node;
            return { dialog: Boolean(node?.closest(selector)) };
          }),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
});

function watchErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || /hydrat|server html|getServerSnapshot|#418/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  return errors;
}

function sessionCls(shifts) {
  let cls = 0;
  let session = 0;
  let sessionStart = 0;
  let lastShift = 0;
  for (const shift of shifts) {
    if (shift.hadRecentInput) continue;
    if (shift.time - lastShift > 1000 || shift.time - sessionStart > 5000) {
      session = 0;
      sessionStart = shift.time;
    }
    session += shift.value;
    lastShift = shift.time;
    cls = Math.max(cls, session);
  }
  return cls;
}

function grewOpenFromNothing(layout) {
  const first = layout.sizes.find((size) => size.width > 0 && size.height > 0);
  return Boolean(first) && layout.sizes.some((size) =>
    size.width > first.width + 10 && size.height > first.height + 10);
}

async function settledDialogLayout(page) {
  await page.waitForFunction(() => {
    const { sizes } = window.__bookingDialogLayout;
    return sizes.length > 0 && performance.now() - sizes.at(-1).time >= 800;
  }, null, { polling: 100 });
  const layout = await page.evaluate(() => window.__bookingDialogLayout);
  layout.cls = sessionCls(layout.shifts);
  layout.dialogShifts = layout.shifts.filter((shift) => shift.sources.some((source) => source.dialog));
  return layout;
}

const focusIsInDialog = (page) =>
  page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"].ri-booking')));

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`${viewport.width}px`, () => {
    test.use({ viewport });

    test("direct load of /booking does not shift and keeps the cookie banner away until closed", async ({
      page, flow,
    }) => {
      void flow;
      const errors = watchErrors(page);
      await page.goto("/booking");
      await expect(page.getByRole("button", { name: /^Earliest available:/ })).toBeVisible();
      await settleIdle(page);
      const layout = await settledDialogLayout(page);
      expect(grewOpenFromNothing(layout)).toBe(false);
      expect(layout.dialogShifts).toEqual([]);
      expect(layout.cls).toBeLessThan(0.1);
      await expect(cookieBanner(page)).toHaveCount(0);
      expect(await focusIsInDialog(page)).toBe(true);
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(cookieBanner(page)).toBeVisible();
      expect(errors).toEqual([]);
    });

    test("opening booking from home animates open cleanly without shifting after reload", async ({ page, flow }) => {
      void flow;
      const errors = watchErrors(page);
      await page.goto("/");
      await waitForRouteCommitted(page);
      await expect(cookieBanner(page)).toBeVisible();
      await page.evaluate(() => Object.assign(window.__bookingDialogLayout, { shifts: [], sizes: [] }));
      await firstBookingLink(page).click();
      await expect(page).toHaveURL(bookingUrl);
      await expectPackage(page, "Performance Vertex Overhaul");
      await expect(page.getByRole("button", { name: /^Earliest available:/ })).toBeVisible();
      const layout = await settledDialogLayout(page);
      expect(grewOpenFromNothing(layout)).toBe(true);
      await expect(cookieBanner(page)).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("button", { name: /^Earliest available:/ })).toBeVisible();
      const direct = await settledDialogLayout(page);
      const [opened, reloaded] = [layout.sizes.at(-1), direct.sizes.at(-1)];
      expect(Math.abs(opened.width - reloaded.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(opened.height - reloaded.height)).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
    });

    test("direct load of /payment-success does not shift and Max dialog shows no refund warning", async ({
      page, flow,
    }) => {
      const errors = watchErrors(page);
      await page.goto("/payment-success");
      await expect(page.getByRole("heading", { level: 1, name: "Looking for your booking?", exact: true })).toBeVisible();
      const layout = await settledDialogLayout(page);
      expect(layout.dialogShifts).toEqual([]);
      expect(layout.cls).toBeLessThan(0.1);

      await page.goto("/packages");
      await page.locator(".ri-package-card", { hasText: "Performance Vertex Max" }).getByRole("link", { name: "Book Now" }).click();
      await expect(page).toHaveURL(/\/booking\?package=max$/);
      const dialog = page.locator('[role="dialog"].ri-booking');
      await expect(dialog.getByText(/Refunds will not be issued/)).toHaveCount(0);
      await flow.review("/booking?package=max");
      await expect(dialog.getByText(/Refunds will not be issued/)).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  });
}
