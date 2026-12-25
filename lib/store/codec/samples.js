/**
 * <pitch>
 * Reads a statistic SAMPLE chunk (StatisticSampleCodec in AtomicFileDatabase/AtomicFileDatabase/StatisticSampleCodec.cs): one series' samples, one
 * per sample period from the chunk's start, as decimal values of three (`normal`) or six (`high`) significant digits, missing slots and IEEE
 * specials. Also merges two copies of one chunk slot by slot, and gives a sample as text or as a double the way the engine does.
 * </pitch>
 * <pledge>
 * The byte format and its refusals are AtomicFileDatabase/AtomicFileDatabase/STATISTIC_SAMPLE_FORMAT.md (version 0, not frozen), and
 * `conformance/statistics/sample-chunks.json` holds the vectors. `decodeSampleChunk(bytes)` returns `{ precision: 'normal'|'high', samples }` where each
 * sample is `{ kind: 'number', mantissa, scale }` (canonical for the chunk's precision: zero is (0, 0), else |mantissa| has exactly D digits; the
 * mantissa is a plain Number, at most six digits), or `{ kind: 'missing' }`, `{ kind: '+inf' }`, `{ kind: '-inf' }`, `{ kind: 'nan' }`. A chunk the spec's
 * "What a decoder refuses" lists throws `FormatError` (corrupt data: retrying will not help), never a different value.
 * (2026-11-30) `decodeSampleChunk(bytes, { wide: true })` reads a WIDE chunk (the spec's "Wide chunks": a sum's nine or fifteen digits, what the
 * server's packed query answer sends where its `digits` says so), every number canonical at those digits and its mantissa still an exact Number.
 * The format is on the wire since then, so a change to it is a wire change.
 * `mergeSampleChunks(a, b)` takes two chunks (bytes, or what `decodeSampleChunk` returned) and returns the same shape as `decodeSampleChunk`: the
 * samples a merged chunk decodes to (slot-wise; missing loses; of two different values the larger, NaN above +inf; as long as the longer; at the
 * higher precision, every number canonical at it). `sampleText(value)` is the vectors' text form (StatisticValue.ToString), and
 * `sampleToNumber(value)` is StatisticValue.ToDouble (null for missing).
 * </pledge>
 * <plan>
 * Header: the format byte, the count (unsigned LEB128, accumulated into 64 bits as the C# ulong does, refused past 3,600 before anything is
 * allocated), the starting scale (zigzag LEB128). Codes are read MSB first by a bit cursor that refuses any read past the last byte. The state
 * mantissa is a BigInt (it may reach 2^62); everything else is a Number. A delta-coded value is normalized as the C# Normalize does (drop trailing
 * zeros past D digits, then append zeros up to D digits, then refuse a value still not canonical); a raw value coarsens the state (drops its
 * trailing zeros). A missing sample or run directly after a missing stretch shorter than the longest run is refused, as the C# decoder does.
 * The merge decodes both chunks whole (a chunk holds at most 3,600 samples) and compares two numbers at `high`, where both are exact.
 * `sampleToNumber` makes one correctly rounded multiply or divide by an exact power of ten when |scale| ≤ 22, and beyond that two steps through
 * correctly rounded powers (parsed from `1e<n>` text, because V8's `10 ** n` is not correctly rounded above 1e22, where .NET's Math.Pow is).
 * No Node imports: this module runs unchanged in the browser.
 * </plan>
 */

import { FormatError } from '../frame.js';

export { FormatError };

/** The format version in a chunk's first byte (StatisticSampleCodec.FormatVersion). */
export const SAMPLE_FORMAT_VERSION = 0;
/** The most samples one chunk holds (StatisticSampleCodec.MaxSamples): an hour of one-second periods. */
export const MAX_SAMPLES = 3600;
/** The scale range (StatisticValue.MinScale / MaxScale). */
export const MIN_SCALE = -512;
export const MAX_SCALE = 511;

const ZERO_CODE = 0;
const MISSING_CODE = 1;
const INFINITY_CODE = 2;
const NAN_CODE = 3;
const FIRST_RUN_CODE = 4;
const SHORT_SCALE_BITS = 3;
const LONG_SCALE_BITS = 7;
const ABSOLUTE_SCALE_BITS = 10;
const SCALE_ESCAPE = -(1 << (LONG_SCALE_BITS - 1));
const MAX_STATE_MANTISSA = 1n << 62n;
const MASK64 = (1n << 64n) - 1n;
const EXACT_POWERS = 22;

