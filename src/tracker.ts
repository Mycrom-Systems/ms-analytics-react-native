/**
 * The SDK's event logic without React Native in it: sessions, the queue of events (kept in storage between app
 * runs), batching, sending with retries and the SDK's own failure reports. It is a line-by-line port of the Android
 * SDK's Tracker.kt 1.3.0, so both SDKs behave the same; the only additions are the replay settings read from the
 * /v1/app answer and the app's opt-out.
 *
 * `Analytics` (the public object) runs every call of this class one after another (it waits for each call's
 * promise before starting the next), so nothing here is locked. Unit tests drive it directly with a fake clock, a
 * fake sender and fake stores.
 */
import { SDK_VERSION } from "./version";

/** Where the random visitor ID is kept between app runs (AsyncStorage on a device). */
export interface VisitorStore {
  /** The saved visitor ID, or null when there is none (or the store isn't ready yet). */
  get(): string | null;
  /** Saves `id`; does nothing when the store isn't ready yet. */
  set(id: string): void;
  /** Forgets the saved visitor ID. */
  clear(): void;
}

/** Where the waiting events are kept between app runs (AsyncStorage on a device). */
export interface QueueStore {
  /** The saved text, or null when there is none (or the store isn't ready yet). */
  load(): string | null;
  /**
   * Replaces the saved text with `text`; null removes it. Does nothing when the store isn't ready yet. The
   * returned promise settles once the text is on disk (the tracker waits for it before sending a new batch).
   */
  save(text: string | null): void | Promise<void>;
}

/** A JSON object as the SDK builds it. */
export type Json = { [key: string]: unknown };

/** What a POST answered: the HTTP status, the Retry-After wait in milliseconds, and the body when it was JSON. */
export interface Answer {
  /** The HTTP status code. */
  code: number;
  /** The service's Retry-After, turned into milliseconds; absent when it gave none. */
  retryAfterMs?: number | null;
  /** The answer's body parsed as JSON, when it was JSON. */
  json?: unknown;
}

/** POSTs `body` as JSON to `url`; resolves to the service's answer, or null when there was none (offline). */
export type Sender = (url: string, body: Json) => Promise<Answer | null>;

/** A property value `track()` keeps: text, a finite number or true/false (anything else is left out). */
export type PropValue = string | number | boolean;

/**
 * One event waiting to be sent: its JSON (without the offset "o", which is worked out when it is sent), when it
 * happened, and the session and visitor it belongs to. `vid` is null for events tracked before `configure()`, when
 * the saved visitor ID can't be read yet; those take the visitor ID once it can.
 */
class Pending {
  /**
   * The batch this event was first tried in ("b"), or null before its first try. A batch keeps its ID and its
   * members on every retry, also after a restart, so /v1/app can recognise a batch it already took (an answer
   * lost on the way back) and count it once.
   */
  batch: string | null = null;

  /** Makes a waiting event; see the class comment for the fields. */
  constructor(
    readonly event: Json,
    readonly at: number,
    readonly sid: string,
    readonly vid: string | null,
  ) {}
}

/** The things a Tracker needs from the device; tests pass fakes. */
export interface TrackerDeps {
  /** Milliseconds since the epoch. */
  clock: () => number;
  /** POSTs a JSON body (see `Sender`). */
  send: Sender;
  /** The saved visitor ID. */
  visitors: VisitorStore;
  /** The saved queue. */
  saved: QueueStore;
  /** "iOS" or "Android": sent as "os" in batches. */
  os: "iOS" | "Android";
  /** The operating system's version (e.g. "17.2" or "14"), used only in failure reports. */
  osVersion: string;
  /** The device's language as a BCP 47 tag (e.g. "en-US"). */
  language: () => string;
  /** `count` random hexadecimal characters (defaults to `randomHex` below). */
  randomHex?: (count: number) => string;
  /**
   * Called with the "replay" field of every 2xx /v1/app answer whose body is a JSON object (undefined when the
   * field is absent, which means replay is off). Answers without a JSON body change nothing.
   */
  onReplaySettings?: (replay: unknown) => void;
}

