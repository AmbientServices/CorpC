// PAGE BUNDLES (PageBundleFormat and Taco.ParseBundle in AtomicFileDatabase/AtomicFileDatabase/Taco.Bundles.cs; DESIGN.PageBundles.md): the file a
// spilling leaf write becomes, standing at the leaf's address until the engine finishes the split. It holds the pages the split will produce as
// page-sized CHUNKS, in key order, each chunk exactly the bytes the leaf page at those bounds will be, so a chunk decodes with the leaf codec under
// its own bounds:
//
//   bytes 0-3  "AFDB"
//   byte  4    version-and-flags: the layout version (1) in the high six bits; bit 0 = a table of contents follows the chunks (never set by this engine)
//   byte  5    key kind: 0 = a chunk's low key is its UTF-8 bytes, 1 = a zigzag varint of the 64-bit key, 2 = the key's JSON in UTF-8
//   then       varint lock-region length, then the lock region exactly as a delta frame's (frame.js readLocks)
//   then       varint chunk count (EVERY chunk, frequency and phrase ones included), then per chunk: kind byte (0 body, 1 frequency, 2 phrase), varint
//              entry count, varint low-key length and the key (empty for the FIRST body chunk, whose low is the bundle's own bound), varint byte
//              length, then the chunk's bytes
//   then       the runs a page carries after its body (the pending-deletes list), which a reader never reads
//
// A BODY chunk is one page: its frame and body. Since store format 3 an index page's frequency and phrase data follow its body chunk as chunks of
// their own (kind 1, then kind 2; entry count 0 and an empty key, since they are the page's), each one PART of its run (sub-record and content) as
// the finished page holds it. The page's own file is the body chunk, then, when it has such chunks, a 0 (the empty pending-deletes run), the
// frequency parts, a 0, and, when it has phrase parts, those and a 0 (`joinBundlePage`: DeltaChunkFormat.WriteJoinedPage, byte for byte). A
// format-2 body chunk with no chunks after it may still carry the runs inside its own bytes, and decodes as the page it is.
//
// A page's high bound is the next page's low, the last page's the bundle's. A reader tells a bundle from a page by the header (`isBundle`), as it
// tells a temporary node, never by the level it found the page at. No Node imports: this module runs unchanged in the browser.

import { ScalarReader, unZigZag, toSafe } from './varint.js';
import { magicOf, readLocks, FormatError } from './frame.js';

export const BUNDLE_MAGIC = 'AFDB';
/** The layout version this reader reads (PageBundleFormat.FormatVersion). */
export const BUNDLE_FORMAT_VERSION = 0;
export const BUNDLE_FLAG_BITS = 2;
export const TABLE_OF_CONTENTS_FLAG = 0b01;
export const KEY_KIND_STRING = 0;
export const KEY_KIND_INTEGRAL = 1;
export const KEY_KIND_JSON = 2;
/** The most chunks a bundle is read as holding (PageBundleFormat.MaxChunks); more is corruption. */
export const MAX_BUNDLE_CHUNKS = 1 << 20;
export const CHUNK_KINDS = Object.freeze(['body', 'frequency', 'phrase']);
/** PageBundleChunkKind: a page's body, and (store format 3) one part of its frequency or phrase run. */
export const CHUNK_KIND_BODY = 0;
export const CHUNK_KIND_FREQUENCY = 1;
export const CHUNK_KIND_PHRASE = 2;

const utf8 = new TextDecoder('utf-8');

/** Whether `bytes` open with a bundle's header: the test Taco makes before it picks a decoder. */
export function isBundle(bytes) { return magicOf(bytes) === BUNDLE_MAGIC; }

/**
 * Parses a bundle's layout without decoding any chunk. `chunks` are the PAGES (body chunks); each carries `appendix`, its frequency and phrase chunks
 * in file order (`[{ kind: 'frequency'|'phrase', offset, length }]`, empty for a page without them).
 * @param {Uint8Array} bytes the bundle exactly as stored
 * @param {{ low?: any, high?: any }} [context] the bundle's own bounds (null/undefined = unspecified): the first chunk's low and the last chunk's high
 * @returns {{ version: number, keyKind: number, locks: object, chunks: Array<{ offset: number, length: number, kind: string, low: any, high: any, count: number, appendix: Array<{ kind: string, offset: number, length: number }> }>, runsOffset: number }}
 */
