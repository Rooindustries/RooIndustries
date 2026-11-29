const { randomUUID } = require("node:crypto");
const { get } = require("node:http");
const { test, expect } = require("./fixtures/isolated-content-test.cjs");
const { CONTENT_READ, createContentGate } = require("./fixtures/content-store-gate.cjs");

const PACKAGE = "tooling-package-0";
const PACKAGES = "/api/content/packages-list";
const BANNER = "/api/content/discord-banner";
const BANNER_ID = "fixture-discordBanner";
const NO_STORE = "no-store, max-age=0";
const BROWSER_CACHE = "public, max-age=0, must-revalidate, s-maxage=60";
const CDN_CACHE = "public, max-age=86400, stale-while-revalidate=31536000";
const CONTENT_PURGE = { operation: "dangerouslyDeleteByTag", target: "public-content", options: null };
const PAGE_MARK = { operation: "invalidateByTag", target: "_N_T_/layout", options: null };

const priceOf = async (response) =>
  (await response.json()).data.find((row) => row._id === PACKAGE)?.price;

const expectNotCacheable = (response) => {
  expect(response.headers()["cache-control"]).toBe(NO_STORE);
  expect(response.headers()["vercel-cache-tag"]).toBeUndefined();
  expect(response.headers()["vercel-cdn-cache-control"]).toBeUndefined();
};

const expectCacheable = (response) => {
  expect(response.headers()["cache-control"]).toBe(BROWSER_CACHE);
  expect(response.headers()["vercel-cdn-cache-control"]).toBe(CDN_CACHE);
  expect(response.headers()["vercel-cache-tag"]).toBe("public-content");
};

const expectPurges = (gate, count) =>
  expect.poll(async () => (await gate.admin.purges()).map(({ trace, ...purge }) => purge), {
    timeout: 20000,
    intervals: [250, 500, 1000],
  }).toEqual(Array(count).fill([CONTENT_PURGE, PAGE_MARK]).flat());

const waitForEvents = (gate, kind, trace, count) => new Promise((resolve, reject) => {
  const query = new URLSearchParams({ kind, trace, count: String(count) });
  get(`${gate.control}/await-test-event?${query}`, (response) => {
    response.resume();
    response.on("end", () => response.statusCode === 200 ? resolve() : reject(new Error("Refresh event was not recorded.")));
  }).on("error", reject);
});

