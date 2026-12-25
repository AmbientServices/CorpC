// The engine's scalar: AmbientServices.Varint's UNSIGNED encoding (AmbientServer/Encoding/Varint.cs), which every chunk frame, key region and
// length table is written in (ScalarBuffer.WriteScalar / ReadScalar), plus the zigzag the delta families put in front of it.
//
// The width is in the LEADING ONE-BITS of the first byte (0xxxxxxx = 1 byte, 10xxxxxx = 2, 110xxxxx = 3, ... 11111110 = 8; 0xff then a second byte
// with its top bit clear = 9, 0xff 0x80 = 10), and every width is BIASED by the count of values the narrower widths already spell, so no value has two
// encodings and the encoded bytes sort as the numbers do. The 10-byte form's bias wraps modulo 2^64 exactly as C#'s unchecked ulong addition does.
// The engine's SIGNED varint (a different, offset-binary scheme) is not used by any chunk codec, so it is deliberately not ported.
// Values are decoded as BigInt internally (a 64-bit scalar exceeds 2^53); the Number helpers apply the one long rule in `toSafe` (README).
// No Node imports: this module runs unchanged in the browser.

/** The most bytes one scalar occupies (Varint.MaxVarintEncodedBytes). */
export const MAX_VARINT_BYTES = 10;

const MASK64 = (1n << 64n) - 1n;

// The bias of each width (index = width in bytes), exactly the constants Varint.Decode adds.
const BIAS = [0n, 0n, 0x80n, 0x4080n, 0x204080n, 0x10204080n, 0x810204080n, 0x40810204080n, 0x2040810204080n, 0x102040810204080n, 0x8102040810204080n];

/**
 * Decodes one unsigned varint at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} [end] the exclusive end of the readable region (default: the array's end)
 * @returns {{ value: bigint, length: number }} the value (0 .. 2^64-1) and how many bytes it occupied
 * @throws {RangeError} when the bytes end inside the scalar or spell no valid ulong
 */
export function decodeUnsigned(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) throw new RangeError('An encoded chunk ended in the middle of a scalar.');
  const first = bytes[offset];
  if ((first & 0x80) === 0) return { value: BigInt(first), length: 1 };
  let width;
  let value;
  if (first !== 0xff) {
    // 2..8 bytes: the count of leading one-bits is the number of EXTRA bytes.
    let extra = 1;
    while (extra < 7 && (first & (0x80 >> extra)) !== 0) ++extra;
    width = extra + 1;
    value = BigInt(first & (0xff >> (extra + 1)));
    need(end, offset, width);
    for (let i = 1; i < width; ++i) value = (value << 8n) | BigInt(bytes[offset + i]);
  } else {
    // Past eight bytes the SECOND byte says how many follow, because the first has run out of bits.
    need(end, offset, 2);
    const second = bytes[offset + 1];
    if ((second & 0x80) === 0) {
      width = 9;
      need(end, offset, width);
      value = BigInt(second & 0x7f);
      for (let i = 2; i < width; ++i) value = (value << 8n) | BigInt(bytes[offset + i]);
    } else if (second === 0x80) {
      width = 10;
      need(end, offset, width);
      value = 0n;
      for (let i = 2; i < width; ++i) value = (value << 8n) | BigInt(bytes[offset + i]);
    } else {
      throw new RangeError('The specified byte sequence is not a valid varint encoded ulong!');
    }
  }
  return { value: (value + BIAS[width]) & MASK64, length: width };
}

/** The byte length of the scalar at `offset` without decoding it (Varint.SkipUnsigned). */
export function unsignedLength(bytes, offset = 0, end = bytes.length) {
  if (offset >= end) throw new RangeError('An encoded chunk ended in the middle of a scalar.');
  const first = bytes[offset];
  if ((first & 0x80) === 0) return 1;
  if (first !== 0xff) {
    let extra = 1;
    while (extra < 7 && (first & (0x80 >> extra)) !== 0) ++extra;
    need(end, offset, extra + 1);
    return extra + 1;
  }
  need(end, offset, 2);
  const second = bytes[offset + 1];
  const width = (second & 0x80) === 0 ? 9 : second === 0x80 ? 10 : 0;
  if (width === 0) throw new RangeError('The bytes in the buffer are not valid or encode a number too large to be represented!');
  need(end, offset, width);
  return width;
}

