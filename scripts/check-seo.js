const fs = require("fs");
const path = require("path");
const MarkdownIt = require("markdown-it");
const seo = require("../src/lib/seo");
const { ALL_PUBLIC_ROUTES, INDEXABLE_ROUTES, NOINDEX_ROUTES } = require("../src/lib/routes");
const { MARKDOWN_PATHS } = require("../src/lib/markdownContent");

const titleRange = [50, 60];
const descriptionRange = [150, 160];

const strictRoutes = [
  "/reviews",
  "/tools",
  "/referrals/login",
  "/referrals/register",
  "/referrals/dashboard",
  "/referrals/change-password",
  "/referrals/forgot",
  "/referrals/reset",
  "/404",
];

const errors = [];

const metadataRoutes = Array.from(new Set([...ALL_PUBLIC_ROUTES, "/404"]));
metadataRoutes.forEach((route) => {
  if (!seo.routeMeta[route]) {
    errors.push(`[${route}] Missing route metadata.`);
  }
});

for (const route of INDEXABLE_ROUTES) {
  if (seo.routeMeta[route]?.noindex !== false) {
    errors.push(`[${route}] Indexable route has conflicting robots metadata.`);
  }
}
for (const route of NOINDEX_ROUTES) {
  if (seo.routeMeta[route]?.noindex !== true) {
    errors.push(`[${route}] Private route must be marked noindex.`);
  }
}

const checkLength = (label, value, min, max, route) => {
  const len = String(value || "").trim().length;
  if (len < min || len > max) {
    errors.push(
      `[${route}] ${label} length ${len} is out of range ${min}-${max}`
    );
  }
};

for (const route of strictRoutes) {
  const entry = seo.routeMeta[route];
  if (!entry) {
    continue;
  }

  checkLength("title", entry.title, titleRange[0], titleRange[1], route);
  checkLength(
    "description",
    entry.description,
    descriptionRange[0],
    descriptionRange[1],
    route
  );
}

const reviewsPath = path.join(process.cwd(), "src", "legacyPages", "Reviews.jsx");
const seoConfigPath = path.join(process.cwd(), "src", "seoConfig.js");
const seoLibPath = path.join(process.cwd(), "src", "lib", "seo.js");
const biosGuideHtmlPath = path.join(process.cwd(), "public", "BIOSGuide", "index.html");
const llmsTxtPath = path.join(process.cwd(), "public", "llms.txt");

