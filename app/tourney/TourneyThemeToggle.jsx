"use client";

import { Moon, Tv } from "lucide-react";
import { useSiteTheme } from "../../src/lib/siteTheme";

export default function TourneyThemeToggle() {
  const { theme, themeLabel, nextThemeLabel, toggleTheme } = useSiteTheme();

  return (
    <button
      type="button"
      role="switch"
      aria-checked={theme === "dark"}
      onClick={toggleTheme}
      className="theme-switch tourney-theme-switch"
      aria-label={`Switch to ${nextThemeLabel} theme. Current theme: ${themeLabel}`}
      title={`Theme: ${themeLabel} - switch to ${nextThemeLabel}`}
    >
      <span className="theme-switch-track" aria-hidden="true">
        <span className="theme-switch-icon theme-switch-icon-default">
          <Tv />
        </span>
        <span className="theme-switch-icon theme-switch-icon-dark">
          <Moon />
        </span>
        <span className="theme-switch-thumb" />
      </span>
      <span className="tourney-sr-only">{`Switch to ${nextThemeLabel} theme`}</span>
    </button>
  );
}
