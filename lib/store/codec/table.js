/**
 * <pitch>
 * The .dtx TABLE LEAF (DeltaTableLeafCodec in AtomicFileDatabase/AtomicFileDatabase/DeltaTableChunkCodec.cs, magic ATX1, format version 0): one page of
 * a string-keyed table of the database file system — the file table `b/f/` and the chunk locations `b/l/` are what this reader reads — whose values
 * are small fixed records (DESIGN.TablePages.md).
 * </pitch>
 * <pledge>
 * `decodeTableLeaf(bytes, { valueType })` reads a page the engine wrote, or throws a FormatError for one it would refuse; `keyAt`, `valueAt` and `find`
 * answer what the engine's reader answers. A value is returned in the shape the same table's gzipped JSON pages give (layers.js `jsonTreeCodec`):
 * camelCase members, a default left out, a long by the long rule (varint.js `toSafe`), a time as StoredTime's text — except a file entry's `content`,
 * which is the blob reference's stored bytes (a Uint8Array, which blobref.js `decodeField` reads as the base64 text the JSON holds).
 * </pledge>
 * <plan>
 * After the frame (frame.js; its body stored raw) the body is: the budget size; the group count; per group its entry count, raw length, stored length,
 * ONE encoding byte (0 raw, 1 deflated, 2 deflated at the smallest size — read alike) and its first key (length-prefixed UTF-8); then the groups' stored
 * bytes back to back. Every group is inflated when the page is decoded (a page read is one await; its groups are small), and a group's keys and value
 * offsets are parsed the first time an entry of it is asked for. A group's raw bytes: the key region's length and the keys after the first, front-coded
 * from the first (codec/keys.js); the length table's length and one length per entry; the value blocks.
 * A value block is a presence bitmap (bit n set when field n is stored) and the stored fields in order; an empty block is null:
 *   file entry      0 version (zigzag), 1 length (zigzag), 2 content (length + bytes), 3 content type, 4 content encoding (length + UTF-8),
 *                   5 created, 6 modified (zigzag seconds since 1970 + nanoseconds)
 *   chunk location  0 state, 1 generation (zigzag), 2 length (zigzag), 3 encoding, 4 stored length (zigzag), 5 pack (length + UTF-8), 6 offset (zigzag),
 *                   7 marked, 8 seal target (zigzag), 9 protected until
 *   pack repack     0 emptied, 1 last death
 *   number          its zigzag varint alone
 * A field this reader does not know (a later bit) ends the read, as the engine's reader stops at the fields it knows.
 * </plan>
 * <pin>The layout is the engine's (DeltaTableLeafCodec's and TableValueCodecs' Pins); this module reads it and never another spelling.</pin>
 */

import { readChunk, FormatError } from '../frame.js';
import { ScalarReader, unZigZag, toSafe } from '../varint.js';
import { expandFrontCodedKeys, searchKeys } from './keys.js';
import { inflateRaw } from '../inflate.js';
import { compareUtf8 } from '../taco.js';
import { unixTimeText } from '../sortable.js';

export const TABLE_LEAF_MAGIC = 'ATX1';
export const TABLE_EXTENSION = '.dtx';
/** The value layouts this reader knows, by name. */
export const TABLE_VALUE_TYPES = Object.freeze(['fileEntry', 'chunkLocation', 'packRepack', 'number']);

const GROUP_RAW = 0;
const GROUP_DEFLATE = 1;
const GROUP_DEFLATE_SMALLEST = 2;
const MAXIMUM_INFLATE_RATIO = 1024;
const utf8 = new TextDecoder('utf-8');

/**
 * Decodes a table leaf page.
 * @param {Uint8Array} bytes the page exactly as stored (zero bytes = the empty leaf)
 * @param {{ valueType: 'fileEntry'|'chunkLocation'|'packRepack'|'number' }} context which table the page is of
 * @returns {Promise<TableLeaf>}
 */
