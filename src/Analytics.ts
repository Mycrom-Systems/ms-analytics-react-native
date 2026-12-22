/**
 * Metric Sensei Analytics for React Native: screens, events, sessions and revenue, sent in batches to the
 * client's Analytics, plus session replay when the site has it on and the app has the person's consent.
 *
 *     Analytics.configure({
 *       ios: { siteId: "MS-AAAAAAAA", appId: "com.acme.shop" },
 *       android: { siteId: "MS-BBBBBBBB", appId: "com.acme.shop" },
 *     });
 *     Analytics.screen("Home");
 *     Analytics.track("Purchase", { plan: "pro" }, { revenue: 49.9, currency: "USD" });
 *
 * An app is two sites in Metric Sensei (its iOS app and its Android app); the SDK picks the one for the platform
 * it runs on. No advertising ID, device ID or personal data is read; the visitor ID is random.
 *
 * This file only wires the logic (tracker.ts, replay.ts) to the device: AsyncStorage for the queue and a few
 * flags, fetch for the network, AppState to send when the app goes to the background, timers, and the native
 * capture module for replay. Every public call runs in order on one promise chain (like the Android SDK's one
 * worker thread) and never throws: analytics must never break the app.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Dimensions, NativeModules, Platform } from "react-native";
import type { AppStateStatus, NativeEventSubscription } from "react-native";

import { ReplayController, parseSettings } from "./replay";
import type { ReplaySettings } from "./replay";
import { Tracker } from "./tracker";
import type { Answer, Json, QueueStore, VisitorStore } from "./tracker";

/** One platform's site: its site ID (MS-XXXXXXXX) and app ID (iOS bundle ID / Android package name). */
export interface SiteConfig {
  siteId: string;
  appId: string;
}

/** What `Analytics.configure` takes: a site per platform and, for testing environments, another host. */
export interface ConfigureOptions {
  ios?: SiteConfig;
  android?: SiteConfig;
  /** Defaults to https://analytics.api.metricsensei.com; e.g. https://analytics.test.example.com. */
  host?: string;
}

/** Optional money for `Analytics.track`. */
export interface Revenue {
  revenue?: number;
  currency?: string;
}

/** The default host. */
export const DEFAULT_HOST = "https://analytics.api.metricsensei.com";

/** AsyncStorage keys. Only the visitor ID, waiting events and four small flags are kept; never recording data. */
const KEY = {
  visitor: "@metricsensei/analytics:visitor",
  queue: "@metricsensei/analytics:queue",
  replay: "@metricsensei/analytics:replay-settings",
  consent: "@metricsensei/analytics:replay-consent",
  optOut: "@metricsensei/analytics:opt-out",
};

/** How long a request may take before it counts as no answer. */
const TIMEOUT_MS = 10_000;

/** "iOS" or "Android", as the service reads it; other platforms (web, Windows) send nothing. */
const OS: "iOS" | "Android" | null = Platform.OS === "ios" ? "iOS" : Platform.OS === "android" ? "Android" : null;

/** Values read from AsyncStorage by configure(); null until then, which is what "not ready" means. */
let visitorCache: string | null = null;
let queueCache: string | null = null;
let ready = false;
/** Storage writes still on their way, so a later step (e.g. configure's read) sees them. */
let writes: Promise<unknown> = Promise.resolve();
/** The promise chain every public call runs on, in order. */
let chain: Promise<unknown> = Promise.resolve();
let sendTimer: ReturnType<typeof setInterval> | null = null;
let replayTimer: ReturnType<typeof setInterval> | null = null;
let appStateSub: NativeEventSubscription | null = null;
let dimensionsSub: { remove: () => void } | null = null;
/**
 * The opt-out chosen in this app run (null when `optOut`/`optIn` wasn't called), so the value `configure` later
 * loads from disk can't undo a choice made while that load was in flight.
 */
let optOutChosen: boolean | null = null;
/** Counts opt-out choices, so a queued `optIn` step applies only if no later choice was made after it. */
let optChoice = 0;

