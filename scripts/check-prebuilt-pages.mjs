import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const espree = require("espree");
const eslintScope = require("eslint-scope");
const { transformSync } = require("next/dist/build/swc");
const { PREBUILT_ROUTES } = require(path.resolve("src/lib/routes.js"));
const { getAppPageStaticInfo } = require("next/dist/build/analysis/get-page-static-info");
const { AppSegmentConfigSchemaKeys } = require("next/dist/build/segment-config/app/app-segment-config");
const { normalizeCatchAllRoutes } = require("next/dist/build/normalize-catchall-routes");
const { normalizeAppPath } = require("next/dist/shared/lib/router/utils/app-paths");
const {
  extractInterceptionRouteInformation,
  isInterceptionRouteAppPath,
} = require("next/dist/shared/lib/router/utils/interception-routes");
const { getRouteRegex } = require("next/dist/shared/lib/router/utils/route-regex");
const { isParallelRouteSegment } = require("next/dist/shared/lib/segment");
const nextAppLoader = require("next/dist/build/webpack/loaders/next-app-loader").default;

const STATIC_WITHOUT_REVALIDATE = new Set(["/tourney"]);
const PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];
const ROUTE_CONFIG_FILE = /^(?:layout|page|default)\.[^.]+$/;
const EAGER_IMPORT = /import\(\/\* webpackMode: "eager" \*\/ ("(?:\\.|[^"\\])*")\)/g;

const resolveFile = (dir, base) => {
  for (const ext of PAGE_EXTENSIONS) {
    const candidate = path.join(dir, `${base}.${ext}`);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
};

const listSubdirs = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => {
      if (entry.name.startsWith("_")) return false;
      if (entry.isDirectory()) return true;
      if (!entry.isSymbolicLink()) return false;
      try {
        return statSync(path.join(dir, entry.name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((entry) => entry.name);
};

const collectAppPageEntries = (dir, out = [], visited = new Set()) => {
  let realDir;
  try {
    realDir = realpathSync(dir);
  } catch {
    return out;
  }
  if (visited.has(realDir)) return out;
  visited.add(realDir);
  const pageFile = resolveFile(dir, "page");
  if (pageFile) {
    const relNoExt = pageFile.split(path.sep).slice(1).join("/").replace(/\.[^.]+$/, "");
    const appPath = `/${relNoExt}`;
    const hasParallel = relNoExt.split("/").some((segment) => isParallelRouteSegment(segment));
    const normalized = normalizeAppPath(appPath);
    out.push({
      file: pageFile,
      appPath,
      normalizedRoute: normalized,
      route: normalized.replace(/%5F/g, "_"),
      hasParallel,
      isInterception: isInterceptionRouteAppPath(normalized),
    });
  }
  for (const name of listSubdirs(dir)) {
    collectAppPageEntries(path.join(dir, name), out, visited);
  }
  visited.delete(realDir);
  return out;
};

const resolveAdminTargetRoute = (entry) => {
  if (!entry.isInterception) return entry.route;
  try {
    return extractInterceptionRouteInformation(entry.normalizedRoute).interceptedRoute.replace(/%5F/g, "_");
  } catch {
    return entry.route;
  }
};

const collectRouteFilesWithNextLoader = async (primaryEntry, appPaths) => {
  const appDir = path.resolve("app");
  const relFromApp = path.relative(appDir, path.resolve(primaryEntry.file)).split(path.sep).join("/");
  const loaderContext = {
    _module: { buildInfo: {} },
    addDependency() {},
    addContextDependency() {},
    addMissingDependency() {},
    getOptions: () => ({
      name: `app${primaryEntry.appPath}`,
      appDir,
      appPaths,
      pagePath: `private-next-app-dir/${relFromApp}`,
      pageExtensions: PAGE_EXTENSIONS,
      rootDir: process.cwd(),
      tsconfigPath: path.resolve("tsconfig.json"),
      isDev: false,
      nextConfigOutput: undefined,
      preferredRegion: undefined,
      basePath: "",
      middlewareConfig: Buffer.from("{}").toString("base64"),
    }),
  };
  const code = await nextAppLoader.call(loaderContext);
  const seen = new Set();
  const files = [];
  const addFile = (rel) => {
    if (!seen.has(rel)) {
      seen.add(rel);
      files.push(rel);
    }
  };
  for (const match of code.matchAll(EAGER_IMPORT)) {
    const modulePath = JSON.parse(match[1]);
    if (!modulePath.startsWith(appDir + path.sep)) continue;
    const base = path.basename(modulePath);
    if (!ROUTE_CONFIG_FILE.test(base)) continue;
    addFile(path.relative(process.cwd(), modulePath));
    if (base.startsWith("layout.")) {
      const dir = path.dirname(modulePath);
      for (const ext of PAGE_EXTENSIONS) {
        const sibling = path.join(dir, `layout.${ext}`);
        try {
          if (statSync(sibling).isFile()) addFile(path.relative(process.cwd(), sibling));
        } catch {}
      }
    }
  }
  let dir = path.dirname(path.resolve(primaryEntry.file));
  while (dir === appDir || dir.startsWith(appDir + path.sep)) {
    for (const ext of PAGE_EXTENSIONS) {
      const candidate = path.join(dir, `layout.${ext}`);
      try {
        if (statSync(candidate).isFile()) addFile(path.relative(process.cwd(), candidate));
      } catch {}
    }
    if (dir === appDir) break;
    dir = path.dirname(dir);
  }
  return files;
};

const collectPatternNames = (pattern, names) => {
  if (!pattern) return;
  if (pattern.type === "Identifier") {
    names.add(pattern.name);
  } else if (pattern.type === "AssignmentPattern") {
    collectPatternNames(pattern.left, names);
  } else if (pattern.type === "RestElement") {
    collectPatternNames(pattern.argument, names);
  } else if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties || []) {
      collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, names);
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const el of pattern.elements || []) collectPatternNames(el, names);
  }
};

const configCache = new Map();
const exportInfoCache = new Map();

const COMPONENT_EXPR_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);

