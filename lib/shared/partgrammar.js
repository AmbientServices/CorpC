// The document-set part grammar (DESIGN.DocumentSets.md, "Filename grammar" and "Ordinal segment encoding"):
//
//   part        := path "-L" level [ "-" note ] ".md"
//   path        := segment ("." segment)*
//   segment     := marker-form | bare-form
//   marker-form := [A-Z] [0-9]+      exactly (marker - 'A' + 2) digits
//   bare-form   := [0-9]+            one digit generated; any length hand-authored (zero-padded)
//   level       := [0-9][0-9]        01..99: the absolute level a single '#' denotes in this part
//   note        := [^.]*             ignored by the reader
//
// The path is the address of the part's FIRST piece, and the reader sorts parts STRUCTURALLY (decoded integers, parent before
// child) rather than trusting enumeration order. Segments are decoded to canonical decimal STRINGS (no leading zeros), because an
// ordinal may legitimately reach 10^26 and a JS number cannot hold that exactly; comparison is by length, then lexically.
// No Node imports: this module runs unchanged in the browser.

/** The most digits a segment may carry (marker `Z`); beyond it an ordinal is refused, never emitted with a marker past Z. */
export const MAX_SEGMENT_DIGITS = 27;

/** The deepest absolute level the two-digit level token can state. */
export const MAX_PART_LEVEL = 99;

const PART_NAME = /^([0-9A-Z][0-9A-Z.]*)-L([0-9]{2})(?:-([^.]*))?\.md$/i;

/** Canonical decimal: leading zeros removed ("0" stays "0"). */
function canonical(digits) {
  const trimmed = digits.replace(/^0+/, '');
  return trimmed.length === 0 ? '0' : trimmed;
}

/**
 * EncodeSegment(n): a bare single digit, else a length marker ('A' + digits - 2) then the digits. One-based: 0 is refused.
 * @param {number|bigint|string} n
 * @returns {string}
 */
export function encodeSegment(n) {
  const digits = canonical(typeof n === 'string' ? n : BigInt(n).toString());
  if (!/^[0-9]+$/.test(digits) || digits === '0') throw new RangeError(`segment ordinals are one-based decimals; got ${n}`);
  if (digits.length > MAX_SEGMENT_DIGITS) throw new RangeError(`segment ordinal has ${digits.length} digits; at most ${MAX_SEGMENT_DIGITS}`);
  if (digits.length === 1) return digits;
  return String.fromCharCode(65 + digits.length - 2) + digits;
}

/**
 * DecodeSegment(s): the canonical decimal string of one segment, either form, or null when it is not a segment.
 * @param {string} s
 * @returns {string|null}
 */
export function decodeSegment(s) {
  if (!s) return null;
  if (/^[0-9]+$/.test(s)) return canonical(s);   // bare, or the human zero-padded form
  if (!/^[A-Z][0-9]+$/.test(s)) return null;
  const count = s.charCodeAt(0) - 65 + 2;
  if (s.length !== count + 1) return null;
  return canonical(s.slice(1));
}

/** Compares two canonical decimal strings numerically. */
export function compareDecimal(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Parses a part's leaf file name, or returns null when it does not match the grammar.
 * @param {string} leaf a file name such as `2.1.A31.1.9-L02.md` or `0001-L01-introduction.md`
 * @returns {{path: string[], address: string, level: number, note: string}|null}
 *   path: the canonical decimal of each segment; address: the display form (`2.1.31.1.9`); level: the part's base
 */
export function parsePartName(leaf) {
  if (typeof leaf !== 'string') return null;
  const match = PART_NAME.exec(leaf);
  if (!match) return null;
  // The marker is uppercase in the grammar; the case-insensitive match only admits `.MD`/`-l` spellings a case-folding filesystem
  // may hand back, so the path itself is re-checked strictly below.
  if (/[a-z]/.test(match[1])) return null;
  const segments = match[1].split('.');
  const path = [];
  for (const segment of segments) {
    const decoded = decodeSegment(segment);
    if (decoded === null || decoded === '0') return null;
    if (decoded.length > MAX_SEGMENT_DIGITS) return null;
    path.push(decoded);
  }
  const level = Number(match[2]);
  if (level < 1 || level > MAX_PART_LEVEL) return null;
  return { path, address: path.join('.'), level, note: match[3] ?? '' };
}

/** Whether a leaf file name is a part of a document set. */
export function isPartName(leaf) {
  return parsePartName(leaf) !== null;
}

/**
 * Formats a part's file name from its first piece's address (decimal segments) and its base level — what a converter writes.
 * @param {Array<number|string>} address
 * @param {number} level
 */
export function formatPartName(address, level) {
  if (!Number.isInteger(level) || level < 1 || level > MAX_PART_LEVEL) throw new RangeError(`part level must be 1..${MAX_PART_LEVEL}; got ${level}`);
  return address.map((n) => encodeSegment(n)).join('.') + '-L' + String(level).padStart(2, '0') + '.md';
}

/**
 * SET ORDER: structural comparison of two parsed part names — segment by segment numerically, a parent (a prefix) before its
 * children, then by level, then by note, then by the raw name so the order is total and deterministic.
 */
export function compareParts(a, b, nameA = '', nameB = '') {
  const n = Math.min(a.path.length, b.path.length);
  for (let i = 0; i < n; ++i) {
    const c = compareDecimal(a.path[i], b.path[i]);
    if (c !== 0) return c;
  }
  if (a.path.length !== b.path.length) return a.path.length - b.path.length;
  if (a.level !== b.level) return a.level - b.level;
  if (a.note !== b.note) return a.note < b.note ? -1 : 1;
  return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
}

/** Sorts leaf names that are parts into set order (non-parts are dropped). */
export function sortParts(leaves) {
  return leaves
    .map((name) => ({ name, part: parsePartName(name) }))
    .filter((entry) => entry.part !== null)
    .sort((x, y) => compareParts(x.part, y.part, x.name, y.name))
    .map((entry) => entry.name);
}
