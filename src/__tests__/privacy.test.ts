/** Which taps replay keeps, from the cases the four mobile SDKs share (`data/tap_vectors.json`). */
import vectors from "./data/tap_vectors.json";
import { hideKeypads, tapAllowed } from "../privacy";
import type { ReplayNode } from "../replay";

for (const c of vectors.cases) {
  test(c.name, () => {
    const nodes = hideKeypads(c.nodes as ReplayNode[])!;
    for (const tap of c.taps) expect({ ...tap, keep: tapAllowed(nodes, tap.x, tap.y) }).toEqual(tap);
  });
}

test("a keypad becomes one grey box and what is around it stays", () => {
  const before = vectors.cases[0].nodes as ReplayNode[];
  const after = hideKeypads(before)!;
  expect(after.filter((n) => n.k === "grey")).toHaveLength(1);
  expect(after.filter((n) => n.k !== "grey")).toEqual(before.slice(0, 3));
});