const couponTerms = async (request, coupon, packageTitle) => {
  const query = new URLSearchParams({ code: coupon.document.code, packageTitle });
  const response = await request.get(`/api/ref/validateCoupon?${query}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).coupon;
};

test("publishing a package price and a coupon purges the content API right away and once more, and serves the new terms", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const pkg = await gate.document(PACKAGE);
  const receipt = await gate.cms("/api/admin/content/publish", {
    operation: "create",
    type: "coupon",
    createIntentId: randomUUID(),
    document: {
      title: "Purge check coupon",
      code: `PURGE${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`,
      discountType: "percent",
      discountPercent: 10,
      isActive: true,
      canCombineWithReferral: false,
      eligiblePackages: [{ _key: "purge-check", _type: "reference", _ref: PACKAGE }],
    },
  });
  const coupon = await gate.document(receipt.documentId);
  await expectPurges(gate, 2);
  await waitForEvents(gate, "purge", gate.admin.trace, 3);
  await expectPurges(gate, 3);
  await waitForEvents(gate, "refresh", gate.admin.trace, 3);
  const events = (await (await request.get(`${gate.control}/refresh-events?trace=${gate.admin.trace}`)).json()).map(({ event }) => event);
  expect(events).toEqual(["now", "5s", "60s"].map((round) => ({ event: "public_pages_refresh", round, pages: "marked", content: "purged" })));
  console.log(`REFRESH_EVENTS ${JSON.stringify(events)}`);
  let couponRevision = coupon.revision;

  try {
    expect(await couponTerms(request, coupon, pkg.document.title)).toMatchObject({ discountType: "percent", discountPercent: 10 });
    await gate.publish(pkg, { price: "$123.45" });
    await expectPurges(gate, 4);
    const listed = await gate.traced().content(PACKAGES);
    expectCacheable(listed);
    expect(await priceOf(listed)).toBe("$123.45");
    await expect.poll(async () => (await (await request.get("/packages")).text()).includes("$123.45"), {
      timeout: 60000,
      intervals: [500, 1000, 2000],
    }).toBe(true);
    await expectPurges(gate, 5);

    couponRevision = (await gate.publish(coupon, { discountType: "percent", discountPercent: 25 })).revision;
    expect(await couponTerms(request, coupon, pkg.document.title)).toMatchObject({ discountType: "percent", discountPercent: 25 });
    await expectPurges(gate, 7);
  } finally {
    await gate.cms("/api/admin/content/publish", { operation: "delete", type: "coupon", documentId: coupon.document._id, expectedRevision: couponRevision });
    await gate.restore(PACKAGE, pkg.document);
  }
});

test("confirmed answers stay in the CDN for a day under the publish purge tag while browsers revalidate", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const { document } = await gate.document(PACKAGE);
  const reader = gate.traced();
  for (const path of [
    "/api/content/discord-banner",
    PACKAGES,
    `/api/content/package?title=${encodeURIComponent(document.title)}`,
    "/api/content/upgrade-link?slug=fixture-upgrade",
  ]) {
    const fresh = await reader.content(path);
    expect(fresh.status(), path).toBe(200);
    expectCacheable(fresh);
    const etag = fresh.headers().etag;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    const unchanged = await request.get(path, { headers: { ...reader.headers, "if-none-match": etag } });
    expect(unchanged.status(), path).toBe(304);
    expectCacheable(unchanged);
    expect(unchanged.headers().etag).toBe(etag);
  }
});

test("a server reuses its documents at an unchanged revision past 60 s and reads again after a publish", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const sections = [PACKAGES, "/api/content/discord-banner", "/api/content/tools"];
  const read = async (path) => {
    const reader = gate.traced();
    const response = await reader.content(path);
    expect(response.status(), path).toBe(200);
    expectCacheable(response);
    return { response, documentReads: (await reader.contentReads()).length };
  };
  try {
    await gate.publishElsewhere(original, { price: "$919.19" });
    for (const path of sections) expect((await read(path)).documentReads, path).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 61000));
    const later = Object.fromEntries(await Promise.all(sections.map(async (path) => [path, await read(path)])));
    expect(later[PACKAGES].documentReads).toBe(0);
    expect(await priceOf(later[PACKAGES].response)).toBe("$919.19");
    expect(later["/api/content/discord-banner"].documentReads).toBe(0);
    expect(later["/api/content/tools"].documentReads).toBe(1);

    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$929.29" });
    const published = await read(PACKAGES);
    expect(published.documentReads).toBe(1);
    expect(await priceOf(published.response)).toBe("$929.29");
    expect((await read("/api/content/discord-banner")).documentReads).toBe(1);
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a reused answer whose asset merge fails or overlaps a publish is sent no-store, and the next request serves the publish", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(BANNER_ID);
  const linkOf = async (response) => (await response.json()).data.link;
  try {
    await gate.publishElsewhere(original, { link: "https://discord.com/invite/before-overlap" });
    const warm = await gate.traced().content(BANNER);
    expectCacheable(warm);
    expect(await linkOf(warm)).toBe("https://discord.com/invite/before-overlap");
    await new Promise((resolve) => setTimeout(resolve, 61000));

    const failing = gate.traced();
    await failing.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "fail", times: 1 }]);
    const kept = await failing.content(BANNER);
    expect(kept.status()).toBe(200);
    expectNotCacheable(kept);
    expect(await linkOf(kept)).toBe("https://discord.com/invite/before-overlap");
    expect(await failing.contentReads()).toEqual([]);

    const overlapping = gate.traced();
    await overlapping.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "hold", times: 1 }]);
    const pending = overlapping.content(BANNER);
    await overlapping.waitForHold();
    await gate.publish(await gate.document(BANNER_ID), { link: "https://discord.com/invite/after-overlap" });
    await overlapping.release();
    const overlapped = await pending;
    expect(overlapped.status()).toBe(200);
    expectNotCacheable(overlapped);
    expect(overlapped.headers().etag).toBeUndefined();
    expect(await linkOf(overlapped)).toBe("https://discord.com/invite/before-overlap");
    expect(await overlapping.contentReads()).toEqual([]);

    const next = await gate.traced().content(BANNER);
    expectCacheable(next);
    expect(await linkOf(next)).toBe("https://discord.com/invite/after-overlap");
  } finally {
    await gate.restore(BANNER_ID, original.document);
  }
});

test("reused answers that arrive together share one asset merge that outlives a missed deadline", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const warm = await gate.traced().content(BANNER);
  expectCacheable(warm);
  const saved = (await warm.json()).data;
  await new Promise((resolve) => setTimeout(resolve, 61000));

  const slow = gate.traced();
  await slow.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "hold", times: 1 }]);
  const answers = await Promise.all([slow.content(BANNER), slow.content(BANNER)]);
  for (const answer of answers) {
    expect(answer.status()).toBe(200);
    expectNotCacheable(answer);
    expect((await answer.json()).data).toEqual(saved);
  }
  expect((await slow.calls()).filter((rpc) => rpc === "roo_asset_manifest_for_refs")).toHaveLength(1);
  expect(await slow.contentReads()).toEqual([]);
  expect(await slow.keptAlive()).toEqual(["registered"]);

  await slow.release();
  await expect.poll(() => slow.keptAlive(), { timeout: 15000 }).toEqual(["registered", "settled"]);
  const after = gate.traced();
  const warmed = await after.content(BANNER);
  expectCacheable(warmed);
  expect((await warmed.json()).data).toEqual(saved);
  expect((await after.calls()).filter((rpc) => rpc !== "roo_read_public_content_revision")).toEqual([]);
});

test("a package lookup whose index read overlaps a publish is sent no-store, and the next request finds the published title", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const title = `Overlap package ${randomUUID().slice(0, 8)}`;
  const lookup = `/api/content/package?title=${encodeURIComponent(title)}`;
  try {
    await gate.publishElsewhere(original, { price: "$939.39" });
    const overlapping = gate.traced();
    await overlapping.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
    const pending = overlapping.content(lookup);
    await overlapping.waitForHold();
    await gate.publishElsewhere(await gate.document(PACKAGE), { title });
    await overlapping.release();
    const missed = await pending;
    expect(missed.status()).toBe(200);
    expectNotCacheable(missed);
    expect(missed.headers().etag).toBeUndefined();
    expect((await missed.json()).data).toBeNull();

    const found = await gate.traced().content(lookup);
    expectCacheable(found);
    expect((await found.json()).data).toMatchObject({ title });
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a package lookup whose index and answer are confirmed on either side of a publish is sent no-store, and the next request finds the renamed package", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const suffix = randomUUID().slice(0, 8);
  const before = `Before rename ${suffix}`;
  const after = `After rename ${suffix}`;
  const lookup = `/api/content/package?title=${encodeURIComponent(before)}&title=${encodeURIComponent(after)}`;
  try {
    await gate.publish(original, { title: before });
    const straddling = gate.traced();
    await straddling.rules([
      { rpc: "^roo_read_public_content_revision$", action: "pass", times: 1 },
      { rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 },
    ]);
    const pending = straddling.content(lookup);
    await straddling.waitForHold();
    await gate.publish(await gate.document(PACKAGE), { title: after });
    await straddling.release();
    const missed = await pending;
    expect(missed.status()).toBe(200);
    expectNotCacheable(missed);
    expect(missed.headers().etag).toBeUndefined();
    expect((await missed.json()).data).toBeNull();

    const found = await gate.traced().content(lookup);
    expect(found.status()).toBe(200);
    expectCacheable(found);
    expect((await found.json()).data).toMatchObject({ title: after, price: original.document.price });
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("errors, bad requests and answers not confirmed in time are sent no-store and never kept", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const reader = gate.traced();
  for (const [path, status] of [
    ["/api/content/no-such-section", 404],
    ["/api/content/package", 400],
    [`${PACKAGES}?page=2`, 400],
    ["/api/content/upgrade-link?slug=fixture-upgrade&slug=other-upgrade", 400],
  ]) {
    const answer = await reader.content(path);
    expect(answer.status(), path).toBe(status);
    expectNotCacheable(answer);
    expect((await answer.json()).ok).toBe(false);
  }

  const down = gate.traced();
  await down.rules([{ rpc: ".", action: "fail" }]);
  const failed = await down.content("/api/content/package?title=No%20saved%20copy");
  expect(failed.status()).toBe(503);
  expectNotCacheable(failed);

  const original = await gate.document(PACKAGE);
  try {
    await gate.publishElsewhere(original, { price: "$909.09" });
    const warm = gate.traced();
    expectCacheable(await warm.content(PACKAGES));
    expect(await warm.contentReads()).not.toEqual([]);

    const late = gate.traced();
    await late.rules([
      { rpc: "^roo_read_public_content_revision$", action: "pass", times: 1 },
      { rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 },
    ]);
    const pending = late.content(PACKAGES);
    await late.waitForHold();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await late.release();
    const unconfirmed = await pending;
    expect(unconfirmed.status()).toBe(200);
    expectNotCacheable(unconfirmed);
    expect(unconfirmed.headers().etag).toBeUndefined();
    expect(await priceOf(unconfirmed)).toBe("$909.09");
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a read that started before another server published is sent no-store and never kept", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);
    await gate.publishElsewhere(original, { price: "$301.01" });

    const slow = gate.traced();
    await slow.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
    const pending = slow.content(PACKAGES);
    await slow.waitForHold();
    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$302.02" });
    await slow.release();
    const late = await pending;
    expectNotCacheable(late);
    expect(await priceOf(late)).toBe("$301.01");

    const down = gate.traced();
    await down.rules([{ rpc: ".", action: "fail" }]);
    const kept = await down.content(PACKAGES);
    expectNotCacheable(kept);
    expect(await priceOf(kept)).toBe(original.document.price);

    const current = await gate.traced().content(PACKAGES);
    expectCacheable(current);
    expect(await priceOf(current)).toBe("$302.02");
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a failed publish keeps the CDN copy and the last good server copy while the store is down", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const warm = await gate.traced().content(PACKAGES);
  expect(warm.status()).toBe(200);
  expect(await priceOf(warm)).toBe(original.document.price);

  const down = gate.traced();
  await down.rules([{ rpc: ".", action: "fail" }]);
  const attempt = await down.cms("/api/admin/content/publish", gate.replaceCommand(original, { price: "$404.04" }));
  expect(attempt.status).toBe(503);
  await expect.poll(() => down.purges(), { timeout: 10000 }).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 6000));
  expect((await down.purges()).map(({ operation }) => operation)).toEqual(["invalidateByTag", "invalidateByTag"]);
  const served = await down.content(PACKAGES);
  expect(served.status()).toBe(200);
  expectNotCacheable(served);
  expect(await priceOf(served)).toBe(original.document.price);
  expect((await gate.document(PACKAGE)).document.price).toBe(original.document.price);
});

test("unknown package titles and upgrade slugs are answered without reading the store", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const { document } = await gate.document(PACKAGE);
  const warm = gate.traced();
  const known = await warm.content(`/api/content/package?title=${encodeURIComponent(document.title)}`);
  expect((await known.json()).data).toMatchObject({ title: document.title, price: document.price });
  expect((await (await warm.content("/api/content/upgrade-link?slug=fixture-upgrade")).json()).data).toMatchObject({ targetPackage: { title: document.title } });

  const junk = gate.traced();
  for (let index = 0; index < 6; index += 1) {
    const title = await junk.content(`/api/content/package?title=${encodeURIComponent(`Junk package ${index}`)}`);
    expect(title.status()).toBe(200);
    expect((await title.json()).data).toBeNull();
    const slug = await junk.content(`/api/content/upgrade-link?slug=junk-upgrade-${index}`);
    expect(slug.status()).toBe(200);
    expect((await slug.json()).data).toBeNull();
  }
  expect(await junk.contentReads()).toEqual([]);
});

test("a read that misses its deadline answers with the last good copy and still warms the server through waitUntil", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);
    await gate.publishElsewhere(original, { price: "$505.05" });

    const late = gate.traced();
    await late.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
    const fallback = await late.content(PACKAGES);
    expectNotCacheable(fallback);
    expect(await priceOf(fallback)).toBe(original.document.price);
    expect(await late.keptAlive()).toEqual(["registered"]);

    await late.release();
    await expect.poll(() => late.keptAlive(), { timeout: 15000 }).toEqual(["registered", "settled"]);
    const after = gate.traced();
    const warmed = await after.content(PACKAGES);
    expectCacheable(warmed);
    expect(await priceOf(warmed)).toBe("$505.05");
    expect(await after.contentReads()).toEqual([]);
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a read with no saved copy that misses its deadline answers 503 no-store and still warms the server through waitUntil", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const titles = [];
  for (const id of [PACKAGE, "tooling-package-1"]) titles.push((await gate.document(id)).document.title);
  const path = `/api/content/package?${titles.map((title) => `title=${encodeURIComponent(title)}`).join("&")}`;
  expect((await (await gate.traced().content(PACKAGES)).json()).ok).toBe(true);

  const cold = gate.traced();
  await cold.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
  const startedAt = Date.now();
  const unavailable = await cold.content(path);
  const waited = Date.now() - startedAt;
  expect(unavailable.status()).toBe(503);
  expectNotCacheable(unavailable);
  expect(waited).toBeGreaterThanOrEqual(4500);
  expect(waited).toBeLessThan(8000);
  expect(await cold.contentReads()).toHaveLength(1);
  const keptAlive = async () => (await cold.keptAlive()).sort();
  expect(await keptAlive()).toEqual(["registered", "registered", "settled"]);

  await cold.release();
  await expect.poll(keptAlive, { timeout: 15000 }).toEqual(["registered", "registered", "settled", "settled"]);
  const after = gate.traced();
  const warmed = await after.content(path);
  expect(warmed.status()).toBe(200);
  expectCacheable(warmed);
  expect(titles).toContain((await warmed.json()).data.title);
  expect(await after.contentReads()).toEqual([]);
});

test("package and upgrade-link lookups answer with their last good copy when reads fail or stall after a publish", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const lookups = [`/api/content/package?title=${encodeURIComponent(original.document.title)}`, "/api/content/upgrade-link?slug=fixture-upgrade"];
  try {
    const warm = gate.traced();
    const saved = [];
    for (const path of lookups) {
      const response = await warm.content(path);
      expectCacheable(response);
      saved.push((await response.json()).data);
    }
    expect(saved[0]).toMatchObject({ title: original.document.title, price: original.document.price });
    expect(saved[1]).toMatchObject({ targetPackage: { title: original.document.title, price: original.document.price } });
    await gate.publishElsewhere(original, { price: "$606.06" });

    const down = gate.traced();
    await down.rules([{ rpc: CONTENT_READ, action: "fail" }]);
    for (const [index, path] of lookups.entries()) {
      const served = await down.content(path);
      expect(served.status()).toBe(200);
      expectNotCacheable(served);
      expect((await served.json()).data).toEqual(saved[index]);
    }

    const slow = gate.traced();
    await slow.rules([{ rpc: CONTENT_READ, action: "hold" }]);
    const startedAt = Date.now();
    const held = await Promise.all(lookups.map((path) => slow.content(path)));
    expect(Date.now() - startedAt).toBeLessThan(8000);
    for (const [index, served] of held.entries()) {
      expect(served.status()).toBe(200);
      expectNotCacheable(served);
      expect((await served.json()).data).toEqual(saved[index]);
    }
    await slow.release();
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a request that arrives after a publish never reuses a revision check that started before it", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);

    const early = gate.traced();
    await early.rules([{ rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 }]);
    const before = early.content(PACKAGES);
    await early.waitForHold();
    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$707.07" });

    const late = gate.traced();
    const after = late.content(PACKAGES);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await early.release();
    expect((await before).status()).toBe(200);
    const served = await after;
    expect(served.status()).toBe(200);
    expect(await priceOf(served)).toBe("$707.07");
    expect(await late.calls()).toContain("roo_read_public_content_revision");
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

for (const [action, answer, price] of [
  ["lose", "is lost", "$808.08"],
  ["gateway", "is a 504 from the gateway", "$818.18"],
  ["garble", "is a 200 with an unreadable body", "$828.28"],
  ["error:PGRST111", "is a PostgREST response error", "$858.58"],
  ["error:58030", "is a disk sync error", "$868.68"],
]) {
  test(`a publish whose answer ${answer} after the commit still purges twice and serves the new price`, async ({ request, baseURL }) => {
    test.setTimeout(120000);
    const gate = createContentGate(request, baseURL);
    const original = await gate.document(PACKAGE);
    try {
      const after = gate.traced();
      await after.rules([{ rpc: "^roo_apply_cms_publish_command$", action, times: 1 }]);
      const attempt = await after.cms("/api/admin/content/publish", gate.replaceCommand(original, { price }));
      expect(attempt.status).toBe(503);
      expect((await gate.document(PACKAGE)).document.price).toBe(price);
      await expect.poll(async () => (await after.purges()).map(({ trace, ...purge }) => purge), {
        timeout: 20000,
        intervals: [250, 500, 1000],
      }).toEqual([CONTENT_PURGE, PAGE_MARK, CONTENT_PURGE, PAGE_MARK]);
      const current = await gate.traced().content(PACKAGES);
      expectCacheable(current);
      expect(await priceOf(current)).toBe(price);
    } finally {
      await gate.restore(PACKAGE, original.document);
    }
  });
}

test("a publish the database rejects before the commit only marks the CDN copy stale", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    await gate.publishElsewhere(original, { price: "$838.38" });
    const rejected = gate.traced();
    const attempt = await rejected.cms("/api/admin/content/publish", gate.replaceCommand(original, { price: "$848.48" }));
    expect(attempt.status).toBe(409);
    await expect.poll(() => rejected.purges(), { timeout: 10000 }).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect((await rejected.purges()).map(({ operation }) => operation)).toEqual(["invalidateByTag", "invalidateByTag"]);
    expect((await gate.document(PACKAGE)).document.price).toBe("$838.38");
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

for (const [kind, header, expected] of [
  ["content", "x-roo-test-fail-content-purge", { content: "failed", pages: "done" }],
  ["pages", "x-roo-test-fail-page-mark", { content: "done", pages: "failed" }],
]) {
  test(`a failed ${kind} refresh is reported and logged once per round`, async ({ request, baseURL }) => {
    const gate = createContentGate(request, baseURL);
    const original = await gate.document(PACKAGE);
    const attempt = gate.traced();
    try {
      const response = await request.post("/api/admin/content/publish", {
        headers: { ...attempt.headers, "x-admin-key": "synthetic-admin-key", [header]: "1" },
        data: gate.replaceCommand(original, { price: `$${400 + Math.floor(Math.random() * 400)}.79` }),
      });
      expect(response.status()).toBe(200);
      expect((await response.json()).data.refresh).toEqual(expected);
      await waitForEvents(gate, "refresh", attempt.trace, 3);
      await waitForEvents(gate, "refresh-error", attempt.trace, 3);
      const events = (await (await request.get(`${gate.control}/refresh-events?trace=${attempt.trace}`)).json()).map(({ event }) => event);
      const errors = (await (await request.get(`${gate.control}/refresh-errors?trace=${attempt.trace}`)).json()).map(({ label }) => label);
      expect(events).toEqual(["now", "5s", "60s"].map((round) => ({ event: "public_pages_refresh", round, pages: kind === "pages" ? "failed" : "marked", content: kind === "content" ? "failed" : "purged" })));
      expect(errors).toEqual(Array(3).fill(kind === "pages" ? "Public pages mark failed" : "Public content CDN purge failed"));
      console.log(`REFRESH_FAILURE ${JSON.stringify({ kind, events, errors })}`);
    } finally { await attempt.reset(); }
  });
}