export async function decodeTableLeaf(bytes, context) {
  const valueType = context?.valueType;
  if (!TABLE_VALUE_TYPES.includes(valueType)) throw new RangeError(`a table leaf's value type is one of ${TABLE_VALUE_TYPES.join(', ')}`);
  if (bytes.length === 0) return new TableLeaf(null, [], 0, valueType, 0);
  const { frame, payload } = await readChunk(bytes, TABLE_LEAF_MAGIC);
  if (frame.deflated) throw new FormatError("A table leaf's body is deflated whole; this format compresses its groups instead, so the chunk is corrupt.");
  if (payload.length === 0) return new TableLeaf(frame, [], 0, valueType, 0);
  const groups = [];
  let count = 0;
  let rawTotal = 0;
  try {
    const reader = new ScalarReader(payload);
    reader.number();   // the budget size: what the engine's split decisions weigh, nothing a reader needs
    const groupCount = reader.number();
    if (groupCount > payload.length) throw new RangeError(`${groupCount} groups in a ${payload.length}-byte body`);
    for (let g = 0; g < groupCount; ++g) {
      const entries = reader.number();
      const raw = reader.number();
      const stored = reader.number();
      const encoding = reader.raw(1)[0];
      const firstKey = utf8.decode(reader.raw(reader.number()));
      if (entries === 0) throw new RangeError(`group ${g} holds no entries`);
      if (encoding === GROUP_RAW ? raw !== stored : encoding === GROUP_DEFLATE || encoding === GROUP_DEFLATE_SMALLEST ? raw > stored * MAXIMUM_INFLATE_RATIO : true) {
        throw new RangeError(`group ${g} has encoding ${encoding} with ${raw} raw bytes stored in ${stored}`);
      }
      groups.push({ start: count, count: entries, raw, stored, encoding, firstKey, at: 0, bytes: null, keys: null, offsets: null });
      count += entries;
      rawTotal += raw;
    }
    let at = reader.offset;
    for (const group of groups) {
      if (at + group.stored > payload.length) throw new RangeError('a group runs past the end of the body');
      group.at = at;
      at += group.stored;
    }
    if (at !== payload.length) throw new RangeError(`the groups end at ${at} of a ${payload.length}-byte body`);
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`A table leaf's directory is corrupt: ${error.message}`, { cause: error });
  }
  // EVERY GROUP INFLATED NOW: a page's read is one await, and keyAt / valueAt are synchronous.
  await Promise.all(groups.map(async (group) => {
    const stored = payload.subarray(group.at, group.at + group.stored);
    if (group.encoding === GROUP_RAW) { group.bytes = stored; return; }
    try { group.bytes = await inflateRaw(stored, group.raw); } catch (error) { throw new FormatError(`A table leaf's group from '${group.firstKey}' does not inflate: ${error.message}`, { cause: error }); }
  }));
  return new TableLeaf(frame, groups, count, valueType, rawTotal);
}

/** A decoded table leaf: its groups, inflated; each group's keys and value offsets parsed when first reached. */
export class TableLeaf {
  constructor(frame, groups, count, valueType, rawTotal) {
    this.role = 'leaf';
    this.family = 'table';
    this.frame = frame;
    this.groups = groups;
    this.count = count;
    this.valueType = valueType;
    this.rawTotal = rawTotal;
  }

  /** What holding this page costs: every group's raw bytes and its tables. */
  get retainedBytes() { return this.rawTotal + this.groups.length * 128 + this.count * 24 + 256; }

  /** Every entry's key, as a fresh array (tests, tools; a reader asks `keyAt`). */
  get keys() { const out = []; for (let i = 0; i < this.count; ++i) out.push(this.keyAt(i)); return out; }

