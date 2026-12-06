import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import { test } from "node:test";

const MODULES = ["consentSignals", "consentChoice", "refShape", "lockWhileShown", "attributionConsentLock", "consent", "checkoutStartCount"];
const COOKIE_LOCK = "roo_sales_attribution_cookie";
const STATE_LOCK = "roo_consent_state_lock";
const COUNTED_LOCK = "roo-checkouts-counted";

const loadPage = () => {
  let body = "";
  for (const name of MODULES) {
    let src = fs.readFileSync(new URL("../src/lib/" + name + ".js", import.meta.url), "utf8");
    const exported = [];
    src = src.replace(/^import \{([^}]*)\} from "\.\/(\w+)(?:\.js)?";$/gm, (_, names, from) => "const {" + names.replace(/ as /g, ": ") + "} = __" + from + ";");
    src = src.replace(/^export const (\w+)/gm, (_, exportedName) => {
      exported.push(exportedName);
      return "const " + exportedName;
    });
    src = src.replace(/^export \{([^}]*)\};$/gm, (_, names) => {
      exported.push(...names.split(",").map((part) => part.trim()));
      return "";
    });
    assert.doesNotMatch(src, /^\s*(import|export)\b/m, name + " has an import or export this check cannot load");
    body += "const __" + name + " = (() => {\n" + src + "\nreturn { " + exported.join(", ") + " };\n})();\n";
  }
  return new Function("window", "navigator", "document", "localStorage", "sessionStorage", "setTimeout", "clearTimeout", "Date", body + "return { ...__consentSignals, ...__consent, ...__attributionConsentLock, ...__checkoutStartCount };");
};

class MemoryStorage {
  constructor(entries = new Map()) {
    this.entries = entries;
  }
  getItem(key) {
    return this.entries.has(key) ? this.entries.get(key) : null;
  }
  setItem(key, value) {
    this.entries.set(key, String(value));
  }
  removeItem(key) {
    this.entries.delete(key);
  }
}

