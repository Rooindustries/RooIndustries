import { useEffect, useState } from "react";
import { writeBrowserStorage } from "./browserStorage";

// Two themes only: "dark" (Blackout Gold, the site default) and "default"
// (Roo Blue). There is no light mode. Legacy stored values normalize to dark.
const THEME_STORAGE_KEY = "roo-theme";
const THEME_LABELS = { default: "Roo Blue", dark: "Blackout Gold" };
const normalizeTheme = (value) => (value === "default" ? "default" : "dark");

const applyTheme = (theme, { persist = true } = {}) => {
  const normalized = normalizeTheme(theme);
  document.documentElement.dataset.theme = normalized;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute("content", normalized === "dark" ? "#070707" : "#000040");
  if (persist) {
    writeBrowserStorage("localStorage", THEME_STORAGE_KEY, normalized);
    window.dispatchEvent(new CustomEvent("roo:theme-change", { detail: { theme: normalized } }));
  }
  return normalized;
};

const readTheme = () => {
  try {
    return normalizeTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return normalizeTheme(document.documentElement.dataset.theme);
  }
};

export const useSiteTheme = () => {
  const [theme, setTheme] = useState("dark");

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

  const nextTheme = theme === "dark" ? "default" : "dark";
  return {
    theme,
    themeLabel: THEME_LABELS[theme],
    nextThemeLabel: THEME_LABELS[nextTheme],
    toggleTheme: () => {
      const current = normalizeTheme(document.documentElement.dataset.theme || readTheme());
      setTheme(applyTheme(current === "dark" ? "default" : "dark"));
    },
  };
};
