/**
 * <pitch>
 * The READ half of the engine's "atomic files" (IAtomicFiles) over plain HTTP: GET one object by its logical path, and — only where a caller
 * really needs one — LIST a folder through a pluggable listing provider. No DOM, no Node imports: this runs in the browser and under node:test.
 * </pitch>
 * <pledge>
 * A LOGICAL PATH is what the C# engine names an object: '/'-separated segments, each any string (a Taco page segment holds control characters,
 * '@', '}', '~'). How the reader reaches the object depends on what is serving it (`layout`):
 *   's3'     the object is addressed by its LOGICAL path, each segment URL-encoded once: AwsAtomicFiles' keys on S3 (or a CDN), the explorer
 *            exe's `web` verb and `web-atomic-file-database-explorer serve --store` (both read a local store and serve it by logical path).
 *   'ldafs'  the FILES a local-disk store keeps (LocalDiskAtomicFiles): a local folder (`options.source`), or a plain static web server over
 *            the store folder. Every segment is spelled by AtomicFileUtility.PercentEncode, and every VERSION of an object is its own entry
 *            (src/store/ldlayout.js: `{stem}ꔯ{N}{ext}`, a file, or a directory holding `cꔯ{mime}{ext}` or a tombstone). A local folder is listed
 *            to find the current version; over HTTP the store's STATIC MANIFEST (`ꔯmanifest.json` and its shards) names every object past
 *            version 1, and anything else is read at version 1, probing its file and directory spellings (a redirect is a miss: a static
 *            server redirects a directory to its folder page). The physical name is then URL-encoded too, so '%40' on disk is '%2540' on the wire.
 * Without `options.layout` (and without a source) the layout is DETECTED once, before the first read (`ready()`): a store folder served as
 * plain files has `ꔯmanifest.json` at its root, and nothing that serves logical paths has an object of that name.
 *
 * ON 'ldafs' A SEGMENT IS SPELLED as the local-disk mount spells it (ldlayout.js, PercentEncode), and nothing is listed to find a spelling; over
 * HTTP with no listing, the object is read under that spelling (ldlayout.physicalSpellings).
 * </pledge>
 * <plan>
 * THE CACHES. The engine's stored pages are immutable while a reader holds them (a top foundation layer page is rewritten only by a settlement,
 * and a web reader sees Published state as of open), so what is read is kept, in two bounded LRUs keyed by logical path and shared by every
 * tree of every layer:
 *   * `pages` (PageCache): DECODED Taco pages, charged what they really hold — the INFLATED payload plus the decoded structures' estimate,
 *     as the engine's own cache charges a page its decompressed size (AtomicFileDatabase/README.md, "How a record is stored"; TacoPageBudgets.cs).
 *     Default 128 MB / 512 pages. A page larger than the whole budget is decoded, used and not retained. It also bounds the WORK in flight:
 *     at most MAX_PAGE_LOADS page reads at once (a browser's per-host connection count, so HTTP loses nothing) and at most half the budget
 *     of inflated bytes being inflated at once — so a hit page of 100 records spread over 60 record pages of 48 MB each costs a few pages
 *     at a time, never all sixty. Nothing evicted is pinned: an in-flight entry is dropped the moment it settles.
 *   * `cache` (the object bytes): everything that is NOT a Taco page (the manifest, registers, the schema catalog) and every 404, which is
 *     an ANSWER — "no object here" — cached as such (a probe miss is how a Taco learns a page is absent; repeating it would double the cost
 *     of every miss). A page's bytes are read with `retain: false`: they are held only until the page is decoded, never twice.
 * Concurrent readers of one path share one fetch. A page load is aborted only when every one of them has given up before it took a load slot;
 * once started it finishes and is kept (PageCache).
 *
 * DEPTH-LIMITED READS (src/store/README.md, "Reads as deep as the query needs"). A Taco page is read with `until`: the GET's body is read as a stream
 * only as far as the query needs (an index leaf's body for a boolean read, its frequency run for a ranked one, its phrase run for a phrase one), then
 * the stream is cancelled, so the rest is not transferred beyond what was already in flight. The page cache records how deep each page was read,
 * and a deeper read is never served from a shallower page. A local folder's file is read whole.
 *
 * A LOCAL FOLDER instead of HTTP (src/store/localfiles.js: a directory picked, chosen or dropped on a page opened from disk, with no server at
 * all). `options.source` then replaces the network: StoreFiles computes the PHYSICAL segments of the object's folder (the ldafs spelling),
 * lists it with `source.list(segments)` to find the current version (ldlayout.locateLogical: one listing, one more of a version
 * directory, and one of the parent of a segment spelled two ways), and reads that with `source.read(segments)`. The cache and the cost counters are the same; `io.fileReads` counts one per
 * object read (found or not) where `io.requests` counts GETs, and `io.scans` the folder listings the versions were found by.
 *
 * CORS. A browser reading a store from another origin (S3, a CDN) needs the bucket to answer GET (and, for listing, the ListObjectsV2 GET)
 * with Access-Control-Allow-Origin (a bucket CORS rule allowing GET from the page's origin; exposing no headers is fine — only the status and
 * the body are read). That is the deployer's configuration, not ours. A listing is needed ONLY for the settling band (`l/r/`): a store that
 * has settled reads correctly with `listing: 'none'`, and the session says so (`settlingListed`). The immutable slices (`m/r/`) and the Tables view's
 * `(trees)` (each layer's type and kind folders) are listed too where a listing exists; without one, `(trees)` probes for each family's root instead.
 * </plan>
 */

// Nothing under src/store imports src/web: the reader is served beside the library at /store/*.js, and a module the page ALSO loads from
// /wfdbx/ would be a second instance of it. These helpers are therefore this module's own (the same contract as loader.js's).

import {
  ATOMIC_SEPARATOR, percentEncodeSegment, percentDecodeSegment, extensionOf, versionName, contentFileName, locateLogical, logicalEntries,
  physicalFolderSegments, physicalSpellings, MANIFEST_INDEX, manifestIndexOf, manifestShardSegments, contentPathSegments,
} from './ldlayout.js';
import { isGzip, gunzip } from './inflate.js';
import { READ_DEPTH } from './frame.js';

/** The store manifest's logical name (AtomicFileDatabase.Layout.ManifestFile); layers.js LAYOUT.manifest is the same name. */
const STORE_MANIFEST = 'database.json.gz';

