/**
 * <pitch>
 * Opening a AtomicFileDatabase store for READING over HTTP: the manifest gate, the registers, the layer stack a read must descend, the per-key
 * merge across it, and the codecs every tree is read with.
 * </pitch>
 * <pledge>
 * `checkManifest` refuses (StoreRefusedError) a store this reader cannot read correctly rather than misreading it: one demanding a reader newer than
 * IMPLEMENTED_FORMAT_VERSION (25), one written before OLDEST_READABLE_FORMAT_VERSION (25: the paged property registers), one declaring a codec it cannot
 * decode, or another engine's. A store between those reads as the engine reads it: the published state only, merged newest layer first per key. `tableTreeCodec` reads
 * one of the file system's tables (the file table and chunk locations) as the engine wrote it, in the table format or the gzipped JSON before it;
 * `jsonTreeCodec` reads any raw string-keyed tree of the store's root written in JSON. A Store keeps, per immutable type, its slice stacks
 * (`immutableLayers`), newest slice first, each with its slice's start (`startTicks`, BigInt ticks from the Unix epoch) and whether its `derived`
 * marker stands (`derived`), which is what a time series' reader judges settled hours by. A slice's own band (`l/v/{type}/{slice}/`, DESIGN.SettlingStrata.md,
 * "Types that combine in any order") is read in front of its top foundation layer: its registered layers, newest first, each with the slice's start and never derived, so
 * a slice with a band holds its hours in more than one layer and none of them is final.
 * </pledge>
 * <plan>
 * The ports, read side only, are listed below.
 * </plan>
 * <pin>
 * The store's layout and formats are the engine's (`SPEC.md` "The store", `../docs/PIN.md`); this module follows them and owns nothing frozen.
 * </pin>
 */

// Opening a AtomicFileDatabase store for READING over HTTP: the manifest gate, the registers, the layer stack a read must descend, and the per-key
// merge across it. Ports, read side only:
//   DatabaseManifest / DatabaseCompatibility  the gate: refuse `minReadVersion` above IMPLEMENTED_FORMAT_VERSION, refuse a declared codec we
//                                            cannot decode (FindMissingCodecs) — a page in an unknown format would read as ABSENT, not fail
//   AtomicFileDatabase.Layout                      every root name: `database.json.gz`, `t.json.gz`, `n/{type}/`, `y/s/`, `l/r/`, `v/`, and the layer folders
//   TypeRegistry / DenseNameRegister         `t`: {"names":[…]}, array position = the dense type number
//   PropertyShortcutRegister / PagedNameRegister  `n/{typeName}/` (format 25): pages `p/{i}.json.gz`, {"names":[…]} of up to 1,024 names, a name's
//                                            number its page times 1,024 plus its position; one object per name, `k/{sha256 hex of its UTF-8}.json.gz`,
//                                            {"name","number"}, which decides a name listed at two positions (a lost race's hole)
//   SettlingLayerRegistry.TryParseName        `l/r/{lsn:D19}-[{ema}-][{order}-]{token}.json` (`.pending` ignored), content under `l/{token}/`
//   SettlingLayerStack.RefreshAsync           newest (highest lsn, then token) first
//   SliceStackRegistry / SliceStackView       `v/{type}/1/{slice}.json.gz` beside each slice's stack `v/{type}/1/{slice}/`, its `derived` marker
//                                            `{slice}.derived.{run}.json.gz`; an immutable type is read from the settling band and then its stacks
//   SliceBands                               a slice's own band, `l/v/{type}/{slice}/`, laid out as the trunk band under `l/` (`r/` its registrations);
//                                            read in front of the slice's top foundation layer, newest layer first (SliceStackView, 2026-11-27)
//   AtomicFileDatabase.OpenAsync                    the persistent base is the ONE folder `0` (Layout.Layer0Mount: the foundation, which in every store
//                                            OpenAsync builds is also the top foundation layer; foundation layers exist in the design but OpenAsync mounts none)
//   LayerChangeMerge.TryMerge                per key, newest layer first: an ASSIGN wins (its value, a stored null too), a DELETE leaves the key
//                                            absent (the tombstone), a range add/remove
//                                            is applied over what lies beneath, nothing falls through, and a record MERGE (a write-once value's
//                                            copy) is its value where nothing lies beneath and the copy beneath where something does: copies of a
//                                            write-once value are one value (the engine refuses two that differ), and a merged type's own merge is
//                                            not ported
// A web reader sees PUBLISHED state only: the log (`log/`), the id system (`i/`), leases and `storage.now.json.gz` are never fetched.

import { StoreFiles, signalOf, throwIfAborted } from './files.js';
import { familySegment, typeFolder } from './family.js';
import { tryDecode as compactTryDecode } from './compactnumber.js';
import { Tree, EMPTY_LEAF, segmentOfString, segmentOfInteger, compareKeys, READ_DEPTH } from './taco.js';
import { yieldIfDue } from '../shared/yielding.js';
import { decodeIndexLeaf, indexLeafReadEnd } from './codec/index.js';
import { decodeNode, isNodeChunk } from './codec/node.js';
import { isBundle, decodeBundlePage } from './bundle.js';
import { SchemaCatalog, decodeTypeIdSegment, encodeTypeIdSegment, memberIgnoringCase, typeIdOfSchema } from './schema.js';
import { decodeJsonPage, JSON_EXTENSION } from './codec/json.js';
import { readFrame, magicOf, FormatError } from './frame.js';
import { isGzip, gunzip } from './inflate.js';
import { indexModificationSteps, storedPostingValue, jsonPostingValue, unionPostings, exceptPostings } from './postingset.js';

/**
 * DatabaseCompatibility.CurrentFormatVersion as of this port: 0. Every stored format was reset to zero again (James, 2026-11-29; first reset 2026-10-20),
 * with every fence and every reader of an older layout removed, so a store stamped by a build before the reset carries a higher version and is refused as
 * too new (re-ingest it). Format 0 holds everything the formats before it held: the wildcard index family `w` (src/store/wildcard.js), the frequency and
 * phrase runs and their chunks in a page bundle (codec/appendix.js, bundle.js), flat rows holding the engine's members only where a type declares their
 * class, spheres (tables.js), slice stacks `v/{type}/1/{slice}/` with their `derived` markers (Store.#listSliceStacks), slices of minutes named
 * `yyyyMMddHHmm-{span}`, and settling registration names carrying a stratum, `{lsn:D19}-[{ema}-][{stratum}-]{token}` (parseRegistrationName's `stratum`).
 */
export const IMPLEMENTED_FORMAT_VERSION = 25;

/** The oldest format this reader reads (DatabaseCompatibility.OldestReadableFormatVersion): format 25 made each property register a folder of pages. */
export const OLDEST_READABLE_FORMAT_VERSION = 25;

/** The most names a property register's page holds (PagedNameRegister.PageSize): part of what a number means. */
export const NAME_REGISTER_PAGE_SIZE = 1024;

/**
 * Whether a store keeps the wildcard index, as the engine decides it at open: its manifest asks for it (`textIndexes.wildcard`).
 * @param {object} manifest the parsed database.json.gz
 */
export function hasWildcardIndex(manifest) {
  return manifest?.textIndexes?.wildcard === true;
}

/**
 * Which per-posting data a store's text postings carry, as the engine decides it at open (RecordCollection.KeepsFrequencies / KeepsPositions): the
 * manifest asks for the index (`textIndexes.frequency`, `textIndexes.phrase`). Positions count a frequency, so the phrase index keeps frequencies too.
 * `frequencyRun` says whether the pages carry a FREQUENCY run (the frequency index itself), so a ranking reads that far and no further; without it a
 * ranking counts frequencies from the phrase run (RecordCollection._frequencyRun).
 * @param {object} manifest the parsed database.json.gz
 * @returns {{ frequencies: boolean, positions: boolean, frequencyRun: boolean }}
 */
