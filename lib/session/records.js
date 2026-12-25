/**
 * <pitch>
 * Small read helpers over a Session that several surfaces share: the FILE record of a piece (every row the reading view draws needs its
 * document's path, to find the pictures it links), a document's NAME (a document store's documents are named by their text, never their file
 * names), and a bounded walk of reading order.
 * </pitch>
 * <pledge>
 * Built on the session interface alone. Nothing here is a cache of the corpus: the document cache holds file records only and the name cache
 * one line per document, each bounded by count, and the walk holds one window at a time and stops at MAX_SCAN places.
 * </pledge>
 * <plan>
 * `documentsOf` batches the distinct document ids of a page of pieces into one `records` call through a bounded LRU; `documentNamesOf` reads a
 * document's start and walks it until its first visible heading (at most MAX_NAME_SCAN places), or a part's section chain; `walk` pages `window`
 * forward and reads each page's records in one call.
 * </plan>
 */

import { LruCache, signalOf, throwIfAborted } from './loader.js';
import * as entries from './entries.js';

/** File records remembered per session (a set has four; a folder of notes a few hundred; beyond that the LRU forgets). */
export const MAX_DOCUMENTS = 512;
/** The most places one walk examines — a run of hidden pieces longer than this is a corrupt store, and a keystroke must not hang on it. */
export const MAX_SCAN = 65_536;
/** Places read per window while walking. */
export const WALK_BATCH = 64;

const caches = new WeakMap();

/** The per-session cache of FILE records: `get(documentId, options)` → the file's entry or null; `peek(id)` without a read. */
export function documentsOf(session) {
  let cache = caches.get(session);
  if (!cache) {
    const lru = new LruCache(MAX_DOCUMENTS);
    cache = {
      peek: (id) => lru.peek(id)?.value ?? null,
      async get(id, options) {
        if (id === null || id === undefined) { throwIfAborted(signalOf(options)); return null; }
        const held = lru.get(id);
        if (held) return held.promise;
        const promise = session.record(id, options);
        const slot = { promise, value: null };
        lru.set(id, slot);
        try { slot.value = await promise; } catch (e) { if (lru.peek(id) === slot) lru.delete(id); throw e; }
        return slot.value;
      },
    };
    caches.set(session, cache);
  }
  return cache;
}

/** Document names remembered per session. */
export const MAX_NAMED_DOCUMENTS = 4096;
/** The most places a document's name is looked for in: past them, a document whose first heading is that far in is named by its first line. */
export const MAX_NAME_SCAN = 1024;

const names = new WeakMap();

/**
 * The per-session cache of DOCUMENT NAMES: `get(documentId, options)` → what a reading surface calls the document, or null for a file that was not
 * split into pieces (a raw file — a picture, a file indexed whole), whose file name stands. A document store's documents are named by their text,
 * never their file names: the first visible heading a reader meets in the document; a document with none, its first visible line; a later PART of
 * a set (one carrying a sectionId), the outermost visible heading it continues. Single-line, as `entries.flattenLabel` makes a label.
 */
export function documentNamesOf(session) {
  let cache = names.get(session);
  if (!cache) {
    const lru = new LruCache(MAX_NAMED_DOCUMENTS);
    cache = {
      peek: (id) => lru.peek(id)?.value ?? null,
      async get(id, options) {
        if (id === null || id === undefined) { throwIfAborted(signalOf(options)); return null; }
        const held = lru.get(id);
        if (held) return held.promise;
        const promise = nameOfDocument(session, id, signalOf(options));
        const slot = { promise, value: null };
        lru.set(id, slot);
        try { slot.value = await promise; } catch (e) { if (lru.peek(id) === slot) lru.delete(id); throw e; }
        return slot.value;
      },
    };
    names.set(session, cache);
  }
  return cache;
}

/**
 * What a reading surface calls a FILE entry: a split document's name (`documentNamesOf`), else — a raw file, whose name is what it is — its path.
 * @returns {Promise<string>}
 */
