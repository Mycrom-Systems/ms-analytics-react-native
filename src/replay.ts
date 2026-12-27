/**
 * The session replay controller: everything about replay except looking at the screen. It decides whether to
 * record (site settings, the app's consent, the sampling rule, opt-out), asks the native capture module for a
 * wireframe frame at most once a second, keeps frames only when the screen changed, groups them into chunks and
 * uploads them to POST /v1/app/replay, handling every answer the contract lists.
 *
 * Plain TypeScript with no React Native import: `Analytics` gives it a clock, the native capture, the network and
 * storage for two small settings; the unit tests give it fakes. Recording data (frames, taps, chunks) only ever
 * lives in memory here and is never written to disk; only the site's replay settings and the consent flag are.
 */
import { isSampled } from "./hash";
import { hideKeypads, tapAllowed } from "./privacy";
import type { Answer, Json, Sender } from "./tracker";
import { randomHex } from "./tracker";
import { SDK_VERSION } from "./version";

/** The replay settings a /v1/app answer carries ("replay": {"on", "sample", "maskText"}). */
export interface ReplaySettings {
  /** True when the site records sessions. */
  on: boolean;
  /** The share of sessions recorded, 0-100. */
  sample: number;
  /** True when the site wants all text masked, even text the app unmasked. */
  maskText: boolean;
}

/** One wireframe node as the contract describes it (a flat list, back to front, absolute points). */
export interface ReplayNode {
  k: "box" | "text" | "image" | "input" | "secure" | "grey";
  x: number;
  y: number;
  w: number;
  h: number;
  bg?: string;
  fg?: string;
  r?: number;
  fs?: number;
  tx?: string;
}

/** One frame: when it was taken, the screen's name and its nodes. */
export interface ReplayFrame {
  at: number;
  s: string;
  n: ReplayNode[];
}

/** A tap: when and where (points). */
export interface ReplayTap {
  at: number;
  x: number;
  y: number;
}

/** Keeps the two small replay values on disk (AsyncStorage on a device). Never used for recording data. */
export interface ReplayPrefs {
  /** Saves the latest settings from /v1/app (null: replay off / none known). */
  saveSettings(settings: ReplaySettings | null): void;
  /** Saves the app's consent flag. */
  saveConsent(consent: boolean): void;
}

/** The things a ReplayController needs from the device; tests pass fakes. */
export interface ReplayDeps {
  /** Milliseconds since the epoch. */
  clock: () => number;
  /**
   * Asks the native module for the current screen as a wireframe (already masked on the device), or null when
   * there is nothing to capture (the app is not on screen, the module is missing).
   */
  capture: () => Promise<unknown>;
  /** POSTs a JSON body. */
  send: Sender;
  /** The events' current session ID ("" when there is none yet) and visitor ID (null before configure). */
  session: () => { sid: string; vid: string | null };
  /** Where settings and consent are kept. */
  prefs: ReplayPrefs;
  /** "iOS" or "Android". */
  os: "iOS" | "Android";
  /** `count` random hexadecimal characters (defaults to the tracker's `randomHex`). */
  randomHex?: (count: number) => string;
}

/** A chunk waiting to be uploaded: its body, how often it was tried and when it may be tried next. */
interface Outgoing {
  body: Json;
  tries: number;
  notBefore: number;
}

/** The chunk being filled: its frames, taps and when its first frame was taken. */
interface OpenChunk {
  frames: ReplayFrame[];
  taps: ReplayTap[];
  started: number;
  bytes: number;
}

/** The last frame kept: as sent, its size and the text setting it was last seen with (another may show it differently). */
interface StillFrame {
  frame: ReplayFrame;
  bytes: number;
  maskText: boolean;
}

/** The recording of one session (sid) in this app run. */
interface Recording {
  sid: string;
  vid: string;
  /** Recording start, ms epoch ("st"). */
  st: number;
  /** The next chunk's sequence number ("seq"). */
  seq: number;
}

/** The kinds a node may have; anything else is dropped. */
const KINDS = new Set(["box", "text", "image", "input", "secure", "grey"]);
/** A colour the contract allows: "#rrggbb" or "#rrggbbaa". */
const COLOUR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

/**
 * The bytes `text` takes as UTF-8, counted without TextEncoder (not every React Native engine has one). A
 * surrogate pair (an emoji) is counted as 4 bytes.
 */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      n += 4;
      i += 1;
    } else n += 3;
  }
  return n;
}

