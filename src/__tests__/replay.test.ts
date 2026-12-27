/**
 * Unit tests for the replay controller: when it records (settings, consent, sampling, opt-out), cadence and
 * chunking, the chunk body's fields, the in-memory buffer and every upload answer the contract lists. A fake
 * clock, a fake capture module and a fake sender stand in for the device.
 */
import { ReplayController, cleanNodes, parseSettings, utf8Length } from "../replay";
import type { ReplayPrefs, ReplaySettings } from "../replay";
import type { Answer, Json } from "../tracker";
import { SDK_VERSION } from "../version";

/** Session IDs with known buckets: "0"x32 is bucket 42, "f"x32 is bucket 86. */
const SID_42 = "0".repeat(32);
const SID_86 = "f".repeat(32);
const VID = "a".repeat(32);
const ON: ReplaySettings = { on: true, sample: 100, maskText: false };

let now: number;
let sid: string;
let captures: number;
/** What the fake capture returns next; a function so each call can differ. */
let frame: () => unknown;
let sent: Array<{ url: string; body: Json }>;
let answer: Answer | null;
let prefs: ReplayPrefs & { settings: ReplaySettings | null | "unset"; consent: boolean | "unset" };
let replay: ReplayController;
let counter: number;
/** While set, every send waits for it after being recorded (an upload in flight on a slow network). */
let hold: Promise<void> | null;

/** A frame with one text node whose text changes with `label`, so every capture is a changed screen. */
function screenWith(label: string): unknown {
  return {
    at: 0,
    s: "", ox: 0, oy: 0,
    n: [
      { k: "box", x: 0, y: 0, w: 390, h: 844, bg: "#ffffff" },
      { k: "text", x: 16, y: 60, w: 200, h: 20, fg: "#111111", fs: 17, tx: label },
    ],
  };
}

/** A controller with this test's fakes, configured with `settings` and `consent` as if kept from an earlier run. */
function make(settings: ReplaySettings | null, consent: boolean): ReplayController {
  const r = new ReplayController({
    clock: () => now,
    capture: async () => {
      captures += 1;
      return frame();
    },
    send: async (url, body) => {
      sent.push({ url, body: JSON.parse(JSON.stringify(body)) });
      if (hold) await hold;
      return answer;
    },
    session: () => ({ sid, vid: VID }),
    prefs,
    os: "iOS",
    randomHex: (n) => "1".repeat(n),
  });
  r.configure("MS-APP00001", "com.acme.shop", "https://h", { settings, consent });
  if (settings) r.applySettings(settings); // the site's answer in this run
  r.setScreenSize(390, 844);
  r.setScreen("Home");
  return r;
}

/** Runs `seconds` timer ticks, one second apart. */
async function run(seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    await replay.tick();
    now += 1000;
  }
}

beforeEach(() => {
  now = 1_700_000_000_000;
  sid = SID_42;
  captures = 0;
  counter = 0;
  hold = null;
  frame = () => screenWith(`label ${counter++}`);
  sent = [];
  answer = { code: 202, json: { ok: true } };
  prefs = {
    settings: "unset",
    consent: "unset",
    saveSettings(s) {
      this.settings = s;
    },
    saveConsent(c) {
      this.consent = c;
    },
  };
  replay = make(ON, true);
});

test("a chunk goes out after 10 seconds with exactly the contract's fields", async () => {
  await run(11);
  expect(sent).toHaveLength(1);
  const { url, body } = sent[0];
  expect(url).toBe("https://h/v1/app/replay");
  expect(Object.keys(body).sort()).toEqual(
    ["app", "frames", "lib", "os", "seq", "sh", "sid", "site", "st", "sv", "sw", "tab", "taps", "vid", "wv"].sort(),
  );
  expect(body).toMatchObject({
    wv: 1,
    site: "MS-APP00001",
    app: "com.acme.shop",
    sid: SID_42,
    vid: VID,
    tab: "11111111",
    seq: 0,
    st: 1_700_000_000_000,
    os: "iOS",
    lib: "react-native",
    sv: SDK_VERSION,
    sw: 390,
    sh: 844,
  });
  const frames = body["frames"] as Json[];
  expect(frames).toHaveLength(10);
  expect(Object.keys(frames[0]).sort()).toEqual(["at", "n", "s"]);
  expect(frames[0]["s"]).toBe("Home");
  expect(frames[1]["at"] as number).toBeGreaterThanOrEqual((frames[0]["at"] as number) + 1000);
});

