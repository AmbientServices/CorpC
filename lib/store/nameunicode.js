/**
 * <pitch>
 * The Unicode properties local-disk names are spelled by (AmbientServer's NameUnicode): combining marks, case classes and NFC, from the table the
 * engine's package embeds (conformance/text/name-unicode.txt, Unicode 16.0.0), never the browser's own `toUpperCase` or `normalize`, which follow
 * the browser's Unicode version and use full case mappings.
 * </pitch>
 * <pledge>
 * Every answer is the table's, as NameUnicode answers it: `isCombiningMark` (Mn, Mc, Me), `caseOf` ('shifted', 'odd' or 'none', from the simple
 * case mappings; ASCII is 'none'), `changesUnderNfc` (Full_Composition_Exclusion), and `toNfc` / `isNfc` (UAX #15, Hangul composed
 * algorithmically). A code point the table does not list is an uncased non-mark starter with no decomposition; so is an unpaired surrogate.
 * </pledge>
 * <plan>
 * The rows are parsed on first use into sorted range arrays (binary-searched) and maps. Text below U+0300 is NFC without a lookup. Decomposition
 * recurses at most MAX_DECOMPOSITION_DEPTH levels (the table's deepest is three).
 * </plan>
 * <pin>The table and the spelling it gives: AmbientServer's `AtomicFileUtility.PercentEncode` Pin (docs/PROPOSAL.LocalDiskNameAliasing.md there).</pin>
 */

import { NAME_UNICODE_ROWS } from './nameunicodetable.js';

const MAX_DECOMPOSITION_DEPTH = 8;
const S_BASE = 0xac00, L_BASE = 0x1100, V_BASE = 0x1161, T_BASE = 0x11a7;
const L_COUNT = 19, V_COUNT = 21, T_COUNT = 28, N_COUNT = V_COUNT * T_COUNT, S_COUNT = L_COUNT * N_COUNT;

let table = null;

function load() {
  const marks = [], shifted = [], odd = [], ccc = [], excluded = [];
  const decompositions = new Map();
  for (const row of NAME_UNICODE_ROWS.split('|')) {
    const fields = row.split(' ');
    const values = fields.slice(1).map((h) => parseInt(h, 16));
    switch (fields[0]) {
      case 'm': marks.push(values[0], values[1]); break;
      case 'u': shifted.push(values[0], values[1]); break;
      case 'o': odd.push(values[0], values[1]); break;
      case 'x': excluded.push(values[0], values[1]); break;
      case 'c': ccc.push(values[0], values[1], values[2]); break;
      case 'd': decompositions.set(values[0], values.slice(1)); break;
      default: throw new Error(`The name table has a row of unknown kind: ${row}`);
    }
  }
  const compositions = new Map();
  for (const [composite, parts] of decompositions) {
    // A PRIMARY COMPOSITE: a two-part canonical decomposition not excluded from composition (UAX #15).
    if (parts.length === 2 && rangeIndex(excluded, composite, 2) < 0) compositions.set(parts[0] * 0x200000 + parts[1], composite);
  }
  return { marks, shifted, odd, ccc, excluded, decompositions, compositions };
}

function data() { return table ??= load(); }

/** The index of the run of `ranges` (flattened, `stride` values per run, the first two its first and last code point) holding `cp`, or -1. */
function rangeIndex(ranges, cp, stride) {
  let low = 0, high = ranges.length / stride - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const at = middle * stride;
    if (cp < ranges[at]) high = middle - 1;
    else if (cp > ranges[at + 1]) low = middle + 1;
    else return at;
  }
  return -1;
}

/** Whether `cp` is a combining mark (Mn, Mc or Me), which attaches to the character before it. */
export function isCombiningMark(cp) { return cp >= 0x300 && rangeIndex(data().marks, cp, 2) >= 0; }

/** The case class of `cp`: 'shifted' (an uppercase letter whose case round-trips), 'odd' (cased, but its case does not round-trip) or 'none'. */
export function caseOf(cp) {
  if (cp < 0x80) return 'none';
  const t = data();
  if (rangeIndex(t.shifted, cp, 2) >= 0) return 'shifted';
  return rangeIndex(t.odd, cp, 2) >= 0 ? 'odd' : 'none';
}

