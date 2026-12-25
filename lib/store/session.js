/**
 * <pitch>
 * THE SESSION that reads in the browser: `StoreSession` over a AtomicFileDatabase store's own files (client-centric and mixed-mode).
 * `openBackend(url)` opens the store whose `database.json.gz` is at `url`. The class carries its own 5P below; the map that follows is its Plan in
 * detail.
 * </pitch>
 */
// StoreSession is for the corpus record type `document` (AtomicFileDatabase/FileCorpus/FsEntry.cs), stored as the table `f`
// (FileCorpusLayout.EntryTypeName) and ported from the explorer's own read paths:
//   record(id)                  the Record family, merged across layers (the row, an FsEntry)
//   findIds / enumerateTerms    the Index family: RecordIndexProjector.TermKey (shortcut number + data suffix + SOH + SortableStringValue,
//                               bounded by IndexTermLimits.Bound) + PostingSegments (term + NUL + bucket): a term is every key in
//                               [term NUL, term SOH), coalesced; counts come from the runs (RecordTermIndexer.EnumerateTermRangesAsync)
//   postings / findPhrase /     the frequency and phrase indexes (format 2, `keepsFrequencies` / `keepsPositions`): a term's postings with their
//   indexedRecordCount          frequencies and positions, merged across layers by the merge rule (postingset.js; RecordCollection.PostingsAsync), a
//                               phrase decided by positions (FindPhraseAsync), a proximity by them too (findNear), and the records holding a `~rev`
//                               term (CountIndexedAsync)
//   fieldLengths                a record's length per positioned field, from its `~dl` term (DocumentLength; FieldLengthsAsync): BM25's divisor
//   termsLike / expandStem      a wildcard read's matching TERMS, and a word's forms read through it (2026-11-02, stemming:
//                               RecordCollection.ExpandStemAsync, src/session/query/stems.js)
//   termStream / likeStream /   the evaluator's reads in bounded memory (2026-11-03; src/session/query/streams.js): a term's postings segment by
//   universeStream / lengthsOf  segment from the bucket asked for, a wildcard as a bitmap filled a window of ids at a time from its terms' segments in
//                               that window, a scope's every id, and BM25's lengths a window at a time
//   keptTextIndexes /           the optional text indexes as tables, for the Tables view (2026-10-24): the wildcard family's rotations field by field
//   enumerateRotations /        (EnumerateWildcardRotationsAsync: one seek per field, a fragment one more), and every posting of a field's terms with
//   enumeratePostings           its frequency and positions (EnumerateTermPostingsAsync), streamed
//   reading order              DocumentReel + DocumentCursor: documents by their FILE tumbler, pieces depth-first through the SectionId tree
//                               (DocumentToc.ReadSectionCoreAsync: FindAsync(SectionId, id), pieces only, sorted by tumbler ordinal)
//   outline                     the same walk over headings only, never descending past the level asked for (DocumentOutline's answer, read
//                               lazily in reading order instead of collected per Level term and sorted); a step passes over the lines below
//                               that level within a section it already holds, so a flat document's paragraphs cost no steps (#isOutlineLine)
//   levels                      stored levels count UP from the leaf (CorpusProfile.StoredLevel), and are given AS STORED everywhere: Entry.level,
//                               the outline's levels, `Level` and `Headings.N` (2026-11-19, James: levels count up from the bottom, so collections
//                               nest inside another and join by its headings; never renumbered from a document's top). A heading's NESTING DEPTH
//                               (what an address counts) is outermost − stored + 1, the outermost being the largest stored heading level among the
//                               document's top-level pieces (DocumentToc.TopLevelAsync), or for a PART of a document set (FileName `…-L<nn>`) the
//                               largest heading level in the whole store — a part need not contain its set's outer levels
//   address                     the display address (`1.2.1`) is not stored (a tumbler states order only — FsPath.Leaf); it is DERIVED from the
//                               section tree by the address rule of DocumentOrder.Assign, which stored tumblers do not carry: a heading has as many segments as its nesting depth, body one more than its section,
//                               a skipped level padded with 1, a part seeded with its file name's address — see `addressOf`
//   name                        the source root folder's leaf (the FsEntry with ParentFolderId −1, whose FileName is the scan root's absolute
//                               path — what FsPath prefixes every path with), else the URL's last segment
//   sourceRoot, documentPath    that FileName itself (the absolute folder the corpus was synced FROM — a store without blobs holds no copy of
//                               its pictures, so for it they are there) and a document's path under it (FsPath minus that base): what pictures resolve against
//   files' copies               a file's OWN bytes, copied into the database's file system at sync (FsEntry.Blob is the copy's PATH there -> the
//                               file table `b/f/` -> its blob reference -> the chunks a window covers, src/store/filesystem.js): blob(path) /
//                               blobUrl / blobSource / blobRead(path, {offset, length}) / blobStream / blobFile / blobReader, and entryAtPath(path) -
//                               the reverse FsPath walk a picture link resolves by (see `entryAtPath`)
//   position                   see `position` below: rank of the id among its document's pieces (an estimate, exact for an ingest that
//                               allocated ids in reading order, which a sync does)
//   location / sideObject /     (2026-12-23, the Database info page) where the store was opened from (a local folder by its name only); an explorer
//   census                      setting beside the data (`explorer/{name}`, the console explorer's side objects: `about.json`, the store's title and
//                               description), one bounded read; and one listing of the whole store (census.js), only when asked

import { listTimeSeries, sampleExtent } from './timeseries.js';
import { readStatistic, readStatisticViews } from '../session/statistics.js';
import { Store, LAYOUT, StoreRefusedError, mergeNewestFirst, mergePostingsNewestFirst, unionRuns, appendRuns, subtractRuns, storeCodecs, loadSchemaCatalog, useCatalog, hasWildcardIndex, postingDataKept, mergedGet, mergedRange } from './layers.js';
import { lowerTerms, RunsAccumulator, POSSIBLE, tryUnrotate } from './wildcard.js';
import { StoreTables, sphereOfTree } from './tables.js';
import { WildcardPattern } from '../shared/wildcard.js';
import { StoreFiles } from './files.js';
import { segmentOfString, segmentOfInteger, compareKeys, READ_DEPTH } from './taco.js';
import * as compact from './compactnumber.js';
import { IndexSortable, dateToTicks, decodeTermValue } from './sortable.js';
import { countRuns, expandIds } from './codec/indexset.js';
import { percentEncodeSegment } from './files.js';
import { LruCache, signalOf, throwIfAborted } from './files.js';
import { openContent as openContentOf } from '../session/content.js';
import { answerQuery, statisticsOf } from '../session/query/query.js';
import { expandStemIn, detectStemmingLanguagesIn } from '../session/query/stems.js';
import { STEMMING_LANGUAGES_TYPE, storedSpelling, storedLanguagesOf, newestFor } from './stemming.js';
import { intersectStream } from '../session/rids.js';
import { RunsStream, SegmentStream, PagedStream, BitmapStream, DiffStream, OrStream, EmptyStream, iterateStream } from '../session/query/streams.js';
import { keyForBucket, bucketOf } from './codec/postings.js';
import { withinRange, listsWithinRange } from '../shared/proximity.js';
import { parsePartName } from '../shared/partgrammar.js';
import { MAX_TUMBLER_DEPTH } from '../shared/tumbler.js';
import { yieldIfDue } from '../shared/yielding.js';
import { STORE_FIELDS as FS_ENTRY_FIELDS, STORE_PROPERTIES as FS_ENTRY_INDEXED_PROPERTIES, ENTRY_TYPE, canonicalPath, fieldOrder, compareFieldPaths } from '../session/fields.js';
import { wordPositions, phraseTest, nearTest } from '../shared/positions.js';
import { FileSystemReader, safeMediaType } from './filesystem.js';
import { takeCensus } from './census.js';

/** The folder of the store's root the explorer's settings live in (the console explorer's side-object prefix, beside `explorer/schema.json`). */
export const SIDE_OBJECT_FOLDER = 'explorer';
/** The largest setting read; a larger one reads as absent (StoreAbout.MaxStoredBytes). */
export const SIDE_OBJECT_BYTES = 1024 * 1024;
/** The types a setting may be stored under on local disk, tried in order where only a probe can tell (its extension's own type needs no probe). */
const SIDE_OBJECT_TYPES = Object.freeze(['text/plain', 'application/octet-stream']);

/** `explorer/{name}`, refusing a name that is not one path segment (the console explorer's SidePath rule). */
export function sideObjectPath(name) {
  const text = String(name ?? '');
  if (!text.trim() || text.includes('/') || text.includes('\\') || text.includes('..')) throw new RangeError(`a side object name is one path segment; '${text}' is not`);
  return `${SIDE_OBJECT_FOLDER}/${text}`;
}

/** A GUID in any usual spelling as its "N" form (32 lowercase hex), or null: how a guid term is written (IndexSortable.Encode(Guid)). */
export function guidN(value) {
  if (value === null || value === undefined) return null;
  const hex = String(value).trim().replace(/[{}()-]/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

/** Inclusive runs in any order as one ascending list, overlapping and touching runs joined. */
function coalesceRuns(runs) {
  runs.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of runs) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) { if (e > last[1]) last[1] = e; } else out.push([s, e]);
  }
  return out;
}

/** Runs in both a and b (ascending, inclusive runs). */
function intersectRuns(a, b) {
  if (!a?.length || !b?.length) return [];
  return subtractRuns(a, subtractRuns(a, b));
}

export { StoreRefusedError };

// The id-set class comes from src/session/, served at /session/ — the very module the display imports, so one RidList class, whose instances
// the evaluator's `instanceof` recognises. A caller may still hand it in (`options.core: { RidList }`, as src/session/session.js `openSession` does).
async function coreOf(options) {
  if (options?.core?.RidList) return options.core;
  const { RidList } = await import('../session/rids.js');
  return { RidList };
}

/** A file record's level (FsEntry.DocumentLevel) and body text's (FsEntry.BodyLevel) — the same values as src/session/session.js. */
export const DOCUMENT_LEVEL = 2147483647;
export const BODY_LEVEL = 0;

/**
 * An LRU bounded by count AND by a total weight (`weigh(value)`): a section's lines or a section's address map can be one entry or 100,000,
 * so a count alone does not bound what the cache holds.
 */
class WeightedLru {
  constructor(max, maxWeight, weigh) { this.max = max; this.maxWeight = maxWeight; this.weigh = weigh; this.map = new Map(); this.weight = 0; }
  get size() { return this.map.size; }
  get(key) {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key); this.map.set(key, e);
    return e.value;
  }
  set(key, value) {
    const old = this.map.get(key);
    if (old) { this.map.delete(key); this.weight -= old.w; }
    const w = Math.max(1, this.weigh(value));
    if (w > this.maxWeight) return;   // larger than the whole bound: used by the caller, not kept
    this.map.set(key, { value, w });
    this.weight += w;
    for (const [k, e] of this.map) {
      if (this.map.size <= this.max && this.weight <= this.maxWeight) break;
      this.map.delete(k); this.weight -= e.w;
    }
  }
  clear() { this.map.clear(); this.weight = 0; }
}

/** A map entry by key, ignoring case when the exact key is absent (a stored map's keys keep their writer's casing). */
function memberIgnoringCaseOf(map, key) {
  const lower = String(key).toLowerCase();
  for (const k of Object.keys(map)) if (k.toLowerCase() === lower) return map[k];
  return undefined;
}

// The documented field rules (FsEntry's [Indexed] declarations, CorpusFields.CanonicalPath) are the explorer's, in src/session/fields.js; this engine reads
// them from there, and this module goes on exporting them for its callers.
export { canonicalPath, FS_ENTRY_FIELDS, ENTRY_TYPE };

