const { evaluateBrowserTask } = require("./fixtures/browser-task.cjs");
const { test, expect } = require("@playwright/test");
const http = require("node:http");

test.use({ javaScriptEnabled: true, viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL]);
});

const collectConsoleErrors = (page) => {
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return errors;
};

const appReports = (errors) => errors.filter((text) => !text.startsWith("Failed to load resource"));
const settle = (page) => evaluateBrowserTask(page, () => new Promise((resolve) => setTimeout(resolve, 500)));

for (const route of ["/", "/benchmarks", "/terms"]) {
  test(`leaving ${route} while its content is loading reports no error`, async ({ page }) => {
    const held = [];
    let holding = true;
    await page.route("**/api/content/**", async (request) => {
      if (!holding) return request.fallback();
      held.push(request);
    });
    const errors = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(`${message.text()} @ ${page.url()}`);
    });
    page.on("pageerror", (error) => errors.push(`${error.message} @ ${page.url()}`));

    await page.goto(route);
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await page.goto("/contact");
    await expect(page.locator("main h1").first()).toBeVisible();
    holding = false;
    await Promise.all(held.map((request) => request.fallback().catch(() => {})));

    expect(errors).toEqual([]);
  });
}

test("a content failure while the visitor stays on the page is still reported", async ({ page }) => {
  await page.route("**/api/content/terms", (request) => request.abort("failed"));
  const errors = collectConsoleErrors(page);

  await page.goto("/terms");

  await expect.poll(() => errors.some((text) => text.startsWith("TypeError: Failed to fetch"))).toBe(true);
});

const startTermsServer = async (respond) => {
  const sockets = new Set();
  const server = http.createServer((request, response) => respond(response));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/api/content/terms`,
    close: async () => {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

const leaveTermsMidBody = async (page, respond) => {
  const server = await startTermsServer(respond);
  try {
    await page.route("**/api/content/terms", (request) => request.continue({ url: server.url }));
    const errors = collectConsoleErrors(page);
    const headersReceived = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/content/terms");
    await page.goto("/terms");
    await headersReceived;
    await page.goto("/contact");
    await expect(page.locator("main h1").first()).toBeVisible();
    return errors;
  } finally {
    await server.close();
  }
};

test("an error response cut off by leaving the page is still reported", async ({ page }) => {
  const errors = await leaveTermsMidBody(page, (response) => {
    response.writeHead(503, { "content-type": "application/json" });
    response.write('{"ok":false,');
  });

  await expect.poll(() => errors.some((text) => text.includes("Public content could not be loaded."))).toBe(true);
});

test("a successful response cut off by leaving the page reports no error", async ({ page }) => {
  const errors = await leaveTermsMidBody(page, (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"ok":true,"data":');
  });
  await settle(page);

  expect(errors).toEqual([]);
});

const unavailable = { status: 503, json: { ok: false, error: "Booking availability unavailable." } };
const availabilityFailed = "Booking availability took too long to load.";

test("leaving the booking page during an availability retry reports no error while staying reports 503 once", async ({
  page,
}) => {
  const held = [];
  let failures = 0;
  await page.route("**/api/bookingAvailability", (request) => {
    if (failures++ < 3) return request.fulfill(unavailable);
    held.push(request);
  });
  const errors = collectConsoleErrors(page);
  await page.goto("/booking");
  await expect.poll(() => held.length).toBe(1);
  await page.goto("/contact");
  await expect(page.locator("main h1").first()).toBeVisible();
  await Promise.all(held.map((request) => request.fallback().catch(() => {})));
  await settle(page);
  expect(appReports(errors)).toEqual([]);

  await page.unroute("**/api/bookingAvailability");
  await page.route("**/api/bookingAvailability", (request) => request.fulfill(unavailable));
  await page.goto("/booking");
  await expect(page.getByText(availabilityFailed, { exact: true })).toBeVisible();
  await settle(page);
  expect(appReports(errors)).toHaveLength(1);
  expect(appReports(errors)[0]).toContain("Booking availability unavailable.");
});

test("upgrade eligibility leave suppresses abort noise while 503 reports once and 404 stays quiet", async ({ page }) => {
  await page.route("**/api/content/upgrade-link?*", (request) =>
    request.fulfill({
      json: {
        ok: true,
        data: { title: "Upgrade to Performance Vertex Max", targetPackage: { title: "Performance Vertex Max", price: "$99.95" } },
      },
    }),
  );
  const checkOrder = async () => {
    await page.goto("/upgrade/max");
    await page.getByPlaceholder("Email used on the original booking").fill("client@example.com");
    await page.getByPlaceholder("e.g. 1a2b3c4d5e6f7g8h9i").fill("order-123");
    await page.getByRole("button", { name: "Check eligibility", exact: true }).click();
  };

  const held = [];
  await page.route("**/api/ref/getUpgradeInfo", (request) => held.push(request));
  const errors = collectConsoleErrors(page);
  await checkOrder();
  await expect.poll(() => held.length).toBe(1);
  await page.goto("/contact");
  await expect(page.locator("main h1").first()).toBeVisible();
  await Promise.all(held.map((request) => request.fallback().catch(() => {})));
  await settle(page);
  expect(appReports(errors)).toEqual([]);

  await page.unroute("**/api/ref/getUpgradeInfo");
  await page.route("**/api/ref/getUpgradeInfo", (request) =>
    request.fulfill({ status: 404, json: { ok: false, error: "Order lookup answered 404." } }),
  );
  await checkOrder();
  await expect(page.getByText("Order lookup answered 404.", { exact: true })).toBeVisible();
  await settle(page);
  expect(appReports(errors)).toEqual([]);

  await page.unroute("**/api/ref/getUpgradeInfo");
  await page.route("**/api/ref/getUpgradeInfo", (request) =>
    request.fulfill({ status: 503, json: { ok: false, error: "Order lookup answered 503." } }),
  );
  await checkOrder();
  await expect(page.getByText("Order lookup answered 503.", { exact: true })).toBeVisible();
  await settle(page);
  expect(appReports(errors)).toHaveLength(1);
  expect(appReports(errors)[0]).toContain("Order lookup answered 503.");
});