export function postingDataKept(manifest) {
  const phrase = manifest?.textIndexes?.phrase === true;
  const frequency = manifest?.textIndexes?.frequency === true;
  return { frequencies: frequency || phrase, positions: phrase, frequencyRun: frequency };
}
/** GzipJsonTacoChunkCodecFactory.Extension: the JSON chunk format gzipped, which every page no binary codec encodes is written as. */
export const GZIP_JSON_EXTENSION = '.json.gz';
/** The chunk codecs this reader decodes; `.json` is the baseline every build reads, `.json.gz` the format every build writes in its place. */
export const UNDERSTOOD_CODECS = Object.freeze(['.dix', '.drx', '.dtx', GZIP_JSON_EXTENSION, '.json']);
export const BASELINE_CODEC = '.json';
export const ENGINE_NAME = 'record-database';

export const LAYOUT = Object.freeze({
  manifest: 'database.json.gz',
  frozenCopyPending: 'frozen.pending.json.gz',
  frozenCopyDirectory: 'frozen.directory.json.gz',
  typeRegister: 't.json.gz',
  nameRegisterFolder: 'n',
  typeSchemaFolder: 'y/s',
  settlingMount: 'l',
  settlingRegistrations: 'l/r',
  settlePosition: 'l/p.json.gz',
  layer0: '0',
  sliceStacks: 'v',
  // THE SLICES' OWN BANDS (DESIGN.SettlingStrata.md, "Types that combine in any order"): `l/v/{type}/{slice}/`, laid out as the trunk band is under `l/`.
  sliceBands: 'l/v',
});

/**
 * SettlingLayerRegistry: `{lsn:D19}-`, then an optional EMA field (`e` + 9 hex digits) and '-', then an optional stratum field (SettlingStratum:
 * `s` + one hex digit of stratum + twelve of estimated bytes) and '-', then the token; `.json.gz`.
 */
export const LSN_NAME_DIGITS = 19;
const EMA_FIELD_LENGTH = 1 + 3 * 3;
const STRATUM_FIELD_LENGTH = 2 + 12;

/** A registration's extension (SettlingLayerRegistry.RegistrationExtension): every control object is gzipped JSON. */
export const REGISTRATION_EXTENSION = '.json.gz';

/** Parses a registration file name, or null for anything else (a `.pending.gz` announcement, a stray object). */
export function parseRegistrationName(name) {
  if (!name.endsWith(REGISTRATION_EXTENSION)) return null;
  const stem = name.slice(0, -REGISTRATION_EXTENSION.length);
  if (stem.length < LSN_NAME_DIGITS + 2 || stem[LSN_NAME_DIGITS] !== '-') return null;
  const digits = stem.slice(0, LSN_NAME_DIGITS);
  if (!/^[0-9]+$/.test(digits)) return null;
  let rest = stem.slice(LSN_NAME_DIGITS + 1);
  let ema = null;
  if (rest.length > EMA_FIELD_LENGTH && rest[EMA_FIELD_LENGTH] === '-' && /^e[0-9a-fA-F]{9}$/.test(rest.slice(0, EMA_FIELD_LENGTH))) {
    ema = rest.slice(0, EMA_FIELD_LENGTH);
    rest = rest.slice(EMA_FIELD_LENGTH + 1);
  }
  // THE STRATUM FIELD, after any EMA (DESIGN.SettlingStrata.md; its marker `s`, `o` until 2026-12-19, renamed outright): a layer's stratum and estimated
  // bytes, which this reader keeps but does not need to read a stack.
  let stratum = null;
  const stratumField = /^s([1-9a-f])([0-9a-f]{12})$/.exec(rest.slice(0, STRATUM_FIELD_LENGTH));
  if (rest.length > STRATUM_FIELD_LENGTH && rest[STRATUM_FIELD_LENGTH] === '-' && stratumField) {
    stratum = { stratum: parseInt(stratumField[1], 16), bytes: parseInt(stratumField[2], 16) };   // at most 2^48, exact as a number
    rest = rest.slice(STRATUM_FIELD_LENGTH + 1);
  }
  if (!rest) return null;
  // `order` is DEPRECATED (2026-12-13, DESIGN.SettlingBands.md): the same reading under its old names, kept for callers that read it.
  const order = stratum && { order: stratum.stratum, bytes: stratum.bytes };
  return { lsn: BigInt(digits), token: rest, ema, stratum, order, name };
}

/** The only slicer generation this reader reads, as the engine's SliceStackView does: generation 1 (a new slicer generation is a transition). */
const SLICE_GENERATION = '1';

/** SliceStackRegistry: a time slice's name, its start in UTC, `yyyyMMddHH`, or `yyyyMMddHHmm` for a span that is not a whole number of hours. */
export function isTimeSliceName(name) { return sliceStartTicks(name) !== null; }

/** A time slice's start (SliceStackRegistry.TimeSliceStart) as BigInt ticks from the Unix epoch, or null for a name that is not one. */
export function sliceStartTicks(name) {
  const match = /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})?$/.exec(String(name ?? ''));
  if (!match) return null;
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(match[i] ?? 0));
  const ms = Date.UTC(year, month - 1, day, hour, minute);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day || back.getUTCHours() !== hour || back.getUTCMinutes() !== minute) return null;
  return BigInt(ms) * 10000n;
}

/**
 * A file beside a type generation's stacks (SliceStackRegistry's Pin): a stack's registration, `{slice}.json.gz`, or its `derived` marker,
 * `{slice}.derived.{run}.json.gz` (`{run}` ASCII letters, digits, `-` and `_`); null for anything else (a work request, a claim, a retirement).
 */
export function parseSliceStackFile(name) {
  const match = /^([0-9]{10}(?:[0-9]{2})?)(\.derived\.[A-Za-z0-9_-]{1,80})?\.json\.gz$/.exec(String(name ?? ''));
  return match && isTimeSliceName(match[1]) ? { slice: match[1], derived: match[2] !== undefined } : null;
}

/**
 * The layer of the stack registered at `registration` (`v/{type}/1/{slice}.json.gz`), or null for a summary level's stack, another generation's, or
 * anything that does not parse.
 */
function sliceStackOf(registration, derived) {
  const parts = String(registration).split('/');
  if (parts.length !== 4 || parts[0] !== LAYOUT.sliceStacks || parts[2] !== SLICE_GENERATION) return null;
  const type = compactTryDecode(parts[1]);
  const file = parseSliceStackFile(parts[3]);
  if (!type || type.consumed !== parts[1].length || typeof type.value !== 'number' || !file || file.derived) return null;
  return { folder: `${LAYOUT.sliceStacks}/${parts[1]}/${SLICE_GENERATION}/${file.slice}`, role: 'immutable', lsn: null, token: null, type: type.value, slice: file.slice, startTicks: sliceStartTicks(file.slice), derived: Boolean(derived) };
}

/**
 * The slices' stacks with each slice's own band in front of its top foundation layer, newest band layer first, as SliceStackView composes them; a band whose stack was not
 * listed (registered between the two listings) is kept all the same, so its records are never out of the view.
 */
function withBands(stacks, bands) {
  const out = [];
  const placed = new Set();
  for (const stack of stacks) {
    if (!stack) continue;
    for (const band of bands) if (band.type === stack.type && band.slice === stack.slice) { out.push(band); placed.add(band); }
    out.push(stack);
  }
  for (const band of bands) if (!placed.has(band)) out.push(band);
  return out;
}

/** Stack layers by type number, each type's newest slice first (as SliceStackView orders them); layers of one slice keep the order they came in. */
function stacksByType(stacks) {
  const byType = new Map();
  for (const stack of stacks) {
    if (!stack) continue;
    if (!byType.has(stack.type)) byType.set(stack.type, []);
    byType.get(stack.type).push(stack);
  }
  for (const list of byType.values()) list.sort((a, b) => (a.startTicks < b.startTicks ? 1 : a.startTicks > b.startTicks ? -1 : a.slice < b.slice ? 1 : a.slice > b.slice ? -1 : 0));
  return byType;
}

/** A page's extensions, longest first so `.json.gz` is not read as `.json` (FrozenCopyDirectory's own order). */
const PAGE_EXTENSIONS = Object.freeze([GZIP_JSON_EXTENSION, '.dix', '.drx', '.dtx', '.json']);