const createBrowser = (openPage, { storageEvents = false } = {}) => {
  const browser = { now: Date.parse("2026-12-01T00:00:00Z"), pages: [], held: new Map(), queues: new Map(), inflight: [], queries: [], messages: [], storageEvents: [], channels: new Set(), cookies: new Map(), local: new MemoryStorage(), problems: [], nextRequest: 1, writes: 0, failingWrite: 0, saved: [] };
  const queueFor = (name) => {
    if (!browser.queues.has(name)) browser.queues.set(name, []);
    return browser.queues.get(name);
  };
  const grantNext = (name) => {
    if (browser.held.get(name)) return;
    const next = queueFor(name).shift();
    if (!next) return;
    browser.held.set(name, next);
    browser.inflight.push(next);
  };
  const release = (request) => {
    if (browser.held.get(request.name) !== request) return;
    browser.held.delete(request.name);
    grantNext(request.name);
  };
  const abort = (request) => {
    if (request.state !== "pending") return;
    request.state = "aborted";
    const queue = queueFor(request.name);
    if (queue.includes(request)) queue.splice(queue.indexOf(request), 1);
    if (browser.inflight.includes(request)) {
      browser.inflight.splice(browser.inflight.indexOf(request), 1);
      release(request);
    }
    request.reject(request.signal.reason);
  };
  const enqueue = (request) => {
    request.onAbort = () => abort(request);
    if (request.signal && !request.signal.aborted) request.signal.addEventListener("abort", request.onAbort, { once: true });
    queueFor(request.name).push(request);
    grantNext(request.name);
  };
  browser.hold = (name) => {
    const request = { id: browser.nextRequest++, name, page: null, state: "granted" };
    if (browser.held.get(name)) throw new Error(name + " is already held");
    browser.held.set(name, request);
    return () => release(request);
  };
  browser.deliver = (request) => {
    browser.inflight.splice(browser.inflight.indexOf(request), 1);
    request.signal?.removeEventListener("abort", request.onAbort);
    if (request.state !== "pending") return;
    request.state = "granted";
    if (request.page.hidden) browser.problems.push(request.name + " ran in " + request.page.label + " while it was away");
    Promise.resolve()
      .then(() => request.callback({ name: request.name }))
      .then(
        (value) => {
          release(request);
          request.resolve(value);
        },
        (error) => {
          release(request);
          request.reject(error);
        },
      );
  };
  browser.snapshot = () => ({
    held: [...browser.held.values()].map((request) => ({ name: request.name, clientId: String(request.page?.id ?? "other") })),
    pending: [...browser.queues.values()].flat().map((request) => ({ name: request.name, clientId: String(request.page.id) })),
  });
  browser.open = (tab, { checked = true } = {}) => {
    const page = { id: browser.pages.length + 1, label: tab.name + browser.pages.filter((other) => other.tab === tab).length, tab, hidden: false, view: null, announced: [], checked, waitingForCheck: [], timers: [], signals: new Set() };
    const win = new EventTarget();
    page.window = win;
    page.check = () => {
      page.checked = true;
      for (const run of page.waitingForCheck.splice(0)) run();
    };
    const afterCheck = (run) => (page.checked ? run() : page.waitingForCheck.push(run));
    const navigator = {
      locks: {
        request: (name, options, callback) => {
          if (options.signal) page.signals.add(options.signal);
          if (options.signal?.aborted) return Promise.reject(options.signal.reason);
          return new Promise((resolve, reject) => {
            afterCheck(() => enqueue({ id: browser.nextRequest++, name, page, signal: options.signal, callback, resolve, reject, state: "pending" }));
          });
        },
        query: () => new Promise((resolve) => afterCheck(() => browser.queries.push({ page, resolve }))),
      },
    };
    const document = {};
    Object.defineProperty(document, "cookie", {
      get: () => [...browser.cookies].map(([name, value]) => name + "=" + value).join("; "),
      set: (text) => {
        if (page.hidden) browser.problems.push(page.label + " wrote a cookie while it was away");
        const [pair, ...attributes] = text.split(";").map((part) => part.trim());
        const name = pair.slice(0, pair.indexOf("="));
        const value = pair.slice(pair.indexOf("=") + 1);
        if (attributes.some((part) => /^max-age=0$/i.test(part))) browser.cookies.delete(name);
        else {
          if (page.view) browser.problems.push(page.label + " set the " + name + " cookie from a view that missed other tabs' writes");
          browser.cookies.set(name, value);
        }
      },
    });
    class Channel {
      constructor(name) {
        this.name = name;
        this.page = page;
        this.target = new EventTarget();
        browser.channels.add(this);
      }
      addEventListener(type, listener) {
        this.target.addEventListener(type, listener);
      }
      postMessage(data) {
        for (const channel of browser.channels) {
          if (channel !== this && channel.name === this.name) browser.messages.push({ channel, data: structuredClone(data) });
        }
      }
      close() {
        browser.channels.delete(this);
        browser.messages = browser.messages.filter((message) => message.channel !== this);
      }
    }
    const checkWrite = (key, value = null) => {
      if (page.hidden && !page.leaving) browser.problems.push(page.label + " changed " + key + " while it was away");
      if (page.view && ((key === "roo-consent" && value === "granted") || key === COUNTED_LOCK)) browser.problems.push(page.label + " wrote " + key + " " + value + " from a view that missed other tabs' writes");
      const turnsTrackingOff = key === "roo-consent" && value !== "granted";
      if (["roo-consent", "roo-consent-epoch"].includes(key) && !turnsTrackingOff && browser.held.get(STATE_LOCK)?.page !== page) browser.problems.push(page.label + " changed " + key + " without the state lock");
    };
    const sharedStorage = {
      getItem: (key) => (page.view || browser.local).getItem(key),
      setItem: (key, value) => {
        checkWrite(key, String(value));
        browser.writes += 1;
        if (browser.writes === browser.failingWrite) {
          browser.failed = { key, value: String(value) };
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        }
        const oldValue = browser.local.getItem(key);
        browser.local.setItem(key, value);
        page.view?.setItem(key, value);
        if (key === "roo-consent") browser.saved.push({ page: page.label, value: String(value) });
        tellOtherPages(key, oldValue, String(value), false);
      },
      removeItem: (key) => {
        checkWrite(key);
        const oldValue = browser.local.getItem(key);
        browser.local.removeItem(key);
        page.view?.removeItem(key);
        tellOtherPages(key, oldValue, null, false);
      },
    };
    const tellOtherPages = (key, oldValue, newValue, sameTab) => {
      if (!storageEvents || !["roo-consent", "roo-consent-declined"].includes(key) || oldValue === newValue) return;
      for (const other of browser.pages) if ((other.tab === page.tab) === sameTab && other !== page && !other.gone) browser.storageEvents.push({ page: other, key, newValue, sameTab });
    };
    const tabStorage = {
      getItem: (key) => tab.session.getItem(key),
      setItem: (key, value) => {
        const oldValue = tab.session.getItem(key);
        tab.session.setItem(key, value);
        tellOtherPages(key, oldValue, String(value), true);
      },
      removeItem: (key) => {
        const oldValue = tab.session.getItem(key);
        tab.session.removeItem(key);
        tellOtherPages(key, oldValue, null, true);
      },
    };
    Object.assign(win, {
      localStorage: sharedStorage,
      sessionStorage: tabStorage,
      location: { protocol: "https:", hostname: "rooindustries.com" },
      crypto: globalThis.crypto,
      BroadcastChannel: Channel,
    });
    const setTimer = (run) => {
      const timer = { run };
      page.timers.push(timer);
      return timer;
    };
    const clearTimer = (timer) => {
      if (page.timers.includes(timer)) page.timers.splice(page.timers.indexOf(timer), 1);
    };
    class PageDate extends Date {
      constructor(...args) {
        super(...(args.length ? args : [browser.now]));
      }
      static now() {
        return browser.now;
      }
    }
    page.api = openPage(win, navigator, document, sharedStorage, tabStorage, setTimer, clearTimer, PageDate);
    page.api.onConsentChange((value) => page.announced.push(value));
    page.api.onConsentReset(() => page.announced.push("unset"));
    page.hide = () => {
      page.hidden = true;
      page.leaving = true;
      const event = new Event("pagehide");
      Object.defineProperty(event, "persisted", { value: true });
      win.dispatchEvent(event);
    };
    page.show = () => {
      page.hidden = false;
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: true });
      win.dispatchEvent(event);
    };
    page.leave = () => {
      page.hidden = true;
      page.gone = true;
      const event = new Event("pagehide");
      Object.defineProperty(event, "persisted", { value: false });
      win.dispatchEvent(event);
      for (const queue of browser.queues.values()) queue.splice(0, queue.length, ...queue.filter((request) => request.page !== page));
      browser.inflight.splice(0, browser.inflight.length, ...browser.inflight.filter((request) => request.page !== page));
      for (const request of [...browser.held.values()]) if (request.page === page) release(request);
      browser.queries = browser.queries.filter((query) => query.page !== page);
      browser.storageEvents = browser.storageEvents.filter((storageEvent) => storageEvent.page !== page);
      for (const channel of [...browser.channels]) if (channel.page === page) channel.close();
      page.timers.length = 0;
    };
    browser.pages.push(page);
    return page;
  };
  browser.actions = (all) => {
    const actions = [];
    for (const page of browser.pages) {
      if (!page.hidden && !page.checked && page.waitingForCheck.length) actions.push(["storage check answers " + page.label, () => page.check()]);
    }
    for (const request of browser.inflight) actions.push([request.name + " granted to " + request.page.label, () => browser.deliver(request)]);
    for (const storageEvent of browser.storageEvents.filter((entry) => !entry.page.hidden)) {
      actions.push(["storage event reaches " + storageEvent.page.label, () => {
        browser.storageEvents.splice(browser.storageEvents.indexOf(storageEvent), 1);
        const storageArea = storageEvent.sameTab ? storageEvent.page.window.sessionStorage : storageEvent.page.window.localStorage;
        storageEvent.page.window.dispatchEvent(Object.assign(new Event("storage"), { key: storageEvent.key, newValue: storageEvent.newValue, storageArea }));
      }]);
    }
    for (const page of browser.pages) {
      if (page.view && !page.hidden) actions.push(["other tabs' writes reach " + page.label, () => {
        page.view = null;
      }]);
    }
    if (all || !actions.length) {
      for (const query of browser.queries.filter((entry) => !entry.page.hidden)) {
        actions.push(["locks query answers " + query.page.label, () => {
          browser.queries.splice(browser.queries.indexOf(query), 1);
          query.resolve(browser.snapshot());
        }]);
      }
    }
    if ((all || !actions.length) && browser.messages.length) {
      actions.push(["messages delivered", () => {
        for (const { channel, data } of browser.messages.splice(0)) channel.target.dispatchEvent(new MessageEvent("message", { data }));
      }]);
    }
    if (all || !actions.length) {
      for (const page of browser.pages) {
        if (!page.hidden && page.timers.length) actions.push(["timer in " + page.label, () => page.timers.shift().run()]);
      }
    }
    return actions;
  };
  browser.ready = async () => {
    for (const page of browser.pages) page.check();
    await settle();
    for (const query of browser.queries.splice(0)) query.resolve(browser.snapshot());
    await settle();
  };
  browser.listenersLeft = () =>
    browser.pages.filter((page) => !page.gone).flatMap((page) =>
      [...page.signals]
        .filter((signal) => getEventListeners(signal, "abort").length > [...browser.queues.values()].flat().filter((request) => request.signal === signal).length)
        .map(() => page.label + " kept an abort listener on its lock signal after its waits ended"),
    );
  browser.heldWhileAway = () =>
    [...browser.held.values()].filter((request) => request.page?.hidden).map((request) => request.name + " held by " + request.page.label + " while it was away");
  return browser;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