// The segment spelling and the separator live with the version layout (ldlayout.js); every existing importer reads them from here.
export { ATOMIC_SEPARATOR, percentEncodeSegment, percentDecodeSegment };

/** Accepts `signal`, `{ signal }` or nothing. */
export function signalOf(options) {
  if (!options) return undefined;
  if (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) return options;
  return options.signal ?? undefined;
}

/** The error an aborted read rejects with (a DOMException named AbortError, as fetch uses). */
export function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  try { return new DOMException('The operation was aborted.', 'AbortError'); } catch { const e = new Error('aborted'); e.name = 'AbortError'; return e; }
}

export function isAbortError(e) { return e?.name === 'AbortError'; }

export function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }

/** Resolves after `ms`, or rejects early when `signal` aborts. */
export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(abortError(signal)); }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/** A least-recently-used map bounded by entry count; Map order is recency order. `canEvict` spares entries still wanted. */
export class LruCache {
  constructor(max) { this.max = Math.max(1, max | 0); this.map = new Map(); }
  get size() { return this.map.size; }
  has(key) { return this.map.has(key); }
  peek(key) { return this.map.get(key); }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key); this.map.set(key, value);
    return value;
  }
  set(key, value, canEvict) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    this.evict(canEvict);
  }
  delete(key) { return this.map.delete(key); }
  clear() { this.map.clear(); }
  keys() { return [...this.map.keys()]; }
  evict(canEvict = () => true) {
    if (this.map.size <= this.max) return;
    for (const [key, value] of this.map) {
      if (this.map.size <= this.max) break;
      if (canEvict(value, key)) this.map.delete(key);
    }
  }
}

/**
 * A counting semaphore whose waits can be abandoned: `acquire(weight, signal)` resolves to a release function once `weight` fits under
 * `capacity` (a weight larger than the capacity is admitted alone, so nothing waits forever). First come, first served.
 */
export class Gate {
  constructor(capacity) { this.capacity = Math.max(1, capacity); this.used = 0; this.holders = 0; this.queue = []; this.peak = 0; }
  acquire(weight = 1, signal) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const w = Math.max(0, weight);
    if (this.queue.length === 0 && this.#fits(w)) return Promise.resolve(this.#take(w));
    return new Promise((resolve, reject) => {
      const waiter = { w, resolve, signal, onAbort: null };
      waiter.onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(abortError(signal));
        this.#drain();
      };
      signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }
  #fits(w) { return this.holders === 0 || this.used + w <= this.capacity; }
  #take(w) {
    this.used += w; ++this.holders; this.peak = Math.max(this.peak, this.used);
    let released = false;
    return () => { if (released) return; released = true; this.used -= w; --this.holders; this.#drain(); };
  }
  #drain() {
    while (this.queue.length && this.#fits(this.queue[0].w)) {
      const next = this.queue.shift();
      next.signal?.removeEventListener?.('abort', next.onAbort);
      next.resolve(this.#take(next.w));
    }
  }
}

/**
 * The decoded-page cache (see THE CACHES above): an LRU charged by each entry's `bytes`, bounded by bytes and by count, with one shared load
 * per path in flight. `load(path, loader, signal)` runs `loader(signal)` → `{ value, bytes } | null` under a load slot; the value is kept
 * when it fits the budget. A load every waiter abandons while it still waits for a load slot is aborted and forgotten: it never starts. One
 * abandoned after it has started runs to the end and keeps its page, and a reader that asks for the page meanwhile shares it, so a reader that
 * moves on and comes straight back (a held key, a scroll) never reads one page twice. A failure is never cached.
 *
 * Plan: an abandoned load that has started holds its slot until it is done, so abandoned work in flight is bounded by the slots (`maxLoads`);
 * the cost is a download nobody may want after a long jump (a page can be several MB).
 *
 * Every entry records the DEPTH it was read to (frame.js READ_DEPTH: body, frequency, phrase, whole; a loader says it as `depth`, whole when it does
 * not): a read wanting a depth is served only by an entry, or a load in flight, at least that deep, so a ranked read never gets a page read for a
 * boolean one. A deeper read of a page replaces the shallower entry, never the reverse (the engine's DecodedLeafSlot.Publish).
 */
export class PageCache {
  constructor({ maxBytes = DEFAULT_CACHE_BYTES, maxPages = DEFAULT_CACHE_PAGES, maxLoads = MAX_PAGE_LOADS, maxInflating } = {}) {
    this.maxBytes = Math.max(0, maxBytes);
    this.maxPages = Math.max(1, maxPages | 0);
    this.map = new Map();        // path → { value, bytes, depth }, recency order
    this.bytes = 0;
    this.inflight = new Map();   // `${depth}|${path}` → { promise, waiters, controller } while a load runs, and not a moment longer
    this.loads = new Gate(maxLoads);
    // Inflated bytes being produced at once: half the budget, so the cache and the work in flight together stay near the budget.
    this.inflating = new Gate(maxInflating ?? Math.max(1, Math.floor(this.maxBytes / 2)));
    this.stats = { hits: 0, misses: 0, loads: 0, evictions: 0, oversize: 0, peakBytes: 0 };
  }

  get size() { return this.map.size; }
  has(path) { return this.map.has(path); }
  keys() { return [...this.map.keys()]; }

  /** The depth the cached entry for `path` was read to, or -1 when none is cached. */
  depthOf(path) { return this.map.get(path)?.depth ?? -1; }

  /** The cached value for `path` (made most recent) when it was read at least as deep as `depth`, or undefined. */
  get(path, depth = READ_DEPTH.whole) {
    const e = this.map.get(path);
    if (!e || e.depth < depth) return undefined;
    this.map.delete(path); this.map.set(path, e);
    ++this.stats.hits;
    return e.value;
  }

  /**
   * Keeps `value` charged `bytes`, read to `depth`, evicting the oldest past either bound; a value past the whole budget is not kept. An entry
   * already read deeper is kept instead (only the recency is touched).
   */
  put(path, value, bytes, depth = READ_DEPTH.whole) {
    const old = this.map.get(path);
    if (old && old.depth > depth) { this.map.delete(path); this.map.set(path, old); return; }
    if (old) { this.map.delete(path); this.bytes -= old.bytes; }
    if (bytes > this.maxBytes) { ++this.stats.oversize; return; }
    this.map.set(path, { value, bytes, depth });
    this.bytes += bytes;
    for (const [k, e] of this.map) {
      if (this.bytes <= this.maxBytes && this.map.size <= this.maxPages) break;
      this.map.delete(k); this.bytes -= e.bytes; ++this.stats.evictions;
    }
    this.stats.peakBytes = Math.max(this.stats.peakBytes, this.bytes);
  }