/**
 * A frozen copy's directory (FrozenCopyDirectory, `frozen.directory.json.gz`, format 0) as the reader uses it: each tree it names by its family folder
 * (`{layer}/{type folder}/{kind}`, or `y/s` for the schema catalog) with what a Tree needs to read it without probing, the registers that exist, and the
 * registrations by path. A tree it does not name has no page.
 * @param {object} json
 * @returns {{ trees: Map<string, {rootLevel: number, rootExtension: string, nodeExtension: string|null, leafExtension: string|null, otherPages: Map<string, string>}>,
 *            registers: Set<string>, settling: string[], sliceStacks: {registration: string, derived: boolean}[], catalog: object|null, layers: string[] }}
 */
export function readDirectory(json) {
  const known = (tree) => {
    const otherPages = new Map();
    for (const path of Array.isArray(tree?.otherPages) ? tree.otherPages : []) {
      const ext = PAGE_EXTENSIONS.find((e) => String(path).endsWith(e));
      if (ext) otherPages.set(String(path).slice(0, -ext.length), ext);
    }
    return { rootLevel: Number(tree.rootLevel), rootExtension: String(tree.rootExtension), nodeExtension: tree.nodeExtension ?? null, leafExtension: tree.leafExtension ?? null, otherPages };
  };
  const trees = new Map();
  const layers = [];
  const families = [];
  for (const layer of Array.isArray(json?.layers) ? json.layers : []) {
    layers.push(String(layer.folder));
    for (const tree of Array.isArray(layer?.trees) ? layer.trees : []) {
      if (!Number.isInteger(Number(tree?.type)) || typeof tree?.kind !== 'string') continue;
      trees.set(`${layer.folder}/${typeFolder(Number(tree.type))}/${tree.kind}`, known(tree));
      families.push({ layer: String(layer.folder), typeNumber: Number(tree.type), kindName: tree.kind });
    }
  }
  const catalog = json?.catalog ? known(json.catalog) : null;
  if (catalog) trees.set(LAYOUT.typeSchemaFolder, catalog);
  // The file system's trees by their folders (`b/f/files`, `b/l/chunklocations`): one the directory does not name has no page.
  for (const entry of Array.isArray(json?.fileSystemTrees) ? json.fileSystemTrees : []) {
    if (typeof entry?.folder === 'string' && entry.tree) trees.set(entry.folder, known(entry.tree));
  }
  return {
    trees, layers, catalog, families,
    registers: new Set(Array.isArray(json?.propertyRegisters) ? json.propertyRegisters.map(String) : []),
    settling: Array.isArray(json?.settlingRegistrations) ? json.settlingRegistrations.map(String) : [],
    sliceStacks: Array.isArray(json?.sliceStacks) ? json.sliceStacks.filter((stack) => typeof stack?.registration === 'string').map((stack) => ({ registration: stack.registration, derived: typeof stack.derived === 'string' })) : [],
  };
}

/** Refused opens carry a code so a host can say which rule refused them. */
export class StoreRefusedError extends Error {
  constructor(message, code) { super(message); this.name = 'StoreRefusedError'; this.code = code; }
}

/**
 * The gate, as DatabaseCompatibility.VerifyReadable + VerifyCodecsUnderstood do it.
 * @param {object} manifest the parsed database.json.gz
 */
export function checkManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new StoreRefusedError(`${LAYOUT.manifest} is not an object`, 'MANIFEST');
  if (manifest.engine !== undefined && manifest.engine !== ENGINE_NAME) {
    throw new StoreRefusedError(`${LAYOUT.manifest} names engine '${manifest.engine}', not '${ENGINE_NAME}'`, 'ENGINE');
  }
  const minRead = Number(manifest.minReadVersion ?? 0);
  if (!Number.isFinite(minRead) || minRead > IMPLEMENTED_FORMAT_VERSION) {
    throw new StoreRefusedError(`this store needs a reader of format version ${manifest.minReadVersion} or later; this reader implements version ${IMPLEMENTED_FORMAT_VERSION}`, 'VERSION');
  }
  if (minRead < OLDEST_READABLE_FORMAT_VERSION) {
    throw new StoreRefusedError(`this store was written in format version ${minRead}, which this reader no longer reads (it reads version ${OLDEST_READABLE_FORMAT_VERSION} and later); rebuild it`, 'VERSION');
  }
   const missing = (manifest.codecs ?? []).filter((c) => !UNDERSTOOD_CODECS.some((k) => k.toLowerCase() === String(c).toLowerCase()));
  if (missing.length) {
    throw new StoreRefusedError(`this store has pages written with chunk codec(s) ${missing.join(', ')}, which this reader cannot decode (they would read as absent)`, 'CODEC');
  }
}

/** Of a codec's `extensions`, the ones a tree of the store with `manifest` is probed for: the baseline (gzipped JSON) and what the manifest declares. */
export function probedExtensions(manifest, extensions) {
  const declared = (manifest?.codecs ?? []).map((c) => String(c).toLowerCase());
  return extensions.filter((e) => e === GZIP_JSON_EXTENSION || declared.includes(e.toLowerCase()));
}

/**
 * One layer of the read stack.
 * @typedef {object} Layer
 * @property {string} folder     logical folder: '0' or 'l/<token>'
 * @property {'settling'|'published'|'immutable'} role
 * @property {bigint|null} lsn   a settling layer's stamp
 * @property {string|null} token
 */

/**
 * An opened store: the gate passed, the registers read, the stack discovered. Trees are created lazily per (layer, family).
 */
export class Store {
  /**
   * @param {string} url
   * @param {{fetch?: typeof fetch, layout?: 'ldafs'|'s3', listing?: any, s3?: object, cachePages?: number, cacheBytes?: number, signal?: AbortSignal,
   *          onFetch?: Function, codecs: StoreCodecs}} options
   */
  static async open(url, options) {
    const files = options.files ?? new StoreFiles(url, options);
    const store = new Store(files, options.codecs);
    await store.#open(signalOf(options));
    return store;
  }

  constructor(files, codecs) {
    if (!codecs) throw new Error('Store needs the codec bridge (see session.js)');
    this.files = files;
    this.codecs = codecs;
    this.trees = new Map();
    this.layers = [];
    this.settlingListed = false;
    // THE SLICE STACKS (format 20, DESIGN.Slicing.md): an immutable type's stacks, by type number, newest slice first, each with its slice's start and
    // whether it is derived (what timeseries.js finalHours judges settled hours by); its families are read from the settling band and these alone.
    this.immutableLayers = new Map();
  }

