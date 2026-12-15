const { randomUUID } = require("node:crypto");
const { get } = require("node:http");
const { test, expect } = require("./fixtures/isolated-content-test.cjs");
const { createContentGate } = require("./fixtures/content-store-gate.cjs");

const PACKAGE = "tooling-package-0";
const PACKAGES = "/api/content/packages-list";
const BANNER = "/api/content/discord-banner";
const NO_STORE = "no-store, max-age=0";
const BROWSER_CACHE = "public, max-age=0, must-revalidate, s-maxage=60";
const CDN_CACHE = "public, max-age=86400, stale-while-revalidate=31536000";
const CONTENT_PURGE = { operation: "dangerouslyDeleteByTag", target: ["public-content", "_N_T_/api/content/[resource]/route"], options: null };
const HOUR_CACHE = "public, max-age=0, must-revalidate, s-maxage=3600";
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
  expect.poll(
    async () =>
      (await gate.admin.purges()).map((entry) => {
        const purge = { ...entry };
        delete purge.trace;
        return purge;
      }),
    {
      timeout: 20000,
      intervals: [250, 500, 1000],
    }
  ).toEqual(Array(count).fill([CONTENT_PURGE, PAGE_MARK]).flat());

const waitForEvents = (gate, kind, trace, count) => new Promise((resolve, reject) => {
  const query = new URLSearchParams({ kind, trace, count: String(count) });
  get(`${gate.control}/await-test-event?${query}`, (response) => {
    response.resume();
    response.on("end", () => (response.statusCode === 200 ? resolve() : reject(new Error("Refresh event was not recorded."))));
  }).on("error", reject);
});

const couponTerms = async (request, coupon, packageTitle) => {
  const query = new URLSearchParams({ code: coupon.document.code, packageTitle });
  const response = await request.get(`/api/ref/validateCoupon?${query}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).coupon;
};

test("publishing a package price and coupon purges content API and serves new terms", async ({ request, baseURL }) => {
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
  let couponRevision = coupon.revision;

  try {
    expect(await couponTerms(request, coupon, pkg.document.title)).toMatchObject({ discountType: "percent", discountPercent: 10 });
    await gate.publish(pkg, { price: "$123.45" });
    await expectPurges(gate, 4);
    const listed = await gate.traced().content(PACKAGES);
    expectPrebuilt(listed);
    expect(await priceOf(listed)).toBe("$123.45");
    await expect.poll(async () => (await (await request.get("/packages")).text()).includes("$123.45"), {
      timeout: 60000, intervals: [500, 1000, 2000],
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

test("confirmed package and upgrade-link answers cache with ETag while errors return no-store", async ({
  request, baseURL,
}) => {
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

  const missing = await reader.content("/api/content/package?title=does-not-exist");
  expect(missing.status()).toBe(200);
  expectCacheable(missing);
  expectNotCacheable(await reader.content("/api/content/package"));
  const unknown = await reader.content("/api/content/unknown-resource");
  expect(unknown.status()).toBe(404);
  expect(unknown.headers()["cache-control"]).toBe("private, no-cache, no-store, max-age=0, must-revalidate");
  expect(unknown.headers()["x-nextjs-cache"]).toBeUndefined();
  expect(unknown.headers()["vercel-cache-tag"]).toBeUndefined();
  expect(unknown.headers()["vercel-cdn-cache-control"]).toBeUndefined();
});

test("a rebuild reuses its documents at an unchanged revision past 60s and reads again after a publish", async ({
  request, baseURL,
}) => {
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
  } finally {
    await gate.restore(PACKAGE, original.document);
  }
});