const llmsTxt = fs.readFileSync(llmsTxtPath, "utf8");
const markdownParser = new MarkdownIt("commonmark");
const llmsTokens = markdownParser.parse(llmsTxt, {});
const normalizedSiteOrigin = seo.SITE_URL.replace(/\/$/, "");
const normalizeDocumentedRoute = (raw) => {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (trimmed === normalizedSiteOrigin || trimmed === `${normalizedSiteOrigin}/`) return "/";
  const pathOnly = trimmed.startsWith(`${normalizedSiteOrigin}/`)
    ? trimmed.slice(normalizedSiteOrigin.length)
    : trimmed;
  return pathOnly.startsWith("/") ? pathOnly : null;
};
let cachedHtmlTokenizer = null;
const getHtmlTokenizer = () => {
  if (!cachedHtmlTokenizer) cachedHtmlTokenizer = require("parse5").Tokenizer;
  return cachedHtmlTokenizer;
};
const hasRawHtmlTag = (raw, isInline) => {
  const Tokenizer = getHtmlTokenizer();
  let foundTag = false;
  let foundComment = false;
  let foundChar = false;
  const tokenizer = new Tokenizer(
    {},
    {
      onStartTag() {
        foundTag = true;
      },
      onEndTag() {
        foundTag = true;
      },
      onDoctype() {
        foundTag = true;
      },
      onComment() {
        foundComment = true;
      },
      onCharacter() {
        foundChar = true;
      },
      onWhitespaceCharacter() {},
      onNullCharacter() {
        foundChar = true;
      },
      onEof() {},
    },
  );
  tokenizer.write(raw, true);
  if (foundTag) return true;
  if (isInline) return !foundComment || foundChar;
  return false;
};
let hasRawHtmlInLlms = false;
const scanAllTokensForRawHtml = (tokens) => {
  for (const token of tokens || []) {
    if (token.type === "html_block" && hasRawHtmlTag(token.content, false)) {
      hasRawHtmlInLlms = true;
    } else if (token.type === "html_inline" && hasRawHtmlTag(token.content, true)) {
      hasRawHtmlInLlms = true;
    }
    if (token.children) scanAllTokensForRawHtml(token.children);
  }
};
const hasVisibleLabel = (value) => /[^\s\u00a0\u200b-\u200d\ufeff]/.test(value);
const flattenInlineItems = (children) => {
  const items = [];
  const pushText = (value) => {
    if (items.length && items[items.length - 1].kind === "text") {
      items[items.length - 1].value += value;
    } else {
      items.push({ kind: "text", value });
    }
  };
  for (let i = 0; i < (children || []).length; i++) {
    const token = children[i];
    if (token.type === "html_inline") {
      if (!hasRawHtmlTag(token.content, true)) continue;
      items.push({ kind: "other", value: "" });
      continue;
    }
    if (token.type === "em_open" || token.type === "em_close" || token.type === "strong_open" || token.type === "strong_close") {
      continue;
    }
    if (token.type === "text") {
      pushText(token.content);
    } else if (token.type === "softbreak" || token.type === "hardbreak") {
      pushText(" ");
    } else if (token.type === "code_inline") {
      items.push({ kind: "code", value: token.content });
    } else if (token.type === "link_open") {
      const href = token.attrGet("href") || "";
      let depth = 1;
      const innerTokens = [];
      while (i + 1 < children.length && depth > 0) {
        i++;
        if (children[i].type === "link_open") {
          depth++;
          innerTokens.push(children[i]);
        } else if (children[i].type === "link_close") {
          depth--;
          if (depth > 0) innerTokens.push(children[i]);
        } else if (children[i].type !== "html_inline") {
          innerTokens.push(children[i]);
        }
      }
      const labelText = markdownParser.renderer.renderInlineAsText(innerTokens, markdownParser.options, {});
      if (hasVisibleLabel(labelText)) items.push({ kind: "link", href, labelText });
      else items.push({ kind: "other", value: "" });
    } else {
      items.push({ kind: "other", value: "" });
    }
  }
  return items;
};
const documentedMarkdownRoutes = new Set();
const collectDocumentedRoutes = (tokens) => {
  for (let idx = 0; idx < (tokens || []).length; idx++) {
    const token = tokens[idx];
    if (token.type === "inline" && token.children && tokens[idx - 1]?.type === "paragraph_open") {
      const items = flattenInlineItems(token.children);
      let priorText = "";
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (
          item.kind === "text" &&
          i + 2 < items.length &&
          items[i + 1].kind === "code" &&
          /^Accept:\s*text\/markdown$/i.test(items[i + 1].value.trim()) &&
          items[i + 2].kind === "text"
        ) {
          const onMatch = items[i + 2].value.match(/^\s+on\s+/i);
          const leadMatch = onMatch && item.value.match(/Use\s+GET\s+with\s+$/i);
          if (leadMatch) {
            const beforeLead = priorText + item.value.slice(0, leadMatch.index);
            if (!beforeLead.trim() || /[.!?]["')\]}\u201d\u2019\u00bb]*\s+$/.test(beforeLead)) {
              const candidateRoutes = [];
              let curIdx = i + 2;
              let curOffset = onMatch[0].length;
              while (curIdx < items.length) {
                if (items[curIdx].kind === "text" && curOffset >= items[curIdx].value.length) {
                  curIdx++;
                  curOffset = 0;
                }
                if (curIdx >= items.length) break;
                const routeItem = items[curIdx];
                let route = null;
                if (routeItem.kind === "code") {
                  route = normalizeDocumentedRoute(routeItem.value);
                  curIdx++;
                  curOffset = 0;
                } else if (routeItem.kind === "link") {
                  route = normalizeDocumentedRoute(routeItem.href);
                  curIdx++;
                  curOffset = 0;
                } else if (routeItem.kind === "text") {
                  const plainMatch = routeItem.value
                    .slice(curOffset)
                    .match(/^((?:https?:\/\/[^\s,]+|\/[^\s,]*))(?=,|\s)/);
                  if (plainMatch) {
                    route = normalizeDocumentedRoute(plainMatch[1]);
                    curOffset += plainMatch[0].length;
                  }
                }
                if (!route) break;
                candidateRoutes.push(route);
                if (curIdx < items.length && items[curIdx].kind === "text" && curOffset >= items[curIdx].value.length) {
                  curIdx++;
                  curOffset = 0;
                }
                if (curIdx >= items.length || items[curIdx].kind !== "text") break;
                const rest = items[curIdx].value.slice(curOffset);
                const isLastItem = curIdx === items.length - 1;
                const endsSentence =
                  /^\s+for\s+Markdown\.\s/i.test(rest) ||
                  (isLastItem && /^\s+for\s+Markdown\.?\s*$/i.test(rest));
                if (endsSentence) {
                  for (const entry of candidateRoutes) documentedMarkdownRoutes.add(entry);
                  break;
                }
                const sepMatch = rest.match(/^(?:\s*,\s*(?:and\s+)?|\s+and\s+)/i);
                if (sepMatch) {
                  curOffset += sepMatch[0].length;
                  continue;
                }
                break;
              }
            }
          }
        }
        if (item.kind === "text") priorText += item.value;
        else priorText += " X";
      }
    }
    if (token.children && token.type !== "inline") collectDocumentedRoutes(token.children);
  }
};
scanAllTokensForRawHtml(llmsTokens);
collectDocumentedRoutes(llmsTokens);
if (hasRawHtmlInLlms) {
  errors.push("public/llms.txt must not contain raw HTML tags.");
}
for (const route of MARKDOWN_PATHS) {
  if (!ALL_PUBLIC_ROUTES.includes(route)) {
    errors.push(`[${route}] Markdown route is missing from ALL_PUBLIC_ROUTES.`);
  }
  if (!documentedMarkdownRoutes.has(route)) {
    errors.push(`[${route}] Markdown route is not documented in public/llms.txt.`);
  }
}