// The grammar per precision (StandardShape): short and long delta widths, digits, the raw magnitude's width (the bits of 10^D - 1).
const SHAPES = Object.freeze({
  normal: Object.freeze({ digits: 3, small: 3, medium: 7, raw: 10, low: 100, high: 1000, longestRun: 97 }),
  high: Object.freeze({ digits: 6, small: 4, medium: 12, raw: 20, low: 100000, high: 1000000, longestRun: 99997 }),
});
// (2026-11-30) The WIDE grammar per precision (WideShape): a sum's digits, 9 and 15; the longest run is the C#'s, capped at int.MaxValue
const WIDE_SHAPES = Object.freeze({
  normal: Object.freeze({ digits: 9, small: 6, medium: 24, raw: 30, low: 1e8, high: 1e9, longestRun: 1e8 - 3 }),
  high: Object.freeze({ digits: 15, small: 8, medium: 40, raw: 50, low: 1e14, high: 1e15, longestRun: 2147483647 }),
});

const POWERS = buildPowers();

const MISSING = Object.freeze({ kind: 'missing' });
const ZERO = Object.freeze({ kind: 'number', mantissa: 0, scale: 0 });

/**
 * Decodes one sample chunk.
 * @param {Uint8Array} bytes
 * @param {{ wide?: boolean }} [options] `wide`: the chunk is a WIDE one (a sum's digits), which its bytes cannot say, so whoever sent it does
 * @returns {{ precision: 'normal'|'high', samples: Array<{kind: string, mantissa?: number, scale?: number}> }}
 * @throws {FormatError} for any chunk STATISTIC_SAMPLE_FORMAT.md says a decoder refuses
 */
export function decodeSampleChunk(bytes, { wide = false } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('A sample chunk is a Uint8Array.');
  const header = { at: 0 };
  const precision = readFormat(bytes, header);
  const shape = (wide ? WIDE_SHAPES : SHAPES)[precision];
  const countValue = readVarint(bytes, header);
  // refusing it here bounds what is allocated
  if (countValue > BigInt(MAX_SAMPLES)) throw new FormatError(`A statistic chunk claims ${countValue} samples; a chunk holds at most ${MAX_SAMPLES}.`);
  const count = Number(countValue);
  const scale = readScale(bytes, header);
  const bits = new BitReader(bytes, header.at);
  const state = { mantissa: 0n, scale };
  const samples = new Array(count);
  let missingMayFollow = true;
  // BOUNDED: each pass fills at least one of count (<= 3,600) samples
  for (let i = 0; i < count;) {
    const { value, run } = readCode(bits, shape, state);
    const missing = value.kind === 'missing';
    // an encoder writes each stretch of missing samples as the fewest codes, so anything else is corrupt
    if (missing && !missingMayFollow) throw new FormatError('A statistic chunk writes a stretch of missing samples as more codes than it needs.');
    if (run > count - i) throw new FormatError("A statistic chunk's run of missing samples is longer than the samples left.");
    for (let k = 0; k < run; ++k) samples[i + k] = value;
    i += run;
    missingMayFollow = !missing || run === shape.longestRun;
  }
  bits.ensureOnlyPaddingRemains();
  return { precision, samples };
}

/**
 * Merges two copies of one chunk slot by slot (StatisticSampleCodec.Merge), returning what the merged chunk decodes to.
 * @param {Uint8Array|{precision: string, samples: Array}} a a chunk, or a `decodeSampleChunk` result
 * @param {Uint8Array|{precision: string, samples: Array}} b
 * @returns {{ precision: 'normal'|'high', samples: Array }}
 * @throws {FormatError} when either chunk is malformed
 * @throws {RangeError} when a `normal` number cannot be written at `high` (its scale would leave [-512, 511]), as the C# encoder refuses it
 */