/** `count` random hexadecimal characters, from the platform's secure random source when it has one. */
export function randomHex(count: number): string {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  const bytes = new Uint8Array(Math.ceil(count / 2));
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    // Last resort only: Hermes (React Native's engine) has no crypto.getRandomValues unless the app installs a
    // polyfill such as react-native-get-random-values. Math.random is not secure, so IDs made here are guessable;
    // they are random visitor and session IDs, not secrets, and the SDK adds no native module to avoid this.
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out.substring(0, count);
}

/**
 * Sessions, queue and sending. See the file comment; every method that can send returns a promise, and callers
 * must wait for it before calling the tracker again.
 */
export class Tracker {
  /** Inactivity that ends a session. */
  static readonly SESSION_MS = 30 * 60 * 1000;
  /** The most events kept while they can't be sent; the oldest go first beyond this. */
  static readonly MAX_QUEUE = 1000;
  /** Events per batch: /v1/app reads at most 50 (ms-analytics events.MAX_EVENTS). */
  static readonly MAX_BATCH = 50;
  /** Queued events that start a send at once instead of waiting for the next timer tick. */
  static readonly SEND_AT = 20;
  /** Batches sent in one go, so one flush can't keep the SDK busy for long. */
  static readonly MAX_BATCHES_PER_FLUSH = 5;
  /**
   * Events older than this are dropped instead of sent: /v1/app dates an app event at most a day back
   * (86,400,000 ms). 86,000 s leaves room for clock drift and the request's own time; the same as iOS and Android.
   */
  static readonly MAX_AGE_MS = 86_000 * 1000;
  /** Waits between failed sends: 10 s, doubling, at most 5 minutes. */
  static readonly FIRST_RETRY_MS = 10_000;
  static readonly MAX_RETRY_MS = 5 * 60 * 1000;
  /** The longest Retry-After the SDK honours, so a wrong header can't stop sending for long. */
  static readonly MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
  /** The SDK's own failure reports per app run. */
  static readonly MAX_REPORTS = 3;

  private readonly queue: Pending[] = [];
  private siteId = "";
  private appId = "";
  private endpoint = "";
  private errorsEndpoint = "";
  private reportsLeft = Tracker.MAX_REPORTS;
  private session = "";
  private lastActivity = 0;
  private screenCount = 0;
  private screenPath = "";
  private visitor: string | null = null;
  private failures = 0;
  private retryAt = 0;
  /** True once the saved queue has been read back (the first configure()). */
  private restored = false;
  /** True when the queue changed since it was last saved. */
  private dirty = false;
  /** True when reset() was called before configure(), when the saved visitor ID couldn't be cleared yet. */
  private clearOnConfigure = false;
  /** True while the app has opted out: nothing is queued or sent. */
  private optedOut = false;
  /** Bumped by each opt-out, so a send in flight can tell that the queue it took its batch from was dropped. */
  private optOuts = 0;
  private readonly hex: (count: number) => string;

  /** Makes a tracker that is not configured yet (it queues events but sends nothing until `configure`). */
  constructor(private readonly deps: TrackerDeps) {
    this.hex = deps.randomHex ?? randomHex;
  }

  /** Number of events waiting to be sent (for tests). */
  get queued(): number {
    return this.queue.length;
  }

  /** True once `configure` has been called. */
  private get configured(): boolean {
    return this.siteId.length > 0;
  }

  /** The current session ID ("" before the first event and after `reset`). Replay records under this ID. */
  get sessionId(): string {
    return this.session;
  }