  async #open(signal) {
    let manifest = await this.files.getJson(LAYOUT.manifest, { signal });
    // A frozen copy on a plain static server looks like logical paths to detection (it has no static manifest); found missing, it is looked for at version 1.
    if (manifest === null && await this.files.reconsiderAsFrozenCopy?.(signal)) manifest = await this.files.getJson(LAYOUT.manifest, { signal });
    if (manifest === null) throw new StoreRefusedError(`no ${LAYOUT.manifest} at ${this.files.url}`, 'NOT_A_STORE');
    checkManifest(manifest);
    this.manifest = manifest;
    // A FROZEN COPY IS READ BY ITS DIRECTORY (FrozenCopyDirectory): every file whose name cannot be inferred is named there, so nothing below probes or
    // lists. A store that is not a frozen copy is read as before, probing and listing, until the server's API reads live stores (SPEC.md).
    if (manifest.frozenCopy) {
      const [pending, types, directory] = await Promise.all([
        this.files.get(LAYOUT.frozenCopyPending, { signal, retain: false }),
        this.files.getJson(LAYOUT.typeRegister, { signal }),
        this.files.getJson(LAYOUT.frozenCopyDirectory, { signal }),
      ]);
      if (pending !== null) throw new StoreRefusedError(`making a frozen copy of this store did not finish (it still holds ${LAYOUT.frozenCopyPending}): create the frozen copy again`, 'FROZEN_COPY_INTERRUPTED');
      if (directory === null) throw new StoreRefusedError(`this frozen copy has no ${LAYOUT.frozenCopyDirectory}, which a reader of its files needs: create the frozen copy again`, 'NO_DIRECTORY');
      if (Number(directory.format ?? 0) !== 0) throw new StoreRefusedError(`this frozen copy's ${LAYOUT.frozenCopyDirectory} is format ${directory.format}; this reader reads format 0`, 'DIRECTORY_FORMAT');
      this.typeNames = Array.isArray(types?.names) ? types.names : [];
      this.directory = readDirectory(directory);
      const settling = this.directory.settling.map((name) => parseRegistrationName(name.slice(name.lastIndexOf('/') + 1))).filter(Boolean);
      settling.sort((a, b) => (a.lsn < b.lsn ? 1 : a.lsn > b.lsn ? -1 : a.token < b.token ? 1 : a.token > b.token ? -1 : 0));
      const seen = new Set();
      this.layers = [...settling.filter((r) => !seen.has(r.token) && seen.add(r.token)).map((r) => ({ folder: `${LAYOUT.settlingMount}/${r.token}`, role: 'settling', lsn: r.lsn, token: r.token })),
        { folder: LAYOUT.layer0, role: 'published', lsn: null, token: null }];
      this.settlingListed = true;   // the directory names every registration there is
      this.immutableLayers = stacksByType(this.directory.sliceStacks.map((stack) => sliceStackOf(stack.registration, stack.derived)));
      return;
    }
    // The pending-frozen-copy marker, the type register, the settling registry listing: independent, so together.
    const [pending, types, settling, immutable] = await Promise.all([
      this.files.get(LAYOUT.frozenCopyPending, { signal, retain: false }),
      this.files.getJson(LAYOUT.typeRegister, { signal }),
      this.#listSettling(signal),
      this.#listSliceStacks(signal).then(async (stacks) => stacksByType(withBands(stacks, await this.#listSliceBands(stacks, signal)))),
    ]);
    // A FROZEN COPY WHOSE CREATION DID NOT FINISH leaves its pending marker (DatabaseFrozenCopies): the store is neither a frozen copy nor a store to read, and the engine refuses it too.
    if (pending !== null) throw new StoreRefusedError(`making a frozen copy of this store did not finish (it still holds ${LAYOUT.frozenCopyPending}): create the frozen copy again`, 'FROZEN_COPY_INTERRUPTED');
    this.typeNames = Array.isArray(types?.names) ? types.names : [];
    this.layers = [...settling, { folder: LAYOUT.layer0, role: 'published', lsn: null, token: null }];
    this.immutableLayers = immutable;
  }

  // The slice stacks, by type: `v/` listed for its type folders, and each type's generation-1 folder for its registrations and derived markers (the
  // engine's SliceStackView lists them again as they change; this reader lists them once, at open). A store with no immutable type has no `v/`.
  // Bounded: one listing of `v/`, and one per type folder it holds.
  async #listSliceStacks(signal) {
    let types;
    try {
      types = await this.files.list(LAYOUT.sliceStacks, { signal });
    } catch (e) {
      if (e?.code === 'NO_LISTING') return [];
      throw e;
    }
    const stacks = [];
    for (const entry of types.filter((e) => e.dir)) {
      const folder = entry.name.replace(/\/$/, '');
      const prefix = `${LAYOUT.sliceStacks}/${folder}/${SLICE_GENERATION}`;
      const files = (await this.files.list(prefix, { signal })).filter((e) => !e.dir).map((e) => parseSliceStackFile(e.name)).filter(Boolean);
      const derived = new Set(files.filter((f) => f.derived).map((f) => f.slice));
      for (const file of files.filter((f) => !f.derived)) stacks.push(sliceStackOf(`${prefix}/${file.slice}.json.gz`, derived.has(file.slice)));
    }
    return stacks;
  }

  // The slices' own bands (DESIGN.SettlingStrata.md, "Types that combine in any order"): for each type the slice stacks were listed for, its folder under
  // `l/v/` listed for its slices with a band, and each slice's `r/` for its registered layers, newest first, as the engine's SliceStackView lists them; a
  // store with no sliced type lists nothing more. A layer of a slice's band is never derived, so a slice with a band holds its hours in more than one
  // layer (timeseries.js finalHours). Bounded: one listing per type with stacks, and one per slice with a band, which packing empties.
  async #listSliceBands(stacks, signal) {
    const bands = [];
    for (const typeNumber of new Set(stacks.filter(Boolean).map((stack) => stack.type))) {
      const typeFolderName = typeFolder(typeNumber);
      let slices;
      try {
        slices = await this.files.list(`${LAYOUT.sliceBands}/${typeFolderName}`, { signal });
      } catch (e) {
        if (e?.code === 'NO_LISTING') return [];
        throw e;
      }
      for (const sliceEntry of slices.filter((e) => e.dir)) {
        const slice = sliceEntry.name.replace(/\/$/, '');
        if (!isTimeSliceName(slice)) continue;
        const folder = `${LAYOUT.sliceBands}/${typeFolderName}/${slice}`;
        const regs = (await this.files.list(`${folder}/r`, { signal })).filter((e) => !e.dir).map((e) => parseRegistrationName(e.name)).filter(Boolean);
        regs.sort((a, b) => (a.lsn < b.lsn ? 1 : a.lsn > b.lsn ? -1 : a.token < b.token ? 1 : a.token > b.token ? -1 : 0));
        const seen = new Set();
        for (const r of regs.filter((reg) => !seen.has(reg.token) && seen.add(reg.token))) {
          bands.push({ folder: `${folder}/${r.token}`, role: 'immutable', lsn: r.lsn, token: r.token, type: typeNumber, slice, startTicks: sliceStartTicks(slice), derived: false, band: true });
        }
      }
    }
    return bands;
  }

  /** Whether type `typeNumber` is immutable (it has slice stacks), so its families are read from the settling band and its stacks alone. */
  isImmutable(typeNumber) { return this.immutableLayers.has(typeNumber); }

  // The settling band, newest first. Without a listing provider the band cannot be seen; a store that has settled reads correctly without it,
  // and `settlingListed` says whether the band was actually looked at (or, for a frozen copy, named by its directory).
  async #listSettling(signal) {
    let entries;
    try {
      entries = await this.files.list(LAYOUT.settlingRegistrations, { signal });
      this.settlingListed = true;
    } catch (e) {
      if (e?.code === 'NO_LISTING') { this.settlingListed = false; return []; }
      throw e;
    }
    const regs = entries.filter((e) => !e.dir).map((e) => parseRegistrationName(e.name)).filter(Boolean);
    regs.sort((a, b) => (a.lsn < b.lsn ? 1 : a.lsn > b.lsn ? -1 : a.token < b.token ? 1 : a.token > b.token ? -1 : 0));
    // A layer re-registered at a higher stamp is the same layer (identity is the token): keep its newest position only.
    const seen = new Set();
    return regs.filter((r) => !seen.has(r.token) && seen.add(r.token))
      .map((r) => ({ folder: `${LAYOUT.settlingMount}/${r.token}`, role: 'settling', lsn: r.lsn, token: r.token }));
  }

  /** The dense type number of a registered type name, or -1. */
  typeNumber(name) { return this.typeNames.indexOf(name); }

  /**
   * A type's property-shortcut register: the names, array position = shortcut number, null at a number no name holds (a hole a lost race left).
   * Cached. HELD WHOLE: a register holds the paths its records bring, a schema's worth plus their open names, read page by page.
   */
  async shortcuts(typeName, signal) {
    this.shortcutCache ??= new Map();
    // A frozen copy's directory says which registers exist: one it does not name is empty, without a request.
    if (this.directory && !this.directory.registers.has(typeName)) return [];
    if (!this.shortcutCache.has(typeName)) {
      const p = readNameRegister(this.files, `${LAYOUT.nameRegisterFolder}/${typeName}/`, signal);
      this.shortcutCache.set(typeName, p);
      p.catch(() => this.shortcutCache.delete(typeName));
    }
    return this.shortcutCache.get(typeName);
  }

  /**
   * The tree of one family in one layer.
   * @param {Layer} layer
   * @param {'record'|'index'|'bookkeeping'|'recordVersion'|'history'|'scopedIdIndex'|'scopedIdBookkeeping'|'wildcard'} kind
   * @param {number} typeNumber
   */
  tree(layer, kind, typeNumber) {
    const folder = `${layer.folder}/${familySegment(kind, typeNumber)}`;
    let tree = this.trees.get(folder);
    if (!tree) {
      const c = this.codecs.family(kind);
      // A frozen copy's directory says what the tree is (or, null, that it has none); otherwise the tree finds its root by probing.
      const known = this.directory ? this.directory.trees.get(folder) ?? null : undefined;
      tree = new Tree(this.files, folder, { extensions: this.probed(c.extensions), decode: c.decode, segment: c.segment, weigh: c.weigh, readEnd: c.readEnd, name: `${kind}:${typeNumber}@${layer.folder}`, known });
      tree.kind = kind;
      this.trees.set(folder, tree);
    }
    return tree;
  }

  /**
   * The extensions a tree of this store is probed for, of the ones its codec serves: the baseline (gzipped JSON) and what the manifest declares (the
   * engine's own probe order: a codec not registered is not probed). Plain `.json` is probed only where declared: a store written since format 15 holds
   * none otherwise, and probing for it would cost every absent page a request.
   */
  probed(extensions) { return probedExtensions(this.manifest, extensions); }

  /**
   * One tree per layer for a family, newest layer first: an immutable type's are the settling band's and then its slice stacks (format 20, the
   * engine's LayerManager.LayersFor): its families are published in the band with every other and reach their slices' stacks when their layer
   * settles, never the top foundation layer.
   */
  stack(kind, typeNumber) { return this.layersOf(typeNumber).map((layer) => this.tree(layer, kind, typeNumber)); }

  /** The layers type `typeNumber` is read from, newest first: every layer for an ordinary type; the settling band and then its slice stacks for an immutable one. */
  layersOf(typeNumber) {
    const immutable = this.immutableLayers.get(typeNumber);
    return immutable ? [...this.layers.filter((layer) => layer.role === 'settling'), ...immutable] : this.layers;
  }

  /**
   * The merged value of one key: descends every layer (concurrently — every layer's descent is independent, as LayerManager does for deep
   * stacks) and merges newest-first. Undefined when absent or deleted.
   */
  async get(kind, typeNumber, key, options) {
    const signal = signalOf(options);
    const trees = this.stack(kind, typeNumber);
    const values = await Promise.all(trees.map((t) => t.get(key, { signal })));
    return mergeNewestFirst(values, this.codecs);
  }
}

