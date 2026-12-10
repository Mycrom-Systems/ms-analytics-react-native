/**
 * Tests for the public Analytics API wired to fake device parts (React Native, AsyncStorage, fetch and the native
 * capture module): withdrawing consent, opting out and reset() stop replay capture at once, even while a slow
 * events send is still running ahead of them on the call chain.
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
  // Events sends hang until the test lets them finish (a slow network); replay uploads answer at once.
  (globalThis as { fetch?: unknown }).fetch = jest.fn(async (url: string) => {
    if (url.endsWith("/v1/app/replay")) {
      replayPosts += 1;
    } else {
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

test.each([
  ["setReplayConsent(false)", () => Analytics.setReplayConsent(false)],
  ["optOut()", () => Analytics.optOut()],
  ["reset()", () => Analytics.reset()],
])("%s stops replay capture at once while a slow flush is pending", async (_name, stop) => {
  Analytics.configure({ ios: { siteId: "MS-APP00001", appId: "com.acme.shop" }, host: "https://h" });
  Analytics.screen("Home");
  await jest.advanceTimersByTimeAsync(3_000);
  expect(captures).toBeGreaterThan(0); // recording runs

  Analytics.flush(); // the events send hangs, holding up the call chain
  await jest.advanceTimersByTimeAsync(1_000);
  expect(pendingSends.length).toBeGreaterThan(0);

  stop();
  const before = captures;
  await jest.advanceTimersByTimeAsync(5_000);
  expect(captures).toBe(before); // no frame captured after the call
  expect(replayPosts).toBe(0); // and the unsent chunk was dropped, never uploaded
  expect(pendingSends.length).toBeGreaterThan(0); // all while the flush was still pending
});