/** The canonical combining class of `cp`. */
export function combiningClass(cp) {
  if (cp < 0x300) return 0;
  const t = data();
  const at = rangeIndex(t.ccc, cp, 3);
  return at < 0 ? 0 : t.ccc[at + 2];
}

/** Whether NFC changes `cp` standing alone (it is excluded from composition). */
export function changesUnderNfc(cp) { return cp >= 0x300 && rangeIndex(data().excluded, cp, 2) >= 0; }

function allBelow300(text) {
  for (let i = 0; i < text.length; ++i) if (text.charCodeAt(i) >= 0x300) return false;
  return true;
}

/** Whether `text` is in NFC by the table. */
export function isNfc(text) { return allBelow300(text) || toNfc(text) === text; }

/** `text` in NFC by the table; an unpaired surrogate is kept as it is. */
export function toNfc(text) {
  if (allBelow300(text)) return text;
  const decomposed = [];
  for (let i = 0; i < text.length;) {
    const cp = codePointAt(text, i);
    i += cp > 0xffff ? 2 : 1;
    decompose(cp, decomposed, 0);
  }
  reorder(decomposed);
  compose(decomposed);
  let out = '';
  for (const cp of decomposed) out += String.fromCodePoint(cp);
  return out;
}

/** The code point at `i`, or the lone surrogate there (String.codePointAt already returns a lone surrogate's own value). */
function codePointAt(text, i) { return text.codePointAt(i); }

function decompose(cp, out, depth) {
  const s = cp - S_BASE;
  if (s >= 0 && s < S_COUNT) {
    out.push(L_BASE + Math.floor(s / N_COUNT), V_BASE + Math.floor((s % N_COUNT) / T_COUNT));
    if (s % T_COUNT !== 0) out.push(T_BASE + (s % T_COUNT));
    return;
  }
  const parts = cp < 0xc0 ? undefined : data().decompositions.get(cp);
  if (!parts) { out.push(cp); return; }
  if (depth >= MAX_DECOMPOSITION_DEPTH) throw new Error(`The name table decomposes U+${cp.toString(16).toUpperCase()} deeper than ${MAX_DECOMPOSITION_DEPTH} levels.`);
  for (const part of parts) decompose(part, out, depth + 1);
}

/** The canonical ordering: each run of non-starters stably sorted by combining class. */
function reorder(cps) {
  for (let i = 1; i < cps.length; ++i) {
    const ccc = combiningClass(cps[i]);
    if (ccc === 0) continue;
    for (let at = i; at > 0 && combiningClass(cps[at - 1]) > ccc; --at) [cps[at - 1], cps[at]] = [cps[at], cps[at - 1]];
  }
}

/** The canonical composition (UAX #15): each character joins the last starter before it unless a character between them blocks it. */
function compose(cps) {
  if (!cps.length) return;
  let starter = combiningClass(cps[0]) === 0 ? 0 : -1;
  let written = 1;
  for (let i = 1; i < cps.length; ++i) {
    const cp = cps[i];
    const ccc = combiningClass(cp);
    if (starter >= 0) {
      const lastCcc = written - 1 === starter ? -1 : combiningClass(cps[written - 1]);
      const blocked = lastCcc >= 0 && (lastCcc === 0 || lastCcc >= ccc);
      const composite = blocked ? undefined : composeOf(cps[starter], cp);
      if (composite !== undefined) { cps[starter] = composite; continue; }
    }
    if (ccc === 0) starter = written;
    cps[written++] = cp;
  }
  cps.length = written;
}

function composeOf(first, second) {
  const l = first - L_BASE, v = second - V_BASE;
  if (l >= 0 && l < L_COUNT && v >= 0 && v < V_COUNT) return S_BASE + (l * V_COUNT + v) * T_COUNT;
  const s = first - S_BASE, t = second - T_BASE;
  if (s >= 0 && s < S_COUNT && s % T_COUNT === 0 && t > 0 && t < T_COUNT) return first + t;
  return data().compositions.get(first * 0x200000 + second);
}
