/**
 * <pitch>
 * THE STORE CENSUS (a port of the console explorer's StoreCensus, as its info page reads it): one listing of the whole store, for what it holds by
 * the part of the store each object belongs to and, in the top foundation layer, by the kind of data a family keeps, and for the oldest and newest
 * object, which date a store that keeps no stamp of its own. What the Database info page shows under SIZE and DATES.
 * </pitch>
 * <pledge>
 * `takeCensus(files, { signal, onProgress })` lists the store's LOGICAL objects (each one's current version, as S3 keys them) through `files.list`
 * (src/store/files.js, `stat: true`), folder by folder from the root, and answers `{ objects, bytes, unsized, areas, kindBytes, oldestUtc, newestUtc,
 * dated, truncated, failed }`, or null when the store cannot be listed here (a host with no listing: the root lists nothing, or no `database.json.gz`).
 * The areas are the model's: `top foundation layer` (`0/`), `log`, `settling layers` (`l/`), `identifiers` (`i/`), `blobs` (`b/`) and `control` (everything
 * else, a root object among it). `kindBytes` splits the top foundation layer by its families' kinds (StoreCensus.KindGroup): `records`, `indexes`,
 * `history`, `time series`, `bookkeeping` (any other kind, and a family whose folders do not decode). Only a page is counted by kind
 * (`0/{type}/{kind}/{level}/...`), as the model counts it. The dates are the earliest and latest LAST WRITE any object's listing gave, ISO 8601 UTC, or
 * null where no listing gave one (a listing carries no creation time, so the oldest write stands for the creation); `dated` counts the objects that had
 * one. `unsized` counts the objects listed with no size, whose bytes are not in `bytes`. A walk that passes MAX_CENSUS_OBJECTS objects, MAX_CENSUS_DEPTH
 * folders deep or MAX_PENDING_FOLDERS folders waiting stops there and says so (`truncated`); a listing that fails after the root ends the walk with what
 * was counted and its message (`failed`), as the model reports what it counted. `onProgress(objects)` is told every CENSUS_PROGRESS_EVERY objects and
 * at the end. An abort rejects with an AbortError.
 * </pledge>
 * <plan>
 * A walk over a stack of folders, CENSUS_PARALLEL listings at a time (a folder listing is one round trip over HTTP), holding the per-area tallies and
 * the folders still to list, never the listing itself. Sizes come from the listing (the dev server's, S3's, a local folder's with `stat`); a provider
 * that sizes nothing leaves every object unsized. This is the only module that lists a whole store, and it does so only when asked: a frozen copy's
 * reads never list (SPEC "Reading a store's files"), and its census lists it only where its host can.
 * </plan>
 */

import { parseFamilySegment } from './family.js';
import { throwIfAborted } from './files.js';

/** The most objects one census counts; past it the walk stops and says so. */
export const MAX_CENSUS_OBJECTS = 5_000_000;
/** The deepest folder a census lists (a store's paths are a handful of segments; a Taco's levels a few more). */
export const MAX_CENSUS_DEPTH = 32;
/** The most folders waiting to be listed at once; past it the walk stops and says so. */
export const MAX_PENDING_FOLDERS = 200_000;
/** Listings in flight at once. */
export const CENSUS_PARALLEL = 4;
/** How many objects pass between two progress reports (the model's StoreCensus.ProgressEvery). */
export const CENSUS_PROGRESS_EVERY = 1000;

/** The area of a store each top-level folder is (StoreCensus.Count). */
const AREAS = Object.freeze({ 0: 'top foundation layer', log: 'log', l: 'settling layers', i: 'identifiers', b: 'blobs' });
export const TOP_LAYER_AREA = AREAS[0];

/** The kind of data a top foundation layer family of `kind` holds, as `kindBytes` names it (StoreCensus.KindGroup). */
export function kindGroupOf(kind) {
  switch (kind) {
    case 'record': case 'keyedRecord': return 'records';
    case 'index': case 'wildcard': case 'scopedIdIndex': return 'indexes';
    case 'history': return 'history';
    case 'samples': case 'aggregates': case 'summaries': case 'summaryAggregates': return 'time series';
    default: return 'bookkeeping';
  }
}

/**
 * A tally of objects by their logical paths: what a walk adds to one object at a time (`count`), apart from the walk, so a test can count a listing of its
 * own. `answer()` gives the census's shape.
 */
export class CensusTally {
  objects = 0;
  bytes = 0;
  unsized = 0;
  dated = 0;
  oldest = null;
  newest = null;
  truncated = false;
  failed = null;
  /** @type {Map<string, {objects: number, bytes: number}>} */ areas = new Map();
  /** @type {Map<string, number>} */ kindBytes = new Map();

