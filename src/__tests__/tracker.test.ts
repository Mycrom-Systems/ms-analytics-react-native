/**
 * Unit tests for Tracker (the SDK's event logic), ported case by case from the Android SDK's TrackerTest.kt 1.3.0:
 * batches as /v1/app reads them, sessions, the queue's limits, retries after failed sends and the SDK's own
 * failure reports; plus the React Native additions (lib, replay settings, opt-out). A fake clock and a fake
 * sender stand in for the device.
 */
import { Tracker } from "../tracker";
import type { Answer, Json, QueueStore, Sender, VisitorStore } from "../tracker";
import { SDK_VERSION } from "../version";

/** One request the fake sender received. */
interface Sent {
  url: string;
  body: Json;
}

let now: number;
let sent: Sent[];
/** The status the fake service answers with; null means offline. */
let answer: number | null;
/** The Retry-After the fake service gives with its answer, in milliseconds. */
let retryAfter: number | null;
/** The JSON body the fake service answers with. */
let answerJson: unknown;
let store: VisitorStore & { saved: string | null };
/** The fake saved-queue file: `file` is its text, null when there is none. */
let disk: QueueStore & { file: string | null; writes: number };
let settingsSeen: unknown[];
let tracker: Tracker;

/** The fake sender: records each request (as JSON round-tripped) and answers `answer`. */
const sender: Sender = async (url, body) => {
  sent.push({ url, body: JSON.parse(JSON.stringify(body)) });
  return answer === null ? null : ({ code: answer, retryAfterMs: retryAfter, json: answerJson } as Answer);
};

/** A tracker sharing this test's clock, sender and stores, not configured yet (a new "app run"). */
function newTracker(send: Sender = sender): Tracker {
  return new Tracker({
    clock: () => now,
    send,
    visitors: store,
    saved: disk,
    os: "Android",
    osVersion: "15",
    language: () => "en-US",
    onReplaySettings: (r) => settingsSeen.push(r),
  });
}

/** Batches sent to /v1/app (not failure reports). */
const batches = () => sent.filter((s) => s.url.endsWith("/v1/app")).map((s) => s.body);
/** Failure reports sent to /v1/errors. */
const reports = () => sent.filter((s) => s.url.endsWith("/v1/errors")).map((s) => s.body);
/** The events of a batch. */
const ev = (b: Json) => b["ev"] as Json[];

beforeEach(() => {
  now = 1_700_000_000_000;
  sent = [];
  answer = 202;
  retryAfter = null;
  answerJson = { accepted: 1 };
  settingsSeen = [];
  store = {
    saved: null,
    get() {
      return this.saved;
    },
    set(id) {
      this.saved = id;
    },
    clear() {
      this.saved = null;
    },
  };
  disk = {
    file: null,
    writes: 0,
    load() {
      return this.file;
    },
    save(text) {
      this.file = text;
      this.writes += 1;
    },
  };
  tracker = newTracker();
  tracker.configure("MS-APP00001", "com.acme.shop", "https://analytics.api.dev.metricsensei.com");
});

test("a batch has the fields v1 app reads and each event its age", async () => {
  await tracker.screen("Home Page");
  now += 1500;
  await tracker.track("Purchase", { plan: "pro", seats: 3, trial: true }, 49.9, "USD");
  await tracker.flush();
  const [body] = batches();
  expect(batches()).toHaveLength(1);
  expect(body["site"]).toBe("MS-APP00001");
  expect(body["app"]).toBe("com.acme.shop");
  expect(body["os"]).toBe("Android");
  expect(body["lang"]).toBe("en-US");
  expect(body["sv"]).toBe(SDK_VERSION);
  expect(body["lib"]).toBe("react-native");
  expect(body["v"]).toBe(1);
  expect(body["sid"]).toMatch(/^[0-9a-f]{32}$/);
  expect(body["vid"]).toMatch(/^[0-9a-f]{32}$/);
  expect(Object.keys(body).sort()).toEqual(["app", "b", "ev", "lang", "lib", "os", "sid", "site", "sv", "v", "vid"]);
  const [pv, e] = ev(body);
  expect(pv["t"]).toBe("pv");
  expect(pv["p"]).toBe("/Home-Page");
  expect(pv["n"]).toBe(1);
  expect(pv["o"]).toBe(1500);
  expect(pv).not.toHaveProperty("at");
  expect(Object.keys(pv).sort()).toEqual(["id", "n", "o", "p", "t"]);
  expect(e["nm"]).toBe("Purchase");
  expect(e["p"]).toBe("/Home-Page");
  expect(e["o"]).toBe(0);
  expect(Object.keys(e).sort()).toEqual(["id", "nm", "o", "p", "pr", "t"]);
  expect(e["pr"]).toEqual({ plan: "pro", seats: 3, trial: true, revenue: 49.9, currency: "USD" });
  expect(tracker.queued).toBe(0);
});

