import React, { useEffect, useState } from "react";
import { FaDiscord } from "react-icons/fa";
import { reportRequestError } from "../lib/clientRequest";
import { getPublicContent } from "../lib/publicContentClient";
import { usePublicContent } from "../next/PublicContentContext";

const DEFAULT_LINK = "https://discord.com/invite/qs5HKNyazD";

export default function DiscordGuideBanner({ hidden = false }) {
  const serverLink = usePublicContent().discordBanner?.link || "";
  const [link, setLink] = useState(serverLink || DEFAULT_LINK);

  useEffect(() => {
    let mounted = true;
    getPublicContent("discord-banner")
      .then((data) => {
        if (mounted && data?.link) setLink(data.link);
      })
      .catch(reportRequestError);
    return () => {
      mounted = false;
    };
  }, [serverLink]);

  return (
    <div
      className={`ri-discord-guide-banner w-full overflow-hidden bg-glass backdrop-blur-md shadow-[inset_0_-1px_0_var(--color-border-accent)] transition-all duration-500 ease-in-out ${
        hidden
          ? "max-h-0 opacity-0 -translate-y-2 border-transparent"
          : "max-h-24 opacity-100 translate-y-0 border-b border-transparent"
      }`}
      aria-hidden={hidden ? "true" : undefined}
    >
      <a
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        className={`ri-discord-guide-link group flex w-full items-center justify-center gap-2 px-4 py-2.5 sm:py-3 text-sm sm:text-base font-semibold text-info-text transition hover:bg-surface-hover-accent hover:text-[color:var(--color-link-hover)] ${
          hidden ? "pointer-events-none" : "pointer-events-auto"
        }`}
        tabIndex={hidden ? -1 : 0}
      >
        <FaDiscord className="text-base sm:text-lg" aria-hidden="true" />
        <span className="hidden sm:inline">
          Free FPS tuning guide in Discord
        </span>
        <span className="sm:hidden">
          Free guide in Discord
        </span>
      </a>
    </div>
  );
}