export function mergeSampleChunks(a, b) {
  const first = a instanceof Uint8Array ? decodeSampleChunk(a) : a;
  const second = b instanceof Uint8Array ? decodeSampleChunk(b) : b;
  const precision = first.precision === 'high' || second.precision === 'high' ? 'high' : 'normal';
  const longer = first.samples.length >= second.samples.length ? first.samples : second.samples;
  const shorter = longer === first.samples ? second.samples : first.samples;
  const digits = SHAPES[precision].digits;
  const merged = new Array(longer.length);
  // BOUNDED: by the longer chunk's count (<= 3,600)
  for (let i = 0; i < longer.length; ++i) {
    const slot = i < shorter.length ? mergeSlot(longer[i], shorter[i]) : longer[i];
    merged[i] = toDigits(slot, digits);
  }
  return { precision, samples: merged };
}

/**
 * A sample's text form (StatisticValue.ToString): `123e-2`, `-450`, `missing`, `+inf`, `-inf`, `nan`.
 * @param {{kind: string, mantissa?: number, scale?: number}} value
 * @returns {string}
 */
export function sampleText(value) {
  switch (value.kind) {
    case 'number': return value.scale === 0 ? String(value.mantissa) : `${value.mantissa}e${value.scale}`;
    case 'missing': return 'missing';
    case '+inf': return '+inf';
    case '-inf': return '-inf';
    default: return 'nan';
  }
}

/**
 * A sample as a double (StatisticValue.ToDouble): one correctly rounded multiply or divide by an exact power of ten when |scale| <= 22; null for
 * missing; ±Infinity and NaN as themselves.
 * @param {{kind: string, mantissa?: number, scale?: number}} value
 * @returns {number|null}
 */
export function sampleToNumber(value) {
  switch (value.kind) {
    case 'number': return value.mantissa === 0 ? 0 : divide(value.mantissa, -value.scale);
    case 'missing': return null;
    case '+inf': return Infinity;
    case '-inf': return -Infinity;
    default: return NaN;
  }
}

/** Parses the vectors' text form back into a sample (the inverse of `sampleText`); not canonicalized. */
export function parseSampleText(text) {
  switch (text) {
    case 'missing': return MISSING;
    case '+inf': return { kind: '+inf' };
    case '-inf': return { kind: '-inf' };
    case 'nan': return { kind: 'nan' };
  }
  const match = /^(-?\d+)(?:e(-?\d+))?$/.exec(text);
  if (!match) throw new SyntaxError(`'${text}' is not a statistic sample's text.`);
  return { kind: 'number', mantissa: Number(match[1]), scale: match[2] === undefined ? 0 : Number(match[2]) };
}

// ---- decoding ----

function readFormat(bytes, header) {
  if (bytes.length < 1) throw new FormatError('A statistic chunk is empty.');
  const format = bytes[header.at++];
  if (format >> 4 !== SAMPLE_FORMAT_VERSION) throw new FormatError(`A statistic chunk has format version ${format >> 4}; this reader reads ${SAMPLE_FORMAT_VERSION}.`);
  // bit 3 (a summary chunk) is reserved here too
  if ((format & 0b1110) !== 0) throw new FormatError("A statistic chunk's format byte sets reserved bits.");
  return (format & 1) !== 0 ? 'high' : 'normal';
}

function readVarint(bytes, header) {
  let value = 0n;
  // BOUNDED: ten seven-bit groups cover 64 bits; the C# accumulates in a ulong, so bits past 64 are dropped as there
  for (let shift = 0n; shift < 70n; shift += 7n) {
    if (header.at >= bytes.length) throw new FormatError("A statistic chunk's header is truncated.");
    const next = bytes[header.at++];
    value = (value | (BigInt(next & 0x7f) << shift)) & MASK64;
    if ((next & 0x80) === 0) return value;
  }
  throw new FormatError("A statistic chunk's header holds a varint longer than 64 bits.");
}

function readScale(bytes, header) {
  const value = readVarint(bytes, header);
  if (value > 0xffffffffn) throw new FormatError("A statistic chunk's starting scale is out of range.");
  const v = Number(value);
  const scale = (v >>> 1) ^ -(v & 1);
  if (scale < MIN_SCALE || scale > MAX_SCALE) throw new FormatError("A statistic chunk's starting scale is out of range.");
  return scale;
}

