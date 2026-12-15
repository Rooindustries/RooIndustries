import { UPGRADE_LINK_SLUG_PATTERN } from "../globalCmsContract.js";
import { isValidEmail } from "../emailValidation.js";
import { isUnusedField, markFieldUsage, fieldUsageContext } from "./fieldUsage.js";

const PORTABLE_TEXT_BLOCK_DEFAULTS = {
  styles: ["normal", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"],
  lists: ["bullet", "number"],
  decorators: ["strong", "em", "code", "underline", "strike-through"],
};

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  title: `${hour}:00`,
  value: String(hour),
}));

const field = (name, title, type, extra) => ({ name, ...(title !== undefined ? { title } : {}), type, ...extra });
const str = (name, title, extra) => field(name, title, "string", extra);
const text = (name, title, extra) => field(name, title, "text", extra);
const num = (name, title, extra) => field(name, title, "number", extra);
const bool = (name, title, extra) => field(name, title, "boolean", extra);
const url = (name, title, extra) => field(name, title, "url", extra);
const img = (name, title, extra) => field(name, title, "image", { options: { hotspot: true }, ...extra });
const obj = (name, title, fields, extra) => field(name, title, "object", { ...extra, fields });
const arrStr = (name, title, extra) => field(name, title, "array", { ...extra, of: [{ type: "string" }] });
const arrObj = (name, title, fields, extra, itemMeta) =>
  field(name, title, "array", { ...extra, of: [{ type: "object", ...itemMeta, fields }] });
const dateSlotsField = (name, title, extra) =>
  arrObj(name, title, [
    field("date", "Date", "date"),
    arrStr("times", "Available Hours (24h)", { options: { layout: "grid", list: HOUR_OPTIONS } }),
  ], extra);
const portableTextField = (name, title, extra) =>
  field(name, title, "array", {
    ...extra,
    of: [{
      type: "block",
      ...PORTABLE_TEXT_BLOCK_DEFAULTS,
      annotations: [{
        name: "link",
        type: "object",
        fields: [url("href", "URL", { schemes: ["http", "https", "mailto", "tel"], allowRelative: true })],
      }],
    }],
  });
const doc = (name, title, group, singleton, fields, extra) =>
  ({ name, title, group, singleton, fields, ...extra });

