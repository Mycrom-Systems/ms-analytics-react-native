/**
 * Unit tests for the replay sampling hash. The vectors were computed with the server's own Python `bucket`
 * (ms-analytics replay.py), so this SDK and the server agree on which sessions are recorded.
 */
import { bucket, isSampled } from "../hash";
import pkg from "../../package.json";
import { SDK_VERSION } from "../version";

/** bucket("r" + sid) for a few session IDs, from the server's implementation. */
const VECTORS: Array<[string, number]> = [
  ["r00000000000000000000000000000000", 42],
  ["rffffffffffffffffffffffffffffffff", 86],
  ["r0123456789abcdef0123456789abcdef", 18],
  ["ra1b2c3d4e5f60718293a4b5c6d7e8f90", 22],
  ["rdeadbeefdeadbeefdeadbeefdeadbeef", 6],
  ["r00000000000000000000000000000001", 43],
];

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