  delete(path) { const e = this.map.get(path); if (e) { this.map.delete(path); this.bytes -= e.bytes; } return !!e; }
  clear() { this.map.clear(); this.bytes = 0; }

  /** Admission to inflate `weight` bytes (resolves a release function). */
  inflate(weight, signal) { return this.inflating.acquire(weight, signal); }

  /**
   * The value at `path`: cached, or loaded once however many ask at the same time.
   * @param {string} path
   * @param {(signal: AbortSignal) => Promise<{value: any, bytes: number, depth?: number}|null>} loader  `depth`: how deep it read (default `depth`)
   * @param {AbortSignal} [signal]
   * @param {number} [depth] how deep the read must go (frame.js READ_DEPTH); whole by default
   */
  load(path, loader, signal, depth = READ_DEPTH.whole) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.depthOf(path) >= depth) return Promise.resolve(this.get(path, depth));
    // A load in flight at least as deep is shared; a shallower one is not (it would hand back a page short of what this read needs).
    let flightKey = null;
    let job;
    for (let d = depth; d <= READ_DEPTH.whole && !job; ++d) { job = this.inflight.get(`${d}|${path}`); }
    if (!job) {
      ++this.stats.misses;
      flightKey = `${depth}|${path}`;
      const controller = new AbortController();
      const fresh = { waiters: 0, controller, promise: null, key: flightKey, started: false };
      const run = async () => {
        const release = await this.loads.acquire(1, controller.signal);
        try {
          throwIfAborted(controller.signal);   // abandoned while it waited for a slot: never started
          fresh.started = true;                // from here on, abandoning it no longer aborts it
          ++this.stats.loads;
          const got = await loader(controller.signal);
          if (!got) return null;
          if (!controller.signal.aborted) this.put(path, got.value, got.bytes, got.depth ?? depth);
          return got.value;
        } finally { release(); }
      };
      fresh.promise = run().finally(() => { if (this.inflight.get(fresh.key) === fresh) this.inflight.delete(fresh.key); });
      fresh.promise.catch(() => {});
      this.inflight.set(flightKey, fresh);
      job = fresh;
    }
    const shared = job;
    ++shared.waiters;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => { settled = true; --shared.waiters; signal?.removeEventListener?.('abort', onAbort); };
      const onAbort = () => {
        if (settled) return;
        finish();
        reject(abortError(signal));
        if (shared.waiters === 0 && !shared.started) {
          if (this.inflight.get(shared.key) === shared) this.inflight.delete(shared.key);
          shared.controller.abort();
        }
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      shared.promise.then((v) => { if (!settled) { finish(); resolve(v); } }, (e) => { if (!settled) { finish(); reject(e); } });
    });
  }
}

/** The decoded-page cache's bounds (and the object-bytes cache's, which holds little: registers, the catalog, 404s). */
export const DEFAULT_CACHE_PAGES = 512;
export const DEFAULT_CACHE_BYTES = 128 * 1024 * 1024;
/** Page reads in flight at once (fetch + inflate + decode): a browser's per-host HTTP/1.1 connection count. */
export const MAX_PAGE_LOADS = 6;
const MAX_RETRIES = 2;                 // a network failure or a 5xx is retried this many times, backing off
const RETRY_BASE_MS = 150;
const MAX_LIST_ENTRIES = 100_000;      // a listing is bounded: a reader lists `l/r/`, `m/r/` and, for (trees), a layer's type folders and a type's kinds
const MAX_LIST_PAGES = 1_000;          // S3 continuation pages followed at most
const MAX_MANIFEST_SHARDS = 16;        // manifest shards kept (each maps the rewritten objects of 1/shards of the store)
const MAX_PHYSICAL_HINTS = 65_536;     // logical path -> physical content path, remembered so a second read is one request
const MAX_PREALLOCATE_BYTES = 1 << 18; // a streamed read's first buffer, sized by Content-Length up to this; it grows as the bytes arrive
/** The MIME types an object whose type its extension does not imply may carry on local disk that a reader of this store can meet (tried in order). */
export const EXPLICIT_MIME_CANDIDATES = Object.freeze(['application/json', 'application/octet-stream']);

/** The engine's MimeType table's top mapping for the extensions a store's files carry — a DERIVABLE type never gets a version directory. */
const DERIVABLE = Object.freeze({ '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml', '.html': 'text/html' });

/** Splits a logical path into segments; a folder path may end with '/'. */
export function splitPath(path) {
  const parts = String(path).split('/');
  if (parts.length && parts[parts.length - 1] === '' && parts.length > 1) parts.pop();
  return parts;
}

/**
 * The atomic-files reader over HTTP.
 */