const definitions = [
  doc("about", "About Section", "site", true, [
    str("recordTitle", "Record Title", { initialValue: "3DMark Hall of Fame" }),
    str("recordBadgeText", "Record Badge Text", { initialValue: "Proof" }),
    str("recordSubtitle", "Record Subtitle", { initialValue: "CPU Profile Global Hall of Fame - Official Entry" }),
    str("recordButtonText", "Record Button Text", { initialValue: "See Official Leaderboard" }),
    str("recordNote", "Record Note", { initialValue: "Former #16 global CPU profile" }),
    arrObj("recordDetails", "Record Details", [
      str("label", "Label"),
      str("value", "Value"),
      str("sub", "Subtext"),
    ], {
      initialValue: [
        { label: "RANK", value: "#31", sub: "" },
        { label: "SCORE", value: "18829", sub: "" },
        { label: "DATE", value: "Jun 4, 2025", sub: "" },
        { label: "CPU", value: "AMD Ryzen 9 9950X3D", sub: "" },
        { label: "GPU", value: "NVIDIA GeForce RTX 5080", sub: "" },
      ],
    }),
    img("recordImage", "Record Image"),
    url("recordLink", "Record Link", { schemes: ["http", "https"] }),
  ], { preview: { title: "recordTitle" } }),
  doc("benchmark", "Benchmark", "site", false, [
    str("title", "Benchmark Name", { description: "Name of the benchmark" }),
    str("subtitle", "Subtitle / Small Description", { description: "Short optional description under the title." }),
    num("sortOrder", "Sort Order", {
      description: "Lower numbers appear first on the site (0, 1, 2, ...).",
      initialValue: 0,
    }),
    img("beforeImage", "Before Image"),
    img("afterImage", "After Image"),
    img("reviewImage", "Review Image (Discord Screenshot)"),
  ], { preview: { title: "title" } }),
  doc("bookingSettings", "Booking Settings", "commerce", true, [
    num("maxDaysAheadBooking", "Maximum Days Ahead Booking", { initialValue: 7 }),
    str("ownerEmail", "Booking Owner Email", {
      description: "Notification destination for new bookings. Overrides OWNER_EMAIL if set.",
      email: true,
      warning: "Enter a valid email address.",
    }),
    arrObj("packageDateSlots", "Package Date Slots", [
      field("package", "Package", "reference", { to: ["package"] }),
      dateSlotsField("dateSlots", "Date Slots"),
    ], {
      description: "Optional per-package date overrides. If set, these slots take priority for that package.",
    }, { preview: { title: "package.title" } }),
    dateSlotsField("dateSlots", "Date-Based Time Slots (Vertex / Default)", { description: "Add specific dates with available hours." }),
    dateSlotsField("vertexEssentialsDateSlots", "Date-Based Time Slots (Vertex Essentials)", { description: "Add specific dates with available hours." }),
    dateSlotsField("xocDateSlots", "Date-Based Time Slots (XOC / Extreme Overclocking)", { description: "Add specific dates with available hours." }),
  ], { preview: { title: null }, fixedId: "6d8a3646-0ed2-44b5-ad45-c5c9d578126a" }),
  doc("contact", "Contact Section", "site", true, [
    str("title", "Heading", { initialValue: "Get In Touch" }),
    text("subtitle", "Subtitle", {
      rows: 3,
      initialValue: "Ready to optimize your PC? Let's discuss how I can help improve your system's performance.",
    }),
    str("email", "Contact Email", { initialValue: "serviroo@rooindustries.com" }),
    str("formId", "Formspree Form ID", { initialValue: "mpwybpen" }),
  ], { preview: { title: "title" } }),
  doc("coupon", "Coupons", "commerce", false, [
    str("title", "Coupon Name", { description: "Internal name, e.g. 'Black Friday 10% off'", required: true }),
    str("code", "Coupon Code", {
      description: "What customers type at checkout (case-insensitive, e.g. 'BF10')",
      required: true,
      min: 2,
      max: 32,
      customRule: "coupon.code",
    }),
    str("discountType", "Discount Type", {
      description: "Percent off or a fixed USD amount off.",
      initialValue: "percent",
      options: {
        list: [
          { title: "Percent off", value: "percent" },
          { title: "Fixed USD off", value: "fixed" },
        ],
        layout: "radio",
      },
      required: true,
    }),
    num("discountPercent", "Discount Percentage", {
      description: "How much discount this coupon gives (0–100)",
      hiddenRule: "({parent}) => parent?.discountType === 'fixed'",
      customRule: "coupon.discountPercent",
    }),
    num("discountAmount", "Discount Amount (USD)", {
      description: "Fixed USD amount off the selected package.",
      hiddenRule: "({parent}) => (parent?.discountType || 'percent') !== 'fixed'",
      customRule: "coupon.discountAmount",
    }),
    field("eligiblePackages", "Eligible Packages", "array", {
      description: "Limit this coupon to selected packages. Leave empty to allow all packages.",
      of: [{ type: "reference", to: ["package"] }],
    }),
    bool("isActive", "Active", { description: "Turn coupon on/off", initialValue: true }),
    bool("canCombineWithReferral", "Can be clubbed with referral discount?", {
      description: "If ON, this coupon can stack with referral discount. If OFF, user must choose referral OR coupon.",
      initialValue: false,
    }),
    field("validFrom", "Valid From (optional)", "datetime"),
    field("validTo", "Valid To (optional)", "datetime"),
    num("maxUses", "Maximum Uses (optional)", {
      description: "Total number of times this coupon can be used. Leave empty for unlimited.",
      min: 1,
      warning: "Leave empty for unlimited uses.",
    }),
    num("timesUsed", "Times Used", {
      description: "How many times this coupon has been used (auto-updated).",
      readOnly: true,
      initialValue: 0,
    }),
    num("activeReservations", "Active Checkout Reservations", {
      readOnly: true,
      initialValue: 0,
      description: "Temporary reservations made before a provider order is exposed.",
    }),
    str("autoDeactivatedByRedemptionId", undefined, { readOnly: true, hidden: true }),
    field("autoDeactivatedAt", undefined, "datetime", { readOnly: true, hidden: true }),
    num("redemptionCount", "Tracked Redemption Documents", { readOnly: true, initialValue: 0 }),
    text("notes", "Notes", { rows: 3 }),
  ], { preview: { title: "title" } }),
  doc("discordBanner", "Discord Banner", "site", true, [
    str("text", "Banner Text", { initialValue: "Free optimization guide in our Discord" }),
    str("mobileText", "Mobile Text", { initialValue: "Free guide in Discord" }),
    url("link", "Link", { initialValue: "https://discord.com/invite/qs5HKNyazD", schemes: ["http", "https"] }),
  ], { preview: { title: null } }),
  doc("faqSection", "FAQ", "site", true, [
    arrObj("questions", "Questions", [
      str("question", "Question"),
      text("answer", "Answer", { rows: 4 }),
    ]),
  ], {
    fixedId: "faq",
    description: "Only the canonical FAQ document is shown on the site. Additional FAQ documents cannot be created here.",
    preview: { title: null },
  }),
  doc("faqSettings", "FAQ Settings", "site", true, [
    str("eyebrow", "Eyebrow Text", { description: "Small label above the FAQ heading" }),
    str("title", "Heading"),
    text("subtitle", "Subtitle", { rows: 2, description: "Short line under the heading" }),
  ], { preview: { title: "title" } }),
  doc("footer", "Footer Section", "site", true, [
    str("title", "Heading"),
    str("subtitle", "Subtitle"),
    text("description", "Description", { rows: 3 }),
    str("availability", "Availability Text"),
  ], { preview: { title: "title" } }),
  doc("hero", "Hero Section", "site", true, [
    str("tagline", "Tagline"),
    str("headingLine1", "Main Heading (Line 1)"),
    str("headingLine2", "Main Heading (Line 2)"),
    text("description", "Short Description", { rows: 3 }),
    str("subtext", "Small Highlight Text"),
    str("ctaPrimaryText", "Primary CTA Text", { description: "Label for the Book Optimization button." }),
    str("ctaSecondaryText", "Secondary CTA Text", { description: "Label for the See FPS Boosts button." }),
    str("ctaNote", "CTA Note (Line under buttons)", { description: "Optional line shown under hero buttons, above badges." }),
    str("ctaNoteIcon", "CTA Note Icon"),
    arrStr("bullets", "Bottom Bullet Points"),
  ], { preview: { title: null } }),
  doc("howItWorks", "How It Works Section", "site", true, [
    str("title", "Section Title"),
    str("subtitle", "Subtitle"),
    arrObj("steps", "Steps", [
      str("badge", "Step Badge"),
      str("title", "Step Title"),
      text("text", "Step Description"),
      str("faqText", "FAQ Link Text"),
      str("faqLink", "FAQ Link (e.g. /faq#trust)"),
      str("iconType", "Icon Type", {
        options: {
          list: [
            { title: "Discord", value: "discord" },
            { title: "Download", value: "download" },
            { title: "Microchip", value: "microchip" },
            { title: "Windows", value: "windows" },
          ],
        },
      }),
    ]),
  ], { preview: { title: "title" } }),
  doc("meetTheTeam", "Meet The Team Page", "site", true, [
    str("seoTitle", "SEO Title"),
    text("seoDescription", "SEO Description"),
    str("heroTitle", "Hero Title"),
    str("heroSubtitle", "Hero Subtitle"),
    bool("showFounder", "Show Founder Section", { initialValue: true }),
    obj("founder", "Founder Card", [
      str("badgeText", "Badge Text"),
      str("name", "Name"),
      str("title", "Title"),
      text("bio", "Bio"),
      img("avatar", "Avatar"),
      arrObj("stats", "Stats", [
        str("value", "Value"),
        str("label", "Label"),
      ]),
      arrStr("tags", "Tags"),
      arrObj("socialLinks", "Social Links", [
        str("label", "Label"),
        url("url", "URL", { schemes: ["http", "https"] }),
        str("icon", "Icon", {
          options: {
            list: [
              { title: "X (Twitter)", value: "x" },
              { title: "Twitch", value: "twitch" },
              { title: "Discord", value: "discord" },
              { title: "Link", value: "link" },
            ],
          },
        }),
      ]),
    ]),
    arrObj("sections", "Team Sections", [
      str("title", "Title"),
      str("variant", "Card Style", {
        options: {
          list: [
            { title: "Standard", value: "standard" },
            { title: "Ambassador", value: "ambassador" },
          ],
        },
        initialValue: "standard",
      }),
      arrObj("cards", "Cards", [
        str("name", "Name"),
        str("title", "Title"),
        text("bio", "Bio"),
        img("avatar", "Avatar"),
        str("initials", "Initials", { description: "Shown if no avatar image is provided." }),
        arrStr("tags", "Tags"),
        str("platformBadge", "Platform Badge"),
        str("ctaLabel", "CTA Label"),
        url("ctaUrl", "CTA URL", { schemes: ["http", "https"] }),
      ]),
    ]),
    obj("footer", "Footer CTA", [
      str("note", "Note"),
      str("buttonText", "Button Text"),
      url("buttonUrl", "Button URL", { schemes: ["http", "https"] }),
      bool("showDiscordIcon", "Show Discord Icon", { initialValue: true }),
    ]),
  ], { preview: { title: "heroTitle" } }),
  doc("package", "Packages", "commerce", false, [
    str("title", "Package Title", {
      description: "e.g. Performance Vertex Overhaul, XOC / Extreme Overclocking",
      required: true,
    }),
    str("price", "Price", { description: "Displayed as text, e.g. $79.99 or $199.99", required: true }),
    text("description", "Short Description (shows under price)", { rows: 3, description: "One or two lines that summarize the package." }),
    num("order", "Display Order", {
      description: "Controls package ordering (1 renders leftmost)",
      initialValue: 1,
      integer: true,
      min: 1,
    }),
    str("tag", "Highlight Tag", { description: "Optional label like 'Most Popular' (leave blank if none)" }),
    bool("tagGoldGlow", "Highlight Tag Gold Glow", {
      description: "Uses the gold glow styling for the highlight tag.",
      initialValue: false,
    }),
    arrStr("checkedBullets", "Checked Bullet Points", { description: "Bullet points shown as checked for this package.", unique: true }),
    arrStr("uncheckedBullets", "Unchecked Bullet Points", { description: "Bullet points shown as unchecked for this package.", unique: true }),
    arrStr("features", "Full Breakdown Features (Modal)", { description: "Detailed bullet points shown in Full Breakdown modal" }),
    str("buttonText", "Button Text", { initialValue: "Book Now" }),
    str("detailsButtonText", "Details Button Text", {
      description: "Label for the breakdown button on the packages page.",
      initialValue: "See What's Included",
    }),
    bool("isHighlighted", "Highlight Card", { description: "If true, adds glow & 'most popular' look.", initialValue: false }),
  ], { preview: { title: "title" } }),
  doc("packagesSettings", "Packages Section", "site", true, [
    str("heading", "Heading"),
    str("badgeText", "Badge Text", { description: "Small pill text shown under the heading." }),
    text("subheading", "Subheading", { rows: 2, description: "Short line under the badge." }),
    text("dividerText", "Divider Text", {
      rows: 3,
      description: "Text shown above the glow divider under the packages list.",
    }),
  ], { preview: { title: "heading" } }),
  doc("privacyPolicy", "Privacy Policy Page", "policies", true, [
    str("title", "Page Title"),
    arrObj("sections", "Sections", [
      str("heading", "Heading"),
      portableTextField("content", "Content"),
    ]),
    str("lastUpdated", "Last Updated"),
  ], { preview: { title: "title" } }),
  doc("proReviewsCarousel", "Pro Reviews Carousel", "site", true, [
    str("title", "Section Title"),
    str("subtitle", "Subtitle"),
    arrObj("reviews", "Reviews", [
      img("pfp", "Profile Picture"),
      bool("isVip", "VIP Glow Effect", {
        description: "Enable for important creators. Adds a golden border and glow.",
        initialValue: false,
      }),
      str("name", "Reviewer Name", { required: true }),
      str("profession", "Profession"),
      str("game", "Game", { description: "Shown above the FPS result." }),
      str("optimizationResult", "Optimization Result", { description: "e.g. \"200 -> 1000\" or \"FPS Boosted\"" }),
      text("text", "Review Text", {
        description: "Make sure to check if it fits well in the cards, some can fit differently even when same size.",
        required: true,
        max: 290,
      }),
      num("rating", "Star Rating", {
        options: {
          list: [
            { title: "1 Star", value: 1 },
            { title: "2 Stars", value: 2 },
            { title: "3 Stars", value: 3 },
            { title: "4 Stars", value: 4 },
            { title: "5 Stars", value: 5 },
          ],
        },
      }),
    ], {  }, { preview: { title: "name", subtitle: "profession", media: "pfp" } }),
  ], { preview: { title: "title" } }),
  doc("referralBox", "Referral Box", "site", true, [
    str("heading", "Heading", { required: true }),
    text("description", "Description", { rows: 3 }),
    str("emailPlaceholder", "Email Placeholder", { initialValue: "Enter your email..." }),
    str("startButtonText", "Get Started Button Text", { initialValue: "Get Started" }),
    str("loginButtonText", "Login Button Text", { initialValue: "Login" }),
    str("registerPath", "Register Path", { initialValue: "/referrals/register" }),
    str("loginPath", "Login Path", { initialValue: "/login" }),
  ], {
    preview: { title: "heading" },
    previewRule: "prepare({title}) {\n      return {title: title || 'Referral Box'}\n    }",
  }),
  doc("review", "Reviews", "site", false, [
    str("title", "Title"),
    img("image", "Review Image"),
    str("alt", "Alt Text"),
  ], { preview: { title: "title" } }),
  doc("services", "Services Section", "site", true, [
    str("heading", "Heading"),
    str("subheading", "Subheading"),
    arrObj("cards", "Top Service Cards", [
      str("title", "Title"),
      text("description", "Description"),
      str("iconType", "Icon (Preset)", {
        description: "Select a built-in icon OR upload a custom one below.",
        options: {
          list: [
            { title: "Zap (Lightning)", value: "zap" },
            { title: "Clock (Time)", value: "clock" },
            { title: "Shield (Security)", value: "shield" },
            { title: "Wrench (Tools)", value: "wrench" },
            { title: "Video (Camera)", value: "video" },
            { title: "CPU (Processor)", value: "cpu" },
          ],
        },
      }),
      img("customIcon", "Custom Icon (Upload)", { description: "Upload an SVG or PNG. This overrides the preset icon selection." }),
    ], {
      initialValue: [
        {
          title: "Zero Lag",
          description: "Click. It happens. No delay in between.",
          iconType: "clock",
        },
        {
          title: "Stutter Free",
          description: "Consistent frametimes across the board.",
          iconType: "zap",
        },
        {
          title: "FPS Unlocked",
          description: "You had more headroom than you thought.",
          iconType: "shield",
        },
        {
          title: "Deep Scan",
          description: "Shows you the actual bottleneck, not a guess.",
          iconType: "wrench",
        },
        {
          title: "Go Live",
          description: "OBS and your game stop competing for CPU.",
          iconType: "video",
        },
        {
          title: "No Throttle",
          description: "Stays fast through long renders and edits.",
          iconType: "cpu",
        },
      ],
    }),
    str("benchMetricLabel", "Default Metric Badge", {
      description: "Fallback badge if a game does not set its own (e.g., Avg FPS or 1% Lows).",
      initialValue: "Avg FPS",
    }),
    str("benchBeforeLabel", "Before Label", { initialValue: "Before" }),
    str("benchAfterLabel", "Optimized Label", { initialValue: "Optimized" }),
    str("benchBadgeSuffix", "Badge Suffix", { description: "Suffix for the percent badge (e.g., FPS).", initialValue: "FPS" }),
    str("benchPagePrefix", "Page Prefix", { initialValue: "Page" }),
    arrObj("benchPages", "Bench Pages", [
      arrObj("games", "Games (3 per page recommended)", [
        str("gameTitle", "Game Title"),
        img("gameLogo", "Game Logo"),
        num("beforeFps", "Before FPS"),
        num("afterFps", "Optimized FPS"),
        str("metricLabel", "Avg/low Badge", { description: "Shown under the game name", initialValue: "Avg FPS" }),
        str("gpu", "GPU"),
        str("cpu", "CPU"),
        str("ram", "RAM"),
      ], {  }, { name: "benchGame" }),
    ], {  }, { name: "benchPage" }),
  ], { preview: { title: "heading" } }),
  doc("siteSettings", "Site Control", "site", true, [
    str("siteMode", "Site Mode", {
      initialValue: "maintenance",
      options: {
        layout: "radio",
        direction: "horizontal",
        list: [
          { title: "Site Maintenance", value: "maintenance" },
          { title: "Site Live", value: "live" },
        ],
      },
      required: true,
    }),
  ], {
    preview: { siteMode: "siteMode" },
    previewRule: "({siteMode}) => ({\n      title: 'Site Control',\n      subtitle: siteMode === 'live' ? 'Site Live' : 'Site Maintenance',\n    })",
  }),
  doc("supportedGames", "Supported Games Section", "site", true, [
    str("title", "Title", { initialValue: "Supported Games" }),
    str("subtitle", "Subtitle"),
    str("showAllLabel", "Show All Button Label", { initialValue: "Show All" }),
    str("showLessLabel", "Show Less Button Label", { initialValue: "Show Less" }),
    arrObj("featuredGames", "Featured Games (max 6)", [
      str("title", "Game Title"),
      img("coverImage", "Cover Image"),
    ], { max: 6 }),
    arrObj("moreGames", "More Games", [
      str("title", "Game Title"),
      img("coverImage", "Cover Image"),
    ]),
  ], { preview: { title: "title" } }),
  doc("terms", "Terms and Conditions", "policies", true, [
    str("title", "Main Title"),
    str("lastUpdated", "Last Updated"),
    arrObj("sections", "Sections", [
      str("heading", "Section Heading"),
      portableTextField("content", "Content"),
    ]),
  ], { preview: { title: "title" } }),
  doc("tool", "Tool", "site", false, [
    str("title", "Tool Name", { required: true }),
    num("sortOrder", "Sort Order", { description: "Lower number = appears earlier in the list" }),
    str("category", "Category", {
      description: "Type any label you want (e.g. Monitoring, Benchmarks, Overclocking, RAM, BIOS, etc.)",
    }),
    text("shortDescription", "Short Description", { rows: 3, description: "A brief line about what this tool is used for." }),
    img("icon", "Icon", { description: "Small square logo for the card." }),
    str("downloadMode", "Download Mode", {
      options: {
        list: [
          { title: "Official / External link", value: "external" },
          { title: "Hosted file on Roo", value: "hosted" },
        ],
        layout: "radio",
      },
      initialValue: "external",
      required: true,
    }),
    url("downloadUrl", "External Download URL", {
      description: "Used when mode = external (e.g. CPUID download link).",
      hiddenRule: "({parent}) => parent?.downloadMode !== 'external'",
      customRule: "tool.downloadUrl",
      schemes: ["http", "https"],
    }),
    field("downloadFile", "Hosted Installer / ZIP", "file", {
      description: "Upload the installer if you want to serve it directly from Roo (used when mode = hosted).",
      hiddenRule: "({parent}) => parent?.downloadMode !== 'hosted'",
      customRule: "tool.downloadFile",
    }),
    url("officialSite", "Official Website", {
      description: "Main site for the tool, if you want a separate Official Site button.",
      schemes: ["http", "https"],
    }),
    str("downloadNote", "Download Note", {
      description: "e.g.\"Download from official CPUID mirror\" or \"Installer hosted directly by Roo Industries.\"",
    }),
  ], { preview: { title: "title" } }),
  doc("upgradeLink", "Upgrade Links", "commerce", false, [
    str("title", "Link Title", { description: "Shown as the page heading.", required: true }),
    field("slug", "Link Slug", "slug", {
      options: { source: "title" },
      description: "Use in URL: rooindustries/upgrade/<link that you put in the field down here>",
      required: true,
    }),
    field("targetPackage", "Upgrade To Package", "reference", { to: ["package"], required: true }),
    text("intro", "Short Intro Text", { rows: 3, description: "short line shown under the heading if u want." }),
  ], {
    preview: { title: "title", packageTitle: "targetPackage.title", slug: "slug.current" },
    previewRule: "prepare({title, packageTitle, slug}) {\n      return {\n        title: title || 'Upgrade Link',\n        subtitle: [packageTitle, slug ? `/${slug}` : ''].filter(Boolean).join(' - '),\n      }\n    }",
  }),
];