const collectLocalBindings = (stmts, localComponents, localAliases, state) => {
  for (const stmt of stmts) {
    if (stmt.type === "FunctionDeclaration" && stmt.id?.type === "Identifier") {
      localComponents.set(stmt.id.name, { hoisted: true, order: state.order++ });
    } else if (stmt.type === "ClassDeclaration" && stmt.id?.type === "Identifier") {
      localComponents.set(stmt.id.name, { hoisted: false, order: state.order++ });
    } else if (stmt.type === "VariableDeclaration" && stmt.kind === "const") {
      for (const decl of stmt.declarations) {
        const order = state.order++;
        if (decl.id?.type === "Identifier" && COMPONENT_EXPR_TYPES.has(decl.init?.type)) {
          localComponents.set(decl.id.name, { hoisted: false, order });
        } else if (decl.id?.type === "Identifier" && decl.init?.type === "Identifier") {
          localAliases.set(decl.id.name, { target: decl.init.name, order });
        }
      }
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      collectLocalBindings([stmt.declaration], localComponents, localAliases, state);
    } else {
      state.order++;
    }
  }
};

const readExportInfo = (file) => {
  const abs = path.resolve(file);
  if (exportInfoCache.has(abs)) return exportInfoCache.get(abs);
  const code = readFileSync(abs, "utf8");
  const isTs = /\.[cm]?tsx?$/.test(abs);
  const isJsx = !/\.[cm]?ts$/.test(abs);
  const transformed = transformSync(code, {
    filename: abs,
    jsc: {
      parser: isTs ? { syntax: "typescript", tsx: isJsx } : { syntax: "ecmascript", jsx: isJsx },
      transform: isJsx ? { react: { runtime: "automatic" } } : undefined,
      target: "es2022",
    },
    module: { type: "es6" },
  });
  const ast = espree.parse(transformed.code, { ecmaVersion: "latest", sourceType: "module", range: true });
  const scopeManager = eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType: "module" });
  const freeGlobals = new Set(scopeManager.globalScope.through.map((ref) => ref.identifier.name));
  const hasCommonJsExports = freeGlobals.has("exports") || freeGlobals.has("module");
  let isClientModule = false;
  for (const stmt of ast.body) {
    if (
      stmt.type !== "ExpressionStatement" ||
      stmt.expression?.type !== "Literal" ||
      typeof stmt.expression.value !== "string"
    ) {
      break;
    }
    if (stmt.expression.value === "use client") {
      isClientModule = true;
      break;
    }
  }
  const localComponents = new Map();
  const localAliases = new Map();
  const stmtOrders = new Map();
  const orderState = { order: 0 };
  for (const stmt of ast.body) {
    stmtOrders.set(stmt, orderState.order);
    collectLocalBindings([stmt], localComponents, localAliases, orderState);
  }
  const moduleScope = scopeManager.scopes.find((scope) => scope.type === "module") || scopeManager.globalScope;
  const isImmutableLocalComponent = (name, maxOrder = Infinity, seen = new Set()) => {
    if (!name || seen.has(name)) return false;
    const variable = moduleScope.set.get(name);
    if (!variable || variable.references.some((ref) => ref.isWrite() && !ref.init)) return false;
    if (localComponents.has(name)) {
      const entry = localComponents.get(name);
      return entry.hoisted || entry.order < maxOrder;
    }
    if (localAliases.has(name)) {
      const alias = localAliases.get(name);
      if (!(alias.order < maxOrder)) return false;
      seen.add(name);
      return isImmutableLocalComponent(alias.target, alias.order, seen);
    }
    return false;
  };
  const names = new Set();
  let hasStarExport = false;
  let hasEsDefaultExport = false;
  for (const stmt of ast.body) {
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (COMPONENT_EXPR_TYPES.has(decl?.type)) {
        const namedId = (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") && decl.id?.name;
        if (!namedId || !moduleScope.set.get(namedId)?.references.some((ref) => ref.isWrite() && !ref.init)) {
          hasEsDefaultExport = true;
        }
      } else if (decl?.type === "Identifier" && isImmutableLocalComponent(decl.name, stmtOrders.get(stmt))) {
        hasEsDefaultExport = true;
      }
      continue;
    }
    if (stmt.type === "ExportAllDeclaration") {
      hasStarExport = true;
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.declaration?.type === "VariableDeclaration") {
      for (const decl of stmt.declaration.declarations) {
        collectPatternNames(decl.id, names);
      }
    } else if (stmt.declaration?.id?.type === "Identifier") {
      names.add(stmt.declaration.id.name);
    }
    for (const spec of stmt.specifiers || []) {
      const exported = spec.exported?.name ?? spec.exported?.value;
      if (exported) {
        names.add(exported);
        if (exported === "default" && !stmt.source && spec.local?.type === "Identifier" && isImmutableLocalComponent(spec.local.name)) {
          hasEsDefaultExport = true;
        }
      }
    }
  }
  const info = { names, hasStarExport, hasEsDefaultExport, hasCommonJsExports, isClientModule };
  exportInfoCache.set(abs, info);
  return info;
};