/**
 * LayerChangeMerge over a newest-first list of stored values (undefined = the layer does not touch the key). A layer's stored value is read
 * through the codec bridge's `modification(value)`, which says what the layer asks for:
 *   { op: 'assign', value }        replaces whatever lies beneath (value null = a stored null, present)
 *   { op: 'delete' }               the key's TOMBSTONE: absent, whatever lies beneath; what is applied after it starts from nothing
 *   { op: 'nothing' }              falls through
 *   { op: 'apply', apply(base) }   a modification applied over the merged value beneath (a posting range add / remove)
 * @returns {any} the merged value (null when a null is stored), or undefined when absent / deleted
 */
export function mergeNewestFirst(values, codecs) {
  const pending = [];
  let base;
  let found = false;
  let deleted = false;
  for (const stored of values) {
    if (stored === undefined) continue;
    const m = codecs.modification(stored);
    if (m.op === 'nothing') continue;
    if (m.op === 'assign') { base = m.value; found = true; break; }
    if (m.op === 'delete') { deleted = true; break; }
    if (m.op === 'apply') { pending.push(m); continue; }
    throw new Error(`unknown modification '${m.op}'`);
  }
  if (!found && pending.length === 0) return undefined;   // nothing touched the key, or a delete nothing follows
  let value = found ? base : null;
  for (let i = pending.length - 1; i >= 0; --i) value = pending[i].apply(value);   // oldest first, as the merge applies them
  return value;   // PRESENCE BY KIND, NEVER BY NULL (2026-12-18): a null here is a stored null
}

/**
 * @typedef {object} StoreCodecs  the bridge to src/store/codec/*.js (built in session.js)
 * @property {(kind: string) => {extensions: string[], decode: Function, segment: (key: any) => string}} family  ('schema': the `y/s` catalog tree)
 * @property {(stored: any) => {op: string, value?: any, apply?: (base: any) => any}} modification
 */

// ------------------------------------------------------------------------------------------------------------------ the codec bridge
// What the navigation layer needs from src/store/codec/*.js, per family: the probe order (CodecSet.ProbeOrder for this key/value pairing), the
// page decoder, and the bound-key → segment rule. And how a stored value reads as a modification (LayerChangeMerge's view of it).


let recordCodec = null;   // ./codec/record.js, loaded on first use so an index-only caller never needs it
async function recordModule() { return (recordCodec ??= await import('./codec/record.js')); }

const nullBound = (v) => (v === undefined ? null : v);

// What a page costs to hold (the page cache's charge): a leaf says (its inflated payload and tables); a node is its separators, each a small
// string or number plus its slot.
function nodePage(node) {
  let bytes = 256 + node.keys.length * 16;
  for (const k of node.keys) if (typeof k === 'string') bytes += k.length * 2 + 24;
  return { kind: 'node', keys: node.keys, temporary: !!node.temporary, bytes };
}

// A page's kind is its HEADER's, never its level's (Taco.IsNodeChunk / DecodeNodeCursor): a TEMPORARY node stands at a leaf's address while the
// engine's parent update is pending, so a node at level 0 is legitimate exactly when it is temporary. A permanent node at level 0, or a leaf
// above level 0, is what the engine refuses as corruption, and so does this reader.
function nodeAt(node, level, path) {
  if (level === 0 && !node.temporary) throw new Error(`${path}: a permanent index node at a leaf's address`);
  return nodePage(node);
}

function leafAt(level, path) {
  if (level > 0) throw new Error(`${path}: a leaf page at level ${level}, where only a node may be`);
}

function leafPage(leaf) {
  return {
    kind: 'leaf', count: leaf.count, raw: leaf, bytes: leaf.retainedBytes,
    keyAt: (i) => leaf.keyAt(i),
    valueAt: (i) => leaf.valueAt(i),
    indexOf: (key) => { const f = leaf.find(key); return f.found ? f.index : -1; },
  };
}

async function decodeIndexPage(bytes, ext, level, ctx) {
  if (ext !== '.dix') throw new Error(`${ctx.path}: legacy JSON index pages are not read by this port`);
  if (isNodeChunk(bytes)) return nodeAt(await decodeNode(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }), level, ctx.path);
  leafAt(level, ctx.path);
  const decodeLeaf = async (leafBytes, low) => {
    const leaf = await decodeIndexLeaf(leafBytes, { low: nullBound(low) });
    const page = leafPage(leaf);
    page.countAt = (i) => leaf.countAt(i);
    return page;
  };
  // A BUNDLE at the address (bundle.js, DESIGN.PageBundles.md): the pages a split will produce, each decoded under its own bounds, read as one leaf.
  if (isBundle(bytes)) return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes, chunk) => decodeLeaf(chunkBytes, chunk.low), compareKeys);
  return decodeLeaf(bytes, ctx.low);
}

// One chunk family entry (ChunkModificationDeltaValueCodec): a kind byte, then the chunk's bytes as they are. The bytes are COPIED, since the page's
// payload is not retained past its cache entry.
const CHUNK_KINDS = Object.freeze(['json', 'chunkMerge', 'chunkAssign', 'nothing']);
export function decodeChunkValue(block) {
  if (block.length === 0) throw new FormatError('A chunk entry holds no kind byte.');
  const kind = CHUNK_KINDS[block[0]];
  if (kind === undefined) throw new FormatError(`A chunk entry names kind ${block[0]}, which this reader does not know.`);
  return kind === 'nothing' ? { kind } : { kind, bytes: block.slice(1) };
}

async function decodeChunkPage(bytes, ext, level, ctx) {
  if (ext !== '.dix') throw new Error(`${ctx.path}: a chunk family page is a .dix page`);
  if (isNodeChunk(bytes)) return nodeAt(await decodeNode(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }), level, ctx.path);
  leafAt(level, ctx.path);
  const decodeLeaf = async (leafBytes, low) => {
    const leaf = await decodeIndexLeaf(leafBytes, { low: nullBound(low) });
    return { ...leafPage(leaf), valueAt: (i) => decodeChunkValue(leaf.blockAt(i)), kindAt: (i) => CHUNK_KINDS[leaf.blockAt(i)[0]] ?? 'json' };
  };
  if (isBundle(bytes)) return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes, chunk) => decodeLeaf(chunkBytes, chunk.low), compareKeys);
  return decodeLeaf(bytes, ctx.low);
}