  /**
   * One object.
   * @param {string} key  its logical path, '/' between segments
   * @param {number|null} size  its stored bytes, or null when the listing gave none
   * @param {number|null} [modified]  its last write, ms since 1970 UTC, or null
   */
  count(key, size, modified = null) {
    ++this.objects;
    const bytes = Number.isFinite(size) && size >= 0 ? size : 0;
    if (!(Number.isFinite(size) && size >= 0)) ++this.unsized;
    this.bytes += bytes;
    if (Number.isFinite(modified) && modified > 0) {
      ++this.dated;
      if (this.oldest === null || modified < this.oldest) this.oldest = modified;
      if (this.newest === null || modified > this.newest) this.newest = modified;
    }
    const parts = String(key).split('/');
    const area = parts.length < 2 ? 'control' : Object.hasOwn(AREAS, parts[0]) ? AREAS[parts[0]] : 'control';
    const tally = this.areas.get(area) ?? { objects: 0, bytes: 0 };
    tally.objects += 1;
    tally.bytes += bytes;
    this.areas.set(area, tally);
    // a family is a type folder and a kind folder (FamilyCode), so a page key is layer / type / kind / level / ...
    if (area !== TOP_LAYER_AREA || parts.length < 5) return;
    const family = parseFamilySegment(`${parts[1]}/${parts[2]}`);
    const group = family ? kindGroupOf(family.kind) : 'bookkeeping';
    this.kindBytes.set(group, (this.kindBytes.get(group) ?? 0) + bytes);
  }

  /** The census's answer (the Pledge above). */
  answer() {
    const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
    return {
      objects: this.objects, bytes: this.bytes, unsized: this.unsized,
      areas: Object.fromEntries([...this.areas].map(([name, t]) => [name, { ...t }])),
      kindBytes: Object.fromEntries(this.kindBytes),
      oldestUtc: iso(this.oldest), newestUtc: iso(this.newest), dated: this.dated,
      truncated: this.truncated, failed: this.failed,
    };
  }
}

/**
 * Lists the whole store once (the Pledge above).
 * @param {import('./files.js').StoreFiles} files
 * @param {{ signal?: AbortSignal, onProgress?: (objects: number) => void, maxObjects?: number }} [options]
 * @returns {Promise<object|null>}
 */
export async function takeCensus(files, options = {}) {
  const signal = options.signal;
  const maxObjects = options.maxObjects ?? MAX_CENSUS_OBJECTS;
  throwIfAborted(signal);
  let root;
  try {
    root = await files.list('', { signal, stat: true });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    if (e?.code === 'NO_LISTING') return null;
    throw e;
  }
  // A host that cannot list answers an empty root (a static server's 404 for `?list=1`): every store holds its manifest at the root
  if (!root.some((e) => !e.dir && e.name === 'database.json.gz')) return null;
  const tally = new CensusTally();
  let reported = 0;
  const report = () => { if (tally.objects - reported >= CENSUS_PROGRESS_EVERY) { reported = tally.objects; options.onProgress?.(tally.objects); } };
  /** Folders still to list: `{ path, depth }`. */
  const pending = [];
  const take = (folder, depth, entries) => {
    for (const e of entries) {
      if (tally.objects >= maxObjects) { tally.truncated = true; return; }
      const path = folder ? `${folder}/${e.name}` : e.name;
      if (e.dir) {
        if (depth + 1 > MAX_CENSUS_DEPTH || pending.length >= MAX_PENDING_FOLDERS) { tally.truncated = true; continue; }
        pending.push({ path, depth: depth + 1 });
        continue;
      }
      tally.count(path, e.size, e.modified ?? null);
      report();
    }
  };
  take('', 0, root);
  // CENSUS_PARALLEL folders listed at a time, the newest found first (depth first, so the stack stays as small as the tree is deep and wide). BOUNDED:
  // every round lists at least one folder, and no more folders are listed than MAX_CENSUS_OBJECTS
  for (let listed = 0; pending.length && listed < MAX_CENSUS_OBJECTS && tally.objects < maxObjects;) {
    throwIfAborted(signal);
    const round = pending.splice(Math.max(0, pending.length - CENSUS_PARALLEL));
    listed += round.length;
    const answers = await Promise.all(round.map((folder) => files.list(folder.path, { signal, stat: true }).then(
      (entries) => ({ folder, entries }),
      (error) => { if (error?.name === 'AbortError') throw error; return { folder, error }; })));
    for (const { folder, entries, error } of answers) {
      if (error) { tally.failed ??= `${folder.path}/: ${error?.message ?? error}`; continue; }
      take(folder.path, folder.depth, entries);
    }
    if (tally.failed !== null) break;
  }
  throwIfAborted(signal);
  if (pending.length && tally.failed === null) tally.truncated = true;
  options.onProgress?.(tally.objects);
  return tally.answer();
}