  /** Sets (or changes) the site, app and host. A changed host or site starts sending again at once. */
  configure(siteId: string, appId: string, host: string): void {
    this.siteId = siteId;
    this.appId = appId;
    this.endpoint = `${host}/v1/app`;
    this.errorsEndpoint = `${host}/v1/errors`;
    this.failures = 0;
    this.retryAt = 0;
    if (this.clearOnConfigure) {
      this.clearOnConfigure = false;
      this.deps.visitors.clear();
    }
    if (!this.restored) {
      this.restored = true;
      this.restore();
    }
    // Opted out before the saved queue could be read: it is dropped by the next flush's save.
    if (this.optedOut && this.queue.length > 0) {
      this.queue.length = 0;
      this.dirty = true;
    }
  }

  /** A screen view (counted like a page view, path "/<name>"). */
  async screen(name: string): Promise<void> {
    if (this.optedOut) return;
    this.touchSession();
    this.screenCount += 1;
    this.screenPath = "/" + name.replace(/ /g, "-");
    const e: Json = { "t": "pv", "p": this.screenPath, "n": this.screenCount };
    // The session's second screen marks it as not a bounce (counted once, like the website tag).
    if (this.screenCount === 2) e["nb"] = 1;
    await this.push(e);
  }

  /** A named event with text, number or true/false properties, and optional revenue. */
  async track(
    name: string,
    props: Record<string, unknown>,
    revenue?: number | null,
    currency?: string | null,
  ): Promise<void> {
    if (this.optedOut) return;
    this.touchSession();
    const pr: Json = {};
    for (const [k, v] of Object.entries(props ?? {})) {
      if (typeof v === "string" || typeof v === "boolean") pr[k] = v;
      // JSON has no NaN or infinity, so such numbers are left out (as the Android SDK does).
      else if (typeof v === "number" && Number.isFinite(v)) pr[k] = v;
    }
    if (typeof revenue === "number" && Number.isFinite(revenue)) pr["revenue"] = revenue;
    if (typeof currency === "string") pr["currency"] = currency;
    await this.push({ "t": "ev", "nm": name, "pr": pr, "p": this.screenPath });
  }

  /**
   * Forgets the visitor ID and ends the session. Events already queued keep the visitor they were tracked as.
   * Before `configure` the saved ID can't be reached yet, so it is cleared as soon as configure() runs.
   */
  reset(): void {
    if (!this.configured) this.clearOnConfigure = true;
    this.deps.visitors.clear();
    this.visitor = null;
    this.session = "";
  }

  /**
   * Opts the app's user out (true) or back in (false). Opting out drops every waiting event (and the saved copy)
   * and ignores new ones until opted back in. The flag itself is kept by `Analytics`, not here.
   */
  async setOptedOut(out: boolean): Promise<void> {
    this.optedOut = out;
    if (!out) return;
    this.optOuts += 1;
    if (this.queue.length > 0) {
      this.queue.length = 0;
      this.dirty = true;
    }
    if (this.configured) await this.save();
  }

  /**
   * The visitor ID (the saved one, else a new random one, saved), for a privacy request to name. Null before
   * `configure`.
   */
  currentVisitorId(): string | null {
    return this.visitorId();
  }

  /**
   * Sends what is queued, in batches of one session and visitor each. After a failed send the timer's flushes
   * wait out the retry delay; a `force`d one (the app's own flush() or going to the background) tries at once.
   * A batch that couldn't be delivered (offline, 408, 409 "still in progress", 429, 5xx) stays queued with its
   * batch ID for the next try, no sooner than the service's Retry-After; one the service refused for good (another
   * 4xx) is dropped and reported, as is the first 5xx of a run of failures. Any 2xx, including "duplicate" (the
   * service already had this batch), finishes the batch.
   */
  async flush(force = false): Promise<void> {
    if (!this.configured) return;
    await this.sendQueued(force);
    await this.save();
  }