test("numbers JSON can't hold (and other types) are left out instead of failing the event", async () => {
  await tracker.track("Odd", { bad: NaN, inf: Infinity, ok: 1, obj: { a: 1 }, nil: null }, NaN, null);
  await tracker.flush();
  expect(Object.keys(ev(batches()[0])[0]["pr"] as Json)).toEqual(["ok"]);
});

test("the second screen of a session marks it not a bounce, once", async () => {
  await tracker.screen("A");
  await tracker.screen("B");
  await tracker.screen("C");
  await tracker.flush();
  const e = ev(batches()[0]);
  expect(e[0]).not.toHaveProperty("nb");
  expect(e[1]["nb"]).toBe(1);
  expect(e[2]).not.toHaveProperty("nb");
});

test("30 minutes without activity starts a new session, sent in its own batch", async () => {
  await tracker.screen("A");
  now += Tracker.SESSION_MS + 1;
  await tracker.screen("B");
  await tracker.flush();
  const b = batches();
  expect(b).toHaveLength(2);
  expect(b[0]["sid"]).not.toBe(b[1]["sid"]);
  expect(ev(b[1])[0]["n"]).toBe(1);
});

test("reset makes a new visitor but queued events keep the one they were tracked as", async () => {
  await tracker.screen("A");
  tracker.reset();
  await tracker.screen("B");
  await tracker.flush();
  const b = batches();
  expect(b).toHaveLength(2);
  expect(b[0]["vid"]).not.toBe(b[1]["vid"]);
  expect(b[1]["vid"]).toBe(store.saved);
});

test("the visitor ID is kept between runs", async () => {
  store.saved = "b".repeat(32);
  await tracker.screen("A");
  await tracker.flush();
  expect(batches()[0]["vid"]).toBe("b".repeat(32));
});

test("events from before configure wait and then go with the saved visitor", async () => {
  const early = newTracker();
  store.saved = "c".repeat(32);
  await early.screen("A");
  await early.flush();
  expect(sent).toHaveLength(0);
  early.configure("MS-APP00001", "com.acme.shop", "https://h");
  await early.flush();
  expect(batches()[0]["vid"]).toBe("c".repeat(32));
});

test("20 waiting events send at once and batches hold at most 50", async () => {
  for (let i = 0; i < 19; i++) await tracker.track(`e${i}`, {});
  expect(sent).toHaveLength(0);
  await tracker.track("e19", {});
  expect(batches()).toHaveLength(1);
  expect(ev(batches()[0])).toHaveLength(20);
  sent = [];
  answer = null; // offline, so events pile up past one batch
  for (let i = 0; i < 120; i++) await tracker.track(`x${i}`, {});
  answer = 202;
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  expect(batches().every((b) => ev(b).length <= Tracker.MAX_BATCH)).toBe(true);
  expect(batches().slice(1).reduce((n, b) => n + ev(b).length, 0)).toBe(120);
  expect(tracker.queued).toBe(0);
});

test("offline keeps the events and retries after a growing wait", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  expect(sent).toHaveLength(1);
  expect(tracker.queued).toBe(1);
  await tracker.flush(); // inside the wait: no request
  expect(sent).toHaveLength(1);
  now += Tracker.FIRST_RETRY_MS;
  await tracker.flush();
  expect(sent).toHaveLength(2);
  now += Tracker.FIRST_RETRY_MS; // the second wait is twice as long
  await tracker.flush();
  expect(sent).toHaveLength(2);
  now += Tracker.FIRST_RETRY_MS;
  answer = 202;
  await tracker.flush();
  expect(sent).toHaveLength(3);
  expect(tracker.queued).toBe(0);
  expect(reports()).toHaveLength(0); // being offline is never reported
});

test("the wait never goes past five minutes", async () => {
  answer = null;
  await tracker.screen("A");
  for (let i = 0; i < 12; i++) {
    await tracker.flush();
    now += Tracker.MAX_RETRY_MS;
  }
  expect(sent).toHaveLength(12);
});