export class StoreFiles {
  /**
   * @param {string} baseUrl  the store folder's URL ('/' appended when missing); may be relative in a browser
   * @param {{fetch?: typeof fetch, layout?: 'ldafs'|'s3', listing?: 'dev'|'s3'|'autoindex'|'none'|{list: (files: StoreFiles, folder: string, signal?: AbortSignal) => Promise<ListEntry[]>},
   *          s3?: {bucketUrl: string, prefix: string}, cachePages?: number, cacheBytes?: number, forbiddenIsAbsent?: boolean,
   *          onFetch?: (path: string, promise: Promise<unknown>) => void, source?: LocalSource}} [options]
   *   layout: omitted, it is detected before the first read (see ready())
   *   source: a local folder (src/store/localfiles.js) read instead of `baseUrl`; the listing is then the folder's own
   */
  constructor(baseUrl, options = {}) {
    this.source = options.source ?? null;
    this.url = String(baseUrl ?? this.source?.url ?? '');
    if (!this.url.endsWith('/')) this.url += '/';
    this.fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (!this.fetchImpl && !this.source) throw new Error('StoreFiles needs a fetch implementation');
    // A local folder was written by the local-disk backing and lists itself, whatever the page's query string says. Otherwise null until
    // ready() has detected it.
    this.layout = this.source ? 'ldafs' : options.layout ?? null;
    this.listing = this.source ? 'source' : options.listing ?? 'dev';
    this.s3 = options.s3 ?? null;
    // A 403 is a probe miss wherever the store may be on an object store: the S3 layout asked for, or any listing but the dev server's (whose
    // own server never answers 403 for a file). On the default (`web-atomic-file-database-explorer serve`, the explorer exe) a 403 stays an error.
    this.forbiddenIsAbsent = options.forbiddenIsAbsent ?? (options.layout === 's3' || this.listing !== 'dev');
    this.onFetch = options.onFetch;
    this.maxBytes = options.cacheBytes ?? DEFAULT_CACHE_BYTES;
    this.cache = new LruCache(options.cachePages ?? DEFAULT_CACHE_PAGES);
    this.cachedBytes = 0;
    // The decoded Taco pages of every tree of every layer (taco.js reads through it), under the same budget.
    this.pages = new PageCache({ maxBytes: this.maxBytes, maxPages: options.cachePages ?? DEFAULT_CACHE_PAGES });
    // The web's cost model: every network request, by URL path, so a test (and a curious person) can see exactly what an action cost.
    // `fileReads` is the same count for a local folder (one per object read, found or not); `requests` stays the network's; `scans` counts
    // the folder listings a local folder's versions were found by.
    // `cutReads` counts the reads stopped short of the object's end (`get` with `until`), `bytesNotRead` the bytes their Content-Length left unread.
    this.io = { requests: 0, fileReads: 0, bytes: 0, hits: 0, misses: 0, notFound: 0, retries: 0, lists: 0, scans: 0, cutReads: 0, bytesNotRead: 0 };
    // The byte arrays a depth-limited read cut short of their object's end (`isPartial`): a page decoded from one is recorded at the depth it was read to.
    this.partial = new WeakSet();
    this.requestLog = [];
    this.maxRequestLog = options.maxRequestLog ?? 10_000;
    // Which physical content path an object was found at over HTTP (ldafs), by logical path, so a second read is one request.
    this.physicalHint = new LruCache(MAX_PHYSICAL_HINTS);
    // The static manifest (ldlayout.js), read lazily: its index (undefined = not read yet, null = none) and a bounded set of its shards. A
    // shard maps the rewritten objects of 1/shards of the store, so a few are held at a time, never the whole manifest.
    this.manifest = { index: undefined, loading: null, shards: new LruCache(MAX_MANIFEST_SHARDS) };
    this.detecting = null;
  }

  /**
   * Resolves the layout once it is known: given, a local folder's, or DETECTED by one GET of `<url>ꔯmanifest.json` — a 200 that is a manifest
   * index means a local-disk store's files on a plain static server ('ldafs'); anything else (a 404, a 403, a page that is not one) means
   * logical paths ('s3': S3, the explorer exe's `web`, the dev server). A frozen copy on a static server carries no manifest, so it is
   * detected as 's3' and corrected when its store manifest is not found (reconsiderAsFrozenCopy). Shared by every caller; a failed detection is
   * tried again next time.
   */
  ready(signal) {
    if (this.layout) return Promise.resolve(this.layout);
    this.detecting ??= this.#detect().then((layout) => { this.layout = layout; this.layoutDetected = true; return layout; }, (e) => { this.detecting = null; throw e; });
    return untilAborted(this.detecting, signal);
  }

