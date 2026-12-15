const { evaluateBrowserTask } = require("./fixtures/browser-task.cjs");
const { test, expect } = require("@playwright/test");

test.use({ javaScriptEnabled: true });

const REVIEW_COUNT = Number(process.env.TOOLING_REVIEW_COUNT || 0);
const CRUISE = 24;
const DESKTOP = { width: 1440, height: 900 };
const LEAD_ORDER = ["Vulture", "SkinzOW", "Hydro", "Reviewer 1", "Reviewer 6", "Reviewer 0", "Reviewer 4"];

function installProbe() {
  const viewport = () => document.querySelector('[role="region"][aria-label="Player reviews"]');
  const groupWidth = () => viewport().firstElementChild.firstElementChild.scrollWidth;
  const firstCards = () => [...viewport().querySelectorAll('[data-group-index="0"]')];
  const pitch = () => {
    const cards = firstCards();
    return cards.length > 1 ? cards[1].offsetLeft - cards[0].offsetLeft : groupWidth();
  };
  const state = () => {
    const el = viewport();
    const cards = firstCards();
    return {
      scrollLeft: el.scrollLeft,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      groupWidth: groupWidth(),
      groups: el.firstElementChild.children.length,
      order: cards.map((card) => card.dataset.reviewId),
      cardWidth: cards[0].offsetWidth,
      pitch: pitch(),
    };
  };
  const record = (duration) =>
    new Promise((resolve) => {
      const el = viewport();
      const samples = [];
      let start = null;
      const frame = (t) => {
        start ??= t;
        samples.push({ t, s: el.scrollLeft });
        if (t - start < duration) {
          requestAnimationFrame(frame);
          return;
        }
        resolve({ groupWidth: groupWidth(), samples });
      };
      requestAnimationFrame(frame);
    });
  window.__reviewsProbe = { state, record };
}

const probe = (page, method, ...args) =>
  evaluateBrowserTask(page, ([name, values]) => window.__reviewsProbe[name](...values), [method, args]);

const openCarousel = async (page, size = DESKTOP) => {
  await page.setViewportSize(size);
  await page.addInitScript(installProbe);
  await page.goto("/", { waitUntil: "load" });
  const region = page.getByRole("region", { name: "Player reviews" });
  await region.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await expect
    .poll(async () => {
      const current = await probe(page, "state");
      return current.groups >= 3 && current.scrollLeft >= current.groupWidth && current.scrollLeft < current.groupWidth * 2;
    })
    .toBe(true);
  return region;
};

const unwrap = (samples, groupWidth) => {
  let shift = 0;
  return samples.map((sample, index) => {
    if (index > 0) {
      const delta = sample.s - samples[index - 1].s;
      if (delta > groupWidth / 2) shift -= groupWidth;
      if (delta < -groupWidth / 2) shift += groupWidth;
    }
    return { t: sample.t, u: sample.s + shift };
  });
};

const speedOf = (points) => {
  const first = points[0];
  const last = points[points.length - 1];
  return ((last.u - first.u) / (last.t - first.t)) * 1000;
};

const visibleReviews = (region) => region.evaluate((el) => {
  const viewport = el.getBoundingClientRect();
  const clear = Number(/rgba\(0, 0, 0, 0\) ([\d.]+)px/.exec(getComputedStyle(el).maskImage)?.[1] || 0);
  return [...el.querySelectorAll("[data-review-id]")]
    .map((card) => ({ id: card.dataset.reviewId, clear, left: card.getBoundingClientRect().left - viewport.left, right: card.getBoundingClientRect().right - viewport.left }))
    .filter((card) => card.right > clear && card.left < viewport.width - clear)
    .sort((a, b) => a.left - b.left);
});

test.beforeEach(async ({ context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL]);
});