/** Queues a storage write (errors are ignored: a full or broken disk must not break the app). */
function write(op: () => Promise<unknown>): void {
  writes = writes.then(op).catch(() => undefined);
}

/** The visitor ID in AsyncStorage, through an in-memory copy (AsyncStorage can only be read asynchronously). */
const visitors: VisitorStore = {
  get: () => (ready ? visitorCache : null),
  set: (id) => {
    if (!ready) return;
    visitorCache = id;
    write(() => AsyncStorage.setItem(KEY.visitor, id));
  },
  clear: () => {
    visitorCache = null;
    write(() => AsyncStorage.removeItem(KEY.visitor));
  },
};

/** The waiting events in AsyncStorage; a save resolves once the text is written (batch IDs need that). */
const saved: QueueStore = {
  load: () => (ready ? queueCache : null),
  save: (text) => {
    if (!ready) return;
    queueCache = text;
    write(() => (text === null ? AsyncStorage.removeItem(KEY.queue) : AsyncStorage.setItem(KEY.queue, text)));
    return writes.then(() => undefined);
  },
};

/** The device's language as a BCP 47 tag ("en-US"), from the platform's settings, else Intl, else "en". */
function language(): string {
  try {
    const tidy = (s: unknown) => (typeof s === "string" && s ? s.split("@")[0].replace(/_/g, "-") : "");
    if (Platform.OS === "ios") {
      const s = NativeModules.SettingsManager?.settings;
      const found = tidy(s?.AppleLanguages?.[0]) || tidy(s?.AppleLocale);
      if (found) return found;
    } else if (Platform.OS === "android") {
      const found = tidy(NativeModules.I18nManager?.localeIdentifier);
      if (found) return found;
    }
    const intl = (globalThis as { Intl?: typeof Intl }).Intl;
    const fromIntl = intl ? intl.DateTimeFormat().resolvedOptions().locale : "";
    if (fromIntl) return fromIntl;
  } catch {
    // fall through to the default
  }
  return "en";
}

/** The operating system's version: iOS "17.2", Android its release ("14"), else the API level. */
function osVersion(): string {
  const constants = Platform.constants as { Release?: string } | undefined;
  if (Platform.OS === "android" && constants?.Release) return String(constants.Release);
  return String(Platform.Version ?? "");
}

/**
 * POSTs `body` as JSON and returns the status, Retry-After (whole seconds, turned into milliseconds) and the body
 * when it is JSON; null when there was no answer (offline, timeout).
 */