  async #detect() {
    const index = await this.#readManifestIndex();
    // The detecting read IS the manifest's first read: an ldafs reader starts with its index in hand.
    if (index) { this.manifest.index = index; return 'ldafs'; }
    return 's3';
  }

  /**
   * Called when a DETECTED 's3' layout finds no store manifest. A frozen copy on a plain static server carries no static manifest (every
   * object in it is at version 1), so detection took it for logical paths: one GET of `databaseꔯ1.json` says whether it is one, and if so
   * the layout becomes 'ldafs' and the remembered miss is forgotten. Costs nothing on a store detection got right.
   * @returns {Promise<boolean>} whether the layout changed
   */
  async reconsiderAsFrozenCopy(signal) {
    if (!this.layoutDetected || this.layout !== 's3') return false;
    if (!await this.#frozenCopyAtVersionOne(signal)) return false;
    this.layout = 'ldafs';
    this.manifest.index = null;
    this.cache.delete(STORE_MANIFEST);
    return true;
  }

  // Whether the store manifest is at version 1 as a local-disk file (`databaseꔯ1.json`), which every frozen copy's is. Only a JSON object
  // that looks like a store manifest counts, so a server answering every path with a page is not taken for one; a 4xx is "no".
  async #frozenCopyAtVersionOne(signal) {
    let r;
    try { r = await this.fetchBytes(this.physicalUrl([versionName(STORE_MANIFEST, 1)]), STORE_MANIFEST, signal, true); } catch (e) {
      if (e?.status >= 400 && e.status < 500) return false;
      throw e;
    }
    if (!r.bytes) return false;
    let manifest;
    try { manifest = jsonOf(isGzip(r.bytes) ? await gunzip(r.bytes) : r.bytes); } catch { return false; }
    return !!manifest && typeof manifest === 'object' && !Array.isArray(manifest) && (Object.hasOwn(manifest, 'engine') || Object.hasOwn(manifest, 'minReadVersion'));
  }

  // The manifest's index, or null when there is none here; a 4xx (a 403 from a bucket with no ListBucket included) is "none".
  async #readManifestIndex(signal) {
    let r;
    try { r = await this.fetchBytes(this.physicalUrl([MANIFEST_INDEX]), MANIFEST_INDEX, signal); } catch (e) {
      if (e?.status >= 400 && e.status < 500) return null;
      throw e;
    }
    return r.bytes ? manifestIndexOf(jsonOf(r.bytes)) : null;
  }

  /** The URL of a logical path's object as the layout keys it: its logical segments ('s3'), or its encoded ones ('ldafs': the manifest key, not itself a file). */
  urlOf(path) { return this.physicalUrl(this.keySegments(path)); }

  /** The URL of a path given as the segments a GET names, each URL-encoded once. */
  physicalUrl(segments) { return this.url + segments.map((s) => encodeURIComponent(s)).join('/'); }

  /** A logical path's segments as the layout spells them: percent-encoded on 'ldafs' (the object's folder and leaf on disk), as they are otherwise. */
  keySegments(path) { return splitPath(path).map((s) => this.physicalSegment(s)); }

  physicalSegment(segment) { return this.layout === 'ldafs' ? percentEncodeSegment(segment) : segment; }

  resetIo() {
    for (const k of Object.keys(this.io)) this.io[k] = 0;
    this.requestLog.length = 0;
  }

  /**
   * One HTTP GET with counted, backed-off retries. Resolves { status, bytes } — 404 is { status: 404, bytes: null }; with `probe` a redirect is a miss too.
   * With `until` (see `get`) the body is read as a stream only as far as `until` says, then the stream is cancelled; bytes cut short of the object's
   * end are remembered in `partial`.
   */
  async fetchBytes(url, logPath, signal, probe = false, until = null) {
    let attempt = 0;
    for (;;) {
      throwIfAborted(signal);
      try {
        ++this.io.requests;
        if (this.requestLog.length < this.maxRequestLog) this.requestLog.push(logPath);
        // A probe never follows a redirect: a static server sends a DIRECTORY's URL to its folder page, which is not the object.
        const init = signal || probe ? { ...(signal ? { signal } : {}), ...(probe ? { redirect: 'manual' } : {}) } : undefined;
        const response = await this.fetchImpl(url, init);
        const redirected = probe && (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400));
        if (response.status === 404 || response.status === 403 && this.forbiddenIsAbsent || redirected) {
          // S3 (and CloudFront in front of it) answers 403 for an absent key when the bucket does not grant ListBucket; both mean "no object"
          // to a probe. That holds for a local-disk store UPLOADED to a bucket as much as for one written there (docs/DEPLOY.md).
          ++this.io.notFound;
          try { await response.arrayBuffer(); } catch { /* drained */ }
          return { status: 404, bytes: null };
        }
        if (!response.ok) { const e = new Error(`${logPath}: HTTP ${response.status}`); e.status = response.status; throw e; }
        if (until && response.body && typeof response.body.getReader === 'function') return { status: response.status, bytes: await this.#readUntil(response, until, signal) };
        const bytes = new Uint8Array(await response.arrayBuffer());
        this.io.bytes += bytes.length;
        return { status: response.status, bytes };
      } catch (e) {
        if (isAbortError(e) || signal?.aborted) throw abortError(signal);
        const retriable = e.status === undefined || e.status >= 500;
        if (!retriable || attempt >= MAX_RETRIES) throw e;
        ++attempt; ++this.io.retries;
        await delay(RETRY_BASE_MS * 2 ** (attempt - 1), signal);
      }
    }
  }

  // A response body read forward, chunk by chunk, until `until(received)` names an end that has arrived (DESIGN.IndexAppendices.md, "Chunks, read as
  // far as the query needs": one request, consumed only as far as the read needs); then the stream is cancelled, so what was not read is not
  // transferred past what the network already had in flight. Bounded by the object's own end. `io.bytes` counts what arrived; `io.bytesNotRead` what
  // the response's Content-Length says was left unsent to this reader.
  async #readUntil(response, until, signal) {
    const reader = response.body.getReader();
    const declared = Number(response.headers?.get?.('content-length') ?? NaN);
    let buffer = new Uint8Array(Number.isSafeInteger(declared) && declared > 0 ? Math.min(declared, MAX_PREALLOCATE_BYTES) : 64 * 1024);
    let length = 0;
    let end = -1;   // the bytes the read needs, once `until` can tell: -1 not yet, Infinity the whole object
    let done = false;
    try {
      for (;;) {
        throwIfAborted(signal);
        if (end >= 0 && end !== Infinity && length >= end) break;
        const chunk = await reader.read();
        if (chunk.done) { done = true; break; }
        const value = chunk.value;
        if (length + value.length > buffer.length) {
          const grown = new Uint8Array(Math.max(buffer.length * 2, length + value.length));
          grown.set(buffer.subarray(0, length));
          buffer = grown;
        }
        buffer.set(value, length);
        length += value.length;
        this.io.bytes += value.length;
        if (end < 0) end = until(buffer.subarray(0, length));
      }
    } finally {
      if (!done) {
        try { await reader.cancel(); } catch { /* the stream is gone either way */ }
      }
      try { reader.releaseLock(); } catch { /* released by the cancel */ }
    }
    const keep = end >= 0 && end !== Infinity ? Math.min(end, length) : length;
    const bytes = buffer.slice(0, keep);
    // Cut short when the stream had more: a stream that ended, or a Content-Length reached, is the whole object.
    const whole = (done && keep === length) || (Number.isSafeInteger(declared) && keep >= declared);
    if (!whole) {
      this.partial.add(bytes);
      // A CUT READ is one whose transfer stopped short of the object's end. When the rest of the object arrived in the same chunk as the part the read
      // needed, nothing was left untransferred: the page is still cached only to the depth kept, but no transfer was cut.
      const transferredWhole = Number.isSafeInteger(declared) && length >= declared;
      if (!transferredWhole) ++this.io.cutReads;
      if (Number.isSafeInteger(declared) && declared > length) this.io.bytesNotRead += declared - length;
    }
    return bytes;
  }

  /** Whether `bytes` (as `get` with `until` resolved them) stop short of the object's end. */
  isPartial(bytes) { return !!bytes && this.partial.has(bytes); }

  /**
   * The object at `path`, or null when there is none. Cached (hits and misses alike).
   * @param {string} path  logical path
   * @param {{signal?: AbortSignal, mimeCandidates?: string[], retain?: boolean}|AbortSignal} [options]  mimeCandidates: the explicit MIME types
   *   whose version-1 directory spelling is probed over HTTP (ldafs only); default none for a path with an extension, EXPLICIT_MIME_CANDIDATES
   *   for an extensionless one (the registers). retain: false = the bytes are not kept once read (a Taco page: its DECODED form is what the
   *   page cache keeps); an absence is still remembered, and concurrent readers still share the read
   *   until: with `readKey`, a DEPTH-LIMITED read over HTTP (a Taco page: taco.js): `until(received)` → the bytes the read needs (-1 not yet known,
   *   Infinity the whole object), and the response is read as a stream only that far (`isPartial` says whether the bytes stop short of the object's
   *   end). `readKey` names the depth, so concurrent reads of one path to different depths do not share a read. A local folder's object is read whole.
   *   An absence found by such a read is remembered under the path itself, and a whole object kept under the path answers it.
   * @returns {Promise<Uint8Array|null>}
   */
  get(path, options) {
    const signal = signalOf(options);
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const until = typeof options?.until === 'function' ? options.until : null;
    const key = until ? `${path}\u0000${options.readKey ?? ''}` : path;
    if (key !== path) {
      const plain = this.cache.get(path);
      if (plain?.done) { ++this.io.hits; return Promise.resolve(plain.value); }
    }
    let entry = this.cache.get(key);
    if (entry?.done) { ++this.io.hits; return Promise.resolve(entry.value); }
    const idle = (e) => e.done || e.waiters === 0;
    if (!entry) {
      ++this.io.misses;
      const controller = new AbortController();
      const fresh = { done: false, value: undefined, size: 0, waiters: 0, controller, promise: null };
      const candidates = options?.mimeCandidates ?? (extensionOf(percentEncodeSegment(splitPath(path).pop() ?? '')) ? [] : EXPLICIT_MIME_CANDIDATES);
      fresh.promise = this.#resolve(path, candidates, controller.signal, until).then(
        (value) => {
          if (value && options?.retain === false) {
            // Handed to the readers already waiting, then forgotten: the entry must not outlive the read (it would pin the bytes).
            if (this.cache.peek(key) === fresh) this.cache.delete(key);
            return value;
          }
          fresh.done = true; fresh.value = value; fresh.size = (value?.length ?? 0) + 64;
          fresh.controller = null;
          if (key !== path) {
            // An absence is the path's answer at every depth; kept under the path, not this depth's key. (Kept bytes of a cut read stay under its key.)
            if (value === null) { if (this.cache.peek(key) === fresh) this.cache.delete(key); this.cache.set(path, fresh, (e) => e !== fresh && idle(e)); }
          }
          this.cachedBytes += fresh.size;
          this.#evict(idle);
          return value;
        },
        (e) => { if (this.cache.peek(key) === fresh) this.cache.delete(key); throw e; });
      fresh.promise.catch(() => {});
      this.cache.set(key, fresh, (e) => e !== fresh && idle(e));
      this.onFetch?.(path, fresh.promise);
      entry = fresh;
    }
    const shared = entry;
    ++shared.waiters;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => { settled = true; --shared.waiters; signal?.removeEventListener('abort', onAbort); };
      const onAbort = () => {
        if (settled) return;
        finish();
        reject(abortError(signal));
        if (shared.waiters === 0 && !shared.done) {
          if (this.cache.peek(key) === shared) this.cache.delete(key);
          shared.controller.abort();
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      shared.promise.then((v) => { if (!settled) { finish(); resolve(v); } }, (e) => { if (!settled) { finish(); reject(e); } });
    });
  }

  // `until`: a depth-limited read (see `get`), over HTTP only; a local folder's file is read whole.
  async #resolve(path, mimeCandidates, signal, until = null) {
    if (!this.layout) await this.ready(signal);
    if (this.source) return this.#resolveLocal(path, signal);
    if (this.layout === 'ldafs') return this.#resolveFiles(path, mimeCandidates, signal, until);
    return (await this.fetchBytes(this.urlOf(path), path, signal, false, until)).bytes;
  }

  /**
   * A local folder's object: { segments, version, mime, size } of its CURRENT content (ldlayout.locateLogical over `source.list`: one listing
   * of its folder, and one of a version directory), or null when it is absent or deleted. Any version is found, with no manifest.
   */
  async locate(path, signal) {
    if (!this.source) throw new Error('locate reads a local folder');
    const list = async (folder, sig) => {
      ++this.io.scans;
      const raw = await this.source.list(folder, sig);
      throwIfAborted(sig);
      return raw ?? [];
    };
    return locateLogical(list, splitPath(path), signal);
  }

  // One object from a local folder: located, then read. Not retried on an error: a disk has the file or it has not, and a lost permission is
  // not transient. A version pruned between the listing and the read is located once more.
  async #resolveLocal(path, signal) {
    throwIfAborted(signal);
    ++this.io.fileReads;
    if (this.requestLog.length < this.maxRequestLog) this.requestLog.push(path);
    for (let attempt = 0; attempt < 2; ++attempt) {
      const found = await this.locate(path, signal);
      if (!found) break;
      const bytes = await this.source.read(found.segments, signal);
      throwIfAborted(signal);
      if (bytes) { this.io.bytes += bytes.length; return bytes; }
    }
    ++this.io.notFound;
    return null;
  }

  // A local-disk store's files over HTTP: the remembered spelling; then, under the path's spelling (ldlayout.physicalSpellings), the manifest and
  // version 1.
  async #resolveFiles(path, mimeCandidates, signal, until = null) {
    const hint = this.physicalHint.get(path);
    if (hint) {
      const r = await this.fetchBytes(this.physicalUrl(hint), path, signal, true, until);
      if (r.bytes) return r.bytes;
      this.physicalHint.delete(path);
    }
    for (const segments of physicalSpellings(splitPath(path))) {
      const bytes = await this.#resolveSpelling(path, segments, mimeCandidates, signal, until);
      if (bytes) return bytes;
    }
    return null;
  }

  // One spelling of a path over HTTP: the manifest (objects past version 1, re-read once when what it names has been pruned since); then version
  // 1, as a file and as a version directory per MIME candidate.
  async #resolveSpelling(path, segments, mimeCandidates, signal, until) {
    const key = segments.join('/');
    let stale;
    for (let attempt = 0; attempt < 2; ++attempt) {
      const listed = await this.#listed(key, signal, stale);
      if (!listed || (attempt > 0 && listed.generation === stale)) break;
      if (listed.segments) {
        const r = await this.fetchBytes(this.physicalUrl(listed.segments), path, signal, true, until);
        if (r.bytes) { this.physicalHint.set(path, listed.segments); return r.bytes; }
      }
      stale = listed.generation;
    }
    const leaf = segments.pop();
    const ext = extensionOf(leaf);
    const entry = versionName(leaf, 1);
    const asFile = [...segments, entry];
    const asDirectory = mimeCandidates
      .filter((mime) => DERIVABLE[ext] !== mime)   // a derivable type is never given a version directory
      .map((mime) => [...segments, entry, contentFileName(leaf, mime)]);
    // An EXTENSIONLESS leaf (the registers `t`, `n/{type}`) can only have been given its JSON type explicitly, so its version directory is
    // tried first there: one request instead of a miss and then the hit.
    const spellings = ext ? [asFile, ...asDirectory] : [...asDirectory, asFile];
    for (const physical of spellings) {
      const r = await this.fetchBytes(this.physicalUrl(physical), path, signal, true, until);
      if (r.bytes) { this.physicalHint.set(path, physical); return r.bytes; }
    }
    return null;
  }

  // The manifest's content path for `key`: { segments, generation } (segments null when the generation's shard is gone: read the index
  // again), or null when the manifest does not list it or there is none. `stale`: a generation found wanting, read past.
  async #listed(key, signal, stale) {
    const m = this.manifest;
    if (m.index === undefined || (stale !== undefined && m.index?.generation === stale)) {
      m.loading ??= this.#readManifestIndex().then((index) => { m.index = index; return index; }).finally(() => { m.loading = null; });
      await untilAborted(m.loading, signal);
    }
    const index = m.index;
    if (!index) return null;
    const shard = await this.#manifestShard(index, key, signal);
    if (shard === null) return { segments: null, generation: index.generation };
    const segments = Object.hasOwn(shard, key) ? contentPathSegments(shard[key]) : null;
    return segments ? { segments, generation: index.generation } : null;
  }

  // One shard's entries ({ key: content path }), shared by concurrent lookups and kept in a bounded LRU; null when it is not there.
  #manifestShard(index, key, signal) {
    const segments = manifestShardSegments(index, key);
    const id = segments.join('/');
    let promise = this.manifest.shards.get(id);
    if (!promise) {
      promise = this.fetchBytes(this.physicalUrl(segments), id).then((r) => {
        const entries = r.bytes ? jsonOf(r.bytes)?.entries : null;
        return entries && typeof entries === 'object' ? entries : null;
      });
      promise.catch(() => { if (this.manifest.shards.peek(id) === promise) this.manifest.shards.delete(id); });
      this.manifest.shards.set(id, promise);
    }
    return untilAborted(promise, signal);
  }

  #evict(canEvict) {
    // Count bound first (the LruCache's own), then the byte bound, oldest first, never an entry someone is still waiting on.
    this.cache.evict((e, k) => { const ok = canEvict(e, k); if (ok) this.cachedBytes -= e.size ?? 0; return ok; });
    if (this.cachedBytes <= this.maxBytes) return;
    for (const key of this.cache.keys()) {
      if (this.cachedBytes <= this.maxBytes) break;
      const e = this.cache.peek(key);
      if (e && canEvict(e, key)) { this.cache.delete(key); this.cachedBytes -= e.size ?? 0; }
    }
  }

  /** The object at `path` parsed as JSON (UTF-8, BOM tolerated), inflated first when it is gzip (whatever its name), or null when absent. */
  async getJson(path, options) {
    let bytes = await this.get(path, options);
    if (!bytes) return null;
    if (isGzip(bytes)) bytes = await gunzip(bytes);
    let text = new TextDecoder('utf-8').decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  }

  /**
   * Lists the LOGICAL entries directly inside `folder` through the configured provider: `{ name, size, dir }`, names decoded, superseded
   * versions, deleted objects and in-flight temp entries dropped, sorted ordinally. Never cached: what a reader lists (`l/r/`, `m/r/`, a layer's
   * families) is the stack, and it may move.
   * @param {string} folder  logical folder path ('' = the store root)
   * @param {{signal?: AbortSignal, stat?: boolean}|AbortSignal} [options]  stat (2026-12-23, the store census): a local folder sizes and dates each
   *   object too, which costs a file lookup per entry there; every other provider gives what its listing carries either way
   * @returns {Promise<ListEntry[]>}  an entry carries `modified` (ms since 1970, UTC) only where the provider gave one
   */
  async list(folder, options) {
    const signal = signalOf(options);
    const stat = !!(options && !(typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) && options.stat);
    if (!this.layout) await this.ready(signal);
    ++this.io.lists;
    const provider = this.listing;
    let segments = folder ? this.keySegments(folder) : [];
    let raw;
    let listVersion;   // a version directory's own entries, where the provider can list one (ldafs)
    if (provider && typeof provider === 'object' && typeof provider.list === 'function') raw = await provider.list(this, folder, signal);
    else if ((provider === 'source' && this.source) || provider === 'dev' || provider === 's3' || provider === 'autoindex') {
      // On ldafs a folder's segments are spelled as the local-disk mount spells them (ldlayout.physicalFolderSegments).
      if (this.layout === 'ldafs' && folder) segments = await physicalFolderSegments((physical) => this.#listRaw(provider, physical, folder, signal), splitPath(folder), signal);
      raw = await this.#listRaw(provider, segments, folder, signal, stat);
      listVersion = (name) => this.#listRaw(provider, [...segments, name], `${folder}/${name}`, signal, stat);
    } else throw Object.assign(new Error(`this store is served without a listing provider (listing: ${String(provider)})`), { code: 'NO_LISTING' });
    raw = (raw ?? []).slice(0, MAX_LIST_ENTRIES);
    // On ldafs the names are a folder's physical entries: each object's versions merge into the object, and its current state decides.
    if (this.layout === 'ldafs') {
      return (await logicalEntries(raw, listVersion)).map((e) => {
        if (e.modified === undefined) return e;
        const { modified, ...rest } = e;
        const ms = modifiedMsOf(modified);
        return ms === null ? rest : { ...rest, modified: ms };
      });
    }
    const out = new Map();
    for (const e of raw) {
      if (e.name.startsWith('AtomicSet.')) continue;   // the local-disk backing's temp entries, should a listing ever show one
      const modified = modifiedMsOf(e.modified);
      out.set(e.name, { name: e.name, size: e.size ?? null, dir: !!e.dir, ...(modified === null ? {} : { modified }) });
    }
    return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  folderUrl(folder) { return this.#folderUrlOf(folder ? this.keySegments(folder) : []); }

  #folderUrlOf(segments) { return this.url + segments.map((s) => encodeURIComponent(s) + '/').join(''); }

  // One folder's entries as the provider names them (physical on ldafs, logical otherwise), by the segments a request spells.
  #listRaw(provider, segments, label, signal, stat = false) {
    if (provider === 'source') return this.#listSource(segments, signal, stat);
    if (provider === 'dev') return this.#listDev(segments, label, signal);
    if (provider === 's3') return this.#listS3(segments, label, signal);
    return this.#listAutoindex(segments, label, signal);
  }

  // A local folder lists itself (localfiles.js), in physical names like every provider; an absent folder is an empty one.
  async #listSource(segments, signal, stat = false) {
    const raw = await this.source.list(segments, signal, stat ? { stat: true } : undefined);
    throwIfAborted(signal);
    return raw ?? [];
  }

  // Our servers (`web-atomic-file-database-explorer serve`, the explorer exe's `web`): GET <folder>/?list=1 → {"entries":[{"name","size","dir"}]},
  // logical names. Any other static server answers this with a 404 (an empty band), a 403 or its own HTML folder page: neither is a listing,
  // so it is said as NO_LISTING (the store then reads its published layer only — correct for a settled store) rather than failing the open.
  async #listDev(segments, folder, signal) {
    const url = this.#folderUrlOf(segments) + '?list=1';
    let r;
    try {
      r = await this.fetchBytes(url, `${folder}/?list=1`, signal);
    } catch (e) {
      if (e?.status === 403 || e?.status === 401) throw Object.assign(new Error(`${folder}/ cannot be listed here (HTTP ${e.status})`), { code: 'NO_LISTING' });
      throw e;
    }
    if (!r.bytes) return [];
    let json;
    try { json = JSON.parse(new TextDecoder().decode(r.bytes)); } catch {
      throw Object.assign(new Error(`${folder}/?list=1 is not a listing (this server is not web-atomic-file-database-explorer serve)`), { code: 'NO_LISTING' });
    }
    return Array.isArray(json?.entries) ? json.entries : [];
  }

  // nginx `autoindex_format json` (and Apache's mod_autoindex JSON variants of the same shape): [{ name, type: 'file'|'directory', size }].
  async #listAutoindex(segments, folder, signal) {
    const r = await this.fetchBytes(this.#folderUrlOf(segments), `${folder}/`, signal);
    if (!r.bytes) return [];
    const json = JSON.parse(new TextDecoder().decode(r.bytes));
    const rows = Array.isArray(json) ? json : Array.isArray(json?.entries) ? json.entries : [];
    // nginx names a row's time `mtime` (an RFC 1123 date): kept as `modified` where it reads as one
    return rows.map((row) => ({ name: row.name, size: row.size ?? null, dir: row.type === 'directory' || row.dir === true, modified: row.mtime ?? row.modified ?? null }));
  }

  // S3 ListObjectsV2 against a PUBLIC bucket (unauthenticated): prefix + delimiter '/', following continuation tokens, bounded.
  async #listS3(segments, folder, signal) {
    const { bucketUrl, prefix } = this.s3 ?? deriveS3(this.url);
    const keyPrefix = prefix + (segments.length ? segments.join('/') + '/' : '');
    const out = [];
    let token = null;
    for (let page = 0; page < MAX_LIST_PAGES && out.length < MAX_LIST_ENTRIES; ++page) {
      // Spelled with encodeURIComponent, not URLSearchParams: that writes a space as '+', and a key prefix is matched byte for byte.
      let q = `list-type=2&prefix=${encodeURIComponent(keyPrefix)}&delimiter=%2F`;
      if (token) q += `&continuation-token=${encodeURIComponent(token)}`;
      const r = await this.fetchBytes(`${bucketUrl}?${q}`, `${folder}/?list-type=2`, signal);
      if (!r.bytes) break;
      const xml = new TextDecoder().decode(r.bytes);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = xmlText(m[1], 'Key');
        if (key === null || !key.startsWith(keyPrefix)) continue;
        const name = key.slice(keyPrefix.length);
        if (!name || name.includes('/')) continue;
        out.push({ name, size: Number(xmlText(m[1], 'Size') ?? 0), dir: false, modified: xmlText(m[1], 'LastModified') });
      }
      for (const m of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
        const p = xmlText(m[1], 'Prefix');
        if (p === null || !p.startsWith(keyPrefix)) continue;
        const name = p.slice(keyPrefix.length).replace(/\/$/, '');
        if (name) out.push({ name, size: null, dir: true });
      }
      if (xmlText(xml, 'IsTruncated') !== 'true') break;
      token = xmlText(xml, 'NextContinuationToken');
      if (!token) break;
    }
    return out;
  }
}

