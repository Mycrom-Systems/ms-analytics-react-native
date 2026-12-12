/**
 * Tests for the public Analytics API wired to fake device parts (React Native, AsyncStorage, fetch and the native
 * capture module): withdrawing consent, opting out and reset() stop replay capture at once, and the consent and
 * opt-out flags are written to storage at once, even while a slow events send is still running ahead of them on the
 * call chain.
 */
import type { Analytics as AnalyticsApi } from "../Analytics";

/** Values in the fake AsyncStorage, by key. */
const storage = new Map<string, string>();
/** How many times the fake native module was asked for a frame. */
let captures = 0;
/** Replay chunk uploads seen by the fake fetch. */
let replayPosts = 0;
/** Resolvers for events sends (/v1/app) that are still hanging. */
let pendingSends: Array<() => void> = [];
/** Names of the events ("nm") in every events send the fake fetch received. */
let eventNames: string[] = [];

jest.mock(
  "react-native",
  () => ({
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    Dimensions: { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove: () => undefined }) },
    NativeModules: {
      MsReplayCapture: {
        capture: async () => {
          captures += 1;
          return { n: [{ k: "text", x: 0, y: 0, w: 100, h: 20, fg: "#111111", fs: 17, tx: `frame ${captures}` }] };
        },
      },
    },
    Platform: { OS: "ios", Version: "17.2", constants: {} },
  }),
  { virtual: true },
);

jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    multiGet: async (keys: string[]) => keys.map((k) => [k, storage.get(k) ?? null]),
    setItem: async (k: string, v: string) => void storage.set(k, v),
    removeItem: async (k: string) => void storage.delete(k),
  },
}));

let Analytics: typeof AnalyticsApi;

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  storage.clear();
  storage.set("@metricsensei/analytics:replay-settings", JSON.stringify({ on: true, sample: 100, maskText: false }));
  storage.set("@metricsensei/analytics:replay-consent", "1");
  captures = 0;
  replayPosts = 0;
  pendingSends = [];
  eventNames = [];
  // Events sends hang until the test lets them finish (a slow network); replay uploads answer at once.
  (globalThis as { fetch?: unknown }).fetch = jest.fn(async (url: string, init: { body: string }) => {
    if (url.endsWith("/v1/app/replay")) {
      replayPosts += 1;
    } else {
      for (const e of (JSON.parse(init.body).ev ?? []) as Array<{ nm?: string }>) if (e.nm) eventNames.push(e.nm);
      await new Promise<void>((resolve) => pendingSends.push(resolve));
    }
    return { status: 202, headers: { get: () => null }, text: async () => "" };
  });
  Analytics = (require("../Analytics") as { Analytics: typeof AnalyticsApi }).Analytics;
});

afterEach(() => {
  for (const resolve of pendingSends) resolve();
  jest.clearAllTimers();
  jest.useRealTimers();
});

/** Starts recording, then holds up the call chain with an events send that hangs until `finishSends`. */
async function recordThenHang(): Promise<void> {
  Analytics.configure({ ios: { siteId: "MS-APP00001", appId: "com.acme.shop" }, host: "https://h" });
  Analytics.screen("Home");
  await jest.advanceTimersByTimeAsync(3_000);
  expect(captures).toBeGreaterThan(0); // recording runs
  Analytics.flush(); // the events send hangs, holding up the call chain
  await jest.advanceTimersByTimeAsync(1_000);
  expect(pendingSends.length).toBeGreaterThan(0);
}

/** Lets every hanging events send (and any that follow) finish, until `done` settles. */
async function finishSends(done: Promise<unknown>): Promise<void> {
  let settled = false;
  void done.finally(() => (settled = true));
  for (let i = 0; i < 100 && !settled; i++) {
    for (const resolve of pendingSends.splice(0)) resolve();
    await jest.advanceTimersByTimeAsync(10);
  }
  expect(settled).toBe(true);
}

test.each([
  ["setReplayConsent(false)", () => Analytics.setReplayConsent(false)],
  ["optOut()", () => Analytics.optOut()],
  ["reset()", () => Analytics.reset()],
])("%s stops replay capture at once while a slow flush is pending", async (_name, stop) => {
  await recordThenHang();
  stop();
  const before = captures;
  await jest.advanceTimersByTimeAsync(15_000); // longer than a chunk (CHUNK_MS)
  expect(captures).toBe(before); // no frame captured after the call
  expect(pendingSends.length).toBeGreaterThan(0); // all while the flush was still pending
  // The frames recorded before the call were dropped: a flush (which closes and uploads the open chunk) sends none.
  await finishSends(Analytics.flush());
  expect(replayPosts).toBe(0);
});

test("setReplayConsent and optOut/optIn are written to storage at once, the last call winning", async () => {
  await recordThenHang();
  Analytics.setReplayConsent(false);
  Analytics.optOut();
  await jest.advanceTimersByTimeAsync(0);
  expect(pendingSends.length).toBeGreaterThan(0); // the chain is still held up
  expect(storage.get("@metricsensei/analytics:replay-consent")).toBe("0");
  expect(storage.get("@metricsensei/analytics:opt-out")).toBe("1");

  Analytics.setReplayConsent(true);
  Analytics.setReplayConsent(false);
  Analytics.optIn();
  Analytics.optOut();
  Analytics.optIn();
  await jest.advanceTimersByTimeAsync(0);
  expect(storage.get("@metricsensei/analytics:replay-consent")).toBe("0");
  expect(storage.has("@metricsensei/analytics:opt-out")).toBe(false);
});

test("optIn() then optOut() while the chain is busy: the opt-out wins for events too", async () => {
  await recordThenHang();
  Analytics.optIn();
  Analytics.optOut();
  Analytics.track("after");
  await finishSends(Analytics.flush());
  expect(eventNames).not.toContain("after");
  expect(storage.get("@metricsensei/analytics:opt-out")).toBe("1");
});

test("optIn(), optOut(), track(), optIn() while the chain is busy: the event tracked while opted out is not sent", async () => {
  // The first optIn()'s queued step must not opt back in early: only the latest optIn() may, after "between".
  await recordThenHang();
  Analytics.optIn();
  Analytics.optOut();
  Analytics.track("between");
  Analytics.optIn();
  Analytics.track("later");
  await finishSends(Analytics.flush());
  expect(eventNames).not.toContain("between");
  expect(eventNames).toContain("later");
  expect(storage.has("@metricsensei/analytics:opt-out")).toBe(false);
});