test("consent off: nothing is captured or sent", async () => {
  replay = make(ON, false);
  await run(30);
  expect(captures).toBe(0);
  expect(sent).toHaveLength(0);
  expect(replay.wanted).toBe(false);
});

test("first launch (no settings yet) records nothing until an answer says on", async () => {
  replay = make(null, true);
  await run(15);
  expect(captures).toBe(0);
  replay.applySettings({ on: true, sample: 100, maskText: false });
  expect(prefs.settings).toEqual(ON);
  await run(11);
  expect(captures).toBeGreaterThan(0);
  expect(sent).toHaveLength(1);
});

test("an answer without replay (or with on false) stops at once and drops the buffer", async () => {
  await run(5);
  replay.applySettings(undefined);
  expect(prefs.settings).toBeNull();
  await run(20);
  expect(sent).toHaveLength(0);
  replay.applySettings({ on: true, sample: 100, maskText: false });
  await run(5);
  replay.applySettings({ on: false, sample: 100, maskText: false });
  await replay.flush();
  expect(sent).toHaveLength(0);
});

test("setReplayConsent(false) stops at once, drops the unsent chunks and is kept", async () => {
  answer = null; // offline: chunks wait in memory
  await run(25);
  expect(replay.unsentChunks).toBeGreaterThan(0);
  replay.setConsent(false);
  expect(prefs.consent).toBe(false);
  expect(replay.unsentChunks).toBe(0);
  const before = captures;
  answer = { code: 202 };
  await run(30);
  expect(captures).toBe(before);
  sent = [];
  await replay.flush();
  expect(sent).toHaveLength(0);
});

test("consent given again in the same session carries on with the next seq and the same start", async () => {
  await run(11);
  const first = sent[sent.length - 1].body;
  replay.setConsent(false);
  replay.setConsent(true);
  await run(12);
  const again = sent[sent.length - 1].body;
  expect(again["seq"]).toBeGreaterThan(first["seq"] as number);
  expect(again["st"]).toBe(first["st"]);
});

test("opt-out and reset drop the buffer", async () => {
  answer = null;
  await run(25);
  replay.setOptedOut(true);
  expect(replay.unsentChunks).toBe(0);
  const before = captures;
  await run(5);
  expect(captures).toBe(before);
  replay.setOptedOut(false);
  await run(25);
  expect(replay.unsentChunks).toBeGreaterThan(0);
  replay.reset();
  expect(replay.unsentChunks).toBe(0);
});

test("a frame captured while consent was withdrawn is thrown away", async () => {
  frame = () => {
    replay.setConsent(false);
    return screenWith("late");
  };
  await run(1);
  replay.setConsent(true);
  frame = () => null;
  await replay.flush();
  expect(sent).toHaveLength(0);
});

test("sampling: a session is recorded only when bucket('r' + sid) < sample", async () => {
  replay = make({ on: true, sample: 42, maskText: false }, true); // SID_42's bucket is 42: not recorded
  await run(12);
  expect(captures).toBe(0);
  replay = make({ on: true, sample: 43, maskText: false }, true);
  await run(12);
  expect(sent).toHaveLength(1);
  sent = [];
  sid = SID_86; // a new session with bucket 86: not recorded at 43
  const before = captures;
  await run(12);
  expect(captures).toBe(before);
});

test("frames are kept at most once a second and only when the screen changed", async () => {
  frame = () => screenWith("same");
  await run(11);
  expect(captures).toBe(11);
  const frames = sent[0].body["frames"] as Json[];
  expect(frames).toHaveLength(1);
  await replay.tick(); // same second as the last tick: no capture
  await replay.tick();
  expect(captures).toBe(12);
  replay.setScreen("Cart"); // a new screen name is a change even with the same nodes
  now += 1000;
  await replay.tick();
  await replay.flush();
  expect((sent[1].body["frames"] as Json[])[0]["s"]).toBe("Cart");
});

