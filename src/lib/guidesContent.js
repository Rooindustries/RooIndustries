const { buildPackageOffers, WINDOWS_REOPTIMIZATION_LABEL } = require("./packageContent");
const { getPackagePricePresentation, toMoney } = require("./packagePricing");

const GUIDE_CARDS = [
  {
    href: "/guides/razer-cortex-vs-remote-pc-optimization",
    category: "Comparison",
    title: "Razer Cortex vs Remote PC Optimization",
    summary:
      "What Razer Cortex actually does on a gaming PC, when it's already enough, and when manual Windows, BIOS, and RAM tuning is worth paying for.",
  },
  {
    href: "/BIOSGuide",
    category: "Reference",
    title: "BIOS Mastery Guide",
    summary:
      "BIOS basics, memory settings, and stability checks so you know what matters before you change hardware settings.",
  },
];

const RAZER_CORTEX_GUIDE = {
  pathname: "/guides/razer-cortex-vs-remote-pc-optimization",
  headline: "Razer Cortex vs Remote PC Optimization",
  lead: "Razer Cortex is a free Windows app that closes selected background apps while you play (and can reopen them afterward), frees up RAM, tweaks basic Windows and CPU power settings, and applies in-game graphics presets in supported games. That helps most if your PC is cluttered or tight on memory. Manual remote PC tuning goes much deeper: a technician tunes your BIOS, Windows setup, and game configs around your exact parts, plus DDR4/DDR5 memory timings, CPU/GPU tuning, and driver latency tuning on Overhaul and Max, to lift 1% lows and cut input lag.",
  intro:
    "A lot of people ask if a free booster is good enough or if a manual tune is actually worth paying for. Both touch Windows, but they operate at very different depths, so it comes down to what is holding your frames back.",
  whenCortexFitsTitle: "When Razer Cortex is enough",
  whenCortexFits: [
    "You want something free right now and don't want to book a remote session.",
    "You're on 8 GB or 16 GB of RAM and browser tabs, Discord, and launchers eat up memory while you play.",
    "You want quick preset tweaks in supported games instead of dealing with BIOS menus or manual Windows configuration.",
  ],
  whenRemoteFitsTitle: "When a manual remote tune makes sense",
  whenRemoteFits: [
    "Your hardware is already strong, but games like Valorant, Overwatch 2, or CS2 still feel heavy, hitch in fights, or drop on 1% lows.",
    "You want manual BIOS tuning for your exact parts instead of generic presets, plus stability-tested CPU, GPU, and RAM timing tuning on Overhaul or Max.",
    "You want repeatable before-and-after benchmarks (3DMark, BenchMate) and memory timing readouts like ZenTimings on AMD Ryzen, backed by a 3-day money-back guarantee if you see no repeatable synthetic gains.",
  ],
  packagesHeading: "What each Roo Industries package covers",
  packagesIntro:
    "Every package is a one-time fee with no subscription. All three come with a 3-day money-back guarantee if a completed tune doesn't produce repeatable synthetic gains. Exact results depend on your hardware and the games you play.",
  packagesList: [
    {
      name: "Vertex Essentials",
      summary: "Windows tuning, hidden BIOS tuning, and game settings. Comes with a 90-day warranty.",
    },
    {
      name: "Performance Vertex Overhaul",
      summary:
        "Everything in Essentials, plus CPU, GPU, and RAM tuning, fan curves, and driver latency work. Comes with a 90-day warranty.",
    },
    {
      name: "Performance Vertex Max",
      summary: `Everything in Overhaul, plus deeper hardware and home network tuning, a lifetime warranty, and ${WINDOWS_REOPTIMIZATION_LABEL}.`,
    },
  ],
  faqHeading: "Common questions",
  faqs: [
    {
      question: "Can I try Razer Cortex first and still get a manual tune later?",
      answer:
        "Yes. Cortex doesn't write manual BIOS or memory timing profiles, so trying it won't get in the way. Before you uninstall it, use Booster Prime's Revert button for any supported game presets you applied, and run Restore to Windows Default (then restart) under System Booster's Speed Up if you used those Windows tweaks.",
    },
    {
      question: "Why don't free game boosters fix input lag or 1% lows on fast hardware?",
      answer:
        "Closing background apps, flipping basic Windows power toggles, or lowering graphics settings helps when your PC is tight on RAM or loaded with background clutter. It can't tighten DDR4 or DDR5 RAM sub-timings, tune hidden BIOS power states, cut driver DPC latency, or dial in fan curves and voltage behavior for your exact parts.",
    },
    {
      question: "How do I know the tune actually improved anything?",
      answer:
        "We run repeatable before-and-after benchmarks on your own PC, like 3DMark and BenchMate, alongside memory timing readouts like ZenTimings on AMD Ryzen. If a completed session doesn't produce repeatable synthetic gains, you're covered by the 3-day money-back guarantee.",
    },
  ],
};

function formatLivePricingSummary(packagesList = []) {
  const offers = buildPackageOffers(Array.isArray(packagesList) ? packagesList : []);
  const formatted = offers
    .map((pkg) => {
      const { price } = getPackagePricePresentation(
        pkg.title,
        pkg.price || pkg.compareAtPrice || pkg.originalPrice
      );
      if (!pkg.title || !price) return null;
      return { label: `${pkg.title} (${price})`, amount: toMoney(price) || Number.MAX_SAFE_INTEGER };
    })
    .filter(Boolean)
    .sort((a, b) => a.amount - b.amount)
    .map((entry) => entry.label);

  if (!formatted.length) {
    return "One-time fee per session, no subscription (check the Packages page for current prices)";
  }
  return `One-time fee per session: ${formatted.join(", ")}`;
}

function buildComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      cortex: "Free app",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "What it changes",
      cortex: "Game Booster (closes selected background apps, frees RAM, tweaks CPU behavior), System Booster (Windows cleanup and tweaks), and Booster Prime (in-game graphics presets for supported games)",
      roo: "Live remote tuning of Windows, hidden BIOS settings, and game configs, plus CPU, GPU, RAM timings, fan curves, and driver latency on Overhaul and Max",
    },
    {
      criteria: "BIOS and RAM tuning",
      cortex: "None",
      roo: "Manual BIOS tuning on all tiers, plus DDR4/DDR5 RAM timing tuning on Overhaul and Max",
    },
    {
      criteria: "Results proof",
      cortex: "Built-in FPS counter",
      roo: "Before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts like ZenTimings on AMD Ryzen",
    },
    {
      criteria: "Warranty and refunds",
      cortex: "Software support only",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul; lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

module.exports = {
  GUIDE_CARDS,
  RAZER_CORTEX_GUIDE,
  formatLivePricingSummary,
  buildComparisonRows,
};
