import { CONSENT_EVENT, CONSENT_KEY, CONSENT_RESET_EVENT } from "./consentSignals";
import { CHOICES, keepUnsaved, readConsent } from "./consentChoice";
import { choiceInFlight, ensureAttributionSync, runConsentTransition } from "./attributionConsentLock";

export { readConsent };

let followingOtherTabs = false;

const tabChoice = () => {
  try {
    return window.sessionStorage.getItem(CONSENT_KEY);
  } catch {
    return null;
  }
};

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

const followOtherTab = (event) => {
  if (event.key !== CONSENT_KEY && event.key !== null) return;
  if (!choiceInFlight()) {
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
  const kept = tabChoice();
  if (kept === "denied" || kept === "unset") runConsentTransition(kept, announce);
};

export const writeConsent = (value) => {
  if (!CHOICES.has(value) || typeof window === "undefined") return;
  return runConsentTransition(value, announce);
};

export const resetConsent = () => {
  if (typeof window === "undefined") return;
  return runConsentTransition("unset", announce);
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
