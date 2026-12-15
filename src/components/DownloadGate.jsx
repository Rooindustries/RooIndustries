import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { requestDeadline } from "../lib/clientRequest";

const titleFromSlug = (slug) =>
  String(slug || "")
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

const formatBytes = (bytes) => {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)} GB`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)} MB`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
};

const formatSpeed = (bytesPerSecond) =>
  `${(Math.max(0, Number(bytesPerSecond) || 0) / 1_000_000).toFixed(1)} MB/s`;

const formatEta = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "Calculating...";
  const total = Math.ceil(seconds);
  if (total < 60) return `${total}s left`;
  return `${Math.floor(total / 60)}m ${total % 60}s left`;
};

const createTimedSignal = (controllerSignal, timeoutMs) => {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return {
      signal: AbortSignal.any([controllerSignal, requestDeadline(timeoutMs)]),
      cleanup: () => {},
    };
  }
  const combined = new AbortController();
  const abort = () => combined.abort();
  if (controllerSignal.aborted) {
    combined.abort();
    return { signal: combined.signal, cleanup: () => {} };
  }
  controllerSignal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: combined.signal,
    cleanup: () => {
      clearTimeout(timer);
      controllerSignal.removeEventListener("abort", abort);
    },
  };
};

const isHandoffExpired = (handoff) => {
  if (!handoff?.url) return true;
  try {
    const parsed = new URL(handoff.url);
    const rawExp = parsed.searchParams.get("exp") || parsed.searchParams.get("Expires");
    if (!rawExp || !/^\d{1,12}$/.test(rawExp)) return false;
    return Date.now() >= (Number(rawExp) - 60) * 1000;
  } catch {
    return true;
  }
};