async function post(url: string, body: Json): Promise<Answer | null> {
  const abort = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => abort?.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: abort?.signal,
    });
    const after = res.headers.get("Retry-After")?.trim() ?? "";
    let json: unknown;
    try {
      const text = await res.text();
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { code: res.status, retryAfterMs: /^\d+$/.test(after) ? Number(after) * 1000 : null, json };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The native replay capture module, or null when the app wasn't rebuilt with it (Expo Go, web). */
function nativeCapture(): { capture: () => Promise<unknown> } | null {
  const m = NativeModules.MsReplayCapture as { capture?: () => Promise<unknown> } | undefined;
  return m && typeof m.capture === "function" ? (m as { capture: () => Promise<unknown> }) : null;
}

const tracker = new Tracker({
  clock: Date.now,
  send: post,
  visitors,
  saved,
  os: OS ?? "Android",
  osVersion: osVersion(),
  language,
  onReplaySettings: (raw) => {
    replay.applySettings(raw);
    syncReplayTimer();
  },
});

const replay = new ReplayController({
  clock: Date.now,
  capture: () => nativeCapture()?.capture() ?? Promise.resolve(null),
  send: post,
  session: () => ({ sid: tracker.sessionId, vid: tracker.currentVisitorId() }),
  prefs: {
    saveSettings: (s) =>
      write(() => (s ? AsyncStorage.setItem(KEY.replay, JSON.stringify(s)) : AsyncStorage.removeItem(KEY.replay))),
    // Written at once, not behind the call chain (a slow send there could outlast the app); writes run in the order
    // they were asked for, so the last choice is the one on disk.
    saveConsent: (c) => write(() => AsyncStorage.setItem(KEY.consent, c ? "1" : "0")),
  },
  os: OS ?? "Android",
});

/**
 * Runs `step` after every earlier call (and the storage writes they started), swallowing anything it throws.
 * Resolves to the step's value, or `fallback` when it failed.
 */
function run<T>(step: () => T | Promise<T>, fallback: T): Promise<T> {
  const next = chain.then(async () => {
    try {
      const out = await step();
      await writes;
      return out;
    } catch {
      return fallback;
    }
  });
  chain = next;
  return next;
}

/** Starts the one-second replay timer when replay could record, and stops it when it can't (saving battery). */
function syncReplayTimer(): void {
  if (replay.wanted && nativeCapture() && !replayTimer) {
    replayTimer = setInterval(() => void replay.tick().catch(() => undefined), ReplayController.CAPTURE_MS);
  } else if ((!replay.wanted || !nativeCapture()) && replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
}

/**
 * Applies an opt-out choice at once, not after the calls queued on the chain: replay stops or may start again, the
 * flag is written to disk (writes run in call order, so the last choice wins) and, for an opt-out, the events side
 * drops its queue and a send already running stops after its current request. Opting back in on the events side
 * waits its turn on the chain (see `optIn`), so events tracked before it stay ignored.
 */
function applyOptOut(out: boolean): number {
  optOutChosen = out;
  optChoice += 1;
  write(() => (out ? AsyncStorage.setItem(KEY.optOut, "1") : AsyncStorage.removeItem(KEY.optOut)));
  try {
    replay.setOptedOut(out);
    syncReplayTimer();
    if (out) void tracker.setOptedOut(true).catch(() => undefined);
  } catch {
    // never break the app
  }
  return optChoice;
}

/** Sends when the app goes to the background and pauses replay capture while it isn't on screen. */
function onAppState(state: AppStateStatus): void {
  replay.setActive(state === "active");
  if (state === "background") {
    void run(() => tracker.flush(true), undefined);
    void replay.flush().catch(() => undefined);
  }
}

/** Keeps replay's screen size ("sw", "sh") current, e.g. after a rotation. */
function noteScreenSize(): void {
  const { width, height } = Dimensions.get("screen");
  replay.setScreenSize(width, height);
}

/** The public API. Every method returns at once (work happens in order in the background) and never throws. */
export const Analytics = {
  /**
   * Start sending. Picks `ios` or `android` by the platform the app runs on; a platform without a site sends
   * nothing. Safe to call more than once: the latest site and host are used and one send timer runs.
   */
  configure(options: ConfigureOptions): void {
    void run(async () => {
      const site = Platform.OS === "ios" ? options?.ios : Platform.OS === "android" ? options?.android : undefined;
      if (!OS || !site?.siteId || !site.appId) return;
      const host = (options.host ?? DEFAULT_HOST).replace(/\/+$/, "");
      if (!ready) {
        await writes;
        const got = new Map(await AsyncStorage.multiGet(Object.values(KEY)));
        visitorCache = got.get(KEY.visitor) ?? null;
        queueCache = got.get(KEY.queue) ?? null;
        ready = true;
        let settings: ReplaySettings | null = null;
        try {
          const text = got.get(KEY.replay);
          settings = text ? parseSettings(JSON.parse(text)) : null;
        } catch {
          settings = null;
        }
        // Only an early opt-out is applied here; an early optIn() takes effect when its own queued step runs.
        const optedOut = optOutChosen === true || got.get(KEY.optOut) === "1";
        tracker.configure(site.siteId, site.appId, host);
        await tracker.setOptedOut(optedOut);
        replay.configure(site.siteId, site.appId, host, { settings, consent: got.get(KEY.consent) === "1" });
        // An optOut() or optIn() made while the line above was waiting wins over the value read here.
        // Again only an opt-out applies early; an optIn() opts back in through its own queued step.
        if (optOutChosen === true && !optedOut) await tracker.setOptedOut(true);
        replay.setOptedOut(optOutChosen ?? optedOut);
      } else {
        tracker.configure(site.siteId, site.appId, host);
        replay.configure(site.siteId, site.appId, host);
      }
      // Called again (another site, a test host): stop the earlier timer, or each call would add one.
      if (sendTimer) clearInterval(sendTimer);
      sendTimer = setInterval(() => void run(() => tracker.flush(), undefined), 10_000);
      if (!appStateSub) appStateSub = AppState.addEventListener("change", onAppState);
      if (!dimensionsSub) dimensionsSub = Dimensions.addEventListener("change", noteScreenSize);
      noteScreenSize();
      replay.setActive(AppState.currentState === "active" || AppState.currentState == null);
      syncReplayTimer();
    }, undefined);
  },

  /** A screen view (counted like a page view, path "/<name>"); also names the screen in replay. */
  screen(name: string): void {
    void run(async () => {
      replay.setScreen(String(name));
      await tracker.screen(String(name));
    }, undefined);
  },

  /** A named event, with optional properties (text, numbers, true/false) and revenue. */
  track(name: string, props: Record<string, unknown> = {}, money: Revenue = {}): void {
    void run(() => tracker.track(String(name), props ?? {}, money?.revenue, money?.currency), undefined);
  },

  /**
   * Forget the visitor ID and end the session (call it when someone signs out). Replay stops for the old
   * session and drops anything it hadn't sent; the next session gets a new visitor ID.
   */
  reset(): void {
    // Replay stops at once (not after a slow send ahead on the chain); it records again once the new session exists.
    try {
      replay.reset();
    } catch {
      // never break the app
    }
    void run(() => {
      tracker.reset();
    }, undefined).finally(() => replay.endReset());
  },

  /** Send what is queued now. Also done by itself when the app goes to the background. */
  flush(): Promise<void> {
    return run(async () => {
      await tracker.flush(true);
      await replay.flush();
    }, undefined);
  },

  /**
   * The person opted out: drop every waiting event and unsent replay chunk, send nothing and record nothing
   * until `optIn()`. Kept between app runs.
   */
  optOut(): void {
    applyOptOut(true);
  },

  /** Undo `optOut()`. Replay still needs consent (`setReplayConsent(true)`) and the site's replay switch. */
  optIn(): void {
    const mine = applyOptOut(false);
    void run(async () => {
      // Any optOut() or optIn() made after this one is the later choice: only the latest optIn() opts back in, so
      // events tracked between an optOut() and a later optIn() stay ignored.
      if (optChoice === mine) await tracker.setOptedOut(false);
    }, undefined);
  },

  /**
   * The person's consent to session replay, kept between app runs. Nothing is recorded until this is called with
   * true (in this run or an earlier one). false stops recording at once and drops every unsent chunk.
   */
  setReplayConsent(consent: boolean): void {
    // At once, like replayTap: a pending send on the chain must not keep capture running.
    try {
      replay.setConsent(consent === true);
      syncReplayTimer();
    } catch {
      // never break the app
    }
  },

  /**
   * The random visitor ID this app sends (null before `configure`), so a privacy request (access or erasure)
   * can name it.
   */
  getVisitorId(): Promise<string | null> {
    return run(() => tracker.currentVisitorId(), null);
  },

  /**
   * A finger going down at (x, y) points from the left top of React Native's root view (`pageX`, `pageY`), for replay; `MsReplayRoot` calls this, apps rarely need to. Taps
   * on a keypad the app draws, a private area or anything else shown grey are dropped.
   */
  replayTap(x: number, y: number): void {
    try {
      void replay.addTap(x, y).catch(() => undefined);
    } catch {
      // never break the app
    }
  },

  /** That finger leaving the screen (or its touch being cancelled); `MsReplayRoot` calls this. */
  replayTapEnd(): void {
    replay.touchEnded();
  },
};
