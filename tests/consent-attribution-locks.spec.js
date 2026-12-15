const {
  test,
  expect,
  cookieBanner: banner,
  declineCookies,
  openCookieSettings,
} = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", reducedMotion: "reduce", actionTimeout: 10000 });

const decodeCookie = (value) =>
  JSON.parse(Buffer.from(String(value || ""), "base64url").toString("utf8"));

const readAttrCookies = async (context) => {
  const cookies = await context.cookies();
  const out = {};
  for (const cookie of cookies) {
    if (cookie.name === "roo_attr" || cookie.name === "roo_attr_last") {
      out[cookie.name] = decodeCookie(cookie.value);
    }
  }
  return out;
};

const journey = (id, capturedAt, extra = {}) => ({
  version: 2,
  journeyId: id,
  firstTouch: { capturedAt, landingPath: "/", ...extra },
  lastTouch: { capturedAt, landingPath: "/", ...extra },
});

const waitForTabPresence = async (page, minTabs) => {
  await expect.poll(async () => page.evaluate(async () => {
    const state = await navigator.locks.query();
    return (state.held || []).filter((lock) => String(lock?.name || "").startsWith("roo_attr_tab:")).length;
  })).toBeGreaterThanOrEqual(minTabs);
};

test("Accept holds Level 1 cookie lock through peer acknowledgment and clears peer session", async ({
  page,
  context,
}) => {
  const tabA = page;
  await tabA.addInitScript(() => {
    const OrigBC = window.BroadcastChannel;
    window.__ackHeld = false;
    window.__releaseAck = null;
    window.BroadcastChannel = class GateAckBC extends OrigBC {
      postMessage(msg) {
        if (msg?.type === "session_attribution_promoted_ack") {
          window.__ackHeld = true;
          new Promise((resolve) => {
            window.__releaseAck = resolve;
          }).then(() => super.postMessage(msg));
          return;
        }
        return super.postMessage(msg);
      }
    };
  });

  await tabA.goto("/referrals/login");
  await expect(banner(tabA)).toBeVisible();
  const touchA = journey("22222222-2222-4222-8222-222222222222", "2026-11-25T10:00:00.000Z", { source: "peerFirst" });
  await tabA.evaluate((value) => {
    sessionStorage.setItem("sales_attribution", JSON.stringify(value));
  }, touchA);

  const tabB = await context.newPage();
  await tabB.goto("/referrals/login");
  await expect(banner(tabB)).toBeVisible();
  const touchB = journey("33333333-3333-4333-8333-333333333333", "2026-11-25T10:02:00.000Z", {
    source: "initiatorLast",
  });
  await tabB.evaluate((value) => {
    sessionStorage.setItem("sales_attribution", JSON.stringify(value));
  }, touchB);
  await waitForTabPresence(tabB, 2);

  await banner(tabB).getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => tabA.evaluate(() => window.__ackHeld)).toBe(true);

  const lockHeldBeforeAck = await tabA.evaluate(async () => {
    const state = await navigator.locks.query();
    return (state.held || []).some((lock) => lock.name === "roo_sales_attribution_cookie");
  });
  expect(lockHeldBeforeAck).toBe(true);

  await tabA.evaluate(() => window.__releaseAck?.());
  await expect(banner(tabB)).toHaveCount(0);
  await expect.poll(async () => tabA.evaluate(() => sessionStorage.getItem("sales_attribution"))).toBeNull();
  const cookies = await readAttrCookies(context);
  expect(cookies.roo_attr?.firstTouch?.source).toBe("peerFirst");
  expect(cookies.roo_attr_last?.lastTouch?.source).toBe("initiatorLast");
});

test("cookie refusal during Accept keeps peer session attribution intact", async ({ page, context }) => {
  await context.addInitScript(() => {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get() {
        return desc.get.call(this);
      },
      set() {
        return "";
      },
    });
  });

  const tabA = page;
  await tabA.goto("/referrals/login");
  await expect(banner(tabA)).toBeVisible();
  const touchA = journey("11111111-1111-4111-8111-111111111111", "2026-11-25T10:00:00.000Z", { source: "peerA" });
  await tabA.evaluate((value) => {
    sessionStorage.setItem("sales_attribution", JSON.stringify(value));
  }, touchA);

  const tabB = await context.newPage();
  await tabB.goto("/referrals/login");
  await expect(banner(tabB)).toBeVisible();
  await waitForTabPresence(tabB, 2);

  await banner(tabB).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(banner(tabB)).toHaveCount(0);
  await tabA.waitForTimeout(400);

  expect(await readAttrCookies(context)).toEqual({});
  const sessionA = await tabA.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution") || "null"));
  const sessionB = await tabB.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution") || "null"));
  expect(sessionA?.lastTouch?.source).toBe("peerA");
  expect(sessionB?.lastTouch?.source).toBe("peerA");
});