const assertValidOptionalRevalidate = (file, config, exported, route) => {
  if (!exported.has("revalidate") && config.revalidate === undefined) return;
  const ok = config.revalidate === false || (typeof config.revalidate === "number" && config.revalidate > 0);
  assert.ok(ok, `${file} exports an invalid or non-positive revalidate (${String(config.revalidate)}) for prebuilt route ${route}`);
};

const assertValidRuntimeAndFetchCache = (file, config, exported, route) => {
  assert.ok(
    (!exported.has("runtime") || config.runtime !== undefined) &&
      config.runtime !== "edge" &&
      config.runtime !== "experimental-edge",
    `${file} must not use Edge or non-static runtime on prebuilt route ${route}`,
  );
  assert.ok(
    (!exported.has("fetchCache") || config.fetchCache !== undefined) &&
      config.fetchCache !== "force-no-store" &&
      config.fetchCache !== "default-no-store" &&
      config.fetchCache !== "only-no-store",
    `${file} must not disable fetch caching on prebuilt route ${route}`,
  );
};

const readStaticConfig = async (file) => {
  if (configCache.has(file)) return configCache.get(file);
  const rel = file.split(path.sep).slice(1).join("/").replace(/\.[^.]+$/, "");
  const info = await getAppPageStaticInfo({
    page: `/${rel}`,
    pageFilePath: path.resolve(file),
    nextConfig: {},
    isDev: false,
  });
  const config = info.config || {};
  configCache.set(file, config);
  return config;
};

const allAppEntries = collectAppPageEntries("app");
const nonInterceptEntries = allAppEntries.filter((entry) => !entry.isInterception);
const entriesByRoute = new Map();
const appPathsByRoute = Object.create(null);
for (const entry of nonInterceptEntries) {
  const list = entriesByRoute.get(entry.route) || [];
  list.push(entry);
  entriesByRoute.set(entry.route, list);
  (appPathsByRoute[entry.route] ||= []).push(entry.appPath);
}
normalizeCatchAllRoutes(appPathsByRoute);
for (const key of Object.keys(appPathsByRoute)) {
  appPathsByRoute[key].sort();
}

