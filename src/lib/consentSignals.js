export const CONSENT_KEY = "roo-consent";
export const CONSENT_EVENT = "roo-consent-change";
export const CONSENT_RESET_EVENT = "roo-consent-reset";
const DECLINED_KEY = "roo-consent-declined";

const offStamp = () => {
  try {
    return localStorage.getItem(DECLINED_KEY);
  } catch {
    return null;
  }
};

export const declinedSince = () => Math.abs(offStamp()) || 0;

export const offPending = () => offStamp() % 1 > 0;

export const settleOffChoice = () => {
  try {
    if (offStamp() > 0) localStorage.setItem(DECLINED_KEY, -offStamp());
  } catch {}
};

export const recordOffChoice = (value) => {
  try {
    localStorage.setItem(DECLINED_KEY, Math.max(Date.now(), Math.ceil(declinedSince())) + 0.5);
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