/** `v` rounded to one decimal place, or null when it isn't a finite number. */
function num(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.round(v * 10) / 10;
}

/**
 * Reads the replay settings out of a /v1/app answer's "replay" field: null (replay off) when it is absent or not
 * an object. A sample outside 0-100 is clamped.
 */
export function parseSettings(raw: unknown): ReplaySettings | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Json;
  const sample = typeof o.sample === "number" && Number.isFinite(o.sample) ? Math.max(0, Math.min(100, o.sample)) : 0;
  // A missing or wrong maskText counts as true (hide text): a malformed answer can only show less.
  return { on: o.on === true, sample, maskText: o.maskText !== false };
}

/**
 * Turns whatever the native module returned into a contract node list, keeping only the contract's fields and
 * enforcing the privacy rules a second time: text only on "text" nodes, only when `maskText` is off, at most 200
 * characters; at most 400 nodes. Returns null when the value isn't a frame.
 */
export function cleanNodes(raw: unknown, maskText: boolean): ReplayNode[] | null {
  return raw === null || typeof raw !== "object" ? null : cleanList((raw as Json).n, maskText);
}

/** The nodes of one list from the native module; see `cleanNodes`. Null when it isn't a list. */
function cleanList(list: unknown, maskText: boolean): ReplayNode[] | null {
  if (!Array.isArray(list)) return null;
  const out: ReplayNode[] = [];
  for (const item of list) {
    if (out.length >= ReplayController.MAX_NODES) break;
    if (item === null || typeof item !== "object") continue;
    const o = item as Json;
    const k = o.k;
    const x = num(o.x);
    const y = num(o.y);
    const w = num(o.w);
    const h = num(o.h);
    if (typeof k !== "string" || !KINDS.has(k) || x === null || y === null || w === null || h === null) continue;
    if (w <= 0 || h <= 0) continue;
    const node: ReplayNode = { k: k as ReplayNode["k"], x, y, w, h };
    if (typeof o.bg === "string" && COLOUR.test(o.bg)) node.bg = o.bg;
    if (typeof o.fg === "string" && COLOUR.test(o.fg)) node.fg = o.fg;
    const r = num(o.r);
    if (r !== null && r > 0) node.r = r;
    const fs = num(o.fs);
    if (fs !== null && fs > 0) node.fs = fs;
    if (k === "text" && !maskText && typeof o.tx === "string" && o.tx.length > 0) {
      node.tx = o.tx.substring(0, ReplayController.MAX_TEXT);
    }
    out.push(node);
  }
  return out;
}

/**
 * What a tap is judged by: the native module's nodes plus what takes touches without being seen ("u"), keypads
 * hidden. Null when the frame doesn't hold the whole screen (a keypad or a private area may be missing from it) or
 * has too much in it to look for keypads.
 */
function tapScreen(raw: unknown): ReplayNode[] | null {
  const nodes = cleanNodes(raw, true);
  if (!nodes || nodes.length === 0 || wasCut(raw)) return null;
  return hideKeypads([...nodes, ...(cleanList((raw as Json).u, true) ?? [])]);
}

/** True when a limit cut the native module's frame `raw` short. */
function wasCut(raw: unknown): boolean {
  const { n, u, whole } = raw as Json;
  const full = (list: unknown) => Array.isArray(list) && list.length >= ReplayController.MAX_NODES;
  return whole === false || full(n) || full(u);
}

/** One finger on the screen while its tap is judged. */
interface Touch {
  up: boolean;
}

/** Records and uploads session replay; see the file comment. */
export class ReplayController {
  /** The least time between two captures. */
  static readonly CAPTURE_MS = 1000;
  /** A chunk is closed and sent this long after its first frame... */
  static readonly CHUNK_MS = 10_000;
  /** ...or once it holds this many frames. */
  static readonly MAX_FRAMES = 30;
  /** Unsent chunks kept in memory; the oldest is dropped beyond this. */
  static readonly MAX_UNSENT = 3;
  /** Chunks per recording: seq runs 0..299, then the recording stops. */
  static readonly MAX_SEQ = 300;
  /** The largest body /v1/app/replay takes. */
  static readonly MAX_BODY = 256 * 1024;
  /** Bytes kept free in a chunk for its other fields and taps. */
  static readonly HEADER_ROOM = 16 * 1024;
  /** Taps kept per chunk (more taps in 10 seconds are dropped, keeping the body small). */
  static readonly MAX_TAPS = 200;
  /** The longest wait for the screen a tap landed on; without it by then, the tap is dropped. */
  static readonly TAP_WAIT_MS = 500;
  /** Nodes per frame and characters per text, as the contract allows. */
  static readonly MAX_NODES = 400;
  static readonly MAX_TEXT = 200;
  /** The wait before the one retry of a chunk that got no answer, 408, 429 or 5xx. */
  static readonly RETRY_MS = 10_000;
  /** The longest Retry-After honoured. */
  static readonly MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
  /** The longest screen name sent. */
  static readonly MAX_SCREEN = 100;

