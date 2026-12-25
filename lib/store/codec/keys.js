// The two key codings the delta chunk families share (DeltaChunkFormat in AtomicFileDatabase/AtomicFileDatabase/DeltaIndexChunkCodec.cs):
//   * FRONT-CODED string keys (index leaves and every string-keyed node): per key, the count of UTF-8 BYTES shared with the previous key (format 18;
//     the writer cuts only between whole characters), then the UTF-8 byte length of the rest, then those bytes. The chain is SEEDED with the chunk's LOW bound (the empty string when the bound is
//     unspecified) and runs over the STORED forms, so an appended elided suffix plays no part in it.
//   * DELTA-CODED long keys (record leaves and long-keyed nodes): the first key zigzagged against the seed (the low bound, 0 when unspecified), each
//     later key as (key - previous - 1), because keys strictly ascend.
// The shared-prefix count is in UTF-8 bytes; a JS string is indexed in UTF-16 code units, so the count is walked over the previous key's characters
// (utf16Prefix) -- the same length of work as copying the prefix. Invalid UTF-8 decodes to U+FFFD as Encoding.UTF8 does.
// Longs follow the long rule (varint.js `toSafe`).
// No Node imports: this module runs unchanged in the browser.

import { ScalarReader, unZigZag, toBigInt } from '../varint.js';
import { compareUtf8 } from '../taco.js';

const utf8 = new TextDecoder('utf-8');
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * How many UTF-16 code units of a key spell its first `bytes` UTF-8 bytes: each code unit below 0x80 is one byte, below 0x800 two, a surrogate PAIR
 * four, anything else three. Throws when the count does not end between whole characters, which the C# writer never produces.
 * @param {(i: number) => number} unitAt the key's code unit at an index
 * @param {number} units how many code units the key has
 * @param {number} bytes the shared UTF-8 byte count
 * @param {number} i the key's index, for the message
 */
function utf16Prefix(unitAt, units, bytes, i) {
  let at = 0;
  let consumed = 0;
  while (consumed < bytes && at < units) {
    const unit = unitAt(at);
    if (unit >= 0xd800 && unit <= 0xdbff && at + 1 < units) { consumed += 4; at += 2; }
    else { consumed += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3; at += 1; }
  }
  if (consumed !== bytes) throw new RangeError(`Key ${i} shares ${bytes} bytes with its predecessor, which do not end between whole characters.`);
  return at;
}

/**
 * Expands `count` front-coded keys (DeltaChunkFormat.ExpandFrontCodedKeys).
 * @param {Uint8Array} bytes the payload
 * @param {number} start where the key region starts
 * @param {number} end where it ends (exclusive)
 * @param {number} count how many keys
 * @param {string} seed the chunk's low bound, or '' when unspecified
 * @param {string|null} [appendToEach] text owed back to every EXPANDED key (the elided zero-bucket suffix), or null
 * @returns {string[]}
 */
export function expandFrontCodedKeys(bytes, start, end, count, seed, appendToEach = null) {
  const reader = new ScalarReader(bytes, start, end);
  const keys = new Array(count);
  let previous = seed;
  for (let i = 0; i < count; ++i) {
    const sharedBytes = reader.number();
    const suffixBytes = reader.number();
    const prev = previous;
    const shared = utf16Prefix((at) => prev.charCodeAt(at), prev.length, sharedBytes, i);
    const bare = previous.slice(0, shared) + utf8.decode(reader.raw(suffixBytes));
    keys[i] = appendToEach === null ? bare : bare + appendToEach;
    previous = bare;
  }
  return keys;
}

/**
 * Expands `count` delta-coded long keys (DeltaChunkFormat.ExpandDeltaKeys).
 * @param {Uint8Array} bytes the payload
 * @param {number} start
 * @param {number} end
 * @param {number} count
 * @param {number|string|bigint|null|undefined} seed the chunk's low bound; null/undefined when unspecified (the C# then seeds with 0)
 * @returns {Array<number|string>} keys under the long rule
 */
export function expandDeltaKeys(bytes, start, end, count, seed) {
  const reader = new ScalarReader(bytes, start, end);
  const keys = new Array(count);
  // A Number fast path while every key is safe; BigInt (wrapping like a C# long) from the first key that is not.
  let previous = seed === null || seed === undefined ? 0 : toNumberOrBig(seed);
  for (let i = 0; i < count; ++i) {
    const scalar = reader.big();
    let key;
    if (i === 0) {
      const delta = unZigZag(scalar);
      key = addLong(previous, delta);
    } else {
      key = addLong(addLong(previous, 1n), scalar);
    }
    keys[i] = typeof key === 'number' ? key : key.toString();
    previous = key;
  }
  return keys;
}

function toNumberOrBig(value) {
  const big = toBigInt(value);
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : big;
}

// previous + delta as a C# long (wrapping), staying a Number when the result is safe.
function addLong(previous, delta) {
  if (typeof previous === 'number' && delta <= BigInt(MAX_SAFE) && delta >= -BigInt(MAX_SAFE)) {
    const sum = previous + Number(delta);
    if (Number.isSafeInteger(sum)) return sum;
  }
  const big = BigInt.asIntN(64, BigInt(previous) + BigInt.asIntN(64, delta));
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : big;
}