test("429 and 5xx keep the batch, a 5xx is reported once per run of failures", async () => {
  await tracker.screen("A");
  answer = 429;
  await tracker.flush();
  expect(tracker.queued).toBe(1);
  expect(reports()).toHaveLength(0);
  answer = 503;
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  expect(tracker.queued).toBe(1);
  expect(reports()).toHaveLength(0); // the 503s came after a 429 in the same run of failures
  answer = 202;
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  answer = 500;
  await tracker.screen("B");
  await tracker.flush();
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  expect(reports()).toHaveLength(1);
  expect(reports()[0]["name"]).toBe("http_500");
});

test("a refusal drops the batch and is reported without anything about the person", async () => {
  answer = 404;
  await tracker.screen("A");
  await tracker.flush();
  expect(tracker.queued).toBe(0);
  const r = reports();
  expect(r).toHaveLength(1);
  expect(r[0]).toEqual({
    v: 1,
    src: "react-native",
    sv: SDK_VERSION,
    where: "flush",
    name: "http_404",
    msg: "The service refused a batch with HTTP 404",
    site: "MS-APP00001",
    os: "Android 15",
  });
});

test("at most three reports an app run", async () => {
  answer = 400;
  for (let i = 0; i < 5; i++) {
    await tracker.screen(`S${i}`);
    await tracker.flush();
  }
  expect(reports()).toHaveLength(3);
});

test("the queue keeps the newest 1000 events", async () => {
  answer = null;
  await tracker.flush(); // nothing queued: no request, no wait
  await tracker.track("first", {});
  await tracker.flush(); // starts the wait, so pushes don't send
  for (let i = 0; i < Tracker.MAX_QUEUE + 10; i++) await tracker.track(`e${i}`, {});
  expect(tracker.queued).toBe(Tracker.MAX_QUEUE);
  answer = 202;
  now += Tracker.MAX_RETRY_MS;
  await tracker.flush();
  // batches[0] was the offline try; the oldest 11 ("first", e0..e9) were dropped.
  expect(ev(batches()[1])[0]["nm"]).toBe("e10");
});

test("events older than 86,000 seconds are dropped, not sent with a wrong time", async () => {
  answer = null;
  await tracker.screen("Old");
  await tracker.flush();
  now += Tracker.MAX_AGE_MS + 1;
  await tracker.screen("New");
  answer = 202;
  await tracker.flush();
  const e = ev(batches()[batches().length - 1]);
  expect(e).toHaveLength(1);
  expect(e[0]["p"]).toBe("/New");
});

test("configure again clears the wait so a new host is tried at once", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  answer = 202;
  tracker.configure("MS-APP00001", "com.acme.shop", "https://analytics.api.metricsensei.com");
  await tracker.flush();
  expect(sent[sent.length - 1].url).toBe("https://analytics.api.metricsensei.com/v1/app");
  expect(tracker.queued).toBe(0);
});

test("a forced flush tries at once despite the wait, the timer's doesn't", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  await tracker.flush();
  expect(sent).toHaveLength(1);
  answer = 202;
  await tracker.flush(true);
  expect(sent).toHaveLength(2);
  expect(tracker.queued).toBe(0);
});

test("waiting events survive a restart and go out after configure", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  expect(disk.file).toContain("/A");
  expect(disk.file).not.toContain('"p":"/A","o"'); // saved without an offset
  const next = newTracker();
  await next.screen("B"); // tracked before configure in the new run: goes after the saved one
  answer = 202;
  now += 1000;
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  await next.flush();
  const pages = batches().flatMap((b) => ev(b).map((e) => e["p"]));
  expect(pages).toEqual(["/A", "/A", "/B"]); // the offline try, then the restored one, then the new one
  expect(new Set(batches().slice(1).map((b) => b["sid"])).size).toBe(2); // two sessions, two batches
  expect(disk.file).toBeNull(); // everything sent: the saved copy is gone
});

test("the file is written once per flush, not per event", async () => {
  for (let i = 0; i < 5; i++) await tracker.track(`e${i}`, {});
  expect(disk.writes).toBe(0);
  answer = null;
  await tracker.flush();
  expect(disk.writes).toBe(1);
  await tracker.flush(); // nothing changed
  expect(disk.writes).toBe(1);
});

test("a saved file that can't be read is dropped", () => {
  disk.file = "{not json";
  const next = newTracker();
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  expect(disk.file).toBeNull();
  expect(next.queued).toBe(0);
});

