// The .dix LEAF (DeltaIndexLeafCodec<V> in AtomicFileDatabase/AtomicFileDatabase/DeltaIndexChunkCodec.cs, magic AIX1, format version 0): one page of a
// term-index family, whose keys are posting-SEGMENT keys (term + NUL + bucket, see `postings.js`) and whose values are id-set modifications.
//
// Payload, after the frame: count, key-region length, the front-coded keys (seeded from the page's LOW bound), length-table length, the per-entry
// block lengths, then the value blocks back to back (each a kind scalar and, for rangeAdd/rangeRemove/assign, the nibble-packed runs).
// The frame's FAMILY bit says whether the keys carry their bucket suffixes: CLEAR means every bucket on the page was zero and the writer stored
// BARE terms, so the reader appends NUL + SortableCompactNumber(0) ("\u0000\u0003") to every expanded key — the front-coding chain itself runs over
// the bare forms, seeded by the low bound exactly as stored in the page's name (a full key, suffix included).
// Keys expand as a group at decode, into one flat string; value blocks decode individually and lazily.
// After the body, the page may carry RUNS (codec/appendix.js): the pending-deletes run, then on a format-2 store the frequency and phrase runs. The
// decode HOPS the pending-deletes run (sub-records only, nothing inflated) and keeps the bytes from the frequency run on, undecoded; they are read
// only when a ranking or phrase read asks an entry for its data (`dataAt`, or the `data` loader `valueAt` attaches), never by a boolean read.
// A read over HTTP stops where its DEPTH says (`indexLeafReadEnd`, Taco.ReadChunkAsync): a boolean read at the body's end, a ranked one after the
// frequency run, a phrase one after the phrase run. A page cut short decodes as the page it is up to there: cut at the body it has no runs, cut after
// the frequency run it has no phrase run.
// No Node imports: this module runs unchanged in the browser.

import { readChunk, FormatError, bodyEndOf, magicOf, READ_DEPTH } from '../frame.js';
import { ScalarReader } from '../varint.js';
import { expandFrontCodedKeysCompact, blockOffsetsTyped, FrontCodedKeys } from './keys.js';
import { decodeIndexValue, countRuns } from './indexset.js';
import { ZERO_BUCKET_SUFFIX } from './postings.js';
import { hopRun, runEndWithin, readAppendixRun, decodeFrequencies, decodePositions } from './appendix.js';

export const INDEX_LEAF_MAGIC = 'AIX1';
export const INDEX_EXTENSION = '.dix';

/**
 * How many bytes of a page a read at `depth` (frame.js READ_DEPTH) needs, from as much of it as has arrived (Taco.ReadChunkAsync): a number once it
 * is known (the body's end, or a run's end, which may lie past what has arrived), -1 while it cannot be told yet, Infinity for "the whole object".
 * Only an INDEX LEAF is cut: every other page (a node, a record leaf, a page bundle, the legacy JSON codec) is read whole, as before. The order in a
 * page is body, pending-deletes run, frequency run, phrase run, so a ranked read passes the pending-deletes run and a phrase read the frequency run.
 * @param {Uint8Array} prefix the page's first bytes
 * @param {number} depth READ_DEPTH.body, .frequency, .phrase or .whole
 */
export function indexLeafReadEnd(prefix, depth) {
  if (!(depth < READ_DEPTH.whole)) return Infinity;
  if (prefix.length < 4) return -1;
  if (magicOf(prefix) !== INDEX_LEAF_MAGIC) return Infinity;
  const bodyEnd = bodyEndOf(prefix);
  if (bodyEnd < 0 || depth === READ_DEPTH.body) return bodyEnd;
  const listEnd = runEndWithin(prefix, bodyEnd);
  if (listEnd < 0) return -1;
  const frequencyEnd = runEndWithin(prefix, listEnd);
  if (frequencyEnd < 0 || depth === READ_DEPTH.frequency) return frequencyEnd;
  return runEndWithin(prefix, frequencyEnd);
}

/**
 * Decodes an index leaf page.
 * @param {Uint8Array} bytes the page exactly as stored (an empty page — zero bytes — is the legitimate empty leaf)
 * @param {{ low?: string|null }} [context] the page's LOW bound key (null/undefined when unspecified, i.e. the leftmost page)
 * @returns {Promise<IndexLeaf>}
 */
export async function decodeIndexLeaf(bytes, context = {}) {
  if (bytes.length === 0) return new IndexLeaf(null, new Uint8Array(0), 0, new FrontCodedKeys('', new Uint32Array(1), 0, null), new Uint32Array(1), false);
  const { frame, payload } = await readChunk(bytes, INDEX_LEAF_MAGIC);
  const reader = new ScalarReader(payload);
  let count;
  let keysStart;
  let keysEnd;
  let lengthsStart;
  let lengthsEnd;
  try {
    count = reader.number();
    const keysLength = reader.number();
    keysStart = reader.offset;
    keysEnd = keysStart + keysLength;
    reader.offset = keysEnd;
    const lengthsLength = reader.number();
    lengthsStart = reader.offset;
    lengthsEnd = lengthsStart + lengthsLength;
    if (keysEnd > payload.length || lengthsEnd > payload.length) throw new RangeError('a region runs past the payload');
  } catch (error) {
    throw new FormatError(`An index leaf's header is corrupt: ${error.message}`, { cause: error });
  }
  const seed = context.low ?? '';
  const explicitBuckets = frame.familyFlag;
  let keys;
  let offsets;
  try {
    keys = expandFrontCodedKeysCompact(payload, keysStart, keysEnd, count, seed, explicitBuckets ? null : ZERO_BUCKET_SUFFIX);
    offsets = blockOffsetsTyped(payload, lengthsStart, lengthsEnd, count);
  } catch (error) {
    throw new FormatError(`An index leaf's keys or length table are corrupt: ${error.message}`, { cause: error });
  }
  return new IndexLeaf(frame, payload, count, keys, offsets, explicitBuckets, appendixOf(bytes, frame));
}

