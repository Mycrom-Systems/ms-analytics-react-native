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

/** A key is at least this big, in points. */
const MIN_W = 4;
const MIN_H = 8;
/** A key is at most this big, in points, or this share of the window when that is more (bigger things are cards). */
const MAX_W = 360;
const MAX_W_SHARE = 0.36;
const MAX_H = 160;
const MAX_H_SHARE = 0.2;
/** Centres this close, in points, are in the same column; in the same row also when they are a quarter key apart. */
const NEAR = 8;
/** Fewest keys in only two columns that make one: all ten digits, five rows of two. */
const MIN_KEYS_OF_TWO = 10;
/** Fewest keys that make a keypad: the digits 1 to 9, less two that are made differently or don't show. */
const MIN_KEYS = 7;
/** This many keys in one row are a row of digits, a letter keyboard or a calendar. */
const LONG_ROW = 7;
/** Rows of one keypad are at most this far apart, in points, or this share of the window. */
const MAX_PITCH = 220;
const MAX_PITCH_SHARE = 0.3;
/** A key by itself (a 0) this many rows above or below the others still belongs to them. */
const LONER = 2.5;
/** The most comparisons for one screen: the search runs on the thread the app draws on. */
const MAX_WORK = 60_000;

/** What one search may still spend, and the furthest apart two rows may be. */
interface Search {
  work: number;
  pitch: number;
}

/** Counts `n` comparisons. False once there were too many: the search is given up. */
function spend(s: Search, n: number): boolean {
  s.work -= n;
  return s.work >= 0;
}