async function decodeRecordPage(bytes, ext, level, ctx) {
  if (ext !== '.drx') throw new Error(`${ctx.path}: legacy JSON record pages are not read by this port`);
  if (isNodeChunk(bytes)) return nodeAt(await decodeNode(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }), level, ctx.path);
  leafAt(level, ctx.path);
  const codec = await recordModule();
  const catalog = catalogOf.get(ctx.tree.files);
  const treeId = ctx.tree.folder.split('/').slice(-2).join('/');   // a shaped value's schema is looked up by its family path: type folder / kind folder (format 24)
  const decodeLeaf = async (leafBytes, low) => {
    const leaf = await codec.decodeRecordLeaf(leafBytes, { low: nullBound(low), catalog, treeId, envelope: ctx.tree.kind === 'record' });
    const page = leafPage(leaf);
    page.kindAt = (i) => leaf.kindAt(i);
    return page;
  };
  if (isBundle(bytes)) return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes, chunk) => decodeLeaf(chunkBytes, chunk.low), compareKeys);
  return decodeLeaf(bytes, ctx.low);
}

// The schema catalog's pages (JsonTacoLeafCodec / JsonTacoNodeCodec, codec/json.js): a node's separators are TypeSchemaKey objects
// `{ typeId, version }` as the key serializes (typeId in its path-segment spelling), a leaf's records `{ key, value: TypeSchemaRecord }`.
async function decodeSchemaPage(bytes, ext, level, ctx) {
  if (ext !== JSON_EXTENSION && ext !== GZIP_JSON_EXTENSION) throw new Error(`${ctx.path}: the schema catalog is read from .json.gz and .json pages only`);
  // A BUNDLE at the address (bundle.js): a spilling catalog leaf write, as a store synced with small page budgets (a Debug build's defaults) leaves
  // one; its chunks are JSON leaf pages under JSON low keys, each decoded as one.
  if (isBundle(bytes)) {
    leafAt(level, ctx.path);
    return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes) => decodeSchemaLeaf(chunkBytes, ctx.path), compareSchemaKeys);
  }
  const json = isGzip(bytes) ? await gunzip(bytes) : bytes;   // the codec reads plain JSON under either name, as the engine's does
  const decoded = decodeJsonPage(json);
  if (decoded.role === 'empty') return EMPTY_LEAF;
  if (decoded.role === 'node') return nodeAt(decoded, level, ctx.path);
  leafAt(level, ctx.path);
  const records = decoded.records;
  return { kind: 'leaf', count: records.length, keyAt: (i) => records[i].key, valueAt: (i) => records[i].value, bytes: bytes.length + 256 };
}

// One chunk of a catalog bundle: exactly the leaf page the split will write at its bounds.
async function decodeSchemaLeaf(bytes, path) {
  const decoded = decodeJsonPage(isGzip(bytes) ? await gunzip(bytes) : bytes);
  if (decoded.role === 'empty') return EMPTY_LEAF;
  if (decoded.role !== 'leaf') throw new Error(`${path}: a chunk of a schema catalog bundle is a ${decoded.role}, not a leaf`);
  const records = decoded.records;
  return { kind: 'leaf', count: records.length, keyAt: (i) => records[i].key, valueAt: (i) => records[i].value, bytes: bytes.length + 256 };
}

/**
 * The codec of a RAW string-keyed Taco tree of the store's root (a `Taco<string, V>` built with no codec list, so its pages are gzipped JSON, plain JSON
 * where a writer declared it): what the database file system's tables are written as where the table codec fell back to the baseline (`tableTreeCodec` reads both). A page is
 * `{ childMap }` or `{ leafData: { records: [{ key, value }] } }` as the schema catalog's are, its bounds S3PathSegmentString segments, and a spilling
 * leaf write a BUNDLE of JSON leaf chunks under string low keys (bundle.js), each decoded as one. Values are returned as parsed (`parseJson`: a long
 * past 2^53 keeps its exact text).
 * @param {object} manifest the store's database.json.gz (which extensions are probed)
 * @returns {{ extensions: string[], decode: Function, segment: (key: string) => string }}
 */
export function jsonTreeCodec(manifest) {
  return { extensions: probedExtensions(manifest, [GZIP_JSON_EXTENSION, JSON_EXTENSION]), decode: decodeJsonTreePage, segment: segmentOfString };
}

async function decodeJsonTreePage(bytes, ext, level, ctx) {
  if (ext !== JSON_EXTENSION && ext !== GZIP_JSON_EXTENSION) throw new Error(`${ctx.path}: a raw tree is read from .json.gz and .json pages only`);
  if (isBundle(bytes)) {
    leafAt(level, ctx.path);
    return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes) => decodeJsonTreeLeaf(chunkBytes, ctx.path), compareKeys);
  }
  const decoded = decodeJsonPage(isGzip(bytes) ? await gunzip(bytes) : bytes);
  if (decoded.role === 'empty') return EMPTY_LEAF;
  if (decoded.role === 'node') return nodeAt(decoded, level, ctx.path);
  leafAt(level, ctx.path);
  const records = decoded.records;
  return { kind: 'leaf', count: records.length, keyAt: (i) => records[i].key, valueAt: (i) => records[i].value, bytes: bytes.length * 4 + 256 };
}

/**
 * The codec of one of the database file system's TABLES (DESIGN.TablePages.md): its leaves `.dtx` (codec/table.js), its nodes `.dix` (codec/node.js; a
 * temporary node at a leaf's address is the same layout under `.dtx`), and
 * the gzipped JSON pages the baseline codec writes where the table codec fell back to it (`jsonTreeCodec`'s), all under string keys; a spilling leaf write a BUNDLE of
 * leaf chunks of either format, each decoded by its own header. Values come back in the JSON pages' shape (codec/table.js's Pledge).
 * @param {object} manifest the store's database.json.gz (which extensions are probed)
 * @param {'fileEntry'|'chunkLocation'} valueType which table
 * @returns {{ extensions: string[], decode: Function, segment: (key: string) => string }}
 */
export function tableTreeCodec(manifest, valueType) {
  const decode = (bytes, ext, level, ctx) => decodeTableTreePage(bytes, ext, level, ctx, valueType);
  return { extensions: probedExtensions(manifest, ['.dtx', '.dix', GZIP_JSON_EXTENSION, JSON_EXTENSION]), decode, segment: segmentOfString };
}

let tableCodec = null;   // ./codec/table.js, loaded on first use so a reader of no file system never needs it
async function tableModule() { return (tableCodec ??= await import('./codec/table.js')); }

async function decodeTableTreePage(bytes, ext, level, ctx, valueType) {
  if (ext === JSON_EXTENSION || ext === GZIP_JSON_EXTENSION) return decodeJsonTreePage(bytes, ext, level, ctx);
  if (ext === '.dix') {
    if (!isNodeChunk(bytes)) throw new Error(`${ctx.path}: a table's .dix page is a node, never a leaf`);
    return nodeAt(await decodeNode(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }), level, ctx.path);
  }
  if (ext !== '.dtx') throw new Error(`${ctx.path}: a table is read from .dtx, .dix and JSON pages only`);
  // A NODE UNDER .dtx is the index family's node layout (AIN1): a temporary node standing at a table leaf's address while a bundle's finish is absorbed.
  if (isNodeChunk(bytes)) return nodeAt(await decodeNode(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }), level, ctx.path);
  leafAt(level, ctx.path);
  const codec = await tableModule();
  // A bundle's chunk is told by its header: a table leaf, or (a chunk the engine fell back to the baseline codec for) a JSON leaf, gzipped or not.
  const decodeLeaf = async (leafBytes) => {
    if (leafBytes.length > 0 && magicOf(leafBytes) !== codec.TABLE_LEAF_MAGIC) return decodeJsonTreeLeaf(leafBytes, ctx.path);
    return leafPage(await codec.decodeTableLeaf(leafBytes, { valueType }));
  };
  if (isBundle(bytes)) return decodeBundlePage(bytes, { low: nullBound(ctx.low), high: nullBound(ctx.high) }, (chunkBytes) => decodeLeaf(chunkBytes), compareKeys);
  return decodeLeaf(bytes);
}

