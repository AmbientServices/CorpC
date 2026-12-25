/**
 * <pitch>
 * THE DATABASE'S FILE SYSTEM, read in the browser (AtomicFileDatabase/AtomicFileDatabase/DatabaseFiles.cs, ChunkStore.cs, BlobTree.cs, BlobLayout.cs,
 * DESIGN.BlobChunks.md): a file's entry by its path, and any byte range of its content read from only the chunks that range covers, whatever serves
 * the store's objects — a static host, the explorer exe's `web` verb, the dev server, S3, or a folder on this machine. What the corpus's pictures,
 * documents and media are read through (FsEntry.Blob is such a path).
 * </pitch>
 * <pledge>
 * `FileSystemReader.entry(path)` answers the file at exactly that path (case-sensitive, any characters) as the FILE TABLE holds it, or null:
 * `{ path, name, version, length, contentType, mediaType, contentEncoding, createdUtc, modifiedUtc, reference }`, the reference decoded by blobref.js
 * and its length checked against the entry's. `read(entry, offset, length)` answers exactly the bytes [offset, offset + length) of the content, clamped
 * to its length; `pieces` yields the same window chunk by chunk, in order; `reader` is a sequential, byte-bounded reader over it; `parts` gives what
 * a Blob of the whole content is made of (slices of the local folder's own files where a chunk is stored as it is, so nothing is read until the Blob
 * is), or null when that would hold more than its cap in memory. A chunk the store does not hold (never stored, reclaimed, its object gone) is a
 * ChunkNotFoundError (name 'NotFound'); stored bytes that are not the chunk's (a wrong length, a deflate that does not give exactly the chunk's length,
 * an unknown encoding) are a FormatError, as the engine refuses them (ChunkCodec.Decode). A read never returns bytes it did not check.
 * Every call takes an AbortSignal and stops at it.
 * </pledge>
 * <plan>
 * <para>
 * WHERE THINGS ARE (the engine's layout, every path logical; files.js spells them for the source):
 *   * the FILE TABLE: a raw `Taco<string, FileEntry>` at `b/f/files/` (`.dtx` leaves and `.dix` nodes, DESIGN.TablePages.md, or the gzipped JSON pages
 *     the baseline codec writes where the table codec fell back to it: layers.js `tableTreeCodec`), keyed by the full path, its value `{ version, length, content, contentType,
 *     contentEncoding, createdUtc, modifiedUtc }` in TacoSerialization's camelCase with every default omitted (a length of 0 is absent); `content` is the
 *     BlobReference's stored form, in base64 in JSON (BlobReferenceJsonConverter) and as its bytes in a `.dtx` page;
 *   * the LOCATION TREE: a raw `Taco<string, ChunkLocation>` at `b/l/chunklocations/`, keyed by the chunk hash's 32 lower-case hex digits, its value
 *     `{ state, generation, length, encoding, storedLength, pack, offset, … }` (enums by number, Live and Stored omitted);
 *   * a SOLO chunk: the object `b/s/{h1}/{h2}/{h3}/{h4}-{generation}`, its first byte the encoding and the rest the stored bytes;
 *   * a PACKED chunk: `storedLength` bytes at `offset` (from the pack's start) in `b/p/{pack}`, read as ONE ranged GET (a server that ignores Range
 *     answers 200, which is streamed and cancelled at the window's end; a pack is at most a chunk size long) or a slice of the local File. The pack's
 *     header (`AFDK`, a varint header length, the version 0, the count, per entry the hash, encoding byte, length and stored length) is not read to find
 *     a chunk: the location names its offset. `parsePack` reads it for the tests;
 *   * encodings: 0 the bytes as they are, 1 raw deflate (RFC 1951), inflated with DecompressionStream('deflate-raw') and stopped one byte past the
 *     chunk's length, so a deflate that runs long is refused without inflating it all.
 * </para>
 * <para>
 * THE WALK (BlobTree's read stream): a tiny reference holds its bytes; a chunk reference names one chunk; a tree's chunk i (offset div P) is found from
 * its head down, the child slot at each level being BlobLayout.SlotAt (i's base-fanout digit for that level), a node being 16-byte child hashes back to
 * back; past the full chunks is the tail, inline or a chunk. Each data chunk's length is checked against where it stands (P under the tree, the tail's
 * length, the one chunk's).
 * </para>
 * <para>
 * BOUNDS. File entries (1,024) and locations (4,096) are cached by count; chunks, nodes and data alike, by bytes (`chunkCacheBytes`, default 16 MB,
 * at most 512 of them), and concurrent reads of one chunk share one load. A range is read with at most MAX_CHUNK_LOADS chunk loads in flight. Every
 * walk is bounded by MAXIMUM_HEIGHT levels and by the range's own chunk count. HTTP reads are retried at most MAX_RETRIES times, backed off.
 * </para>
 * </plan>
 * <pin>
 * Every path, key, field name and encoding here is the engine's (DatabaseFiles, ChunkStore, BlobLayout and BlobHash Pins): this module reads them and
 * never another spelling.
 * </pin>
 */

