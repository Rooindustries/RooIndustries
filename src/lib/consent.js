import { CONSENT_EVENT, CONSENT_KEY, CONSENT_RESET_EVENT, DECLINED_KEY } from "./consentSignals";
import { CHOICES, keepUnsaved, readConsent } from "./consentChoice";
import { choiceInFlight, ensureAttributionSync, readTabChoice, runConsentTransition } from "./attributionConsentLock";

export { readConsent };

let followingOtherTabs = false;

const forgetChoice = (storage) => {
  try {
    window[storage].removeItem(CONSENT_KEY);
  } catch {}
};

const announce = (value) => {
  window.dispatchEvent(
    CHOICES.has(value)
      ? new CustomEvent(CONSENT_EVENT, { detail: value })
      : new CustomEvent(CONSENT_RESET_EVENT),
  );
};

const applyTabChoice = () => {
  const kept = readTabChoice();
  if (kept === "denied" || kept === "unset") runConsentTransition(kept, announce, true);
};

const followOtherTab = (event) => {
  if (event.key !== CONSENT_KEY && event.key !== null) return;
  if (event.storageArea === window.sessionStorage) {
    applyTabChoice();
  } else if (!choiceInFlight()) {
    keepUnsaved("");
    forgetChoice("sessionStorage");
  }
  announce(readConsent());
};

const followOtherTabs = () => {
  if (followingOtherTabs) return;
  followingOtherTabs = true;
  window.addEventListener("storage", followOtherTab);
  ensureAttributionSync();
  applyTabChoice();
};

const recordDecline = () => {
  let inTab = true;
  try {
    window.sessionStorage.setItem(CONSENT_KEY, "denied");
  } catch {
    inTab = false;
    try {
      window.localStorage.setItem(CONSENT_KEY, "denied");
      window.localStorage.setItem(DECLINED_KEY, Date.now());
    } catch {}
  }
  keepUnsaved("denied");
  return inTab;
};

export const writeConsent = (value) => {
  if (!CHOICES.has(value) || typeof window === "undefined") return;
  return runConsentTransition(value, announce, value === "denied" && recordDecline());
};

export const resetConsent = (inTab) => {
  if (typeof window === "undefined") return;
  return runConsentTransition("unset", announce, inTab);
};

export const onConsentChange = (callback) => {
  if (typeof window === "undefined") return () => {};
  followOtherTabs();
  const listener = (event) => callback(event.detail);
  window.addEventListener(CONSENT_EVENT, listener);
  return () => window.removeEventListener(CONSENT_EVENT, listener);
};

export const onConsentReset = (callback) => {
  if (typeof window === "undefined") return () => {};
  followOtherTabs();
  window.addEventListener(CONSENT_RESET_EVENT, callback);
  return () => window.removeEventListener(CONSENT_RESET_EVENT, callback);
};