const reviewsContents = fs.readFileSync(reviewsPath, "utf8");
if (/AggregateRating/i.test(reviewsContents)) {
  errors.push("Reviews page still contains AggregateRating markup.");
}

const seoConfigContents = fs.readFileSync(seoConfigPath, "utf8");
if (/buildAggregateRatingJsonLd/.test(seoConfigContents)) {
  errors.push("seoConfig still exports buildAggregateRatingJsonLd.");
}
const seoLibContents = fs.readFileSync(seoLibPath, "utf8");
if (/"x-default"/.test(seoLibContents)) {
  errors.push("Invalid x-default meta usage is still present.");
}

const biosGuideHtml = fs.readFileSync(biosGuideHtmlPath, "utf8");
if (!/rel="canonical"\s+href="https:\/\/www\.rooindustries\.com\/BIOSGuide"/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare a canonical URL.");
}
if (!/meta\s+name="robots"\s+content="index,\s*follow"/i.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare index, follow robots metadata.");
}
if (!/<title>BIOS Settings for Gaming: XMP, PBO, ReBAR \| Roo Industries<\/title>/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare the expected title.");
}
if (!/meta\s+name="description"\s+content="Best BIOS settings for gaming: enable XMP\/EXPO for RAM, PBO on AMD, Resizable BAR, and set Fast Boot and fan curves\. Step-by-step by motherboard brand from Roo Industries\."/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare the expected meta description.");
}
if (!/"@type":"Article"/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must include Article JSON-LD.");
}

const bodyMatch = biosGuideHtml.match(/<body[^>]*>([\s\S]*)<\/body>/i);
if (!bodyMatch) {
  errors.push("BIOSGuide body could not be parsed for integrity checks.");
} else {
  const bodyHash = require("crypto")
    .createHash("sha256")
    .update(bodyMatch[1], "utf8")
    .digest("hex");
  if (bodyHash !== "b3b919abb8792b726432325ce0ad351856aecf32ee3c877790c2220d9f9c551d") {
    errors.push("BIOSGuide body content changed unexpectedly.");
  }
}

if (errors.length) {
  console.error("SEO checks failed:\n");
  errors.forEach((error) => console.error(`- ${error}`));
  process.exit(1);
}

console.log("SEO checks passed.");