/**
 * A listing entry's time as milliseconds since 1970 (UTC), or null: a number is taken as such, a string as an ISO 8601 or RFC 1123 time (a time with no
 * zone is UTC, never the reader's zone).
 */
export function modifiedMsOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  let text = value.trim();
  // ISO 8601 with a time and no zone: UTC (Date.parse would read it in the reader's own zone)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += 'Z';
  const ms = Date.parse(text);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** `promise`, or an AbortError as soon as `signal` aborts (the promise itself runs on: it is shared). */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/** Bytes as JSON (UTF-8, BOM tolerated), or null when they are not JSON. */
function jsonOf(bytes) {
  try {
    let text = new TextDecoder('utf-8').decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch { return null; }
}

/**
 * @typedef {{name: string, size: number|null, dir: boolean, modified?: number}} ListEntry  `modified`: ms since 1970 UTC, where the provider gave a time
 */

/**
 * A local folder standing in for the network (src/store/localfiles.js makes one from a directory handle, a dropped entry or a FileList).
 * Segments are PHYSICAL names, as on disk; `read` resolves null for an absent object, `list` [] for an absent folder.
 * @typedef {{kind: string, name: string, url: string,
 *            read: (segments: string[], signal?: AbortSignal) => Promise<Uint8Array|null>,
 *            file?: (segments: string[], signal?: AbortSignal) => Promise<Blob|null>,   // the File itself (a picture for an object URL)
 *            list: (segments: string[], signal?: AbortSignal, options?: {stat?: boolean}) => Promise<ListEntry[]>}} LocalSource   // stat: size and date each file
 */

function xmlText(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!m) return null;
  return m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// A virtual-hosted bucket URL (https://bucket.s3.region.amazonaws.com/some/prefix/, or an S3 website / any other host) lists at its origin
// with the path as the key prefix. A PATH-STYLE URL (https://s3.region.amazonaws.com/bucket/some/prefix/ — the host names no bucket) lists at
// origin/bucket/ with the rest of the path as the prefix. A CDN in front of the bucket cannot be told apart from here: such a deployer passes
// `s3: { bucketUrl, prefix }` (the host page: `?bucket=`), or routes `/?list-type=2` at the CDN's root to the bucket (docs/DEPLOY.md).
export function deriveS3(storeUrl) {
  const u = new URL(storeUrl, globalThis.location?.href ?? 'http://localhost/');
  const path = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (/^s3([.-][a-z0-9-]+)*\.amazonaws\.com(\.cn)?$/i.test(u.hostname) && !/^s3-website/i.test(u.hostname)) {
    const slash = path.indexOf('/');
    const bucket = slash < 0 ? path : path.slice(0, slash);
    return { bucketUrl: `${u.origin}/${encodeURIComponent(bucket)}/`, prefix: slash < 0 ? '' : path.slice(slash + 1) };
  }
  return { bucketUrl: `${u.origin}/`, prefix: path };
}