  #groupOf(i) {
    if (i < 0 || i >= this.count) throw new RangeError(`The page holds ${this.count} entries.`);
    let lo = 0, hi = this.groups.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.groups[mid].start <= i) lo = mid; else hi = mid - 1;
    }
    return this.#parsed(this.groups[lo]);
  }

  #parsed(group) {
    if (group.keys) return group;
    try {
      const bytes = group.bytes;
      const reader = new ScalarReader(bytes);
      const keysLength = reader.number();
      const keysStart = reader.offset;
      if (keysStart + keysLength > bytes.length) throw new RangeError('the key region runs past the group');
      const keys = [group.firstKey, ...expandFrontCodedKeys(bytes, keysStart, keysStart + keysLength, group.count - 1, group.firstKey)];
      reader.offset = keysStart + keysLength;
      const lengthsLength = reader.number();
      const lengthsStart = reader.offset;
      const lengthsEnd = lengthsStart + lengthsLength;
      if (lengthsEnd > bytes.length) throw new RangeError('the length table runs past the group');
      const lengths = new ScalarReader(bytes, lengthsStart, lengthsEnd);
      const offsets = new Uint32Array(group.count + 1);
      let running = lengthsEnd;
      offsets[0] = running;
      for (let i = 0; i < group.count; ++i) {
        running += lengths.number();
        if (running > bytes.length) throw new RangeError(`entry ${i}'s block runs past the group`);
        offsets[i + 1] = running;
      }
      if (running !== bytes.length) throw new RangeError(`the values end at ${running} of ${bytes.length} raw bytes`);
      group.offsets = offsets;
      group.keys = keys;
    } catch (error) {
      throw new FormatError(`A table leaf's group from '${group.firstKey}' is corrupt: ${error.message}`, { cause: error });
    }
    return group;
  }

  /** Entry `i`'s key. */
  keyAt(i) {
    const group = this.#groupOf(i);
    return group.keys[i - group.start];
  }

  /** Entry `i`'s value, decoded afresh (see the Pledge for its shape); null for a null value. */
  valueAt(i) {
    const group = this.#groupOf(i);
    const local = i - group.start;
    const block = group.bytes.subarray(group.offsets[local], group.offsets[local + 1]);
    try { return decodeTableValue(block, this.valueType); } catch (error) {
      if (error instanceof FormatError) throw error;
      throw new FormatError(`A table leaf's value at '${group.keys[local]}' is corrupt: ${error.message}`, { cause: error });
    }
  }

  /** First index whose key >= `key`, and whether it is equal (UTF-8 order, as the engine's TacoKeyComparer). */
  find(key) {
    let lo = 0, hi = this.groups.length - 1, g = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (compareUtf8(this.groups[mid].firstKey, key) <= 0) { g = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (g < 0) return { index: 0, found: false };
    const group = this.#parsed(this.groups[g]);
    const { index, found } = searchKeys(group.keys, key, 'string');
    return { index: group.start + index, found };
  }

  *entries() {
    for (let i = 0; i < this.count; ++i) yield { key: this.keyAt(i), value: this.valueAt(i) };
  }
}

/**
 * One value block in the shape the table's JSON pages give (see the module's Pledge), or null for an empty block.
 * @param {Uint8Array} block exactly the entry's block
 * @param {'fileEntry'|'chunkLocation'|'packRepack'|'number'} valueType
 */
export function decodeTableValue(block, valueType) {
  const reader = new ScalarReader(block);
  if (valueType === 'number') {
    if (block.length === 0) throw new FormatError("A table's number value is empty.");
    return toSafe(unZigZag(reader.big()));
  }
  if (block.length === 0) return null;
  const present = reader.big();
  const has = (bit) => (present & (1n << BigInt(bit))) !== 0n;
  const signed = () => toSafe(unZigZag(reader.big()));
  const text = () => utf8.decode(reader.raw(reader.number()));
  const time = () => unixTimeText(unZigZag(reader.big()), reader.big());
  const out = {};
  switch (valueType) {
    case 'fileEntry':
      if (has(0)) out.version = signed();
      if (has(1)) out.length = signed();
      if (has(2)) out.content = reader.raw(reader.number()).slice();
      if (has(3)) out.contentType = text();
      if (has(4)) out.contentEncoding = text();
      if (has(5)) out.createdUtc = time();
      if (has(6)) out.modifiedUtc = time();
      return out;
    case 'chunkLocation':
      if (has(0)) out.state = reader.number();
      if (has(1)) out.generation = signed();
      if (has(2)) out.length = signed();
      if (has(3)) out.encoding = reader.number();
      if (has(4)) out.storedLength = signed();
      if (has(5)) out.pack = text();
      if (has(6)) out.offset = signed();
      if (has(7)) out.markedUtc = time();
      if (has(8)) out.sealTarget = signed();
      if (has(9)) out.protectedUntilUtc = time();
      return out;
    case 'packRepack':
      if (has(0)) out.emptiedUtc = time();
      if (has(1)) out.lastDeathUtc = time();
      return out;
    default:
      throw new RangeError(`no table value type '${valueType}'`);
  }
}
