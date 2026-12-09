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
    href: "/guides/valorant-overwatch-2-windows-bios-settings",
    category: "Guide",
    title: "Windows and BIOS Settings for Valorant and Overwatch 2 FPS",
    summary:
      "The Vanguard-safe BIOS, Windows, and in-game settings that lift 1% lows and cut input lag in Valorant and Overwatch 2.",
  },
  {
    href: "/guides/ddr5-ram-timing-tuning-vs-upgrade",
    category: "Comparison",
    title: "DDR5 RAM Timing Tuning vs Buying a $400 Kit",
    summary:
      "Why stock XMP and EXPO leave memory latency on the table, when buying new RAM actually makes sense, and when manual DDR5 timing tuning beats a $400 upgrade.",
  },
  {
    href: "/guides/hone-vs-remote-pc-optimization",
    category: "Comparison",
    title: "Hone vs Remote PC Optimization: Subscription vs One-Time",
    summary:
      "How Hone's free tier and Premium subscription compare against one-time manual Windows, BIOS, and RAM timing tuning for gaming PCs.",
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

const VALORANT_OW2_GUIDE = {
  pathname: "/guides/valorant-overwatch-2-windows-bios-settings",
  headline: "Windows and BIOS Settings for Valorant and Overwatch 2 FPS",
  lead: "Valorant and Overwatch 2 are heavily CPU- and memory-latency bound in team fights, which is why strong GPUs still feel sluggish when Windows scheduling, power states, or RAM timings are left at stock. Turning on XMP or EXPO in BIOS, keeping TPM 2.0 and Secure Boot enabled for Riot Vanguard on Windows 11, using NVIDIA Reflex, and stripping startup bloat handle the basics. When fights still dip on 1% lows or your mouse feels inconsistent, manual Windows, hidden BIOS, driver latency, and RAM sub-timing tuning targets the deeper bottlenecks.",
  intro:
    "Dropping every video setting to Low is only step one. In competitive shooters, frametime consistency and input latency come down to how cleanly your CPU, memory, and drivers feed each frame.",
  leftFitTitle: "When free settings are enough",
  leftFitItems: [
    "Your RAM is still running at stock JEDEC speed without XMP or EXPO, or your monitor isn't set to full refresh rate.",
    "Heavy startup apps, RGB suites, and overlays are eating CPU cycles, or NVIDIA Reflex and fullscreen display mode are still off.",
    "You want quick DIY checks you can finish in ten minutes before paying for a full one-on-one Windows, BIOS, and hardware tuning session.",
  ],
  rightFitTitle: "When remote tuning makes sense",
  rightFitItems: [
    "XMP/EXPO and in-game settings are already dialed in, yet Valorant or Overwatch 2 still dip on 1% lows in big fights.",
    "You want manual Windows and Vanguard-safe BIOS tuning, plus stability-tested CPU, GPU, RAM, and driver latency work on Overhaul/Max.",
    "You want before-and-after benchmarks (3DMark, BenchMate) and ZenTimings on Ryzen, plus a 3-day refund if there are no repeatable synthetic gains.",
  ],
  stepsSection: {
    id: "stop-overwatch-2-stuttering",
    title: "How to stop Overwatch 2 from stuttering",
    intro:
      "Work through these checks in order before changing advanced BIOS settings. They separate local frametime spikes from network lag and clear the most common causes of hitches in fights.",
    steps: [
      {
        title: "Check the in-game frametime graph",
        detail:
          "Turn on Overwatch 2's performance stats and network or frametime graph in Video settings so you can separate local CPU and GPU spikes from connection jitter.",
      },
      {
        title: "Confirm XMP or EXPO is enabled",
        detail:
          "Open Task Manager (Performance > Memory) and compare the shown speed with your kit's rated MT/s profile instead of a lower stock JEDEC rate. If you check in CPU-Z (Memory tab), double the reported DRAM Frequency because DDR transfers data twice per clock (for example, DDR5-6000 reads around 3000 MHz).",
      },
      {
        title: "Use Fullscreen at your monitor's full refresh rate",
        detail:
          "Switch Display Mode from Borderless Windowed to Fullscreen and set your monitor's maximum refresh rate in both Windows Display Settings and Overwatch 2.",
      },
      {
        title: "Set NVIDIA Reflex to Enabled + Boost",
        detail:
          "On supported NVIDIA GPUs, use NVIDIA Reflex Enabled + Boost to cut render-queue latency (it replaces the older Reduce Buffering option).",
      },
      {
        title: "Turn Dynamic Render Scale off",
        detail:
          "Disable Dynamic Render Scale and lock Render Scale to 100% (or a fixed value) so mid-fight resolution shifts do not disrupt frame pacing.",
      },
      {
        title: "Remove overlays and startup bloat",
        detail:
          "Close Discord, browser, RGB, and capture overlays, and disable heavy startup apps competing for CPU threads during team fights.",
      },
    ],
    closingText:
      "If Overwatch 2 still stutters in heavy fights after those checks, loose DDR4 or DDR5 sub-timings, driver DPC latency, or untuned BIOS power states are usually the bottleneck. Manual RAM and driver latency tuning on Performance Vertex Overhaul or Performance Vertex Max targets those limits.",
    closingLinkHref: "/packages",
    closingLinkLabel: "Compare Roo Industries packages",
  },
  ...ROO_PACKAGES_OVERVIEW,
  faqHeading: "Common questions",
  faqs: [
    {
      question: "How do I stop Overwatch 2 from stuttering?",
      answer:
        "Check the in-game frametime graph first to confirm local spikes, verify XMP or EXPO is enabled in BIOS, run Fullscreen at your monitor's full refresh rate, set NVIDIA Reflex to Enabled + Boost, turn Dynamic Render Scale off, and close overlays and startup bloat. If team fights still hitch afterward, manual DDR4/DDR5 RAM timing and driver latency tuning on Performance Vertex Overhaul or Performance Vertex Max targets the remaining bottlenecks.",
    },
    {
      question: "Will BIOS or Windows tuning break Riot Vanguard in Valorant?",
      answer:
        "No, as long as Vanguard's requirements stay intact. On Windows 11, Riot Vanguard requires TPM 2.0 and Secure Boot to remain enabled. Our sessions keep TPM 2.0 and Secure Boot on and never rely on unsafe registry hacks or anti-cheat workarounds.",
    },
    {
      question: "Should I enable NVIDIA Reflex in Valorant and Overwatch 2?",
      answer:
        "Yes, if you have a supported NVIDIA GPU. Setting NVIDIA Reflex to On + Boost in Valorant or Enabled + Boost in Overwatch 2 reduces render queue latency and supersedes Overwatch 2's older Reduce Buffering toggle. On AMD GPUs, keep GPU load below 99% and avoid conflicting driver overlays.",
    },
    {
      question: "Why do Valorant and Overwatch 2 care so much about RAM timings and CPU latency?",
      answer:
        "Both titles run at high frame rates where a modern GPU still has headroom left while your CPU and memory hit their limit feeding draw calls and game state. Tightening DDR4 or DDR5 primary and sub-timings (on Overhaul and Max) alongside clean Windows scheduling directly lifts 1% lows during heavy utility fights.",
    },
  ],
};

function buildValorantOw2ComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      diy: "Free",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "BIOS and RAM",
      diy: "Enable XMP or EXPO; keep TPM 2.0 and Secure Boot enabled on Windows 11 for Vanguard",
      roo: "Manual Vanguard-safe hidden BIOS tuning on all tiers, plus DDR4/DDR5 RAM timings on Overhaul and Max",
    },
    {
      criteria: "Game setup",
      diy: "NVIDIA Reflex On + Boost (Enabled + Boost in OW2), Dynamic Render Scale Off (OW2), fullscreen mode, full monitor refresh rate",
      roo: "Per-game config tuning matched to your monitor, GPU, and sensitivity setup",
    },
    {
      criteria: "Windows load",
      diy: "Enable Windows Game Mode, update chipset/GPU drivers, disable startup overlays and RGB bloat",
      roo: "Full Windows system tuning on all tiers, plus driver latency tuning and custom fan curves on Overhaul and Max",
    },
    {
      criteria: "Results proof",
      diy: "In-game frametime graph and FPS counter",
      roo: "Before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts like ZenTimings on AMD Ryzen",
    },
    {
      criteria: "Warranty and refunds",
      diy: "Self-managed",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul; lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

const DDR5_RAM_GUIDE = {
  pathname: "/guides/ddr5-ram-timing-tuning-vs-upgrade",
  headline: "DDR5 RAM Timing Tuning vs Buying a $400 Kit",
  lead: "Most factory XMP and EXPO profiles focus on frequency, voltage, and primary timings, leaving secondary and tertiary DDR5 sub-timings conservative or on motherboard Auto for broad compatibility. Even a $400 high-bin kit ships with loose stock sub-timings out of the box and can run into CPU memory controller or motherboard limits before delivering much real gaming gain. If you already have 32 GB of decent DDR5, manual sub-timing tuning on Performance Vertex Overhaul or Max often delivers cleaner 1% lows and lower memory latency for a fraction of the cost.",
  intro:
    "Dropping $300 to $400 on faster DDR5 looks like an easy FPS win on paper. In real games, whether you should buy sticks or tune what you own comes down to capacity vs timings.",
  leftFitTitle: "When a new RAM kit makes sense",
  leftFitItems: [
    "You're stuck on 16 GB of RAM and modern games, Discord, or OBS are constantly filling memory and causing page-file hitches.",
    "You only have a single stick, mismatched RAM kits, or a confirmed faulty module that cannot be fixed by reseating or slot order.",
    "You want extra memory capacity for heavy editing, local AI, or multitasking workloads that tighter timings alone cannot add to your PC.",
  ],
  rightFitTitle: "When RAM tuning makes sense",
  rightFitItems: [
    "You already have 32 GB+ of decent DDR5 running on stock XMP or EXPO, yet CPU-heavy games still dip on 1% lows in fights.",
    "You'd rather spend far less than a $400 kit on Overhaul or Max to tighten DDR5 sub-timings, BIOS, and Windows around your parts.",
    "You want before-and-after benchmarks (3DMark, BenchMate) and ZenTimings on Ryzen, plus a 3-day refund if there are no repeatable synthetic gains.",
  ],
  ...ROO_PACKAGES_OVERVIEW,
  faqHeading: "Common questions",
  faqs: [
    {
      question: "Why doesn't a $400 7200+ MT/s DDR5 kit automatically beat tuned 6000 MT/s RAM?",
      answer:
        "Two reasons. First, most factory XMP and EXPO profiles stick to safe, conservative values or motherboard Auto for secondary and tertiary sub-timings (like tREFI, tRFC, tRRDS, and tFAW) regardless of how much the kit cost. Second, on AMD Ryzen AM5, running 1:1 UCLK=MCLK around 6000 to 6400 MT/s with tight sub-timings often matches or beats much higher MT/s kits forced into 1:2 mode, and many motherboards or CPU memory controllers cannot even stabilize 7600 to 8000+ MT/s without manual tuning.",
    },
    {
      question: "Which Roo Industries packages include manual DDR5 RAM timing tuning?",
      answer:
        "Manual DDR4 and DDR5 RAM timing tuning is included on Performance Vertex Overhaul and Performance Vertex Max, alongside CPU, GPU, fan curve, and driver latency tuning. Vertex Essentials focuses on Windows, hidden BIOS, and game settings without manual RAM timing overclocking.",
    },
    {
      question: "How do you make sure tuned DDR5 timings are actually stable?",
      answer:
        "Unstable memory timings can cause silent file corruption or random crashes, so every tuned profile is stability-checked around your exact memory ICs, motherboard, and CPU memory controller rather than pasting generic numbers from a forum. Exact headroom depends on your kit and silicon.",
    },
  ],
};

function buildDdr5ComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      kit: "Typically $250 to $400+ for a high-bin DDR5 kit",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "Capacity",
      kit: "Adds physical RAM if upgrading from 16 GB to 32 GB or 64 GB",
      roo: "Uses your existing sticks (best when you already have 32 GB+)",
    },
    {
      criteria: "Timings",
      kit: "Most XMP/EXPO profiles focus on frequency and primaries; sub-timings stay conservative or on Auto",
      roo: "Manual primary, secondary, and tertiary DDR4/DDR5 sub-timings on Overhaul and Max",
    },
    {
      criteria: "CPU limits",
      kit: "High MT/s kits can fail to boot or drop to 1:2 mode on AM5 and strict boards",
      roo: "Tuned to your exact CPU memory controller, motherboard topology, and memory ICs",
    },
    {
      criteria: "Results proof",
      kit: "Box speed rating only",
      roo: "Before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts like ZenTimings on AMD Ryzen",
    },
    {
      criteria: "Warranty and refunds",
      kit: "Retail return window and manufacturer RAM warranty",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul; lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

const HONE_GUIDE = {
  pathname: "/guides/hone-vs-remote-pc-optimization",
  headline: "Hone vs Remote PC Optimization: Subscription vs One-Time",
  lead: "Hone is a Windows optimization app whose free tier already includes capped Windows, power-plan, and network tweaks, while a recurring Hone Premium subscription removes the tweak cap and adds paid features, per-game presets, and a self-serve BIOS editor on compatible PCs. The difference is self-serve software versus technician-led tuning: Roo Industries charges a one-time fee per session with no subscription, where a technician tunes and validates Windows, hidden BIOS settings, and game configs on every tier, plus manual CPU, GPU, and DDR4/DDR5 RAM timing tuning on Performance Vertex Overhaul and Max.",
  intro:
    "Paying for a PC optimizer usually comes down to two models: a recurring software subscription that toggles Windows presets, or a one-time remote session built around your actual hardware.",
  leftFitTitle: "When Hone makes sense",
  leftFitItems: [
    "You want a self-serve Windows app with one-click presets and built-in rollback without scheduling a live remote session.",
    "You only want basic OS, power-plan, and background-service tweaks from Hone's free tier to clean up a cluttered Windows PC.",
    "You like toggling per-game Windows presets yourself and don't need manual BIOS or memory timing tuning for your parts.",
  ],
  rightFitTitle: "When remote tuning makes sense",
  rightFitItems: [
    "You'd rather pay a one-time fee per session than carry another recurring subscription for automated Windows tweak toggles.",
    "You want hidden BIOS tuning on every package, plus manual CPU, GPU, and DDR4/DDR5 RAM timing tuning on Overhaul or Max.",
    "You want before-and-after benchmarks (3DMark, BenchMate) and a 3-day refund if there are no repeatable synthetic gains.",
  ],
  ...ROO_PACKAGES_OVERVIEW,
  faqHeading: "Common questions",
  faqs: [
    {
      question: "Is Hone worth paying for compared to a one-time remote tune?",
      answer:
        "If you only want quick Windows cleanup, Hone's free tier already covers a limited set of OS tweaks without paying anything. Once you're considering paying for Hone Premium on a recurring cycle, compare what you actually get: Hone is a self-serve app with presets and a self-serve BIOS editor on compatible PCs, while a one-time Roo Industries session has a technician tune and validate Windows, hidden BIOS settings, and game configs (plus manual CPU, GPU, and DDR4/DDR5 RAM timings on Overhaul and Max) with no subscription.",
    },
    {
      question: "Does Hone replace manual BIOS and DDR5 RAM timing tuning?",
      answer:
        "No. Hone centers on self-serve Windows, power plan, network, driver, and per-game presets, plus a self-serve advanced BIOS editor on compatible PCs where you still choose and validate settings yourself. Technician-led BIOS tuning, manual DDR4/DDR5 primary and sub-timing tuning, and stability-checked CPU and GPU tuning are dialed in live around your exact motherboard, CPU memory controller, and RAM kit.",
    },
    {
      question: "What happens after a Windows update if I pay once instead of subscribing?",
      answer: `Motherboard BIOS settings and tuned RAM timings stay saved in firmware across normal Windows updates. Vertex Essentials and Performance Vertex Overhaul include a 90-day warranty, and Performance Vertex Max includes a lifetime warranty plus ${WINDOWS_REOPTIMIZATION_LABEL} with no recurring subscription.`,
    },
  ],
};

function buildHoneComparisonRows(packagesList = []) {
  return [
    {
      criteria: "Pricing",
      hone: "Free tier with capped active optimizations; Hone Premium is a recurring subscription (monthly, 3-month, or annual)",
      roo: formatLivePricingSummary(packagesList),
    },
    {
      criteria: "Scope",
      hone: "Automated Windows, power plan, network, GPU driver preset, and per-game software toggles",
      roo: "Windows, hidden BIOS, and game tuning on every tier, plus CPU, GPU, and RAM tuning on Overhaul and Max",
    },
    {
      criteria: "BIOS & RAM",
      hone: "Self-serve presets plus an advanced BIOS editor on compatible PCs; no technician-led DDR4/DDR5 RAM timing or stability-tested OC",
      roo: "Technician-led hidden BIOS tuning on every package; manual DDR4/DDR5 primary timings and sub-timings on Overhaul and Max",
    },
    {
      criteria: "Control",
      hone: "Self-serve app with built-in restore points and toggle rollback inside Windows",
      roo: "Live remote session tailored to your exact CPU, GPU, RAM, motherboard, and games",
    },
    {
      criteria: "Results proof",
      hone: "Built-in Hone Benchmark with FPS, frametime metrics, and run history",
      roo: "Before-and-after benchmarks (3DMark, BenchMate) plus memory timing readouts like ZenTimings on AMD Ryzen",
    },
    {
      criteria: "Warranty and refunds",
      hone: "Free tier costs nothing; Premium billing follows Hone's subscription terms",
      roo: `3-day money-back guarantee if no repeatable synthetic gain; 90-day warranty on Essentials and Overhaul; lifetime warranty and ${WINDOWS_REOPTIMIZATION_LABEL} on Max`,
    },
  ];
}

module.exports = {
  ROO_PACKAGES_OVERVIEW,
  GUIDE_CARDS,
  RAZER_CORTEX_GUIDE,
  OBS_STREAMING_GUIDE,
  VALORANT_OW2_GUIDE,
  DDR5_RAM_GUIDE,
  HONE_GUIDE,
  formatLivePricingSummary,
  buildComparisonRows,
  buildObsComparisonRows,
  buildValorantOw2ComparisonRows,
  buildDdr5ComparisonRows,
  buildHoneComparisonRows,
};