/** First index whose value >= x in an ascending array. */
function lowerBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (a[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

// What the interface's base class gives every backend (src/session/session.js Session); these classes implement it without extending it.
const SessionDefaults = {
  async countIds(field, term, options) { return (await this.findIds(field, term, options)).size; },
  field(path) { const p = this.canonicalPath(path); return this.fields().find((f) => f.path === p); },
  isWordField(path) { return this.field(path)?.kind === 'word'; },
  hasField(path) { return this.field(path) !== undefined; },
  // Evaluated and ranked here, in the browser, over this session's own reads (src/session/query/query.js).
  async query(query, options) { return answerQuery(this, query, options); },
  // (2026-11-12, §11) What a ranked query's scores divide by here, read over this session's own reads (src/session/query/query.js statisticsOf).
  async statistics(query, options) { return statisticsOf(this, query, options); },
  // A word's forms (2026-11-02, stemming): read here over this session's `termsLike` and `countIds` (src/session/query/stems.js).
  async expandStem(field, word, language, options) { return expandStemIn(this, field, word, language, options); },
  // The language(s) a field's words are written in (2026-11-03, `auto` stemming): read here over this session's own members, once per field.
  async detectStemmingLanguages(field, options) { return detectStemmingLanguagesIn(this, field, options); },
  // A term's ids within a type scope (`{ schemaType }`: the type's files and their pieces), as a query's scope restricts a leaf: the term's ids ∩ the
  // scope's universe, which is paged only where those ids fall. Ascending.
  async findIdsOfType(field, term, typeScope, options) {
    const found = await this.findIds(field, term, options);
    const ids = Array.isArray(found) ? found : found?.ids ?? [];
    return intersectStream(ids, this.allIds(typeScope, options), { signal: signalOf(options) });
  },
};

/** FileCorpusLayout.EntryTypeName: the table document records are stored as. */
export const ENTRY_TABLE = 'f';
/** RecordIndexProjector.TermSeparator. */
export const TERM_SEPARATOR = '\u0001';
/** PostingSegments.Separator. */
export const POSTING_SEPARATOR = '\u0000';
/** TermRevision.PropertyPath: the property every indexed record holds exactly one term of (what CountIndexedAsync counts). */
export const REVISION_PROPERTY_PATH = '~rev';
// (2026-11-11) The document-length rules live in doclength.js, which the tables read too (an import of this module from tables.js would be a cycle).
export { DOCUMENT_LENGTH_PROPERTY_PATH, DOCUMENT_LENGTH_SEPARATOR, lengthBucket, lengthLowerBound, MAX_LENGTH_BUCKET } from './doclength.js';
import { DOCUMENT_LENGTH_PROPERTY_PATH, DOCUMENT_LENGTH_SEPARATOR, lengthBucket, lengthLowerBound, MAX_LENGTH_BUCKET } from './doclength.js';
/**
 * IndexTermLimits: a term key's encoded budget before the posting suffix, which reserves the suffix's most ENCODED BYTES (PostingSegments.MaxSuffixEncodedBytes:
 * six for the NUL separator, three for each further character) — 229 − (6 + 3 × SortableCompactNumber.MaxEncodedLength) = 190.
 */
export const MAX_ENCODED_TERM_PORTION_BYTES = 229 - (6 + 3 * compact.MAX_ENCODED_LENGTH);
const TRUNCATION_MARKER = '~';
const HASH_HEX_DIGITS = 12;

const MAX_EXPAND_IDS = 5_000_000;       // findIds refuses to materialise more than this (a corpus-wide word; NOT is a complement, not a list)
const MAX_SECTION_CHILDREN = 100_000;   // DocumentSplitter caps a document at 100,000 pieces
const MAX_DEPTH = 64;                   // DocumentCursor.MaxDepth / the SectionId chain bound
const MAX_DOCUMENTS = 65_536;           // DocumentReel's discovery bound
const MAX_TERMS_SCAN = 1_000_000;       // enumerateTerms keys examined per call at most
const MAX_FIELD_SCAN = 64_000_000;      // a whole-field walk (documents(): Tumbler; recordTotal(): ParentFolderId): index keys examined at most
const RECORD_CONCURRENCY = 8;           // records(): records read at once
const WINDOW_CAP = 1000;
const OUTLINE_CAP = 10_000;
const MAX_FIELD_PORTIONS = 512;
const MAX_ROTATION_FIELDS = 1 << 16;    // enumerateRotations: fields visited at most (RecordCollection.MaxWildcardFields), far above any type's field count
const MAX_CACHED_LINES = 200_000;       // section lines (and placed addresses) the session keeps, across every cached section
const MAX_PATH_SEGMENTS = 64;           // entryAtPath: a corpus path deeper than FsPath.MaxAncestorWalk resolves to nothing
const MAX_FOLDED_CHILDREN = 20_000;     // entryAtPath's case-insensitive fallback reads a folder's children only when it has at most this many
const BLOB_OBJECT_URLS = 64;            // blobUrl on a local folder: object URLs kept (each a Blob of File slices, or one file's inflated bytes)
const ANY_TERM_MERGE = 16;              // anyTermStream: terms merged as open streams at most; past it, a window's bitmap
/** blobSource over HTTP: a file at most this long is handed over as its bytes (a picture); a longer one as a stream to read (media, through a service worker). */
export const HTTP_FILE_BYTES = 16 * 1024 * 1024;


/**
 * The kind of text each document string property is to the engine's positioned walk (shared/positions.js TEXT_KINDS), from the same [Indexed]
 * declarations: `SearchText` is `[Indexed(TextIndexOptions.Words)]`; a string with no attribute is indexed whole. What a phrase is numbered by where
 * the store keeps no phrase index. The maps (`Json`, `Headings`: lists of whole values under `<path>.<key>`) are not here: a phrase never targets a
 * whole-value field (the parser keeps a quoted term on one exact).
 */
export const FS_ENTRY_TEXT_KINDS = Object.freeze({
  SearchText: 'words', FileName: 'whole', Extension: 'whole', SchemaType: 'whole', Tumbler: 'whole', Reference: 'whole', Anchor: 'whole',
});

// A positioned test (shared/positions.js phraseTest / nearTest) over an document record's positions for its words in `field`, as the engine's walk
// numbers them: what a store decides a phrase's or a proximity's candidate by where it keeps no positions.
/**
 * NearSlotMatcher.MatchAsync: the `candidates` the slots' POSTINGS put within `range` (each slot a position of its own, in order when `ordered`), and
 * apart from them the ones the postings cannot decide — a record holding a term only POSSIBLY filling its slot (truncated), or whose posting of a
 * slot's term carries no positions. A slot's positions in a record are the union of its terms' there. Only the candidates' positions are held.
 * @param {number} slotCount @param {number[]} candidates @param {number} range @param {boolean} ordered
 * @param {(slot: number) => AsyncIterable<{ key: string, possible: boolean }>} termsOf  slot k's terms
 * @param {(key: string) => AsyncIterable<{ ids: number[], positions: number[][]|null }>} postingsOf  a term's postings (`postings`' form)
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ matched: number[], undecided: number[] }>}
 */
export async function matchNearSlots(slotCount, candidates, range, ordered, termsOf, postingsOf, signal) {
  const matched = [];
  const undecided = new Set();
  if (slotCount === 0 || !(range >= slotCount) || candidates.length === 0) return { matched, undecided: [] };
  const wanted = new Set(candidates);
  const slots = [];
  for (let s = 0; s < slotCount; ++s) {
    const held = new Map();   // id → positions of this slot's terms
    for await (const { key, possible } of termsOf(s)) {
      for await (const { ids, positions } of postingsOf(key)) {
        throwIfAborted(signal);
        for (let i = 0; i < ids.length; ++i) {
          if (!wanted.has(ids[i])) continue;
          if (possible || !positions) { undecided.add(ids[i]); continue; }
          let list = held.get(ids[i]);
          if (!list) held.set(ids[i], list = []);
          for (const p of positions[i]) list.push(p);
        }
      }
    }
    slots.push(held);
  }
  for (const id of candidates) {
    if (undecided.has(id)) continue;
    // Several terms of one slot interleave, so their positions are put back in order; a word stands at one position, so they never repeat.
    const lists = slots.map((held) => held.get(id)?.sort((a, b) => a - b) ?? null);
    if (lists.every((l) => l !== null) && listsWithinRange(lists, range, ordered)) matched.push(id);
  }
  return { matched: matched.sort((a, b) => a - b), undecided: [...undecided].sort((a, b) => a - b) };
}

function entryHolds(entry, field, positioned) {
  if (!entry?.raw) return false;
  return positioned.holds(wordPositions(entry.raw, FS_ENTRY_TEXT_KINDS, field, positioned.words, positioned.like));
}

// ------------------------------------------------------------------------------------------------------------------ opening

/**
 * Opens the AtomicFileDatabase store whose `<url>database.json.gz` exists; refused (`NOT_A_STORE`) where there is none.
 * @param {string} url  ignored for `options.source` (a local folder), whose own `url` names it
 * @param {object} [options] see src/session/session.js openSession
 */
export async function openBackend(url, options = {}) {
  if (options.source) url = options.source.url;
  const files = new StoreFiles(url, options);
  const signal = signalOf(options);
  // The layout first (files.js ready()): a store folder served as plain files, or logical paths — one GET, before anything is read.
  await files.ready(signal);
  let manifest = await files.get(LAYOUT.manifest, { signal });
  // A frozen copy on a plain static server has no static manifest, so detection took it for logical paths (files.js reconsiderAsFrozenCopy).
  if (!manifest && await files.reconsiderAsFrozenCopy(signal)) manifest = await files.get(LAYOUT.manifest, { signal });
  const core = await coreOf(options);
  if (manifest) return StoreSession.open(url, { ...options, files, core });
  if (options.source) {
    throw new StoreRefusedError(`the folder "${options.source.name}" holds no database.json.gz: choose the AtomicFileDatabase store folder itself`, 'NOT_A_STORE');
  }
  throw new StoreRefusedError(`${url} holds no database.json.gz: it is not a AtomicFileDatabase store`, 'NOT_A_STORE');
}

// ------------------------------------------------------------------------------------------------------------------ id sets as runs

function checkSafeRuns(runs) {
  for (const [s, e] of runs) if (typeof s !== 'number' || typeof e !== 'number') throw new RangeError('a record id past 2^53 cannot be a JS number (see session.js IDS)');
  return runs;
}

// ------------------------------------------------------------------------------------------------------------------ term keys

/** UTF-8 byte length of a string. */
function utf8Length(s) {
  let n = 0;
  for (const ch of s) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; }
  return n;
}

/** IndexTermLimits.EncodedByteCount: what a term costs as a path segment (S3PathSegmentString, then the local-disk percent-encoding). */
export function encodedTermBytes(term) { return utf8Length(percentEncodeSegment(segmentOfString(term))); }

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** IndexTermLimits.Bound: an over-long term key keeps its longest fitting prefix plus `~` and 12 hex digits of the FULL key's SHA-256. */
export async function boundTerm(termKey) {
  if (encodedTermBytes(termKey) <= MAX_ENCODED_TERM_PORTION_BYTES) return termKey;
  const tail = TRUNCATION_MARKER + (await sha256Hex(termKey)).slice(0, HASH_HEX_DIGITS);
  const cuts = [0];
  for (let i = 0; i < termKey.length;) {
    const c = termKey.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < termKey.length && (termKey.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
    cuts.push(i);
  }
  let lo = 0, hi = cuts.length - 1, best = 0;
  while (lo <= hi) {
    const mid = lo + ((hi - lo) >> 1);
    if (encodedTermBytes(termKey.slice(0, cuts[mid]) + tail) <= MAX_ENCODED_TERM_PORTION_BYTES) { best = cuts[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return termKey.slice(0, best) + tail;
}

/** A person's term → the value half of the stored key, by the field's value type; null when the text cannot be such a value. */
export function encodeTermValue(valueType, text) {
  const s = String(text);
  switch (valueType) {
    case 'integer': {
      if (!/^-?[0-9]+$/.test(s.trim())) return null;
      const v = BigInt(s.trim());
      if (v > 9223372036854775807n || v < -9223372036854775808n) return null;
      return IndexSortable.encode(v);
    }
    case 'date': {
      const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
      if (!Number.isFinite(ms)) return null;
      const fraction = /\.(\d{1,7})/.exec(s)?.[1];
      let ticks = dateToTicks(new Date(ms));
      if (fraction && fraction.length > 3) ticks = BigInt(ticks) - BigInt(ms % 1000) * 10_000n + BigInt(fraction.padEnd(7, '0'));
      return IndexSortable.encodeDateTime(ticks);
    }
    case 'bool': return /^(true|1)$/i.test(s) ? '1' : /^(false|0)$/i.test(s) ? '0' : null;
    case 'guid': return guidN(s);   // IndexSortable.Encode(Guid): the "N" form
    default: return IndexSortable.stripForS3(s);
  }
}

// decodeTermValue (TermDisplay) lives in sortable.js since 2026-11-20, so the mapping reads a stored term without importing this module (an import
// cycle through the query evaluator); exported from here as before.
export { decodeTermValue };

// ------------------------------------------------------------------------------------------------------------------ StoreSession

/**
 * <pitch>
 * Reads a database by decoding its own files in the browser, the way the engine does: the server serves bytes and does no query work, and the
 * only access is reading files, so it has the least exposure and costs the server nothing per query. The session for client-centric and
 * mixed-mode (SPEC "Three modes, two layers").
 * </pitch>
 * <pledge>{@link Session} (src/session/session.js)</pledge>
 * <pledge>
 * Reads a published store (a frozen copy) by its directory, never probing or listing (SPEC "Reading a store's files: frozen copies, by their
 * directory"); a store that is not a frozen copy by the probing path, until mixed-mode's server file routes replace it; a local folder the reader
 * picked. It sees the store as of open (its published state plus its listed settling layers). Reading a store it cannot read — an unknown
 * format, codec or engine, an unfinished frozen copy, a frozen copy without its directory — is refused with a StoreRefusedError saying why.
 * </pledge>
 * <pledge>
 * The ENGINE below the mapping (2026-10-30): it answers the session's members in its own ids, the engine's record ids as JS numbers, with
 * ascending RidLists for sets, plus the members the query evaluator reads (SPEC "The session interface", "The engine below the mapping"),
 * `query` (evaluated here, src/session/query/query.js) and `findIdsOfType`. Its edge (src/store/engine.js) answers the engine API over it, and the
 * display holds src/session/mapping.js over that, never this.
 * </pledge>
 * <plan>
 * The engine translated to JavaScript down to the atomic-files layer (src/store/: files.js the file sources, layers.js the layer stack and its
 * merge, taco.js the trees, codec/ the page codecs), with the reads the session needs on top: the map at the top of this module, member by
 * member. The mapping (src/session/mapping.js) is now above it, over the engine API its edge answers (src/store/engine.js; SPEC "The engine API
 * inside the store session"): records and the walk in the server's shape (2026-10-30), the terms, ids and query members to follow.
 * </plan>
 */
export class StoreSession {
  /**
   * @param {string} url
   * @param {object} [options] see openSession; `files` reuses a StoreFiles instance
   */
  static async open(url, options = {}) {
    const signal = signalOf(options);
    const store = await Store.open(url, { ...options, codecs: storeCodecs });
    const session = new StoreSession(store, url, await coreOf(options));
    session.corpusUrl = options.corpusUrl ?? null;
    session.filesRoute = options.filesRoute ? String(options.filesRoute).replace(/\/?$/, '/') : null;
    await session.#init(signal);
    return session;
  }

  constructor(store, url, core) {
    this.RidList = core.RidList;
    this.store = store;
    this.files = store.files;
    this.url = url;
    this.backend = 'store';
    this.io = store.files.io;
    // Bounded by entries AND by the lines they hold (a section's lines, a section's address map): 200,000 lines is a few MB.
    this.sectionCache = new WeightedLru(512, MAX_CACHED_LINES, (lines) => lines.length);
    this.recordCache = new LruCache(4096);
    this.pathCache = new Map();
    this.ladderCache = new Map();
    this.addressCache = new WeightedLru(512, MAX_CACHED_LINES, (map) => map.size);
    this.inflight = new Map();                // key → the promise of a record / section / section-address read in flight (#shared)   // section id → Map(piece id → display address) for every line of that section
    /** outline({before}) is served by a backward walk (src/web/core/cursor.js uses it for a step up in a collapsed view). */
    this.outlineBackward = true;
    // The database's file system (src/store/filesystem.js): file entries, chunk locations and chunks, each cache bounded; file ids by corpus path.
    this.fs = new FileSystemReader(store.files, { manifest: store.manifest, directory: store.directory ?? null });
    this.pathIdCache = new LruCache(4096);          // corpus path (and every folder prefix) -> record id | null
    this.foldedChildren = new LruCache(8);          // folder id -> Map(lower-cased leaf -> id): the case-insensitive fallback, per folder
    this.blobUrls = new LruCache(BLOB_OBJECT_URLS); // file path -> object URL (a local folder), revoked when it falls out
    /** The server's file route for this database (`…/db/{db}/files/`), when the page has one: a file's URL is then its route, which answers ranges. */
    this.filesRoute = null;
  }

  async #init(signal) {
    const store = this.store;
    this.typeNumber = store.typeNumber(ENTRY_TABLE);
    /** Whether the store keeps the wildcard index (the `w` family), which findLike then reads (src/store/wildcard.js). */
    this.hasWildcardIndex = hasWildcardIndex(store.manifest);
    // Which per-posting data the text postings carry (the frequency and phrase indexes, format 2): what `postings` reports, what ranks by relevance
    // (ranking.js), and what decides a phrase by positions (`findPhrase`).
    const kept = postingDataKept(store.manifest);
    /** Whether text postings carry each record's term frequency (RecordCollection.KeepsFrequencies): a ranked query orders by relevance. */
    this.keepsFrequencies = kept.frequencies;
    /** Whether text postings carry each record's term positions (RecordCollection.KeepsPositions): a phrase is decided by them. */
    this.keepsPositions = kept.positions;
    // (2026-11-11) By relevance whatever it keeps: without frequencies a word's are counted in each hit's own text (frequencyInRecord).
    this.ranksByRelevance = true;
    // Whether the pages carry a frequency run of their own (RecordCollection._frequencyRun): a ranking then reads that far and no further.
    this.frequencyRun = kept.frequencyRun;
    // A STORE WITH NO CORPUS is still a store: one an import made holds tables alone, and the Tables view lists them (SPEC "Customer-defined tables"). Its corpus
    // reads name a number nothing is registered under, so every one of them finds no family and answers empty, as a store whose corpus is empty would.
    /** Whether the store holds a corpus (`f`, the document table) at all. */
    this.hasCorpus = this.typeNumber >= 0;
    if (!this.hasCorpus) this.typeNumber = store.typeNames.length;
    const [shortcuts, catalog] = await Promise.all([
      store.shortcuts(ENTRY_TABLE, signal),
      loadSchemaCatalog(store, signal),
    ]);
    // Stored in the store's casing (StoredNaming: `parentFolderId`, `searchText.words`) and read here in the model's (`ParentFolderId`), the spelling every
    // path in this file uses: the translation the cross-language rule puts at each language's boundary (see modelSpelling).
    this.shortcutNames = shortcuts.map((name) => (name === null ? null : modelSpelling(name)));   // null: a hole a lost race left
    this.catalog = catalog;
    useCatalog(store, catalog);
    // The corpus's index is read from its own family below; a corpus collection posting into a sphere's would answer every query with nothing.
    const corpusSphere = sphereOfTree(catalog, this.typeNumber);
    if (corpusSphere) throw new StoreRefusedError(`this store's corpus is a member of the sphere '${corpusSphere}', which this reader does not read the corpus from`, 'SPHERE');
    /** The store's customer-defined tables and its `(schemas)` and `(trees)` (src/store/tables.js): what the Tables view lists beside the corpus. */
    this.tables = new StoreTables(store, catalog, this.keptTextIndexes());
    /** (2026-11-18) The store's time series, each with its statistics (src/store/timeseries.js): what the Statistics view lists. */
    this.timeSeries = listTimeSeries(store, catalog);
    this.types = this.hasCorpus ? [{ name: ENTRY_TYPE, count: null }] : [];
    const urlName = decodeURIComponent(String(this.url).replace(/\/+$/, '').split('/').pop() || 'store');
    this.fieldList = this.#schemaFields();
    // The heading ladder and the counts, from the Level index alone (a handful of terms) — the STORED levels, so read raw.
    const levels = [];
    for await (const [term, count] of this.enumerateTerms('Level', '', { signal, max: 128, stored: true })) levels.push([Number(decodeTermValue('integer', term)), count]);
    const headings = levels.filter(([l]) => l > 0 && l < DOCUMENT_LEVEL);
    this.maxStoredLevel = headings.reduce((m, [l]) => Math.max(m, l), 0);
    const count = (pred) => levels.filter(([l]) => pred(l)).reduce((s, [, c]) => s + c, 0);
    // Documents are SPLIT files only (DocumentOrdering.IsDocument: not a folder, not a piece, a tumbler) — a picture or any other file the sync
    // did not split has Level = DocumentLevel too, and the Level count alone would count it. The reel needs the list anyway (first()).
    const [root, docs] = await Promise.all([this.#sourceRootFolder(signal), this.documents(signal)]);
    this.name = root?.leaf || urlName;
    this.rootId = root?.id ?? null;
    /**
     * Whether the corpus holds files' copies at all: its records have posted a `Blob` path (the property's shortcut is registered in `n/{type}`,
     * which the open has read already), so knowing it costs no request; a sync with `--blob-cap 0` posts none. The file table itself (`b/f/`) is
     * first read when a copy is looked up.
     */
    this.hasBlobs = this.hasCorpus && this.shortcutNames.includes('Blob');
    /** The source root folder's FileName: the absolute path the corpus was synced FROM (FsPath's base), where its pictures still are; null when unknown. */
    this.sourceRoot = root?.path || null;
    this.stats = {
      records: null,
      documents: docs.length,
      pieces: count((l) => l < DOCUMENT_LEVEL),
      headings: count((l) => l > 0 && l < DOCUMENT_LEVEL),
      // the largest stored heading level (levels count up from the bottom, so this is the outermost any document holds)
      maxLevel: this.maxStoredLevel,
    };
    this.#setHeadingFields(this.maxStoredLevel);
    this.#addPortionsFromRoot(signal).catch(() => {});
  }

  // The source root folder (SPEC "Store name and stats", `#rootName` there): the FsEntry with ParentFolderId −1, whose FileName is the scan
  // root's absolute path. `leaf` is the store's name as the explorer titles it; `path` is FsPath's base — a store without blobs holds no copy
  // of the corpus's pictures, so for it that folder is where they are. Several roots (a store synced from more than one tree): the lowest id's. Null when there is none.
  async #sourceRootFolder(signal) {
    try {
      const roots = await this.findIds('ParentFolderId', '-1', signal);
      for (const id of roots.ids.slice(0, 16)) {
        const d = await this.#fsEntry(id, signal);
        if (!d || !d.IsFolder) continue;
        const path = String(d.FileName ?? '');
        const leaf = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        if (leaf) return { leaf, path, id };
      }
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
    }
    return null;
  }

  // The Headings.N fields, by stored level: Headings.1 .. Headings.<largest stored heading level>.
  #setHeadingFields(maxLevel) {
    const root = FS_ENTRY_FIELDS.find((f) => f.path === 'Headings');
    if (!this.shortcutNames.includes('Headings')) return;
    this.fieldList = this.fieldList.filter((f) => !/^Headings\.\d+$/.test(f.path));
    for (let n = 1; n <= maxLevel && n < 256; ++n) this.fieldList.push({ path: `Headings.${n}`, kind: root.kind, valueType: root.valueType, type: ENTRY_TYPE, terms: null });
    this.fieldList.sort((a, b) => fieldOrder(a.path) - fieldOrder(b.path) || compareFieldPaths(a.path, b.path));
  }

  // ---- fields ------------------------------------------------------------------------------------------------------------------------

  #schemaFields() {
    const registered = new Set(this.shortcutNames);
    return FS_ENTRY_FIELDS.filter((f) => !f.map && (registered.has(f.path) || registered.has(`${f.path}.words`)))
      .map((f) => ({ path: f.path, kind: f.kind, valueType: f.valueType, type: ENTRY_TYPE, terms: null }));
  }

  fields() { return this.fieldList; }

  /** `path` with its property segment in FsEntry's casing (`json.groups` is `Json.groups`), the rest exact: every field-taking member reads it so. */
  canonicalPath(path) { return canonicalPath(path, FS_ENTRY_INDEXED_PROPERTIES); }

  field(path) {
    path = this.canonicalPath(path);
    const known = this.fieldList.find((f) => f.path === path);
    if (known) return known;
    // A map entry (`Json.groups`, `Headings.2`) is a field whether or not discovery has listed it yet.
    const dot = path.indexOf('.');
    if (dot > 0) {
      const root = FS_ENTRY_FIELDS.find((f) => f.map && f.path === path.slice(0, dot));
      if (root) return { path, kind: root.kind, valueType: root.valueType, type: ENTRY_TYPE, terms: null };
    }
    return undefined;
  }

  /**
   * Completes `fields()` with every map entry the index holds (`Json.<key>`, `Headings.<n>`): a skip walk over the Index family, one seek per
   * distinct field. Resolves to the full list; `fields()` returns it from then on.
   * @param {{signal?: AbortSignal}} [options]
   */
  async loadFields(options) {
    const signal = signalOf(options);
    if (this.fieldsLoaded) return this.fieldList;
    for (const root of FS_ENTRY_FIELDS.filter((f) => f.map)) {
      const number = this.shortcutNames.indexOf(root.path);
      if (number < 0) continue;
      const lead = compact.encode(number);
      let from = lead + '.';
      for (let n = 0; n < MAX_FIELD_PORTIONS; ++n) {
        const first = await this.#firstIndexKeyAtOrAfter(from, lead + '/', signal);
        if (first === null) break;
        const sep = first.indexOf(TERM_SEPARATOR);
        if (sep < 0) break;
        this.#addField(root, first.slice(lead.length, sep));
        from = first.slice(0, sep) + String.fromCharCode(TERM_SEPARATOR.charCodeAt(0) + 1);
      }
    }
    this.fieldsLoaded = true;
    return this.fieldList;
  }

  #addField(root, suffix) {
    const path = root.path + suffix;
    // Headings.1..N are listed from the Level terms already (#setHeadingFields).
    if (root.path === 'Headings') return;
    if (!suffix.startsWith('.') || this.fieldList.some((f) => f.path === path)) return;
    this.fieldList.push({ path, kind: root.kind, valueType: root.valueType, type: ENTRY_TYPE, terms: null });
    this.fieldList.sort((a, b) => fieldOrder(a.path) - fieldOrder(b.path) || compareFieldPaths(a.path, b.path));
  }

  // The Index family's root node names a separator key per leaf; each one is a (portion, value) — free field discovery.
  async #addPortionsFromRoot(signal) {
    const tree = this.store.stack('index', this.typeNumber).at(-1);   // the deepest layer the type is read from: the top foundation layer, or an immutable type's oldest layer
    if (!tree) return;
    const root = await tree.root(signal);
    for (const key of root?.page?.keys ?? []) this.#addPortionOfKey(String(key));
  }

  #addPortionOfKey(key) {
    const lead = compact.tryDecode(key);
    const sep = key.indexOf(TERM_SEPARATOR);
    if (!lead || sep < 0) return;
    const name = this.shortcutNames[lead.value];
    const root = FS_ENTRY_FIELDS.find((f) => f.map && f.path === name);
    if (root) this.#addField(root, key.slice(lead.consumed, sep));
  }

  async #firstIndexKeyAtOrAfter(from, to, signal) {
    for await (const [key] of this.#indexRange(from, to, { signal, maxPages: 4, raw: true })) return key;
    return null;
  }

  /** The stored property portion for a field path (PropertyShortcuts.TryResolvePathAsync: the longest registered prefix), or null. */
  portionOf(path) {
    path = this.canonicalPath(path);
    const field = this.field(path);
    // A words property indexed by a current parser spells `<path>.words` as its schema prefix (IndexPropertyPath.Descend(WordsSegment)); an
    // Original-parser store registered the bare path. Only an EXACT `.words` registration counts — `.words` is never a data suffix.
    if (field?.kind === 'word') {
      const exact = this.shortcutNames.indexOf(`${path}.words`);
      if (exact >= 0) return compact.encode(exact);
    }
    for (const candidate of [path]) {
      let cut = candidate.length;
      for (let depth = 0; depth < 16 && cut > 0; ++depth) {
        const prefix = candidate.slice(0, cut);
        const number = this.shortcutNames.indexOf(prefix);
        if (number >= 0) return compact.encode(number) + candidate.slice(cut);
        cut = prefix.lastIndexOf('.');
      }
    }
    return null;
  }

  // ---- the index ---------------------------------------------------------------------------------------------------------------------

  // Every (key, merged value) of the Index family in [from, to), merged across layers, in key order. `raw` also yields empty ones.
  async *#indexRange(from, to, options = {}) {
    yield* mergedRange(this.store, 'index', this.typeNumber, from, to, options);
  }

  async #termKey(path, term) {
    const portion = this.portionOf(path);
    if (portion === null) return null;
    const value = encodeTermValue(this.field(path)?.valueType ?? 'string', term);
    if (value === null) return null;
    return boundTerm(portion + TERM_SEPARATOR + value);
  }

  /** The runs a stored term key's postings hold, every bucket coalesced. */
  async postingRuns(termKey, signal) {
    let runs = [];
    for await (const [key, value] of this.#indexRange(termKey + POSTING_SEPARATOR, termKey + TERM_SEPARATOR, { signal })) {
      if (key !== termKey && !key.startsWith(termKey + POSTING_SEPARATOR)) continue;
      runs = appendRuns(runs, checkSafeRuns(value));
    }
    // A leaf that elided its bucket suffixes (every bucket zero; the frame's family flag clear) has them restored by the codec, so a bare term
    // key never reaches here — no second lookup.
    return runs;
  }

  async #runsOf(field, term, signal) {
    field = this.canonicalPath(field);
    const key = await this.#termKey(field, term);
    return key === null ? [] : this.postingRuns(key, signal);
  }

  async findIds(field, term, options) {
    const signal = signalOf(options);
    throwIfAborted(signal);
    return new this.RidList(expandIds(await this.#runsOf(field, term, signal), MAX_EXPAND_IDS));
  }

  /** How many ids `term` has in `field`, from the runs (never materialised). */
  async countIds(field, term, options) {
    return countRuns(await this.#runsOf(field, term, signalOf(options)));
  }

  /**
   * (2026-11-03) How many of `ids` hold `term` in `field`: each id looked for in the term's posting runs (never expanded), what `auto` stemming counts a
   * marker word's holders among a sample of records by (src/session/query/stems.js).
   * @param {string} field @param {string} term @param {Iterable<number>} ids @param {{signal?: AbortSignal}} [options] @returns {Promise<number>}
   */
  async countIdsWithin(field, term, ids, options) {
    const runs = await this.#runsOf(field, term, signalOf(options));
    let count = 0;
    for (const id of ids) {
      let lo = 0, hi = runs.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (runs[mid][1] < id) lo = mid + 1; else hi = mid; }
      if (lo < runs.length && runs[lo][0] <= id) ++count;
    }
    return count;
  }

  // ---- frequencies and positions (codec/appendix.js, postingset.js; RecordCollection.PostingsAsync / FindPhraseAsync / CountIndexedAsync) ---------

  /**
   * One term's postings — the records `findIds` returns — each with its term frequency where the store keeps frequencies (`keepsFrequencies`) and its
   * term positions where it keeps positions (`keepsPositions`), streamed segment by segment (32,768-id buckets) in id order:
   * `{ ids, frequencies: number[]|null, positions: number[][]|null }`, aligned to `ids`. A segment some posting of which was written without data, and
   * every segment of a store without the indexes, has both null; a frequency is DERIVED from the positions where only those are kept. Only the
   * segment being yielded is held.
   * The index pages are read only as deep as the read needs (DESIGN.IndexAppendices.md, "Chunks, read as far as the query needs"): with
   * `positions: false` (a ranking, which wants frequencies alone) to the end of the frequency run where the pages carry one (`frequencyRun`), else to
   * the end of the phrase run, as RecordCollection.TermFrequenciesAsync does; otherwise (a phrase read, and the default) to the phrase run where the
   * store keeps positions, the frequency run where it does not (RecordCollection.PostingsAsync). With `positions: false` `positions` may be null.
   * @param {string} field @param {string} term  as `findIds` takes them
   * @param {{signal?: AbortSignal, positions?: boolean}} [options]
   */
  async *postings(field, term, options) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    const depth = options?.positions === false
      ? (this.frequencyRun ? READ_DEPTH.frequency : READ_DEPTH.phrase)
      : (this.keepsPositions ? READ_DEPTH.phrase : READ_DEPTH.frequency);
    throwIfAborted(signal);
    const key = await this.#termKey(field, term);
    if (key === null) return;
    yield* this.#keyPostings(key, signal, depth);
  }

  // One stored term key's postings, as `postings` streams them (the read behind it, and behind a wildcard slot's matching terms).
  async *#keyPostings(key, signal, depth) {
    for await (const [segment, value] of mergedRange(this.store, 'index', this.typeNumber, key + POSTING_SEPARATOR, key + TERM_SEPARATOR, { signal, postings: true, depth })) {
      if (segment !== key && !segment.startsWith(key + POSTING_SEPARATOR)) continue;
      const runs = checkSafeRuns(value.runs);
      const data = this.keepsFrequencies && value.load ? await value.load() : null;
      throwIfAborted(signal);
      if (!data) { yield { ids: expandIds(runs, MAX_EXPAND_IDS), frequencies: null, positions: null }; continue; }
      // A frequency derives from positions when only those are kept (RecordChangeBuffer.PostingsAsync).
      const frequencies = data.freq ?? (data.pos ? data.pos.map((list) => list.length) : null);
      yield { ids: data.ids, frequencies, positions: this.keepsPositions && depth >= READ_DEPTH.phrase ? data.pos : null };
    }
  }

  /**
   * How many records are indexed (RecordCollection.CountIndexedAsync): every indexed record carries exactly ONE revision term (`~rev`, TermRevision),
   * so this sums the counts of every `~rev` term's postings, from their runs. The N of relevance ranking. 0 when nothing was ever indexed. Cached.
   * @param {{signal?: AbortSignal}} [options] @returns {Promise<number>}
   */
  async indexedRecordCount(options) {
    if (this.indexedCount !== undefined) return this.indexedCount;
    const number = this.shortcutNames.indexOf(REVISION_PROPERTY_PATH);
    if (number < 0) return 0;
    const portion = compact.encode(number);
    return this.#shared(this.inflight, 'indexed', async (sig) => {
      let total = 0;
      for await (const [, runs] of this.#indexRange(portion + TERM_SEPARATOR, portion + String.fromCharCode(TERM_SEPARATOR.charCodeAt(0) + 1), { signal: sig, maxPages: Infinity })) {
        const count = countRuns(runs);
        if (typeof count !== 'number') throw new RangeError('more indexed records than a JS number counts exactly');
        total += count;
      }
      this.indexedCount = total;
      return total;
    }, signalOf(options));
  }

  /**
   * The lengths of `ids` in `field` and the field's mean length (RecordCollection.FieldLengthsAsync; DocumentLength): what BM25 divides a term's
   * frequency by. A length is its `~dl` bucket's lower bound, absent from the map when the record has none; the mean is over every record holding
   * any of the field's `~dl` terms, weighted by each bucket's posting count, 0 when none does (a store keeping neither index, or written before the
   * lengths: every record then weighs as average). The terms are merged across layers as every other term is, so a newer layer's lengths win.
   * MEMORY: the map holds only `ids`; one bucket's runs are held at a time.
   * @param {string} field  as `postings` takes it
   * @param {Iterable<number>} ids
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ lengths: Map<number, number>, average: number }>}
   */
  async fieldLengths(field, ids, options) {
    const signal = signalOf(options);
    const lengths = new Map();
    const number = this.shortcutNames.indexOf(DOCUMENT_LENGTH_PROPERTY_PATH);
    const portion = this.portionOf(field);
    if (number < 0 || portion === null) return { lengths, average: 0 };
    // Every bucket's stored value, so a term is recognised as this field's and its bucket read back exactly (the engine's own match).
    const buckets = new Map();
    for (let bucket = 0; bucket <= MAX_LENGTH_BUCKET; ++bucket) buckets.set(encodeTermValue('string', portion + DOCUMENT_LENGTH_SEPARATOR + bucket), bucket);
    const head = compact.encode(number) + TERM_SEPARATOR;
    const low = head + encodeTermValue('string', portion + DOCUMENT_LENGTH_SEPARATOR);
    const high = head + encodeTermValue('string', portion + String.fromCharCode(DOCUMENT_LENGTH_SEPARATOR.charCodeAt(0) + 1));
    const wanted = new Set(ids);
    let total = 0, counted = 0;
    for await (const [termKey, runs] of this.#termRanges(low, high, signal)) {
      const bucket = buckets.get(termKey.slice(head.length));
      if (bucket === undefined) continue;   // not a length this build spells (a cut key, say)
      const length = lengthLowerBound(bucket);
      const count = countRuns(runs);
      total += length * count;
      counted += count;
      // Whichever side is smaller is walked: a bucket of a few records against many wanted, or a few wanted against a full bucket.
      if (count < wanted.size) {
        for (const [s, e] of runs) for (let id = s; id <= e; ++id) if (wanted.has(id)) lengths.set(id, length);
      } else {
        for (const id of wanted) if (runsHave(runs, id)) lengths.set(id, length);
      }
    }
    return { lengths, average: counted === 0 ? 0 : total / counted };
  }

  /**
   * The records whose `field` holds `words` at CONSECUTIVE term positions (RecordCollection.FindPhraseAsync): word k at start + k. Null when the store
   * keeps no positions, or a posting of one of the words carries none — the caller then decides each candidate by `phraseInRecord`. The words are read rarest first, each
   * narrowing the candidates to the records where it stands at its offset from a surviving start, so what is held is the rarest word's postings and
   * what survives of them.
   * @param {string} field a word field (`SearchText` for the default fields)
   * @param {string[]} words the phrase's terms, in order, as `findIds` takes them
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<import('../session/rids.js').RidList|null>}
   */
  async findPhrase(field, words, options) {
    if (!this.keepsPositions) return null;   // `field` is resolved by countIds and postings (canonicalPath)
    const signal = signalOf(options);
    throwIfAborted(signal);
    if (!words?.length) return new this.RidList([]);
    const order = [];
    for (let w = 0; w < words.length; ++w) order.push({ offset: w, count: await this.countIds(field, words[w], { signal }) });
    order.sort((a, b) => a.count - b.count || a.offset - b.offset);
    let starts = null;   // each surviving record's possible phrase starts
    for (const { offset, count } of order) {
      if (count === 0) return new this.RidList([]);
      const next = new Map();
      for await (const { ids, positions } of this.postings(field, words[offset], { signal })) {
        if (positions === null) return null;   // this term's postings carry no positions: the index cannot decide
        for (let i = 0; i < ids.length; ++i) {
          const list = positions[i];
          if (starts === null) {
            const fresh = [];
            for (const position of list) if (position >= offset) fresh.push(position - offset);
            if (fresh.length > 0) next.set(ids[i], fresh);
            continue;
          }
          const candidates = starts.get(ids[i]);
          if (!candidates) continue;
          const kept = candidates.filter((start) => holdsSorted(list, start + offset));
          if (kept.length > 0) next.set(ids[i], kept);
        }
      }
      starts = next;
      if (starts.size === 0) return new this.RidList([]);
    }
    return new this.RidList(starts === null ? [] : [...starts.keys()].sort((a, b) => a - b));
  }

  /**
   * The records whose `field` holds `words` within `range` consecutive term positions (docs/QUERY_LANGUAGE.md §3, a PROXIMITY): in the written order
   * when `ordered`, in any order otherwise, a word written twice needing two occurrences (shared/proximity.js decides, as `nearInRecord` does). Null
   * when the store keeps no positions, or a posting of one of the words carries none — the caller then decides each candidate by `nearInRecord`. Built as findPhrase
   * is: the distinct words read rarest first, each keeping only the records every word so far stands in. MEMORY: the surviving records' positions of
   * every word read so far are held, which the rarest word's postings bound.
   * @param {string} field a word field (`SearchText` for the default fields)
   * @param {string[]} words the proximity's terms as written
   * @param {number} range at least words.length
   * @param {boolean} ordered
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<import('../session/rids.js').RidList|null>}
   */
  async findNear(field, words, range, ordered, options) {
    if (!this.keepsPositions) return null;   // `field` is resolved by countIds and postings (canonicalPath)
    const signal = signalOf(options);
    throwIfAborted(signal);
    if (!words?.length) return new this.RidList([]);
    const need = new Map();
    for (const w of words) need.set(w, (need.get(w) ?? 0) + 1);
    const order = [];
    for (const word of need.keys()) order.push({ word, count: await this.countIds(field, word, { signal }) });
    order.sort((a, b) => a.count - b.count);
    let held = null;   // id → Map(word → positions), the records every word read so far stands in (often enough)
    for (const { word, count } of order) {
      if (count === 0) return new this.RidList([]);
      const next = new Map();
      for await (const { ids, positions } of this.postings(field, word, { signal })) {
        if (positions === null) return null;   // this term's postings carry no positions: the index cannot decide
        for (let i = 0; i < ids.length; ++i) {
          if (positions[i].length < need.get(word)) continue;
          const sofar = held === null ? new Map() : held.get(ids[i]);
          if (!sofar) continue;
          sofar.set(word, positions[i]);
          next.set(ids[i], sofar);
        }
      }
      held = next;
      if (held.size === 0) return new this.RidList([]);
    }
    const found = [];
    for (const [id, positionsOf] of held) if (withinRange(words, (w) => positionsOf.get(w), range, ordered)) found.push(id);
    return new this.RidList(found.sort((a, b) => a - b));
  }

  /**
   * A proximity whose words may be WILDCARD SLOTS (`like`, OPROX/UPROX, 2026-10-23), decided BY THE POSTINGS for `candidates` (NearSlotMatcher,
   * RecordCollection.FindNearAsync over NearTerm slots): a word slot's positions are its term's, a wildcard slot's the union of every matching term's
   * (the wildcard read's terms, `lowerTerms`), read for the candidates alone. A record holding a matching term only POSSIBLY (truncated, its full
   * value unknown), or whose posting of a slot's term carries no positions, is UNDECIDED, for the caller to decide by `nearInRecord`; the others go
   * through the window test with every slot a position of its own (`listsWithinRange`). Null when the store keeps no positions: the caller decides
   * every candidate. MEMORY: the candidates' positions of every slot are held.
   * @param {string} field @param {string[]} words @param {number} range @param {boolean} ordered @param {boolean[]} like
   * @param {number[]} candidates  every record that may match (each holding something for every slot) @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ matched: number[], undecided: number[] }|null>}
   */
  async findNearSlots(field, words, range, ordered, like, candidates, options) {
    field = this.canonicalPath(field);
    if (!this.keepsPositions) return null;
    const signal = signalOf(options);
    throwIfAborted(signal);
    const matched = [];
    if (!words?.length || !(range >= words.length) || !candidates?.length) return { matched, undecided: [] };
    const portion = this.portionOf(field);
    if (portion === null) return { matched, undecided: [] };
    const head = portion + TERM_SEPARATOR;
    return matchNearSlots(words.length, candidates, range, ordered,
      (s) => this.#slotTerms(field, head, words[s], like?.[s] ?? false, signal), (key) => this.#keyPostings(key, signal, READ_DEPTH.phrase), signal);
  }

  // A slot's stored term keys, each with whether it only POSSIBLY fills the slot: a word's one term, or every term a wildcard's read judges (lowered
  // as words are, in stored form), bounded as findLike's read is.
  // An ANY-OF slot (`wildcard` an array of words: a stemmed word's forms, 2026-11-02) is each of its words' terms.
  async *#slotTerms(field, head, word, wildcard, signal) {
    if (Array.isArray(wildcard)) {
      for (const form of new Set(wildcard)) {
        const key = await this.#termKey(field, form);
        if (key !== null) yield { key, possible: false };
      }
      return;
    }
    if (!wildcard) {
      const key = await this.#termKey(field, word);
      if (key !== null) yield { key, possible: false };
      return;
    }
    const stored = WildcardPattern.parse(word).lowered().stored();
    if (stored.isEmpty) return;   // a pattern with no text fills nothing
    if (!stored.hasWildcard) { yield { key: await boundTerm(head + stored.start), possible: false }; return; }
    let terms = 0;
    for await (const { judgment, termKey } of lowerTerms(this.#likeIndex(), head, stored, signal)) {
      if (++terms > MAX_TERMS_SCAN) throw new RangeError(`the pattern ${word} matches more than ${MAX_TERMS_SCAN} terms of ${field}; narrow it`);
      yield { key: termKey, possible: judgment === POSSIBLE };
    }
  }

  /**
   * Whether one record holds `words` at consecutive positions of `field`, the positions worked out from the record itself by the engine's own
   * positioned walk (shared/positions.js, RecordTermParser.TokenizeRecordPositioned over FsEntry's kinds) and matched by PhraseMatcher.Holds:
   * what RecordCollection.FindPhraseAsync decides a candidate by where the store keeps no positions (DESIGN.IndexAppendices.md, "Without the phrase
   * index"). The record holds all it is indexed from (a file's SearchText included), so nothing else is read.
   * @param {object} entry  the record (`record()`) @param {string} field @param {string[]} words
   * @returns {Promise<boolean>}
   */
  async phraseInRecord(entry, field, words) {
    return entryHolds(entry, canonicalPath(field, FS_ENTRY_INDEXED_PROPERTIES), phraseTest(words));   // reads nothing of the session
  }

  /**
   * (2026-11-11) How often `term` stands in `field` of one record holding it, on the positions `phraseInRecord` works out (shared/positions.js, the
   * engine's positioned walk): RecordCollection.TermFrequenciesInAsync, at least 1 (a term the walk does not position counts once).
   * @param {object} entry  the record (`record()`) @param {string} field @param {string} term @returns {number}
   */
  frequencyInRecord(entry, field, term) {
    if (!entry?.raw) return 1;
    const [positions] = wordPositions(entry.raw, FS_ENTRY_TEXT_KINDS, canonicalPath(field, FS_ENTRY_INDEXED_PROPERTIES), [term]);
    return positions?.length > 0 ? positions.length : 1;
  }

  /**
   * Whether one record holds `words` within `range` consecutive positions of `field` (in the written order when `ordered`), on the same positions
   * `phraseInRecord` works out — the engine's positioned walk over the record — matched by NearWindow (shared/proximity.js, as `findNear` matches
   * the stored positions): what decides a proximity's candidate where the store keeps no positions — and, for a proximity with a WILDCARD slot
   * (`options.like`, 2026-10-23), always: each slot given the positions of every word it matches, each a position of its own
   * (RecordCollection.FindNearAsync over NearTerm slots).
   * @param {object} entry @param {string} field @param {string[]} words @param {number} range @param {boolean} ordered
   * @param {{ like?: boolean[] }} [options]
   * @returns {Promise<boolean>}
   */
  async nearInRecord(entry, field, words, range, ordered, options = {}) {
    return entryHolds(entry, canonicalPath(field, FS_ENTRY_INDEXED_PROPERTIES), nearTest(words, range, ordered, options.like));   // reads nothing of the session
  }

  // ---- wildcards (src/store/wildcard.js; RecordCollection.FindLikeAsync) ---------------------------------------------------------------

  /**
   * The ids holding a term of `field` that matches `pattern`, and apart from them the ids holding a term the index stored TRUNCATED that the
   * pattern may match (`possible`), which the caller checks against the record (RecordCollection.FindLikeAsync; the evaluator is the explorer's
   * FindLikeExactAsync). The pattern is matched against the STORED values, so a caller matching words passes it lowered; it is put in stored form
   * here. Through the wildcard family when the store keeps one (a rotation range read), else the field's term range (the prefix range when the
   * pattern has an anchored start) — the same answer, more slowly. A field whose values are not strings (`Level`, `Size`, dates) is matched on the written form of each term, a walk of the whole field.
   * @param {string} field
   * @param {import('../shared/wildcard.js').WildcardPattern|string} pattern  a pattern, or its text in the conditions' syntax
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ ids: RidList, possible: RidList }>}
   */
  async findLike(field, pattern, options) {
    const signal = signalOf(options);
    const { ids, possible } = await this.#likeRunsAll(field, pattern, signal);
    return { ids: new this.RidList(expandIds(ids, MAX_EXPAND_IDS)), possible: new this.RidList(expandIds(possible, MAX_EXPAND_IDS)) };
  }

  // findLike's answer as runs: { ids, possible }, a possible match that matches outright left out.
  async #likeRunsAll(field, pattern, signal) {
    field = this.canonicalPath(field);
    throwIfAborted(signal);
    const parsed = typeof pattern === 'string' ? WildcardPattern.parse(pattern) : pattern;
    const ids = new RunsAccumulator();
    const possible = new RunsAccumulator();
    const info = this.field(field);
    if (!info || parsed.isEmpty) {
      // an unknown field, or a pattern with no text: nothing (the conditions refuse "anything")
    } else if (info.valueType !== 'string') {
      // Stored in an order-preserving encoding, which a pattern means nothing over: the written form of every term is matched instead.
      const terms = this.#termRuns(field, '', { signal, maxScan: MAX_FIELD_SCAN });
      for await (const { term, runs } of terms) if (parsed.isMatch(term)) ids.add(runs);
    } else {
      const found = await this.#likeRuns(field, parsed, signal);
      ids.add(found.ids);
      possible.add(found.possible);
    }
    const matched = ids.result();
    // A record that matches outright is not also merely possible.
    return { ids: matched, possible: subtractRuns(possible.result(), matched) };
  }

  // ---- streams: the evaluator's reads in bounded memory (SPEC "Queries are evaluated by data access", "In bounded memory") ------------------

  /**
   * One term's postings as a stream (src/session/query/streams.js), segment by segment in id order: each page its ids, with their frequencies and
   * positions where the store keeps them and `data` asks for them ('frequency', 'positions'; 'none', the default, reads the runs alone). A read past
   * the segment held opens the read again at that id's bucket.
   * @param {string} field @param {string} term  as `findIds` takes them
   * @param {{ data?: 'none'|'frequency'|'positions', estimate?: number|null, signal?: AbortSignal }} [options]
   */
  async termStream(field, term, options = {}) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    const key = await this.#termKey(field, term);
    if (key === null) return new EmptyStream();
    return this.#keyStream(key, options.data ?? 'none', options.estimate ?? null, signal);
  }

  // A stored term key's postings as a stream, from the bucket of the id asked for.
  #keyStream(key, data, estimate, signal) {
    const withData = data !== 'none' && this.keepsFrequencies;
    const depth = !withData ? READ_DEPTH.body : data === 'positions' ? READ_DEPTH.phrase : (this.frequencyRun ? READ_DEPTH.frequency : READ_DEPTH.phrase);
    const positions = data === 'positions' && this.keepsPositions;
    const session = this;
    return new SegmentStream(async function* (from) {
      const low = from === null ? key + POSTING_SEPARATOR : keyForBucket(key, bucketOf(from));
      for await (const [segment, value] of mergedRange(session.store, 'index', session.typeNumber, low, key + TERM_SEPARATOR, { signal, postings: withData, depth, maxPages: Infinity })) {
        if (segment !== key && !segment.startsWith(key + POSTING_SEPARATOR)) continue;
        if (!withData) { yield { ids: expandIds(checkSafeRuns(value), MAX_EXPAND_IDS) }; continue; }
        const runs = checkSafeRuns(value.runs);
        const loaded = value.load ? await value.load() : null;
        throwIfAborted(signal);
        if (!loaded) { yield { ids: expandIds(runs, MAX_EXPAND_IDS), frequencies: null, positions: null }; continue; }
        // A frequency derives from positions when only those are kept (RecordChangeBuffer.PostingsAsync).
        const frequencies = loaded.freq ?? (loaded.pos ? loaded.pos.map((list) => list.length) : null);
        yield { ids: loaded.ids, frequencies, positions: positions ? loaded.pos ?? null : null };
      }
    }, { estimate, signal });
  }

  /**
   * A wildcard's matches as streams (findLike's read, in bounded memory): `{ exact, possible }`, `possible` (a term the index stored truncated) less
   * `exact`. Each is a bitmap filled from the matching terms' runs a window of ids at a time, one term's runs held at a time. A field whose values
   * are not strings is findLike's runs (docs/IN-PROGRESS.md).
   * @param {string} field @param {import('../shared/wildcard.js').WildcardPattern|string} pattern  as `findLike` takes it
   * @param {{ signal?: AbortSignal }} [options]
   */
  async likeStream(field, pattern, options = {}) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    const parsed = typeof pattern === 'string' ? WildcardPattern.parse(pattern) : pattern;
    const info = this.field(field);
    const none = () => ({ exact: new EmptyStream(), possible: new EmptyStream() });
    if (!info || parsed.isEmpty) return none();
    if (info.valueType !== 'string') {
      const { ids, possible } = await this.#likeRunsAll(field, parsed, signal);
      return { exact: new RunsStream(ids, signal), possible: new RunsStream(possible, signal) };
    }
    const portion = this.portionOf(field);
    const stored = parsed.stored();
    if (portion === null || stored.isEmpty) return none();
    const head = portion + TERM_SEPARATOR;
    if (!stored.hasWildcard) return { exact: this.#keyStream(await boundTerm(head + stored.start), 'none', null, signal), possible: new EmptyStream() };
    const session = this;
    // The matching terms are found by their keys alone; each one's segments are read only within the window being filled.
    const fill = (possibleTerms) => async (lo, hi, set, setRun) => {
      let more = false, terms = 0;
      for await (const { judgment, termKey } of lowerTerms(session.#likeKeysIndex(), head, stored, signal)) {
        if (++terms > MAX_TERMS_SCAN) throw new RangeError(`the pattern ${parsed} matches more than ${MAX_TERMS_SCAN} terms of ${field}; narrow it`);
        if ((judgment === POSSIBLE) !== possibleTerms) continue;
        if (await session.#fillTermWindow(termKey, lo, hi, setRun, signal)) more = true;
      }
      return more;
    };
    return {
      exact: new BitmapStream(fill(false), { signal }),
      possible: new DiffStream(new BitmapStream(fill(true), { signal }), new BitmapStream(fill(false), { signal }), signal),
    };
  }

  /**
   * The ids holding any of `terms` in `field` as one stream (2026-11-03: a stemmed word's forms): a merge of their postings for a few, a bitmap
   * filled from their segments a window of ids at a time past ANY_TERM_MERGE, so the streams held open stay few however many forms there are.
   * @param {string} field @param {string[]} terms  as `findIds` takes them @param {{ signal?: AbortSignal }} [options]
   */
  async anyTermStream(field, terms, options = {}) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    const distinct = [...new Set(terms)];
    if (distinct.length <= 1) return distinct.length ? this.termStream(field, distinct[0], options) : new EmptyStream();
    const keys = (await Promise.all(distinct.map((t) => this.#termKey(field, t)))).filter((k) => k !== null);
    if (keys.length <= ANY_TERM_MERGE) return keys.length === 0 ? new EmptyStream() : new OrStream(keys.map((k) => this.#keyStream(k, 'none', null, signal)), signal);
    const session = this;
    return new BitmapStream(async (lo, hi, set, setRun) => {
      let more = false;
      for (const key of keys) if (await session.#fillTermWindow(key, lo, hi, setRun, signal)) more = true;
      return more;
    }, { signal });
  }

  /**
   * Every id of a scope as a stream: the corpus's records (their keys walked, never their records decoded), or `{ schemaType }`'s files and their
   * pieces (their runs, at most a run per document: docs/IN-PROGRESS.md). What a NOT's universe and a type scope are read as.
   * @param {{ schemaType?: string|null }|null} typeScope @param {{ signal?: AbortSignal }} [options]
   */
  async universeStream(typeScope, options = {}) {
    const signal = signalOf(options);
    const type = typeScope?.schemaType ?? null;
    if (type === null) {
      const stream = new PagedStream(this.allIds(null, options), signal);
      stream.estimate = await this.recordTotal(signal);
      return stream;
    }
    return new RunsStream(await this.#typeRuns(type, signal), signal);
  }

  // lowerTerms' reads (#likeIndex) with no term's runs read: a term range yields each term's key once, its runs null.
  #likeKeysIndex() {
    const session = this;
    return {
      ...this.#likeIndex(),
      async *termRanges(low, high, sig) {
        let current = null, scanned = 0;
        for await (const [key] of session.#indexRange(low, high, { signal: sig, maxPages: Infinity })) {
          if (++scanned > MAX_FIELD_SCAN) throw new RangeError(`a wildcard read more than ${MAX_FIELD_SCAN} index keys; narrow the pattern`);
          const nul = key.indexOf(POSTING_SEPARATOR);
          const term = nul < 0 ? key : key.slice(0, nul);
          if (term !== current) { current = term; yield [term, null]; }
        }
      },
      termRuns: async () => null,
    };
  }

  // Marks `termKey`'s ids in [lo, hi) with setRun, reading only its segments from lo's bucket; whether it holds any id at or past hi.
  async #fillTermWindow(termKey, lo, hi, setRun, signal) {
    for await (const [segment, runs] of this.#indexRange(keyForBucket(termKey, bucketOf(lo)), termKey + TERM_SEPARATOR, { signal, maxPages: Infinity })) {
      if (segment !== termKey && !segment.startsWith(termKey + POSTING_SEPARATOR)) continue;
      let more = false;
      for (const [s, e] of checkSafeRuns(runs)) {
        if (e >= hi) more = true;
        if (e >= lo && s < hi) setRun(s, e);
      }
      if (more) return true;
    }
    return false;
  }

  /** How many ids `universeStream(typeScope)` holds, from postings. */
  async universeCount(typeScope, options = {}) {
    const signal = signalOf(options);
    const type = typeScope?.schemaType ?? null;
    if (type === null) return this.recordTotal(signal);
    return countRuns(await this.#typeRuns(type, signal));
  }

  // A type's files and their pieces as runs (allIds' answer for a type scope, not expanded). Cached for the last type asked.
  async #typeRuns(type, signal) {
    if (this.typeRunsMemo?.type === type) return this.typeRunsMemo.runs;
    const parts = [];
    for await (const page of iterateStream(await this.termStream('SchemaType', type, { signal }), signal)) {
      for (const id of page.ids) {
        parts.push([id, id]);
        for (const run of await this.postingRuns(await this.#termKey('ParentFolderId', String(id)), signal)) parts.push(run);
      }
    }
    const runs = coalesceRuns(parts);
    this.typeRunsMemo = { type, runs };
    return runs;
  }

  /**
   * A field's record lengths (BM25's divisor; RecordCollection.FieldLengthsAsync, DocumentLength) a window of ids at a time: `{ average, window(lo,
   * hi) }`, `window` answering a Uint8Array of each id's length bucket + 1 over [lo, hi) (0: no length known, which weighs as average), and `length(b)`
   * the length bucket b stands for. The mean is over every record holding any of the field's `~dl` terms, weighted by each bucket's posting count, 0
   * when none does. One segment is held at a time; a window reads each bucket's segments within it.
   * @param {string} field @param {{ signal?: AbortSignal }} [options]
   */
  async lengthsOf(field, options = {}) {
    const signal = signalOf(options);
    const number = this.shortcutNames.indexOf(DOCUMENT_LENGTH_PROPERTY_PATH);
    const portion = this.portionOf(field);
    if (number < 0 || portion === null) return null;
    const buckets = new Map();
    for (let bucket = 0; bucket <= MAX_LENGTH_BUCKET; ++bucket) buckets.set(encodeTermValue('string', portion + DOCUMENT_LENGTH_SEPARATOR + bucket), bucket);
    const head = compact.encode(number) + TERM_SEPARATOR;
    const low = head + encodeTermValue('string', portion + DOCUMENT_LENGTH_SEPARATOR);
    const high = head + encodeTermValue('string', portion + String.fromCharCode(DOCUMENT_LENGTH_SEPARATOR.charCodeAt(0) + 1));
    const session = this;
    const present = [];   // [termKey, bucket] of every bucket the field has, a few hundred at most
    let total = 0, counted = 0, scanned = 0;
    for await (const [key, runs] of this.#indexRange(low, high, { signal, maxPages: Infinity })) {
      if (++scanned > MAX_FIELD_SCAN) throw new RangeError(`the lengths of ${field} hold more than ${MAX_FIELD_SCAN} index keys`);
      const nul = key.indexOf(POSTING_SEPARATOR);
      const termKey = nul < 0 ? key : key.slice(0, nul);
      const bucket = buckets.get(termKey.slice(head.length));
      if (bucket === undefined) continue;   // not a length this build spells (a cut key, say)
      if (present[present.length - 1]?.[0] !== termKey) present.push([termKey, bucket]);
      const count = countRuns(checkSafeRuns(runs));
      total += lengthLowerBound(bucket) * count;
      counted += count;
    }
    return {
      average: counted === 0 ? 0 : total / counted,
      // (2026-11-12, §11) The figures the mean is the quotient of, which several corpora's are summed by.
      total,
      counted,
      length: (bucket) => lengthLowerBound(bucket),
      async window(lo, hi) {
        const out = new Uint8Array(hi - lo);
        for (const [termKey, bucket] of present) {
          await session.#fillTermWindow(termKey, lo, hi, (s, e) => { for (let id = Math.max(s, lo), end = Math.min(e, hi - 1); id <= end; ++id) out[id - lo] = bucket + 1; }, signal);
        }
        return out;
      },
    };
  }

  /**
   * The TERMS of a string field that match `pattern` (2026-11-02, stemming: what a stem expansion reads, src/session/query/stems.js), by the same
   * read `findLike` makes — the wildcard family's rotations where the store keeps one, else the field's term range — each with whether it only
   * POSSIBLY matches (a term stored truncated). In stored form, each once. A field whose values are not strings yields nothing. Bounded as
   * findLike's read is (MAX_TERMS_SCAN terms, then a RangeError).
   * @param {string} field @param {WildcardPattern|string} pattern  matched as stored (a caller matching words passes it lowered)
   * @param {{signal?: AbortSignal}} [options]
   * @returns {AsyncGenerator<{ term: string, possible: boolean }>}
   */
  async *termsLike(field, pattern, options) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    throwIfAborted(signal);
    const stored = (typeof pattern === 'string' ? WildcardPattern.parse(pattern) : pattern).stored();
    const info = this.field(field);
    if (!info || stored.isEmpty) return;
    const fields = [field];
    if (info.valueType !== 'string') return;
    const seen = new Set();
    let terms = 0;
    for (const f of [...new Set(fields)]) {
      const portion = this.portionOf(f);
      if (portion === null) continue;
      const head = portion + TERM_SEPARATOR;
      if (!stored.hasWildcard) {
        const key = await boundTerm(head + stored.start);
        const term = key.slice(head.length);
        if (!seen.has(term) && (await this.postingRuns(key, signal)).length > 0) { seen.add(term); yield { term, possible: false }; }
        continue;
      }
      for await (const { judgment, termKey } of lowerTerms(this.#likeIndex(), head, stored, signal)) {
        if (++terms > MAX_TERMS_SCAN) throw new RangeError(`the pattern ${pattern} matches more than ${MAX_TERMS_SCAN} terms of ${field}; narrow it`);
        const term = termKey.slice(head.length);
        if (seen.has(term)) continue;
        seen.add(term);
        yield { term, possible: judgment === POSSIBLE };
      }
    }
  }

  // The reads a wildcard lookup is made of (src/store/wildcard.js lowerTerms; IWildcardLowerIndex).
  #likeIndex() {
    const session = this;
    return {
      hasWildcardIndex: this.hasWildcardIndex,
      termRanges: (low, high, sig) => session.#termRanges(low, high, sig),
      async *rotations(low, high, sig) {
        for await (const [key] of mergedRange(session.store, 'wildcard', session.typeNumber, low, high, { signal: sig, maxPages: Infinity })) yield key;
      },
      termRuns: (termKey, sig) => session.postingRuns(termKey, sig),
    };
  }

  // One STORED string field's wildcard read: { ids, possible } as runs.
  async #likeRuns(field, pattern, signal) {
    const portion = this.portionOf(field);
    const stored = pattern.stored();
    if (portion === null || stored.isEmpty) return { ids: [], possible: [] };
    const head = portion + TERM_SEPARATOR;
    if (!stored.hasWildcard) return { ids: await this.postingRuns(await boundTerm(head + stored.start), signal), possible: [] };
    const ids = new RunsAccumulator();
    const possible = new RunsAccumulator();
    let terms = 0;
    for await (const { judgment, runs } of lowerTerms(this.#likeIndex(), head, stored, signal)) {
      if (++terms > MAX_TERMS_SCAN) throw new RangeError(`the pattern ${pattern} matches more than ${MAX_TERMS_SCAN} terms of ${field}; narrow it`);
      (judgment === POSSIBLE ? possible : ids).add(checkSafeRuns(runs));
    }
    return { ids: ids.result(), possible: possible.result() };
  }

  // Every term of the Index family in [low, high), ascending, its posting segments coalesced: [termKey, runs]. A walk of the field is bounded by
  // MAX_FIELD_SCAN keys and FAILS past it, since a wildcard answered from part of a field would be silently wrong.
  async *#termRanges(low, high, signal) {
    let current = null, runs = [], scanned = 0;
    for await (const [key, value] of this.#indexRange(low, high, { signal, maxPages: Infinity })) {
      if (++scanned > MAX_FIELD_SCAN) throw new RangeError(`a wildcard read more than ${MAX_FIELD_SCAN} index keys; narrow the pattern`);
      const nul = key.indexOf(POSTING_SEPARATOR);
      const term = nul < 0 ? key : key.slice(0, nul);
      if (term !== current) {
        if (current !== null && runs.length) yield [current, runs];
        current = term; runs = [];
      }
      runs = appendRuns(runs, checkSafeRuns(value));
    }
    if (current !== null && runs.length) yield [current, runs];
  }

  // ---- the optional text indexes as tables (an inspector's: the model's Tables view, RecordCollection.EnumerateWildcardRotationsAsync and
  // EnumerateTermPostingsAsync) ------------------------------------------------------------------------------------------------------------

  /**
   * Which optional text indexes the corpus table keeps (ExplorerSession.GetKeptTextIndexesAsync): the wildcard index's rotations, and the frequencies
   * and positions its text postings carry. Known at open.
   * @returns {{ wildcard: boolean, frequency: boolean, phrase: boolean }}
   */
  keptTextIndexes() { return { wildcard: this.hasWildcardIndex, frequency: this.keepsFrequencies, phrase: this.keepsPositions }; }

  /**
   * Streams the WILDCARD INDEX as stored (RecordCollection.EnumerateWildcardRotationsAsync): each rotation of each text term, field by field in stored
   * order (the shortcut numbers' order) and each field's in key order; only those STARTING with `fragment` when one is given, which is every term
   * CONTAINING it, once for each place it occurs. The fields are found as `loadFields` finds map entries, one descent per distinct field and never a
   * scan of a field's rotations, and a fragment is then one seek in each field. The fragment is matched against STORED text (StripForS3), case and
   * all: a caller matching words lowers it first. Empty for a store with no wildcard index.
   * Yields `{ field, listed, term, suffixStart, key }`: the field as the Tables view names it (a heading level as stored; `listed` false when it is
   * not a field this session lists), the term's stored
   * value, where the rotation's suffix begins in it, and the rotation's stored key.
   * @param {string} [fragment]  only rotations starting with this; '' lists every rotation
   * @param {{signal?: AbortSignal}} [options]
   */
  async *enumerateRotations(fragment = '', options = {}) {
    if (!this.hasWildcardIndex) return;
    const signal = signalOf(options);
    const pastSeparator = String.fromCharCode(TERM_SEPARATOR.charCodeAt(0) + 1);
    // U+FFFF bounds the whole family: every rotation key begins with a shortcut-number character, all of which lie below it.
    const high = '￿';
    const stored = fragment ? IndexSortable.stripForS3(fragment) : '';
    let low = '';
    for (let fields = 0; fields < MAX_ROTATION_FIELDS; ++fields) {
      throwIfAborted(signal);
      let first = null;
      // ONE key is read to learn the next field's portion, then the enumerator is abandoned; the seek below skips the rest of that field.
      for await (const [key] of mergedRange(this.store, 'wildcard', this.typeNumber, low, high, { signal, maxPages: 4 })) { first = key; break; }
      if (first === null) return;
      const separator = first.indexOf(TERM_SEPARATOR);
      if (separator <= 0) return;   // not a rotation key, so nothing after it can be read as one
      const portion = first.slice(0, separator);
      low = portion + pastSeparator;
      const field = await this.#fieldOfPortion(portion, signal);
      if (field === null) continue;   // a portion no registered prefix names is skipped, as the field listing skips it
      const prefix = portion + TERM_SEPARATOR + stored;
      for await (const [key] of mergedRange(this.store, 'wildcard', this.typeNumber, prefix, low, { signal, maxPages: Infinity })) {
        if (!key.startsWith(prefix)) break;
        const rotation = tryUnrotate(key);
        if (!rotation) continue;
        yield { field: field.path, listed: field.listed, term: rotation.termKey.slice(separator + 1), suffixStart: rotation.suffixStart, key };
      }
    }
  }

  // The field a stored property portion names, as this session lists fields: the registered prefix (in the model's spelling) and its data suffix,
  // less a words property's `.words`. Null when the number names no registered prefix.
  async #fieldOfPortion(portion, signal) {
    const lead = compact.tryDecode(portion);
    if (!lead) return null;
    const name = this.shortcutNames[lead.value];
    if (typeof name !== 'string') return null;
    const path = (name.endsWith('.words') ? name.slice(0, -'.words'.length) : name) + portion.slice(lead.consumed);
    return { path, listed: this.field(path) !== undefined };
  }

  /**
   * Streams every POSTING of `field`'s terms (RecordCollection.EnumerateTermPostingsAsync): term by term in the order `enumerateTerms` lists them, each
   * term's postings in id order, with the frequency where the store keeps frequencies and the positions where it keeps positions — the frequency and
   * phrase indexes read as one table. STREAMED: a term's postings are read only when the caller reaches the term, and only the segment being yielded is
   * held. Each term is read by its stored key rather than encoded a second time. `Level` carries no data, as `postings` reports it.
   * Yields `{ term, stored, id, frequency, positions }` (`term` in the written form `findIds` takes; `frequency` / `positions` null where not kept).
   * @param {string} field @param {string} [prefix]  only terms starting with this, in the written form (as `enumerateTerms` takes it)
   * @param {{signal?: AbortSignal}} [options]
   */
  async *enumeratePostings(field, prefix = '', options = {}) {
    field = this.canonicalPath(field);
    const signal = signalOf(options);
    if (field === 'Level') {
      for await (const [term] of this.enumerateTerms(field, prefix, { signal })) {
        for await (const segment of this.postings(field, term, { signal })) yield* postingRows(term, term, segment, false, false);
      }
      return;
    }
    const portion = this.portionOf(field);
    if (portion === null) return;
    const head = portion + TERM_SEPARATOR;
    const depth = this.keepsPositions ? READ_DEPTH.phrase : READ_DEPTH.frequency;
    for await (const { term, stored } of this.#termRuns(field, prefix, { signal })) {
      for await (const segment of this.#keyPostings(head + stored, signal, depth)) yield* postingRows(term, stored, segment, this.keepsFrequencies, this.keepsPositions);
    }
  }

  /**
   * The values `entry` holds at `field`, as strings, as the index read them (FsEntry's property; a map entry `Json.<key>` its list; `Headings.N` the
   * heading at stored level N): what a POSSIBLE wildcard match is checked against. Empty when it holds none.
   * @param {object} entry  a session Entry
   * @param {string} field
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<string[]>}
   */
  async fieldValues(entry, field, options) {
    const d = entry?.raw;
    if (!d) return [];
    field = this.canonicalPath(field);
    const list = (v) => (v === null || v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
    const dot = field.indexOf('.');
    if (dot > 0) {
      const root = field.slice(0, dot);
      const key = field.slice(dot + 1);
      const map = d[root];
      if (!map || typeof map !== 'object') return [];
      return list(map[key] ?? memberIgnoringCaseOf(map, key));
    }
    return list(d[field]);
  }

  async *enumerateTerms(field, prefix = '', options = {}) {
    field = this.canonicalPath(field);
    const max = options?.max ?? Infinity;
    if (!(max > 0)) return;
    let yielded = 0;
    for await (const { term, stored, runs } of this.#termRuns(field, prefix, options)) {
      yield [options?.stored ? stored : term, countRuns(runs)];
      if (++yielded >= max) return;
    }
  }

  // Every term of one STORED field matching `prefix` (and after `after`), ascending: { term (written form), stored (sortable spelling), runs }.
  async *#termRuns(field, prefix = '', options = {}) {
    const signal = signalOf(options);
    const after = options?.after;
    const info = this.field(field);
    const portion = this.portionOf(field);
    if (!info || portion === null) return;
    const head = portion + TERM_SEPARATOR;
    // Strings seek straight to the prefix (their stored order IS their text order); numbers and dates are stored encoded, so their prefix is
    // matched on the decoded text over the whole field, bounded.
    const textual = info.valueType === 'string';
    const encodedPrefix = textual ? IndexSortable.stripForS3(prefix ?? '') : '';
    let from = head + encodedPrefix;
    if (after !== undefined && after !== null) {
      const encodedAfter = textual ? IndexSortable.stripForS3(String(after)) : encodeTermValue(info.valueType, after);
      if (encodedAfter !== null && head + encodedAfter >= from) from = head + encodedAfter + String.fromCharCode(1);   // past every bucket of `after`
    }
    const to = portion + String.fromCharCode(TERM_SEPARATOR.charCodeAt(0) + 1);
    let current = null, runs = [], scanned = 0;
    const maxScan = options?.maxScan ?? MAX_TERMS_SCAN;
    // The term just completed, or null when it has no ids left (merged away) or misses a numeric prefix.
    const completed = () => {
      if (current === null || countRuns(runs) === 0) return null;
      const stored = current.slice(head.length);
      const term = decodeTermValue(info.valueType, stored);
      if (!textual && prefix && !term.startsWith(prefix)) return null;
      return { term, stored, runs };
    };
    for await (const [key, value] of this.#indexRange(from, to, { signal, maxPages: Infinity })) {
      if (++scanned > maxScan) break;
      const nul = key.indexOf(POSTING_SEPARATOR);
      const term = nul < 0 ? key : key.slice(0, nul);
      if (textual && !term.startsWith(head + encodedPrefix)) break;
      if (term !== current) {
        const done = completed();
        if (done) yield done;
        current = term; runs = [];
      }
      runs = appendRuns(runs, checkSafeRuns(value));
    }
    const done = completed();
    if (done) yield done;
  }

  allIds(typeScope, options) {
    const session = this;
    const type = typeScope?.schemaType ?? null;
    if (type === null) {
      return {
        size: session.recordCount ?? null,
        /** The record count, from postings (see `recordTotal`); null when the store cannot say it that way. */
        count(opts) { return session.recordTotal(signalOf(opts ?? options)); },
        async page(after, max, opts) {
          const signal = signalOf(opts ?? options);
          const out = [];
          const from = after === null || after === undefined ? undefined : after + 1;
          // KEYS only: each entry's kind (a tombstone is not an id) from its block's first byte, never its record decoded.
          for await (const [key] of mergedRange(session.store, 'record', session.typeNumber, from, undefined, { signal, maxPages: Infinity, kinds: true })) {
            if (typeof key !== 'number') throw new RangeError('a record id past 2^53 cannot be a JS number');
            out.push(key);
            if (out.length >= max) break;
          }
          return out;
        },
        async *[Symbol.asyncIterator]() {
          for await (const [key] of mergedRange(session.store, 'record', session.typeNumber, undefined, undefined, { maxPages: Infinity, kinds: true })) yield key;
        },
      };
    }
    let list = null;
    const load = async (signal) => {
      if (list) return list;
      const files = await session.findIds('SchemaType', type, signal);
      let runs = files.ids.map((id) => [id, id]);
      for (const id of files) runs = unionRuns(runs, await session.postingRuns(await session.#termKey('ParentFolderId', String(id)), signal));
      list = expandIds(runs, MAX_EXPAND_IDS);
      return list;
    };
    const stream = {
      size: null,
      async page(after, max, opts) {
        const ids = await load(signalOf(opts ?? options));
        stream.size = ids.length;
        const from = after === null || after === undefined ? 0 : lowerBound(ids, after + 1);
        return ids.slice(from, from + Math.max(0, max | 0));
      },
      async *[Symbol.asyncIterator]() { for (const id of await load()) yield id; },
    };
    return stream;
  }

  /**
   * (2026-11-18) Statistic `statisticName` of time series `seriesName` over [from, to), every source in one series under its preferred view, at the
   * finest step that keeps it to `maxPoints` points (src/session/statistics.js `readStatistic`, the model's ReadStatisticAsync); null when the store holds
   * no such series or statistic.
   * @param {string} seriesName
   * @param {string} statisticName
   * @param {Date|number} from
   * @param {Date|number} to
   * @param {number} maxPoints
   * @param {{ signal?: AbortSignal }} [options]
   */
  async readStatistic(seriesName, statisticName, from, to, maxPoints, options = {}) {
    const series = this.timeSeries.find((candidate) => candidate.name === seriesName);
    return series ? readStatistic(this.store, series, statisticName, from, to, maxPoints, options) : null;
  }

  /**
   * (2026-12-01) The span statistic `statisticName` of time series `seriesName` covers (every statistic's when null): `{ from, to }`, epoch
   * milliseconds, the earliest slot's start and the latest slot's end holding a sample (src/store/timeseries.js `sampleExtent`, the model's
   * GetStatisticExtentAsync); null when the store holds no such series or statistic, or no sample of it.
   * @param {string} seriesName
   * @param {string|null} statisticName
   * @param {{ signal?: AbortSignal }} [options]
   */
  async statisticExtent(seriesName, statisticName, options = {}) {
    const series = this.timeSeries.find((candidate) => candidate.name === seriesName);
    if (!series) return null;
    const statistics = statisticName === null || statisticName === undefined ? series.statistics : series.statistics.filter((statistic) => statistic.name === statisticName);
    let from = null, to = null;
    for (const statistic of statistics) {
      const extent = await sampleExtent(this.store, series, statistic.id, options);
      if (!extent) continue;
      if (from === null || extent.from < from) from = extent.from;
      if (to === null || extent.to > to) to = extent.to;
    }
    return from === null ? null : { from, to };
  }

  /**
   * (2026-11-19) The store's saved statistic views, by name: its `ExplorerViews` table's records that read as views (src/session/statistics.js
   * `readStatisticViews`, the model's GetStatisticViewsAsync); none when the store has no such table.
   * @param {{ signal?: AbortSignal }} [options]
   */
  async statisticViews(options = {}) { return readStatisticViews(this.tables, options); }

  // ---- the store's own description (2026-12-23; the Database info page, src/session/storefacts.js) -----------------------------------------

  /**
   * Where the store is, as it was opened: a local folder's name (never its path, which the browser does not give), else the URL. What the info page
   * shows as its location, and the folder name its default title falls back to.
   * @returns {string}
   */
  get location() { return this.files.source ? this.files.source.name : String(this.url ?? ''); }

  /**
   * An explorer SETTING beside the store's data (`explorer/{name}` on the store's root, the console explorer's side-object prefix: `about.json`, the
   * store's title and description), or null when there is none or it is larger than `maxBytes` (default SIDE_OBJECT_BYTES). One read, by name.
   * @param {string} name  one path segment
   * @param {{ signal?: AbortSignal, maxBytes?: number }} [options]
   * @returns {Promise<Uint8Array|null>}
   */
  async sideObject(name, options = {}) {
    const path = sideObjectPath(name);
    // A .json setting is now stored as JSON, a plain file; one written before 2026-12-23 (or a text cache) was stored as text, which a store's files keep in a version folder
    const bytes = await this.files.get(path, { signal: signalOf(options), mimeCandidates: SIDE_OBJECT_TYPES });
    return bytes && bytes.length <= (options.maxBytes ?? SIDE_OBJECT_BYTES) ? bytes : null;
  }

  /**
   * One listing of the whole store (src/store/census.js `takeCensus`): its objects by area and kind, and its oldest and newest object; null where its host
   * cannot list.
   * @param {{ signal?: AbortSignal, onProgress?: (objects: number) => void }} [options]
   */
  async census(options = {}) { return takeCensus(this.files, { signal: signalOf(options), onProgress: options.onProgress }); }

  /**
   * How many document records the store holds, from the index: every record carries exactly ONE ParentFolderId (a non-nullable long, indexed
   * whole-value), so the ParentFolderId postings' counts sum to the record count — a few hundred terms' runs (CorpusL: 561 terms, 8 ms, no
   * record page) where counting the Record family's keys reads every record page (CorpusL: 63 pages, 4.8 s). Checked equal to the key count on
   * every store under test. Null for a store that does not index ParentFolderId. Cached.
   */
  async recordTotal(signal) {
    if (this.recordCount !== undefined) return this.recordCount;
    if (!this.shortcutNames.includes('ParentFolderId')) return null;
    return this.#shared(this.inflight, 'records', async (sig) => {
      let total = 0;
      for await (const [, count] of this.enumerateTerms('ParentFolderId', '', { signal: sig, maxScan: MAX_FIELD_SCAN })) {
        if (typeof count !== 'number') return null;
        total += count;
      }
      this.recordCount = total;
      return total;
    }, signal);
  }

  // ---- records -----------------------------------------------------------------------------------------------------------------------

  async #fsEntry(id, signal) {
    if (!Number.isSafeInteger(id)) return null;
    const cached = this.recordCache.get(id);
    if (cached !== undefined) return cached;
    return this.#shared(this.inflight, `r${id}`, async (sig) => {
      const data = fsEntryOf(await mergedGet(this.store, 'record', this.typeNumber, id, sig)) ?? null;
      this.recordCache.set(id, data);
      return data;
    }, signal);
  }

  // One computation per key while it is in flight: concurrent callers (a records() batch whose pieces share sections) share it instead of each
  // decoding the same pages again. The first caller's signal runs it; a caller whose own signal is still live retries once if that one aborted.
  async #shared(map, key, compute, signal) {
    let p = map.get(key);
    if (!p) {
      p = compute(signal).finally(() => { if (map.get(key) === p) map.delete(key); });
      map.set(key, p);
      return p;
    }
    try {
      return await p;
    } catch (e) {
      if (e?.name !== 'AbortError' || signal?.aborted) throw e;
      return compute(signal);
    }
  }

  async record(id, options) {
    const signal = signalOf(options);
    const data = await this.#fsEntry(id, signal);
    if (!data) return null;
    return this.#entry(id, data, signal, true);
  }

  async records(ids, options) {
    const list = (ids ?? []).slice(0, 10_000);
    // A few at a time, in the caller's order: a hit page spread over dozens of 40 MB record pages then reads each page while the records that
    // want it (and their sections) are being read, instead of a hundred concurrent reads cycling every page through the cache and out again.
    const out = new Array(list.length);
    let next = 0;
    const worker = async () => { while (next < list.length) { const k = next++; out[k] = await this.record(list[k], options); } };
    await Promise.all(Array.from({ length: Math.min(RECORD_CONCURRENCY, list.length) }, worker));
    return out;
  }

  async #entry(id, d, signal, withAddress = false) {
    const storeLevel = d.Level ?? null;
    const isFolder = !!d.IsFolder;
    const isFile = !isFolder && storeLevel === DOCUMENT_LEVEL;
    const isPiece = !isFolder && storeLevel !== null && storeLevel !== DOCUMENT_LEVEL;
    const json = d.Json ?? null;
    const first = (k) => (json && Array.isArray(json[k]) && json[k].length ? String(json[k][0]) : null);
    const isTrue = (k) => !!(json && Array.isArray(json[k]) && json[k].some((v) => String(v).toLowerCase() === 'true'));
    const text = d.Text ?? (isPiece ? d.Preview ?? '' : '');
    const kind = isFolder ? 'folder' : isFile ? 'file' : isPiece ? (storeLevel > BODY_LEVEL ? 'heading' : 'body') : 'file';
    // the level as stored, counted up from the bottom; a file or folder the document level
    const level = isFolder || isFile ? DOCUMENT_LEVEL : kind === 'heading' ? storeLevel : BODY_LEVEL;
    // how deep a heading sits in its document (1 its outermost): what an indent, a heading's size and an address count; 0 for anything else
    const depth = kind === 'heading' ? await this.nestingDepth(d.ParentFolderId, storeLevel, signal) : 0;
    const hiddenExplicit = isTrue('hidden');
    return {
      id, kind, level, storeLevel, depth,
      tumbler: d.Tumbler ?? null, address: isPiece && withAddress ? await this.addressOf(id, signal) : null,
      sectionId: d.SectionId ?? null, parentFolderId: d.ParentFolderId ?? null,
      documentId: isPiece ? d.ParentFolderId ?? null : isFile ? id : null,
      fileName: d.FileName ?? '', extension: d.Extension ?? '',
      path: isFile || isFolder ? await this.pathOf(id, d, signal) : null,
      schemaType: d.SchemaType ?? null, size: d.Size ?? null,
      lastModifiedUtc: d.LastModifiedUtc ?? null,
      text: String(text ?? ''),
      reference: d.Reference ?? null, anchor: d.Anchor ?? null,
      hidden: hiddenExplicit || isTrue('popup'), popup: isTrue('popup'),
      hiddenExplicit, hiddenReason: hiddenExplicit ? 'hidden' : isTrue('popup') ? 'popup' : null,
      pre: String(text ?? '').includes('\n') && String(text).includes('│'),   // a laid-out table (DocumentToc.IsTable); verse has lines but no cells
      toc: first('toc'), json, headings: d.Headings ?? null, links: d.Links ?? null, styles: d.Styles ?? null,
      blob: typeof d.Blob === 'string' && d.Blob !== '' ? d.Blob : null,
      raw: d,
    };
  }

  /**
   * A document's path relative to `sourceRoot`, '/' separators — FsPath minus its base (what a picture's target resolves against). A piece id
   * answers its file's path.
   * @param {number} docId  a file id (or a piece's)
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<string|null>} null for an unknown id
   */
  async documentPath(docId, options) {
    const signal = signalOf(options);
    let id = docId;
    let d = await this.#fsEntry(id, signal);
    // A piece names its FILE through ParentFolderId; bounded, because a piece under a piece is corruption rather than an impossibility.
    for (let hop = 0; d && !d.IsFolder && d.Level !== undefined && d.Level !== null && d.Level !== DOCUMENT_LEVEL && hop < MAX_DEPTH; ++hop) {
      id = d.ParentFolderId;
      d = await this.#fsEntry(id, signal);
    }
    return d ? this.pathOf(id, d, signal) : null;
  }

  /** A file's (or folder's) path relative to its source root, '/' separators (FsPath without the absolute prefix). Cached, bounded depth. */
  async pathOf(id, data, signal) {
    if (this.pathCache.has(id)) return this.pathCache.get(id);
    const names = [];
    let d = data;
    for (let depth = 0; d && depth < MAX_DEPTH; ++depth) {
      if (d.ParentFolderId === -1 || d.ParentFolderId === undefined || d.ParentFolderId === null) break;   // a source root: its name is absolute
      names.unshift((d.FileName ?? '') + (d.Extension ?? ''));
      d = await this.#fsEntry(d.ParentFolderId, signal);
    }
    const path = names.join('/');
    if (this.pathCache.size > 4096) this.pathCache.clear();
    this.pathCache.set(id, path);
    return path;
  }

  /**
   * Document `fileId`'s outermost stored heading level, from which a heading's nesting depth counts — see the header ("levels").
   * @returns {Promise<number>}
   */
  async outermostLevel(fileId, signal) {
    if (this.ladderCache.has(fileId)) return this.ladderCache.get(fileId);
    const file = await this.#fsEntry(fileId, signal);
    let top;
    if (file && /-L\d{1,4}$/.test(file.FileName ?? '')) top = this.maxStoredLevel;
    else {
      const children = await this.#section(fileId, signal);
      top = children.reduce((m, c) => (c.level > 0 && c.level < DOCUMENT_LEVEL ? Math.max(m, c.level) : m), 0) || this.maxStoredLevel;
    }
    this.ladderCache.set(fileId, top);
    return top;
  }

  /** How deep stored level `storeLevel` sits in document `fileId`: 1 for its outermost heading level (an address's segment count, an indent). */
  async nestingDepth(fileId, storeLevel, signal) {
    if (!(storeLevel > 0) || storeLevel >= DOCUMENT_LEVEL) return storeLevel >= DOCUMENT_LEVEL ? DOCUMENT_LEVEL : BODY_LEVEL;
    const top = await this.outermostLevel(fileId, signal);
    return Math.max(1, top - storeLevel + 1);
  }

  /**
   * A piece's DISPLAY address (`1.2.1`), or null when it has none (not a piece, or a section chain that does not resolve). The store keeps no
   * address — FsEntry.Tumbler states order only, which is why FsPath.Leaf names a piece by its text — so it is derived from what IS stored,
   * the SectionId tree and the levels, by the address rule (shared/tumbler.js): replaying it over one section's lines
   * gives exactly the addresses it would give them in a replay of the whole document, because a section's own lines are the only ones
   * that touch the counters at its depth (a descendant is always deeper, and is truncated away by the next sibling). A part starts from its
   * file name's address (`1.2.1.3-L04.md`), so a set reads as one continuous address space. Cost: the piece's section chain (cached records)
   * and each section's line list — read once per section and kept (`addressCache`), the same reads the reading walk makes.
   * @param {number} id @param {AbortSignal} [signal] @returns {Promise<string|null>}
   */
  async addressOf(id, signal, depth = 0) {
    if (depth > MAX_DEPTH) return null;
    const d = await this.#fsEntry(id, signal);
    if (!d || d.IsFolder || d.Level === null || d.Level === undefined || d.Level === DOCUMENT_LEVEL) return null;
    const documentId = d.ParentFolderId;
    let sectionId = d.SectionId;
    if (sectionId === null || sectionId === undefined) return null;
    let parent = null;
    if (sectionId !== documentId) {
      const up = await this.#fsEntry(sectionId, signal);
      // A section link that leaves the document (a part continuing the previous part's heading) is this document's top, as #locate reads it.
      if (!up || up.ParentFolderId !== documentId || up.Level === DOCUMENT_LEVEL) sectionId = documentId;
      else parent = { id: sectionId, data: up };
    }
    let map = this.addressCache.get(sectionId);
    if (!map) map = await this.#shared(this.inflight, `a${sectionId}`, async (sig) => {
      let counters, headingDepth;
      if (parent) {
        const address = await this.addressOf(parent.id, sig, depth + 1);
        if (address === null) return new Map();
        counters = address.split('.').map(Number);
        headingDepth = await this.nestingDepth(documentId, parent.data.Level, sig);
      } else {
        ({ counters, headingDepth } = await this.#seedOf(documentId, sig));
      }
      const placed = await this.#placeSection(sectionId, counters, headingDepth, sig);
      this.addressCache.set(sectionId, placed);
      return placed;
    }, signal);
    return map.get(id) ?? null;
  }

  // A document's counters before its first piece: a PART is seeded with its file name's address (the first piece lands ON it); a whole document
  // starts empty. The address rule's own seeding (shared/tumbler.js).
  async #seedOf(documentId, signal) {
    const file = await this.#fsEntry(documentId, signal);
    const part = file ? parsePartName(`${file.FileName ?? ''}${file.Extension ?? ''}`) : null;
    const seed = part?.path.map(Number);
    if (!seed || seed.length === 0 || seed.length > MAX_TUMBLER_DEPTH || !seed.every((n) => Number.isSafeInteger(n) && n >= 1)) return { counters: [], headingDepth: 0 };
    seed[seed.length - 1] -= 1;
    return { counters: seed, headingDepth: seed.length - 1 };
  }

  // The address rule (shared/tumbler.js) over one section's lines, starting from the section's own address: Map(id → address).
  async #placeSection(sectionId, start, headingDepth, signal) {
    const lines = await this.#section(sectionId, signal);
    const map = new Map();
    const counters = start.slice();
    for (const line of lines) {
      const isHeading = line.level > 0 && line.level < DOCUMENT_LEVEL;
      let depth = isHeading ? await this.nestingDepth(line.documentId, line.level, signal) : headingDepth + 1;
      if (depth > MAX_TUMBLER_DEPTH) depth = MAX_TUMBLER_DEPTH;
      if (counters.length < depth) {
        while (counters.length < depth - 1) counters.push(1);   // a skipped level is padded with 1
        counters.push(1);
      } else {
        counters.length = depth;
        counters[depth - 1] += 1;
      }
      for (let i = 0; i < counters.length; ++i) if (counters[i] < 1) counters[i] = 1;
      map.set(line.id, counters.join('.'));
    }
    return map;
  }

  // ---- sections (DocumentToc.ReadSectionCoreAsync) -----------------------------------------------------------------------------------

  // The PIECES directly under `sectionId` (a heading, or a file for its top level), in tumbler order: [{ id, tumbler, level, documentId }].
  async #section(sectionId, signal) {
    const cached = this.sectionCache.get(sectionId);
    if (cached) return cached;
    return this.#shared(this.inflight, `s${sectionId}`, (sig) => this.#readSection(sectionId, sig), signal);
  }

  async #readSection(sectionId, signal) {
    const ids = await this.findIds('SectionId', String(sectionId), signal);
    if (ids.size > MAX_SECTION_CHILDREN) throw new RangeError(`section ${sectionId} has ${ids.size} children, past ${MAX_SECTION_CHILDREN}`);
    const lines = [];
    const data = await Promise.all(ids.ids.map((id) => this.#fsEntry(id, signal)));
    ids.ids.forEach((id, i) => {
      const d = data[i];
      if (!d || d.IsFolder || d.Level === null || d.Level === undefined || d.Level === DOCUMENT_LEVEL) return;   // the next part's FILE carries this SectionId too
      lines.push({ id, tumbler: d.Tumbler ?? '', level: d.Level, documentId: d.ParentFolderId });
    });
    lines.sort((a, b) => (a.tumbler < b.tumbler ? -1 : a.tumbler > b.tumbler ? 1 : a.id - b.id));
    this.sectionCache.set(sectionId, lines);
    return lines;
  }

  /**
   * The documents on the reel, in reading order: files with a tumbler of their own, by tumbler then id. Cached. DocumentToc.EnumerateDocumentsAsync
   * (the session overload), from the INDEX alone: every FILE is one Level term (the document level a piece never carries), and the Tumbler terms
   * in stored order are the reading order — a tumbler is carried by one document and by a piece of every other, so the file set says which id is
   * the document. No record is read: on CorpusL that is ~7 index pages instead of every one of the 64 record pages (267 MB) the files are spread
   * over. A folder carrying a tumbler (the model skips one when it reads it) has no pieces, so the reel steps over it as it does an empty file.
   */
  async documents(signal) {
    if (this.documentList) return this.documentList;
    return this.#shared(this.inflight, 'documents', async (sig) => {
      const fileRuns = await this.postingRuns(await this.#termKey('Level', String(DOCUMENT_LEVEL)), sig);
      const files = expandIds(fileRuns, MAX_EXPAND_IDS);
      const docs = [];
      for await (const { stored, runs } of this.#termRuns('Tumbler', '', { signal: sig, maxScan: MAX_FIELD_SCAN })) {
        if (stored.length === 0) continue;
        for (const [s, e] of runs) {
          // The files inside this run: a binary search, then a walk while they last (a file set is thousands, a run can be millions).
          for (let i = lowerBound(files, s); i < files.length && files[i] <= e; ++i) docs.push({ id: files[i], tumbler: stored });
        }
        if (docs.length >= MAX_DOCUMENTS) break;
      }
      if (docs.length > MAX_DOCUMENTS) docs.length = MAX_DOCUMENTS;
      this.documentList = docs;
      return docs;
    }, signal);
  }

  // ---- reading order (DocumentCursor frames over the section tree) ------------------------------------------------------------------

  // Where `id` sits: the frames from its document's top level down to it — [{ lines, index }], or null when it is not a piece on the reel.
  async #locate(id, signal) {
    const chain = [];
    let at = id;
    let data = await this.#fsEntry(at, signal);
    if (!data || data.IsFolder || data.Level === null || data.Level === undefined || data.Level === DOCUMENT_LEVEL) return null;
    const documentId = data.ParentFolderId;
    for (let depth = 0; depth < MAX_DEPTH; ++depth) {
      chain.unshift(at);
      const parent = data.SectionId;
      if (parent === null || parent === undefined) return null;
      if (parent === documentId) break;
      at = parent;
      data = await this.#fsEntry(at, signal);
      // A section link that leaves the document (a part continuing the previous part's heading) ends the chain at this document's top.
      if (!data || data.ParentFolderId !== documentId || data.Level === DOCUMENT_LEVEL) break;
    }
    const frames = [];
    let parent = documentId;
    for (const step of chain) {
      const lines = await this.#section(parent, signal);
      const index = lines.findIndex((l) => l.id === step);
      if (index < 0) return null;
      frames.push({ lines, index });
      parent = step;
    }
    return { documentId, frames };
  }

  static #place(line) { return { id: line.id, documentId: line.documentId, tumbler: line.tumbler }; }

  async #mayDescend(line, signal, level) {
    if (!(line.level > 0)) return null;   // body text is never descended into
    if (level !== undefined && !(line.level > level)) return null;   // under the collapsed level, nothing the outline keeps
    const content = await this.#section(line.id, signal);
    return content.length ? content : null;
  }

  // Collapsed to stored `level`, a line under it (body text, or a heading of a smaller level) is neither listed nor opened, and neither is
  // anything under it. A step passes over a run of them inside the section already in hand instead of spending one outline step on each: a
  // flat document's thousands of top-level paragraphs used up a backward read's step budget, which ended the read with nothing found.
  async #isOutlineLine(line, signal, level) {
    if (level === undefined) return true;
    return line.level > 0 && line.level >= level;
  }

  // The nearest index at or past `from`, walking `dir`, whose line is one the outline keeps; -1 when none. Bounded by the section's length.
  async #outlineIndex(lines, from, dir, signal, level) {
    for (let i = from; i >= 0 && i < lines.length; i += dir) if (await this.#isOutlineLine(lines[i], signal, level)) return i;
    return -1;
  }

  async #stepForward(cursor, signal, level) {
    const top = cursor.frames[cursor.frames.length - 1];
    const content = await this.#mayDescend(top.lines[top.index], signal, level);
    const first = content ? await this.#outlineIndex(content, 0, +1, signal, level) : -1;
    if (first >= 0) { cursor.frames.push({ lines: content, index: first }); return true; }
    for (let f = cursor.frames.length - 1; f >= 0; --f) {
      const frame = cursor.frames[f];
      const next = await this.#outlineIndex(frame.lines, frame.index + 1, +1, signal, level);
      if (next >= 0) { frame.index = next; cursor.frames.length = f + 1; return true; }
    }
    // Past the document's end: the next document on the reel with any pieces.
    const docs = await this.documents(signal);
    let d = docs.findIndex((x) => x.id === cursor.documentId);
    for (let tries = 0; tries < 256 && ++d > 0 && d < docs.length; ++tries) {
      const lines = await this.#section(docs[d].id, signal);
      if (lines.length) {
        // A document with nothing at the level is still a step, onto its last line, so the caller's budget counts it and the next step leaves it.
        const at = await this.#outlineIndex(lines, 0, +1, signal, level);
        cursor.documentId = docs[d].id;
        cursor.frames = [{ lines, index: at >= 0 ? at : lines.length - 1 }];
        return true;
      }
    }
    return false;
  }

  async #descendToLast(cursor, signal, level) {
    for (let depth = 0; depth < MAX_DEPTH; ++depth) {
      const top = cursor.frames[cursor.frames.length - 1];
      const content = await this.#mayDescend(top.lines[top.index], signal, level);
      if (!content) return;
      const last = await this.#outlineIndex(content, content.length - 1, -1, signal, level);
      if (last < 0) return;   // nothing under the heading reaches the level: the heading itself is the last line there
      cursor.frames.push({ lines: content, index: last });
    }
  }

  async #stepBack(cursor, signal, level) {
    const top = cursor.frames[cursor.frames.length - 1];
    if (top.index > 0) {
      const previous = await this.#outlineIndex(top.lines, top.index - 1, -1, signal, level);
      if (previous >= 0) { top.index = previous; await this.#descendToLast(cursor, signal, level); return true; }
      // Nothing before it in this section reaches the level: stepping out (or into the previous document) is the next step.
    }
    if (cursor.frames.length > 1) { cursor.frames.pop(); return true; }
    const docs = await this.documents(signal);
    let d = docs.findIndex((x) => x.id === cursor.documentId);
    for (let tries = 0; tries < 256 && --d >= 0; ++tries) {
      const lines = await this.#section(docs[d].id, signal);
      if (lines.length) {
        // A document with nothing at the level is still a step, onto its first line, so the caller's budget counts it and the next step leaves it.
        const at = await this.#outlineIndex(lines, lines.length - 1, -1, signal, level);
        cursor.documentId = docs[d].id;
        cursor.frames = [{ lines, index: at >= 0 ? at : 0 }];
        if (at >= 0) await this.#descendToLast(cursor, signal, level);
        return true;
      }
    }
    return false;
  }

  static #current(cursor) { const top = cursor.frames[cursor.frames.length - 1]; return top.lines[top.index]; }

  async #firstOf(documentIndex, signal, last = false) {
    const docs = await this.documents(signal);
    const step = last ? -1 : 1;
    for (let d = documentIndex, tries = 0; d >= 0 && d < docs.length && tries < MAX_DOCUMENTS; d += step, ++tries) {
      const lines = await this.#section(docs[d].id, signal);
      if (!lines.length) continue;
      const cursor = { documentId: docs[d].id, frames: [{ lines, index: last ? lines.length - 1 : 0 }] };
      if (last) await this.#descendToLast(cursor, signal);
      return cursor;
    }
    return null;
  }

  async first(options) {
    const c = await this.#firstOf(0, signalOf(options));
    return c ? StoreSession.#place(StoreSession.#current(c)) : null;
  }

  async last(options) {
    const signal = signalOf(options);
    const docs = await this.documents(signal);
    const c = await this.#firstOf(docs.length - 1, signal, true);
    return c ? StoreSession.#place(StoreSession.#current(c)) : null;
  }

  async next(id, options) {
    const signal = signalOf(options);
    const c = await this.#locate(id, signal);
    if (!c) return null;
    return (await this.#stepForward(c, signal)) ? StoreSession.#place(StoreSession.#current(c)) : null;
  }

  async previous(id, options) {
    const signal = signalOf(options);
    const c = await this.#locate(id, signal);
    if (!c) return null;
    return (await this.#stepBack(c, signal)) ? StoreSession.#place(StoreSession.#current(c)) : null;
  }

  async seek(target, options) {
    const signal = signalOf(options);
    const docs = await this.documents(signal);
    const docIndex = (fileId) => docs.findIndex((d) => d.id === fileId);
    if (target?.id !== undefined) {
      const c = await this.#locate(target.id, signal);
      if (c) return StoreSession.#place(StoreSession.#current(c));
      const i = docIndex(target.id);
      if (i < 0) return null;
      const f = await this.#firstOf(i, signal);
      return f && f.documentId === target.id ? StoreSession.#place(StoreSession.#current(f)) : null;
    }
    const fileId = target?.documentId ?? target?.last;
    const i = docIndex(fileId);
    if (i < 0) return null;
    const lines = await this.#section(fileId, signal);
    if (!lines.length) return null;
    const cursor = { documentId: fileId, frames: [{ lines, index: target?.last !== undefined ? lines.length - 1 : 0 }] };
    if (target?.last !== undefined) await this.#descendToLast(cursor, signal);
    return StoreSession.#place(StoreSession.#current(cursor));
  }

  async window(id, options = {}) {
    const signal = signalOf(options);
    const before = Math.min(WINDOW_CAP, Math.max(0, options.before ?? 0));
    const after = Math.min(WINDOW_CAP, Math.max(0, options.after ?? 0));
    const c = await this.#locate(id, signal);
    if (!c) return { places: [], index: -1, atStart: false, atEnd: false };
    const back = { documentId: c.documentId, frames: c.frames.map((f) => ({ ...f })) };
    const earlier = [];
    let atStart = false, atEnd = false;
    for (let i = 0; i < before; ++i) {
      if (!(await this.#stepBack(back, signal))) { atStart = true; break; }
      earlier.push(StoreSession.#place(StoreSession.#current(back)));
    }
    const places = earlier.reverse();
    const index = places.length;
    places.push(StoreSession.#place(StoreSession.#current(c)));
    for (let i = 0; i < after; ++i) {
      if (!(await this.#stepForward(c, signal))) { atEnd = true; break; }
      places.push(StoreSession.#place(StoreSession.#current(c)));
    }
    if (before === 0) atStart = !(await this.#peekBack(id, signal));
    if (after === 0) atEnd = !(await this.#peekForward(id, signal));
    return { places, index, atStart, atEnd };
  }

  async #peekBack(id, signal) { return (await this.previous(id, signal)) !== null; }
  async #peekForward(id, signal) { return (await this.next(id, signal)) !== null; }

  // ---- structure ---------------------------------------------------------------------------------------------------------------------

  async outline(options = {}) {
    if (options.before !== undefined) return this.#outlineBefore(options);
    const signal = signalOf(options);
    // collapsed to stored level L: the headings at L and above (levels count up from the bottom); no level, every heading
    const bound = Number.isFinite(options.level) ? options.level : undefined;
    const least = bound ?? 1;
    const max = Math.min(OUTLINE_CAP, Math.max(1, options.max ?? 200));
    let cursor;
    if (options.from !== null && options.from !== undefined) {
      cursor = await this.#locate(options.from, signal);
      if (!cursor) {
        const docs = await this.documents(signal);
        const i = docs.findIndex((d) => d.id === options.from);
        cursor = i < 0 ? null : await this.#firstOf(i, signal);
      }
    } else cursor = await this.#firstOf(0, signal);
    const entries = [];
    for (let steps = 0; cursor && steps < max * 64 + 1024; ++steps) {
      const line = StoreSession.#current(cursor);
      if (line.level > 0 && line.level < DOCUMENT_LEVEL) {
        const level = line.level;
        if (level >= least) {
          if (entries.length >= max) return { entries, next: line.id };
          const d = await this.#fsEntry(line.id, signal);
          const e = await this.#entry(line.id, d, signal);
          entries.push({ id: line.id, level, depth: e.depth, label: e.toc ?? e.text, hidden: e.hidden, documentId: line.documentId });
        }
      }
      if (!(await this.#stepForward(cursor, signal, bound))) return { entries, next: null };
    }
    return { entries, next: cursor ? StoreSession.#current(cursor).id : null };
  }

  // The backward read: the walk stepped BACK from `before`, never descending past the level asked for — so a step up in a collapsed view costs
  // the headings in between, not the body under them or beside them. `before` null = from the corpus end (the last place itself counts).
  async #outlineBefore(options) {
    const signal = signalOf(options);
    const bound = Number.isFinite(options.level) ? options.level : undefined;
    const least = bound ?? 1;
    const max = Math.min(OUTLINE_CAP, Math.max(1, options.max ?? 200));
    let cursor = null, inclusive = !!options.inclusive;
    if (options.before === null) {
      const docs = await this.documents(signal);
      cursor = await this.#firstOf(docs.length - 1, signal, true);
      inclusive = true;
    } else {
      cursor = await this.#locate(options.before, signal);
      if (!cursor) {
        // A FILE: before its first place.
        const docs = await this.documents(signal);
        const i = docs.findIndex((d) => d.id === options.before);
        cursor = i < 0 ? null : await this.#firstOf(i, signal);
        inclusive = false;
      }
    }
    const found = [];   // nearest first
    let lastExamined = null;
    if (cursor && !inclusive && !(await this.#stepBack(cursor, signal, bound))) cursor = null;
    for (let steps = 0; cursor && steps < max * 64 + 1024; ++steps) {
      const line = StoreSession.#current(cursor);
      lastExamined = line.id;
      if (line.level > 0 && line.level < DOCUMENT_LEVEL) {
        const level = line.level;
        if (level >= least) {
          if (found.length >= max) { const previous = found[found.length - 1].id; return { entries: found.reverse(), previous }; }
          const e = await this.#entry(line.id, await this.#fsEntry(line.id, signal), signal);
          found.push({ id: line.id, level, depth: e.depth, label: e.toc ?? e.text, hidden: e.hidden, documentId: line.documentId });
        }
      }
      if (!(await this.#stepBack(cursor, signal, bound))) { cursor = null; break; }
    }
    // Stopped by the step bound rather than the corpus start: the next page back resumes just before the last place examined.
    return { entries: found.reverse(), previous: cursor ? lastExamined : null };
  }

  async sectionOf(id, options) { return (await this.#fsEntry(id, signalOf(options)))?.SectionId ?? null; }

  async childrenOf(id, options) { return this.findIds('SectionId', String(id), options); }

  /** The documents' FILE ids in reading order, from the index alone (see documents()). */
  async documentIds(options) { return (await this.documents(signalOf(options))).map((d) => d.id); }

  /**
   * Where `id` sits in reading order, from COUNTS and the piece's own tumbler — no walk. The pieces of every document before this one on the
   * reel (each a ParentFolderId posting count, straight from the runs), plus the piece's ordinal within its document read back out of its
   * tumbler: a sync mints a document's tumblers in ONE Tumbler.Sequence(count) call (DocumentOrder.Place), whose slots are an arithmetic
   * progression, so the ordinal is the inverse of that progression (`tumblerOrdinal`). `exact` says the inverse landed on a whole slot of a
   * sequence of the document's current size; otherwise (a document edited since, whose inserted pieces took Split tumblers) the ordinal is the
   * tumbler's fraction of the sequence's span, scaled to the count — an estimate that is off by at most the edits.
   */
  async position(id, options) {
    const signal = signalOf(options);
    const data = await this.#fsEntry(id, signal);
    if (!data) return null;
    const isFile = data.Level === DOCUMENT_LEVEL;
    const fileId = isFile ? id : data.ParentFolderId;
    const docs = await this.documents(signal);
    let ordinal = 0, of = 0, found = false, exact = true;
    for (const doc of docs) {
      const n = await this.#pieceCount(doc.id, signal);
      if (doc.id === fileId) {
        found = true;
        if (!isFile) {
          const within = tumblerOrdinal(data.Tumbler ?? '', n);
          ordinal += within.ordinal;
          exact = within.exact;
        }
      } else if (!found) ordinal += n;
      of += n;
    }
    return found ? { ordinal, of, exact } : null;
  }

  async #pieceCount(fileId, signal) {
    this.pieceCounts ??= new Map();
    if (!this.pieceCounts.has(fileId)) this.pieceCounts.set(fileId, countRuns(await this.postingRuns(await this.#termKey('ParentFolderId', String(fileId)), signal)));
    return this.pieceCounts.get(fileId);
  }

  /** The place at ordinal `n` — the inverse of `position` (the tumbler the document's Sequence minted for that slot, looked up), for the position bar's jump. */
  async placeAt(ordinal, options) {
    const signal = signalOf(options);
    const docs = await this.documents(signal);
    let n = Math.max(0, Math.floor(ordinal));
    for (const doc of docs) {
      const count = await this.#pieceCount(doc.id, signal);
      if (n < count) {
        const [carrying, pieces] = await Promise.all([this.findIds('Tumbler', tumblerAt(n, count), signal), this.findIds('ParentFolderId', String(doc.id), signal)]);
        const hit = carrying.ids.find((id) => pieces.has(id));
        if (hit !== undefined) return this.seek({ id: hit }, signal);
        // An edited document: fall back to the piece whose tumbler ordinal is nearest (bounded by the document's own size).
        return this.seek({ documentId: doc.id }, signal);
      }
      n -= count;
    }
    return this.last(signal);
  }

  // ---- files' copies: the database's file system (src/store/filesystem.js) ---------------------------------------------------------------
  // FsEntry.Blob is the PATH of the file's copy in the database's file system (`corpus/{source root id}/{path below it}`, FileCorpusLayout); every
  // member here takes that path.

  /**
   * The file at `path` in the database's file system (its entry in the file table), or null: `{ path, name, length, contentType, mediaType,
   * contentEncoding, createdUtc, modifiedUtc, version, reference }`. Cached, bounded.
   * @param {string} path
   * @returns {Promise<import('./filesystem.js').FileEntry|null>}
   */
  async blob(path, options) {
    if (typeof path !== 'string' || !path || !this.hasBlobs) return null;
    return this.fs.entry(path, signalOf(options));
  }

  // ---- saved stemming languages (src/store/stemming.js) ---------------------------------------------------------------------------------

  /**
   * (2026-11-04) The language(s) an optimize saved for `field` (`{ languages, guessed, reads, savedUtc }`), or null when the store saved none: the
   * `Field` term of the `~stemming` collection → the ids it narrows to → a point read each → type and field re-checked, the newest kept
   * (StemmingLanguageStore.ReadAsync). Read once per session and field by `detectStemmingLanguages`, which keeps the answer.
   * @param {string} field @param {{signal?: AbortSignal}} [options]
   */
  async savedStemmingLanguages(field, options) {
    const signal = signalOf(options);
    const typeNumber = this.store.typeNumber(STEMMING_LANGUAGES_TYPE);
    if (typeNumber < 0 || !this.hasCorpus) return null;
    const stored = storedSpelling(this.canonicalPath(field));
    const names = await this.store.shortcuts(STEMMING_LANGUAGES_TYPE, signal);
    const number = names.map((name) => (name === null ? null : modelSpelling(name))).indexOf('Field');
    if (number < 0) return null;
    const key = await boundTerm(compact.encode(number) + TERM_SEPARATOR + encodeTermValue('string', stored));
    const runs = await this.#postingRunsIn(typeNumber, key, signal);
    const records = [];
    // Normally one; two only when two writers saved at once. The index narrows; the re-check in newestFor decides.
    for (const recordId of firstIds(runs, 16)) records.push([recordId, storedLanguagesOf(await mergedGet(this.store, 'record', typeNumber, recordId, signal))]);
    return newestFor(records, ENTRY_TABLE, stored);
  }

  // The runs a stored term key's postings hold in any type's Index family (postingRuns, for another table).
  async #postingRunsIn(typeNumber, termKey, signal) {
    let runs = [];
    for await (const [key, value] of mergedRange(this.store, 'index', typeNumber, termKey + POSTING_SEPARATOR, termKey + TERM_SEPARATOR, { signal })) {
      if (key !== termKey && !key.startsWith(termKey + POSTING_SEPARATOR)) continue;
      runs = appendRuns(runs, checkSafeRuns(value));
    }
    return runs;
  }

  /**
   * A URL the browser fetches file `path`'s bytes from directly, when there is one: the server's file route (which answers ranges); from a local
   * folder an object URL of a Blob made of the folder's own files (made lazily, revoked once it falls out of a small bounded set). Null over a
   * plain HTTP store (no one object holds a file: blobSource says how to show it), or when there is no such file.
   */
  async blobUrl(path, options) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    if (this.filesRoute) return this.#routeUrl(d.path);
    if (!this.files.source) return null;
    const live = this.blobUrls.get(d.path);
    if (live) return live;
    const file = await this.blobFile(path, { signal }).catch((e) => { if (e?.name === 'TooLarge') return null; throw e; });
    if (!file) return null;
    const again = this.blobUrls.get(d.path);   // another caller made it while the file was put together
    if (again) return again;
    const url = URL.createObjectURL(file);
    for (const k of this.blobUrls.keys()) {
      if (this.blobUrls.size < BLOB_OBJECT_URLS) break;
      URL.revokeObjectURL(this.blobUrls.peek(k));
      this.blobUrls.delete(k);
    }
    this.blobUrls.set(d.path, url);
    return url;
  }

  // The server's file route for a path: each segment percent-encoded once (CorpusFileRoutes).
  #routeUrl(path) { return this.filesRoute + String(path).split('/').map((s) => encodeURIComponent(s)).join('/'); }

  /**
   * File `path`'s bytes as a Blob typed with its media type (an active type — a page, a script — as text/plain) — what a page hands
   * URL.createObjectURL (the caller owns that URL's lifetime). From a local folder SLICES of the folder's own chunk files where a chunk is stored as it
   * is (nothing read until the Blob is: any size), deflated chunks inflated; over HTTP the bytes, read chunk by chunk. Null when there is no such file;
   * rejects with an error named 'TooLarge' when it would hold more than the reader's in-memory cap (read it with blobRead / blobStream instead).
   */
  async blobFile(path, options) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    const parts = await this.fs.parts(d, { signal });
    if (!parts) throw Object.assign(new Error(`${d.name} is ${d.length} bytes, more than this page holds in memory at once`), { name: 'TooLarge' });
    return new Blob(parts, { type: safeMediaType(d.mediaType) });
  }

  /** A file's contents (Session.openContent): its copy, else a split document put back together from its pieces, else the corpus's own file. */
  async openContent(entry, options) {
    return openContentOf(this, entry, { corpusUrl: this.corpusUrl, signal: signalOf(options) });
  }

  /**
   * Where a file's bytes are shown from (Session.blobSource): `{url}` the server's file route (ranges answered); `{file}` a Blob — from a local folder
   * one made of the folder's own files (any size), over HTTP the bytes of a file of at most HTTP_FILE_BYTES; else `{stream}`, `{ length, contentType,
   * mediaType, type }` (`type` the one to hand the browser): too long to hold, read it through blobRead / blobStream (the display serves it to a
   * <video> through its service worker).
   */
  async blobSource(path, options) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    if (this.filesRoute) return { url: this.#routeUrl(d.path), retryAsFile: false };
    const parts = await this.fs.parts(d, { signal, ...(this.files.source ? {} : { maxInMemoryBytes: HTTP_FILE_BYTES }) });
    if (parts) return { file: new Blob(parts, { type: safeMediaType(d.mediaType) }) };
    return { stream: { length: d.length, contentType: d.contentType, mediaType: d.mediaType, type: safeMediaType(d.mediaType) } };
  }

  /**
   * The bytes [offset, offset + length) of file `path`, clamped to its length, read from only the chunks the window covers. Null when there is no such file.
   * @param {string} path @param {{offset?: number, length?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<Uint8Array|null>}
   */
  async blobRead(path, options = {}) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    return this.fs.read(d, { offset: options.offset, length: options.length, signal });
  }

  /** The same window as a ReadableStream, pulled a chunk at a time (cancelling it stops the reads), or null. */
  async blobStream(path, options = {}) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    return this.fs.stream(d, { offset: options.offset, length: options.length, signal });
  }

  /** A sequential, byte-bounded reader over file `path` (read(n) / done / total / close — src/session/content.js), or null when there is no such file. */
  async blobReader(path, options) {
    const signal = signalOf(options);
    const d = await this.blob(path, { signal });
    if (!d) return null;
    return this.fs.reader(d, signal);
  }

  /**
   * The FILE (or folder) record at a corpus path (relative to the source root, '/'-separated, not encoded) — FsPath run backwards: from the
   * source-root folder, per segment the ids whose FileName is the segment's name part ∩ the ids whose ParentFolderId is the folder so far, the
   * candidates read and matched on FileName + Extension (FsEntry's split: the extension from the last dot, a leading-dot name kept whole, a
   * folder whole). A store synced from WINDOWS (its source root is a drive or UNC path) matches without case when the exact name misses, by
   * reading that folder's children once (at most MAX_FOLDED_CHILDREN). Bounded depth; cached. Null when nothing is there.
   * @param {string} path
   * @returns {Promise<Entry|null>}
   */
  async entryAtPath(path, options) {
    const signal = signalOf(options);
    const segments = String(path ?? '').split('/').filter((s) => s !== '');
    if (!segments.length || segments.length > MAX_PATH_SEGMENTS || this.rootId === null) return null;
    const id = await this.#idAtPath(segments, signal);
    return id === null ? null : this.record(id, { signal });
  }

  async #idAtPath(segments, signal) {
    const whole = segments.join('/');
    const cached = this.pathIdCache.get(whole);
    if (cached !== undefined) return cached;
    let folderId = this.rootId;
    let at = 0;
    // The longest folder prefix already resolved: most pictures of a corpus share their folder.
    for (let k = segments.length - 1; k > 0; --k) {
      const hit = this.pathIdCache.get(segments.slice(0, k).join('/'));
      if (hit !== undefined) { if (hit === null) return null; folderId = hit; at = k; break; }
    }
    for (; at < segments.length; ++at) {
      const last = at === segments.length - 1;
      const id = await this.#childNamed(folderId, segments[at], !last, signal);
      this.pathIdCache.set(segments.slice(0, at + 1).join('/'), id);
      if (id === null) return null;
      folderId = id;
    }
    return folderId;
  }

  // The child of `folderId` whose leaf is `leaf`: a folder when `folder`, else a file (a last segment may still name a folder).
  async #childNamed(folderId, leaf, folder, signal) {
    const dot = leaf.lastIndexOf('.');
    // FsEntry: a folder keeps its whole name; a file splits at the LAST dot, a leading-dot name staying whole.
    const names = folder ? [leaf] : dot > 0 ? [leaf.slice(0, dot), leaf] : [leaf];
    const children = await this.#runsOf('ParentFolderId', String(folderId), signal);
    if (!children.length) return null;
    const leafOf = (d) => (d.FileName ?? '') + (d.IsFolder ? '' : d.Extension ?? '');
    for (const name of new Set(names)) {
      const runs = intersectRuns(await this.#runsOf('FileName', name, signal), children);
      for (const id of firstIds(runs, 64)) {
        const d = await this.#fsEntry(id, signal);
        if (d && leafOf(d) === leaf && (!folder || d.IsFolder)) return id;
      }
    }
    if (!/^([a-z]:[\\/]|[\\/]{2})/i.test(this.sourceRoot ?? '')) return null;
    // Windows compares names without case: the folder's children, read once and folded (bounded).
    let folded = this.foldedChildren.get(folderId);
    if (!folded) {
      if (countRuns(children) > MAX_FOLDED_CHILDREN) return null;
      folded = new Map();
      const ids = firstIds(children, MAX_FOLDED_CHILDREN);
      let next = 0;
      const worker = async () => {
        while (next < ids.length) {
          const id = ids[next++];
          const d = await this.#fsEntry(id, signal);
          if (!d) continue;
          const key = leafOf(d).toLowerCase();
          if (!folded.has(key)) folded.set(key, { id, isFolder: !!d.IsFolder });
        }
      };
      await Promise.all(Array.from({ length: RECORD_CONCURRENCY }, worker));
      this.foldedChildren.set(folderId, folded);
    }
    const hit = folded.get(leaf.toLowerCase());
    return hit && (!folder || hit.isFolder) ? hit.id : null;
  }

  close() {
    this.sectionCache = null; this.recordCache = null;
    for (const k of this.blobUrls?.keys() ?? []) URL.revokeObjectURL(this.blobUrls.peek(k));
    this.blobUrls?.clear();
    this.fs?.clear();
  }
}

/** The FsEntry a merged Record-family value holds: its `data`. */
/**
 * A schema prefix as the model spells it, from the store's spelling (StoredNaming, format 16): each segment with its first character upper-cased, the
 * literal `words` segment (IndexPropertyPath.WordsSegment) left as it is. Exact for the document table, whose every name is a canonical C# member name
 * (the store's spelling of one is that name with its first character lower-cased); a store written before format 16 already spells them so, and is
 * unchanged by this.
 * @param {string} stored
 * @returns {string}
 */
export function modelSpelling(stored) {
  return String(stored).split('.').map((segment, i, all) => (i > 0 && i === all.length - 1 && segment === 'words') || segment.length === 0 ? segment : segment[0].toUpperCase() + segment.slice(1)).join('.');
}

export function fsEntryOf(stored) {
  if (!stored || typeof stored !== 'object') return null;
  const data = stored.data ?? null;
  if (!data || typeof data !== 'object') return null;
  // The shaped path spells the schema's names (PascalCase), the JSON path TacoSerialization's camelCase: one spelling for the rest of this file.
  const out = {};
  for (const [k, v] of Object.entries(data)) out[PASCAL[k.toLowerCase()] ?? k] = v;
  // Both stored forms omit a non-nullable property at its DEFAULT (TacoSerialization's default-value omission): a file in the first folder the
  // allocator handed out has ParentFolderId 0 and no ParentFolderId at all. Nullable properties (Level, SectionId, Tumbler, …) stay absent = null.
  for (const [k, v] of Object.entries(FS_ENTRY_DEFAULTS)) if (out[k] === undefined || out[k] === null) out[k] = v;
  return out;
}

const FS_ENTRY_PROPERTIES = ['ParentFolderId', 'FileName', 'Extension', 'IsFolder', 'SchemaType', 'Size', 'CreatedUtc', 'LastModifiedUtc', 'Attributes',
  'Preview', 'PreviewIsAscii', 'SearchText', 'Json', 'Integers', 'Dates', 'Tumbler', 'Level', 'Headings', 'Text', 'SectionId', 'Reference', 'Anchor',
  'Links', 'Styles', 'Blob'];
const FS_ENTRY_DEFAULTS = Object.freeze({ ParentFolderId: 0, FileName: '', Extension: '', IsFolder: false, Size: 0, Attributes: 0, PreviewIsAscii: false, SearchText: '', Preview: '' });
const PASCAL = Object.fromEntries(FS_ENTRY_PROPERTIES.map((p) => [p.toLowerCase(), p]));


// ---- tumbler arithmetic (Tumbler.Sequence, inverted) ---------------------------------------------------------------------------------

// Tumbler.PossibleChars: 7-bit ASCII without NUL, '/' and DEL — a character's DIGIT is its index here.
const TUMBLER_CHARS = (() => { let s = ''; for (let c = 1; c <= 0x7e; ++c) if (c !== 0x2f) s += String.fromCharCode(c); return s; })();
const TUMBLER_FREE_DIGITS = (TUMBLER_CHARS.length - 1) >> 1;   // 62: every other digit, so any two have a third between them
const tumblerDigit = (ch) => TUMBLER_CHARS.indexOf(ch);

/**
 * The index a tumbler has in Tumbler.Sequence(count) minted with no bounds (DocumentOrder.Place's call): first digit 1, 62 groups, as many
 * base-62 suffix digits as the count needs, slot = stride/2 + stride·index with stride the largest power of two whose 2·count multiples fit.
 * { ordinal, exact } — exact when the tumbler is precisely one of that sequence's values, else the nearest slot by its fraction of the span.
 */
export function tumblerOrdinal(tumbler, count) {
  if (!(count > 0) || !tumbler) return { ordinal: 0, exact: false };
  let capacity = 62, suffixDigits = 0;
  while (capacity < count && suffixDigits < 8) { ++suffixDigits; capacity *= TUMBLER_FREE_DIGITS; }
  let stride = 1;
  while (stride * 2 * count <= capacity) stride *= 2;
  // The tumbler's position in slot units: its first 1 + suffixDigits characters read as odd digits, any further characters as a fraction.
  let slot = 0, exact = tumbler.length === 1 + suffixDigits;
  for (let i = 0; i <= suffixDigits; ++i) {
    const d = i < tumbler.length ? tumblerDigit(tumbler[i]) : 1;
    if (d < 1 || (d - 1) % 2 !== 0) exact = false;
    slot = slot * TUMBLER_FREE_DIGITS + Math.max(0, (d - 1) / 2);
  }
  const index = (slot - Math.floor(stride / 2)) / stride;   // C# long division: a stride of 1 has no half-gap
  const ordinal = Math.min(count - 1, Math.max(0, Math.round(index)));
  return { ordinal, exact: exact && Number.isInteger(index) && index >= 0 && index < count };
}

/** Tumbler.Sequence(count)[index] (no bounds), the forward direction of tumblerOrdinal. */
export function tumblerAt(index, count) {
  let capacity = 62, suffixDigits = 0;
  while (capacity < count && suffixDigits < 8) { ++suffixDigits; capacity *= TUMBLER_FREE_DIGITS; }
  let suffixSpan = 1;
  for (let d = 0; d < suffixDigits; ++d) suffixSpan *= TUMBLER_FREE_DIGITS;
  let stride = 1;
  while (stride * 2 * count <= capacity) stride *= 2;
  const slot = Math.floor(stride / 2) + stride * index;
  let out = TUMBLER_CHARS[1 + 2 * Math.floor(slot / suffixSpan)];
  let within = slot % suffixSpan;
  const tail = new Array(suffixDigits);
  for (let d = suffixDigits - 1; d >= 0; --d) { tail[d] = TUMBLER_CHARS[1 + 2 * (within % TUMBLER_FREE_DIGITS)]; within = Math.floor(within / TUMBLER_FREE_DIGITS); }
  return out + tail.join('');
}

/**
 * One posting segment (`postings`' form) as `enumeratePostings` rows: what the store keeps and nothing more, as EnumerateTermPostingsAsync reports it —
 * a frequency only where frequencies are kept, positions only where positions are.
 */
function* postingRows(term, stored, segment, frequencies, positions) {
  const { ids } = segment;
  for (let i = 0; i < ids.length; ++i) {
    yield {
      term, stored, id: ids[i],
      frequency: frequencies ? segment.frequencies?.[i] ?? null : null,
      positions: positions ? segment.positions?.[i] ?? null : null,
    };
  }
}

/** The first `n` ids of ascending runs (never more, however many the runs hold). */
function firstIds(runs, n) {
  const out = [];
  for (const [s, e] of runs) for (let id = s; id <= e && out.length < n; ++id) out.push(id);
  return out;
}

/** Whether ascending runs hold `id` (a binary search). */
function runsHave(runs, id) {
  let lo = 0, hi = runs.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (runs[mid][1] < id) lo = mid + 1; else hi = mid; }
  return lo < runs.length && runs[lo][0] <= id;
}

// Whether an ascending number list holds `value` (a binary search: a posting's positions).
function holdsSorted(ascending, value) {
  let low = 0, high = ascending.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (ascending[mid] === value) return true;
    if (ascending[mid] < value) low = mid + 1; else high = mid - 1;
  }
  return false;
}

function rankInRuns(runs, id) {
  let rank = 0;
  for (const [s, e] of runs) {
    if (id > e) { rank += e - s + 1; continue; }
    if (id >= s) rank += id - s;
    break;
  }
  return rank;
}

function idAtRank(runs, n) {
  for (const [s, e] of runs) {
    const len = e - s + 1;
    if (n < len) return s + n;
    n -= len;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------------------------ the layered view

// mergedGet and mergedRange live in layers.js (tables.js reads through them too); exported from here as well, where their callers have always found them.
export { mergedGet, mergedRange };

for (const [k, v] of Object.entries(SessionDefaults)) if (!Object.prototype.hasOwnProperty.call(StoreSession.prototype, k)) StoreSession.prototype[k] = v;
