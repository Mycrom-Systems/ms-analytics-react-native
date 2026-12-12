/**
 * Unit tests for the replay sampling hash. The vectors were computed with the server's own Python `bucket`
 * (ms-analytics replay.py), so this SDK and the server agree on which sessions are recorded.
 */
import { bucket, isSampled } from "../hash";
import pkg from "../../package.json";
import { SDK_VERSION } from "../version";

/** bucket("r" + sid) vectors shared with the server and the other SDKs (a copy of ms-analytics
 * tests/data/app_sdk/hash_vectors.json; keep them the same). */
const VECTORS: Array<[string, number]> = (
  require("./data/hash_vectors.json") as { vectors: Array<{ text: string; bucket: number }> }
).vectors.map((v) => [v.text, v.bucket]);

test.each(VECTORS)("bucket(%s) is %i", (text, expected) => {
  expect(bucket(text)).toBe(expected);
});

test("the hash keeps 32 bits unsigned (no negative buckets on long texts)", () => {
  const b = bucket("r" + "f".repeat(500));
  expect(b).toBeGreaterThanOrEqual(0);
  expect(b).toBeLessThan(100);
});

test("a session is sampled when its bucket is below the sample", () => {
  const sid = "0".repeat(32); // bucket 42
  expect(isSampled(sid, 42)).toBe(false);
  expect(isSampled(sid, 43)).toBe(true);
  expect(isSampled(sid, 0)).toBe(false);
  expect(isSampled(sid, 100)).toBe(true);
  expect(isSampled(sid, 250)).toBe(true);
  expect(isSampled(sid, -5)).toBe(false);
  expect(isSampled(sid, NaN)).toBe(false);
});

test("the version in package.json is the one the SDK sends", () => {
  expect(pkg.version).toBe(SDK_VERSION);
});