const runAll = async (browser) => {
  for (let actions = browser.actions(true); actions.length; actions = browser.actions(true)) {
    actions[0][1]();
    await settle();
  }
};

const SEED = 1164;
const WALKS = 100000;

const randomPick = (seed) => {
  let state = seed;
  return (count) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % count;
  };
};

const runOrder = async (scenario, openPage, failingWrite, all, choose) => {
  const browser = createBrowser(openPage, scenario);
  browser.failingWrite = failingWrite;
  const steps = await scenario.start(browser);
  await settle();
  const chains = steps.map((chain) => [...chain]);
  const trace = [];
  for (let depth = 0; ; depth++) {
    const enabled = [...browser.actions(all)];
    for (const chain of chains) if (chain.length) enabled.push(chain[0]);
    if (!enabled.length) break;
    const [label, run] = enabled[choose(enabled.length, depth)];
    const chain = chains.find((entry) => entry[0]?.[0] === label && entry[0][1] === run);
    if (chain) chain.shift();
    browser.now += 1;
    trace.push(label);
    try {
      run();
    } catch (error) {
      browser.problems.push(label + " threw " + error);
    }
    await settle();
    for (const page of browser.pages) {
      if (page.leaving) page.view = new MemoryStorage(new Map(browser.local.entries));
      page.leaving = false;
    }
    browser.problems.push(...browser.heldWhileAway());
  }
  const problems = [...new Set([...browser.problems, ...browser.listenersLeft(), ...scenario.check(browser)])];
  return { failure: problems.length ? trace.join(" > ") + "\n  => " + problems.join("; ") : "", failed: Boolean(browser.failed) };
};

