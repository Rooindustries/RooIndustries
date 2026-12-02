let shown = new AbortController();
const locksQueried = typeof window === "undefined" ? undefined : navigator.locks?.query().catch(() => {});
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) shown.abort();
  });
  window.addEventListener("pageshow", () => {
    if (shown.signal.aborted) shown = new AbortController();
  });
}

export const pageHidden = new DOMException("The page was hidden.", "AbortError");

export const pageFrozen = () => shown.signal.aborted;

export const requestLockWhileShown = async (name, callback) => {
  const { signal } = shown;
  let stopWaiting;
  if (!signal.aborted) await Promise.race([locksQueried, new Promise((resolve) => signal.addEventListener("abort", (stopWaiting = resolve), { once: true }))]);
  signal.removeEventListener("abort", stopWaiting);
  if (signal.aborted) throw pageHidden;
  try {
    return await navigator.locks.request(name, { signal }, callback);
  } catch (error) {
    throw signal.aborted ? pageHidden : error;
  }
};

export const whenShown = () =>
  shown.signal.aborted ? new Promise((resolve) => window.addEventListener("pageshow", resolve, { once: true })) : Promise.resolve();

export const runWhileShown = async (task) => {
  try {
    return await task();
  } catch (error) {
    if (error !== pageHidden) throw error;
    await whenShown();
    return runWhileShown(task);
  }
};