test("saved events too old to send are dropped after a restart", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  now += Tracker.MAX_AGE_MS + 1;
  answer = 202;
  const next = newTracker();
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  await next.flush();
  expect(batches()).toHaveLength(1); // only the first offline try
  expect(disk.file).toBeNull();
});

test("reset before configure still forgets the saved visitor", async () => {
  store.saved = "d".repeat(32);
  const next = newTracker();
  next.reset(); // the store isn't ready yet on a device: AsyncStorage is read by configure()
  store.saved = "d".repeat(32); // stands in for the copy a real store couldn't clear yet
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  await next.screen("A");
  await next.flush();
  const vid = batches()[0]["vid"];
  expect(vid).not.toBe("d".repeat(32));
  expect(vid).toBe(store.saved);
});

test("every event has its own ID and every batch one ID", async () => {
  await tracker.screen("A");
  await tracker.track("e", {});
  await tracker.flush();
  const body = batches()[0];
  expect(body["b"]).toMatch(/^[0-9a-f]{32}$/);
  const ids = ev(body).map((e) => e["id"] as string);
  expect(ids.every((id) => /^[0-9a-f]{16}$/.test(id))).toBe(true);
  expect(ids[0]).not.toBe(ids[1]);
  await tracker.screen("B");
  await tracker.flush();
  expect(batches()[0]["b"]).not.toBe(batches()[1]["b"]);
});

test("a retried batch keeps its ID and its members, even with new events waiting", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.screen("B");
  await tracker.flush();
  await tracker.screen("C"); // same session: would join the batch if it weren't fixed
  answer = 202;
  await tracker.flush(true);
  const b = batches();
  expect(b).toHaveLength(3);
  expect(b[0]["b"]).toBe(b[1]["b"]);
  expect(ev(b[0])[0]["id"]).toBe(ev(b[1])[0]["id"]);
  expect(ev(b[1])).toHaveLength(2);
  expect(ev(b[2])[0]["p"]).toBe("/C");
  expect(b[1]["b"]).not.toBe(b[2]["b"]);
});

test("a new batch ID is saved before the send, so a kill mid-send resends it under the same ID", async () => {
  // The app is killed while the first request is in flight: the saved queue is whatever was saved by then.
  let fileAtSend: string | null = null;
  let seen = false;
  const dying = newTracker(async (url, body) => {
    if (url.endsWith("/v1/app") && !seen) {
      seen = true;
      fileAtSend = disk.file;
    }
    sent.push({ url, body: JSON.parse(JSON.stringify(body)) });
    return null;
  });
  dying.configure("MS-APP00001", "com.acme.shop", "https://analytics.api.dev.metricsensei.com");
  for (let i = 0; i < 3; i++) await dying.screen(`S${i}`);
  sent = [];
  await dying.flush(true);
  const firstId = batches()[0]["b"] as string;
  expect(fileAtSend).toContain(firstId);

  disk.file = fileAtSend;
  sent = [];
  answer = 202;
  tracker = newTracker();
  tracker.configure("MS-APP00001", "com.acme.shop", "https://analytics.api.dev.metricsensei.com");
  await tracker.flush(true);
  expect(batches()).toHaveLength(1);
  expect(batches()[0]["b"]).toBe(firstId);
  expect(ev(batches()[0])).toHaveLength(3);
});

test("the batch ID is on disk before the send even when the store writes asynchronously", async () => {
  let onDisk: string | null = null;
  let fileAtSend: string | null = "unset";
  const slowDisk: QueueStore = {
    load: () => onDisk,
    save: (text) => new Promise<void>((resolve) => setTimeout(() => ((onDisk = text), resolve()), 5)),
  };
  const t = new Tracker({
    clock: () => now,
    send: async () => {
      fileAtSend = onDisk;
      return null;
    },
    visitors: store,
    saved: slowDisk,
    os: "iOS",
    osVersion: "17.2",
    language: () => "en-US",
  });
  t.configure("MS-APP00001", "com.acme.shop", "https://h");
  await t.screen("A");
  await t.flush();
  expect(fileAtSend).not.toBeNull();
  expect(fileAtSend).toMatch(/"b":"[0-9a-f]{32}"/);
});

