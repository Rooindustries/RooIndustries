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
const CONTENT_PURGE = { operation: "dangerouslyDeleteByTag", target: ["public-content", "_N_T_/api/content/[resource]/route"], options: null };
const HOUR_CACHE = "public, max-age=0, must-revalidate, s-maxage=3600";
const PAGE_MARK = { operation: "invalidateByTag", target: "_N_T_/layout", options: null };

const priceOf = async (response) =>
  (await response.json()).data.find((row) => row._id === PACKAGE)?.price;

const lookupOf = (document) => `/api/content/package?title=${encodeURIComponent(document.title)}`;

const lookupPrice = async (response) => (await response.json()).data?.price;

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

const expectPrebuilt = (response) => {
  expect(response.headers()["cache-control"]).toBe(HOUR_CACHE);
  expect(response.headers()["x-nextjs-cache"]).toMatch(/^(HIT|MISS|STALE)$/);
  expect(response.headers()["vercel-cdn-cache-control"]).toBeUndefined();
  expect(response.headers()["vercel-cache-tag"]).toBeUndefined();
};

const writesOf = async (request, gate, path) =>
  (await (await request.get(`${gate.control}/test-page-writes`)).json()).filter((entry) => entry.key === path).length;

const markStale = async (gate) => {
  const marker = gate.traced();
  await marker.rules([{ rpc: ".", action: "fail" }]);
  const attempt = await marker.cms("/api/admin/content/publish", gate.replaceCommand(await gate.document(PACKAGE), { price: "$1.01" }));
  expect(attempt.status).toBe(503);
  await expect.poll(() => marker.purges(), { timeout: 10000 }).toHaveLength(2);
  await marker.reset();
};

const rebuildReads = async (request, gate, path) => {
  const writes = await writesOf(request, gate, path);
  const reader = gate.traced();
  const answer = await reader.content(path);
  expect(answer.headers()["x-nextjs-cache"], path).toBe("STALE");
  const query = new URLSearchParams({ kind: "write", key: path, count: String(writes + 1) });
  expect((await request.get(`${gate.control}/await-test-event?${query}`)).ok(), `${path} rebuilt`).toBe(true);
  return (await reader.contentReads()).length;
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
    expectPrebuilt(listed);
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

test("confirmed package and upgrade-link answers stay in the CDN for a day under the publish purge tag while browsers revalidate", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const { document } = await gate.document(PACKAGE);
  const reader = gate.traced();
  for (const path of [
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

test("a rebuild reuses its documents at an unchanged revision past 60 s and reads again after a publish", async ({ request, baseURL }) => {
  test.setTimeout(240000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const sections = [PACKAGES, BANNER, "/api/content/tools"];
  try {
    for (const path of sections) expect((await gate.traced().content(path)).status(), path).toBe(200);
    await gate.publishElsewhere(original, { price: "$919.19" });
    await markStale(gate);
    for (const path of sections) expect(await rebuildReads(request, gate, path), path).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 61000));
    await markStale(gate);
    const later = {};
    for (const path of sections) later[path] = await rebuildReads(request, gate, path);
    expect(later).toEqual({ [PACKAGES]: 0, [BANNER]: 0, "/api/content/tools": 1 });
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe("$919.19");

    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$929.29" });
    await markStale(gate);
    expect(await rebuildReads(request, gate, PACKAGES)).toBe(1);
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe("$929.29");
    expect(await rebuildReads(request, gate, BANNER)).toBe(1);
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a rebuild whose asset merge fails or overlaps a publish keeps the last good answer, and the next request serves the publish", async ({ request, baseURL }) => {
  test.setTimeout(240000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(BANNER_ID);
  const linkOf = async (response) => (await response.json()).data.link;
  try {
    expect((await gate.traced().content(BANNER)).status()).toBe(200);
    await gate.publishElsewhere(original, { link: "https://discord.com/invite/before-overlap" });
    await markStale(gate);
    await rebuildReads(request, gate, BANNER);
    expect(await linkOf(await gate.traced().content(BANNER))).toBe("https://discord.com/invite/before-overlap");
    await new Promise((resolve) => setTimeout(resolve, 61000));

    await markStale(gate);
    const failing = gate.traced();
    await failing.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "fail", times: 1 }]);
    const kept = await failing.content(BANNER);
    expect(kept.status()).toBe(200);
    expect(kept.headers()["x-nextjs-cache"]).toBe("STALE");
    expect(await linkOf(kept)).toBe("https://discord.com/invite/before-overlap");
    await expect.poll(async () => (await failing.calls()).includes("roo_asset_manifest_for_refs"), { timeout: 15000 }).toBe(true);
    expect(await failing.contentReads()).toEqual([]);
    const after = await gate.traced().content(BANNER);
    expect(after.status()).toBe(200);
    expect(await linkOf(after)).toBe("https://discord.com/invite/before-overlap");

    await markStale(gate);
    const overlapping = gate.traced();
    await overlapping.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "hold", times: 1 }]);
    const stale = await overlapping.content(BANNER);
    expect(stale.headers()["x-nextjs-cache"]).toBe("STALE");
    await overlapping.waitForHold();
    await gate.publish(await gate.document(BANNER_ID), { link: "https://discord.com/invite/after-overlap" });
    await overlapping.release();
    await expect.poll(() => overlapping.keptAlive(), { timeout: 15000 }).toContain("settled");
    expect(await overlapping.contentReads()).toEqual([]);
    await expect.poll(async () => linkOf(await gate.traced().content(BANNER)), { timeout: 15000, intervals: [500, 1000] }).toBe("https://discord.com/invite/after-overlap");
    expectPrebuilt(await gate.traced().content(BANNER));
  } finally {
    await gate.restore(BANNER_ID, original.document);
  }
});

