/**
 * What replay hides because of where it is on the screen: number pads the app draws itself, and taps that could
 * give away what was typed on one.
 *
 * The phone's own keyboard is another window, so its keys never reach the SDK. A PIN pad drawn by the app is made of
 * ordinary buttons: with their places known, tap positions spell the PIN. So a group of boxes laid out like a keypad
 * is sent as one grey box, and a tap that lands on anything grey (a keypad, a private area, a web view, a map) is
 * never kept. When in doubt the tap is dropped.
 *
 * The rules are the same in all four SDKs (iOS `ReplayPrivacy.swift`, Android `ReplayPrivacy.kt`, Flutter
 * `replay_privacy.dart`), checked by the shared cases in `tap_vectors.json`: change them together.
 */
import type { ReplayNode } from "./replay";

/** A rectangle in screen points: left, top, right and bottom. */
interface Area {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** One possible key: a node's rectangle and its centre. */
interface Cell {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A key is at least this big and at most this big, in points (bigger things are cards or photos). */
const MIN_W = 4;
const MAX_W = 360;
const MIN_H = 8;
const MAX_H = 160;
/** Centres this close, in points, are in the same row or column. */
const NEAR = 8;
/** Fewest keys that make a keypad: the digits 1 to 9, less one that is made differently (a 1 without letters). */
const MIN_KEYS = 8;
/** This many keys in one row are a row of digits, a letter keyboard or a calendar. */
const LONG_ROW = 7;
/** Rows of one keypad are at most this far apart, in points. */
const MAX_PITCH = 220;

/** Groups `cells` into rows by the height of their centres, top to bottom; each row is sorted left to right. */
function rowsOf(cells: Cell[]): Cell[][] {
  const rows: Cell[][] = [];
  for (const c of [...cells].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    if (row && c.y - row[0].y <= NEAR) row.push(c);
    else rows.push([c]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  return rows;
}

/** The centres of a sorted row, leaving out one drawn on top of another (a button and its label). */
function columnsOf(row: Cell[]): number[] {
  const xs: number[] = [];
  for (const c of row) if (xs.length === 0 || c.x - xs[xs.length - 1] > NEAR) xs.push(c.x);
  return xs;
}

/** The runs of three or more evenly spaced centres in `xs` (the columns a keypad could have). */
function evenRuns(xs: number[]): number[][] {
  const runs: number[][] = [];
  for (let i = 0; i + 2 < xs.length; i++) {
    let min = xs[i + 1] - xs[i];
    let max = min;
    let end = i + 1;
    while (end + 1 < xs.length) {
      const gap = xs[end + 1] - xs[end];
      if (Math.max(max, gap) > 1.35 * Math.min(min, gap)) break;
      min = Math.min(min, gap);
      max = Math.max(max, gap);
      end += 1;
    }
    if (end - i >= 2) runs.push(xs.slice(i, end + 1));
  }
  return runs;
}

/** The rectangle around `cells`, grown by `padX` and `padY` on each side (so a lone 0 under the 8 is inside). */
function around(cells: Cell[], padX: number, padY: number): Area {
  const a: Area = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
  for (const c of cells) {
    a.l = Math.min(a.l, c.x - c.w / 2);
    a.t = Math.min(a.t, c.y - c.h / 2);
    a.r = Math.max(a.r, c.x + c.w / 2);
    a.b = Math.max(a.b, c.y + c.h / 2);
  }
  return { l: a.l - padX, t: a.t - padY, r: a.r + padX, b: a.b + padY };
}

/** The keypads among cells of one size. */
function keypadsIn(cells: Cell[]): Area[] {
  const found: Area[] = [];
  const rows = rowsOf(cells);
  for (const row of rows) {
    if (columnsOf(row).length >= LONG_ROW) found.push(around(row, NEAR, Math.max(...row.map((c) => c.h))));
  }
  for (const template of rows) {
    for (const columns of evenRuns(columnsOf(template))) {
      // Every row's keys that stand in these columns; a row with fewer than two isn't part of the grid.
      let block: Cell[][] = [];
      let keys = 0;
      const finish = () => {
        if (block.length >= 2 && keys >= MIN_KEYS) {
          const pitch = (block[block.length - 1][0].y - block[0][0].y) / (block.length - 1);
          const step = (columns[columns.length - 1] - columns[0]) / (columns.length - 1);
          found.push(around(block.flat(), step / 2, pitch));
        }
        block = [];
        keys = 0;
      };
      for (const row of rows) {
        const inColumns = row.filter((c) => columns.some((x) => Math.abs(c.x - x) <= NEAR));
        const count = columnsOf(inColumns).length;
        if (count < 2) continue;
        if (block.length > 0 && row[0].y - block[block.length - 1][0].y > MAX_PITCH) finish();
        block.push(inColumns);
        keys += count;
      }
      finish();
    }
  }
  return found;
}

/** Every area of `nodes` that is laid out like a keypad. Only boxes and labels count: a grid of photos isn't one. */
function keypads(nodes: ReplayNode[]): Area[] {
  const cells: Cell[] = [];
  for (const n of nodes) {
    if ((n.k === "box" || n.k === "text") && n.w >= MIN_W && n.w <= MAX_W && n.h >= MIN_H && n.h <= MAX_H) {
      cells.push({ x: n.x + n.w / 2, y: n.y + n.h / 2, w: n.w, h: n.h });
    }
  }
  if (cells.length < LONG_ROW) return [];
  const found: Area[] = [];
  const seen = new Set<string>();
  for (const seed of cells) {
    const size = `${Math.round(seed.w)}x${Math.round(seed.h)}`;
    if (seen.has(size)) continue;
    seen.add(size);
    // Keys share a height; a label's width depends on its digit ("1" is narrower than "8").
    const alike = cells.filter(
      (c) => Math.abs(c.h - seed.h) <= 0.2 * seed.h && c.w >= 0.5 * seed.w && c.w <= 2 * seed.w,
    );
    if (alike.length >= LONG_ROW) found.push(...keypadsIn(alike));
  }
  return found;
}

/** True when `n`'s centre is in `a` and it isn't something bigger behind it (a card, the screen's background). */
function within(n: ReplayNode, a: Area): boolean {
  const x = n.x + n.w / 2;
  const y = n.y + n.h / 2;
  return x >= a.l && x <= a.r && y >= a.t && y <= a.b && n.w * n.h <= (a.r - a.l) * (a.b - a.t);
}

/** `nodes` with every keypad replaced by one grey box, on top. The same list when there is none. */
export function hideKeypads(nodes: ReplayNode[]): ReplayNode[] {
  const areas = keypads(nodes);
  if (areas.length === 0) return nodes;
  // One box around areas that overlap, so the same pad found twice (keys and their labels) is one box.
  const merged: Area[] = [];
  for (const area of areas) {
    let a = area;
    for (let i = merged.length - 1; i >= 0; i--) {
      const m = merged[i];
      if (a.l <= m.r && m.l <= a.r && a.t <= m.b && m.t <= a.b) {
        a = { l: Math.min(a.l, m.l), t: Math.min(a.t, m.t), r: Math.max(a.r, m.r), b: Math.max(a.b, m.b) };
        merged.splice(i, 1);
        i = merged.length; // the bigger box may reach one that was passed over
      }
    }
    merged.push(a);
  }
  const round = (v: number) => Math.round(v * 10) / 10;
  const out = nodes.filter((n) => !merged.some((a) => within(n, a)));
  for (const a of merged) {
    out.push({ k: "grey", x: round(a.l), y: round(a.t), w: round(a.r - a.l), h: round(a.b - a.t) });
  }
  return out;
}

/**
 * True when a tap at (x, y) may be kept, given the screen as it was when the finger went down (`nodes`, after
 * `hideKeypads`). False on anything grey: a keypad, a private area, a web view, a map or anything else that
 * can't be read.
 */
export function tapAllowed(nodes: ReplayNode[], x: number, y: number): boolean {
  return !nodes.some((n) => n.k === "grey" && x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h);
}
