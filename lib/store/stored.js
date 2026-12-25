/**
 * <pitch>
 * A page of one stored tree's entries with every layer merged, in the shape `GET /db/{db}/stored/range` answers (../../../AtomicFileDatabaseServer/
 * WIRE_CONTRACT.md section 10): what the in-browser engine answers for the engine API's `storedRange`, so a caller that reads stored entries reads them
 * the same from a store in the browser as from the server.
 * </pitch>
 * <pledge>
 * `storedRange(store, { tree, after, limit }, { signal })` answers `{ entries: [{ key, value }], next }`: the entries of the tree named by its path segment
 * (as `trees` lists it) in key order, from just after `after` (a key's JSON text, as a page's `next` gives it once written as JSON), at most `limit`
 * (default DEFAULT_STORED_RANGE_LIMIT, at most MAX_STORED_RANGE_LIMIT) and fewer once MAX_STORED_RANGE_CHARS of JSON is gathered. Each key and value is in
 * the engine's own JSON form, as its JSON pages hold them (AtomicFileDatabase.EnumerateStoredEntriesAsync): a record tree's key is the record id (a
 * number) and its value the stored row (the record's members as decoded, a member at its default omitted); an index or wildcard tree's key is the
 * stored key (a string) and its value the id set as a range array (`[5, "7-9"]`), or `{ ids, freq, pos }` where the index keeps a posting's data. `next` is the last entry's key when more follow, else
 * null. A tree this engine does not read (bookkeeping, record versions, history, caller-keyed records, a time series' trees, the type map) is refused
 * with StoredRangeError, as is a segment that names no tree, an `after` that is not one of the tree's keys, or a bad limit.
 * </pledge>
 * <plan>
 * One merged range read (layers.js `mergedRange`, the engine's LayeredTacoView range) from `after`, the key itself skipped, stopped one entry past the
 * page so `next` says whether more follow; an index tree is read as postings at the phrase depth so a posting's data comes with it. A record's members
 * are the decode's (schema.js `decodeShaped`). MEMORY: one page.
 * </plan>
 */

import { parseFamilySegment } from './family.js';
import { mergedRange } from './layers.js';
import { READ_DEPTH } from './frame.js';

/** RuntimeDatabaseEndpoint.DefaultStoredRangeLimit, MaxStoredRangeLimit and MaxStoredRangeBytes (counted, as there, in the JSON's characters). */
export const DEFAULT_STORED_RANGE_LIMIT = 100;
export const MAX_STORED_RANGE_LIMIT = 10_000;
export const MAX_STORED_RANGE_CHARS = 4 * 1024 * 1024;

/** The trees this engine reads, and whether their keys are record ids (numbers) or stored keys (strings). */
const READ_KINDS = Object.freeze({ record: 'number', index: 'string', scopedIdIndex: 'string', wildcard: 'string' });

/** A stored range this engine cannot answer: the request's fault, or a tree it does not read (the route's 400). */
export class StoredRangeError extends Error {}

/**
 * @param {object} store the Store (src/store/layers.js)
 * @param {{ tree: string, after?: string|null, limit?: number }} request
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ entries: { key: number|string, value: unknown }[], next: number|string|null }>}
 */
export async function storedRange(store, request, options = {}) {
  const tree = request?.tree;
  const family = typeof tree === 'string' ? parseFamilySegment(tree) : null;
  if (!family) throw new StoredRangeError(`'${tree}' is not a stored tree's segment`);
  const keyType = Object.prototype.hasOwnProperty.call(READ_KINDS, family.kind) ? READ_KINDS[family.kind] : undefined;
  if (keyType === undefined) throw new StoredRangeError(`this engine reads no ${family.kind} tree: only record, index, scoped-id index and wildcard trees`);
  const limit = request.limit ?? DEFAULT_STORED_RANGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORED_RANGE_LIMIT) throw new StoredRangeError(`a stored range's limit is a whole number from 1 to ${MAX_STORED_RANGE_LIMIT}, not '${limit}'`);
  let after;
  if (request.after !== undefined && request.after !== null) {
    try { after = JSON.parse(request.after); } catch (e) { throw new StoredRangeError(`'${request.after}' is not a key of tree '${tree}': ${e.message}`); }
    if (typeof after !== keyType || (keyType === 'number' && !Number.isSafeInteger(after))) throw new StoredRangeError(`'${request.after}' is not a key of tree '${tree}'`);
  }
  const postings = family.kind === 'index' || family.kind === 'scopedIdIndex';
  const entries = [];
  let chars = 0;
  let next = null;
  // An index set whose last id was removed is still an entry, its set empty, as the engine's route gives it: only a tombstoned key is none (WIRE_CONTRACT section 10).
  const range = mergedRange(store, family.kind, Number(family.typeNumber), after, undefined, { signal: options.signal, postings, depth: READ_DEPTH.phrase, maxPages: Infinity, emptied: () => false });
  for await (const [key, merged] of range) {
    if (after !== undefined && key === after) continue;   // the low bound is inclusive, and the caller asked for the keys after it
    if (entries.length >= limit || chars >= MAX_STORED_RANGE_CHARS) { next = entries[entries.length - 1].key; break; }
    const value = family.kind === 'record' ? rowOf(merged) : postings ? await indexSetOf(merged) : rangeArray(merged);
    entries.push({ key, value });
    chars += JSON.stringify(key).length + JSON.stringify(value).length;
  }
  return { entries, next };
}

/** A record tree's merged entry as the engine's JSON writes its row: the record's members. */
function rowOf(merged) {
  if (!merged || typeof merged !== 'object') throw new StoredRangeError('a record tree holds an entry this engine cannot read as a row');
  return 'value' in merged ? merged.value : merged;
}

/** An index entry merged as postings (`{ runs, load }`, layers.js mergePostingsNewestFirst) as IndexSetJsonConverter writes it. */
async function indexSetOf(merged) {
  const data = merged.load ? await merged.load() : null;
  if (!data || (!data.freq && !data.pos)) return rangeArray(merged.runs);
  return { ids: rangeArray(runsOf(data.ids)), ...(data.freq ? { freq: data.freq } : {}), ...(data.pos ? { pos: data.pos } : {}) };
}

/** Runs (`[[first, last], …]`) as RangeListJsonConverter writes them: a lone id as a number, a run as `"first-last"`. */
function rangeArray(runs) {
  return runs.map(([first, last]) => (first === last ? first : `${first}-${last}`));
}

/** Ascending ids as runs. */
function runsOf(ids) {
  const runs = [];
  for (const id of ids) {
    const last = runs[runs.length - 1];
    if (last && id === last[1] + 1) last[1] = id;
    else runs.push([id, id]);
  }
  return runs;
}