test("410 stops this session and drops the buffer; a new session records again", async () => {
  answer = null;
  await run(11); // chunk 0 waits for its retry
  answer = { code: 410, json: { stop: true } };
  await run(11); // retry gets 410
  expect(replay.unsentChunks).toBe(0);
  const n = sent.length;
  const before = captures;
  await run(25);
  expect(captures).toBe(before);
  expect(sent).toHaveLength(n);
  answer = { code: 202 };
  sid = "1".repeat(32); // bucket of "r111..." is below 100
  await run(11);
  expect(sent.length).toBe(n + 1);
  expect(sent[n].body["seq"]).toBe(0);
  expect(sent[n].body["sid"]).toBe("1".repeat(32));
});

test("404 stops replay for this app run", async () => {
  answer = { code: 404 };
  await run(11);
  expect(sent).toHaveLength(1);
  expect(replay.wanted).toBe(false);
  sid = "1".repeat(32);
  await run(30);
  expect(sent).toHaveLength(1);
});

test("400 and 413 drop just that chunk", async () => {
  answer = { code: 413 };
  await run(11);
  expect(replay.unsentChunks).toBe(0);
  answer = { code: 202 };
  await run(10);
  expect(sent).toHaveLength(2);
  expect(sent[1].body["seq"]).toBe(1);
});

test("no answer, 408, 429 or 5xx: one retry after 10 s (or Retry-After), then the chunk is dropped", async () => {
  answer = { code: 503 };
  await run(11);
  expect(sent).toHaveLength(1);
  expect(replay.unsentChunks).toBe(1);
  await run(9); // the retry waits 10 s
  expect(sent.filter((s) => s.body["seq"] === 0)).toHaveLength(1);
  await run(2);
  expect(sent.filter((s) => s.body["seq"] === 0)).toHaveLength(2); // retried once
  await run(30);
  expect(sent.filter((s) => s.body["seq"] === 0)).toHaveLength(2); // and then dropped

  replay = make(ON, true);
  sent = [];
  answer = { code: 429, retryAfterMs: 20_000 };
  await run(11);
  answer = { code: 202 };
  await run(15);
  expect(sent.filter((s) => s.body["seq"] === 0)).toHaveLength(1); // Retry-After not over yet
  await run(10);
  expect(sent.filter((s) => s.body["seq"] === 0)).toHaveLength(2);
});

test("at most 3 unsent chunks are kept in memory, the oldest dropped", async () => {
  answer = { code: 503, retryAfterMs: 3_600_000 }; // the first chunk blocks the line for an hour
  await run(60);
  expect(replay.unsentChunks).toBe(ReplayController.MAX_UNSENT);
});

test("background flush sends the open chunk at once", async () => {
  await run(3);
  expect(sent).toHaveLength(0);
  replay.setActive(false);
  await replay.flush();
  expect(sent).toHaveLength(1);
  expect((sent[0].body["frames"] as Json[]).length).toBe(3);
  const before = captures;
  await run(5); // paused while in the background
  expect(captures).toBe(before);
});

test("the recording stops after seq 299", async () => {
  for (let i = 0; i < 305; i++) {
    await run(1);
    await replay.flush();
  }
  const seqs = sent.map((s) => s.body["seq"] as number);
  expect(Math.max(...seqs)).toBe(299);
  expect(seqs).toHaveLength(300);
});

test("a new session starts a new recording at seq 0 with its own start time", async () => {
  await run(11);
  sid = "1".repeat(32);
  const start = now;
  await run(11);
  const last = sent[sent.length - 1].body;
  expect(last["sid"]).toBe("1".repeat(32));
  expect(last["seq"]).toBe(0);
  expect(last["st"]).toBe(start);
});

test("taps are kept only while recording, in the chunk being filled", async () => {
  await replay.addTap(10, 10); // no open chunk yet: dropped
  await run(2);
  await replay.addTap(100.04, 200.06);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([{ at: now, x: 100, y: 200.1 }]);
});

/** A frame holding `n` over a white background. */
function screenOf(...n: unknown[]): unknown {
  return { at: 0, s: "", ox: 0, oy: 0, n: [{ k: "box", x: 0, y: 0, w: 390, h: 844, bg: "#ffffff" }, ...n] };
}

