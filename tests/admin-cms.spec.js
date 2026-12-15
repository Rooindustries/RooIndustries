const { test, expect } = require("@playwright/test");
const { fixturePort } = require("./fixtures/fixture-ports.cjs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { CONTENT_TYPES } = require("../src/lib/cms/contentSchema.js");
const { PUBLIC_CONTENT_RESOURCES } = require("../src/lib/publicContentQueries.js");
const { ALL_PUBLIC_ROUTES } = require("../src/lib/routes.js");
const fieldContract = require("./fixtures/cms-field-contract.cjs");
const { withoutCanonicalUrl } = require("../scripts/lib/rsc-canonical-url.cjs");
const {
  ADMIN_KEY, EMAIL, PASSWORD, cms, login, choose, prepareAdminContext,
} = require("./fixtures/admin-content.cjs");

const HERO_ID = "tooling-hero";
const UNUSED_NOTE = "Not shown on the site yet. Edits here won't appear.";

const hero = async (page) => {
  await choose(page, "Hero Section");
  await expect(page.getByLabel("Main Heading (Line 1)", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Editor", exact: true })).toHaveAttribute("aria-busy", "false");
};
const openReferrals = async (page) => {
  await page.goto("/admin/referrals");
  await page.getByLabel("Admin key", { exact: true }).fill(ADMIN_KEY);
  await page.getByRole("button", { name: "Open editor", exact: true }).click();
  await expect(page.getByRole("button", { name: "Load more creators", exact: true })).toBeVisible();
};
const creators = (request) => request.get("/api/admin/referral-creators?limit=100", {
  headers: { "x-admin-key": ADMIN_KEY },
}).then(async (response) => {
  expect(response.ok()).toBe(true);
  return (await response.json()).creators;
});
const selectCreator = async (page, creator) => {
  await page.locator("aside").getByRole("button").filter({ hasText: creator.referral_code }).click();
  await expect(page.getByRole("heading", { name: creator.name, exact: true })).toBeVisible();
};
const hold = async (page, pattern, { forward = true, method, reply } = {}) => {
  let release;
  let seen;
  let finished;
  const blocked = new Promise((resolve) => { release = resolve; });
  const arrived = new Promise((resolve) => { seen = resolve; });
  const completed = new Promise((resolve) => { finished = resolve; });
  const handler = async (route) => {
    if (method && route.request().method() !== method) return route.fallback();
    const response = forward && !reply ? await route.fetch() : null;
    seen(response);
    await blocked;
    try {
      if (reply) await route.fulfill(reply);
      else if (response) await route.fulfill({ response });
      else await route.abort("timedout");
    } catch {
      return;
    } finally {
      finished();
    }
  };
  await page.route(pattern, handler);
  let released = false;
  return {
    arrived,
    release: async () => {
      if (released) return;
      released = true;
      release();
      await completed;
      await page.unroute(pattern, handler);
    },
  };
};

test.beforeEach(prepareAdminContext);

test("public fixture HTML and API endpoints return 200", async ({ request }) => {
  test.skip(process.env.ROO_TEST_DEV === "1", "Public checks require a production build.");
  for (const pathname of [...ALL_PUBLIC_ROUTES.filter((p) => p !== "/tourney"), "/upgrade/fixture-upgrade", "/downloads/fixture-download"]) {
    const response = await request.get(pathname);
    expect(response.status(), pathname).toBe(200);
    expect(await response.text()).toContain("<!DOCTYPE html>");
  }
  const packages = await cms(request, "/api/admin/content/documents?type=package");
  const firstPackage = await cms(request, `/api/admin/content/documents/${packages.documents[0]._id}`);
  for (const resource of PUBLIC_CONTENT_RESOURCES) {
    const query = resource === "package"
      ? `?title=${encodeURIComponent(firstPackage.document.title)}`
      : resource === "upgrade-link" ? "?slug=fixture-upgrade" : "";
    expect((await request.get(`/api/content/${resource}${query}`)).status(), resource).toBe(200);
  }
  expect((await request.get("/api/bookingAvailability")).status()).toBe(200);
});

for (const route of ["/", "/packages"]) {
  test(`the first visit after a publish keeps its query string out of ${route}`, async ({ request }, testInfo) => {
    test.skip(process.env.ROO_TEST_DEV === "1", "Prebuilt pages need a production build.");
    const manifest = JSON.parse(await fs.readFile(path.join(testInfo.config.metadata.toolingDistDir, "prerender-manifest.json"), "utf8"));
    const revalidateSeconds = manifest.routes[route].initialRevalidateSeconds === false ? 31536000 : manifest.routes[route].initialRevalidateSeconds;
    const original = await cms(request, "/api/admin/content/documents/tooling-about");
    await cms(request, "/api/admin/content/publish", {
      operation: "replace", type: "about", documentId: "tooling-about", expectedRevision: original.revision, document: original.document,
    });
    const probe = `leakprobe${randomUUID()}`;
    const response = await request.fetch(`${route}?ref=${probe}&gclid=${probe}`, { method: "GET", headers: { accept: "text/html" }, maxRedirects: 0 });
    await response.body();
    expect(response.status()).toBe(200);
    const deadline = Date.now() + 30000;
    let page;
    do {
      if (page) await new Promise((resolve) => setTimeout(resolve, 1000));
      page = await request.get(route, { headers: { accept: "text/html" } });
    } while (page.headers()["x-nextjs-cache"] !== "HIT" && Date.now() < deadline);
    expect(page.headers()["x-nextjs-cache"]).toBe("HIT");
    expect(page.headers()["cache-control"] ?? "").toMatch(new RegExp(`^s-maxage=${revalidateSeconds}(,|$)`));
    expect(withoutCanonicalUrl(await page.text()).includes("leakprobe")).toBe(false);
  });
}

test.describe("CMS field contract", () => {
  test.afterEach(async ({ request }) => {
    expect((await request.post(`http://127.0.0.1:${fixturePort("TOOLING_ADMIN_CONTROL_PORT")}/reset-content`)).ok()).toBe(true);
  });

  test("every schema field has an explicit rendered, internal or unused contract", async () => {
    for (const schema of CONTENT_TYPES) {
      const fields = fieldContract.schemaFields(schema.fields);
      for (const { field, path: fieldPath } of fields) {
        if (fieldContract.operationalReadOnly[schema.name]?.includes(fieldPath)) {
          expect(field.readOnly).toBe(true);
          continue;
        }
        const usage = fieldContract.classify(schema.name, fieldPath);
        const internal = fieldContract.internal[schema.name]?.[fieldPath];
        if (fieldContract.overrideKeys[schema.name]?.includes(fieldPath)) {
          expect(usage).toBe("RENDERED");
          expect(field.overrideKey).toBe(true);
        }
        if (usage === "RENDERED") expect(field.readOnly).not.toBe(true);
        if (internal) {
          expect(internal.consumer).toMatch(/^src\/.+:\d+$/);
          expect(field.readOnly).not.toBe(true);
        }
        if (usage === "UNUSED") {
          expect(field).toMatchObject({ unusedOnSite: true, readOnly: true, preserveStoredValue: true, description: UNUSED_NOTE });
        }
      }
      for (const fieldPath of [...(fieldContract.rendered[schema.name] || []), ...(fieldContract.unused[schema.name] || []), ...Object.keys(fieldContract.internal[schema.name] || {})]) {
        expect(fields.some((item) => item.path === fieldPath), `Stale CMS field contract: ${schema.name}.${fieldPath}`).toBe(true);
      }
    }
  });

  test("published edits reach public content readers and rendered pages", async ({ page, request }) => {
    const marker = `cms-live-${randomUUID().slice(0, 8)}`;
    const originals = [];
    let testFailed = true;
    try {
      for (const [id, type, field, resource] of [
        [HERO_ID, "hero", "headingLine1", "hero"],
        ["tooling-about", "about", "recordTitle", "about"],
        ["tooling-services", "services", "benchMetricLabel", "services"],
        ["tooling-meetTheTeam", "meetTheTeam", "heroTitle", "team"],
      ]) {
        const current = await cms(request, `/api/admin/content/documents/${id}`);
        const nextValue = `${marker}-${type}`;
        await cms(request, "/api/admin/content/publish", {
          operation: "replace",
          type,
          documentId: id,
          expectedRevision: current.revision,
          document: { ...current.document, [field]: nextValue },
        });
        originals.push([id, type, current.document]);
        await expect.poll(async () => {
          const res = await request.get(`/api/content/${resource}`);
          return res.ok() ? (await res.json()).data?.[field] : "";
        }, { timeout: 15000 }).toBe(nextValue);
      }
      await expect.poll(async () => {
        const res = await request.get("/meet-the-team", { headers: { accept: "text/html" } });
        return res.ok() ? (await res.text()).includes(`${marker}-meetTheTeam`) : false;
      }, { timeout: 20000, intervals: [500, 1000] }).toBe(true);
      await page.goto("/meet-the-team");
      await expect(page.getByText(`${marker}-meetTheTeam`, { exact: true }).first()).toBeVisible();
      testFailed = false;
    } finally {
      let restoreError = null;
      for (const [id, type, document] of originals) {
        try {
          const latest = await cms(request, `/api/admin/content/documents/${id}`);
          await cms(request, "/api/admin/content/publish", {
            operation: "replace",
            type,
            documentId: id,
            expectedRevision: latest.revision,
            document,
          });
        } catch (error) {
          restoreError ??= error;
        }
      }
      if (!testFailed && restoreError) throw restoreError;
    }
  });

  test("publishing the owner recipient changes real booking notifications", async ({ page, request }) => {
    const schema = CONTENT_TYPES.find((type) => type.name === "bookingSettings");
    const id = schema.fixedId;
    const original = await cms(request, `/api/admin/content/documents/${id}`);
    await login(page);
    await choose(page, schema.title);
    const recipient = page.getByLabel("Booking Owner Email", { exact: true });
    const email = `owner-${randomUUID()}@fixture.invalid`;
    await recipient.fill(email);
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Published. The live site" })).toBeVisible();
    expect((await cms(request, `/api/admin/content/documents/${id}`)).document.ownerEmail).toBe(email);
    const notification = await request.post(`http://127.0.0.1:${fixturePort("TOOLING_ADMIN_CONTROL_PORT")}/owner-notification`);
    expect(notification.ok(), await notification.text()).toBe(true);
    const result = await notification.json();
    const owner = result.emails.find((message) => message.subject.startsWith("New booking"));
    expect([owner.to].flat()).toEqual([email]);
    expect(result.emails.some((message) => [message.to].flat().includes(original.document.ownerEmail))).toBe(false);
  });
});

test("FAQ opens only canonical document, admin API rejects duplicate FAQ, and hero publish preserves unused fields", async ({
  page, request,
}) => {
  const before = await cms(request, "/api/admin/content/documents?type=faqSection");
  const duplicate = await request.post("/api/admin/content/publish", {
    headers: { "x-admin-key": ADMIN_KEY },
    data: { operation: "create", type: "faqSection", createIntentId: randomUUID(), document: { questions: [] } },
  });
  expect(duplicate.status()).toBe(409);
  expect(await cms(request, "/api/admin/content/documents?type=faqSection")).toEqual(before);

  const original = await cms(request, `/api/admin/content/documents/${HERO_ID}`);
  const usedValue = `Used heading café 日本語 ${original.revision}`;
  await login(page);
  await choose(page, "FAQ");
  await expect(page.getByRole("button", { name: "New", exact: true })).toHaveCount(0);
  await hero(page);
  await page.getByLabel("Main Heading (Line 1)", { exact: true }).fill(usedValue);
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Published. The live site" })).toBeVisible();
  const stored = await cms(request, `/api/admin/content/documents/${HERO_ID}`);
  expect(stored.document.headingLine1).toBe(usedValue);
  for (const field of ["tagline", "ctaNoteIcon", "bullets"]) expect(stored.document[field]).toEqual(original.document[field]);
});

test.describe("desktop editor drafts, errors, and referrals", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("Unicode drafts flush across type switch, pagehide, reload, and logout", async ({ page }) => {
    await login(page);
    await hero(page);
    page.on("dialog", (dialog) => dialog.accept());
    const field = page.getByLabel("Main Heading (Line 1)", { exact: true });
    const text = "Lifecycle café 日本語 🦘";
    await field.fill(text);
    await choose(page, "FAQ Settings");
    await expect(page.getByLabel("Heading", { exact: true })).toBeVisible();
    await hero(page);
    await page.getByRole("button", { name: "Restore my changes", exact: true }).click();
    await expect(field).toHaveValue(text);

    await field.fill(`${text} logout`);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await page.getByLabel("Email", { exact: true }).fill(EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await hero(page);
    await page.getByRole("button", { name: "Restore my changes", exact: true }).click();
    await expect(field).toHaveValue(`${text} logout`);
  });

  test("document and signout outages show alerts and recover on Retry", async ({ page }) => {
    await login(page);
    const docPattern = `**/api/admin/content/documents/${HERO_ID}`;
    const docHandler = (route) => route.fulfill({ status: 503, json: { ok: false, error: "Synthetic document outage", code: "FIXTURE_FAILURE" } });
    await page.route(docPattern, docHandler);
    await choose(page, "Hero Section");
    await expect(page.getByRole("alert").filter({ hasText: "Synthetic document outage" })).toBeVisible();
    await page.unroute(docPattern, docHandler);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByLabel("Main Heading (Line 1)", { exact: true })).toBeEditable();

    const signoutHandler = (route) => route.fulfill({ status: 503, json: { ok: false, error: "Synthetic signout outage", code: "FIXTURE_FAILURE" } });
    await page.route("**/api/admin/content/session", signoutHandler);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Synthetic signout outage" })).toBeVisible();
    await page.unroute("**/api/admin/content/session", signoutHandler);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  });

  test("referral pagination loads all rows, drafts survive reload, stale conflicts block save, and edits rebase", async ({
    page, request,
  }) => {
    const server = await creators(request);
    expect(server).toHaveLength(55);
    await openReferrals(page);
    await page.getByRole("button", { name: "Load more creators", exact: true }).click();
    await expect(page.locator("aside button")).toHaveCount(55);

    const creator = server[0];
    await selectCreator(page, creator);
    await page.getByLabel("Reason for change").fill("Unsaved terms draft");
    await page.getByLabel("Creator commission percentage").fill("9.75");
    await page.getByLabel("Customer discount percentage").fill("5.25");
    page.on("dialog", (dialog) => dialog.accept());
    await page.reload();
    await page.getByLabel("Admin key").fill(ADMIN_KEY);
    await page.getByRole("button", { name: "Open editor", exact: true }).click();
    await selectCreator(page, creator);
    await expect(page.getByLabel("Reason for change")).toHaveValue("Unsaved terms draft");
    await page.getByRole("button", { name: "Save creator settings", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Saved in Supabase");

    const staleCreator = server[1];
    await selectCreator(page, staleCreator);
    await page.getByLabel("Reason for change").fill("Older local draft");
    await page.getByLabel("Creator commission percentage").fill("8.75");
    const advance = await request.patch("/api/admin/referral-creators", {
      headers: { "x-admin-key": ADMIN_KEY },
      data: {
        creatorId: staleCreator.creator_id, expectedVersion: staleCreator.terms_version, operationId: randomUUID(),
        totalPercent: "15", commissionPercent: "10", discountPercent: "5", bypassUnlock: false, reason: "Concurrent update",
      },
    });
    expect(advance.ok()).toBe(true);
    await page.reload();
    await page.getByLabel("Admin key").fill(ADMIN_KEY);
    await page.getByRole("button", { name: "Open editor", exact: true }).click();
    await selectCreator(page, staleCreator);
    await expect(page.getByRole("alert").filter({ hasText: /draft.*conflict|conflict.*draft/i })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save creator settings", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Discard draft", exact: true }).click();

    const rebaseCreator = server[2];
    await selectCreator(page, rebaseCreator);
    await page.getByLabel("Creator commission percentage").fill("9.75");
    await page.getByLabel("Customer discount percentage").fill("5.25");
    await page.getByLabel("Reason for change").fill("First save snapshot");
    const pending = await hold(page, "**/api/admin/referral-creators", { method: "PATCH" });
    await page.getByRole("button", { name: "Save creator settings", exact: true }).click();
    await pending.arrived;
    try {
      await page.getByLabel("Creator commission percentage").fill("8.75");
      await page.getByLabel("Customer discount percentage").fill("6.25");
      await page.getByLabel("Reason for change").fill("Newer edits");
      await pending.release();
      await expect(page.getByRole("status")).toContainText("Saved in Supabase");
      await expect(page.getByLabel("Reason for change")).toHaveValue("Newer edits");
    } finally {
      await pending.release();
    }
  });
});

test("content fixture reset removes created documents, preserves referrals, and Portable Text validates empty arrays", async ({
  page, request,
}) => {
  const control = `http://127.0.0.1:${fixturePort("TOOLING_ADMIN_CONTROL_PORT")}`;
  expect((await request.post(`${control}/reset-content`)).ok()).toBe(true);
  const baseline = await cms(request, "/api/admin/content/documents?type=benchmark");
  const referralSnapshot = await creators(request);
  const receipt = await cms(request, "/api/admin/content/publish", {
    operation: "create", type: "benchmark", createIntentId: randomUUID(),
    document: { title: "Created after baseline", sortOrder: 77 },
  });
  expect((await request.post(`${control}/reset-content`)).ok()).toBe(true);
  expect((await request.get(`/api/admin/content/documents/${receipt.documentId}`, { headers: { "x-admin-key": ADMIN_KEY } })).status()).toBe(404);
  expect((await cms(request, "/api/admin/content/documents?type=benchmark")).documents.map((d) => d._id).sort())
    .toEqual(baseline.documents.map((d) => d._id).sort());
  expect(await creators(request)).toEqual(referralSnapshot);

  await page.route("**/api/admin/content/documents/tooling-privacyPolicy", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.document.sections = [{ _key: "empty-validation-section", _type: "object", heading: "Empty text section", content: {} }];
    await route.fulfill({ response, json: body });
  });
  await login(page);
  await choose(page, "Privacy Policy Page");
  await page.getByRole("button", { name: "Empty text section", exact: true }).click();
  await page.getByLabel("Page Title", { exact: true }).fill("Empty text validation");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const field = page.getByRole("group", { name: "Content", exact: true });
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const errorId = await field.getAttribute("aria-describedby");
  expect(errorId).toBe("content-error-sections%5B0%5D.content");
  await expect(page.locator(`[id="${errorId}"]`)).toContainText("An array is required.");
});