/**
 * The first index whose key is >= `key` in `keys` (ascending), and whether it is an exact match.
 * @param {Array<string>|Array<number|string>} keys
 * @param {'string'|'long'} keyType
 */
export function searchKeys(keys, key, keyType) {
  let low = 0;
  let high = keys.length - 1;
  const cmp = keyType === 'long' ? (a, b) => { const x = toBigInt(a); const y = toBigInt(b); return x < y ? -1 : x > y ? 1 : 0; } : compareUtf8;   // the order a page's string keys are kept in (code points), never JavaScript's UTF-16 `<`
  while (low <= high) {
    const mid = low + ((high - low) >> 1);
    const c = cmp(keys[mid], key);
    if (c === 0) return { index: mid, found: true };
    if (c < 0) low = mid + 1; else high = mid - 1;
  }
  return { index: low, found: false };
}

/**
 * A per-entry length table turned into absolute block offsets: offsets[i]..offsets[i+1] is entry i's block. The blocks begin immediately after
 * the table.
 */
export function blockOffsets(bytes, tableStart, tableEnd, count) {
  const reader = new ScalarReader(bytes, tableStart, tableEnd);
  const offsets = new Array(count + 1);
  let running = tableEnd;
  offsets[0] = running;
  for (let i = 0; i < count; ++i) {
    running += reader.number();
    if (running > bytes.length) throw new RangeError(`Entry ${i}'s block runs past the end of the payload.`);
    offsets[i + 1] = running;
  }
  return offsets;
}

// ------------------------------------------------------------------------------------------------ compact forms (what a cached page holds)
// A leaf of 23,000 records or 100,000 terms must not become 23,000 boxed keys or 100,000 strings (each a cons of its predecessor's slice):
// the forms below hold a page's keys in a typed array, or one flat string and its offsets, and hand out a key only when it is asked for.

/**
 * `count` delta-coded long keys (the same coding as expandDeltaKeys) into a typed array: a Float64Array while every key is a safe integer
 * (every store under test), else a BigInt64Array (C# long wrapping). `at(i)` gives the long rule's value.
 * @returns {LongKeys}
 */
export function expandDeltaKeysTyped(bytes, start, end, count, seed) {
  const safe = tryExpandSafe(bytes, start, end, count, seed);
  if (safe) return new LongKeys(safe);
  const reader = new ScalarReader(bytes, start, end);
  const keys = new BigInt64Array(count);
  let previous = seed === null || seed === undefined ? 0n : BigInt.asIntN(64, toBigInt(seed));
  for (let i = 0; i < count; ++i) {
    const scalar = reader.big();
    const key = i === 0
      ? BigInt.asIntN(64, previous + BigInt.asIntN(64, unZigZag(scalar)))
      : BigInt.asIntN(64, previous + 1n + BigInt.asIntN(64, scalar));
    keys[i] = key;
    previous = key;
  }
  return new LongKeys(keys);
}

// The Number fast path: null as soon as a key (or the seed, or a delta) is not a safe integer, and the caller starts over in BigInt.
function tryExpandSafe(bytes, start, end, count, seed) {
  let previous = 0;
  if (seed !== null && seed !== undefined) {
    const big = toBigInt(seed);
    if (big > MAX_SAFE_BIG || big < -MAX_SAFE_BIG) return null;
    previous = Number(big);
  }
  const reader = new ScalarReader(bytes, start, end);
  const keys = new Float64Array(count);
  for (let i = 0; i < count; ++i) {
    const scalar = reader.big();
    const delta = i === 0 ? unZigZag(scalar) : BigInt.asIntN(64, scalar);
    if (delta > MAX_SAFE_BIG || delta < -MAX_SAFE_BIG) return null;
    const key = previous + (i === 0 ? 0 : 1) + Number(delta);
    if (!Number.isSafeInteger(key)) return null;
    keys[i] = key;
    previous = key;
  }
  return keys;
}

const MAX_SAFE_BIG = BigInt(MAX_SAFE);

/** A page's long keys, ascending, in one typed array. */
export class LongKeys {
  constructor(typed) { this.typed = typed; this.length = typed.length; this.big = typed instanceof BigInt64Array; }
  /** Key `i` under the long rule. */
  at(i) {
    const k = this.typed[i];
    if (!this.big) return k;
    const n = Number(k);
    return Number.isSafeInteger(n) ? n : k.toString();
  }
  get byteLength() { return this.typed.byteLength; }
  /** First index whose key >= `key`, and whether it is equal (keys ascending). */
  search(key) {
    let low = 0, high = this.length - 1;
    const x = this.big ? BigInt.asIntN(64, toBigInt(key)) : longAsNumber(key);
    const t = this.typed;
    while (low <= high) {
      const mid = low + ((high - low) >> 1);
      const k = t[mid];
      if (k === x) return { index: mid, found: true };
      if (k < x) low = mid + 1; else high = mid - 1;
    }
    return { index: low, found: false };
  }
  toArray() { const out = new Array(this.length); for (let i = 0; i < this.length; ++i) out[i] = this.at(i); return out; }
}