test("a batch keeps its ID across a restart", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  const first = batches()[0];
  const next = newTracker();
  answer = 202;
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  await next.flush();
  const last = batches()[batches().length - 1];
  expect(last["b"]).toBe(first["b"]);
  expect(ev(last)[0]["id"]).toBe(ev(first)[0]["id"]);
});

test("a duplicate answer finishes the batch", async () => {
  await tracker.screen("A");
  answer = 202;
  answerJson = { accepted: 0, duplicate: true }; // the service already counted this batch
  await tracker.flush();
  expect(tracker.queued).toBe(0);
  expect(reports()).toHaveLength(0);
});

test("409 in progress is retried after the service's Retry-After and never reported", async () => {
  await tracker.screen("A");
  answer = 409;
  retryAfter = 30_000;
  await tracker.flush();
  expect(tracker.queued).toBe(1);
  now += Tracker.FIRST_RETRY_MS; // our own wait is over, the service's isn't
  await tracker.flush();
  expect(sent).toHaveLength(1);
  now += 20_000;
  answer = 202;
  retryAfter = null;
  await tracker.flush();
  expect(sent).toHaveLength(2);
  expect(batches()[0]["b"]).toBe(batches()[1]["b"]);
  expect(tracker.queued).toBe(0);
  expect(reports()).toHaveLength(0);
});

test("a Retry-After longer than an hour is capped", async () => {
  await tracker.screen("A");
  answer = 503;
  retryAfter = 24 * 3600 * 1000;
  await tracker.flush();
  answer = 202;
  now += Tracker.MAX_RETRY_AFTER_MS;
  await tracker.flush();
  expect(tracker.queued).toBe(0);
});

test("nothing is sent before configure", async () => {
  const t = newTracker();
  for (let i = 0; i < 25; i++) await t.track("e", {});
  await t.flush();
  expect(sent).toHaveLength(0);
  expect(store.saved).toBeNull();
});

test("the replay field of a 2xx answer is passed on; absent means off; refusals and odd bodies change nothing", async () => {
  answerJson = { accepted: 1, replay: { on: true, sample: 50, maskText: false } };
  await tracker.screen("A");
  await tracker.flush();
  answerJson = { accepted: 1 };
  await tracker.screen("B");
  await tracker.flush();
  answerJson = "not an object";
  await tracker.screen("C");
  await tracker.flush();
  answer = 400;
  answerJson = { replay: { on: true, sample: 100, maskText: false } };
  await tracker.screen("D");
  await tracker.flush();
  expect(settingsSeen).toEqual([{ on: true, sample: 50, maskText: false }, undefined]);
});

test("opting out drops waiting events and their saved copy and ignores new ones until opted in", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  expect(disk.file).not.toBeNull();
  await tracker.setOptedOut(true);
  expect(tracker.queued).toBe(0);
  expect(disk.file).toBeNull();
  answer = 202;
  await tracker.screen("B");
  await tracker.track("e", {});
  await tracker.flush(true);
  expect(batches()).toHaveLength(1); // only the offline try from before
  await tracker.setOptedOut(false);
  await tracker.screen("C");
  await tracker.flush(true);
  expect(ev(batches()[1])[0]["p"]).toBe("/C");
});

test("opted out before configure: the saved queue of an earlier run is dropped too", async () => {
  answer = null;
  await tracker.screen("A");
  await tracker.flush();
  const next = newTracker();
  await next.setOptedOut(true);
  next.configure("MS-APP00001", "com.acme.shop", "https://h");
  expect(next.queued).toBe(0);
  await next.flush();
  expect(disk.file).toBeNull();
});

test("an opt-out while a send is in flight ends the flush; new events after opting back in stay queued", async () => {
  answer = null;
  for (let i = 0; i < Tracker.MAX_BATCH * 3; i++) await tracker.track(`e${i}`, {});
  await tracker.flush();
  sent = [];
  answer = 202;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  tracker = newTracker(async (url, body) => {
    const out = await sender(url, body);
    await gate;
    return out;
  });
  tracker.configure("MS-APP00001", "com.acme.shop", "https://h");
  const flushed = tracker.flush(true);
  while (sent.length < 1) await Promise.resolve();
  await tracker.setOptedOut(true); // the first batch is still in flight
  await tracker.setOptedOut(false);
  await tracker.track("after", {});
  release();
  await flushed;
  expect(batches()).toHaveLength(1); // nothing queued before the opt-out was sent after it
  expect(tracker.queued).toBe(1); // and the event tracked after opting back in wasn't removed with the old batch
});
