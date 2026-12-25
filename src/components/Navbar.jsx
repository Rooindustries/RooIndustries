import React, { useEffect, useState, useRef, useCallback } from "react";
import { Link, useLocation } from "react-router-dom";
import { Moon, Tv } from "lucide-react";
import BackButton from "./BackButton";
import DiscordGuideBanner from "./DiscordGuideBanner";
import { SECTION_HASHES, buildHomeSectionHref } from "../lib/sectionNavigation";
import { useActiveHomeSection, useSectionNavigation } from "../lib/sectionNavigator";
import { useScrollRuntime } from "../lib/scrollRuntime";
import { onMediaChange } from "../lib/mediaQuery";
import { useRouteSwitch } from "../next/PendingMemoryRouter";
import { readBrowserStorage, writeBrowserStorage } from "../lib/browserStorage";

const canAnimateLogo = () =>
  typeof window !== "undefined" &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
  !navigator?.connection?.saveData;

const DESKTOP_NAV_QUERY = "(min-width: 1024px)";
const HEADER_BASE =
  "site-nav site-navbar-glass glass-premium glass-scroll-lite fixed top-0 left-0 right-0 z-50 " +
  "flex max-h-[100dvh] flex-col overflow-visible border-b transition-all duration-300";

// Two themes only: "dark" (Blackout Gold, the site default) and "default"
// (Roo Blue). There is no light mode. Legacy stored values normalize to dark.
const THEME_STORAGE_KEY = "roo-theme";
const THEME_LABELS = { default: "Roo Blue", dark: "Blackout Gold" };
const normalizeTheme = (value) => (value === "default" ? "default" : "dark");

const applyTheme = (theme, { persist = true } = {}) => {
  const normalized = normalizeTheme(theme);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = normalized;
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute("content", normalized === "dark" ? "#070707" : "#000040");
  }
  if (persist && typeof window !== "undefined") {
    writeBrowserStorage("localStorage", THEME_STORAGE_KEY, normalized);
    window.dispatchEvent(new CustomEvent("roo:theme-change", { detail: { theme: normalized } }));
  }
  return normalized;
};

const readTheme = () => normalizeTheme(readBrowserStorage("localStorage", THEME_STORAGE_KEY));

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--color-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[color:var(--color-canvas-deep)]";
const LINK_BASE = `px-4 py-2 rounded-full text-base font-medium transition ${FOCUS_RING}`;
const LINK_IDLE = "text-ink-secondary hover:bg-surface-hover hover:text-[color:var(--color-link-hover)]";
const LINK_ACTIVE = "bg-surface-hover-accent text-ink";
const MOBILE_LINK_BASE = `px-5 py-4 text-base transition ${FOCUS_RING}`;
const MOBILE_LINK_IDLE = "text-ink-secondary hover:text-[color:var(--color-link-hover)]";
const MOBILE_LINK_ACTIVE = "bg-accent text-accent-contrast";
const MOBILE_SUB_BASE = `px-9 py-3 text-sm transition ${FOCUS_RING}`;
const MENU_ITEM_IDLE = "text-ink-secondary hover:text-[color:var(--color-link-hover)] hover:bg-[color:var(--color-surface-hover)]";
const MENU_ITEM_ACTIVE = "bg-surface-hover-accent text-ink";

const NavChevron = ({ open, className = "" }) => (
  <svg viewBox="0 0 20 20" fill="currentColor" className={`h-4 w-4 ${className} ${open ? "rotate-180" : ""}`} aria-hidden="true">
    <path
      fillRule="evenodd"
      d="M5.23 7.21a.75.75 0 011.06.02L10 10.94l3.71-3.71a.75.75 0 111.06 1.06l-4.24 4.25a.75.75 0 01-1.06 0L5.21 8.29a.75.75 0 01.02-1.08z"
      clipRule="evenodd"
    />
  </svg>
);