async function decodeJsonTreeLeaf(bytes, path) {
  const decoded = decodeJsonPage(isGzip(bytes) ? await gunzip(bytes) : bytes);
  if (decoded.role === 'empty') return EMPTY_LEAF;
  if (decoded.role !== 'leaf') throw new Error(`${path}: a chunk of a bundle is a ${decoded.role}, not a leaf`);
  const records = decoded.records;
  return { kind: 'leaf', count: records.length, keyAt: (i) => records[i].key, valueAt: (i) => records[i].value, bytes: bytes.length * 4 + 256 };
}

/** TypeSchemaKey.CompareTo: by TypeId, then Version (a key's typeId in its path-segment spelling, or a number). */
function compareSchemaKeys(a, b) {
  const typeOf = (k) => BigInt(typeIdOfSchema(k));
  const ta = typeOf(a), tb = typeOf(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  const va = BigInt(memberIgnoringCase(a, 'version')), vb = BigInt(memberIgnoringCase(b, 'version'));
  return va < vb ? -1 : va > vb ? 1 : 0;
}

/**
 * TypeSchemaKey.EncodeTacoKeyPathSegment, then Taco.EncodePathSegment for an ITacoKeyEncodable: S3PathSegmentInt(typeId) + '-' +
 * S3PathSegmentInt(version), escaped as a string segment. A key's typeId is TypeId's JSON spelling; it is re-encoded from its number, as the engine does.
 */
export function segmentOfSchemaKey(key) {
  const typeId = typeIdOfSchema(key);
  const version = memberIgnoringCase(key, 'version');
  return segmentOfString(`${encodeTypeIdSegment(typeId)}-${encodeTypeIdSegment(version)}`);
}

// The bytes decoding a delta page produces: its declared inflated length (the frame says it before anything is inflated).
function inflatedWeight(bytes) {
  try { return readFrame(bytes).inflatedLength + bytes.length; } catch { return bytes.length; }
}

const catalogOf = new WeakMap();

/** @type {StoreCodecs} */
export const storeCodecs = Object.freeze({
  family(kind) {
    switch (kind) {
      // The wildcard family shares the index codec: its keys are rotations, stored whole (no bucket suffix to elide), valued by {0}.
      // readEnd: an index leaf is read only as deep as the query needs (codec/index.js indexLeafReadEnd); every other page whole.
      case 'index': case 'scopedIdIndex': case 'wildcard': return { extensions: ['.dix', GZIP_JSON_EXTENSION, '.json'], decode: decodeIndexPage, segment: segmentOfString, weigh: inflatedWeight, readEnd: indexLeafReadEnd };
      case 'record': return { extensions: ['.drx', GZIP_JSON_EXTENSION, '.json'], decode: decodeRecordPage, segment: segmentOfInteger, weigh: inflatedWeight };
      case 'schema': return { extensions: [GZIP_JSON_EXTENSION, JSON_EXTENSION], decode: decodeSchemaPage, segment: segmentOfSchemaKey };
      // A time series' sample chunks (format 15): index pages whose values are chunk modifications (ChunkModificationDeltaValueCodec), read whole.
      case 'samples': return { extensions: ['.dix'], decode: decodeChunkPage, segment: segmentOfString, weigh: inflatedWeight };
      default: throw new Error(`the ${kind} family is not read by this port`);
    }
  },
  modification(stored) {
    if (stored === null || stored === undefined) return { op: 'nothing' };
    // An index entry is { kind, runs } (IndexSetLayerChangeDeltaValueCodec); a record-family entry { kind, value, data?, audit? }
    // (JsonLayerChangeDeltaValueCodec). A kind this port cannot apply is refused, never guessed: a wrong merge is a silently wrong answer.
    switch (stored.kind) {
      case 'assign': return { op: 'assign', value: 'runs' in stored ? stored.runs : stored };
      case 'delete': return { op: 'delete' };
      case 'assignNull': return { op: 'assign', value: null };   // a STORED NULL, present: never a delete
      // A WRITE-ONCE VALUE'S COPY: the same value wherever it lies, so the one beneath stands; over nothing, or a tombstone, it is the value.
      case 'merge': return { op: 'apply', apply: (base) => base ?? stored };
      case 'nothing': return { op: 'nothing' };
      case 'rangeAdd': return { op: 'apply', apply: (base) => unionRuns(base ?? [], stored.runs) };
      case 'rangeRemove': return { op: 'apply', apply: (base) => subtractRuns(base ?? [], stored.runs) };
      // An index entry the binary kinds do not cover keeps its JSON (ModificationJsonConverter): its ids, the object form's data dropped.
      case 'json': return jsonRunsModification(stored.json);
      default: throw new Error(`a stored entry carries a '${stored.kind}' modification this port does not apply`);
    }
  },
});

// A JSON index modification read for its IDS (a boolean read): one step is that step's op, a chain applies its steps in order over what lies beneath.
function jsonRunsModification(json) {
  const steps = indexModificationSteps(json);
  if (steps.length === 1 && steps[0].op === 'nothing') return { op: 'nothing' };
  if (steps.length === 1 && steps[0].op === 'assign') return { op: 'assign', value: steps[0].set.runs };
  return {
    op: 'apply',
    apply: (base) => steps.reduce((value, step) => {
      switch (step.op) {
        case 'assign': return step.set.runs;
        case 'add': return unionRuns(value ?? [], step.set.runs);
        case 'remove': return subtractRuns(value ?? [], step.runs);
        default: return value;
      }
    }, base),
  };
}

/**
 * An INDEX entry read as a posting value with its data (postingset.js), for a ranking or phrase read: the same ops as `storeCodecs.modification`,
 * over `{ runs, load }` values, keeping the merge rule (an added id's data replaces what it had; a removed id's data goes with it; an assign is the
 * set as it is). A JSON entry's object form carries its data inline; a page entry's `data` loader reads the page's appendix runs when called.
 * @param {object} stored an index page's value (codec/index.js valueAt)
 */
export function postingModification(stored) {
  if (stored === null || stored === undefined) return { op: 'nothing' };
  switch (stored.kind) {
    case 'assign': return { op: 'assign', value: storedPostingValue(stored.runs, stored.data) };
    case 'nothing': return { op: 'nothing' };
    case 'rangeAdd': { const added = storedPostingValue(stored.runs, stored.data); return { op: 'apply', apply: (base) => unionPostings(base, added, unionRuns) }; }
    case 'rangeRemove': return { op: 'apply', apply: (base) => exceptPostings(base, stored.runs, subtractRuns) };
    case 'json': {
      const steps = indexModificationSteps(stored.json);
      if (steps.length === 1 && steps[0].op === 'nothing') return { op: 'nothing' };
      if (steps.length === 1 && steps[0].op === 'assign') return { op: 'assign', value: jsonPostingValue(steps[0].set) };
      return {
        op: 'apply',
        apply: (base) => steps.reduce((value, step) => {
          switch (step.op) {
            case 'assign': return jsonPostingValue(step.set);
            case 'add': return unionPostings(value, jsonPostingValue(step.set), unionRuns);
            case 'remove': return exceptPostings(value, step.runs, subtractRuns);
            default: return value;
          }
        }, base),
      };
    }
    default: throw new Error(`an index entry carries a '${stored.kind}' modification this port does not apply`);
  }
}

/** LayerChangeMerge over a newest-first list of stored INDEX values, as posting values (`postingModification`): `{ runs, load }`, or undefined. */
export function mergePostingsNewestFirst(values) {
  return mergeNewestFirst(values, { modification: postingModification });
}

/** How many pages the schema catalog tree may hold below its root before a read refuses it (a catalog is a few pages; CorpusL's is one). */
export const MAX_CATALOG_PAGES = 4096;

/**
 * The record schema catalog tree (`y/s`, TypeManager's `Taco<TypeSchemaKey, TypeSchemaRecord>`): not layered — one tree on the store's root —
 * and written with the gzipped JSON codec (`.json.gz`; plain `.json` where a writer listed it) for its node pages as well as its leaves. Opened by the same rule as every family tree: the root is
 * probed by level (taco.js ROOT_PROBE_LEVELS), never listed.
 */
export function schemaTree(store) {
  if (!store.schemaTreeCache) {
    const c = storeCodecs.family('schema');
    // A frozen copy's directory names the catalog's root (or, null, says there is none): no level probe.
    const known = store.directory ? store.directory.catalog : undefined;
    store.schemaTreeCache = new Tree(store.files, LAYOUT.typeSchemaFolder, { extensions: probedExtensions(store.manifest, c.extensions), decode: c.decode, segment: c.segment, name: 'schema:y/s', known });
  }
  return store.schemaTreeCache;
}

/**
 * Reads the whole record schema catalog as a SchemaCatalog (`useCatalog` hands it to this store's record pages). A one-leaf catalog (a store
 * written with Release's 64 KB pages: the root is the leaf `y/s/~/@/@.json.gz`) and a many-paged one (Debug's 1 KB pages: a `y/s/}/@/@.json.gz` node
 * over a leaf per record or two) take the same path: the root by level probe, then every leaf in key order (Tree.leaves).
 * Requests: the root probes (2 for a one-leaf catalog, 1 for a level-1 root) + the pages below the root.
 */
export async function loadSchemaCatalog(store, signal) {
  const records = [];
  for await (const leaf of schemaTree(store).leaves({ signal, maxPages: MAX_CATALOG_PAGES })) {
    for (let i = 0; i < leaf.page.count; ++i) records.push(leaf.page.valueAt(i));
  }
  return new SchemaCatalog(records);
}

export function useCatalog(store, catalog) { catalogOf.set(store.files, catalog); }

// ------------------------------------------------------------------------------------------------------------------ id sets as runs

/** Union of two ascending inclusive-run lists. */
export function unionRuns(a, b) {
  if (!a?.length) return b ?? [];
  if (!b?.length) return a;
  const all = [...a, ...b].sort((x, y) => compareKeys(x[0], y[0]));
  const out = [];
  for (const [s, e] of all) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) { if (e > last[1]) last[1] = e; } else out.push([s, e]);
  }
  return out;
}