test.describe("review carousel", () => {
  test.skip(REVIEW_COUNT === 2, "Runs against the default seven-review fixture.");

  for (const size of [{ width: 390, height: 844 }, DESKTOP]) {
    test(`card sizing, no spill, and visible order at ${size.width}px`, async ({ page }) => {
      const region = await openCarousel(page, size);
      const compact = size.width >= 640;
      const result = await region.evaluate((el) => {
        const cards = [...el.querySelectorAll('[data-group-index="0"]')];
        const spilled = cards.filter((card) => {
          const edge = card.getBoundingClientRect().right + 1;
          return [...card.querySelectorAll("*")]
            .filter((child) => child.getBoundingClientRect().width > 1)
            .some((child) => child.getBoundingClientRect().right > edge);
        }).map((card) => card.dataset.reviewId);
        return { cardWidth: getComputedStyle(cards[0]).width, spilled };
      });
      expect(result.cardWidth).toBe(compact ? "360px" : "320px");
      expect(result.spilled).toEqual([]);
      const ids = (await visibleReviews(region)).map((card) => card.id);
      expect(ids).toEqual(LEAD_ORDER.slice(0, ids.length));
    });
  }

  test("desktop autoplay moves smoothly, arrow buttons step by card pitch, and keyboard focus drops fade", async ({
    page,
  }) => {
    const region = await openCarousel(page);
    const recording = await probe(page, "record", 1200);
    const points = unwrap(recording.samples, recording.groupWidth);
    const speed = speedOf(points);
    expect(speed).toBeGreaterThanOrEqual(CRUISE * 0.5);
    expect(speed).toBeLessThanOrEqual(CRUISE * 1.6);

    const signedStep = (from, to, width) => ((((to - from) % width) + width * 1.5) % width) - width * 0.5;
    const start = await probe(page, "state");
    expect(start.pitch).toBe(start.cardWidth + 16);
    await page.getByRole("button", { name: "Scroll reviews right" }).click();
    await expect.poll(async () => {
      const now = await probe(page, "state");
      return Math.abs(signedStep(start.scrollLeft, now.scrollLeft, start.groupWidth) - start.pitch);
    }, { timeout: 1500, intervals: [100] }).toBeLessThanOrEqual(40);
    await page.getByRole("button", { name: "Scroll reviews left" }).click();
    await expect.poll(async () => {
      const now = await probe(page, "state");
      return Math.abs(signedStep(start.scrollLeft, now.scrollLeft, start.groupWidth));
    }, { timeout: 1500, intervals: [100] }).toBeLessThanOrEqual(40);

    const mask = () => region.evaluate((el) => getComputedStyle(el).maskImage);
    expect(await mask()).toContain("linear-gradient");
    await page.keyboard.press("Shift");
    await region.focus();
    await expect.poll(mask).toBe("none");
    await page.keyboard.press("Tab");
    await expect.poll(mask).toContain("linear-gradient");
  });

  test("reduced-motion snaps arrow navigation immediately and phones disable autoplay", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openCarousel(page);
    const start = await probe(page, "state");
    await page.evaluate(() => {
      const el = document.querySelector('[role="region"][aria-label="Player reviews"]');
      const target = document.querySelector('button[aria-label="Scroll reviews right"]');
      window.__arrowMove = null;
      target.addEventListener("click", () => {
        const before = el.scrollLeft;
        requestAnimationFrame(() => { window.__arrowMove = el.scrollLeft - before; });
      }, { capture: true, once: true });
    });
    await page.getByRole("button", { name: "Scroll reviews right" }).click();
    await expect.poll(() => page.evaluate(() => window.__arrowMove)).not.toBeNull();
    const moved = await page.evaluate(() => window.__arrowMove);
    const wrapped = moved - Math.round(moved / start.groupWidth) * start.groupWidth;
    expect(Math.abs(wrapped - start.pitch)).toBeLessThanOrEqual(2);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    const region = await openCarousel(page, { width: 390, height: 844 });
    await expect(page.getByRole("button", { name: "Scroll reviews left" })).toBeHidden();
    const phoneStart = await region.evaluate((el) => el.scrollLeft);
    await page.waitForTimeout(1000);
    expect(Math.abs((await region.evaluate((el) => el.scrollLeft)) - phoneStart)).toBeLessThanOrEqual(1);
  });

  test("pauses animation frames while offscreen and resumes when scrolled back into view", async ({ page }) => {
    await page.addInitScript(() => {
      const requestFrame = window.requestAnimationFrame.bind(window);
      window.__rafCount = 0;
      window.requestAnimationFrame = (callback) => {
        window.__rafCount += 1;
        return requestFrame(callback);
      };
    });
    const region = await openCarousel(page);
    await page.waitForTimeout(300);
    await page.evaluate(() => window.scrollTo({ top: document.scrollingElement.scrollHeight, behavior: "instant" }));
    await page.waitForTimeout(400);
    const hiddenStart = await page.evaluate(() => window.__rafCount);
    const hiddenScrollStart = await region.evaluate((el) => el.scrollLeft);
    await page.waitForTimeout(800);
    const hiddenRate = (await page.evaluate(() => window.__rafCount)) - hiddenStart;
    expect(hiddenRate).toBeLessThanOrEqual(10);
    expect(await region.evaluate((el) => el.scrollLeft)).toBe(hiddenScrollStart);

    await region.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const resumedRafStart = await page.evaluate(() => window.__rafCount);
    const resumedScrollStart = await region.evaluate((el) => el.scrollLeft);
    await page.waitForTimeout(800);
    expect((await page.evaluate(() => window.__rafCount)) - resumedRafStart).toBeGreaterThan(10);
    expect(Math.abs((await region.evaluate((el) => el.scrollLeft)) - resumedScrollStart)).toBeGreaterThan(2);
  });
});

test.describe("review carousel without JavaScript", () => {
  test.skip(REVIEW_COUNT === 2, "Runs against the default seven-review fixture.");
  test.use({ javaScriptEnabled: false });

  test("no-js-static renders all seven reviews in canonical order", async ({ page, request }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto("/", { waitUntil: "load" });
    const html = await (await request.get("/")).text();
    const htmlReviewIds = [...html.matchAll(/data-review-id="([^"]+)"/g)].map((match) => match[1]);
    expect(htmlReviewIds).toEqual(LEAD_ORDER);
    const region = page.getByRole("region", { name: "Player reviews" });
    await expect(region.locator('[data-group-index="0"]')).toHaveCount(7);
  });
});