function readCode(bits, shape, state) {
  if (bits.read(1) === 0) {
    const delta = bits.read(1) === 0 ? bits.readSigned(shape.small) : bits.readSigned(shape.medium);
    const target = state.mantissa + BigInt(delta);
    if ((target < 0n ? -target : target) > MAX_STATE_MANTISSA) throw new FormatError("A statistic chunk's value grew beyond any canonical value.");
    state.mantissa = target;
    return { value: normalize(target, state.scale, shape), run: 1 };
  }
  let scaleDelta;
  if (bits.read(1) === 0) scaleDelta = bits.readSigned(SHORT_SCALE_BITS);
  else {
    scaleDelta = bits.readSigned(LONG_SCALE_BITS);
    if (scaleDelta === SCALE_ESCAPE) scaleDelta = bits.readSigned(ABSOLUTE_SCALE_BITS) - state.scale;
  }
  const negative = bits.read(1) === 1;
  const magnitude = bits.read(shape.raw);
  switch (magnitude) {
    case ZERO_CODE:
      if (negative || scaleDelta !== 0) throw new FormatError("A statistic chunk's zero carries a sign or a scale change.");
      state.mantissa = 0n;
      return { value: ZERO, run: 1 };
    case MISSING_CODE:
    case NAN_CODE:
    case INFINITY_CODE:
      if (scaleDelta !== 0 || (negative && magnitude !== INFINITY_CODE)) throw new FormatError("A statistic chunk's special value carries a sign or a scale change.");
      if (magnitude === MISSING_CODE) return { value: MISSING, run: 1 };
      if (magnitude === NAN_CODE) return { value: { kind: 'nan' }, run: 1 };
      return { value: { kind: negative ? '-inf' : '+inf' }, run: 1 };
  }
  if (magnitude >= FIRST_RUN_CODE && magnitude < shape.low) {
    if (negative || scaleDelta !== 0) throw new FormatError("A statistic chunk's run of missing samples carries a sign or a scale change.");
    return { value: MISSING, run: magnitude - 2 };
  }
  if (magnitude < shape.low || magnitude >= shape.high) throw new FormatError(`A statistic chunk holds the reserved mantissa code ${magnitude}.`);
  const scale = state.scale + scaleDelta;
  if (scale < MIN_SCALE || scale > MAX_SCALE) throw new FormatError("A statistic chunk's scale left its range.");
  const mantissa = negative ? -magnitude : magnitude;
  state.scale = scale;
  state.mantissa = BigInt(mantissa);
  coarsen(state);
  return { value: { kind: 'number', mantissa, scale }, run: 1 };
}

/** Drops the state mantissa's trailing zeros, raising its scale for each (StatisticSampleCodec.Coarsen). */
function coarsen(state) {
  // BOUNDED: a raw mantissa has at most fifteen digits (a wide one)
  while (state.mantissa !== 0n && state.mantissa % 10n === 0n && state.scale < MAX_SCALE) { state.mantissa /= 10n; ++state.scale; }
}

/** A delta-coded mantissa at `scale` in canonical form, or a FormatError when no encoder could have produced it (StatisticSampleCodec.Normalize). */
function normalize(mantissa, scale, shape) {
  if (mantissa === 0n) return ZERO;
  let magnitude = mantissa < 0n ? -mantissa : mantissa;
  const low = BigInt(shape.low);
  const high = BigInt(shape.high);
  // BOUNDED: each pass removes a digit of a value under 2^62
  while (magnitude >= high && magnitude % 10n === 0n) { magnitude /= 10n; ++scale; }
  // BOUNDED: each pass adds a digit, at most D of them
  while (magnitude < low) { magnitude *= 10n; --scale; }
  if (scale < MIN_SCALE) throw new FormatError("A statistic chunk's scale left its range.");
  if (magnitude >= high || scale > MAX_SCALE) throw new FormatError('A statistic chunk decodes to a value that is not canonical.');
  const m = Number(magnitude);
  return { kind: 'number', mantissa: mantissa < 0n ? -m : m, scale };
}

/** Reads bits most significant first from one chunk's bitstream; refuses any read past the end. */
class BitReader {
  constructor(bytes, offset) {
    this.bytes = bytes;
    this.bit = offset * 8;
  }

  /** `count` (<= 50, a wide raw magnitude) bits as an unsigned Number, exact below 2^53. */
  read(count) {
    if (this.bit + count > this.bytes.length * 8) throw new FormatError('A statistic chunk ended in the middle of a sample.');
    let value = 0;
    // BOUNDED: at most 50 bits per field
    for (let i = 0; i < count; ++i, ++this.bit) value = value * 2 + ((this.bytes[this.bit >> 3] >> (7 - (this.bit & 7))) & 1);
    return value;
  }