// A key compared against Number keys: its exact value when safe; else +/-Infinity, which orders it exactly against every safe key.
function longAsNumber(key) {
  if (typeof key === 'number') return key;
  const big = toBigInt(key);
  if (big <= MAX_SAFE_BIG && big >= -MAX_SAFE_BIG) return Number(big);
  return big > 0n ? Infinity : -Infinity;
}

const CHUNK = 8192;

/**
 * `count` front-coded keys (the same coding as expandFrontCodedKeys) into ONE flat string and a Uint32Array of offsets: key `i` is
 * `text.slice(offsets[i], offsets[i + 1])` (+ `appendToEach`). The chain is rebuilt in a UTF-16 buffer — each key copies its shared prefix
 * from its predecessor and decodes its own suffix (ASCII inline; anything else through the same TextDecoder as expandFrontCodedKeys, so
 * invalid UTF-8 reads identically) — and the buffer becomes one string, so no per-key string outlives the decode.
 * @returns {FrontCodedKeys}
 */
export function expandFrontCodedKeysCompact(bytes, start, end, count, seed, appendToEach = null) {
  const reader = new ScalarReader(bytes, start, end);
  const offsets = new Uint32Array(count + 1);
  let buffer = new Uint16Array(Math.max(64, (end - start) * 2 + seed.length));
  let length = 0;
  // The predecessor lives at [prevStart, prevEnd) of the buffer; the seed is the chain's first predecessor (and is not a key).
  for (let i = 0; i < seed.length; ++i) buffer[length++] = seed.charCodeAt(i);
  let prevStart = 0;
  const base = length;
  for (let i = 0; i < count; ++i) {
    const sharedBytes = reader.number();
    const suffixBytes = reader.number();
    const prevLength = length - prevStart;
    const from = prevStart;
    const shared = utf16Prefix((at) => buffer[from + at], prevLength, sharedBytes, i);
    const raw = reader.raw(suffixBytes);
    let ascii = true;
    for (let b = 0; b < raw.length; ++b) if (raw[b] >= 0x80) { ascii = false; break; }
    const suffix = ascii ? null : utf8.decode(raw);
    const need = length + shared + (ascii ? raw.length : suffix.length);
    if (need > buffer.length) {
      const grown = new Uint16Array(Math.max(need, buffer.length * 2));
      grown.set(buffer.subarray(0, length));
      buffer = grown;
    }
    const at = length;
    buffer.copyWithin(at, prevStart, prevStart + shared);
    length += shared;
    if (ascii) for (let b = 0; b < raw.length; ++b) buffer[length++] = raw[b];
    else for (let c = 0; c < suffix.length; ++c) buffer[length++] = suffix.charCodeAt(c);
    offsets[i] = at - base;
    prevStart = at;
  }
  offsets[count] = length - base;
  // String.fromCharCode keeps a lone surrogate exactly (a UTF-16 TextDecoder would replace it).
  const parts = [];
  for (let at = base; at < length; at += CHUNK) parts.push(String.fromCharCode.apply(null, buffer.subarray(at, Math.min(length, at + CHUNK))));
  return new FrontCodedKeys(parts.join(''), offsets, count, appendToEach);
}

/** A page's string keys, ascending: one flat string of the BARE keys plus their offsets; `appendToEach` is owed back to every key. */
export class FrontCodedKeys {
  constructor(text, offsets, count, appendToEach) {
    this.text = text;
    this.offsets = offsets;
    this.length = count;
    this.suffix = appendToEach ?? '';
  }
  /** Key `i` (a fresh string: nothing holds it but the caller). */
  at(i) {
    const bare = this.text.slice(this.offsets[i], this.offsets[i + 1]);
    return this.suffix ? bare + this.suffix : bare;
  }
  /** What the form holds: the flat string (charged at two bytes a character) and the offsets. */
  get byteLength() { return this.text.length * 2 + this.offsets.byteLength; }
  /** First index whose key >= `key`, and whether it is equal (ordinal, as TacoKeyComparer). */
  search(key) {
    let low = 0, high = this.length - 1;
    while (low <= high) {
      const mid = low + ((high - low) >> 1);
      const k = this.at(mid);
      if (k === key) return { index: mid, found: true };
      if (k < key) low = mid + 1; else high = mid - 1;
    }
    return { index: low, found: false };
  }
  toArray() { const out = new Array(this.length); for (let i = 0; i < this.length; ++i) out[i] = this.at(i); return out; }
}

/** blockOffsets into a Uint32Array (a payload is far below 4 GB: the frame refuses more than Array.MaxLength). */
export function blockOffsetsTyped(bytes, tableStart, tableEnd, count) {
  const reader = new ScalarReader(bytes, tableStart, tableEnd);
  const offsets = new Uint32Array(count + 1);
  let running = tableEnd;
  offsets[0] = running;
  for (let i = 0; i < count; ++i) {
    running += reader.number();
    if (running > bytes.length) throw new RangeError(`Entry ${i}'s block runs past the end of the payload.`);
    offsets[i + 1] = running;
  }
  return offsets;
}