for (const route of PREBUILT_ROUTES) {
  const routeEntries = entriesByRoute.get(route) || [];
  const primaryMatches = routeEntries.filter((entry) => !entry.hasParallel);
  assert.ok(primaryMatches.length > 0, `Missing prebuilt page file for ${route}`);
  assert.equal(primaryMatches.length, 1, `Ambiguous prebuilt page files for ${route}: ${primaryMatches.map((item) => item.file).join(", ")}`);
  const primary = primaryMatches[0];
  const config = await readStaticConfig(primary.file);
  const { names: exported, hasStarExport, hasEsDefaultExport, hasCommonJsExports, isClientModule } = readExportInfo(primary.file);
  assert.ok(!isClientModule, `${primary.file} must be a Server Component on prebuilt route ${route}`);
  assert.ok(!hasStarExport, `${primary.file} must not use export * re-exports on prebuilt route ${route}`);
  assert.ok(!hasCommonJsExports && hasEsDefaultExport, `${primary.file} must use ES module exports on prebuilt route ${route}`);
  assert.equal(config.dynamic, "force-static", `${primary.file} must export dynamic = "force-static"`);
  assertValidRuntimeAndFetchCache(primary.file, config, exported, route);
  if (STATIC_WITHOUT_REVALIDATE.has(route)) {
    assertValidOptionalRevalidate(primary.file, config, exported, route);
  } else {
    assert.equal(config.revalidate, 3600, `${primary.file} must export revalidate = 3600`);
  }
  const routeFiles = await collectRouteFilesWithNextLoader(
    primary,
    appPathsByRoute[route] || [primary.appPath],
  );
  for (const companionFile of routeFiles) {
    if (companionFile === primary.file) continue;
    const companionConfig = await readStaticConfig(companionFile);
    const {
      names: companionExported,
      hasStarExport: companionStarExport,
      hasEsDefaultExport: companionEsDefault,
      hasCommonJsExports: companionCjs,
      isClientModule: companionIsClient,
    } = readExportInfo(companionFile);
    assert.ok(!companionStarExport, `${companionFile} must not use export * re-exports for prebuilt route ${route}`);
    assert.ok(!companionCjs && companionEsDefault, `${companionFile} must use ES module exports for prebuilt route ${route}`);
    const hasSegmentConfig = AppSegmentConfigSchemaKeys.some((key) => companionExported.has(key));
    assert.ok(
      !(companionIsClient && hasSegmentConfig),
      `${companionFile} must not export route segment config from a Client Component for prebuilt route ${route}`,
    );
    assert.ok(
      (!companionExported.has("dynamic") || companionConfig.dynamic !== undefined) &&
        companionConfig.dynamic !== "force-dynamic",
      `${companionFile} forces on-demand rendering for prebuilt route ${route}`,
    );
    assertValidOptionalRevalidate(companionFile, companionConfig, companionExported, route);
    assertValidRuntimeAndFetchCache(companionFile, companionConfig, companionExported, route);
  }
}

const matchesAdminNamespace = (route) => {
  const firstSegment = route.split("/").filter(Boolean)[0] || "";
  return Boolean(firstSegment) && getRouteRegex(`/${firstSegment}`).re.test("/admin");
};

const adminPages = allAppEntries
  .filter((entry) => matchesAdminNamespace(resolveAdminTargetRoute(entry)))
  .map((entry) => entry.file);
assert.ok(adminPages.length > 0, "No admin pages found under app/admin");
for (const file of adminPages) {
  const { isClientModule, hasStarExport, hasEsDefaultExport, hasCommonJsExports } = readExportInfo(file);
  assert.ok(!isClientModule, `${file} must be a Server Component so dynamic = "force-dynamic" applies`);
  assert.ok(!hasStarExport, `${file} must not use export * re-exports on an admin route`);
  assert.ok(!hasCommonJsExports && hasEsDefaultExport, `${file} must export a local ES module component on an admin route`);
  const config = await readStaticConfig(file);
  assert.equal(config.dynamic, "force-dynamic", `${file} must export dynamic = "force-dynamic"`);
}

console.log(`Verified prebuilt exports for ${PREBUILT_ROUTES.length} public routes and ${adminPages.length} admin routes.`);
