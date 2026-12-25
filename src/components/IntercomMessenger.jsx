import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { isProductionBrowser } from "../lib/productionBrowser";
import { whenUserInteracts } from "../lib/firstInteraction";
import { useIsomorphicLayoutEffect } from "../lib/useIsomorphicLayoutEffect";

const INTERCOM_APP_ID =
  process.env.NEXT_PUBLIC_INTERCOM_APP_ID ||
  process.env.REACT_APP_INTERCOM_APP_ID ||
  "xvd1alq5";
const INTERCOM_SCRIPT_ID = "intercom-embed-script";
const INTERCOM_SRC = `https://widget.intercom.io/widget/${INTERCOM_APP_ID}`;

const createIntercomSettings = ({ hideLauncher = false } = {}) => ({
  app_id: INTERCOM_APP_ID,
  alignment: "right",
  horizontal_padding: 24,
  vertical_padding: 24,
  hide_default_launcher: hideLauncher,
});

const queueIntercom = () => {
  const queuedIntercom = function queuedIntercom() {
    queuedIntercom.c(arguments);
  };
  queuedIntercom.q = [];
  queuedIntercom.c = (args) => {
    queuedIntercom.q.push(args);
  };
  window.Intercom = queuedIntercom;
};

const bootOrUpdateIntercom = (settings) => {
  if (typeof window.Intercom !== "function") {
    return;
  }

  if (window.__rooIntercomBooted) {
    window.Intercom("update", settings);
    return;
  }

  window.Intercom("boot", settings);
  window.__rooIntercomBooted = true;
};

const loadIntercom = (settings, canInject) => {
  window.intercomSettings = settings;

  if (typeof window.Intercom !== "function") {
    queueIntercom();
  }

  bootOrUpdateIntercom(settings);

  whenUserInteracts().then(() => {
    const inject = () => {
      if (canInject()) injectIntercomScript();
    };
    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(inject, { timeout: 2000 });
    } else {
      window.setTimeout(inject, 200);
    }
  });
};

const injectIntercomScript = () => {
  if (document.getElementById(INTERCOM_SCRIPT_ID)) {
    return;
  }

  const script = document.createElement("script");
  script.id = INTERCOM_SCRIPT_ID;
  script.type = "text/javascript";
  script.async = true;
  script.src = INTERCOM_SRC;

  const firstScript = document.getElementsByTagName("script")[0];
  if (firstScript?.parentNode) {
    firstScript.parentNode.insertBefore(script, firstScript);
  } else {
    document.body.appendChild(script);
  }
};

function IntercomMessenger({ disabled }) {
  const location = useLocation();
  const isDisabledRef = useRef(false);
  const isMountedRef = useRef(false);
  const pathname = location.pathname || "/";

  useIsomorphicLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    isDisabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || !isProductionBrowser()) {
      return;
    }

    return () => {
      if (typeof window.Intercom === "function") {
        window.Intercom("update", createIntercomSettings({ hideLauncher: true }));
        window.Intercom("hide");
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || !isProductionBrowser()) {
      return;
    }

    const settings = createIntercomSettings({ hideLauncher: disabled });
    window.intercomSettings = settings;

    if (disabled && typeof window.Intercom === "function") {
      window.Intercom("update", settings);
      window.Intercom("hide");
      return;
    }

    if (!disabled) {
      loadIntercom(settings, () => isMountedRef.current && !isDisabledRef.current);
    }
  }, [disabled, pathname]);

  return null;
}

export default IntercomMessenger;