export function readBundle(bytes, context = {}) {
  if (!isBundle(bytes)) throw new FormatError('The page does not carry the AFDB header a page bundle requires.');
  const version = bytes[4] >> BUNDLE_FLAG_BITS;
  if (version !== BUNDLE_FORMAT_VERSION) throw new FormatError(`The page bundle is layout version ${version}, which this reader does not read (it reads ${BUNDLE_FORMAT_VERSION}).`);
  if ((bytes[4] & TABLE_OF_CONTENTS_FLAG) !== 0) throw new FormatError('The page bundle carries a table of contents, which this reader does not read.');
  const keyKind = bytes[5];
  const reader = new ScalarReader(bytes, 6);
  let locks;
  try {
    const lockRegionLength = reader.count();
    locks = readLocks(bytes, reader.offset, reader.offset + lockRegionLength);
    reader.offset += lockRegionLength;
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`The page bundle's header is corrupt: ${error.message}`, { cause: error });
  }
  const count = reader.number();
  if (count > MAX_BUNDLE_CHUNKS) throw new FormatError(`The page bundle names ${count} chunks, which is not a bundle; the header is corrupt.`);
  const low = context.low === undefined ? null : context.low;
  const high = context.high === undefined ? null : context.high;
  const chunks = [];
  try {
    for (let i = 0; i < count; ++i) {
      const kind = reader.raw(1)[0];
      const entries = reader.number();
      const keyLength = reader.count();
      const keyBytes = reader.raw(keyLength);
      if (kind === CHUNK_KIND_FREQUENCY || kind === CHUNK_KIND_PHRASE) {
        // The page before it's: no entries and no key of its own.
        if (chunks.length === 0 || entries !== 0 || keyLength !== 0) throw new FormatError("A page bundle's frequency or phrase chunk does not follow a page, or carries entries or a key; the bundle is corrupt.");
        const length = reader.count();
        const offset = reader.offset;
        reader.offset += length;
        const owner = chunks[chunks.length - 1];
        // Frequency before phrase: what joining the page relies on (WriteJoinedPage writes them in that order).
        if (kind === CHUNK_KIND_FREQUENCY && owner.appendix.some((part) => part.kind === 'phrase')) throw new FormatError("A page bundle's frequency chunk follows a phrase chunk of its page; the bundle is corrupt.");
        owner.appendix.push({ kind: CHUNK_KINDS[kind], offset, length });
        continue;
      }
      if (kind !== CHUNK_KIND_BODY) throw new FormatError(`A page bundle carries chunk kind ${kind}, which this reader does not read.`);
      const page = chunks.length;   // the pages so far: a frequency or phrase chunk is not one
      const chunkLow = page === 0 ? low : keyLength === 0 ? badKey(page) : decodeKey(keyKind, keyBytes);
      const length = reader.count();
      const offset = reader.offset;
      reader.offset += length;
      if (page > 0) chunks[page - 1].high = chunkLow;
      chunks.push({ offset, length, kind: CHUNK_KINDS[kind], low: chunkLow, high, count: entries, appendix: [] });
    }
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`The page bundle's chunks are corrupt: ${error.message}`, { cause: error });
  }
  return { version, keyKind, locks, chunks, runsOffset: reader.offset };
}

function badKey(i) { throw new FormatError(`Chunk ${i} of a page bundle has no low key; the bundle is corrupt.`); }

/**
 * One page of a bundle as its own file holds it (DeltaChunkFormat.WriteJoinedPage): the body chunk's bytes, then, when it has frequency or phrase
 * chunks, the empty pending-deletes run (a 0), the frequency parts and a 0, and the phrase parts and a 0 when it has any. A page without such
 * chunks is its body chunk's bytes, unchanged (a view, not a copy).
 * @param {Uint8Array} bytes the bundle exactly as stored
 * @param {{ offset: number, length: number, appendix: Array<{ kind: string, offset: number, length: number }> }} chunk a page of `readBundle`
 * @returns {Uint8Array}
 */