  private site = "";
  private app = "";
  private endpoint = "";
  private settings: ReplaySettings | null = null;
  /** True once the site answered in this run: settings kept from an earlier one don't allow taps. */
  private answered = false;
  private consent = false;
  private optedOut = false;
  /** True after a 404: the route is off, so nothing more is recorded in this app run. */
  private stoppedForRun = false;
  /** Sessions a 410 (or the 300-chunk limit) stopped. */
  private readonly stoppedSessions = new Set<string>();
  /** True while the app is on screen. */
  private active = true;
  private screenName = "";
  private screenW = 0;
  private screenH = 0;
  /** This app launch's "tab" ID. */
  private readonly tab: string;
  private recording: Recording | null = null;
  /** The last recording dropped in this launch, so the same session recorded again continues its numbering. */
  private resume: Recording | null = null;
  private open: OpenChunk | null = null;
  private readonly unsent: Outgoing[] = [];
  /** The chunk being uploaded now (null when none); the MAX_UNSENT limit never drops it. */
  private sending: Outgoing | null = null;
  private lastCapture = -Infinity;
  /** The last frame kept (screen name and nodes as text), to skip a frame when nothing changed. */
  private lastKey = "";
  /** The same frame as it was sent, for a tap on a screen that has stood still since its chunk was closed. */
  private still: StillFrame | null = null;
  /** The screen as last captured (keypads hidden), to judge taps by; null when unknown or cut short. */
  private lastNodes: ReplayNode[] | null = null;
  /** The finger of the last tap being judged. */
  private touch: Touch | null = null;
  /** True while the screen is being read for a tap; another tap meanwhile is dropped. */
  private judging = false;
  /** True while a tick or flush is running, so timer ticks never overlap. */
  private busy = false;
  /** The tick or flush running now (null when none), so a flush can wait for a busy tick to end. */
  private running: Promise<void> | null = null;
  /** True once the app chose consent in this run, so consent loaded later from disk can't undo that choice. */
  private consentChosen = false;
  /** Number of `reset()` calls whose events side hasn't finished yet (`endReset`); nothing is recorded meanwhile. */
  private resetting = 0;
  /** Bumped whenever the buffer is dropped, so a capture or upload in flight can tell its result is stale. */
  private generation = 0;

  /** Makes a controller that records nothing until configured, consented and switched on by the site. */
  constructor(private readonly deps: ReplayDeps) {
    this.tab = (deps.randomHex ?? randomHex)(8);
  }

  /** Number of chunks waiting to be uploaded (for tests). */
  get unsentChunks(): number {
    return this.unsent.length;
  }

  /**
   * Sets the site, app and host and, on the first call, the settings and consent kept from earlier app runs
   * (`saved`). A later call without `saved` keeps what is known.
   */
  configure(
    site: string,
    app: string,
    host: string,
    saved?: { settings: ReplaySettings | null; consent: boolean },
  ): void {
    if (site !== this.site) this.answered = false;
    this.site = site;
    this.app = app;
    this.endpoint = `${host}/v1/app/replay`;
    if (saved) {
      // Text stays hidden until the site answers in this run: it may have been switched off since.
      this.settings = saved.settings && { ...saved.settings, maskText: true };
      if (!this.consentChosen) this.consent = saved.consent;
    }
  }

  /** True when replay could record now (settings on, consent given, not opted out or stopped), for the timer. */
  get wanted(): boolean {
    return (
      this.site.length > 0 && this.consent && !this.optedOut && !this.stoppedForRun && this.settings?.on === true
    );
  }