const explore = async (scenario, failingWrite, walks) => {
  const openPage = loadPage();
  const prefix = failingWrite ? "write " + failingWrite + " fails: " : "";
  const choices = [];
  let orders = 0;
  let failedOrders = 0;
  const failures = [];
  for (;;) {
    const { failure, failed } = await runOrder(scenario, openPage, failingWrite, false, (count, depth) => {
      if (depth >= choices.length) choices.push({ index: 0, count });
      return choices[depth].index;
    });
    orders += 1;
    if (failed) failedOrders += 1;
    if (failure && failures.length < 3) failures.push(prefix + failure);
    while (choices.length && choices[choices.length - 1].index + 1 >= choices[choices.length - 1].count) choices.pop();
    if (!choices.length) break;
    choices[choices.length - 1].index += 1;
  }
  const pick = randomPick(SEED);
  for (let walk = 1; walk <= walks; walk++) {
    const { failure } = await runOrder(scenario, openPage, failingWrite, true, pick);
    if (failure && failures.length < 3) failures.push("seed " + SEED + ", random order " + walk + ": " + prefix + failure);
  }
  if (failingWrite && !failedOrders) failures.unshift("write " + failingWrite + " failed in none of " + orders + " orders");
  return { orders, failures };
};

class FullStorage extends MemoryStorage {
  setItem() {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  }
}

const tab = (name, { full = false } = {}) => ({ name, session: full ? new FullStorage() : new MemoryStorage() });
const recordReset = (page) => page.api.recordOffChoice("unset");
const openCookieSettings = (page) => page.api.resetConsent(recordReset(page));
const consent = (browser) => browser.local.getItem("roo-consent");
const declinedBy = (browser, label) => browser.saved.some(({ page, value }) => page === label && value === "denied");
const SIX_HOURS = 6 * 60 * 60 * 1000;