/** Groups `cells` into rows by the height of their centres, top to bottom; each row is sorted left to right. */
function rowsOf(cells: Cell[]): Cell[][] {
  const rows: Cell[][] = [];
  for (const c of [...cells].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    if (row && c.y - row[0].y <= Math.max(NEAR, row[0].h / 4)) row.push(c);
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

/** How many of `columns` have a centre of `xs` in them; both are sorted. Plain loops: it runs for every row and grid. */
function matches(xs: number[], columns: number[]): number {
  let count = 0;
  let i = 0;
  for (let c = 0; c < columns.length; c++) {
    while (i < xs.length && xs[i] < columns[c] - NEAR) i++;
    if (i < xs.length && xs[i] <= columns[c] + NEAR) count++;
  }
  return count;
}

/** The cells of `rows` that stand in one of `columns`. */
function cellsIn(rows: Cell[][], columns: number[]): Cell[] {
  return rows.flatMap((row) => row.filter((c) => columns.some((x) => Math.abs(c.x - x) <= NEAR)));
}

/**
 * The area of the keypad whose `block` of rows has `keys` keys in `columns`, or null when they are too few. A key by
 * itself in its row (the 7 when 8 and 9 don't show, the 0) counts too, but only one: a list below isn't more keys.
 */
function keypadArea(rows: Cell[][], centres: number[][], block: number[], keys: number, columns: number[]): Area | null {
  // One fewer here, for the key by itself.
  if (block.length < 2 || keys < (columns.length === 2 ? MIN_KEYS_OF_TWO : MIN_KEYS - 1)) return null;
  const top = rows[block[0]][0].y;
  const bottom = rows[block[block.length - 1]][0].y;
  const pitch = (bottom - top) / (block.length - 1);
  const step = (columns[columns.length - 1] - columns[0]) / (columns.length - 1);
  const reach = LONER * pitch;
  const alone = rows.filter(
    (row, i) => row[0].y >= top - reach && row[0].y <= bottom + reach && matches(centres[i], columns) === 1,
  );
  if (keys + Math.min(alone.length, 1) < MIN_KEYS) return null;
  const pad = around(cellsIn(block.map((i) => rows[i]), columns), step / 2, pitch);
  const more = around(cellsIn(alone, columns), NEAR, NEAR);
  return {
    l: Math.min(pad.l, more.l),
    t: Math.min(pad.t, more.t),
    r: Math.max(pad.r, more.r),
    b: Math.max(pad.b, more.b),
  };
}

/** Adds the keypads among cells of one size to `found`. False when that was too much work. */
function keypadsIn(cells: Cell[], search: Search, found: Area[]): boolean {
  const rows = rowsOf(cells);
  const centres = rows.map(columnsOf);
  rows.forEach((row, i) => {
    if (centres[i].length >= LONG_ROW) found.push(around(row, NEAR, Math.max(...row.map((c) => c.h))));
  });
  const tried = new Set<string>();
  for (const template of centres) {
    for (const columns of template.length === 2 ? [template] : evenRuns(template)) {
      const name = columns.map((x) => Math.round(x)).join();
      if (tried.has(name)) continue;
      tried.add(name);
      if (!spend(search, cells.length + rows.length * columns.length)) return false;
      // Every row with keys in these columns; a row with fewer than two isn't part of the grid.
      let block: number[] = [];
      let keys = 0;
      const finish = () => {
        const area = keypadArea(rows, centres, block, keys, columns);
        if (area) found.push(area);
        block = [];
        keys = 0;
      };
      for (let i = 0; i < rows.length; i++) {
        const count = matches(centres[i], columns);
        if (count < 2) continue;
        if (block.length > 0 && rows[i][0].y - rows[block[block.length - 1]][0].y > search.pitch) finish();
        block.push(i);
        keys += count;
      }
      finish();
    }
  }
  return true;
}

/**
 * Every area of `nodes` that is laid out like a keypad. Only boxes and labels count: a grid of photos isn't one. Null
 * when there was too much to look through.
 */
function keypads(nodes: ReplayNode[]): Area[] | null {
  // The window reaches at least as far as what is in it.
  const width = Math.max(0, ...nodes.map((n) => n.x + n.w));
  const height = Math.max(0, ...nodes.map((n) => n.y + n.h));
  const maxW = Math.max(MAX_W, MAX_W_SHARE * width);
  const maxH = Math.max(MAX_H, MAX_H_SHARE * height);
  const cells: Cell[] = [];
  for (const n of nodes) {
    if ((n.k === "box" || n.k === "text") && n.w >= MIN_W && n.w <= maxW && n.h >= MIN_H && n.h <= maxH) {
      cells.push({ x: n.x + n.w / 2, y: n.y + n.h / 2, w: n.w, h: n.h });
    }
  }
  const found: Area[] = [];
  if (cells.length < MIN_KEYS) return found;
  const search: Search = { work: MAX_WORK, pitch: Math.max(MAX_PITCH, MAX_PITCH_SHARE * height) };
  const seen = new Set<string>();
  for (const seed of cells) {
    // Keys share a height; a label's width depends on its digit ("1" is narrower than "8").
    // Widths a fifth apart find the same keys, so only one of them is tried.
    const size = `${Math.round(seed.h)}x${Math.floor(Math.log(seed.w) / Math.log(1.2))}`;
    if (seen.has(size)) continue;
    seen.add(size);
    if (!spend(search, cells.length)) return null;
    const alike: Cell[] = [];
    let name = "";
    cells.forEach((c, i) => {
      if (Math.abs(c.h - seed.h) > 0.2 * seed.h || c.w < 0.5 * seed.w || c.w > 2 * seed.w) return;
      alike.push(c);
      name += `${i} `;
    });
    if (seen.has(name)) continue;
    seen.add(name);
    if (alike.length >= MIN_KEYS && !keypadsIn(alike, search, found)) return null;
  }
  return found;
}

/** True when `n`'s centre is in `a` and it isn't something bigger behind it (a card, the screen's background). */
function within(n: ReplayNode, a: Area): boolean {
  const x = n.x + n.w / 2;
  const y = n.y + n.h / 2;
  return x >= a.l && x <= a.r && y >= a.t && y <= a.b && n.w * n.h <= (a.r - a.l) * (a.b - a.t);
}

/**
 * `nodes` with every keypad replaced by one grey box, on top. The same list when there is none. Null when there was too
 * much to search: a keypad may be there, so the screen must be treated as one that couldn't be read whole.
 */
export function hideKeypads(nodes: ReplayNode[]): ReplayNode[] | null {
  const areas = keypads(nodes);
  if (areas === null) return null;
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
 * `hideKeypads`). False on anything grey (a keypad, a private area, a web view, a map or anything else that can't be
 * read) and on a password field.
 */
export function tapAllowed(nodes: ReplayNode[], x: number, y: number): boolean {
  return !nodes.some((n) => (n.k === "grey" || n.k === "secure") && x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h);
}