function need(end, offset, width) {
  if (offset + width > end) throw new RangeError('An encoded chunk ended in the middle of a scalar.');
}

/**
 * Encodes an unsigned value (Varint.Encode(ulong)). Not needed to READ a store; exported because the tests round-trip through it and a
 * navigation layer may want to build a probe.
 * @param {bigint|number} number 0 .. 2^64-1
 * @returns {Uint8Array}
 */
export function encodeUnsigned(number) {
  let n = BigInt(number);
  if (n < 0n || n > MASK64) throw new RangeError(`${number} is not a 64-bit unsigned value.`);
  let width = 1;
  while (width < 10 && n >= BIAS[width + 1]) ++width;
  n -= BIAS[width];
  const out = new Uint8Array(width);
  if (width === 1) { out[0] = Number(n); return out; }
  if (width <= 8) {
    for (let i = width - 1; i >= 1; --i) { out[i] = Number(n & 0xffn); n >>= 8n; }
    // The leading one-bits say the width; what is left of the value sits under them.
    out[0] = ((0xff00 >> (width - 1)) & 0xff) | Number(n);
    return out;
  }
  out[0] = 0xff;
  for (let i = width - 1; i >= 2; --i) { out[i] = Number(n & 0xffn); n >>= 8n; }
  out[1] = width === 9 ? Number(n) : 0x80;
  return out;
}

/** ZigZag -> signed (DeltaChunkFormat.UnZigZag): `(value >> 1) ^ -(value & 1)`, as a signed 64-bit BigInt. */
export function unZigZag(value) {
  const v = BigInt.asUintN(64, BigInt(value));
  return BigInt.asIntN(64, (v >> 1n) ^ -(v & 1n));
}

/** Signed -> zigzag (DeltaChunkFormat.ZigZag): `(value << 1) ^ (value >> 63)`, as an unsigned 64-bit BigInt. */
export function zigZag(value) {
  const v = BigInt.asIntN(64, BigInt(value));
  return BigInt.asUintN(64, (v << 1n) ^ (v >> 63n));
}

/**
 * THE LONG RULE, used by every module here and by the navigation layer: a 64-bit value is exposed as a JS Number when it is a safe integer, and as
 * its exact decimal STRING otherwise. Nothing ever rounds a long.
 * @param {bigint} value
 * @returns {number|string}
 */
export function toSafe(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value.toString();
}

/** The inverse of `toSafe`: a Number, a decimal string or a BigInt, back to a BigInt. */
export function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new RangeError(`${value} is not an integer.`);
    return BigInt(value);
  }
  return BigInt(value);
}

/**
 * A sequential reader over a Uint8Array: the offset-advancing form every codec here walks a payload with.
 * Bounded by the array: every read checks the remaining length and throws RangeError on truncation.
 */
export class ScalarReader {
  constructor(bytes, offset = 0, end = bytes.length) {
    this.bytes = bytes;
    this.offset = offset;
    this.end = end;
  }

  get remaining() { return this.end - this.offset; }

  /** One unsigned scalar as a BigInt. */
  big() {
    const { value, length } = decodeUnsigned(this.bytes, this.offset, this.end);
    this.offset += length;
    return value;
  }

  /** One unsigned scalar that must fit a safe Number (a count, a length, a kind); throws RangeError otherwise. */
  number() {
    const v = this.big();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`A scalar of ${v} is too large for a count or length.`);
    return Number(v);
  }

  /** A count or length that must also fit what is left (ShapedReader.ReadCount's check). */
  count() {
    const v = this.number();
    if (v > this.remaining) throw new RangeError(`A shaped record claims ${v} bytes or elements with only ${this.remaining} left.`);
    return v;
  }

  /** `length` raw bytes, as a subarray (no copy). */
  raw(length) {
    if (length < 0 || length > this.remaining) throw new RangeError(`A block claims ${length} bytes with only ${this.remaining} left.`);
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
}