export async function fileLabelOf(session, file, options) {
  if (!file) return '';
  const name = entries.isFile(file) ? await documentNamesOf(session).get(file.id, options) : null;
  return name ?? entries.pathOf(file);
}

/** A piece addressed within its document, `<document name> [1.3.2]` (entries.displayPath with the document named by its text); a file, its label. */
export async function pieceLabelOf(session, file, entry, options) {
  if (!entry || entries.isFile(entry)) return fileLabelOf(session, file ?? entry, options);
  const address = entries.addressOf(entry);
  return `${await fileLabelOf(session, file, options)}${address ? ` [${address}]` : ''}`;
}

async function nameOfDocument(session, id, signal) {
  const start = await session.seek({ documentId: id }, { signal });
  if (!start || start.documentId !== id) return null;   // no pieces: not split, so its file name stands
  const file = await documentsOf(session).get(id, { signal });
  // A later part begins inside a heading the previous part left open: the outermost visible one on that chain names it.
  let at = entries.sectionIdOf(file);
  let outermost = null;
  for (let depth = 0; at !== null && depth < MAX_SECTION_DEPTH; ++depth) {
    const record = await session.record(at, { signal });
    if (!record || entries.isFile(record)) break;
    if (entries.isHeading(record) && !entries.isHidden(record)) outermost = record;
    at = entries.sectionIdOf(record);
  }
  if (outermost) return firstLine(outermost);
  let line = null;
  for await (const { place, entry } of walk(session, start.id, +1, { signal, limit: MAX_NAME_SCAN, inclusive: true })) {
    if (place.documentId !== id) break;
    if (!entry || entries.isHidden(entry)) continue;
    if (entries.isHeading(entry)) return firstLine(entry);
    line ??= firstLine(entry);
  }
  return line;
}

/** How deep a section chain is followed; deeper is corruption, not structure. */
const MAX_SECTION_DEPTH = 64;

/** A piece's first line of plain text, as one label, or null when it has none. */
function firstLine(entry) {
  const s = entries.plainText(entry);
  const end = s.search(/[\r\n]/);
  return entries.flattenLabel(end < 0 ? s : s.slice(0, end));
}

/**
 * Walks reading order from `from` in direction `dir` (+1 / -1), yielding `{ place, entry }` — every place, hidden or not; the caller filters.
 * `inclusive` yields `from` itself first. Reads one window of `batch` places and their records at a time; stops at the end of the corpus, at
 * `limit` places, or when `from` has no place.
 * @param {import('./session.js').Session} session
 * @param {number} from
 * @param {1|-1} dir
 * @param {{ signal?: AbortSignal, limit?: number, inclusive?: boolean, batch?: number }} [options]
 */
export async function* walk(session, from, dir, { signal, limit = MAX_SCAN, inclusive = false, batch = WALK_BATCH } = {}) {
  let id = from;
  let first = true;
  let examined = 0;
  const size = Math.max(1, Math.min(1000, batch | 0));
  for (let windows = 0; examined < limit && windows < limit; ++windows) {
    const w = await session.window(id, dir > 0 ? { after: size, signal } : { before: size, signal });
    if (!w || w.index < 0) return;
    const keepSelf = inclusive && first;
    first = false;
    const places = dir > 0 ? w.places.slice(keepSelf ? w.index : w.index + 1) : w.places.slice(0, keepSelf ? w.index + 1 : w.index).reverse();
    if (places.length === 0) return;
    const entries = await session.records(places.map((p) => p.id), { signal });
    throwIfAborted(signal);
    for (let k = 0; k < places.length; ++k) {
      if (++examined > limit) return;
      yield { place: places[k], entry: entries[k] };
    }
    if (dir > 0 ? w.atEnd : w.atStart) return;
    id = places[places.length - 1].id;
  }
}