export function joinBundlePage(bytes, chunk) {
  const body = bytes.subarray(chunk.offset, chunk.offset + chunk.length);
  const parts = chunk.appendix ?? [];
  if (parts.length === 0) return body;
  const frequency = parts.filter((part) => part.kind === 'frequency');
  const phrase = parts.filter((part) => part.kind === 'phrase');
  let total = body.length + 2 + (phrase.length > 0 ? 1 : 0);
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  out.set(body, 0);
  let at = body.length;
  out[at++] = 0;   // the empty pending-deletes run: a bundle's page carries no list (the list is the bundle's)
  for (const part of frequency) { out.set(bytes.subarray(part.offset, part.offset + part.length), at); at += part.length; }
  out[at++] = 0;
  if (phrase.length > 0) {
    for (const part of phrase) { out.set(bytes.subarray(part.offset, part.offset + part.length), at); at += part.length; }
    out[at++] = 0;
  }
  return out;
}

/** A chunk's low key by the header's key kind: a string, a long by the long rule (varint.js toSafe), or the key's JSON. */
export function decodeKey(keyKind, keyBytes) {
  switch (keyKind) {
    case KEY_KIND_STRING: return utf8.decode(keyBytes);
    case KEY_KIND_INTEGRAL: return toSafe(unZigZag(new ScalarReader(keyBytes).big()));
    case KEY_KIND_JSON: return JSON.parse(utf8.decode(keyBytes));
    default: throw new FormatError(`A page bundle names key kind ${keyKind}, which this reader does not read.`);
  }
}

/**
 * Decodes every chunk of a bundle and presents them as ONE leaf page in key order: `count` is the chunks' total, `keyAt`/`valueAt` go to the chunk by
 * the counts the prefixes carry, `indexOf` to the chunk by its bounds. Every chunk is decoded here rather than on first use, because a page's accessors
 * are synchronous and a chunk's decode (its inflate) is not; the engine's own reader decodes a chunk only when an entry of it is asked for.
 * @param {Uint8Array} bytes the bundle exactly as stored
 * @param {{ low?: any, high?: any }} context the bundle's bounds
 * @param {(chunkBytes: Uint8Array, chunk: object) => Promise<object>} decodeChunk decodes one page's bytes (`joinBundlePage`: its body chunk, with its
 *   frequency and phrase chunks joined after it as its own file holds them) under the page's bounds to a leaf page (keyAt, valueAt, count, indexOf?)
 * @param {(a: any, b: any) => number} compare the tree's key order, for `indexOf`
 */
export async function decodeBundlePage(bytes, context, decodeChunk, compare) {
  const layout = readBundle(bytes, context);
  // A page with frequency or phrase chunks is decoded from its joined file, so its decoder reads the runs where its own file would hold them.
  const pages = await Promise.all(layout.chunks.map((chunk) => decodeChunk(joinBundlePage(bytes, chunk), chunk)));
  const starts = [0];
  for (let i = 0; i < pages.length; ++i) {
    if (pages[i].count !== layout.chunks[i].count) throw new FormatError(`Chunk ${i} of a page bundle decodes to ${pages[i].count} entries where its prefix says ${layout.chunks[i].count}; the bundle is corrupt.`);
    starts.push(starts[i] + pages[i].count);
  }
  const chunkOfIndex = (index) => {
    let lo = 0, hi = pages.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >>> 1; if (starts[mid] <= index) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const chunkOfKey = (key) => {
    let lo = 1, hi = layout.chunks.length;   // chunk 0's low is the bundle's own bound, which every key of the bundle satisfies
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (compare(layout.chunks[mid].low, key) <= 0) lo = mid + 1; else hi = mid; }
    return lo - 1;
  };
  let bytesHeld = 256;
  for (const page of pages) bytesHeld += page.bytes ?? 0;
  const at = (index) => { const c = chunkOfIndex(index); return [pages[c], index - starts[c]]; };
  return {
    kind: 'leaf',
    bundle: layout,
    chunks: pages,
    count: starts[pages.length],
    bytes: bytesHeld,
    keyAt: (i) => { const [p, j] = at(i); return p.keyAt(j); },
    valueAt: (i) => { const [p, j] = at(i); return p.valueAt(j); },
    indexOf: (key) => {
      if (pages.length === 0) return -1;
      const c = chunkOfKey(key);
      const p = pages[c];
      const i = typeof p.indexOf === 'function' ? p.indexOf(key) : -1;
      return i < 0 ? -1 : starts[c] + i;
    },
    kindAt: pages.every((p) => typeof p.kindAt === 'function') ? (i) => { const [p, j] = at(i); return p.kindAt(j); } : undefined,
    countAt: pages.every((p) => typeof p.countAt === 'function') ? (i) => { const [p, j] = at(i); return p.countAt(j); } : undefined,
  };
}