  /** `count` bits as a two's complement signed Number. */
  readSigned(count) {
    const value = this.read(count);
    return value >= 2 ** (count - 1) ? value - 2 ** count : value;
  }

  ensureOnlyPaddingRemains() {
    const remaining = this.bytes.length * 8 - this.bit;
    if (remaining >= 8) throw new FormatError('A statistic chunk has bytes after its last sample.');
    if (remaining > 0 && (this.bytes[this.bytes.length - 1] & ((1 << remaining) - 1)) !== 0) throw new FormatError("A statistic chunk's padding is not zero.");
  }
}

// ---- merging ----

/** One slot of a merge (StatisticSampleCodec.MergeSlot): the copy that is not missing, or the larger of two different ones, NaN above +inf. */
function mergeSlot(a, b) {
  if (a.kind === 'missing') return b;
  if (b.kind === 'missing' || sameValue(a, b)) return a;
  if (a.kind === 'nan' || b.kind === 'nan') return a.kind === 'nan' ? a : b;
  // copies at two precisions compare at the higher, where both are exact
  return compareOrdered(toDigits(a, 6), toDigits(b, 6)) >= 0 ? a : b;
}

function sameValue(a, b) {
  return a.kind === b.kind && (a.kind !== 'number' || (a.mantissa === b.mantissa && a.scale === b.scale));
}

/** Orders two canonical values of one precision: -inf, the numbers, +inf (StatisticValue.CompareOrdered). */
function compareOrdered(a, b) {
  const rankA = a.kind === '-inf' ? -1 : a.kind === '+inf' ? 1 : 0;
  const rankB = b.kind === '-inf' ? -1 : b.kind === '+inf' ? 1 : 0;
  if (rankA !== rankB || rankA !== 0) return Math.sign(rankA - rankB);
  const signA = Math.sign(a.mantissa);
  const signB = Math.sign(b.mantissa);
  if (signA !== signB || signA === 0) return Math.sign(signA - signB);
  // canonical mantissas all have D digits, so a larger scale is a larger magnitude
  const magnitude = a.scale !== b.scale ? Math.sign(a.scale - b.scale) : Math.sign(Math.abs(a.mantissa) - Math.abs(b.mantissa));
  return signA * magnitude;
}

/** A canonical value at `digits`, widened from fewer digits (a merge only ever widens: 3 to 6); throws RangeError when its scale leaves the range. */
function toDigits(value, digits) {
  if (value.kind !== 'number' || value.mantissa === 0) return value;
  let mantissa = Math.abs(value.mantissa);
  let scale = value.scale;
  const low = 10 ** (digits - 1);
  // BOUNDED: each pass adds a digit, at most `digits` of them
  for (let i = 0; i < digits && mantissa < low; ++i) { mantissa *= 10; --scale; }
  if (scale < MIN_SCALE || scale > MAX_SCALE) throw new RangeError(`A statistic's scale must lie in [${MIN_SCALE}, ${MAX_SCALE}].`);
  return scale === value.scale ? value : { kind: 'number', mantissa: value.mantissa < 0 ? -mantissa : mantissa, scale };
}

// ---- doubles ----

/** `value` / 10^`exponent`, as one exact-power operation when it can be, and in two steps when one power would leave a double's range (StatisticValue.Divide). */
function divide(value, exponent) {
  if (exponent >= 0) {
    if (exponent <= EXACT_POWERS) return value / POWERS[exponent];
    const half = Math.trunc(exponent / 2);
    return value / powerOfTen(half) / powerOfTen(exponent - half);
  }
  const up = -exponent;
  if (up <= EXACT_POWERS) return value * POWERS[up];
  const first = Math.trunc(up / 2);
  return value * powerOfTen(first) * powerOfTen(up - first);
}

// the correctly rounded double nearest 10^n (what Math.Pow(10, n) gives on .NET), which V8's `10 ** n` is not above 1e22
function powerOfTen(n) {
  return Number(`1e${n}`);
}

function buildPowers() {
  const powers = new Array(EXACT_POWERS + 1);
  let power = 1;
  for (let i = 0; i <= EXACT_POWERS; ++i) { powers[i] = power; power *= 10; }
  return powers;
}