export default function DownloadGate() {
  const { slug } = useParams();
  const [orderId, setOrderId] = useState("");
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [turboSupported, setTurboSupported] = useState(false);
  const [turboActive, setTurboActive] = useState(false);
  const [pickingFile, setPickingFile] = useState(false);
  const [turboProgress, setTurboProgress] = useState(null);
  const [pendingTurbo, setPendingTurbo] = useState(null);
  const abortRef = useRef(null);
  const requestAbortRef = useRef(null);
  const generationRef = useRef(0);
  const busy = loading || pickingFile || turboActive;

  const invalidatePending = () => {
    generationRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    if (pendingTurbo) {
      setPendingTurbo(null);
      setSuccess("");
    }
  };

  useEffect(() => {
    setTurboSupported(
      typeof window !== "undefined" && typeof window.showSaveFilePicker === "function",
    );
    return () => {
      generationRef.current += 1;
      requestAbortRef.current?.abort();
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    invalidatePending();
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setPickingFile(false);
    setTurboActive(false);
    setTurboProgress(null);
    setError("");
    setSuccess("");
  }, [slug]);

  const downloadTitle = useMemo(() => {
    const label = titleFromSlug(slug);
    return label ? `${label} Download` : "Customer Download";
  }, [slug]);

  const validateOrder = async (requestSignal) => {
    const trimmedOrderId = orderId.trim();
    const trimmedEmail = email.trim();

    if (!trimmedOrderId) {
      setError("Please enter the Order ID from your confirmation email.");
      return null;
    }

    if (!trimmedEmail) {
      setError("Please enter the email used on the booking.");
      return null;
    }

    const timed = createTimedSignal(requestSignal, 15000);
    try {
      const response = await fetch("/api/downloads/validate", {
        method: "POST",
        signal: timed.signal,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug,
          orderId: trimmedOrderId,
          email: trimmedEmail,
        }),
      });
      const data = await response.json();

      if (!response.ok || !data.ok || !data.downloadUrl) {
        setError(
          data?.error ||
            "Could not verify this order. Check the Order ID and booking email."
        );
        return null;
      }
      return data;
    } finally {
      timed.cleanup();
    }
  };

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    invalidatePending();
    const gen = generationRef.current;
    const reqController = new AbortController();
    requestAbortRef.current = reqController;
    setError("");
    setSuccess("");

    setLoading(true);
    try {
      const data = await validateOrder(reqController.signal);
      if (generationRef.current !== gen || !data) return;

      setSuccess("Verified. Your download is starting.");
      window.location.assign(data.downloadUrl);
    } catch (err) {
      if (generationRef.current !== gen || reqController.signal.aborted) return;
      console.error("Download validation failed:", err);
      setError("Something went wrong while verifying this order. Try again.");
    } finally {
      if (requestAbortRef.current === reqController) requestAbortRef.current = null;
      if (generationRef.current === gen) setLoading(false);
    }
  }

  const startTurboTransfer = async (handoff, gen) => {
    if (generationRef.current !== gen) return;
    setError("");
    setSuccess("");
    setPickingFile(true);
    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName: handoff.fileName || "utilities.zip",
        types: [
          {
            description: "ZIP Archive",
            accept: { "application/zip": [".zip"] },
          },
        ],
      });
    } catch (pickerError) {
      if (generationRef.current !== gen) return;
      if (pickerError?.name === "AbortError") {
        setPendingTurbo(null);
        setSuccess("Download canceled.");
        return;
      }
      if (pickerError?.name === "SecurityError") {
        setPendingTurbo(handoff);
        setSuccess("Verified. Click below to choose where to save the file.");
        return;
      }
      setPendingTurbo(null);
      setSuccess("Starting standard browser download.");
      window.location.assign(handoff.url);
      return;
    } finally {
      if (generationRef.current === gen) setPickingFile(false);
    }

    if (generationRef.current !== gen) return;
    setPendingTurbo(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setTurboActive(true);
    setTurboProgress({
      transferredBytes: 0,
      totalBytes: handoff.sizeBytes || 0,
      percent: 0,
      bytesPerSecond: 0,
      etaSeconds: null,
      phase: "downloading",
    });

    try {
      const { runTurboDownload } = await import("../lib/turboDownload");
      if (generationRef.current !== gen) return;
      const result = await runTurboDownload({
        url: handoff.url,
        fileHandle,
        expectedSizeBytes: handoff.sizeBytes || 0,
        expectedEtag: handoff.etag || "",
        signal: controller.signal,
        onProgress: (progress) => {
          if (generationRef.current === gen) setTurboProgress(progress);
        },
      });
      if (generationRef.current !== gen) return;
      setSuccess(
        `Download complete (${formatBytes(result.totalBytes)} saved at ${formatSpeed(result.averageBytesPerSecond)} average).`
      );
    } catch (downloadError) {
      if (generationRef.current !== gen) return;
      if (downloadError?.code === "TURBO_ABORTED") {
        setSuccess("Download canceled.");
      } else if (downloadError?.code === "TURBO_FALLBACK_REQUIRED") {
        setSuccess("Switching to standard browser download.");
        window.location.assign(handoff.url);
      } else {
        setError(
          downloadError?.message ||
            "Turbo download failed. You can retry or use Verify and Download."
        );
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (generationRef.current === gen) setTurboActive(false);
    }
  };

  async function handleTurboClick() {
    if (busy) return;
    if (pendingTurbo && !isHandoffExpired(pendingTurbo)) {
      const handoff = pendingTurbo;
      await startTurboTransfer(handoff, generationRef.current);
      return;
    }
    invalidatePending();
    const gen = generationRef.current;
    const reqController = new AbortController();
    requestAbortRef.current = reqController;
    setError("");
    setSuccess("");
    setTurboProgress(null);

    setLoading(true);
    try {
      const turboModule = import("../lib/turboDownload").catch(() => null);
      const data = await validateOrder(reqController.signal);
      if (generationRef.current !== gen || !data) return;
      await turboModule;
      if (generationRef.current !== gen) return;

      const fileTimed = createTimedSignal(reqController.signal, 20000);
      let handoff;
      try {
        const fileResponse = await fetch(data.downloadUrl, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          signal: fileTimed.signal,
          headers: {
            Accept: "application/json",
            "X-Roo-Download-Mode": "turbo",
          },
        });
        if (generationRef.current !== gen) return;

        if (fileResponse.status === 409) {
          setSuccess("Verified. Your download is starting.");
          window.location.assign(data.downloadUrl);
          return;
        }

        if (!fileResponse.ok) {
          const contentType = fileResponse.headers.get("content-type") || "";
          const message = contentType.includes("application/json")
            ? (await fileResponse.json())?.error
            : await fileResponse.text();
          if (generationRef.current !== gen) return;
          setError(message || "Download file is not available.");
          return;
        }

        handoff = await fileResponse.json();
      } finally {
        fileTimed.cleanup();
      }
      if (generationRef.current !== gen) return;
      if (!handoff?.ok || !handoff?.url) {
        setError("Download file is not available.");
        return;
      }

      setLoading(false);
      await startTurboTransfer(handoff, gen);
    } catch (err) {
      if (generationRef.current !== gen || reqController.signal.aborted) return;
      console.error("Turbo download failed:", err);
      setError("Something went wrong while starting Turbo Download. Try again.");
    } finally {
      if (requestAbortRef.current === reqController) requestAbortRef.current = null;
      if (generationRef.current === gen) setLoading(false);
    }
  }

  function handleCancelTurbo() {
    abortRef.current?.abort();
  }

  return (
    <section className="relative z-10 pt-32 pb-24 px-6 max-w-3xl mx-auto text-ink">
      <h1 className="section-title text-center">
        {downloadTitle}
      </h1>
      <p className="section-lede text-center">
        Enter the Order ID and booking email from your Roo Industries
        confirmation email to start the download.
      </p>

      <form
        onSubmit={handleSubmit}
        className="mt-8 rounded-2xl border border-line-input bg-surface-card shadow-[var(--shadow-card-glow-info)] backdrop-blur-md p-6 sm:p-7"
      >
        <div className="mb-4">
          <label className="block text-sm font-semibold mb-2" htmlFor="email">
            Booking email
          </label>
          <input
            id="email"
            value={email}
            onChange={(event) => {
              invalidatePending();
              setLoading(false);
              setEmail(event.target.value);
            }}
            placeholder="Email used on the booking"
            className="w-full bg-surface-input border border-line-input rounded-md px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info-text focus-visible:ring-offset-2 focus-visible:ring-offset-surface-card"
            type="email"
            autoComplete="email"
            disabled={turboActive || pickingFile}
          />
        </div>

        <div className="mb-5">
          <label className="block text-sm font-semibold mb-2" htmlFor="orderId">
            Order ID
          </label>
          <input
            id="orderId"
            value={orderId}
            onChange={(event) => {
              invalidatePending();
              setLoading(false);
              setOrderId(event.target.value);
            }}
            placeholder="Paste the Order ID from your confirmation email"
            className="w-full bg-surface-input border border-line-input rounded-md px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info-text focus-visible:ring-offset-2 focus-visible:ring-offset-surface-card"
            autoComplete="off"
            disabled={turboActive || pickingFile}
          />
        </div>

        {error && (
          <>
            <p role="alert" className="mb-3 text-sm text-danger-text bg-danger-soft border border-danger-border rounded-md px-3 py-2">
              {error}
            </p>
            <p className="mb-4 text-sm text-ink-secondary">
              Your order ID is in your booking confirmation email. Can't find it?{" "}
              <Link to="/contact" className="inline-flex min-h-11 items-center text-accent underline underline-offset-4">Contact us</Link>
            </p>
          </>
        )}

        {success && (
          <p role="status" aria-live="polite" className="mb-4 text-sm text-success-text bg-success-soft border border-success-border rounded-md px-3 py-2">
            {success}
          </p>
        )}

        {turboActive && turboProgress && (
          <div className="mb-4 rounded-xl border border-line-input bg-surface-input p-4">
            <div className="flex items-center justify-between gap-3 text-xs font-semibold mb-2">
              <span>
                {formatBytes(turboProgress.transferredBytes)}
                {turboProgress.totalBytes > 0
                  ? ` / ${formatBytes(turboProgress.totalBytes)}`
                  : ""}
              </span>
              <span>
                {formatSpeed(turboProgress.bytesPerSecond)} · {formatEta(turboProgress.etaSeconds)}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="Turbo download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(turboProgress.percent)}
              className="h-2.5 w-full overflow-hidden rounded-full bg-surface-card border border-line-input"
            >
              <div
                className="h-full bg-accent transition-[width] duration-150"
                style={{ width: `${Math.min(100, Math.max(0, turboProgress.percent))}%` }}
              />
            </div>
            <div className="mt-3 flex items-center justify-between text-xs text-ink-secondary">
              <span>
                {turboProgress.phase === "saving"
                  ? "100.0% · Saving file to disk..."
                  : `${turboProgress.percent.toFixed(1)}% · Multi-stream direct to disk`}
              </span>
              {turboProgress.phase === "saving" ? (
                <span className="px-3 py-1.5 font-semibold text-ink-secondary">Saving...</span>
              ) : (
                <button
                  type="button"
                  onClick={handleCancelTurbo}
                  className="px-3 py-1.5 rounded-md border border-danger-border text-danger-text hover:bg-danger-soft font-semibold"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        )}

        <button
          type="submit"
          disabled={busy}
          className="glow-button w-full px-4 py-3 rounded-md font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60 text-sm"
        >
          {loading ? "Verifying..." : "Verify and Download"}
          <span className="glow-line glow-line-top" />
          <span className="glow-line glow-line-right" />
          <span className="glow-line glow-line-bottom" />
          <span className="glow-line glow-line-left" />
        </button>

        {turboSupported && (
          <div className="mt-3">
            <button
              type="button"
              onClick={handleTurboClick}
              disabled={busy}
              className="w-full px-4 py-3 rounded-md border border-line-input bg-surface-input hover:border-accent font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60 text-sm transition-colors"
            >
              {pendingTurbo
                ? "Choose Save Location & Start Turbo Download"
                : pickingFile
                  ? "Choose Save Location..."
                  : turboActive
                    ? "Turbo Download Running..."
                    : "Turbo Download (Multi-Stream)"}
            </button>
            <p className="mt-2 text-center text-xs text-ink-secondary">
              Uses parallel connections written directly to disk for maximum speed on large files.
            </p>
          </div>
        )}
      </form>
    </section>
  );
}