test("denied attribution writes wait on Level 1 cookie lock before writing sessionStorage", async ({
  page,
  context,
}) => {
  await page.goto("/referrals/login");
  await declineCookies(page);
  await expect(banner(page)).toHaveCount(0);

  const holder = await context.newPage();
  await holder.goto("/referrals/login");
  await holder.evaluate(() => {
    window.__level1Held = false;
    window.__releaseLevel1 = null;
    navigator.locks.request(
      "roo_sales_attribution_cookie",
      () =>
        new Promise((resolve) => {
          window.__level1Held = true;
          window.__releaseLevel1 = resolve;
        }),
    );
  });
  await expect.poll(() => holder.evaluate(() => window.__level1Held)).toBe(true);

  const writer = await context.newPage();
  await writer.goto("/packages?utm_source=lockedwrite&utm_campaign=level1");
  await writer.waitForTimeout(400);
  expect(await writer.evaluate(() => sessionStorage.getItem("sales_attribution"))).toBeNull();

  await holder.evaluate(() => window.__releaseLevel1?.());
  await expect.poll(async () =>
    writer.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution") || "null")?.lastTouch?.source || null),
  ).toBe("lockedwrite");
});

test("Accept promotes legacy v1 session journeys to v2 cookies and strips reserved ad tags", async ({
  page,
  context,
}) => {
  await page.goto("/referrals/login");
  await expect(banner(page)).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem(
      "sales_attribution",
      JSON.stringify({
        version: 1,
        journeyId: "44444444-4444-4444-8444-444444444444",
        capturedAt: "2026-11-20T09:00:00.000Z",
        landingPath: "/packages",
        source: "google",
        creatorCode: "gads-max",
      }),
    );
  });

  await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(banner(page)).toHaveCount(0);

  await expect.poll(async () => readAttrCookies(context)).toMatchObject({
    roo_attr: {
      version: 2,
      journeyId: "44444444-4444-4444-8444-444444444444",
      firstTouch: { landingPath: "/packages", source: "google" },
    },
    roo_attr_last: {
      journeyId: "44444444-4444-4444-8444-444444444444",
      lastTouch: { landingPath: "/packages", source: "google" },
    },
  });
  const cookies = await readAttrCookies(context);
  expect(cookies.roo_attr.firstTouch.creatorCode).toBeUndefined();
  expect(cookies.roo_attr_last.lastTouch.creatorCode).toBeUndefined();
});

test("Reset and Decline clear all tracking cookies under full localStorage quota and Accept recovers cleanly", async ({
  page,
  context,
}) => {
  await page.goto("/packages?utm_source=quota_src&utm_campaign=quota_camp");
  await expect(banner(page)).toBeVisible();
  await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await readAttrCookies(context)).roo_attr?.firstTouch?.source).toBe("quota_src");

  await page.evaluate(() => {
    localStorage.removeItem("roo-consent-epoch");
    document.cookie = "_fbp=fb.1.1700000000000.123456; Path=/; Max-Age=3600; SameSite=Lax";
    document.cookie = "_fbc=fb.1.1700000000000.abcdef; Path=/; Max-Age=3600; SameSite=Lax";
    window.__origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function fullQuota(key, value) {
      if (this === window.localStorage) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return window.__origSetItem.call(this, key, value);
    };
  });

  await openCookieSettings(page);
  await expect(banner(page)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("roo-consent"))).toBeNull();
  const afterResetCookies = (await context.cookies()).map((c) => c.name);
  for (const name of ["roo_attr", "roo_attr_last", "_fbp", "_fbc"]) {
    expect(afterResetCookies).not.toContain(name);
  }
  const sessionAfterReset = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem("sales_attribution") || "null"),
  );
  expect(sessionAfterReset?.firstTouch?.source).toBe("quota_src");

  await page.evaluate(() => {
    Storage.prototype.setItem = window.__origSetItem;
  });
  await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await readAttrCookies(context)).roo_attr?.firstTouch?.source).toBe("quota_src");
  await page.reload();
  await expect(banner(page)).toHaveCount(0);
});

test("Reset waits on Level 1 cookie lock and preserves journey to session before clearing cookies", async ({
  page,
  context,
}) => {
  await page.goto("/packages?utm_source=locked_reset&utm_campaign=hold_l1");
  await expect(banner(page)).toBeVisible();
  await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await readAttrCookies(context)).roo_attr?.firstTouch?.source).toBe("locked_reset");

  const holder = await context.newPage();
  await holder.goto("/referrals/login");
  await holder.evaluate(() => {
    window.__l1Held = false;
    window.__releaseL1 = null;
    navigator.locks.request(
      "roo_sales_attribution_cookie",
      () =>
        new Promise((resolve) => {
          window.__l1Held = true;
          window.__releaseL1 = resolve;
        }),
    );
  });
  await expect.poll(() => holder.evaluate(() => window.__l1Held)).toBe(true);

  const resetter = await context.newPage();
  await resetter.goto("/packages");
  await resetter.getByRole("button", { name: "Cookie settings", exact: true }).click();
  await resetter.waitForTimeout(400);
  expect((await readAttrCookies(context)).roo_attr?.firstTouch?.source).toBe("locked_reset");

  await holder.evaluate(() => window.__releaseL1?.());
  await expect(banner(resetter)).toBeVisible();
  expect(await readAttrCookies(context)).toEqual({});
  const preserved = await resetter.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution") || "null"));
  expect(preserved?.firstTouch?.source).toBe("locked_reset");
});