test("visitors to a stale section share one rebuild whose asset merge outlives a missed deadline", async ({ request, baseURL }) => {
  test.setTimeout(240000);
  const gate = createContentGate(request, baseURL);
  expect((await gate.traced().content(BANNER)).status()).toBe(200);
  await markStale(gate);
  await rebuildReads(request, gate, BANNER);
  const saved = (await (await gate.traced().content(BANNER)).json()).data;
  await new Promise((resolve) => setTimeout(resolve, 61000));

  await markStale(gate);
  const slow = gate.traced();
  await slow.rules([{ rpc: "^roo_asset_manifest_for_refs$", action: "hold", times: 1 }]);
  const answers = await Promise.all([slow.content(BANNER), slow.content(BANNER)]);
  for (const answer of answers) {
    expect(answer.status()).toBe(200);
    expect(answer.headers()["x-nextjs-cache"]).toBe("STALE");
    expect((await answer.json()).data).toEqual(saved);
  }
  await slow.waitForHold();
  await new Promise((resolve) => setTimeout(resolve, 6000));
  expect((await slow.calls()).filter((rpc) => rpc === "roo_asset_manifest_for_refs")).toHaveLength(1);
  expect(await slow.contentReads()).toEqual([]);
  expect(await slow.keptAlive()).toEqual(["registered"]);

  await slow.release();
  await expect.poll(() => slow.keptAlive(), { timeout: 15000 }).toEqual(["registered", "settled"]);
  await markStale(gate);
  const writes = await writesOf(request, gate, BANNER);
  const after = gate.traced();
  expect((await after.content(BANNER)).headers()["x-nextjs-cache"]).toBe("STALE");
  const query = new URLSearchParams({ kind: "write", key: BANNER, count: String(writes + 1) });
  expect((await request.get(`${gate.control}/await-test-event?${query}`)).ok()).toBe(true);
  expect((await after.calls()).filter((rpc) => rpc !== "roo_read_public_content_revision")).toEqual([]);
  const rebuilt = await gate.traced().content(BANNER);
  expectPrebuilt(rebuilt);
  expect((await rebuilt.json()).data).toEqual(saved);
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
    ["/api/content/package", 400],
    ["/api/content/upgrade-link?slug=fixture-upgrade&slug=other-upgrade", 400],
  ]) {
    const answer = await reader.content(path);
    expect(answer.status(), path).toBe(status);
    expectNotCacheable(answer);
    expect((await answer.json()).ok).toBe(false);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const unknown = await reader.content("/api/content/no-such-section");
    expect(unknown.status()).toBe(404);
    expect(unknown.headers()["cache-control"]).toBe("private, no-cache, no-store, max-age=0, must-revalidate");
    expect(unknown.headers()["x-nextjs-cache"]).toBeUndefined();
  }
  expect(await writesOf(request, gate, "/api/content/no-such-section")).toBe(0);
  const queried = await reader.content(`${PACKAGES}?page=2`);
  expect(queried.status()).toBe(200);
  expectPrebuilt(queried);
  expect(await queried.text()).toBe(await (await reader.content(PACKAGES)).text());

  const down = gate.traced();
  await down.rules([{ rpc: ".", action: "fail" }]);
  const failed = await down.content("/api/content/package?title=No%20saved%20copy");
  expect(failed.status()).toBe(503);
  expectNotCacheable(failed);

  const original = await gate.document(PACKAGE);
  try {
    const lookup = lookupOf(original.document);
    await gate.publishElsewhere(original, { price: "$909.09" });
    const warm = gate.traced();
    expectCacheable(await warm.content(lookup));
    expect(await warm.contentReads()).not.toEqual([]);

    const late = gate.traced();
    await late.rules([
      { rpc: "^roo_read_public_content_revision$", action: "pass", times: 1 },
      { rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 },
    ]);
    const pending = late.content(lookup);
    await late.waitForHold();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await late.release();
    const unconfirmed = await pending;
    expect(unconfirmed.status()).toBe(200);
    expectNotCacheable(unconfirmed);
    expect(unconfirmed.headers().etag).toBeUndefined();
    expect(await lookupPrice(unconfirmed)).toBe("$909.09");
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a rebuild whose read started before another server published is never stored, and a later rebuild serves the publish", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);
    await gate.publishElsewhere(original, { price: "$301.01" });
    await markStale(gate);

    const slow = gate.traced();
    await slow.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
    const stale = await slow.content(PACKAGES);
    expect(stale.headers()["x-nextjs-cache"]).toBe("STALE");
    expect(await priceOf(stale)).toBe(original.document.price);
    await slow.waitForHold();
    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$302.02" });
    await slow.release();
    await expect.poll(() => slow.keptAlive(), { timeout: 15000 }).toContain("settled");

    const down = gate.traced();
    await down.rules([{ rpc: ".", action: "fail" }]);
    const kept = await down.content(PACKAGES);
    expect(kept.status()).toBe(200);
    expect(await priceOf(kept)).toBe(original.document.price);

    const seen = [];
    await expect.poll(async () => {
      seen.push(await priceOf(await gate.traced().content(PACKAGES)));
      return seen.at(-1);
    }, { timeout: 90000, intervals: [1000, 2000, 5000] }).toBe("$302.02");
    expect(seen).not.toContain("$301.01");
    expectPrebuilt(await gate.traced().content(PACKAGES));
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});

