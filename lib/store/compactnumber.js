// SortableCompactNumber (AtomicFileDatabase/AtomicFileDatabaseModel/SortableCompactNumber.cs): a non-negative long as a short, self-delimiting,
// ORDER-PRESERVING string. It spells a property's shortcut number at the head of every index key (PropertyShortcuts.Encode) and a posting
// segment's bucket ordinal at its tail (PostingSegments: term + NUL + bucket).
//
// The alphabet is code points 0x03..0x7C minus '.' and '/' (120 characters, ascending, so character order IS value order). The first 110
// characters are single-character values 0..109; the last 10 are LENGTH PREFIXES announcing 1..10 base-110 digits, each class biased by the
// count of every narrower class so no value has two spellings. Values up to 2^63-1 are exact: decode builds a BigInt and exposes it through
// the long rule (varint.js `toSafe`).
// No Node imports: this module runs unchanged in the browser.

/** The lowest alphabet character (index 0). */
export const FIRST_ALPHABET_CHAR = '\u0003';
/** The highest alphabet character (index 119). */
export const LAST_ALPHABET_CHAR = '|';
export const ALPHABET_SIZE = 120;
export const LENGTH_PREFIX_COUNT = 10;
export const BASE = ALPHABET_SIZE - LENGTH_PREFIX_COUNT;
/** The largest value spelled by one character (109). */
export const MAX_SINGLE_CHARACTER_VALUE = BASE - 1;
export const MAX_ENCODED_LENGTH = 1 + LENGTH_PREFIX_COUNT;

const LONG_MAX = (1n << 63n) - 1n;

const ALPHABET = (() => {
  const chars = [];
  for (let c = 0x03; c <= 0x7c; ++c) if (c !== 0x2e && c !== 0x2f) chars.push(String.fromCharCode(c));
  return chars;
})();

const INDEX_OF = (() => {
  const map = new Int8Array(0x7d).fill(-1);
  ALPHABET.forEach((ch, i) => { map[ch.charCodeAt(0)] = i; });
  return map;
})();

// CLASS_START[k] is the first value of the k-digit class (k = 1..10); only the starts are kept, and every start fits a long.
const CLASS_START = (() => {
  const starts = [0n];
  let start = BigInt(BASE);
  let width = BigInt(BASE);
  for (let k = 1; k <= LENGTH_PREFIX_COUNT; ++k) {
    starts.push(start);
    start += width;
    width *= BigInt(BASE);
  }
  return starts;
})();

/** The alphabet index of a character, or -1 when it is not an alphabet character. */
export function indexOf(ch) {
  const c = typeof ch === 'number' ? ch : ch.charCodeAt(0);
  return c < INDEX_OF.length ? INDEX_OF[c] : -1;
}

/** The alphabet character at `index` (0..119). */
export function characterAt(index) { return ALPHABET[index]; }

/**
 * Encodes a non-negative long.
 * @param {number|bigint|string} value 0 .. 2^63-1 (a Number must be a safe integer; a string is a decimal long)
 * @returns {string}
 */
export function encode(value) {
  const v = BigInt(value);
  if (v < 0n) throw new RangeError(`${value} is negative; only non-negative values have a compact spelling.`);
  if (v > LONG_MAX) throw new RangeError(`${value} is past the largest long.`);
  if (v < BigInt(BASE)) return ALPHABET[Number(v)];
  // The class is the LAST one whose start is at or below the value.
  let digits = LENGTH_PREFIX_COUNT;
  while (CLASS_START[digits] > v) --digits;
  let offset = v - CLASS_START[digits];
  const out = new Array(digits + 1);
  out[0] = ALPHABET[BASE + digits - 1];
  for (let i = digits; i >= 1; --i) {
    out[i] = ALPHABET[Number(offset % BigInt(BASE))];
    offset /= BigInt(BASE);
  }
  return out.join('');
}

/**
 * Decodes the encoding at the START of `text` (the encoding is self-delimiting, so trailing characters are allowed and not consumed).
 * @param {string} text
 * @param {number} [at=0]
 * @returns {{ value: number|string, big: bigint, consumed: number } | null} null where SortableCompactNumber.TryDecode returns false
 */
export function tryDecode(text, at = 0) {
  if (at >= text.length) return null;
  const lead = indexOf(text.charCodeAt(at));
  if (lead < 0) return null;
  if (lead < BASE) return { value: lead, big: BigInt(lead), consumed: 1 };
  const digits = lead - BASE + 1;
  if (text.length - at < 1 + digits) return null;
  let offset = 0n;
  for (let i = 1; i <= digits; ++i) {
    const digit = indexOf(text.charCodeAt(at + i));
    if (digit < 0 || digit >= BASE) return null;
    offset = offset * BigInt(BASE) + BigInt(digit);
  }
  const decoded = CLASS_START[digits] + offset;
  if (decoded > LONG_MAX) return null;   // the widest class can spell values a long cannot hold: refused, not wrapped
  const n = Number(decoded);
  return { value: Number.isSafeInteger(n) ? n : decoded.toString(), big: decoded, consumed: 1 + digits };
}

/** Decodes a string that must be exactly one encoding; throws RangeError otherwise. */
export function decode(text) {
  const found = tryDecode(text);
  if (!found || found.consumed !== text.length) throw new RangeError(`'${escapeForMessage(text)}' is not a SortableCompactNumber encoding.`);
  return found.value;
}

function escapeForMessage(text) {
  return [...text].map((c) => (c < ' ' || c > '~' ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('');
}