// The chunk's bytes from its frequency run on, COPIED (the stored bytes are not retained once the page is decoded), or null when the page has none.
function appendixOf(bytes, frame) {
  const runsAt = frame.bodyOffset + frame.bodyLength;
  if (runsAt >= bytes.length) return null;
  const appendixAt = hopRun(bytes, runsAt);
  if (appendixAt < 0) throw new FormatError("An index leaf's pending-deletes run does not parse; the chunk is corrupt.");
  return appendixAt < bytes.length ? bytes.slice(appendixAt) : null;
}

/**
 * A decoded index leaf, kept compact (files.js PageCache charges a cached page what it holds): the keys expanded ONCE into one flat string
 * and an offsets table (FrontCodedKeys — a key string exists only while a caller holds it), the block offsets in a Uint32Array, and each
 * entry's posting runs decoded when asked for and not remembered, as the C# reads a term's set per lookup.
 */
export class IndexLeaf {
  constructor(frame, payload, count, keys, offsets, explicitBuckets, appendix = null) {
    this.role = 'leaf';
    this.family = 'index';
    /** The parsed frame (magic, version, flags, locks), or null for the empty page. */
    this.frame = frame;
    this.count = count;
    this.keyTable = keys;
    /** Whether the page stored its keys with their bucket suffixes (the frame's family bit). */
    this.explicitBuckets = explicitBuckets;
    this.payload = payload;
    this.offsets = offsets;
    /** The chunk's bytes from its frequency run on (the frequency run, then the phrase run), undecoded; null when the page has none. */
    this.appendix = appendix;
    this.contributionsPromise = null;
  }

  /** Whether the page carries appendix runs at all (a store keeping the frequency or phrase index, format 2). */
  get hasAppendix() { return this.appendix !== null; }

  /** Every entry's full key (bucket suffix restored when it was elided), as a fresh array (tests, tools; a reader asks `keyAt`). */
  get keys() { return this.keyTable.toArray(); }

  /** Entry `i`'s full key. */
  keyAt(i) { return this.keyTable.at(i); }

  /** What holding this page costs: the payload's buffer, the key and offset tables, and the appendix runs as stored (the engine's ResidentBytes). */
  get retainedBytes() { return this.payload.buffer.byteLength + this.keyTable.byteLength + this.offsets.byteLength + (this.appendix?.length ?? 0) + 256; }

  /** The raw value block of entry `i` (for a caller that wants to count or skip without decoding). */
  blockAt(i) { return this.payload.subarray(this.offsets[i], this.offsets[i + 1]); }

  /**
   * Entry `i`'s value: `{ kind, runs? , json? }` (see indexset.js `decodeIndexValue`), decoded afresh on every call. On a page with appendix runs a
   * rangeAdd or assign also carries `data`: a loader of its postings' frequencies and positions (`dataAt`), which nothing calls on a boolean read.
   */
  valueAt(i) {
    if (i < 0 || i >= this.count) throw new RangeError(`The page holds ${this.count} entries.`);
    const value = decodeIndexValue(this.blockAt(i));
    if (this.appendix !== null && (value.kind === 'rangeAdd' || value.kind === 'assign')) value.data = () => this.dataAt(i, value.runs);
    return value;
  }

  /**
   * Entry `i`'s per-posting data in its ids' order (Template.LoadData): `{ freq: number[]|null, pos: number[][]|null }` (a kind absent is unavailable
   * for the entry), or null when the entry carries none. The page's runs are read once, on the first ask, and kept with the page.
   * @param {number} i
   * @param {Array} [runs] the entry's runs, when the caller already decoded them
   * @returns {Promise<{ freq: number[]|null, pos: number[][]|null }|null>}
   */
  async dataAt(i, runs) {
    if (this.appendix === null) return null;
    this.contributionsPromise ??= this.#readRuns();
    let contributions;
    try { contributions = await this.contributionsPromise; } catch (error) { this.contributionsPromise = null; throw error; }
    const frequency = contributions.frequency[i];
    const phrase = contributions.phrase[i];
    if (frequency === null && phrase === null) return null;
    const count = countRuns(runs ?? this.valueAt(i).runs ?? []);
    if (typeof count !== 'number') throw new FormatError('An index entry with appendix data holds more ids than a page can.');
    return { freq: frequency === null ? null : decodeFrequencies(frequency, count), pos: phrase === null ? null : decodePositions(phrase, count) };
  }

  async #readRuns() {
    const first = await readAppendixRun(this.appendix, 0, this.count);
    const second = await readAppendixRun(this.appendix, first.end, this.count);
    return { frequency: first.contributions, phrase: second.contributions };
  }

  /** How many ids entry `i` holds (0 for a kind that carries no set), without expanding them. */
  countAt(i) {
    const value = this.valueAt(i);
    return value.runs ? countRuns(value.runs) : 0;
  }

  /** The position of `key`, or where it would be: `{ index, found }`. */
  find(key) { return this.keyTable.search(key); }

  *entries() {
    for (let i = 0; i < this.count; ++i) yield { key: this.keyAt(i), value: this.valueAt(i) };
  }
}