/**
 * `acc` ∪ `runs`, IN PLACE when `runs` lies wholly after `acc` (a term's posting segments arrive in bucket order, so this is the common case:
 * no copy, no sort — the seam coalesced as mergeSegmentRuns does); else the general union. Returns the accumulator to keep.
 */
export function appendRuns(acc, runs) {
  if (!runs?.length) return acc;
  if (!acc.length) { for (const r of runs) acc.push([r[0], r[1]]); return acc; }
  const last = acc[acc.length - 1];
  if (typeof last[1] !== 'number' || typeof runs[0][0] !== 'number' || runs[0][0] <= last[1]) return unionRuns(acc, runs);
  let i = 0;
  if (runs[0][0] === last[1] + 1) { last[1] = runs[0][1]; i = 1; }
  for (; i < runs.length; ++i) acc.push([runs[i][0], runs[i][1]]);
  return acc;
}

/** a − b over inclusive-run lists. */
export function subtractRuns(a, b) {
  if (!a?.length || !b?.length) return a ?? [];
  const out = [];
  let j = 0;
  for (let [s, e] of a) {
    while (j < b.length && b[j][1] < s) ++j;
    let k = j;
    while (k < b.length && b[k][0] <= e) {
      if (b[k][0] > s) out.push([s, b[k][0] - 1]);
      s = Math.max(s, b[k][1] + 1);
      if (s > e) break;
      ++k;
    }
    if (s <= e) out.push([s, e]);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------ the layered view

/** One key, merged across the stack (LayerManager.TryReadAsync + LayerChangeMerge). */
export async function mergedGet(store, kind, typeNumber, key, signal) {
  const values = await Promise.all(store.stack(kind, typeNumber).map((t) => t.get(key, { signal })));
  return mergeNewestFirst(values, store.codecs);
}

/**
 * Every key in [from, to) of one family, merged across the stack, ascending (LayeredTacoView's range: one enumerator per layer, seeked to
 * the low bound, merged by key, newest first per key). Yields [key, mergedValue]; a key merged away (a tombstone, an emptied posting) is skipped
 * unless `raw`. `kinds`: a keys-only walk — each layer's entry is read as its modification KIND alone (taco.js range), so a merge still drops
 * a tombstoned key but no value is decoded; the yielded value is then `{ kind }`, not the record.
 */
export async function* mergedRange(store, kind, typeNumber, from, to, options = {}) {
  const trees = store.stack(kind, typeNumber);
  const { signal, kinds } = options;
  // `depth`: how deep each index leaf is read (taco.js READ_DEPTH): body unless a ranking or phrase read asks for its runs.
  const depth = options.depth ?? READ_DEPTH.body;
  const maxPages = options.maxPages ?? 64;
  // `postings`: an index family's entries merged as posting values with their data (layers.js mergePostingsNewestFirst: `{ runs, load }`), for a
  // ranking or phrase read; the runs are what a boolean merge would give, and `load` reads the data only when called.
  // `merge` / `emptied`: a family whose values merge their own way (a time series' chunks, timeseries.js) passes both.
  const merge = options.merge ?? (options.postings ? (values) => mergePostingsNewestFirst(values) : (values) => mergeNewestFirst(values, store.codecs));
  const emptied = options.emptied ?? (options.postings ? (value) => value.runs.length === 0 : (value) => Array.isArray(value) && value.length === 0);
  if (trees.length === 1) {
    for await (const [key, stored] of trees[0].range({ from, to, signal, maxPages, kinds, depth })) {
      // Every index walk passes here, and cached pages never yield on their own: a turn for the keystroke that would abort it.
      await yieldIfDue();
      throwIfAborted(signal);
      const value = merge([stored]);
      if (value === undefined || (emptied(value) && !options.raw)) { if (options.raw) yield [key, value]; continue; }
      yield [key, value];
    }
    return;
  }
  const iters = trees.map((t) => t.range({ from, to, signal, maxPages, kinds, depth })[Symbol.asyncIterator]());
  const heads = await Promise.all(iters.map((it) => it.next()));
  for (let guard = 0; guard < 1e9; ++guard) {
    await yieldIfDue();
    throwIfAborted(signal);
    let min;
    for (const h of heads) if (!h.done && (min === undefined || compareKeys(h.value[0], min) < 0)) min = h.value[0];
    if (min === undefined) return;
    const values = [];
    for (let i = 0; i < heads.length; ++i) {
      if (!heads[i].done && compareKeys(heads[i].value[0], min) === 0) { values.push(heads[i].value[1]); heads[i] = await iters[i].next(); }
      else values.push(undefined);
    }
    const value = merge(values);
    if (value === undefined || emptied(value)) { if (options.raw) yield [min, value]; continue; }
    yield [min, value];
  }
}

/** The most pages one register read walks, so a corrupt run of full pages cannot keep it reading for ever. */
const MAX_NAME_REGISTER_PAGES = 1 << 20;

/**
 * Reads a PagedNameRegister at `folder` (ending in '/'): every page in number order, ending at the first one that is absent or not full. A name listed at
 * more than one number (a writer took a slot and then lost the name to a peer) keeps only the number its name object holds; the others read as null.
 * @param {import('./files.js').StoreFiles} files
 * @param {string} folder
 * @param {AbortSignal} [signal]
 * @returns {Promise<(string|null)[]>}
 */
export async function readNameRegister(files, folder, signal) {
  /** @type {(string|null)[]} */
  const names = [];
  for (let page = 0; page < MAX_NAME_REGISTER_PAGES; ++page) {
    const json = await files.getJson(`${folder}p/${page}.json.gz`, { signal });
    const held = Array.isArray(json?.names) ? json.names.map(String) : [];
    names.push(...held);
    if (held.length < NAME_REGISTER_PAGE_SIZE) break;
  }
  const first = new Map();
  const doubled = new Set();
  names.forEach((name, i) => { if (first.has(name)) doubled.add(name); else first.set(name, i); });
  for (const name of doubled) {
    const claimed = await files.getJson(`${folder}k/${await sha256Hex(name)}.json.gz`, { signal });
    const number = Number(claimed?.number);
    names.forEach((n, i) => { if (n === name && i !== number) names[i] = null; });
  }
  return names;
}

/** The lowercase hex SHA-256 of `text`'s UTF-8 bytes, as a name object's file is named. */
async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