  /** The sending part of `flush`. */
  private async sendQueued(force: boolean): Promise<void> {
    let batches = 0;
    const optOuts = this.optOuts;
    // An opt-out while a request is in flight ends the flush once that request is answered: the queue it came from
    // is gone (and may hold new events if the person opted back in meanwhile), so nothing more is sent or removed.
    const stopped = () => this.optedOut || this.optOuts !== optOuts;
    while (this.queue.length > 0 && batches < Tracker.MAX_BATCHES_PER_FLUSH && !stopped()) {
      const now = this.deps.clock();
      if (now < this.retryAt && !(force && batches === 0)) return;
      while (this.queue.length > 0 && now - this.queue[0].at > Tracker.MAX_AGE_MS) {
        this.queue.shift();
        this.dirty = true;
      }
      if (this.queue.length === 0) return;
      const batch = await this.nextBatch();
      if (stopped()) return;
      const answer = await this.deps.send(this.endpoint, this.body(batch, now));
      if (stopped()) return;
      const code = answer?.code ?? null;
      if (code === null || code === 408 || code === 409 || code === 429 || code >= 500) {
        this.failures += 1;
        const asked = Math.min(Math.max(answer?.retryAfterMs ?? 0, 0), Tracker.MAX_RETRY_AFTER_MS);
        this.retryAt = now + Math.max(this.retryDelay(), asked);
        // Offline and "slow down" are normal; a server error is ours, so the first one is reported.
        if (code !== null && code >= 500 && this.failures === 1) {
          await this.report("flush", `http_${code}`, `The service failed a batch with HTTP ${code}`);
        }
        return;
      }
      this.queue.splice(0, batch.length);
      this.dirty = true;
      this.failures = 0;
      this.retryAt = 0;
      if (code >= 200 && code < 300) this.noteAnswer(answer);
      // A refusal is a failure of ours or of the app's setup: report it (the batch can't succeed later).
      if (code >= 400) await this.report("flush", `http_${code}`, `The service refused a batch with HTTP ${code}`);
      batches += 1;
    }
  }

  /** Passes the replay settings of a 2xx /v1/app answer on (see `TrackerDeps.onReplaySettings`). */
  private noteAnswer(answer: Answer | null): void {
    const json = answer?.json;
    if (!this.deps.onReplaySettings || json === null || typeof json !== "object" || Array.isArray(json)) return;
    this.deps.onReplaySettings((json as Json)["replay"]);
  }

  /** The wait before the next send after `failures` failed sends in a row. */
  private retryDelay(): number {
    const doublings = Math.min(Math.max(this.failures - 1, 0), 10);
    return Math.min(Tracker.FIRST_RETRY_MS * 2 ** doublings, Tracker.MAX_RETRY_MS);
  }

  /** The visitor ID: the saved one, else a new random one (saved). Null before `configure`. */
  private visitorId(): string | null {
    if (!this.configured) return null;
    if (this.visitor !== null) return this.visitor;
    let saved = this.deps.visitors.get();
    if (saved === null) {
      saved = this.hex(32);
      this.deps.visitors.set(saved);
    }
    this.visitor = saved;
    return saved;
  }

  /** Starts a new session after 30 minutes without activity (or after `reset`). */
  private touchSession(): void {
    const now = this.deps.clock();
    if (this.session.length === 0 || now - this.lastActivity > Tracker.SESSION_MS) {
      this.session = this.hex(32);
      this.screenCount = 0;
    }
    this.lastActivity = now;
  }

  /** Queues `e`, dropping the oldest events beyond MAX_QUEUE, and sends once enough are waiting. */
  private async push(e: Json): Promise<void> {
    // Each event's own ID ("id"), so the stored data can tell a repeat from a second event (/v1/app keeps it).
    e["id"] = this.hex(16);
    this.queue.push(new Pending(e, this.deps.clock(), this.session, this.visitorId()));
    this.dirty = true;
    while (this.queue.length > Tracker.MAX_QUEUE) this.queue.shift();
    if (this.queue.length >= Tracker.SEND_AT) await this.flush();
  }