test("a failed publish keeps the last good prebuilt answer and the last good lookup while the store is down", async ({ request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  const lookup = lookupOf(original.document);
  const warm = gate.traced();
  expect(await priceOf(await warm.content(PACKAGES))).toBe(original.document.price);
  expect(await lookupPrice(await warm.content(lookup))).toBe(original.document.price);

  const down = gate.traced();
  await down.rules([{ rpc: ".", action: "fail" }]);
  const attempt = await down.cms("/api/admin/content/publish", gate.replaceCommand(original, { price: "$404.04" }));
  expect(attempt.status).toBe(503);
  await expect.poll(() => down.purges(), { timeout: 10000 }).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 6000));
  expect((await down.purges()).map(({ operation }) => operation)).toEqual(["invalidateByTag", "invalidateByTag"]);
  const served = await down.content(PACKAGES);
  expect(served.status()).toBe(200);
  expect(served.headers()["x-nextjs-cache"]).toBe("STALE");
  expect(await priceOf(served)).toBe(original.document.price);
  const looked = await down.content(lookup);
  expect(looked.status()).toBe(200);
  expectNotCacheable(looked);
  expect(await lookupPrice(looked)).toBe(original.document.price);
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

test("a rebuild that misses its read deadline keeps the last good answer and still warms the server through waitUntil", async ({ request, baseURL }) => {
  test.setTimeout(180000);
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(PACKAGE);
  try {
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);
    await gate.publishElsewhere(original, { price: "$505.05" });
    await markStale(gate);

    const late = gate.traced();
    await late.rules([{ rpc: CONTENT_READ, action: "hold", times: 1 }]);
    const stale = await late.content(PACKAGES);
    expect(stale.headers()["x-nextjs-cache"]).toBe("STALE");
    expect(await priceOf(stale)).toBe(original.document.price);
    await late.waitForHold();
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(await late.keptAlive()).toEqual(["registered"]);
    expect(await priceOf(await gate.traced().content(PACKAGES))).toBe(original.document.price);

    await late.release();
    await expect.poll(() => late.keptAlive(), { timeout: 15000 }).toEqual(["registered", "settled"]);
    await markStale(gate);
    expect(await rebuildReads(request, gate, PACKAGES)).toBe(0);
    const warmed = await gate.traced().content(PACKAGES);
    expectPrebuilt(warmed);
    expect(await priceOf(warmed)).toBe("$505.05");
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
    const lookup = lookupOf(original.document);
    expect(await lookupPrice(await gate.traced().content(lookup))).toBe(original.document.price);

    const early = gate.traced();
    await early.rules([{ rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 }]);
    const before = early.content(lookup);
    await early.waitForHold();
    await gate.publishElsewhere(await gate.document(PACKAGE), { price: "$707.07" });

    const late = gate.traced();
    const after = late.content(lookup);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await early.release();
    expect((await before).status()).toBe(200);
    const served = await after;
    expect(served.status()).toBe(200);
    expect(await lookupPrice(served)).toBe("$707.07");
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
      expectPrebuilt(current);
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
