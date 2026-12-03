const { test, expect } = require("@playwright/test");
const { fixtureOrigin } = require("./fixtures/fixture-ports.cjs");

test.skip(process.env.TOOLING_CONTENT_OUTAGE !== "services", "Needs its own server built while the services section could not be read: npm run test:content:prebuild-outage.");

test("a section the build could not read is sent with the cache tag a publish purges, and the next request after a publish shows the change", async ({ request, baseURL }) => {
  const control = async (data) => expect((await request.post(`${fixtureOrigin(baseURL, "TOOLING_CONTENT_PORT")}/__content`, { data })).ok()).toBe(true);
  const section = async (resource) => {
    const response = await request.get(`/api/content/${resource}`);
    const headers = response.headers();
    return {
      status: response.status(),
      cache: headers["x-nextjs-cache"] ?? null,
      cacheControl: headers["cache-control"],
      cdn: headers["vercel-cdn-cache-control"] ?? null,
      tag: headers["vercel-cache-tag"] ?? null,
      heading: response.ok() ? (await response.json()).data?.heading : null,
    };
  };
  const heading = `Published benefits ${Date.now()}`;
  try {
    expect(await section("about"), "a section the build read").toMatchObject({ status: 200, cache: "HIT", cacheControl: "public, max-age=0, must-revalidate, s-maxage=3600", cdn: null, tag: null });
    expect(await section("services"), "services while the store still fails").toMatchObject({ status: 503, cacheControl: "no-store, max-age=0" });

    await control({ outage: false });
    expect(await section("services"), "services once the store answers").toEqual({
      status: 200,
      cache: null,
      cacheControl: "public, max-age=0, must-revalidate, s-maxage=60",
      cdn: "public, max-age=86400, stale-while-revalidate=31536000",
      tag: "public-content",
      heading: "Synthetic benefits",
    });

    await control({ patch: { _id: "tooling-services", heading } });
    expect(await section("services"), "services on the next request after the publish").toMatchObject({ status: 200, tag: "public-content", heading });
  } finally {
    await control({ reset: true });
  }
});