const scenarios = [
  {
    name: "an Accept from a page that left never overrides a Decline another tab saved later",
    async start(browser) {
      const release = browser.hold(COOKIE_LOCK);
      const away = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("granted");
      return [
        [["A leaves", () => away.hide()], ["A comes back", () => away.show()]],
        [["B declines", () => other.api.writeConsent("denied")]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => (consent(browser) === "denied" ? [] : ["consent ended " + consent(browser) + " instead of the later Decline"]),
  },
  {
    name: "a page that leaves in the middle of a Decline holds no lock while away and never overrides a later Accept",
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const away = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("denied");
      return [
        [["A leaves", () => away.hide()]],
        [["B accepts", () => {
          browser.savedWhenBAccepted = browser.saved.length;
          other.api.writeConsent("granted");
        }]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => {
      const declined = browser.saved.findIndex(({ page, value }) => page === "A0" && value === "denied");
      const expected = declined === -1 || declined < browser.savedWhenBAccepted ? "granted" : "denied";
      return consent(browser) === expected ? [] : ["consent ended " + consent(browser) + " instead of " + expected];
    },
  },
  {
    name: "a Decline cut off by leaving is applied when the page comes back, even over an Accept another tab saved meanwhile",
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const away = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("denied");
      return [
        [["A leaves", () => away.hide()], ["A comes back", () => away.show()]],
        [["B accepts", () => other.api.writeConsent("granted")]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => (declinedBy(browser, "A0") ? [] : ["A's Decline was never applied"]),
  },
  {
    name: "a Decline cut off by leaving is applied when the page comes back, even after another tab accepts again",
    async start(browser) {
      browser.local.setItem("roo-consent", "granted");
      const release = browser.hold(COOKIE_LOCK);
      const away = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("denied");
      return [
        [["A leaves", () => away.hide()], ["A comes back", () => away.show()]],
        [["B accepts again", () => other.api.writeConsent("granted")]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => (declinedBy(browser, "A0") ? [] : ["A's Decline was never applied"]),
  },
  {
    name: "an Accept cut off by leaving writes nothing when the page comes back, and the page follows the saved choice",
    async start(browser) {
      const release = browser.hold(COOKIE_LOCK);
      const away = browser.open(tab("A"));
      browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("granted");
      return [[["A leaves", () => away.hide()], ["the other tab releases the cookie lock", release], ["A comes back", () => away.show()]]];
    },
    check: (browser) => [
      ...(browser.saved.length ? ["the cut-off Accept saved " + browser.saved.map(({ value }) => value).join(", ")] : []),
      ...(browser.pages[0].announced.at(-1) === "unset" ? [] : ["A did not show the banner again after coming back"]),
    ],
  },
  {
    name: "a cookie cleanup cut off by leaving still runs when the page comes back",
    async start(browser) {
      const touch = { capturedAt: "2026-11-30T00:00:00.000Z", landingPath: "/", creatorCode: "earlier" };
      const cookie = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      browser.local.setItem("roo-consent", "denied");
      browser.cookies.set("roo_attr", cookie({ version: 2, journeyId: "cookie-journey", firstTouch: touch }));
      browser.cookies.set("roo_attr_last", cookie({ journeyId: "cookie-journey", lastTouch: touch }));
      browser.cookies.set("_fbp", "fb.1.1.1");
      const release = browser.hold(COOKIE_LOCK);
      const page = browser.open(tab("A"));
      await browser.ready();
      page.api.storeAttributionForConsent();
      return [
        [["A leaves", () => page.hide()], ["A comes back", () => page.show()]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => {
      const kept = JSON.parse(browser.pages[0].tab.session.getItem("sales_attribution") || "null");
      return [
        ...(browser.cookies.size ? ["cookies still set after A came back with consent declined: " + [...browser.cookies.keys()].join(", ")] : []),
        ...(kept?.firstTouch?.creatorCode === "earlier" ? [] : ["the cookie journey was not kept in the tab"]),
      ];
    },
  },
  {
    name: "Cookie settings clears a choice saved while the clock was ahead",
    async start(browser) {
      const page = browser.open(tab("A"));
      browser.open(tab("B"));
      await browser.ready();
      return [
        [
          ["A accepts with its clock six hours ahead", () => {
            browser.now += SIX_HOURS;
            page.api.writeConsent("granted");
          }],
          ["the clock is corrected", () => {
            browser.now -= SIX_HOURS;
          }],
          ["A opens Cookie settings", () => openCookieSettings(page)],
        ],
      ];
    },
    check: (browser) => (consent(browser) === null ? [] : ["consent stayed " + consent(browser) + " after Cookie settings"]),
  },
  {
    name: "a Decline another tab saved is never overridden by a replay, whichever storage write fails",
    failingWrites: 5,
    async start(browser) {
      const release = browser.hold(COOKIE_LOCK);
      const away = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      away.api.writeConsent("granted");
      return [
        [["A leaves", () => away.hide()], ["A comes back", () => away.show()]],
        [["B declines", () => other.api.writeConsent("denied")]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => (browser.saved.some(({ value }) => value === "denied") && consent(browser) !== "denied" ? ["the saved Decline was overridden: consent ended " + consent(browser)] : []),
  },
  {
    name: "a landing write cut off by leaving, even before the first locks query answers, is kept for the next page in the tab",
    async start(browser) {
      const release = browser.hold(COOKIE_LOCK);
      const visitorTab = tab("A");
      const landing = browser.open(visitorTab, { checked: false });
      const touch = { capturedAt: "2026-12-01T00:00:00.000Z", landingPath: "/terms", creatorCode: "landing" };
      landing.api.writeStoredAttribution({ version: 2, journeyId: "landing-journey", firstTouch: touch, lastTouch: touch });
      return [
        [["A leaves for the next page", () => {
          landing.hide();
          browser.open(visitorTab);
        }]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => {
      const stored = JSON.parse(browser.pages[0].tab.session.getItem("sales_attribution") || "null");
      return stored?.firstTouch?.creatorCode === "landing" ? [] : ["the landing touch was lost"];
    },
  },
  {
    name: "an attribution write cut off by leaving keeps an earlier touch the tab could not save",
    async start(browser) {
      const visitorTab = tab("A");
      const save = visitorTab.session.setItem.bind(visitorTab.session);
      let full = true;
      visitorTab.session.setItem = (key, value) => {
        if (full) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        save(key, value);
      };
      const page = browser.open(visitorTab);
      await browser.ready();
      const visit = (creatorCode, capturedAt) => {
        const touch = { capturedAt, landingPath: "/", creatorCode };
        return { version: 2, journeyId: creatorCode + "-journey", firstTouch: touch, lastTouch: touch };
      };
      return [
        [
          ["A lands from a creator link while its tab storage is full", () => page.api.writeStoredAttribution(visit("earlier", "2026-12-01T00:00:00.000Z"))],
          ["A's tab storage has room again", () => {
            full = false;
          }],
          ["A follows another creator link", () => page.api.writeStoredAttribution(visit("later", "2026-12-01T00:01:00.000Z"))],
          ["A leaves for the next page", () => {
            page.hide();
            browser.open(visitorTab);
          }],
        ],
      ];
    },
    check: (browser) => {
      const stored = JSON.parse(browser.pages[0].tab.session.getItem("sales_attribution") || "null");
      return stored?.firstTouch?.creatorCode === "earlier" ? [] : ["the touch the tab could not save was lost"];
    },
  },
  {
    name: "a Cookie settings reset cut off by leaving for another page is applied there and that page asks again",
    async start(browser) {
      browser.local.setItem("roo-consent", "denied");
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      await browser.ready();
      openCookieSettings(page);
      return [
        [["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => [
      ...(consent(browser) === null ? [] : ["consent stayed " + consent(browser) + " after Cookie settings"]),
      ...(browser.pages.at(-1).api.readConsent() === "unset" ? [] : ["the next page did not ask again"]),
    ],
  },
  {
    name: "a Cookie settings reset clicked while a Decline waits survives leaving after that Decline lands, whichever storage write fails",
    failingWrites: 2,
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      await browser.ready();
      page.api.writeConsent("denied");
      openCookieSettings(page);
      return [
        [["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => [
      ...(browser.failingWrite && !browser.failed ? ["write " + browser.failingWrite + " never failed"] : []),
      ...(consent(browser) === null ? [] : ["consent ended " + consent(browser) + " instead of the later Cookie settings"]),
      ...(browser.pages.at(-1).api.readConsent() === "unset" ? [] : ["the next page did not ask again"]),
    ],
  },
  {
    name: "a Cookie settings reset waiting behind another tab's Decline survives leaving after that Decline lands",
    storageEvents: true,
    async start(browser) {
      browser.local.setItem("roo-consent", "granted");
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      other.api.writeConsent("denied");
      await settle();
      openCookieSettings(page);
      return [
        [["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]],
      ];
    },
    check: (browser) => [
      ...(declinedBy(browser, "B0") ? [] : ["B's Decline was never applied"]),
      ...(consent(browser) === null ? [] : ["consent ended " + consent(browser) + " instead of the later Cookie settings"]),
    ],
  },
  {
    name: "a Decline cut off by leaving for another page is applied there, even over an Accept another tab saves meanwhile",
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      page.api.writeConsent("denied");
      return [
        [["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]],
        [["B accepts", () => other.api.writeConsent("granted")]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => (declinedBy(browser, "A0") || declinedBy(browser, "A1") ? [] : ["A's Decline was never applied"]),
  },
  {
    name: "an Accept cut off by leaving for another page is dropped and that page asks again",
    async start(browser) {
      const release = browser.hold(COOKIE_LOCK);
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      await browser.ready();
      page.api.writeConsent("granted");
      return [
        [["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]],
        [["the other tab releases the cookie lock", release]],
      ];
    },
    check: (browser) => [
      ...browser.saved.filter(({ page }) => page !== "A0").map(({ page, value }) => page + " replayed the cut-off Accept and saved " + value),
      ...(browser.saved.length || browser.pages.at(-1).api.readConsent() === "unset" ? [] : ["the next page did not ask again after the Accept was cut off"]),
    ],
  },
  {
    name: "Cookie settings cut off by going back is applied once, on the restored page or on Forward",
    storageEvents: true,
    async start(browser) {
      browser.local.setItem("roo-consent", "granted");
      const visitorTab = tab("A");
      const first = browser.open(visitorTab);
      await browser.ready();
      first.hide();
      const next = browser.open(visitorTab);
      await browser.ready();
      const release = browser.hold(STATE_LOCK);
      openCookieSettings(next);
      return [
        [["A goes back", () => {
          next.hide();
          first.show();
        }], ["A goes forward", () => {
          first.hide();
          next.show();
        }]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => (consent(browser) === null ? [] : ["consent ended " + consent(browser) + " instead of the Cookie settings reset"]),
  },
  {
    name: "Cookie settings clicked before the consent code loads is dropped on Back once the next page applied it and the visitor accepted there",
    async start(browser) {
      browser.local.setItem("roo-consent", "granted");
      const visitorTab = tab("A");
      const first = browser.open(visitorTab);
      await browser.ready();
      const inTab = recordReset(first);
      first.hide();
      const next = browser.open(visitorTab);
      await browser.ready();
      return [
        [["the next page accepts", () => next.api.writeConsent("granted")], ["A goes back", () => {
          next.hide();
          first.show();
        }], ["the first page's consent code loads", () => first.api.resetConsent(inTab)]],
      ];
    },
    check: (browser) => (!browser.saved.some(({ page, value }) => page === "A1" && value === "granted") || consent(browser) === "granted" ? [] : ["consent ended " + consent(browser) + " over the Accept made after the reset was applied"]),
  },
  ...[false, true].map((leaves) => ({
    name: "a Decline with a full tab store wins over another tab's older queued Accept" + (leaves ? " when it leaves at once" : ""),
    storageEvents: true,
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A", { full: true });
      const page = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      other.api.writeConsent("granted");
      await settle();
      browser.now += 1;
      page.api.writeConsent("denied");
      return [
        ...(leaves ? [[["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]]] : []),
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => (consent(browser) === "denied" ? [] : ["consent ended " + consent(browser) + " over the Decline"]),
  })),
  ...[
    ["a Decline", "denied", (page) => page.api.writeConsent("denied"), [false]],
    ["Cookie settings", null, openCookieSettings, [false, true]],
  ].flatMap(([offChoice, expected, turnOff, stores]) => stores.flatMap((full) => [false, true].map((leaves) => ({
    name: offChoice + (full ? " with a full tab store" : "") + " wins over another tab's older queued Accept, which never saves" + (leaves ? ", when it leaves at once" : ""),
    storageEvents: true,
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A", { full });
      const page = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      other.api.writeConsent("granted");
      await settle();
      browser.now += 1;
      turnOff(page);
      return [
        ...(leaves ? [[["A leaves for the next page", () => {
          page.leave();
          browser.open(visitorTab);
        }]]] : []),
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => [
      ...(consent(browser) === expected ? [] : ["consent ended " + consent(browser) + " instead of " + offChoice]),
      ...(browser.saved.some(({ page, value }) => page === "B0" && value === "granted") ? ["B's older Accept saved granted"] : []),
    ],
  })))),
  ...[["the same time as", 0], ["an earlier time than", -1]].flatMap(([reads, step]) => [
    ["a Decline", "denied", (page) => page.api.writeConsent("denied")],
    ["Cookie settings", null, openCookieSettings],
  ].map(([offChoice, expected, turnOff]) => ({
    name: offChoice + " whose clock reads " + reads + " another tab's older queued Accept wins over it",
    storageEvents: true,
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const page = browser.open(tab("A"));
      const other = browser.open(tab("B"));
      await browser.ready();
      const acceptedAt = browser.now;
      browser.local.setItem("roo-consent-declined", String(acceptedAt));
      other.api.writeConsent("granted");
      await settle();
      browser.now = acceptedAt + step;
      turnOff(page);
      return [[["the other tab releases the state lock", release]]];
    },
    check: (browser) => [
      ...(consent(browser) === expected ? [] : ["consent ended " + consent(browser) + " instead of " + offChoice]),
      ...(browser.saved.some(({ page, value }) => page === "B0" && value === "granted") ? ["B's older Accept saved granted"] : []),
    ],
  }))),
  {
    name: "Cookie settings cut off by going back is applied on the restored page after it first hears another tab's earlier Accept",
    storageEvents: true,
    async start(browser) {
      const visitorTab = tab("A");
      const first = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      first.hide();
      const next = browser.open(visitorTab);
      await browser.ready();
      other.api.writeConsent("granted");
      await runAll(browser);
      other.leave();
      const release = browser.hold(STATE_LOCK);
      openCookieSettings(next);
      return [
        [["A goes back", () => {
          next.hide();
          first.show();
        }]],
        [["the other tab releases the state lock", release]],
      ];
    },
    check: (browser) => (consent(browser) === null ? [] : ["consent ended " + consent(browser) + " instead of the Cookie settings reset"]),
  },
  {
    name: "a Decline applied while a later Accept waits is not applied again by the next page over another tab's Accept",
    storageEvents: true,
    async start(browser) {
      const release = browser.hold(STATE_LOCK);
      const visitorTab = tab("A");
      const page = browser.open(visitorTab);
      const other = browser.open(tab("B"));
      await browser.ready();
      page.api.writeConsent("denied");
      page.api.writeConsent("granted");
      release();
      await runAll(browser);
      page.leave();
      return [[["B accepts", () => other.api.writeConsent("granted")], ["A opens the next page", () => browser.open(visitorTab)]]];
    },
    check: (browser) => (consent(browser) === "granted" ? [] : ["consent ended " + consent(browser) + " over the Accept made after the Decline applied"]),
  },
  {
    name: "the checkout counter never claims or holds its lock while the page is away and has claimed by the time it leaves",
    async start(browser) {
      const release = browser.hold(COUNTED_LOCK);
      const page = browser.open(tab("A"), { checked: false });
      page.api.countCheckoutStart({ checkoutCreated: true, providerPayload: { orderId: "order-1" } }, "dodo");
      return [
        [["A leaves for the payment provider", () => page.hide()], ["A comes back", () => page.show()]],
        [["the other tab releases the counter lock", release]],
      ];
    },
    check: (browser) => (Object.hasOwn(JSON.parse(browser.local.getItem(COUNTED_LOCK) || "{}"), "dodo:order-1") ? [] : ["the checkout start was not claimed"]),
  },
];

const results = [];
for (const scenario of scenarios) {
  let orders = 0;
  const failures = [];
  const runs = (scenario.failingWrites || 0) + 1;
  const walks = Math.ceil(WALKS / runs);
  for (let failingWrite = 0; failingWrite < runs; failingWrite++) {
    const result = await explore(scenario, failingWrite, walks);
    orders += result.orders;
    failures.push(...result.failures.slice(0, 3 - failures.length));
  }
  process.stdout.write("# " + orders + " orders and " + runs * walks + " random orders: " + scenario.name + "\n");
  results.push({ scenario, orders, failures });
}

for (const { scenario, orders, failures } of results) {
  test(scenario.name, () => {
    assert.ok(orders > 1);
    assert.deepEqual(failures, [], orders + " orders, broken:\n" + failures.join("\n"));
  });
}