  /**
   * Takes the "replay" field of a /v1/app answer: keeps it in memory and on disk. Absent (or off) stops
   * recording at once and drops what wasn't sent.
   */
  applySettings(raw: unknown): void {
    const next = parseSettings(raw);
    this.settings = next;
    this.answered = true;
    this.deps.prefs.saveSettings(next);
    if (!next || !next.on) this.drop();
  }

  /** The app's consent: true allows recording (kept on disk); false stops it at once and drops the buffer. */
  setConsent(consent: boolean): void {
    this.consent = consent;
    this.consentChosen = true;
    this.deps.prefs.saveConsent(consent);
    if (!consent) this.drop();
  }

  /** The app's opt-out: true stops recording at once and drops the buffer. */
  setOptedOut(out: boolean): void {
    this.optedOut = out;
    if (out) this.drop();
  }

  /**
   * The events' reset(): ends the recording and drops the buffer at once. Nothing is recorded until `endReset()`,
   * which the caller calls once the events side has started the new session (so the old one isn't recorded again).
   */
  reset(): void {
    this.resetting += 1;
    this.drop();
    // The old visitor and session must not be continued after a sign-out: forget them here too.
    this.resume = null;
  }

  /** The events side finished the reset that `reset()` began: recording may start again, under the new session. */
  endReset(): void {
    if (this.resetting > 0) this.resetting -= 1;
  }

  /** The screen the app shows now (the name passed to `Analytics.screen`). */
  setScreen(name: string): void {
    this.screenName = name.substring(0, ReplayController.MAX_SCREEN);
  }

  /** The finger of the last `addTap` left the screen (or the touch was cancelled). */
  touchEnded(): void {
    if (this.touch) this.touch.up = true;
  }

  /** The screen's size in points ("sw", "sh"). */
  setScreenSize(width: number, height: number): void {
    this.screenW = num(width) ?? 0;
    this.screenH = num(height) ?? 0;
  }

  /** True while the app is on screen; capture pauses in the background. */
  setActive(active: boolean): void {
    this.active = active;
  }

  /**
   * A tap at (x, y) points from the left top of React Native's root view, where touches are measured from; the native
   * module says where that root is in the window, and no tap is kept when it can't tell. Kept only while a chunk is
   * being recorded and only when it can't give away what was typed. The screen is read again at the touch, because the
   * last frame may be from before a PIN pad opened, and the app reacts when the finger leaves, so a finger that is up
   * again before the answer drops the tap: the pad may have closed meanwhile. The tap is also dropped when it lands on
   * anything grey (a keypad, a private area, a web view) on either screen, and when the screen can't be read, is cut
   * short or takes too long. Call it when the finger goes down, and `touchEnded` when it leaves.
   */
  async addTap(x: number, y: number): Promise<void> {
    const px = num(x);
    const py = num(y);
    if (px === null || py === null || this.judging || !this.answered || !this.recordingNow()) return;
    const open = this.open;
    const before = this.lastNodes;
    if (!before || (open ? open.taps.length >= ReplayController.MAX_TAPS : !this.still)) return;
    const at = this.deps.clock();
    const touch: Touch = { up: false };
    this.touch = touch;
    this.judging = true;
    let raw: unknown;
    try {
      raw = await this.readForTap();
    } finally {
      this.judging = false;
    }
    // The chunk was sent or dropped meanwhile (consent withdrawn, a new session): so is the tap.
    if (touch.up || this.open !== open || !this.recordingNow()) return;
    const now = tapScreen(raw);
    if (!now) return;
    const ox = num((raw as Json).ox);
    const oy = num((raw as Json).oy);
    if (ox === null || oy === null) return;
    const tx = num(px + ox);
    const ty = num(py + oy);
    if (tx === null || ty === null || !tapAllowed(before, tx, ty) || !tapAllowed(now, tx, ty)) return;
    (open ?? this.reopen(at))?.taps.push({ at, x: tx, y: ty });
  }