import { Tree } from './taco.js';
import { tableTreeCodec } from './layers.js';
import { decodeField } from './blobref.js';
import { FormatError } from './frame.js';
import { decodeUnsigned } from './varint.js';
import { memberIgnoringCase } from './schema.js';
import { LruCache, signalOf, throwIfAborted, abortError, isAbortError, delay, percentEncodeSegment, splitPath } from './files.js';
import { versionName } from './ldlayout.js';

/** The file table's folder (DatabaseFiles: `b/f/` + the tree's type id). */
export const FILE_TABLE_FOLDER = 'b/f/files';
/** The chunk location tree's folder (ChunkStore: `b/l/` + the tree's type id). */
export const LOCATION_FOLDER = 'b/l/chunklocations';
/** Where solo chunks and packs are (ChunkStore.SoloFolder, PackFolder). */
export const SOLO_FOLDER = 'b/s';
export const PACK_FOLDER = 'b/p';
/** A pack's page header (ChunkStore.PackHeader) and the one pack version read. */
export const PACK_HEADER = 'AFDK';
export const PACK_VERSION = 0;
/** ChunkEncoding: how a chunk's stored bytes are encoded. */
export const CHUNK_ENCODING = Object.freeze({ stored: 0, deflate: 1 });
/** ChunkState by number. */
export const CHUNK_STATES = Object.freeze(['live', 'dying', 'deleted']);
/** BlobLayout.MaximumHeight. */
export const MAXIMUM_HEIGHT = 8;
/** The default byte budget of the chunk cache. */
export const DEFAULT_CHUNK_CACHE_BYTES = 16 * 1024 * 1024;
/** Chunk loads one range read keeps in flight. */
export const MAX_CHUNK_LOADS = 6;
/** What `parts` may hold in memory (inflated chunks; bytes read over HTTP) before it answers null. */
export const DEFAULT_MAX_IN_MEMORY_BYTES = 64 * 1024 * 1024;

const HASH_BYTES = 16;
const MAX_CACHED_CHUNKS = 512;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 150;

/** A chunk the store does not hold: never stored, reclaimed, or its object gone. Retrying does not help unless the chunk is stored again. */
export class ChunkNotFoundError extends Error {
  constructor(message) { super(message); this.name = 'NotFound'; }
}

/** 16 bytes from `at` as the hash's 32 lower-case hex digits (BlobHash.ToString). */
export function hashHex(bytes, at = 0) {
  let text = '';
  for (let i = at; i < at + HASH_BYTES; ++i) text += bytes[i].toString(16).padStart(2, '0');
  return text;
}

/** ChunkStore.SoloPath: `b/s/{h1}/{h2}/{h3}/{h4}-{generation}`, the hash's hex in four runs of 8. */
export function soloPath(hash, generation) {
  return `${SOLO_FOLDER}/${hash.slice(0, 8)}/${hash.slice(8, 16)}/${hash.slice(16, 24)}/${hash.slice(24)}-${generation}`;
}

/** ChunkStore.PackPath. */
export function packPath(pack) { return `${PACK_FOLDER}/${pack}`; }

/** The bare `type/subtype` of a content type (parameters dropped), or null. */
export function mediaTypeOf(contentType) {
  const bare = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  return /^[^\s/;]+\/[^\s/;]+$/.test(bare) ? bare : null;
}

// Types a file may NOT be handed to the browser as on the explorer's origin: anything it would run as a page or a script (a corpus is untrusted).
// The same list the dev server held a blob's type to (src/server/index.js before the file system); an SVG keeps its type so an <img> draws it.
const ACTIVE_TYPES = /^(text\/html|application\/xhtml\+xml|text\/xml|application\/xml|[a-z]+\/(x-)?(java|ecma)script|text\/x-component|multipart\/)/i;

/**
 * The type a file's bytes are handed to the browser with (a Blob's type, a service worker's Content-Type): its bare media type, unless that would run
 * as a page or a script on this origin (HTML, XHTML, XML, script), then text/plain; application/octet-stream when it has none.
 */
export function safeMediaType(mediaType) {
  const type = mediaTypeOf(mediaType);
  if (!type) return 'application/octet-stream';
  return ACTIVE_TYPES.test(type) ? 'text/plain' : type;
}