  /**
   * Writes the queue to the saved store when it changed (after each flush, so at most every 10 seconds, and when
   * the app goes to the background). An empty queue removes the saved copy.
   */
  private async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    if (this.queue.length === 0) {
      await this.deps.saved.save(null);
      return;
    }
    // This file is never sent: it is the queue as kept on the phone, so its keys are written without quotes.
    const list = this.queue.map((p) => ({ e: p.event, at: p.at, sid: p.sid, vid: p.vid ?? "", b: p.batch ?? "" }));
    await this.deps.saved.save(JSON.stringify(list));
  }

  /**
   * Puts the events saved by an earlier app run in front of anything tracked since (they are older), keeping the
   * newest MAX_QUEUE. A saved copy that can't be read is dropped rather than failing; events too old to send are
   * dropped by the next flush.
   */
  private restore(): void {
    const text = this.deps.saved.load();
    if (text === null) return;
    const earlier: Pending[] = [];
    try {
      const list: unknown = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error("not a list");
      for (const o of list) {
        const e = o?.e;
        if (e === null || typeof e !== "object" || Array.isArray(e)) throw new Error("bad event");
        if (typeof o.at !== "number" || typeof o.sid !== "string") throw new Error("bad event");
        const vid = typeof o.vid === "string" && o.vid.length > 0 ? o.vid : null;
        const p = new Pending(e as Json, o.at, o.sid, vid);
        p.batch = typeof o.b === "string" && o.b.length > 0 ? o.b : null;
        earlier.push(p);
      }
    } catch {
      void this.deps.saved.save(null);
      return;
    }
    this.queue.unshift(...earlier);
    while (this.queue.length > Tracker.MAX_QUEUE) this.queue.shift();
    this.dirty = true;
  }

  /**
   * The next batch. A batch tried before is sent again exactly as it was (its ID and the members still queued);
   * otherwise the first events that share one session and visitor, at most MAX_BATCH, become a new batch with a
   * new ID, and the queue is saved at once so the ID is on disk before the batch is sent.
   */
  private async nextBatch(): Promise<Pending[]> {
    const first = this.queue[0];
    if (first.batch !== null) {
      const id = first.batch;
      const same: Pending[] = [];
      for (const p of this.queue) {
        if (p.batch !== id || same.length >= Tracker.MAX_BATCH) break;
        same.push(p);
      }
      return same;
    }
    const vid = first.vid ?? this.visitorId();
    const batch: Pending[] = [];
    for (const p of this.queue) {
      if (batch.length >= Tracker.MAX_BATCH || p.batch !== null || p.sid !== first.sid) break;
      if ((p.vid ?? this.visitorId()) !== vid) break;
      batch.push(p);
    }
    const id = this.hex(32);
    for (const p of batch) p.batch = id;
    this.dirty = true;
    // Saved before the first send, not after: if the app is killed while that request is in flight (the case
    // batch IDs exist for), the next run must resend these events under this ID, or they'd be counted twice.
    await this.save();
    return batch;
  }

  /** The /v1/app body for `batch`: each event gets its age in milliseconds as "o". */
  private body(batch: Pending[], now: number): Json {
    const ev = batch.map((p) => ({ ...p.event, "o": Math.max(now - p.at, 0) }));
    const first = batch[0];
    return {
      "v": 1,
      "site": this.siteId,
      "app": this.appId,
      "b": first.batch,
      "sid": first.sid,
      "vid": first.vid ?? this.visitorId(),
      "ev": ev,
      "os": this.deps.os,
      "lang": this.deps.language(),
      "sv": SDK_VERSION,
      "lib": "react-native",
    };
  }

  /**
   * Reports a failure of this SDK itself to the platform's failures dataset (POST /v1/errors): at most 3 an app
   * run, nothing about the person or their events. The answer is not looked at.
   */
  private async report(step: string, name: string, message: string): Promise<void> {
    if (this.reportsLeft <= 0) return;
    this.reportsLeft -= 1;
    const body: Json = {
      "v": 1,
      "src": "react-native",
      "sv": SDK_VERSION,
      "where": step,
      "name": name,
      "msg": message,
      "site": this.siteId,
      "os": `${this.deps.os} ${this.deps.osVersion}`,
    };
    await this.deps.send(this.errorsEndpoint, body);
  }
}