test("a tap on a screen that stood still past its chunk is kept, with that screen", async () => {
  frame = () => screenOf(...PAD);
  await run(30);
  expect(sent).toHaveLength(1); // a still screen makes one chunk
  await replay.addTap(85, 440); // on the pad: dropped, and makes no chunk
  await replay.flush();
  expect(sent).toHaveLength(1);
  const at = now;
  await replay.addTap(200, 100);
  await replay.addTap(201, 100);
  await replay.flush();
  expect(sent.map((s) => s.body["seq"])).toEqual([0, 1]);
  const [first] = sent[0].body["frames"] as Json[];
  expect(sent[1].body["frames"]).toEqual([{ ...first, at }]);
  expect(sent[1].body["taps"]).toEqual([{ at, x: 200, y: 100 }, { at, x: 201, y: 100 }]);
});

test("a still screen isn't repeated for a tap on another screen or under another text setting", async () => {
  frame = () => screenOf();
  await run(30);
  replay.setScreen("Next"); // its first frame isn't taken yet
  await replay.addTap(100, 100);
  replay.setScreen("Home");
  replay.applySettings({ ...ON, maskText: true });
  await replay.addTap(101, 100);
  replay.setConsent(false);
  replay.setConsent(true);
  await replay.addTap(102, 100);
  await replay.flush();
  expect(sent).toHaveLength(1);
});

/** A PIN pad: 1 to 9 in three rows and the 0 under the 8. */
const PAD = Array.from({ length: 10 }, (_, i) => ({
  k: "box", x: 45 + (i === 9 ? 1 : i % 3) * 110, y: 400 + Math.floor(i / 3) * 90, w: 80, h: 80, bg: "#eeeeee",
}));

test("the first tap on a PIN pad that opened after the last frame is dropped", async () => {
  await run(2);
  frame = () => screenOf(...PAD);
  await replay.addTap(85, 440);
  await replay.addTap(195, 710); // the 0
  await replay.addTap(200, 100); // beside the pad: kept
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([{ at: now, x: 200, y: 100 }]);
});

