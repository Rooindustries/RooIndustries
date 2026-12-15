const { test, expect } = require("./fixtures/isolated-content-test.cjs");
const sharp = require("sharp");
const { createHash, randomBytes } = require("node:crypto");
const { adminControl, login, choose, prepareAdminContext } = require("./fixtures/admin-content.cjs");
const { createContentGate } = require("./fixtures/content-store-gate.cjs");

const LADDER = [128, 320, 640, 960, 1280];
const ONE_YEAR = "max-age=31536000";
const INVALID_MESSAGE = "Image format or dimensions are invalid.";
const UNREADABLE_MESSAGE = "Image bytes do not parse as the declared format.";
const RETRY_MESSAGE = "Image size storage is temporarily unavailable. Retry before the upload expires.";
const UPLOAD_BUTTON = /^(Upload|Replace)$/;

const sha1Of = (bytes) => createHash("sha1").update(bytes).digest("hex");
const sizePath = (sha1, width) => `/storage/v1/object/site-content-public/images/${sha1}-w${width}.webp`;
const noisyPixels = (width, height) => {
  const pixels = Buffer.alloc(width * height * 3);
  randomBytes(Math.min(150000, pixels.length)).copy(pixels);
  return pixels;
};
const png = async (width, height) => ({
  name: `review-${width}x${height}.png`,
  mimeType: "image/png",
  buffer: await sharp(noisyPixels(width, height), { raw: { width, height, channels: 3 } }).png().toBuffer(),
});
const flatFrames = (width, height, count) => {
  const pixels = Buffer.alloc(width * height * count);
  const first = randomBytes(1)[0];
  for (let frame = 0; frame < count; frame += 1) {
    pixels.fill((first + frame * Math.floor(256 / count)) % 256, frame * width * height, (frame + 1) * width * height);
  }
  return sharp(pixels, { raw: { width, height: height * count, channels: 1, pageHeight: height } });
};

const openReviewImage = async (page) => {
  await login(page);
  await choose(page, "Reviews");
  await page.getByRole("region", { name: "Reviews list" }).getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByRole("region", { name: "Editor", exact: true })).toHaveAttribute("aria-busy", "false");
  return page.locator('input[type="file"][aria-label="Review Image"]').locator("xpath=../..");
};

const upload = async (page, asset, file) => {
  const answers = [];
  const record = (response) => {
    if (/\/api\/admin\/content\/assets\/(upload|finalize)$/.test(new URL(response.url()).pathname)) answers.push(response);
  };
  page.on("response", record);
  const chooser = page.waitForEvent("filechooser");
  await asset.getByRole("button", { name: UPLOAD_BUTTON }).click();
  await (await chooser).setFiles(file);
  let outcome;
  await expect
    .poll(async () => {
      const last = answers.at(-1);
      if (!last) return false;
      const body = await last.json();
      if (body.ok && last.url().endsWith("/upload") && !body.data.alreadyExists) return false;
      outcome = body;
      return true;
    })
    .toBe(true);
  await expect(asset.getByRole("button", { name: UPLOAD_BUTTON })).toBeEnabled();
  page.off("response", record);
  return outcome;
};

const storedWidths = ({ width }) => {
  const top = Math.min(width, 1280);
  return [...LADDER.filter((step) => step < top), top];
};
const failures = (request, rules) => request.post(`${adminControl()}/storage-failures`, { data: { rules } });
const storageOrigin = async (request) => (await (await request.get(`${adminControl()}/fixture`)).json()).origins[1];
const registered = async (request, assetId) => {
  const response = await request.get(`${adminControl()}/asset-document?id=${encodeURIComponent(assetId)}`);
  expect(response.ok()).toBe(true);
  return response.json();
};

const expectSizes = async (request, file, original) => {
  const sha1 = sha1Of(file.buffer);
  const widths = storedWidths(original);
  const origin = await storageOrigin(request);
  for (const width of widths) {
    const res = await request.get(`${origin}${sizePath(sha1, width).replace("/object/", "/object/public/")}`);
    expect(res.ok()).toBe(true);
    expect(res.headers()["content-type"]).toBe("image/webp");
    expect(res.headers()["cache-control"]).toBe(ONE_YEAR);
    const meta = await sharp(await res.body()).metadata();
    expect(meta.width).toBe(width);
  }
  const record = await registered(request, `image-${sha1}-${original.width}x${original.height}-${file.name.split(".").pop()}`);
  expect(record.assets).toBe(1);
  expect(record.document.metadata.sizes).toEqual(widths);
};