const ThemeSwitch = ({ theme, themeLabel, nextThemeLabel, onToggle, className }) => (
  <button
    type="button"
    role="switch"
    aria-checked={theme === "dark"}
    onClick={onToggle}
    className={`theme-switch ${className} ${FOCUS_RING}`}
    aria-label={`Switch to ${nextThemeLabel} theme. Current theme: ${themeLabel}`}
    title={`Theme: ${themeLabel}, switch to ${nextThemeLabel}`}
  >
    <span className="theme-switch-track" aria-hidden="true">
      <span className="theme-switch-icon theme-switch-icon-default"><Tv /></span>
      <span className="theme-switch-icon theme-switch-icon-dark"><Moon /></span>
      <span className="theme-switch-thumb" />
    </span>
    <span className="sr-only">{`Switch to ${nextThemeLabel} theme`}</span>
  </button>
);

const BrandLogo = ({ smallLogoMode, onError, mobile = false }) => {
  const boxClass = mobile
    ? "relative grid h-8 w-8 shrink-0 place-items-center overflow-hidden rounded-lg min-[360px]:h-10 min-[360px]:w-10 sm:h-12 sm:w-12 sm:rounded-xl"
    : "relative h-14 w-14 grid place-items-center overflow-hidden rounded-xl";
  const imgClass = mobile
    ? "h-8 w-8 rounded-lg object-contain drop-shadow-none min-[360px]:h-10 min-[360px]:w-10 sm:h-12 sm:w-12 sm:rounded-xl"
    : "h-14 w-14 rounded-xl object-contain roo-small-logo-glow";
  const size = mobile ? 48 : 56;
  return (
    <div className={boxClass}>
      <img src="/favicon-96x96.png" alt="" className={imgClass} loading="eager" fetchPriority="high" width={size} height={size} />
      {smallLogoMode === "animated" && (
        <picture>
          <source srcSet="/logo-animated-small.avif" type="image/avif" />
          <img
            src="/logo-animated-small-v2.webp"
            alt=""
            className={`absolute inset-0 ${imgClass} transition-opacity duration-500`}
            aria-hidden="true"
            loading="lazy"
            decoding="async"
            onError={onError}
          />
        </picture>
      )}
    </div>
  );
};

