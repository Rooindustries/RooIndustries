export const CONSENT_KEY = "roo-consent";
export const CONSENT_EVENT = "roo-consent-change";
export const CONSENT_RESET_EVENT = "roo-consent-reset";
const DECLINED_KEY = "roo-consent-declined";

export const declinedSince = () => {
  const now = Date.now();
  try {
    const at = Number(localStorage.getItem(DECLINED_KEY)) || 0;
    if (at > now) localStorage.setItem(DECLINED_KEY, String(now));
    return Math.min(at, now);
  } catch {
    return 0;
  }
};

export const recordOffChoice = (value) => {
  try {
    localStorage.setItem(DECLINED_KEY, Date.now());
  } catch {}
  try {
    sessionStorage.setItem(CONSENT_KEY, value);
    return true;
  } catch {
    try {
      if (value === "denied") {
        localStorage.setItem(CONSENT_KEY, value);
      } else {
        localStorage.removeItem(CONSENT_KEY);
      }
    } catch {}
    return false;
  }
};

export const followChoices = (callback) => {
  for (const name of [CONSENT_EVENT, CONSENT_RESET_EVENT, "storage"]) {
    window.addEventListener(name, (event) => {
      if ((event.key ?? CONSENT_KEY) !== CONSENT_KEY) return;
      callback((event.newValue ?? event.detail) !== "granted");
    });
  }
  window.addEventListener("pageshow", (event) => event.persisted && callback());
};