/** The last segment of a path: what a file is called. */
export function leafNameOf(path) {
  const segments = String(path ?? '').split('/').filter((s) => s !== '');
  return segments.length ? segments[segments.length - 1] : '';
}

const enumName = (value, names) => (typeof value === 'number' ? names[value] : typeof value === 'string' ? value.toLowerCase() : names[0]);
const numberOr = (value, fallback) => (value === undefined || value === null ? fallback : Number(value));

/**
 * A file-table value (FileEntry, as parsed) as this reader's entry. Names are matched without case (TacoSerialization reads them so).
 * @returns {FileEntry}
 */
export function fileEntryOf(path, value) {
  if (!value || typeof value !== 'object') throw new FormatError(`the file table's entry for '${path}' is not an object`);
  const content = memberIgnoringCase(value, 'content');
  const reference = decodeField(content);
  const length = numberOr(memberIgnoringCase(value, 'length'), 0);
  if (!Number.isSafeInteger(length) || length !== reference.length) throw new FormatError(`the file table's entry for '${path}' says ${length} bytes, and its content reference ${reference.length}`);
  const contentType = memberIgnoringCase(value, 'contentType') ?? null;
  return {
    path,
    name: leafNameOf(path),
    version: memberIgnoringCase(value, 'version') ?? 0,
    length,
    contentType,
    mediaType: mediaTypeOf(contentType) ?? 'application/octet-stream',
    contentEncoding: memberIgnoringCase(value, 'contentEncoding') ?? null,
    createdUtc: memberIgnoringCase(value, 'createdUtc') ?? null,
    modifiedUtc: memberIgnoringCase(value, 'modifiedUtc') ?? null,
    reference,
  };
}

/** A location-tree value (ChunkLocation, as parsed). */
export function chunkLocationOf(value) {
  if (!value || typeof value !== 'object') throw new FormatError('a chunk location is not an object');
  const state = enumName(memberIgnoringCase(value, 'state'), CHUNK_STATES);
  const encoding = memberIgnoringCase(value, 'encoding');
  return {
    state,
    generation: numberOr(memberIgnoringCase(value, 'generation'), 0),
    length: numberOr(memberIgnoringCase(value, 'length'), 0),
    encoding: typeof encoding === 'string' ? (encoding.toLowerCase() === 'deflate' ? 1 : encoding.toLowerCase() === 'stored' ? 0 : -1) : numberOr(encoding, 0),
    storedLength: numberOr(memberIgnoringCase(value, 'storedLength'), 0),
    pack: memberIgnoringCase(value, 'pack') ?? null,
    offset: numberOr(memberIgnoringCase(value, 'offset'), 0),
  };
}

/** BlobLayout.SlotAt: the child slot chunk `chunkIndex` takes in its node at `level` (1 = the nodes over the data chunks). */
export function slotAt(chunkIndex, level, fanOut) {
  let index = chunkIndex;
  for (let below = 1; below < level && index > 0; ++below) index = Math.floor(index / fanOut);
  return index % fanOut;
}

/**
 * A pack's header (ChunkStore.ParsePack): its entries in order, each `{ hash, encoding, length, storedLength, offset }` with the offset from the pack's
 * start. Refuses what the engine refuses: no page header, a header past the end, another version, entries past the end.
 * @param {Uint8Array} bytes the whole pack
 */
export function parsePack(bytes) {
  for (let i = 0; i < PACK_HEADER.length; ++i) if (bytes[i] !== PACK_HEADER.charCodeAt(i)) throw new FormatError('a pack does not begin with its page header');
  let at = PACK_HEADER.length;
  const scalar = (end) => {
    const { value, length } = decodeUnsigned(bytes, at, end);
    at += length;
    return Number(value);
  };
  const headerLength = scalar(bytes.length);
  const headerEnd = at + headerLength;
  if (headerEnd > bytes.length) throw new FormatError("a pack's header runs past its end");
  if (scalar(headerEnd) !== PACK_VERSION) throw new FormatError('a pack is of a version this reader does not read');
  const count = scalar(headerEnd);
  const entries = [];
  let offset = headerEnd;
  for (let i = 0; i < count; ++i) {
    if (headerEnd - at < HASH_BYTES + 1) throw new FormatError("a pack's header was cut short");
    const hash = hashHex(bytes, at);
    const encoding = bytes[at + HASH_BYTES];
    at += HASH_BYTES + 1;
    const length = scalar(headerEnd);
    const storedLength = scalar(headerEnd);
    if (offset + storedLength > bytes.length) throw new FormatError("a pack's entries run past its end");
    entries.push({ hash, encoding, length, storedLength, offset });
    offset += storedLength;
  }
  return entries;
}

