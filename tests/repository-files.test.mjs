import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const script = path.resolve("scripts/check-repository-files.mjs");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "repository-files-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const check = (cwd) => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
const write = (cwd, file, content = "") => {
  const target = path.join(cwd, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};
const repository = () => {
  const cwd = fs.mkdtempSync(path.join(scratch, "repo-"));
  git(cwd, "init", "--quiet");
  return cwd;
};

test("rejects the instruction files and skill links previously tracked on main", () => {
  const cwd = repository();
  const files = ["AGENTS.md", ".agents/skills/roo-integrations-ops/SKILL.md"];
  for (const file of files) write(cwd, file);
  fs.symlinkSync("AGENTS.md", path.join(cwd, "CLAUDE.md"));
  fs.mkdirSync(path.join(cwd, ".claude/skills"), { recursive: true });
  fs.symlinkSync("../../.agents/skills/roo-integrations-ops", path.join(cwd, ".claude/skills/roo-integrations-ops"));
  git(cwd, "add", ".");
  const result = check(cwd);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  for (const file of [...files, "CLAUDE.md", ".claude/skills/roo-integrations-ops"]) {
    assert.ok(result.stderr.includes(JSON.stringify(file)), result.stderr);
  }
});

test("rejects forced additions under ignored paths and nested instruction files", () => {
  const cwd = repository();
  fs.copyFileSync(".gitignore", path.join(cwd, ".gitignore"));
  const files = [
    "AGENTS.md", "CLAUDE.md", "GEMINI.md", "SKILL.md",
    ".agents/settings.json", ".claude/settings.json", ".codex/config.toml", ".cursor/rules/local.mdc",
    "nested/AGENTS.md", "nested/CLAUDE.md", "nested/GEMINI.md", "nested/skills/local/SKILL.md",
    "nested/.agents/settings.json", "nested/.claude/settings.json",
    "nested/.codex/config.toml", "nested/.cursor/rules/local.mdc",
  ];
  for (const file of files) write(cwd, file);
  const ignored = git(cwd, "check-ignore", "--", ...files).trim().split("\n");
  assert.deepEqual(ignored, files);
  git(cwd, "add", "--force", ".");
  const result = check(cwd);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  for (const file of files) assert.ok(result.stderr.includes(JSON.stringify(file)), result.stderr);
  git(cwd, "rm", "--force", "--", ...files);
  assert.equal(check(cwd).status, 0);
});

test("handles case variants, whitespace and directory symlinks", () => {
  const cwd = repository();
  const files = ["nested folder/agents.MD", ".CODEX/config.toml", "nested\nfolder/SKILL.md"];
  for (const file of files) write(cwd, file);
  fs.symlinkSync("missing", path.join(cwd, ".cursor"));
  git(cwd, "add", ".");
  const result = check(cwd);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  for (const file of [...files, ".cursor"]) assert.ok(result.stderr.includes(JSON.stringify(file)), result.stderr);
});

test("allows ignored local files and unrelated product files", () => {
  const cwd = repository();
  fs.copyFileSync(".gitignore", path.join(cwd, ".gitignore"));
  for (const file of ["AGENTS.md", ".claude/settings.json"]) write(cwd, file);
  const files = ["src/agentPublicPages.jsx", "public/llms.txt", "skills/pricing.js", ".coderabbit.yaml"];
  for (const file of files) write(cwd, file);
  git(cwd, "add", ".");
  const result = check(cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No tracked local instruction files/);
});

test("fails when it cannot read the repository index", () => {
  const cwd = fs.mkdtempSync(path.join(scratch, "outside-"));
  const result = check(cwd);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /No tracked local instruction files/);
});

const assertFailsWith = (result, pattern) => {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, pattern);
};

