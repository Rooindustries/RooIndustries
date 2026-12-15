const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const { test, expect, declineCookies } = require("./fixtures/booking-flow.cjs");
const { singleFileZip } = require("./fixtures/download-zip.cjs");

test.skip(process.env.TOOLING_API_ROUTES !== "1", "Select the writable fixture with npm run test:api:routes.");
test.use({ javaScriptEnabled: true, trace: "off", video: "off" });

const booking = {
  _type: "booking",
  _id: "booking.fixture-download",
  status: "completed",
  email: "download@fixture.invalid",
};

let apiFixture;
test.beforeAll(async () => {
  apiFixture = await import("./fixtures/api-routes.mjs");
});

test.beforeEach(async ({ page, context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL, apiFixture.apiFixtureOrigin(baseURL)]);
  await apiFixture.configureApiFixture(baseURL, { reset: true, bookingDocuments: [booking] });
  await page.goto("/downloads/utilities");
  await declineCookies(page);
});

test.afterEach(async ({ baseURL }) => {
  await apiFixture.configureApiFixture(baseURL, { reset: true });
});

const submit = async (page, email = booking.email) => {
  await page.getByLabel("Booking email", { exact: true }).fill(email);
  await page.getByLabel("Order ID", { exact: true }).fill(booking._id);
  const validation = page.waitForResponse("**/api/downloads/validate");
  await page.getByRole("button", { name: "Verify and Download", exact: true }).click();
  const response = await validation;
  expect(response.request().method()).toBe("POST");
  return response;
};

test("a paid booking downloads the signed ZIP and can resume it after the gate cookie is cleared", async ({
  page, context, baseURL,
}, testInfo) => {
  const edge = apiFixture.apiFixtureOrigin(baseURL);
  let localUrl;
  await page.route("**/api/downloads/file", async (route) => {
    expect(route.request().method()).toBe("GET");
    expect(Boolean((await route.request().headerValue("cookie"))?.includes("download_access="))).toBe(true);
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(307);
    const headers = response.headers();
    expect(headers["cache-control"]).toBe("private, no-store");
    expect(headers["set-cookie"]).toMatch(/max-age=0/i);
    const url = new URL(headers.location);
    expect(url.origin).toBe("https://fixture.cloudfront.net");
    expect(url.pathname).toBe("/downloads/utilities.zip");
    localUrl = edge + url.pathname + url.search;
    await route.fulfill({ response, headers: { ...headers, location: localUrl } });
  });
  const downloaded = page.waitForEvent("download");
  const validation = await submit(page);
  expect(validation.status()).toBe(200);
  expect((await validation.json()).downloadUrl).toBe("/api/downloads/file");
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("utilities.zip");
  const saved = testInfo.outputPath("utilities.zip");
  await file.saveAs(saved);
  const bytes = await fs.readFile(saved);
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  expect(digest(bytes)).toBe(digest(singleFileZip()));
  expect((await context.cookies()).some((cookie) => cookie.name === "download_access")).toBe(false);
  const replay = await page.request.get("/api/downloads/file", { maxRedirects: 0 });
  expect(replay.status()).toBe(403);
  const range = await page.request.get(localUrl, { headers: { Range: "bytes=7-33" }, maxRedirects: 0 });
  expect(range.status()).toBe(206);
  expect(range.headers()["content-range"]).toBe(`bytes 7-33/${bytes.length}`);
  expect(await range.body()).toEqual(bytes.subarray(7, 34));
  const tampered = new URL(localUrl);
  tampered.searchParams.set("Expires", String(Number(tampered.searchParams.get("Expires")) + 1));
  expect((await page.request.get(tampered.href, { maxRedirects: 0 })).status()).toBe(403);
});

test("turbo multi-stream download writes the verified ZIP through File System Access API and clears the gate cookie", async ({
  page, context, baseURL,
}) => {
  const edge = apiFixture.apiFixtureOrigin(baseURL);
  const expectedBytes = singleFileZip();
  await page.addInitScript(() => {
    window.__turboCapture = { writes: [], closed: false, aborted: false };
    window.showSaveFilePicker = async (opts) => {
      window.__turboCapture.suggestedName = opts?.suggestedName || "";
      return {
        async createWritable() {
          return {
            async write({ position, data }) {
              window.__turboCapture.writes.push({
                position,
                bytes: Array.from(new Uint8Array(data)),
              });
            },
            async close() {
              window.__turboCapture.closed = true;
            },
            async abort() {
              window.__turboCapture.aborted = true;
            },
          };
        },
      };
    };
  });
  await page.goto("/downloads/utilities");
  await declineCookies(page);

  await page.route("**/api/downloads/file", async (route) => {
    expect(route.request().headers()["x-roo-download-mode"]).toBe("turbo");
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const headers = response.headers();
    expect(headers["cache-control"]).toBe("private, no-store");
    expect(headers["set-cookie"]).toMatch(/max-age=0/i);
    const payload = await response.json();
    const signed = new URL(payload.url);
    expect(signed.origin).toBe("https://fixture.cloudfront.net");
    await route.fulfill({
      response,
      body: JSON.stringify({ ...payload, url: edge + signed.pathname + signed.search }),
    });
  });

  await page.getByLabel("Booking email", { exact: true }).fill(booking.email);
  await page.getByLabel("Order ID", { exact: true }).fill(booking._id);
  const turboButton = page.getByRole("button", { name: "Turbo Download (Multi-Stream)", exact: true });
  await expect(turboButton).toBeVisible();
  await turboButton.click();

  await expect(page.locator("main").getByRole("status")).toContainText(/Download complete/i);
  const capture = await page.evaluate(() => window.__turboCapture);
  expect(capture.suggestedName).toBe("utilities.zip");
  expect(capture.closed).toBe(true);
  expect(capture.aborted).toBe(false);
  const assembled = Buffer.alloc(expectedBytes.length);
  for (const write of capture.writes) {
    Buffer.from(write.bytes).copy(assembled, write.position);
  }
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  expect(digest(assembled)).toBe(digest(expectedBytes));
  expect((await context.cookies()).some((cookie) => cookie.name === "download_access")).toBe(false);
});

test("a booking revoked after verification cannot reach the signed ZIP", async ({ page, baseURL }) => {
  await page.route("**/api/downloads/file", async (route) => {
    await apiFixture.configureApiFixture(baseURL, { bookingDocuments: [{ ...booking, status: "refunded" }] });
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.headers().location).toBeUndefined();
    await route.fulfill({ response });
  });
  const file = page.waitForResponse("**/api/downloads/file");
  expect((await submit(page)).status()).toBe(200);
  expect((await file).status()).toBe(400);
});

for (const [status, email, code] of [["pending", booking.email, 400], ["completed", "wrong@fixture.invalid", 404]]) {
  test(`denies ${status} booking with ${code} and no file request`, async ({ page, context, baseURL }) => {
    await apiFixture.configureApiFixture(baseURL, { bookingDocuments: [{ ...booking, status }] });
    let requested = false;
    await page.route("**/api/downloads/file", (route) => {
      requested = true;
      return route.abort();
    });
    expect((await submit(page, email)).status()).toBe(code);
    await expect(page.locator("main").getByRole("alert")).toBeVisible();
    expect((await context.cookies()).some((cookie) => cookie.name === "download_access")).toBe(false);
    expect(requested).toBe(false);
  });
}
