/**
 * The replay sampling hash shared by the web tag, the server (ms-analytics replay.bucket) and every SDK.
 * Plain TypeScript with no React Native import, so the unit tests run it directly.
 */

/**
 * A stable number from 0 to 99 for a text: h starts at 0 and, for each character, becomes
 * (h * 31 + character code) kept to 32 bits (unsigned); the result is h % 100.
 *
 * `>>> 0` keeps the low 32 bits as an unsigned number. h * 31 + code stays below 2^37, which a JavaScript number
 * holds exactly, so no precision is lost before the cut.
 */
export function bucket(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = (h * 31 + text.charCodeAt(i)) >>> 0;
  }
  return h % 100;
}

/**
 * True when the session `sid` is recorded on a site whose replay sample is `sample` percent:
 * bucket("r" + sid) < sample. A sample outside 0-100 is clamped; one that isn't a number records nothing.
 */
export function isSampled(sid: string, sample: number): boolean {
  if (typeof sample !== "number" || !Number.isFinite(sample)) return false;
  const pct = Math.max(0, Math.min(100, sample));
  return bucket("r" + sid) < pct;
}
