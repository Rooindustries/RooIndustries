const { buildPackageOffers, WINDOWS_REOPTIMIZATION_LABEL } = require("./packageContent");
const { getPackagePricePresentation, toMoney } = require("./packagePricing");

const GUIDE_CARDS = [
  {
    href: "/guides/razer-cortex-vs-remote-pc-optimization",
    category: "Comparison",
    title: "Razer Cortex vs Remote PC Optimization",
    summary:
      "What Razer Cortex actually changes on a gaming PC, where it helps, and when manual Windows, BIOS, and RAM tuning makes more sense.",
  },
  {
    href: "/BIOSGuide",
    category: "Reference",
    title: "BIOS Mastery Guide",
    summary:
      "Our reference guide covering BIOS fundamentals, memory settings, stability checks, and what actually matters before changing hardware settings.",
  },
];

const RAZER_CORTEX_GUIDE = {
  pathname: "/guides/razer-cortex-vs-remote-pc-optimization",
  headline: "Razer Cortex vs Remote PC Optimization",
  lead: "Razer Cortex is a free Windows app that pauses background processes, clears RAM, adjusts basic Windows and CPU power behavior, and applies in-game graphics presets, which helps most on cluttered or memory-tight PCs. One-on-one remote PC optimization manually tunes your BIOS, Windows setup, drivers, and game configs (plus DDR4 or DDR5 memory timings and CPU/GPU tuning on Overhaul and Max) around your exact hardware for higher, steadier 1% lows and lower input latency where automated presets cannot reach.",
  intro:
    "People ask whether a free game booster is good enough or if paying for a manual tune is worth it. They work at very different layers of your PC, so the right choice depends on what is actually holding your frames back.",
  whenCortexFitsTitle: "When Razer Cortex is the smarter pick",
  whenCortexFits: [
    "You want something free right now without scheduling a remote session.",
    "You are on 8 GB or 16 GB of RAM and browser tabs, Discord, or game launchers are chewing through memory while you play.",
    "You want quick preset tweaks and would rather not touch BIOS settings or dig into manual Windows configuration.",
  ],
  whenRemoteFitsTitle: "When remote PC tuning makes sense",
  whenRemoteFits: [
    "Your parts are already capable, yet games like Valorant, Overwatch 2, or CS2 still feel heavy, hitch during fights, or dip on 1% lows.",
    "You want manual BIOS tuning, plus stability-tested CPU, GPU, and RAM timing work on Overhaul or Max tailored to your exact hardware instead of generic presets.",
    "You want repeatable before-and-after benchmarks (3DMark, BenchMate) alongside memory timing readouts (such as ZenTimings on AMD Ryzen), plus a 3-day money-back guarantee if the tune produces no repeatable synthetic gains.",
  ],
  packagesHeading: "What each Roo Industries session covers",
  packagesIntro:
    "Every session is billed as a one-time fee per session with no monthly subscription. All packages include a 3-day money-back guarantee if a completed optimization produces no repeatable synthetic performance gains. Results depend on your hardware and games.",
  packagesList: [
    {
      name: "Vertex Essentials",
      summary: "Windows system tuning, hidden BIOS tuning, and game settings. Includes a 90-day warranty.",
    },
    {
      name: "Performance Vertex Overhaul",
      summary:
        "Adds CPU, GPU, and RAM tuning, fan curves, and driver latency tuning on top of Essentials. Includes a 90-day warranty.",
    },
    {
      name: "Performance Vertex Max",
      summary: `Adds extensive hardware and home network tuning, a lifetime warranty, and ${WINDOWS_REOPTIMIZATION_LABEL}.`,
    },
  ],
  faqHeading: "Quick answers",
  faqs: [
    {
      question: "Can I try Razer Cortex first and still get my PC tuned later?",
      answer:
        "Yes. Razer Cortex does not write manual BIOS or memory timing profiles, so you can try it first. If you used Booster Prime in-game graphics presets or System Booster tweaks, revert those or restore your game settings before or after uninstalling Cortex so old presets do not linger.",
    },
    {
      question: "Why do automated boosters rarely fix input lag or 1% low dips on fast hardware?",
      answer:
        "Suspending background apps, toggling basic Windows power options, or lowering in-game graphics helps when a PC is short on RAM or running heavy background clutter. It cannot tighten DDR4 or DDR5 RAM sub-timings, tune hidden BIOS power states, lower driver DPC latency, or dial in per-hardware fan curves and voltage behavior under load.",
    },
    {
      question: "How do I know the remote tune actually did something?",
      answer:
        "Sessions are checked with repeatable before-and-after benchmarks on your own PC (such as 3DMark and BenchMate) along with memory timing readouts (such as ZenTimings on AMD Ryzen), rather than guesswork. If a completed session produces no repeatable synthetic performance gains, it is covered by the 3-day money-back guarantee.",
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
    return "One-time fee per session with no subscription (see current prices on the Packages page)";
  }
  return `One-time fee per session: ${formatted.join(", ")}`;
}

function buildComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      cortex: "Free software",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "What it changes",
      cortex: "Game Booster (suspends background apps, clears RAM, adjusts CPU behavior), System Booster (Windows cleanup and tweaks), and Booster Prime (in-game graphics presets)",
      roo: "Live remote tuning of Windows, hidden BIOS settings, game configs, and (on Overhaul/Max) CPU, GPU, RAM timings, fan curves, and driver latency",
    },
    {
      criteria: "BIOS and RAM tuning",
      cortex: "None",
      roo: "Manual BIOS tuning on all tiers, plus DDR4/DDR5 RAM timing tuning on Overhaul and Max",
    },
    {
      criteria: "Results proof",
      cortex: "Built-in FPS counter",
      roo: "Repeatable before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts (such as ZenTimings on AMD Ryzen)",
    },
    {
      criteria: "Warranty and refunds",
      cortex: "Software support only",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul, lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

module.exports = {
  GUIDE_CARDS,
  RAZER_CORTEX_GUIDE,
  formatLivePricingSummary,
  buildComparisonRows,
};