export default function Navbar() {
  const location = useLocation();
  const { pending, target } = useRouteSwitch();
  const activeHomeHash = useActiveHomeSection();
  const { goToSection, isOwnSectionArrival } = useSectionNavigation();
  const [open, setOpen] = useState(false);
  const [proofOpen, setProofOpen] = useState(false);
  const [referralsOpen, setReferralsOpen] = useState(false);
  const [theme, setTheme] = useState("dark");
  // Keep initial server/client markup identical, then upgrade to animated mode on mount.
  const [smallLogoMode, setSmallLogoMode] = useState("static");
  const proofDropdownRef = useRef(null);
  const mobileMenuButtonRef = useRef(null);
  const referralsDropdownRef = useRef(null);
  const headerRef = useRef(null);
  const navRowRef = useRef(null);
  const { scrollY } = useScrollRuntime();

  const scrolled = scrollY > 12;
  const bannerHidden = scrollY > 8;
  const isActive = (path) => target.pathname === path;
  const isHomeSectionActive = (...hashes) => isActive("/") && hashes.includes(pending ? target.hash : activeHomeHash);
  const isBenefitsActive = isHomeSectionActive(SECTION_HASHES.benefits);
  const isPlansActive = isActive("/packages") || isHomeSectionActive(SECTION_HASHES.plans);
  const isFaqActive = isActive("/faq") || isHomeSectionActive(SECTION_HASHES.faq, SECTION_HASHES.upgradePath, SECTION_HASHES.trust);
  const isProofActive = isActive("/benchmarks") || isActive("/reviews");
  const isReferralsActive = target.pathname === "/referrals" || target.pathname.startsWith("/referrals/");
  const isDashboardActive = isReferralsActive && !isActive("/referrals/register");
  const isTeamActive = isActive("/meet-the-team");
  const navMenuOpen = open || proofOpen || referralsOpen;

  const handleLogoAnimError = () => setSmallLogoMode("static");
  const closeMenus = useCallback(() => {
    setOpen(false);
    setProofOpen(false);
    setReferralsOpen(false);
  }, []);
  const closeMenusOnLinkClick = (event) => {
    if (event.target.closest("a[href]")) closeMenus();
  };
  const handleSectionLinkClick = (event, hash) => goToSection(event, hash, { minRuntimeMs: 900 });
  const updateHeaderOffset = useCallback(() => {
    document.documentElement.style.setProperty("--section-nav-offset", `${navRowRef.current?.offsetHeight || 96}px`);
  }, []);

  useEffect(() => {
    if (!canAnimateLogo()) return undefined;
    let idleId = null;
    let timeoutId = null;
    const enable = () => setSmallLogoMode("animated");
    const schedule = () => {
      if ("requestIdleCallback" in window) idleId = window.requestIdleCallback(enable, { timeout: 3000 });
      else timeoutId = window.setTimeout(enable, 1000);
    };
    if (document.readyState === "complete") schedule();
    else window.addEventListener("load", schedule, { once: true });
    return () => {
      window.removeEventListener("load", schedule);
      if (idleId !== null) window.cancelIdleCallback?.(idleId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, []);

  useEffect(() => {
    setTheme(applyTheme(readTheme(), { persist: false }));
    const handleThemeChange = (event) => {
      const next = event?.detail?.theme;
      setTheme(next ? normalizeTheme(next) : applyTheme(readTheme(), { persist: false }));
    };
    const handleStorage = (event) => {
      if (event.key === THEME_STORAGE_KEY) setTheme(applyTheme(readTheme(), { persist: false }));
    };
    window.addEventListener("roo:theme-change", handleThemeChange);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("roo:theme-change", handleThemeChange);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  useEffect(() => {
    updateHeaderOffset();
    if (typeof ResizeObserver === "undefined" || !headerRef.current) {
      window.addEventListener("resize", updateHeaderOffset);
      return () => window.removeEventListener("resize", updateHeaderOffset);
    }
    const observer = new ResizeObserver(updateHeaderOffset);
    observer.observe(headerRef.current);
    return () => observer.disconnect();
  }, [updateHeaderOffset]);

  useEffect(() => {
    if (!isOwnSectionArrival(target)) closeMenus();
  }, [closeMenus, isOwnSectionArrival, target.key]);

  useEffect(() => onMediaChange(window.matchMedia(DESKTOP_NAV_QUERY), closeMenus), [closeMenus]);

  useEffect(() => {
    if (!open) return undefined;
    const handleEscape = (event) => {
      if (event.key !== "Escape" || window.matchMedia(DESKTOP_NAV_QUERY).matches) return;
      event.preventDefault();
      closeMenus();
      mobileMenuButtonRef.current?.focus();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [closeMenus, open]);

  useEffect(() => {
    if ((!proofOpen && !referralsOpen) || !window.matchMedia(DESKTOP_NAV_QUERY).matches) return undefined;
    const handleClickOutside = (event) => {
      if (proofOpen && proofDropdownRef.current && !proofDropdownRef.current.contains(event.target)) setProofOpen(false);
      if (referralsOpen && referralsDropdownRef.current && !referralsDropdownRef.current.contains(event.target)) setReferralsOpen(false);
    };
    const handleKeyDown = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (proofOpen) {
        setProofOpen(false);
        proofDropdownRef.current?.querySelector("button")?.focus();
      }
      if (referralsOpen) {
        setReferralsOpen(false);
        referralsDropdownRef.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [proofOpen, referralsOpen]);

  const nextTheme = theme === "dark" ? "default" : "dark";
  const themeLabel = THEME_LABELS[theme] || THEME_LABELS.default;
  const nextThemeLabel = THEME_LABELS[nextTheme];
  const handleThemeToggle = () => setTheme(applyTheme(nextTheme));

  const toggleProof = () => setProofOpen((v) => { const next = !v; if (next) setReferralsOpen(false); return next; });
  const toggleReferrals = () => setReferralsOpen((v) => { const next = !v; if (next) setProofOpen(false); return next; });

  const dropdowns = [
    {
      key: "proof",
      label: "Proof",
      open: proofOpen,
      active: isProofActive,
      ref: proofDropdownRef,
      onBlur: () => setProofOpen(false),
      onToggle: toggleProof,
      desktopId: "desktop-proof-menu",
      mobileId: "mobile-proof-menu",
      mobileOpenHeight: "max-h-40 opacity-100",
      items: [
        { to: "/benchmarks", label: "Benchmarks", active: isActive("/benchmarks") },
        { to: "/reviews", label: "Reviews", active: isActive("/reviews") },
      ],
    },
    {
      key: "referrals",
      label: "Referrals",
      open: referralsOpen,
      active: isReferralsActive,
      ref: referralsDropdownRef,
      onBlur: () => setReferralsOpen(false),
      onToggle: toggleReferrals,
      desktopId: "desktop-referrals-menu",
      mobileId: "mobile-referrals-menu",
      mobileOpenHeight: "max-h-32 opacity-100",
      items: [
        { to: "/referrals/register", label: "Sign Up", active: isActive("/referrals/register") },
        { to: "/referrals/login", label: "Dashboard", active: isDashboardActive },
      ],
    },
  ];

  const [proofMenu, referralsMenu] = dropdowns;

  const renderDesktopDropdown = (menu) => (
    <div
      className="relative"
      ref={menu.ref}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) menu.onBlur(); }}
    >
      <button
        type="button"
        onClick={menu.onToggle}
        className={`${LINK_BASE} ${menu.active ? LINK_ACTIVE : LINK_IDLE} inline-flex items-center gap-1`}
        aria-expanded={menu.open}
        aria-controls={menu.desktopId}
      >
        {menu.label}
        <NavChevron open={menu.open} className="opacity-70 transition-transform duration-200" />
      </button>
      <div
        id={menu.desktopId}
        hidden={!menu.open}
        className="glass-premium glass-menu-surface absolute right-0 top-full z-[80] mt-2 w-44 overflow-hidden rounded-2xl transition-all duration-200"
      >
        {menu.items.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            aria-current={item.active ? "page" : undefined}
            className={`block px-4 py-3 text-sm transition ${item.active ? MENU_ITEM_ACTIVE : MENU_ITEM_IDLE}`}
          >
            {item.label}
          </Link>
        ))}
      </div>
    </div>
  );

  const renderMobileAccordion = (menu) => (
    <>
      <button
        type="button"
        onClick={menu.onToggle}
        className={`${MOBILE_LINK_BASE} flex w-full items-center justify-between ${menu.active ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
        aria-expanded={menu.open}
        aria-controls={menu.mobileId}
      >
        {menu.label}
        <NavChevron open={menu.open} className="transition" />
      </button>
      <div
        id={menu.mobileId}
        inert={!menu.open}
        aria-hidden={!menu.open}
        className={`flex flex-col bg-[color:var(--color-surface-veil)] overflow-hidden transition-all duration-300 ${
          menu.open ? menu.mobileOpenHeight : "max-h-0 opacity-0 pointer-events-none"
        }`}
      >
        {menu.items.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            aria-current={item.active ? "page" : undefined}
            className={`${MOBILE_SUB_BASE} ${item.active ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
          >
            {item.label}
          </Link>
        ))}
      </div>
    </>
  );

  return (
    <header
      ref={headerRef}
      onClick={closeMenusOnLinkClick}
      className={`${HEADER_BASE} ${
        scrolled ? "border-[color:var(--navbar-border-scrolled)] shadow-[var(--shadow-navbar-scrolled)]" : "border-[color:var(--navbar-border-rest)]"
      } ${navMenuOpen ? "nav-menu-open" : ""}`}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.14] z-0"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--navbar-grid-line) 1px, transparent 1px), linear-gradient(to bottom, var(--navbar-grid-line) 1px, transparent 1px)",
          backgroundSize: "80px 80px",
        }}
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-[color:var(--color-accent-soft)] to-transparent z-0" />
      <div className="relative z-10 hidden shrink-0 md:block">
        <DiscordGuideBanner hidden={bannerHidden} />
      </div>

      <div className="relative z-10 mx-auto flex min-h-0 w-full max-w-7xl flex-col overflow-visible px-4 sm:px-6">
        <div ref={navRowRef} data-nav-row className="flex h-20 shrink-0 items-center overflow-visible sm:h-24">
          <div className="hidden min-w-0 flex-1 items-center gap-4 md:flex">
            {location.pathname !== "/" ? <BackButton /> : null}
            <Link to="/" className="flex min-w-0 items-center gap-3 select-none">
              <BrandLogo smallLogoMode={smallLogoMode} onError={handleLogoAnimError} />
              <div className="block leading-tight min-w-0">
                <div className="text-ink font-semibold tracking-wide text-sm sm:text-lg truncate">Roo Industries</div>
                <div className="text-[13px] text-ink-secondary whitespace-nowrap truncate">Precision Performance Engineering</div>
              </div>
            </Link>
          </div>

          <div className="ml-0 flex w-full min-w-0 items-center gap-2 md:ml-auto md:w-auto md:justify-end md:gap-3">
            <Link to="/" className="flex min-w-0 flex-1 items-center gap-1.5 select-none md:hidden min-[360px]:gap-2">
              <BrandLogo smallLogoMode={smallLogoMode} onError={handleLogoAnimError} mobile />
              <div className="min-w-0 leading-tight">
                <div className="truncate text-sm font-semibold tracking-wide text-ink sm:text-base">Roo Industries</div>
                <div className="whitespace-nowrap text-[8px] leading-tight text-ink-secondary min-[340px]:text-[8.6px] min-[360px]:text-[9.2px] min-[375px]:text-[10px] sm:text-[13px]">
                  Precision Performance Engineering
                </div>
              </div>
            </Link>

            <div className="ml-auto flex shrink-0 items-center gap-1 min-[360px]:gap-2 sm:gap-3">
              <nav className="hidden lg:flex items-center gap-1">
                <a
                  href={buildHomeSectionHref(SECTION_HASHES.benefits)}
                  data-nav-surface="desktop"
                  data-nav-target="benefits"
                  aria-current={isBenefitsActive ? "location" : undefined}
                  onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.benefits)}
                  className={`${LINK_BASE} ${isBenefitsActive ? LINK_ACTIVE : LINK_IDLE}`}
                >
                  Benefits
                </a>
                {renderDesktopDropdown(proofMenu)}
                <a
                  href={buildHomeSectionHref(SECTION_HASHES.faq)}
                  data-nav-surface="desktop"
                  data-nav-target="faq"
                  aria-current={isFaqActive ? "location" : undefined}
                  onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.faq)}
                  className={`${LINK_BASE} ${isFaqActive ? LINK_ACTIVE : LINK_IDLE}`}
                >
                  FAQ
                </a>
                {renderDesktopDropdown(referralsMenu)}
              </nav>

              <a
                href="/#packages"
                data-nav-surface="bar"
                data-nav-target="plans"
                aria-current={isActive("/packages") ? "page" : isPlansActive ? "location" : undefined}
                onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.plans)}
                className="nav-cta inline-flex items-center gap-2 px-2 py-1.5 text-[11px] min-[360px]:px-2.5 min-[360px]:text-xs sm:px-5 sm:py-3 sm:text-base font-semibold whitespace-nowrap rounded-full text-white transition"
              >
                Packages
              </a>

              <button
                ref={mobileMenuButtonRef}
                type="button"
                onClick={() =>
                  setOpen((v) => {
                    const next = !v;
                    if (!next) {
                      setProofOpen(false);
                      setReferralsOpen(false);
                    }
                    return next;
                  })
                }
                className="lg:hidden h-9 w-9 min-[360px]:h-10 min-[360px]:w-10 sm:h-12 sm:w-12 grid place-items-center rounded-full text-ink-secondary hover:text-[color:var(--color-link-hover)] border border-line-soft hover:border-line-accent bg-[color:var(--color-surface-hover)] hover:bg-[color:var(--color-surface-hover-accent)] transition"
                aria-label="Open menu"
                aria-expanded={open}
                aria-controls="mobile-site-menu"
              >
                <div className="space-y-1.5">
                  <div className="h-[2px] w-5 bg-current min-[360px]:w-6" />
                  <div className="h-[2px] w-5 bg-current opacity-80 min-[360px]:w-6" />
                  <div className="h-[2px] w-5 bg-current opacity-60 min-[360px]:w-6" />
                </div>
              </button>

              {/* CRT selects Roo Blue; moon selects Blackout. Keep the switch clear of the primary buttons. */}
              <ThemeSwitch
                theme={theme}
                themeLabel={themeLabel}
                nextThemeLabel={nextThemeLabel}
                onToggle={handleThemeToggle}
                className="hidden shrink-0 md:inline-flex md:ml-3"
              />
            </div>
          </div>
        </div>

        <div
          id="mobile-site-menu"
          inert={!open}
          className={`min-h-0 lg:hidden transition-all duration-300 ease-out ${
            open
              ? "pb-4 max-h-[680px] overflow-y-auto overscroll-contain opacity-100 translate-y-0"
              : "max-h-0 overflow-hidden opacity-0 -translate-y-2 pointer-events-none"
          }`}
          aria-hidden={!open}
        >
          <div className="glass-premium glass-menu-surface mt-2 transition-all duration-300">
            <div className="flex flex-col">
              <div className="flex items-center justify-between border-b border-line-soft px-5 py-4 md:hidden">
                <span className="text-base font-medium text-ink-secondary">Theme</span>
                <ThemeSwitch
                  theme={theme}
                  themeLabel={themeLabel}
                  nextThemeLabel={nextThemeLabel}
                  onToggle={handleThemeToggle}
                  className="inline-flex"
                />
              </div>
              <a
                href={buildHomeSectionHref(SECTION_HASHES.benefits)}
                aria-current={isBenefitsActive ? "location" : undefined}
                data-nav-surface="mobile"
                data-nav-target="benefits"
                onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.benefits)}
                className={`${MOBILE_LINK_BASE} ${isBenefitsActive ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
              >
                Benefits
              </a>
              {renderMobileAccordion(proofMenu)}
              <a
                href={buildHomeSectionHref(SECTION_HASHES.faq)}
                aria-current={isFaqActive ? "location" : undefined}
                data-nav-surface="mobile"
                data-nav-target="faq"
                onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.faq)}
                className={`${MOBILE_LINK_BASE} ${isFaqActive ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
              >
                FAQ
              </a>
              {renderMobileAccordion(referralsMenu)}
              <Link
                to="/meet-the-team"
                aria-current={isTeamActive ? "page" : undefined}
                className={`${MOBILE_LINK_BASE} ${isTeamActive ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
              >
                Meet the Team
              </Link>
              <a
                href="https://discord.com/invite/qs5HKNyazD"
                target="_blank"
                rel="noopener noreferrer"
                className={`${MOBILE_LINK_BASE} ${MOBILE_LINK_IDLE} inline-flex items-center gap-2`}
              >
                Discord
              </a>
              <a
                href={buildHomeSectionHref(SECTION_HASHES.plans)}
                data-nav-surface="mobile"
                data-nav-target="plans"
                aria-current={isActive("/packages") ? "page" : isPlansActive ? "location" : undefined}
                onClick={(event) => handleSectionLinkClick(event, SECTION_HASHES.plans)}
                className={`${MOBILE_LINK_BASE} ${isPlansActive ? MOBILE_LINK_ACTIVE : MOBILE_LINK_IDLE}`}
              >
                Packages
              </a>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}