export const CONTENT_TYPES = Object.freeze(definitions.map(markFieldUsage));

export const PORTABLE_TEXT_DEFAULTS = Object.freeze({ ...PORTABLE_TEXT_BLOCK_DEFAULTS });

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const canonical = (value) => JSON.stringify(value, (_, item) => plainObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const equal = (a, b) => canonical(a) === canonical(b);
const systemFields = new Set(["_id", "_type", "_rev", "_createdAt", "_updatedAt", "_createdBy", "_originalId", "_system"]);
const keyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const refPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/;
const hasValue = value => value !== undefined && value !== null && value !== "";
const validUrl = (value, schemes, relative = false) => {
  if (typeof value !== "string" || value.trim() !== value) return false;
  if (relative && /^\/(?!\/)/.test(value)) return true;
  try { const url = new URL(value); return schemes.includes(url.protocol.slice(0, -1)) && !url.username && !url.password; } catch { return false; }
};

export const isValidPublishLink = value => validUrl(value, ["http", "https", "mailto", "tel"], true);

export const validateContentDocument = (typeName, document, { current } = {}) => {
  const errors = [];
  const fail = (path, message) => { if (errors.length < 100) errors.push({ path, message }); };
  const schema = CONTENT_TYPES.find(type => type.name === typeName);
  if (!schema || !plainObject(document)) return { ok: false, errors: [{ path: "$", message: "A supported content document is required." }] };
  let nodes = 0;
  const bound = (value, path, depth = 0) => {
    if (++nodes > 50000 || depth > 20) { fail(path, "Content exceeds the structural limit."); return; }
    if (typeof value === "string" && value.length > 100000) fail(path, "Text exceeds the content limit.");
    if (typeof value === "number" && !Number.isFinite(value)) fail(path, "A finite number is required.");
    if (Array.isArray(value)) {
      if (value.length > 1000) { fail(path, "At most 1000 items are allowed."); return; }
      value.forEach((item, i) => bound(item, `${path}[${i}]`, depth + 1));
    } else if (plainObject(value)) {
      Object.entries(value).forEach(([key, item]) => {
        if (["__proto__", "constructor", "prototype"].includes(key)) fail(`${path}.${key}`, "Reserved field.");
        bound(item, `${path}.${key}`, depth + 1);
      });
    } else if (value !== null && !["undefined", "string", "number", "boolean"].includes(typeof value)) fail(path, "A JSON value is required.");
  };
  bound(document, "$");
  if (errors.length) return { ok: false, errors };
  if (canonical(document).length > 1000000) return { ok: false, errors: [{ path: "$", message: "Document exceeds 1 MB." }] };
  const unknown = (value, known, previous, path, root = false) => {
    for (const key of Object.keys(value)) {
      if (known.has(key) || (root && (systemFields.has(key) || key.startsWith("_supabase"))) || (!root && ["_key", "_type"].includes(key))) continue;
      if (!previous || !Object.hasOwn(previous, key) || !equal(previous[key], value[key])) fail(`${path}.${key}`, "Unknown fields may only retain their stored value.");
    }
  };
  const keyed = (value, previous, path) => {
    if (value._key !== undefined && (typeof value._key !== "string" || !keyPattern.test(value._key))) fail(`${path}._key`, "A valid item key is required.");
    if (!value._key && !equal(value, previous)) fail(`${path}._key`, "New object items require a stable key.");
  };
  const object = (fields, value, previous, path, root = false, context = {}) => {
    const fieldContext = fieldUsageContext(fields, value, context);
    unknown(value, new Set(fields.map(field => field.name)), previous, path, root);
    fields.forEach(field => validate(field, value[field.name], previous?.[field.name], `${path}.${field.name}`, value, fieldContext));
  };
  const reference = (value, previous, path, kind) => {
    if (!plainObject(value) || typeof value._ref !== "string" || !refPattern.test(value._ref) || /^(drafts|versions)\./.test(value._ref)) { fail(path, "A published document reference is required."); return; }
    if (kind && !value._ref.startsWith(`${kind}-`)) fail(`${path}._ref`, `A ${kind} asset reference is required.`);
    if (value._type !== undefined && value._type !== "reference") fail(`${path}._type`, "Reference type must be reference.");
    unknown(value, new Set(["_ref", "_weak"]), previous, path);
    if (value._weak !== undefined && typeof value._weak !== "boolean") fail(`${path}._weak`, "Weak reference flag must be boolean.");
  };
  const block = (value, previous, path) => {
    if (!plainObject(value) || value._type !== "block") { fail(path, "A Portable Text block is required."); return; }
    unknown(value, new Set(["style", "listItem", "level", "children", "markDefs"]), previous, path);
    if (value.style !== undefined && !PORTABLE_TEXT_DEFAULTS.styles.includes(value.style)) fail(`${path}.style`, "Unsupported block style.");
    if (value.listItem !== undefined && !PORTABLE_TEXT_DEFAULTS.lists.includes(value.listItem)) fail(`${path}.listItem`, "Unsupported list type.");
    if (value.level !== undefined && (!Number.isInteger(value.level) || value.level < 1 || value.level > 10)) fail(`${path}.level`, "List level must be 1 to 10.");
    if (!Array.isArray(value.children) || !Array.isArray(value.markDefs)) { fail(path, "Block children and markDefs must be arrays."); return; }
    const definitionKeys = new Set();
    value.markDefs.forEach((mark, i) => {
      const p = `${path}.markDefs[${i}]`;
      if (!plainObject(mark)) { fail(p, "A link annotation is required."); return; }
      keyed(mark, previous?.markDefs?.find(x => x._key === mark._key), p);
      if (definitionKeys.has(mark._key)) fail(p, "Annotation keys must be unique.");
      definitionKeys.add(mark._key);
      unknown(mark, new Set(["href"]), previous?.markDefs?.find(x => x._key === mark._key), p);
      if (mark._type !== "link" || !isValidPublishLink(mark.href)) fail(p, "A link with a supported URL is required.");
    });
    const childKeys = new Set();
    value.children.forEach((span, i) => {
      const p = `${path}.children[${i}]`;
      if (!plainObject(span)) { fail(p, "A text span is required."); return; }
      const prior = previous?.children?.find(x => x._key === span._key);
      keyed(span, prior, p);
      if (childKeys.has(span._key)) fail(p, "Span keys must be unique.");
      childKeys.add(span._key);
      unknown(span, new Set(["text", "marks"]), prior, p);
      if (span._type !== "span" || typeof span.text !== "string" || !Array.isArray(span.marks) || span.marks.some(mark => !PORTABLE_TEXT_DEFAULTS.decorators.includes(mark) && !definitionKeys.has(mark))) fail(p, "A span with valid text and marks is required.");
    });
  };
  const validate = (field, value, previous, path, parent, context) => {
    if (field.readOnly && !field.preserveStoredValue) return;
    if (isUnusedField(field, parent, context) && (value === undefined || previous !== undefined)) return;
    if (field.required && !hasValue(value)) fail(path, "This field is required.");
    if (field.customRule === "tool.downloadUrl" && parent.downloadMode === "external" && !value) fail(path, "An external download URL is required.");
    if (field.customRule === "tool.downloadFile" && parent.downloadMode === "hosted" && !value) fail(path, "A hosted download file is required.");
    if (field.customRule === "coupon.discountPercent" && (parent.discountType || "percent") === "percent" && (typeof value !== "number" || value < 0 || value > 100)) fail(path, "Percent coupons require a percentage from 0 to 100.");
    if (field.customRule === "coupon.discountAmount" && parent.discountType === "fixed" && (typeof value !== "number" || value <= 0)) fail(path, "Fixed coupons require a positive amount.");
    if (!hasValue(value)) return;
    const type = field.type;
    if (["string", "text", "url", "email", "date", "datetime"].includes(type) && typeof value !== "string") { fail(path, "Text is required."); return; }
    if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) { fail(path, "A finite number is required."); return; }
    if (type === "boolean" && typeof value !== "boolean") fail(path, "A boolean is required.");
    const measure = typeof value === "number" ? value : value.length;
    if (field.min !== undefined && measure < field.min) fail(path, `Minimum is ${field.min}.`);
    if (field.max !== undefined && measure > field.max) fail(path, `Maximum is ${field.max}.`);
    if (field.integer && !Number.isInteger(value)) fail(path, "An integer is required.");
    if ((type === "email" || field.email) && !isValidEmail(value)) fail(path, "A valid email is required.");
    if (type === "url" && !validUrl(value, field.schemes || ["http", "https"])) fail(path, "An absolute HTTP or HTTPS URL is required.");
    if (type === "date" && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) fail(path, "A valid ISO date is required.");
    if (type === "datetime" && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) || !Number.isFinite(Date.parse(value)))) fail(path, "A valid ISO datetime is required.");
    if (field.options?.list && type !== "array" && !field.options.list.some(option => (option.value ?? option) === value)) fail(path, "Choose a listed option.");
    if (type === "slug") {
      if (!plainObject(value) || typeof value.current !== "string" || !UPGRADE_LINK_SLUG_PATTERN.test(value.current)) fail(path, "Use 1 to 80 letters, numbers or hyphens for the URL slug.");
      else unknown(value, new Set(["current"]), previous, path);
    }
    if (type === "reference") reference(value, previous, path);
    if (["image", "file"].includes(type)) {
      if (!plainObject(value) || !value.asset) { fail(path, "An asset is required."); return; }
      unknown(value, new Set(["asset", "crop", "hotspot"]), previous, path);
      reference(value.asset, previous?.asset, `${path}.asset`, type);
      for (const name of ["crop", "hotspot"]) if (value[name] !== undefined) {
        const keys = name === "crop" ? ["top", "bottom", "left", "right"] : ["x", "y", "width", "height"];
        if (!plainObject(value[name])) { fail(`${path}.${name}`, "An image geometry object is required."); continue; }
        unknown(value[name], new Set(keys), previous?.[name], `${path}.${name}`);
        keys.forEach(key => { const n = value[name][key]; if (typeof n !== "number" || n < 0 || n > 1) fail(`${path}.${name}.${key}`, "Image geometry must be 0 to 1."); });
      }
    }
    if (type === "object") {
      if (!plainObject(value)) fail(path, "An object is required.");
      else object(field.fields || [], value, previous, path, false, context);
    }
    if (type === "array") {
      if (!Array.isArray(value)) { fail(path, "An array is required."); return; }
      if (field.unique && new Set(value.map(canonical)).size !== value.length) fail(path, "Items must be unique.");
      const keys = new Set();
      value.forEach((item, i) => {
        const p = `${path}[${i}]`;
        const prior = plainObject(item) && item._key ? previous?.find?.(x => x?._key === item._key) : previous?.[i];
        if (plainObject(item)) { keyed(item, prior, p); if (item._key && keys.has(item._key)) fail(p, "Item keys must be unique."); keys.add(item._key); }
        if (field.options?.list && !field.options.list.some(option => (option.value ?? option) === item)) fail(p, "Choose a listed option.");
        const candidate = (field.of || []).find(f => f.type === item?._type || f.name === item?._type) || field.of?.[0];
        if (!candidate) { fail(p, "Unsupported array item."); return; }
        if (candidate.type === "block") block(item, prior, p);
        else validate(candidate, item, prior, p, parent, context);
      });
    }
  };
  object(schema.fields, document, current, "$", true);
  if (document._type !== undefined && document._type !== typeName) fail("$._type", "Document type does not match.");
  if (typeName === "package") {
    const price = typeof document.price === "string" ? document.price.trim().replace(/,/g, "").replace(/[$€£₹]/g, "").trim() : "";
    if (!/^[+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(price) || !Number.isFinite(Number(price)) || Number(Number(price).toFixed(2)) <= 0) fail("$.price", "Price must parse to a positive amount.");
  }
  return { ok: errors.length === 0, errors };
};

export const CMS_SERVER_VALIDATIONS = Object.freeze(["couponReferralCodeNamespace", "packageLookupNamespace", "liveReferenceTargets", "inboundReferences", "singletons", "verifiedAssets", "couponOperationalFields"]);
export const createContentDefaults = (typeName) => {
  const schema = CONTENT_TYPES.find(type => type.name === typeName);
  const defaults = fields => Object.fromEntries(fields.filter(field => field.initialValue !== undefined).map(field => [field.name, JSON.parse(JSON.stringify(field.initialValue))]));
  return schema ? defaults(schema.fields) : {};
};
