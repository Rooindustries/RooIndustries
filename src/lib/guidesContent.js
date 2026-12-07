const { buildPackageOffers, WINDOWS_REOPTIMIZATION_LABEL } = require("./packageContent");
const { getPackagePricePresentation, toMoney } = require("./packagePricing");

const ROO_PACKAGES_OVERVIEW = {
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
};

const GUIDE_CARDS = [
  {
    href: "/guides/razer-cortex-vs-remote-pc-optimization",
    category: "Comparison",
    title: "Razer Cortex vs Remote PC Optimization",
    summary:
      "What Razer Cortex actually does on a gaming PC, when it's already enough, and when manual Windows, BIOS, and RAM tuning is worth paying for.",
  },
  {
    href: "/guides/single-pc-streaming-obs-frametimes",
    category: "Guide",
    title: "Single-PC Streaming with OBS: Fix Frame Stutter and RAM Overhead",
    summary:
      "Why games hitch while streaming on one PC, which free OBS settings to fix first, and when manual Windows, BIOS, and RAM tuning makes the difference.",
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
    "You want a quick free tweak right now without scheduling a remote session or spending anything on tuning yet.",
    "You're on 8 GB or 16 GB of RAM, and closing background apps like Discord, browsers, and launchers frees up memory while you play.",
    "You'd rather click quick in-game presets in supported titles and clean up Windows clutter than dig through BIOS menus or manual system settings.",
  ],
  whenRemoteFitsTitle: "When remote tuning makes sense",
  whenRemoteFits: [
    "Your parts are already strong, yet Valorant, Overwatch 2, or CS2 still hitch in fights or dip on 1% lows.",
    "You want manual BIOS tuning for your exact parts instead of presets, plus stability-tested CPU, GPU, and RAM tuning on Overhaul or Max.",
    "You want before-and-after benchmarks (3DMark, BenchMate) and ZenTimings on Ryzen, plus a 3-day refund if there are no repeatable synthetic gains.",
  ],
  ...ROO_PACKAGES_OVERVIEW,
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

const OBS_STREAMING_GUIDE = {
  pathname: "/guides/single-pc-streaming-obs-frametimes",
  headline: "Single-PC Streaming with OBS: Fix Frame Stutter and RAM Overhead",
  lead: "Streaming and gaming on one Windows PC usually stutters for two reasons: OBS and your game fight over the same GPU render queue or CPU threads, or background apps and untuned memory chew through frametime headroom. Switching OBS to your GPU's hardware encoder (NVENC on NVIDIA, AMF on AMD, or Quick Sync on Intel), capping FPS slightly below peak GPU load, and trimming heavy browser sources clear the easy bottlenecks. When system-side micro-stutter and 1% low dips still show up in fights, manual Windows, BIOS, driver latency, and RAM tuning targets those bottlenecks.",
  intro:
    "Most OBS guides start by telling you to cut bitrate or downscale output resolution. Lowering bitrate helps upload stability and downscaling can ease encoder load, but neither explains why your game feels heavy on your own monitor while you're live.",
  leftFitTitle: "When free OBS fixes are enough",
  leftFitItems: [
    "You're still encoding on CPU x264 or running uncapped FPS that pins your GPU at 99% and starves OBS render frames.",
    "Your OBS scenes stack Display Capture, active browser overlays, and extra launchers that eat RAM and cause frame drops.",
    "You want quick settings checks you can test yourself in the OBS Stats dock before paying for deeper system tuning work.",
  ],
  rightFitTitle: "When remote tuning makes sense",
  rightFitItems: [
    "You already use NVENC, AMF, or Quick Sync with capped FPS, yet ranked games still hitch and drop 1% lows on stream.",
    "You want manual Windows and BIOS tuning around your parts, plus stability-tested CPU, GPU, RAM, and latency work on Overhaul/Max.",
    "You want before-and-after benchmarks (3DMark, BenchMate) and ZenTimings on Ryzen, plus a 3-day refund if there are no repeatable synthetic gains.",
  ],
  ...ROO_PACKAGES_OVERVIEW,
  faqHeading: "Common questions",
  faqs: [
    {
      question: "Why does my game feel laggy while streaming even with zero dropped frames?",
      answer:
        "Dropped frames in OBS usually point to upload network drops, not local frametime stutter. Open the OBS Stats dock to check Frames missed due to rendering lag (OBS missed a render deadline, often from GPU load or scheduling) and Skipped frames due to encoding lag (the encoder fell behind). Even when both read zero, untuned Windows scheduling, driver DPC latency, or loose RAM timings can still make your mouse feel heavy on stream.",
    },
    {
      question: "Should I cap in-game FPS when gaming and streaming on one PC?",
      answer:
        "Yes. Leaving roughly 5% to 10% GPU headroom keeps your game from starving OBS's compositor on the same GPU. Uncapped FPS can raise an average counter while hurting 1% lows and causing OBS rendering lag in heavy fights.",
    },
    {
      question: "Which Roo Industries package fits a single-PC streamer?",
      answer:
        `Vertex Essentials covers Windows tuning, hidden BIOS tuning, and game settings with a 90-day warranty. Performance Vertex Overhaul adds CPU, GPU, and DDR4/DDR5 RAM timing tuning, custom fan curves, and driver latency tuning with a 90-day warranty. Performance Vertex Max adds deeper hardware and home network tuning, a lifetime warranty, and ${WINDOWS_REOPTIMIZATION_LABEL}.`,
    },
  ],
};

function buildObsComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      free: "Free",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "Encoder and FPS",
      free: "Hardware encoder (NVENC, AMF, Quick Sync) plus an in-game FPS cap leaving GPU headroom",
      roo: "Matches game configs, Windows setup, and hidden BIOS settings to your exact GPU and CPU load",
    },
    {
      criteria: "Scene and RAM",
      free: "Game Capture where supported (Window Capture in windowed or borderless mode for games like CS2 or Destiny 2), shut down hidden browser sources, close unused apps",
      roo: "Manual Windows cleanup and hidden BIOS tuning on all tiers, plus DDR4/DDR5 RAM timings on Overhaul and Max",
    },
    {
      criteria: "DPC and load",
      free: "Run OBS as Administrator and watch the OBS Stats dock for render or encoder lag",
      roo: "Driver latency tuning, CPU/GPU stability work, and custom fan curves on Overhaul and Max",
    },
    {
      criteria: "Results proof",
      free: "OBS Stats dock and built-in game FPS counter",
      roo: "Before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts like ZenTimings on AMD Ryzen",
    },
    {
      criteria: "Warranty and refunds",
      free: "OBS docs and community help",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul; lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

module.exports = {
  ROO_PACKAGES_OVERVIEW,
  GUIDE_CARDS,
  RAZER_CORTEX_GUIDE,
  OBS_STREAMING_GUIDE,
  formatLivePricingSummary,
  buildComparisonRows,
  buildObsComparisonRows,
};