/**
 * ChunkCodec.Decode: a chunk's stored bytes back to its `length` bytes, or a FormatError. A deflated chunk is inflated as a stream and stopped one
 * byte past its length, so no deflate inflates further than that.
 * @param {Uint8Array} stored @param {number} encoding @param {number} length
 * @returns {Promise<Uint8Array>}
 */
export async function decodeChunk(stored, encoding, length) {
  if (encoding === CHUNK_ENCODING.stored) {
    if (stored.length !== length) throw new FormatError(`a stored chunk holds ${stored.length} bytes where ${length} were expected`);
    return stored;
  }
  if (encoding !== CHUNK_ENCODING.deflate) throw new FormatError(`a chunk names an unknown encoding (${encoding})`);
  if (typeof DecompressionStream !== 'function') throw new Error('this browser cannot inflate a deflated chunk (no DecompressionStream)');
  const reader = new Blob([stored]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const out = new Uint8Array(length);
  let filled = 0;
  try {
    // Bounded: each piece is non-empty or ends the stream, and the loop leaves once past the length.
    for (;;) {
      let piece;
      try { piece = await reader.read(); } catch (e) { throw new FormatError(`a deflated chunk did not inflate: ${e?.message ?? e}`); }
      if (piece.done) break;
      const value = piece.value;
      if (filled + value.length > length) throw new FormatError(`a deflated chunk inflated to more than the ${length} bytes expected`);
      out.set(value, filled);
      filled += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  if (filled !== length) throw new FormatError(`a deflated chunk inflated to ${filled} bytes where ${length} were expected`);
  return out;
}

/** A byte-bounded LRU of chunks (hash → bytes), sharing a load between concurrent readers. */
class ChunkCache {
  constructor(maxBytes) { this.maxBytes = maxBytes; this.map = new Map(); this.bytes = 0; this.loading = new Map(); }
  get(hash) {
    const bytes = this.map.get(hash);
    if (bytes === undefined) return undefined;
    this.map.delete(hash); this.map.set(hash, bytes);
    return bytes;
  }
  set(hash, bytes) {
    if (bytes.length > this.maxBytes / 4 || this.map.has(hash)) return;   // a chunk larger than a quarter of the budget is used, not kept
    this.map.set(hash, bytes);
    this.bytes += bytes.length;
    for (const [k, v] of this.map) {
      if (this.bytes <= this.maxBytes && this.map.size <= MAX_CACHED_CHUNKS) break;
      this.map.delete(k);
      this.bytes -= v.length;
    }
  }
  clear() { this.map.clear(); this.bytes = 0; }
}

/**
 * The file system of one store, over its StoreFiles (HTTP or a local folder).
 */
export class FileSystemReader {
  /**
   * @param {import('./files.js').StoreFiles} files
   * @param {{ manifest?: object, directory?: object|null, chunkCacheBytes?: number, maxInMemoryBytes?: number }} [options]  manifest: the store's
   *   database.json.gz (which page extensions its trees are probed under); directory: a frozen copy's directory (layers.js readDirectory), whose
   *   `fileSystemTrees` name the two trees' roots so a frozen copy is read with no probe (a directory that lists them and omits one says it has no page)
   */
  constructor(files, options = {}) {
    this.files = files;
    const directory = options.directory ?? null;
    const known = (folder) => (directory ? directory.trees.get(folder) ?? null : undefined);
    this.fileTable = new Tree(files, FILE_TABLE_FOLDER, { ...tableTreeCodec(options.manifest ?? null, 'fileEntry'), name: 'files:b/f', known: known(FILE_TABLE_FOLDER) });
    this.locations = new Tree(files, LOCATION_FOLDER, { ...tableTreeCodec(options.manifest ?? null, 'chunkLocation'), name: 'chunks:b/l', known: known(LOCATION_FOLDER) });
    this.entries = new LruCache(1024);
    this.locationCache = new LruCache(4096);
    this.chunks = new ChunkCache(options.chunkCacheBytes ?? DEFAULT_CHUNK_CACHE_BYTES);
    this.maxInMemoryBytes = options.maxInMemoryBytes ?? DEFAULT_MAX_IN_MEMORY_BYTES;
    this.existsPromise = null;
    /** What the reads cost, beside files.io: chunks loaded (cache misses), and the bytes those decoded to. */
    this.stats = { chunkLoads: 0, chunkBytes: 0, chunkHits: 0 };
  }

  /** Whether the store has a file system at all: its file table has a root page. One probe, shared and kept. */
  exists(options) {
    const signal = signalOf(options);
    this.existsPromise ??= this.fileTable.root().then((root) => !!root, (e) => { this.existsPromise = null; throw e; });
    return untilAborted(this.existsPromise, signal);
  }

  /**
   * The file at exactly `path`, or null.
   * @param {string} path @param {{signal?: AbortSignal}|AbortSignal} [options]
   * @returns {Promise<FileEntry|null>}
   */
  async entry(path, options) {
    const signal = signalOf(options);
    const key = String(path ?? '');
    if (!key) return null;
    const cached = this.entries.get(key);
    if (cached !== undefined) return cached;
    const value = await this.fileTable.get(key, { signal });
    const entry = value === undefined || value === null ? null : fileEntryOf(key, value);
    this.entries.set(key, entry);
    return entry;
  }

  /** Chunk `hash`'s location, or null when the tree has none. */
  async location(hash, options) {
    const signal = signalOf(options);
    const cached = this.locationCache.get(hash);
    if (cached !== undefined) return cached;
    const value = await this.locations.get(hash, { signal });
    const location = value === undefined || value === null ? null : chunkLocationOf(value);
    this.locationCache.set(hash, location);
    return location;
  }

  /**
   * Chunk `hash`'s bytes (a data chunk's content, or a node's child hashes), checked against its location's length. Cached by bytes; concurrent
   * readers share one load.
   * @returns {Promise<Uint8Array>}
   */
  async chunk(hash, options) {
    const signal = signalOf(options);
    throwIfAborted(signal);
    const held = this.chunks.get(hash);
    if (held) { ++this.stats.chunkHits; return held; }
    let loading = this.chunks.loading.get(hash);
    if (!loading) {
      // The load is not tied to one caller's signal: another may share it. It is bounded by the store's own reads.
      loading = this.#load(hash).finally(() => { this.chunks.loading.delete(hash); });
      loading.catch(() => {});
      this.chunks.loading.set(hash, loading);
    }
    return untilAborted(loading, signal);
  }

  async #load(hash) {
    const location = await this.location(hash);
    if (!location || location.state === 'deleted') throw new ChunkNotFoundError(`chunk ${hash} is not stored`);
    let stored, encoding;
    if (location.pack === null) {
      const object = await this.#object(soloPath(hash, location.generation));
      if (!object || object.length < 1) throw new ChunkNotFoundError(`chunk ${hash}'s object (generation ${location.generation}) is gone`);
      encoding = object[0];
      stored = object.subarray(1);
    } else {
      stored = await this.#packWindow(location.pack, location.offset, location.storedLength);
      if (!stored) throw new ChunkNotFoundError(`chunk ${hash}'s pack ${location.pack} is gone`);
      encoding = location.encoding;
    }
    const bytes = await decodeChunk(stored, encoding, location.length);
    ++this.stats.chunkLoads;
    this.stats.chunkBytes += bytes.length;
    this.chunks.set(hash, bytes);
    return bytes;
  }

  // A whole object (a solo chunk): one GET, or one file read from a local folder. Never kept by the object cache: the chunk cache keeps the decoded bytes.
  async #object(path) {
    if (this.files.source) {
      const file = await this.#localFile(path);
      if (!file) return null;
      ++this.files.io.fileReads;
      log(this.files, path);
      const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
      this.files.io.bytes += bytes.length;
      return bytes;
    }
    // Written once, with no type: on local disk always the file `{leaf}ꔯ1`, never a version folder (no MIME candidates to probe).
    return this.files.get(path, { retain: false, mimeCandidates: [] });
  }

  // A local folder's object as a File (or its bytes, from a source that hands out no File): its version-1 file first (a chunk object or a pack is
  // written once, so it is always there), else located by listing its folder.
  async #localFile(path) {
    const source = this.files.source;
    const segments = splitPath(path).map((s) => percentEncodeSegment(s));
    const leaf = segments.pop();
    const direct = [...segments, versionName(leaf, 1)];
    const read = (found) => (typeof source.file === 'function' ? source.file(found) : source.read(found));
    const first = await read(direct).catch((e) => { if (isAbortError(e)) throw e; return null; });
    if (first) return first;
    const found = await this.files.locate(path);
    return found ? read(found.segments) : null;
  }

  // `length` stored bytes at `offset` in pack `pack`: a ranged GET, or a slice of the local File.
  async #packWindow(pack, offset, length) {
    const path = packPath(pack);
    if (length === 0) return new Uint8Array(0);
    if (this.files.source) {
      const file = await this.#localFile(path);
      if (!file) return null;
      ++this.files.io.fileReads;
      log(this.files, `${path} [${offset}+${length}]`);
      const bytes = file instanceof Uint8Array ? file.subarray(offset, offset + length) : new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      if (bytes.length !== length) throw new FormatError(`pack ${pack} ends before its entry at ${offset} (+${length})`);
      this.files.io.bytes += bytes.length;
      return bytes;
    }
    await this.files.ready();
    // A pack is written once, with no type: on local disk (ldafs) it is the file `{pack}ꔯ1`.
    const segments = this.files.keySegments(path);
    if (this.files.layout === 'ldafs') segments.push(versionName(segments.pop(), 1));
    return fetchRange(this.files, this.files.physicalUrl(segments), path, offset, length);
  }

  /** The tree walk to data chunk `index` of a tree reference: its hash. Bounded by the reference's height (≤ MAXIMUM_HEIGHT). */
  async #dataHash(reference, index, signal) {
    const fanOut = reference.chunkBytes / HASH_BYTES;
    let hash = reference.hash;
    for (let level = reference.height; level >= 1; --level) {
      const node = await this.chunk(hash, { signal });
      const slot = slotAt(index, level, fanOut);
      if ((slot + 1) * HASH_BYTES > node.length) throw new FormatError(`a tree node holds ${node.length / HASH_BYTES} children; chunk ${index} needs slot ${slot} at level ${level}`);
      hash = hashHex(node, slot * HASH_BYTES);
    }
    return hash;
  }

  /**
   * The chunks a window of `entry` covers, in order: `{ start, length, hash | inline }`, `start` being where the chunk's bytes begin in the content.
   * @returns {Array<{start: number, length: number, index?: number, tail?: boolean, inline?: Uint8Array}>}
   */
  #spans(entry, offset, end) {
    const r = entry.reference;
    if (end <= offset) return [];
    if (r.kind === 'tiny') return [{ start: 0, length: r.length, inline: r.inline }];
    if (r.kind === 'chunk') return [{ start: 0, length: r.length, hash: r.hash }];
    const p = r.chunkBytes;
    const full = Math.floor(r.length / p);
    const treeBytes = full * p;
    const spans = [];
    const lastIndex = Math.min(full, Math.ceil(end / p)) - 1;
    for (let i = Math.floor(offset / p); i <= lastIndex; ++i) spans.push({ start: i * p, length: p, index: i });
    if (end > treeBytes && r.tailKind !== 'none') {
      spans.push(r.tailKind === 'inline'
        ? { start: treeBytes, length: r.length - treeBytes, inline: r.inline }
        : { start: treeBytes, length: r.length - treeBytes, hash: r.tailHash, tail: true });
    }
    return spans;
  }

  async #spanBytes(entry, span, signal) {
    if (span.inline) return span.inline;
    const hash = span.hash ?? await this.#dataHash(entry.reference, span.index, signal);
    const bytes = await this.chunk(hash, { signal });
    if (bytes.length !== span.length) throw new FormatError(`${entry.path}: the chunk at ${span.start} holds ${bytes.length} bytes where ${span.length} belong`);
    return bytes;
  }

  /**
   * The bytes [offset, offset + length) of `entry`'s content, clamped to its length.
   * @param {FileEntry} entry @param {{offset?: number, length?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<Uint8Array>}
   */
  async read(entry, options = {}) {
    const signal = signalOf(options);
    const { offset, end } = clampWindow(entry, options);
    const out = new Uint8Array(end - offset);
    const spans = this.#spans(entry, offset, end);
    let next = 0;
    const worker = async () => {
      // Bounded: each pass takes one span of the window's (finite) list.
      while (next < spans.length) {
        const span = spans[next++];
        const bytes = await this.#spanBytes(entry, span, signal);
        const from = Math.max(offset, span.start), to = Math.min(end, span.start + span.length);
        out.set(bytes.subarray(from - span.start, to - span.start), from - offset);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CHUNK_LOADS, spans.length) }, worker));
    return out;
  }

  /**
   * The same window, one piece per chunk, in order (a stream's source): the next chunks load while the caller consumes, at most MAX_CHUNK_LOADS ahead.
   * @returns {AsyncGenerator<Uint8Array>}
   */
  async *pieces(entry, options = {}) {
    const signal = signalOf(options);
    const { offset, end } = clampWindow(entry, options);
    const spans = this.#spans(entry, offset, end);
    const ahead = [];
    let next = 0;
    const fill = () => { while (ahead.length < MAX_CHUNK_LOADS && next < spans.length) { const p = this.#spanBytes(entry, spans[next++], signal); p.catch(() => {}); ahead.push(p); } };
    // Bounded: one yield per span of a finite list.
    for (let i = 0; i < spans.length; ++i) {
      fill();
      const bytes = await ahead.shift();
      throwIfAborted(signal);
      const span = spans[i];
      const from = Math.max(offset, span.start), to = Math.min(end, span.start + span.length);
      yield bytes.subarray(from - span.start, to - span.start);
    }
  }

  /** A ReadableStream of the window (pulled a chunk at a time; cancelling it stops the reads). */
  stream(entry, options = {}) {
    const controller = new AbortController();
    const outer = signalOf(options);
    const onAbort = () => controller.abort(outer.reason);
    outer?.addEventListener?.('abort', onAbort, { once: true });
    const iterator = this.pieces(entry, { ...options, signal: controller.signal });
    return new ReadableStream({
      async pull(c) {
        try {
          const { value, done } = await iterator.next();
          if (done) { outer?.removeEventListener?.('abort', onAbort); c.close(); return; }
          c.enqueue(value);
        } catch (e) { outer?.removeEventListener?.('abort', onAbort); c.error(e); }
      },
      cancel(reason) { outer?.removeEventListener?.('abort', onAbort); controller.abort(reason); iterator.return?.().catch?.(() => {}); },
    });
  }

  /** A sequential, byte-bounded reader over `entry` (read(n) / done / total / close: src/session/content.js). */
  reader(entry, options) { return new FileContentReader(this, entry, signalOf(options)); }

  /**
   * What a Blob of `entry`'s whole content is made of: from a local folder a SLICE of the solo or pack File for each chunk stored as it is (nothing is
   * read until the Blob is), the inflated bytes of each deflated one; over HTTP the bytes. Null when that would hold more than `maxInMemoryBytes` in
   * memory (the caller reads the content through `read` / `stream` instead).
   * @returns {Promise<Array<Blob|Uint8Array>|null>}
   */
  async parts(entry, options = {}) {
    const signal = signalOf(options);
    const max = options.maxInMemoryBytes ?? this.maxInMemoryBytes;
    const spans = this.#spans(entry, 0, entry.length);
    const local = !!this.files.source && typeof this.files.source.file === 'function';
    if (!local) return entry.length > max ? null : [await this.read(entry, { signal })];
    const parts = [];
    let inMemory = 0;
    // Bounded: one part per span of a finite list.
    for (const span of spans) {
      throwIfAborted(signal);
      if (span.inline) { parts.push(span.inline); inMemory += span.length; continue; }
      const hash = span.hash ?? await this.#dataHash(entry.reference, span.index, signal);
      const slice = await this.#storedSlice(hash, span.length, signal);
      if (slice) { parts.push(slice); continue; }
      if ((inMemory += span.length) > max) return null;
      parts.push(await this.#spanBytes(entry, { ...span, hash }, signal));
    }
    return parts;
  }

  // A chunk stored as it is in a local folder, as a slice of its File (nothing read); null for a deflated one (its bytes must be inflated).
  async #storedSlice(hash, length, signal) {
    const location = await this.location(hash, { signal });
    if (!location || location.state === 'deleted') throw new ChunkNotFoundError(`chunk ${hash} is not stored`);
    if (location.length !== length) throw new FormatError(`chunk ${hash} holds ${location.length} bytes where ${length} belong`);
    if (location.pack === null) {
      const file = await this.#localFile(soloPath(hash, location.generation));
      if (!file || file instanceof Uint8Array) return null;
      if (file.size < 1) throw new ChunkNotFoundError(`chunk ${hash}'s object is empty`);
      const encoding = new Uint8Array(await file.slice(0, 1).arrayBuffer())[0];
      if (encoding !== CHUNK_ENCODING.stored) return null;
      if (file.size - 1 !== length) throw new FormatError(`a stored chunk holds ${file.size - 1} bytes where ${length} were expected`);
      return file.slice(1, 1 + length);
    }
    if (location.encoding !== CHUNK_ENCODING.stored) return null;
    if (location.storedLength !== length) throw new FormatError(`a stored chunk holds ${location.storedLength} bytes where ${length} were expected`);
    const file = await this.#localFile(packPath(location.pack));
    if (!file || file instanceof Uint8Array) return null;
    if (location.offset + length > file.size) throw new FormatError(`pack ${location.pack} ends before its entry at ${location.offset}`);
    return file.slice(location.offset, location.offset + length);
  }

  /** Forgets every cached entry, location and chunk. */
  clear() { this.entries.clear(); this.locationCache.clear(); this.chunks.clear(); }
}

/**
 * A byte-bounded SEQUENTIAL reader over one file (the shape the file viewers read through, src/session/content.js): `read(n)` → the next up to n bytes,
 * or null at the end; `done`; `total`; `close()`. Each read reads only the chunks its bytes are in.
 */
export class FileContentReader {
  constructor(fs, entry, signal) {
    this.fs = fs;
    this.entry = entry;
    this.total = entry.length;
    this.offset = 0;
    this.signal = signal;
    this.done = this.total === 0;
    this.origin = 'blob';
  }

  async read(n) {
    if (this.done) return null;
    const bytes = await this.fs.read(this.entry, { offset: this.offset, length: Math.max(0, Math.min(n, this.total - this.offset)), signal: this.signal });
    this.offset += bytes.length;
    if (bytes.length === 0 || this.offset >= this.total) this.done = true;
    return bytes;
  }

  close() { this.done = true; }
}

function clampWindow(entry, options) {
  const total = entry.length;
  const offset = Math.max(0, Math.min(total, Math.floor(options.offset ?? 0)));
  const length = Math.max(0, Math.min(total - offset, Math.floor(options.length ?? total - offset)));
  return { offset, end: offset + length };
}

function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

function log(files, path) {
  if (files.requestLog.length < files.maxRequestLog) files.requestLog.push(path);
}

/**
 * Bytes [offset, offset + length) of the object at `url`: one GET with `Range` (a 206 is the window; a server that ignores Range answers 200, which
 * is streamed and cancelled once the window is in hand), retried at most MAX_RETRIES times, backed off, on a network error or a 5xx. Null on a 404
 * (or a 403 where the store counts it as absent).
 */
export async function fetchRange(files, url, logPath, offset, length, signal) {
  for (let attempt = 0; ; ++attempt) {
    throwIfAborted(signal);
    try {
      ++files.io.requests;
      log(files, `${logPath} [bytes=${offset}-${offset + length - 1}]`);
      const response = await files.fetchImpl(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, ...(signal ? { signal } : {}) });
      if (response.status === 404 || (response.status === 403 && files.forbiddenIsAbsent)) {
        ++files.io.notFound;
        response.body?.cancel?.().catch?.(() => {});
        return null;
      }
      if (!response.ok) {
        response.body?.cancel?.().catch?.(() => {});
        throw Object.assign(new Error(`${logPath}: HTTP ${response.status}`), { status: response.status });
      }
      if (response.status === 206) {
        const range = /bytes\s+(\d+)-(\d+)\//i.exec(response.headers?.get?.('Content-Range') ?? '');
        if (range && Number(range[1]) !== offset) throw new FormatError(`${logPath}: asked for bytes from ${offset}, answered from ${range[1]}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        files.io.bytes += bytes.length;
        if (bytes.length < length) throw new FormatError(`${logPath}: ends before byte ${offset + length}`);
        return bytes.length === length ? bytes : bytes.subarray(0, length);
      }
      return await takeWindow(response, offset, length, files, logPath, signal);
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw abortError(signal);
      const retriable = !(e instanceof FormatError) && (e.status === undefined || e.status >= 500);
      if (!retriable || attempt >= MAX_RETRIES) throw e;
      ++files.io.retries;
      await delay(RETRY_BASE_MS * 2 ** attempt, signal);
    }
  }
}

// A 200 (the whole object): its bytes [offset, offset + length), read forward and cancelled once they have arrived.
async function takeWindow(response, offset, length, files, logPath, signal) {
  if (!response.body?.getReader) {
    const all = new Uint8Array(await response.arrayBuffer());
    files.io.bytes += all.length;
    if (all.length < offset + length) throw new FormatError(`${logPath}: ends before byte ${offset + length}`);
    return all.slice(offset, offset + length);
  }
  const reader = response.body.getReader();
  const out = new Uint8Array(length);
  const end = offset + length;
  let at = 0, filled = 0, done = false;
  try {
    // Bounded: each piece is non-empty or ends the stream; the loop leaves once the window is full.
    while (filled < length) {
      throwIfAborted(signal);
      const piece = await reader.read();
      if (piece.done) { done = true; break; }
      const value = piece.value;
      const from = at, to = at + value.length;
      at = to;
      files.io.bytes += value.length;
      if (to <= offset) continue;
      const s = Math.max(offset, from) - from, e = Math.min(end, to) - from;
      out.set(value.subarray(s, e), filled);
      filled += e - s;
    }
  } finally {
    if (!done) reader.cancel().catch(() => {});
  }
  if (filled < length) throw new FormatError(`${logPath}: ends before byte ${end}`);
  return out;
}

/**
 * @typedef {object} FileEntry
 * @property {string} path            the file's full path in the database's file system
 * @property {string} name            its last segment
 * @property {number|string} version  the entry's version (a long: the long rule, src/store/README.md)
 * @property {number} length
 * @property {string|null} contentType     as written (parameters kept), or null
 * @property {string} mediaType       its bare type/subtype, application/octet-stream when none
 * @property {string|null} contentEncoding as written (`Content-Encoding`), or null
 * @property {string|null} createdUtc
 * @property {string|null} modifiedUtc
 * @property {object} reference       the decoded BlobReference (blobref.js)
 */