  /** The native module's frame for judging a tap, or null when it fails or takes longer than TAP_WAIT_MS. */
  private async readForTap(): Promise<unknown> {
    let cancel = () => {};
    const late = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ReplayController.TAP_WAIT_MS);
      cancel = () => clearTimeout(timer);
    });
    try {
      return await Promise.race([this.deps.capture(), late]);
    } catch {
      return null;
    } finally {
      cancel();
    }
  }

  /**
   * The timer's step (about once a second): closes a chunk that is due, uploads what may be uploaded, then
   * captures a frame when a second has passed since the last one.
   */
  async tick(): Promise<void> {
    if (this.busy) return;
    return this.exclusive(async () => {
      const now = this.deps.clock();
      const open = this.open;
      if (open && (open.frames.length >= ReplayController.MAX_FRAMES || now - open.started >= ReplayController.CHUNK_MS)) {
        this.close();
      }
      await this.upload();
      if (this.active && this.deps.clock() - this.lastCapture >= ReplayController.CAPTURE_MS) await this.captureFrame();
    });
  }

  /**
   * Going to the background: closes the open chunk at once (even while a tick is busy) and uploads everything that
   * may be uploaded now, after the busy tick (if any) has ended.
   */
  async flush(): Promise<void> {
    this.close();
    while (this.running) await this.running.catch(() => undefined);
    return this.exclusive(async () => {
      this.close();
      await this.upload();
    });
  }

  /** Runs `step` as the one tick or flush running now (`busy` and `running` are set until it ends). */
  private exclusive(step: () => Promise<void>): Promise<void> {
    this.busy = true;
    const done = (async () => {
      try {
        await step();
      } finally {
        this.busy = false;
        this.running = null;
      }
    })();
    this.running = done;
    return done;
  }

  /** Drops every unsent frame and chunk and ends the current recording. */
  private drop(): void {
    this.generation += 1;
    this.open = null;
    this.unsent.length = 0;
    // Remembered so the same session, recorded again in this launch (consent given again), carries on with the next
    // chunk number and the same start: the server never sees a chunk number twice for one recording.
    if (this.recording) this.resume = { ...this.recording };
    this.recording = null;
    this.lastKey = "";
    this.still = null;
    this.lastNodes = null;
  }

  /** True when the session the events are in now may be recorded; starts its recording when it is new. */
  private recordingNow(): boolean {
    if (!this.wanted || !this.settings || this.resetting > 0) return false;
    const { sid, vid } = this.deps.session();
    if (!sid || !vid || this.stoppedSessions.has(sid)) return false;
    if (!isSampled(sid, this.settings.sample)) return false;
    if (!this.recording || this.recording.sid !== sid) {
      // A new session: what was recorded under the last one is still sent under it.
      this.close();
      const again = this.resume && this.resume.sid === sid ? this.resume : null;
      this.recording = again ? { ...again, vid } : { sid, vid, st: this.deps.clock(), seq: 0 };
      this.lastKey = "";
      this.still = null;
    }
    return true;
  }

  /** Asks the native module for a frame and keeps it when the screen changed. */
  private async captureFrame(): Promise<void> {
    if (!this.recordingNow()) return;
    const gen = this.generation;
    this.lastCapture = this.deps.clock();
    // Unknown until this capture answers well: a failed one leaves no old screen to judge taps by.
    this.lastNodes = null;
    let raw: unknown;
    try {
      raw = await this.deps.capture();
    } catch {
      return;
    }
    // Consent withdrawn, opted out or reset while the native side was looking: the frame is thrown away.
    if (gen !== this.generation || !this.recordingNow() || !this.settings) return;
    const cleaned = cleanNodes(raw, this.settings.maskText);
    if (!cleaned) return;
    this.lastNodes = tapScreen(raw);
    // What wasn't looked at may be private, and half a keypad can't be recognised.
    const nodes: ReplayNode[] = (wasCut(raw) ? null : hideKeypads(cleaned)) ?? [
      { k: "grey", x: 0, y: 0, w: this.screenW, h: this.screenH },
    ];
    const key = this.screenName + "\u0000" + JSON.stringify(nodes);
    if (key === this.lastKey) {
      if (this.still) this.still.maskText = this.settings.maskText; // it looks the same under this one
      return;
    }
    this.lastKey = key;
    this.still = null;
    const frame: ReplayFrame = { at: this.deps.clock(), s: this.screenName, n: nodes };
    const bytes = utf8Length(JSON.stringify(frame)) + 1;
    const room = ReplayController.MAX_BODY - ReplayController.HEADER_ROOM;
    if (bytes > room) return; // one frame bigger than a chunk may be: skipped
    if (this.open && this.open.bytes + bytes > room) this.close();
    if (!this.recording) return;
    if (!this.open) this.open = { frames: [], taps: [], started: frame.at, bytes: 0 };
    this.open.frames.push(frame);
    this.open.bytes += bytes;
    this.still = { frame, bytes, maskText: this.settings.maskText };
    if (this.open.frames.length >= ReplayController.MAX_FRAMES) this.close();
  }

  /**
   * Opens a chunk for a tap at time `at` on a screen that hasn't changed since its chunk was closed: it starts with
   * that same frame again, because a chunk needs one. Null when there is none, or when the app has gone to another
   * screen or the site changed its text setting since (the next frame isn't taken yet).
   */
  private reopen(at: number): OpenChunk | null {
    const still = this.still;
    if (!still || at < still.frame.at || still.frame.s !== this.screenName) return null;
    if (still.maskText !== this.settings?.maskText) return null;
    this.open = { frames: [{ ...still.frame, at }], taps: [], started: this.deps.clock(), bytes: still.bytes };
    return this.open;
  }

  /** Turns the open chunk into an upload, keeping at most MAX_UNSENT; stops the recording at seq 299. */
  private close(): void {
    const open = this.open;
    const rec = this.recording;
    this.open = null;
    if (!open || !rec || open.frames.length === 0) return;
    const seq = rec.seq;
    rec.seq += 1;
    if (rec.seq >= ReplayController.MAX_SEQ) this.stoppedSessions.add(rec.sid);
    const body: Json = {
      "wv": 1,
      "site": this.site,
      "app": this.app,
      "sid": rec.sid,
      "vid": rec.vid,
      "tab": this.tab,
      "seq": seq,
      "st": rec.st,
      "os": this.deps.os,
      "lib": "react-native",
      "sv": SDK_VERSION,
      "sw": this.screenW,
      "sh": this.screenH,
      "frames": open.frames,
      "taps": open.taps,
    };
    this.unsent.push({ body, tries: 0, notBefore: 0 });
    this.trim();
  }

  /**
   * Keeps at most MAX_UNSENT chunks waiting, dropping the oldest. The chunk being uploaded doesn't count and is
   * never dropped: its answer decides what happens to it.
   */
  private trim(): void {
    const inFlight = this.sending !== null && this.unsent.includes(this.sending) ? 1 : 0;
    while (this.unsent.length - inFlight > ReplayController.MAX_UNSENT) {
      const oldest = this.unsent.findIndex((o) => o !== this.sending);
      this.unsent.splice(oldest, 1);
    }
  }

  /** Removes `item` from the waiting chunks by identity (a flush may have added or dropped others meanwhile). */
  private remove(item: Outgoing): void {
    const at = this.unsent.indexOf(item);
    if (at >= 0) this.unsent.splice(at, 1);
  }

  /**
   * Uploads waiting chunks in order, as long as the first one may be tried now. Answers: 2xx done; 410 stop this
   * session and drop the buffer; 404 stop for this app run; 400/413 drop the chunk; no answer, 408, 429 or 5xx
   * retry once after 10 s (or the Retry-After, at most an hour), then drop; any other answer drops the chunk.
   */
  private async upload(): Promise<void> {
    while (this.unsent.length > 0) {
      const item = this.unsent[0];
      const now = this.deps.clock();
      if (now < item.notBefore) return;
      const gen = this.generation;
      const text = JSON.stringify(item.body);
      if (utf8Length(text) > ReplayController.MAX_BODY) {
        this.remove(item);
        continue;
      }
      let answer: Answer | null;
      this.sending = item;
      try {
        answer = await this.deps.send(this.endpoint, item.body);
      } catch {
        answer = null;
      } finally {
        this.sending = null;
      }
      // The buffer was dropped while this chunk was on its way: nothing left to update.
      if (gen !== this.generation) return;
      const code = answer?.code ?? null;
      if (code === 410) {
        this.stoppedSessions.add(String(item.body["sid"]));
        this.drop();
        return;
      }
      if (code === 404) {
        this.stoppedForRun = true;
        this.drop();
        return;
      }
      if (code === null || code === 408 || code === 429 || code >= 500) {
        if (item.tries === 0) {
          item.tries = 1;
          const asked = Math.min(Math.max(answer?.retryAfterMs ?? 0, 0), ReplayController.MAX_RETRY_AFTER_MS);
          item.notBefore = now + Math.max(ReplayController.RETRY_MS, asked);
          // Kept for its retry, it counts again: a flush during the send may have filled the line.
          this.trim();
          return;
        }
      }
      this.remove(item);
    }
  }
}