test.beforeEach(prepareAdminContext);

test("upload generates WebP size ladder, deduplicates repeat bytes, and serves published srcset", async ({ page, request, baseURL }) => {
  const original = { width: 800, height: 500 };
  const file = await png(original.width, original.height);
  const sha1 = sha1Of(file.buffer);
  const asset = await openReviewImage(page);
  try {
    const first = await upload(page, asset, file);
    expect(first.ok).toBe(true);
    await expectSizes(request, file, original);
    const again = await upload(page, asset, file);
    expect(again.data).toMatchObject({ alreadyExists: true, assetId: first.data.assetId });

    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Published. The live site" })).toBeVisible();
    await createContentGate(request, baseURL).rebuild(["/reviews"]);
    await page.goto("/reviews");
    const shown = page.locator(`img[src*="${sha1}"]`);
    await expect(shown).toHaveAttribute("src", new RegExp(`/object/public/site-content-public/images/${sha1}-w800\\.webp$`));
    expect((await shown.getAttribute("srcset")).split(", ").map((s) => s.split(" ")[1])).toEqual(["128w", "320w", "640w", "800w"]);
  } finally {
    expect((await request.post(`${adminControl()}/reset-content`)).ok()).toBe(true);
  }
});

test("storage failure refuses registration and succeeds on retry", async ({ page, request }) => {
  const original = { width: 800, height: 500 };
  const file = await png(original.width, original.height);
  const sha1 = sha1Of(file.buffer);
  const asset = await openReviewImage(page);
  try {
    expect((await failures(request, [{ method: "POST", path: sizePath(sha1, 640) }])).ok()).toBe(true);
    const refused = await upload(page, asset, file);
    expect(refused).toMatchObject({ ok: false, code: "ASSET_STORAGE_UNAVAILABLE", error: RETRY_MESSAGE });
    expect(await registered(request, `image-${sha1}-800x500-png`)).toEqual({ document: null, assets: 0 });
  } finally {
    expect((await failures(request, [])).ok()).toBe(true);
  }
  expect((await upload(page, asset, file)).ok).toBe(true);
  await expectSizes(request, file, original);
});

test("corrupt images and oversize dimensions are rejected while SVG and animated GIF store properly", async ({ page, request }) => {
  const asset = await openReviewImage(page);
  const whole = await png(800, 500);
  const corrupt = { ...whole, buffer: whole.buffer.subarray(0, Math.floor(whole.buffer.length / 2)) };
  expect(await upload(page, asset, corrupt)).toMatchObject({ ok: false, code: "ASSET_VERIFICATION_FAILED", error: UNREADABLE_MESSAGE });

  const tallBuf = await sharp({ create: { width: 1, height: 16384, channels: 3, background: { r: 10, g: 20, b: 30 } }, limitInputPixels: false }).png().toBuffer();
  expect(await upload(page, asset, { name: "tall.png", mimeType: "image/png", buffer: tallBuf })).toMatchObject({ ok: false, code: "ASSET_VERIFICATION_FAILED", error: INVALID_MESSAGE });

  const svgFile = { name: "mark.svg", mimeType: "image/svg+xml", buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="700"><text x="0" y="40">${randomBytes(8).toString("hex")}</text></svg>`) };
  const svgOut = await upload(page, asset, svgFile);
  expect(svgOut.ok).toBe(true);
  expect((await registered(request, svgOut.data.assetId)).document.metadata.sizes).toEqual([]);

  const gifFile = { name: "clip.gif", mimeType: "image/gif", buffer: await flatFrames(320, 200, 3).gif({ delay: [150, 250, 400], loop: 0 }).toBuffer() };
  expect((await upload(page, asset, gifFile)).ok).toBe(true);
  await expectSizes(request, gifFile, { width: 320, height: 200 });
});