test("a tap on a PIN pad that closes at that tap is dropped too", async () => {
  frame = () => screenOf(...PAD);
  await run(2);
  frame = () => screenOf();
  await replay.addTap(85, 440);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("a PIN pad is one grey box in the frame, so a pressed key never shows", async () => {
  frame = () => screenOf(...PAD);
  await run(2);
  frame = () => screenOf(...PAD.map((k, i) => (i === 4 ? { ...k, bg: "#999999" } : k)));
  await run(2);
  await replay.flush();
  const frames = sent[0].body["frames"] as Array<{ n: Json[] }>;
  expect(frames).toHaveLength(1);
  expect(frames[0].n.map((n) => n["k"])).toEqual(["box", "grey"]);
});

test("a tap is dropped when the screen can't be read, is cut short or was replaced by nothing", async () => {
  await run(2);
  const ok = frame;
  frame = () => null;
  await replay.addTap(200, 100);
  frame = () => {
    throw new Error("no screen");
  };
  await replay.addTap(200, 100);
  frame = () => screenOf(...Array.from({ length: 399 }, () => ({ k: "text", x: 0, y: 0, w: 300, h: 5 })));
  await replay.addTap(200, 100);
  frame = ok;
  await replay.addTap(201, 100);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([{ at: now, x: 201, y: 100 }]);
});

test("no tap is kept after a capture that failed: the screen may have changed", async () => {
  await run(2);
  const ok = frame;
  frame = () => null;
  await run(1);
  frame = ok;
  await replay.addTap(200, 100);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("a tap waits at most half a second for the screen", async () => {
  await run(2);
  jest.useFakeTimers();
  try {
    frame = () => new Promise(() => undefined);
    const tap = replay.addTap(200, 100);
    await jest.advanceTimersByTimeAsync(ReplayController.TAP_WAIT_MS);
    await tap;
  } finally {
    jest.useRealTimers();
  }
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("maskText drops every text, and only 'text' nodes ever carry tx", () => {
  const raw = {
    n: [
      { k: "text", x: 0, y: 0, w: 10, h: 10, tx: "Hello" },
      { k: "input", x: 0, y: 0, w: 10, h: 10, tx: "typed secret" },
      { k: "secure", x: 0, y: 0, w: 10, h: 10, tx: "password" },
      { k: "grey", x: 0, y: 0, w: 10, h: 10, tx: "web" },
    ],
  };
  expect(cleanNodes(raw, false)!.map((n) => n.tx)).toEqual(["Hello", undefined, undefined, undefined]);
  expect(cleanNodes(raw, true)!.every((n) => n.tx === undefined)).toBe(true);
});

test("nodes keep only the contract's fields and limits", () => {
  const many = Array.from({ length: 450 }, (_, i) => ({ k: "box", x: i, y: 0, w: 1, h: 1, extra: "no", id: i }));
  const nodes = cleanNodes({ n: many }, false)!;
  expect(nodes).toHaveLength(400);
  expect(Object.keys(nodes[0]).sort()).toEqual(["h", "k", "w", "x", "y"]);
  const odd = cleanNodes(
    {
      n: [
        { k: "text", x: 1.234, y: 2, w: 3, h: 4, tx: "x".repeat(300), bg: "red", fg: "#00ff00", r: 4, fs: 12 },
        { k: "script", x: 0, y: 0, w: 1, h: 1 },
        { k: "box", x: NaN, y: 0, w: 1, h: 1 },
        { k: "box", x: 0, y: 0, w: 0, h: 1 },
      ],
    },
    false,
  )!;
  expect(odd).toHaveLength(1);
  expect(odd[0]).toEqual({ k: "text", x: 1.2, y: 2, w: 3, h: 4, fg: "#00ff00", r: 4, fs: 12, tx: "x".repeat(200) });
  expect(cleanNodes(null, false)).toBeNull();
  expect(cleanNodes({ n: "nope" }, false)).toBeNull();
});

test("settings are read safely", () => {
  expect(parseSettings(undefined)).toBeNull();
  expect(parseSettings([1])).toBeNull();
  expect(parseSettings({ on: true, sample: 150, maskText: 1 })).toEqual({ on: true, sample: 100, maskText: true });
  expect(parseSettings({ on: "yes" })).toEqual({ on: false, sample: 0, maskText: true });
});

test("a chunk body stays under 256 KB", async () => {
  const big = "é".repeat(150);
  frame = () => ({
    n: Array.from({ length: 399 }, (_, i) => ({ k: "text", x: i, y: counter, w: 10, h: 10, tx: big + counter++ })),
  });
  await run(11);
  await replay.flush();
  expect(sent.length).toBeGreaterThan(1);
  for (const s of sent) expect(utf8Length(JSON.stringify(s.body))).toBeLessThanOrEqual(ReplayController.MAX_BODY);
});

test("utf8Length counts like UTF-8", () => {
  expect(utf8Length("abc")).toBe(3);
  expect(utf8Length("é")).toBe(2);
  expect(utf8Length("€")).toBe(3);
  expect(utf8Length("😀")).toBe(4);
});

test("a background flush while a tick is busy closes the open chunk at once and uploads it when the tick ends", async () => {
  await run(3);
  expect(sent).toHaveLength(0);
  // The next capture hangs, so the tick stays busy.
  let finish: (value: unknown) => void = () => undefined;
  frame = () => new Promise((resolve) => (finish = resolve));
  const tick = replay.tick();
  await Promise.resolve();
  const flushed = replay.flush();
  expect(replay.unsentChunks).toBe(1); // closed at once, not skipped
  expect(sent).toHaveLength(0); // the busy tick hasn't ended yet
  finish(screenWith("late"));
  await tick;
  await flushed;
  // The chunk closed at once goes first; the frame the busy tick captured afterwards follows in its own chunk.
  expect(sent).toHaveLength(2);
  expect(sent[0].body["seq"]).toBe(0);
  expect(sent[0].body["frames"]).toHaveLength(3);
  expect(sent[1].body["seq"]).toBe(1);
  expect(replay.unsentChunks).toBe(0);
});

test("a flush during an upload with 3 chunks waiting never drops the chunk in flight or an unsent one", async () => {
  // The first chunk fails once, so chunks 1 and 2 queue up behind it; its retry falls in the middle of chunk 3.
  answer = { code: 503, retryAfterMs: 25_000 };
  await run(35);
  expect(sent.map((s) => s.body["seq"])).toEqual([0]);
  expect(replay.unsentChunks).toBe(3);
  answer = { code: 202 };
  let release: () => void = () => undefined;
  hold = new Promise((resolve) => (release = resolve));
  const tick = replay.tick(); // retries chunk 0; the answer hangs
  while (sent.length < 2) await Promise.resolve();
  expect(sent[1].body["seq"]).toBe(0);
  const flushed = replay.flush(); // closes chunk 3 while chunk 0 is in flight
  expect(replay.unsentChunks).toBe(4); // 3 waiting plus the one in flight, which isn't dropped
  hold = null;
  release();
  await tick;
  await flushed;
  // The 2xx removes chunk 0 (the one sent), not chunk 1: every chunk reaches the service once.
  expect(sent.map((s) => s.body["seq"])).toEqual([0, 0, 1, 2, 3, 4]);
  expect(replay.unsentChunks).toBe(0);
});

test("reset() forgets the old recording: one recorded again under the same session ID starts at seq 0", async () => {
  await run(11);
  expect(sent.map((s) => s.body["seq"])).toEqual([0]);
  replay.reset();
  replay.endReset();
  sent = [];
  await run(11);
  expect(sent).toHaveLength(1);
  expect(sent[0].body["seq"]).toBe(0);
});

test("a tap is moved from React Native's root to the window before it is judged and kept", async () => {
  // The root starts 100 points down (a native header above it): the pad's 1 is at 440 in the window.
  frame = () => ({ ...(screenOf(...PAD) as Json), oy: 100 });
  await run(2);
  await replay.addTap(85, 340); // 440 in the window: the 1
  await replay.addTap(200, 100); // 200 in the window
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([{ at: now, x: 200, y: 200 }]);
});

test("no tap is kept when the place of React Native's root isn't known", async () => {
  await run(2);
  frame = () => ({ ...(screenOf() as Json), ox: undefined });
  await replay.addTap(200, 100);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("a tap is dropped when the finger left before the screen was read", async () => {
  await run(2);
  let answerNow: (v: unknown) => void = () => undefined;
  frame = () => new Promise((resolve) => (answerNow = resolve));
  const tap = replay.addTap(200, 100);
  replay.touchEnded();
  answerNow(screenOf());
  await tap;
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("what takes touches without being seen stops the tap and is never sent", async () => {
  frame = () => ({ ...(screenOf() as Json), u: PAD });
  await run(2);
  await replay.addTap(85, 440);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
  expect((sent[0].body["frames"] as Array<{ n: Json[] }>)[0].n).toHaveLength(1);
});

test("a screen with too much on it is one grey box", async () => {
  frame = () => screenOf(...Array.from({ length: 399 }, () => PAD[0]));
  await run(2);
  await replay.flush();
  expect((sent[0].body["frames"] as Array<{ n: Json[] }>)[0].n).toEqual([{ k: "grey", x: 0, y: 0, w: 390, h: 844 }]);
});

test("text stays hidden after a launch until the site answers", async () => {
  replay = make(null, true);
  replay.configure("MS-APP00001", "com.acme.shop", "https://h", { settings: ON, consent: true });
  await run(2);
  await replay.flush();
  expect(JSON.stringify(sent[0].body)).not.toContain("label");
  replay.applySettings(ON);
  await run(2);
  await replay.flush();
  expect(JSON.stringify(sent[1].body)).toContain("label");
});

test("no tap is kept before the site answered in this run", async () => {
  replay = make(null, true);
  replay.configure("MS-APP00001", "com.acme.shop", "https://h", { settings: ON, consent: true });
  await run(2);
  await replay.addTap(200, 100);
  replay.applySettings(ON);
  await run(1);
  await replay.addTap(201, 100);
  await replay.flush();
  expect((sent[0].body["taps"] as Json[]).map((t) => t["x"])).toEqual([201]);
});

test("no tap is kept when the list of what isn't seen is full", async () => {
  await run(2);
  frame = () => ({ ...(screenOf() as Json), u: Array.from({ length: 400 }, () => ({ k: "text", x: 0, y: 0, w: 9, h: 9 })) });
  await replay.addTap(200, 700);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
});

test("a screen with too much to look through for keypads is grey and keeps no tap", async () => {
  // Labels in no order at all: every row asks for another grid, the most work there is.
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const jumble = Array.from({ length: 390 }, () => ({
    k: "text", x: next() * 300, y: next() * 800, w: 10 + next() * 80, h: 16,
  }));
  frame = () => screenOf(...jumble);
  await run(2);
  await replay.addTap(200, 100);
  await replay.flush();
  expect(sent[0].body["taps"]).toEqual([]);
  expect((sent[0].body["frames"] as Array<{ n: Json[] }>)[0].n).toEqual([{ k: "grey", x: 0, y: 0, w: 390, h: 844 }]);
});