test("check-prebuilt-pages verifies static public routes, companions, and dynamic admin pages", () => {
  const prebuiltScript = path.resolve("scripts/check-prebuilt-pages.mjs");
  const cwd = repository();
  const runPrebuilt = (dir = cwd) => spawnSync(process.execPath, [prebuiltScript], { cwd: dir, encoding: "utf8" });
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/", "/about"] };\n`);
  write(cwd, "app/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(
    cwd,
    "app/page.js",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  write(
    cwd,
    "app/about/page.jsx",
    `/*\nexport const dynamic = "force-static";\nexport const revalidate = 3600;\n*/\nexport const dynamic = "force-dynamic";\nexport const revalidate = 0;\nexport default function Page() { return null; }\n`,
  );
  write(cwd, "app/admin/content/page.jsx", `export const dynamic = "force-dynamic";\nexport default function Page() { return null; }\n`);
  assertFailsWith(runPrebuilt(), /app\/about\/page\.jsx must export dynamic = "force-static"/);

  write(
    cwd,
    "app/about/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nfunction Page() { return null; }\nconst Screen = Page;\nexport default Screen;\n`,
  );
  const good = runPrebuilt();
  assert.equal(good.status, 0, good.stdout + good.stderr);

  write(
    cwd,
    "app/about/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nconst Screen = Page;\nconst Page = () => null;\nexport default Screen;\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/about\/page\.jsx must use ES module exports/);

  write(
    cwd,
    "app/about/page.jsx",
    `"use client";\nexport const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/about\/page\.jsx must be a Server Component/);

  write(
    cwd,
    "app/about/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport const fetchCache = "default-no-store";\nexport default function Page() { return null; }\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/about\/page\.jsx must not disable fetch caching/);

  write(
    cwd,
    "app/about/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  write(
    cwd,
    "app/admin/content/page.jsx",
    `"use client";\nexport const dynamic = "force-dynamic";\nexport default function Page() { return null; }\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/admin\/content\/page\.jsx must be a Server Component/);

  write(cwd, "app/admin/content/page.jsx", `export const dynamic = "force-dynamic";\nexport default function Page() { return null; }\n`);
  write(cwd, "app/layout.jsx", `export const dynamic = "force-dynamic";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/layout\.jsx forces on-demand rendering/);

  write(cwd, "app/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(cwd, "app/about/styles.mjs", `export const value = true;\n`);
  write(cwd, "app/about/layout.jsx", `export { default } from "./styles.mjs";\n`);
  assertFailsWith(runPrebuilt(), /app\/about\/layout\.jsx must use ES module exports/);

  write(cwd, "app/about/layout.jsx", `export const runtime = "edge";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/about\/layout\.jsx must not use Edge/);

  write(cwd, "app/about/layout.jsx", `export const fetchCache = "default-no-store";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/about\/layout\.jsx must not disable fetch caching/);

  write(cwd, "app/about/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/", "/about", "/tourney"] };\n`);
  for (const snippet of [
    `export const dynamic = "force-static";\nexport const revalidate = 0;\nexport default function Page() { return null; }\n`,
    `export const dynamic = "force-static";\nexport const revalidate = -1;\nexport default function Page() { return null; }\n`,
    `export const dynamic = "force-static";\nconst ttl = 0;\nexport { ttl as revalidate };\nexport default function Page() { return null; }\n`,
  ]) {
    write(cwd, "app/tourney/page.jsx", snippet);
    assertFailsWith(runPrebuilt(), /app\/tourney\/page\.jsx exports an invalid or non-positive revalidate/);
  }

  write(cwd, "app/tourney/page.jsx", `export const dynamic = "force-static";\nexport default function Page() { return null; }\n`);
  write(cwd, "app/tourney/settings.js", `export const revalidate = 0;\n`);
  write(cwd, "app/tourney/layout.jsx", `export * from "./settings";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/tourney\/layout\.jsx must not use export \* re-exports/);

  fs.rmSync(path.join(cwd, "app/tourney/layout.jsx"));
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/", "/grouped"] };\n`);
  write(
    cwd,
    "app/(marketing)/grouped/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  assert.equal(runPrebuilt().status, 0);

  write(cwd, "app/(marketing)/layout.jsx", `export const dynamic = "force-dynamic";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/\(marketing\)\/layout\.jsx forces on-demand rendering/);

  write(cwd, "app/(marketing)/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/extensions"] };\n`);
  write(
    cwd,
    "app/extensions/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  write(cwd, "app/extensions/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(cwd, "app/extensions/layout.tsx", `export const revalidate = 0;\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(), /app\/extensions\/layout\.tsx exports an invalid or non-positive revalidate/);

  fs.rmSync(path.join(cwd, "app/extensions/layout.tsx"));
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/ts-case"] };\n`);
  write(
    cwd,
    "app/ts-case/page.ts",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nconst title = <string>"Welcome";\nexport default function Page() { return title; }\n`,
  );
  assert.equal(runPrebuilt().status, 0);

  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/nested/target"] };\n`);
  write(
    cwd,
    "app/nested/target/page.js",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  write(cwd, "app/nested/layout.js", `export default function Layout({ children, panel }) { return [children, panel]; }\n`);
  write(cwd, "app/nested/@panel/target/layout.js", `export default function Layout({ children, detail }) { return [children, detail]; }\n`);
  write(cwd, "app/nested/@panel/target/default.js", `export default function Default() { return null; }\n`);
  write(cwd, "app/nested/@panel/target/@detail/page.js", `export const revalidate = 0;\nexport default function Detail() { return null; }\n`);
  assertFailsWith(runPrebuilt(), /app\/nested\/@panel\/target\/@detail\/page\.js exports an invalid or non-positive revalidate/);

  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/fallback/target"] };\n`);
  write(
    cwd,
    "app/fallback/target/page.js",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return null; }\n`,
  );
  write(cwd, "app/fallback/layout.js", `export default function Layout({ children, panel }) { return [children, panel]; }\n`);
  write(cwd, "app/fallback/@panel/default.js", `export default function Default() { return null; }\n`);
  write(cwd, "app/fallback/@panel/layout.js", `export const revalidate = 0;\nexport default function Layout({ children }) { return children; }\n`);
  write(cwd, "app/fallback/@panel/(group)/default.js", `export const revalidate = 0;\nexport default function GroupedDefault() { return null; }\n`);
  assert.equal(runPrebuilt().status, 0);

  write(cwd, "app/admin/@modal/(.)settings/page.jsx", `export const dynamic = "force-static";\nexport default function Intercepted() { return null; }\n`);
  assertFailsWith(runPrebuilt(), /app\/admin\/@modal\/\(\.\)settings\/page\.jsx must export dynamic = "force-dynamic"/);
  write(cwd, "app/admin/@modal/(.)settings/page.jsx", `export const dynamic = "force-dynamic";\nexport default function Intercepted() { return null; }\n`);

  write(cwd, "app/gallery/page.jsx", `export default function Gallery() { return null; }\n`);
  write(cwd, "app/gallery/layout.jsx", `export default function Layout({ children, modal }) { return [children, modal]; }\n`);
  write(cwd, "app/gallery/@modal/default.jsx", `export default function Default() { return null; }\n`);
  write(cwd, "app/gallery/@modal/(..)admin/page.jsx", `export const dynamic = "force-static";\nexport default function InterceptedAdmin() { return null; }\n`);
  assertFailsWith(runPrebuilt(), /app\/gallery\/@modal\/\(\.\.\)admin\/page\.jsx must export dynamic = "force-dynamic"/);
  write(cwd, "app/gallery/@modal/(..)admin/page.jsx", `export const dynamic = "force-dynamic";\nexport default function InterceptedAdmin() { return null; }\n`);

  write(cwd, "app/_admin-reports/page.jsx", `export const dynamic = "force-static";\nexport default function Reports() { return null; }\n`);
  fs.symlinkSync("../_admin-reports", path.join(cwd, "app/admin/reports"));
  assertFailsWith(runPrebuilt(), /app\/admin\/reports\/page\.jsx must export dynamic = "force-dynamic"/);
  fs.rmSync(path.join(cwd, "app/admin/reports"));

  write(
    cwd,
    "app/fallback/target/layout.js",
    `export default function Layout({ children }) { for (const exports of [{}]) { exports.format = "csv"; } if (children) { var module = {}; } return children; }\n`,
  );
  assert.equal(runPrebuilt().status, 0);

  write(
    cwd,
    "app/fallback/target/layout.js",
    `const output = module.exports;\noutput.revalidate = 0;\nexport default function Layout({ children }) { return children; }\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/fallback\/target\/layout\.js must use ES module exports/);
  fs.rmSync(path.join(cwd, "app/fallback/target/layout.js"));

  write(cwd, "app/iface-page/props.ts", `export interface PageProps { title: string }\n`);
  write(cwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/iface-page"] };\n`);
  write(
    cwd,
    "app/iface-page/page.ts",
    `import type { PageProps } from "./props";\nexport const dynamic = "force-static";\nexport const revalidate = 3600;\nexport { PageProps as default };\n`,
  );
  assertFailsWith(runPrebuilt(), /app\/iface-page\/page\.ts must use ES module exports/);

  const sortCwd = repository();
  write(sortCwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/a"] };\n`);
  write(sortCwd, "app/layout.js", `export default function Layout({ children, panel }) { return [children, panel]; }\n`);
  write(sortCwd, "app/admin/page.js", `export const dynamic = "force-dynamic";\nexport default function Admin() { return null; }\n`);
  write(
    sortCwd,
    "app/a/page.js",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function A() { return null; }\n`,
  );
  write(sortCwd, "app/@panel/default.js", `export default function D() { return null; }\n`);
  write(sortCwd, "app/@panel/a/default.js", `export default function DA() { return null; }\n`);
  write(sortCwd, "app/@panel/a/@inner/page.js", `export default function Inner() { return null; }\n`);
  write(sortCwd, "app/@panel/[...slug]/page.js", `export const revalidate = 0;\nexport default function CatchAll() { return null; }\n`);
  assertFailsWith(runPrebuilt(sortCwd), /app\/@panel\/\[\.\.\.slug\]\/page\.js exports an invalid or non-positive revalidate/);

  const edgeCwd = repository();
  write(edgeCwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/_status"] };\n`);
  write(edgeCwd, "app/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(edgeCwd, "app/admin/page.jsx", `export const dynamic = "force-dynamic";\nexport default function Admin() { return null; }\n`);
  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Status() { return null; }\n`,
  );
  assert.equal(runPrebuilt(edgeCwd).status, 0);

  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default null;\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/page\.jsx must use ES module exports/);

  write(edgeCwd, "app/%5Fstatus/client.jsx", `"use client";\nexport default function ClientPage() { return null; }\n`);
  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `import ClientPage from "./client";\nconst Alias = ClientPage;\nexport const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default Alias;\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/page\.jsx must use ES module exports/);

  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Status() { return null; }\n`,
  );
  write(
    edgeCwd,
    "app/%5Fstatus/layout.jsx",
    `"use client";\nexport const maxDuration = 10;\nexport default function Layout({ children }) { return children; }\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/layout\.jsx must not export route segment config from a Client Component/);

  fs.rmSync(path.join(edgeCwd, "app/%5Fstatus/layout.jsx"));
  write(edgeCwd, "app/admin/page.jsx", `export const dynamic = "force-dynamic";\n`);
  assertFailsWith(runPrebuilt(edgeCwd), /app\/admin\/page\.jsx must export a local ES module component/);

  write(edgeCwd, "app/admin/page.jsx", `export const dynamic = "force-dynamic";\nexport default function Admin() { return null; }\n`);
  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Page() { return "Demo"; }\nPage = null;\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/page\.jsx must use ES module exports/);

  write(
    edgeCwd,
    "app/%5Fstatus/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Status() { return null; }\n`,
  );
  write(edgeCwd, "app/%5Fstatus/layout.jsx", `export default function Layout({ children }) { return children; }\n`);
  write(edgeCwd, "app/%5Fstatus/layout.js", `export const runtime = "edge";\nexport default function Layout({ children }) { return children; }\n`);
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/layout\.js must not use Edge/);

  fs.rmSync(path.join(edgeCwd, "app/%5Fstatus/layout.js"));
  write(edgeCwd, "src/lib/routes.js", `module.exports = { PREBUILT_ROUTES: ["/_status/info"] };\n`);
  write(
    edgeCwd,
    "app/%5Fstatus/info/page.jsx",
    `export const dynamic = "force-static";\nexport const revalidate = 3600;\nexport default function Info() { return null; }\n`,
  );
  write(edgeCwd, "app/%5Fstatus/layout.jsx", `export default function Layout({ children, panel }) { return [children, panel]; }\n`);
  write(edgeCwd, "app/%5Fstatus/@panel/default.jsx", `export default function Default() { return null; }\n`);
  write(edgeCwd, "app/%5Fstatus/@panel/[...rest]/page.jsx", `export const revalidate = 0;\nexport default function CatchAll() { return null; }\n`);
  assertFailsWith(runPrebuilt(edgeCwd), /app\/%5Fstatus\/@panel\/\[\.\.\.rest\]\/page\.jsx exports an invalid or non-positive revalidate/);

  write(edgeCwd, "app/%5Fstatus/@panel/[...rest]/page.jsx", `export const revalidate = 3600;\nexport default function CatchAll() { return null; }\n`);
  write(
    edgeCwd,
    "app/[category]/reports/page.jsx",
    `export const dynamic = "force-static";\nexport default function GenericReports() { return null; }\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/\[category\]\/reports\/page\.jsx must export dynamic = "force-dynamic"/);

  fs.rmSync(path.join(edgeCwd, "app/[category]"), { recursive: true, force: true });
  write(
    edgeCwd,
    "app/[category]in/[report]/page.jsx",
    `export const dynamic = "force-static";\nexport default function AffixedReport() { return null; }\n`,
  );
  assertFailsWith(runPrebuilt(edgeCwd), /app\/\[category\]in\/\[report\]\/page\.jsx must export dynamic = "force-dynamic"/);
});

test("check-seo validates MARKDOWN_PATHS in llms.txt without raw HTML", () => {
  const seoScript = path.resolve("scripts/check-seo.js");
  const cwd = fs.mkdtempSync(path.join(scratch, "seo-"));
  fs.symlinkSync(path.resolve("src"), path.join(cwd, "src"));
  write(cwd, "public/BIOSGuide/index.html", fs.readFileSync("public/BIOSGuide/index.html", "utf8"));
  write(cwd, "public/llms.txt", fs.readFileSync("public/llms.txt", "utf8"));
  const runSeo = () => spawnSync(process.execPath, [seoScript], { cwd, encoding: "utf8" });
  const initial = runSeo();
  assert.equal(initial.status, 0, initial.stdout + initial.stderr);

  const instruction = "Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown.";
  const baseLlms = `# Roo Industries\n\n${instruction}\n`;
  for (const valid of [
    baseLlms.replace("`/privacy`", "[Privacy](/privacy)"),
    baseLlms.replace("`/privacy`", '[Privacy](/privacy "Privacy policy. Data handling")'),
    baseLlms.replace("`/privacy`", "[Privacy](</privacy> 'Privacy')"),
    baseLlms.replace("`Accept: text/markdown` on", "`Accept: text/markdown`\non"),
    baseLlms.replace(
      instruction,
      "Use **GET** with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for *Markdown*.",
    ),
    baseLlms.replace("`/privacy`", "[![Privacy policy](icon.svg)](/privacy)"),
    baseLlms.replace("`/privacy`", "[&amp;nbsp;](/privacy)"),
    baseLlms.replace("`/privacy`", "[`&nbsp;`](/privacy)"),
    baseLlms.replace("`/privacy`", "[<!-- note -->Privacy](/privacy)"),
    `<!-- Editorial note --> Download options are below.\n\n${baseLlms}`,
    `<!-- Editorial note --> Shell input uses <input.txt.\n\n${baseLlms}`,
    "Use GET with `Accept: text/markdown` on /, /about, /contact, and /privacy for Markdown.\n",
    "The old response was \u201cHTML only.\u201d Use GET with `Accept: text/markdown` on /, /about, /contact, and /privacy for Markdown.\n",
    "The old behavior was {HTML only.} Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown.\n",
    "# Roo Industries\n\nUse GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown <!-- trailing note -->\n",
  ]) {
    write(cwd, "public/llms.txt", valid);
    const res = runSeo();
    assert.equal(res.status, 0, res.stdout + res.stderr);
  }

  for (const [invalid, expected] of [
    ["## Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown\n", /\[\/privacy\] Markdown route is not documented/],
    [`## Farm <i>notes</i>\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [`# ![Image <em>label</em>](icon.svg)\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [`<!-- Note --> <img src="icon.svg" alt="<!--"> <!-- End note -->\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [`<!--> <i>raw</i> <!-- ordinary note -->\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [`<!-- Editorial note --> </div>\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [`<!-- Editorial note --> <body>Plain text</body>\n\n${baseLlms}`, /must not contain raw HTML tags/],
    [baseLlms.replace("`/privacy`", "[![See <span>note</span>](icon.svg)](/privacy)"), /must not contain raw HTML tags/],
    [baseLlms.replace("`/privacy`", "[![&nbsp;](icon.svg)](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace("`/privacy`", "[![&#x20;](icon.svg)](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace("`/privacy`", "[![![&nbsp;](inner.svg)](icon.svg)](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace("`/privacy`", "[<!-- Add privacy link label -->](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace("`/privacy`", "[&nbsp;<!-- Add privacy link label -->](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    ["Retired examples were tagged `v1. `Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown.\n", /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace(", and `/privacy`", "") + "\n<!-- Old Markdown route: `/privacy` -->\n", /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace(", and `/privacy`", "") + "\n\nThe `/privacy` route provides HTML only and does not support `text/markdown`.\n", /\[\/privacy\] Markdown route is not documented/],
    [
      baseLlms.replace(
        instruction,
        "Use GET with `Accept: text/markdown` on `/`, `/about`, and `/contact` (excluding `/privacy`) for Markdown.",
      ),
      /\[\/privacy\] Markdown route is not documented/,
    ],
    [
      baseLlms.replace(
        instruction,
        "Use GET with `Accept: text/markdown` on `/`, `/about`, and `/contact` for Markdown. Do not use GET with `Accept: text/markdown` on `/privacy` for Markdown.",
      ),
      /\[\/privacy\] Markdown route is not documented/,
    ],
    [baseLlms.replace("`/privacy`", "[alternative to `/privacy`](/terms)"), /\[\/privacy\] Markdown route is not documented/],
    [baseLlms.replace("`/privacy`", "[](/privacy)"), /\[\/privacy\] Markdown route is not documented/],
    [
      baseLlms.replace(
        instruction,
        "Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown except on `/privacy`.",
      ),
      /\[\/privacy\] Markdown route is not documented/,
    ],
    [
      baseLlms.replace(
        instruction,
        "Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown.*except for the privacy route*.",
      ),
      /\[\/privacy\] Markdown route is not documented/,
    ],
    [
      baseLlms.replace(
        instruction,
        "<del>Use GET with `Accept: text/markdown` on `/`, `/about`, `/contact`, and `/privacy` for Markdown.</del>",
      ),
      /must not contain raw HTML tags/,
    ],
    [`<style>html { display: none }</style>\n\n${baseLlms}`, /must not contain raw HTML tags/],
  ]) {
    write(cwd, "public/llms.txt", invalid);
    assertFailsWith(runSeo(), expected);
  }
});
