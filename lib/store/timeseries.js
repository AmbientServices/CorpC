/**
 * <pitch>
 * A store's TIME SERIES, read from its files (DESIGN.TimeSeries.md): which series it holds, each one's statistics as its stored declaration names them,
 * and one statistic's raw sample chunks over a run of chunk starts, merged across the layers that hold them. What the Statistics panel reads, through
 * session/statistics.js, which answers a query the way the engine's StatisticQueryReader does.
 * </pitch>
 * <pledge>
 * `listTimeSeries(store, catalog)` lists every type registered as `~timeSeries.{name}` (in registration order), each as `{ name, number, samplePeriod,
 * chunkSpan, precision, statistics }`: the periods in whole seconds, and each statistic `{ id, name, title, units, description, type, precision,
 * profile }` in declaration order (its id is its position), from the type's latest stored schema version. A series whose declaration does not read is
 * left out.
 * `sampleChunks(store, series, statistic, firstChunkStart, endChunkStart, { signal })` yields `{ chunkStart, source, samples }` for every chunk of
 * statistic id `statistic` whose start (in slots from the Unix epoch) lies in `[firstChunkStart, endChunkStart)`, in key order (chunk start, then
 * source), each the merge of every layer's pieces of its key (STATISTIC_SAMPLE_FORMAT.md, "Merging two chunks"; an assign hides the layers beneath it),
 * its samples as codec/samples.js decodes them. A key no layer holds a chunk for is skipped.
 * (2026-12-01) `sampleExtent(store, series, statistic, { signal, now })` gives `{ from, to }`, epoch milliseconds: the earliest slot's start and the
 * latest slot's end holding a sample of the statistic (the engine's TimeSeries.ExtentAsync over the samples; this port reads no summaries), or null.
 * `finalHours(store, series, statistic, firstHour, hours, { now, signal })` says, for each of `hours` raw slice spans ("hours", `series.rawSpan`
 * seconds) from `firstHour` (BigInt, in spans from the Unix epoch), whether it is FINAL as the engine judges it (StatisticQueryReader.SettledAsync): closed
 * by storage time (its end, the publication grace and the read margin, both scaled to the span, before `now`, epoch milliseconds, `Date.now()` by
 * default), and either no slice stack whose slice overlaps it holds samples, or exactly one does and its `derived` marker stands (format 20); and no
 * settling layer holds a samples chunk of the statistic in it. What a layer holds is its key summary's families (`keys.summary`), or its type folder's listing
 * where it has none; a layer that cannot say counts as holding samples and no aggregates, so the hour is provisional.
 * </pledge>
 * <plan>
 * The samples family is read as any other through `mergedRange` (layers.js), an immutable type's layers being the settling band and then its slice
 * stacks, with this module's merge: newest first, every piece kept until an assign, then merged slot by slot. A chunk key is
 * SortableCompactNumber(statistic) + SortableCompactNumber(chunk start) + source (SampleChunkKey), so a range of chunk starts is one key range. Held: one
 * key's chunks at a time, and the series' declarations. A span's latest chunk start is found by halving chunk starts, since a layer is only walked upward.
 * </plan>
 */

import * as compact from './compactnumber.js';
import { mergedRange } from './layers.js';
import { familySegment, parseFamilySegment, typeFolder } from './family.js';
import { memberIgnoringCase } from './schema.js';
import { decodeSampleChunk, mergeSampleChunks } from './codec/samples.js';

/** What a time series is registered under in the type register, before its name (TimeSeries.RegisteredNamePrefix). */
export const TIME_SERIES_PREFIX = '~timeSeries.';

/** The most chunk pages one walk reads (a bound, as every walk has): far past any range a panel asks for. */
const MAX_PAGES = 1 << 16;

/**
 * Seconds in an ISO 8601 duration of whole seconds as the engine spells one (ImmutableTypeDeclaration.Canonical: `P1D`, `PT1H`, `PT5S`, `P1DT12H`).
 * @param {string} text
 * @returns {number}
 */
export function durationSeconds(text) {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(text ?? ''));
  if (!match || text === 'P' || text === 'PT') throw new RangeError(`'${text}' is not a duration of whole seconds.`);
  const [, days, hours, minutes, seconds] = match.map((part) => Number(part ?? 0));
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** The latest stored version of the type registered as `name`, or null. */
function latestSchemaOf(catalog, name) {
  const typeId = catalog.typeIdOf(name);
  if (typeId === null || typeId === undefined) return null;
  const type = catalog.types().find((t) => String(t.typeId) === String(typeId));
  return type && type.versions.length ? catalog.storedRecord(typeId, type.versions[type.versions.length - 1]) : null;
}

/**
 * Every time series the store holds (see the Pledge).
 * @param {import('./layers.js').Store} store
 * @param {import('./schema.js').SchemaCatalog} catalog
 */
export function listTimeSeries(store, catalog) {
  const found = [];
  for (const name of store.typeNames) {
    if (typeof name !== 'string' || !name.startsWith(TIME_SERIES_PREFIX)) continue;
    const record = latestSchemaOf(catalog, name);
    const declared = record ? memberIgnoringCase(record, 'timeSeries') : null;
    if (!declared) continue;
    try {
      const precision = String(memberIgnoringCase(declared, 'precision') ?? 'normal');
      const statistics = (memberIgnoringCase(declared, 'statistics') ?? []).map((statistic, id) => ({
        id,
        name: String(memberIgnoringCase(statistic, 'name') ?? ''),
        title: memberIgnoringCase(statistic, 'title') ?? null,
        units: memberIgnoringCase(statistic, 'units') ?? null,
        description: memberIgnoringCase(statistic, 'description') ?? null,
        type: String(memberIgnoringCase(statistic, 'statisticType') ?? 'raw'),
        precision: String(memberIgnoringCase(statistic, 'precision') ?? precision),
        profile: String(memberIgnoringCase(statistic, 'profile') ?? ''),
      }));
      found.push({
        name: name.slice(TIME_SERIES_PREFIX.length),
        number: store.typeNumber(name),
        samplePeriod: durationSeconds(memberIgnoringCase(declared, 'samplePeriod')),
        chunkSpan: durationSeconds(memberIgnoringCase(declared, 'chunkSpan')),
        // the raw slice span, what one slice's samples cover: an hour unless the series declares another (TimeSeriesDeclaration.RawSliceSpanValue)
        rawSpan: memberIgnoringCase(declared, 'rawStratumSpan') ? durationSeconds(memberIgnoringCase(declared, 'rawStratumSpan')) : 3600,
        precision,
        statistics,
      });
    } catch {
      // a declaration this reader cannot read is left out, as the model's listing leaves out what it cannot open
    }
  }
  return found;
}

/** The merge of one key's stored chunk modifications, newest first: its pieces down to the first assign, slot by slot; undefined when none is a chunk. */
function mergeChunks(values) {
  let merged;
  for (const stored of values) {
    if (stored === undefined || stored === null || stored.kind === 'nothing') continue;
    if (stored.kind === 'json') throw new Error('a chunk entry in its JSON form is not read by this port');
    const piece = decodeSampleChunk(stored.bytes);
    merged = merged === undefined ? piece : mergeSampleChunks(merged, piece);
    if (stored.kind === 'chunkAssign') break;
  }
  return merged;
}

/**
 * Statistic `statistic`'s chunks starting in [firstChunkStart, endChunkStart), merged across layers, in key order (see the Pledge).
 * @param {import('./layers.js').Store} store
 * @param {{ number: number }} series
 * @param {number} statistic  its id
 * @param {bigint} firstChunkStart
 * @param {bigint} endChunkStart
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {AsyncGenerator<{ chunkStart: bigint, source: string, samples: object[] }>}
 */
export async function* sampleChunks(store, series, statistic, firstChunkStart, endChunkStart, options = {}) {
  if (endChunkStart <= firstChunkStart) return;
  const head = compact.encode(statistic);
  const from = head + compact.encode(firstChunkStart);
  const to = head + compact.encode(endChunkStart);
  for await (const [key, merged] of mergedRange(store, 'samples', series.number, from, to, { signal: options.signal, maxPages: MAX_PAGES, merge: mergeChunks, emptied: () => false })) {
    if (merged === undefined) continue;
    const start = compact.tryDecode(key, head.length);
    if (start === null) continue;
    yield { chunkStart: start.big, source: key.slice(head.length + start.consumed), samples: merged.samples };
  }
}

/** The most chunk starts a span read steps past whose samples are all missing (a bound; a stored chunk holds a sample in practice). */
const MAX_EMPTY_CHUNK_STARTS = 64;

/** How far past now a span read looks for the latest chunk: a year, far past MaxEntryTimeAhead, so no sample lies beyond it. */
const EXTENT_AHEAD_MS = 366 * 86400 * 1000;

/**
 * The first chunk start at or after `fromKey` (a samples key of statistic `head`) holding a key, and every source's samples there, or null when none.
 * With `probe`, only whether there is one: the first key's chunk alone. Held: one chunk start's chunks, one a source.
 */
async function chunkStartAt(store, series, head, fromKey, toKey, signal, probe = false) {
  let found = null;
  for await (const [key, merged] of mergedRange(store, 'samples', series.number, fromKey, toKey, { signal, maxPages: MAX_PAGES, merge: mergeChunks, emptied: () => false })) {
    if (merged === undefined) continue;
    const start = compact.tryDecode(key, head.length);
    if (start === null) continue;
    if (found && start.big !== found.chunkStart) break;
    found ??= { chunkStart: start.big, samples: [] };
    found.samples.push(merged.samples);
    if (probe) break;
  }
  return found;
}

/**
 * (2026-12-01) The span statistic id `statistic`'s samples cover: `{ from, to }` in epoch milliseconds, the earliest slot's start and the latest slot's
 * end holding a sample (TimeSeries.ExtentAsync over the samples), or null when none is held. Read from the samples alone, as readStatistic reads them.
 * The first key is a seek; the last, since a layer is walked upward only, is a binary search over chunk starts (whether any key lies at or after one),
 * each probe a seek: about 30 for a span of years.
 * @param {import('./layers.js').Store} store
 * @param {{ number: number, samplePeriod: number, chunkSpan: number }} series
 * @param {number} statistic  its id
 * @param {{ signal?: AbortSignal, now?: number }} [options]
 * @returns {Promise<{ from: number, to: number } | null>}
 */
export async function sampleExtent(store, series, statistic, options = {}) {
  const { signal } = options;
  const head = compact.encode(statistic);
  const after = compact.encode(statistic + 1);
  const period = BigInt(series.samplePeriod);
  const slotsPerChunk = BigInt(Math.max(1, Math.round(series.chunkSpan / series.samplePeriod)));
  const keyOf = (chunkStart) => head + compact.encode(chunkStart);
  const msOf = (slot) => Number(slot * period * 1000n);
  // THE EARLIEST: the first chunk start holding a sample, stepping past any whose samples are all missing
  let first = null;
  let firstChunk = null;
  let fromKey = head;
  for (let tries = 0; tries < MAX_EMPTY_CHUNK_STARTS && first === null; ++tries) {
    const at = await chunkStartAt(store, series, head, fromKey, after, signal);
    if (!at) return null;
    for (const samples of at.samples) {
      const offset = samples.findIndex((sample) => sample.kind !== 'missing');
      if (offset >= 0 && (first === null || at.chunkStart + BigInt(offset) < first)) first = at.chunkStart + BigInt(offset);
    }
    firstChunk = at.chunkStart;
    fromKey = keyOf(at.chunkStart + 1n);
  }
  if (first === null) return null;
  // THE LATEST: the last chunk start holding a key, found by halving [the first's chunk, a year from now) in chunks; then its latest sample
  const now = options.now ?? Date.now();
  let high = BigInt(Math.floor((now + EXTENT_AHEAD_MS) / 1000)) / period / slotsPerChunk + 1n;   // in chunks, exclusive
  for (let tries = 0; tries < MAX_EMPTY_CHUNK_STARTS; ++tries) {
    let low = firstChunk / slotsPerChunk;
    if (high <= low) break;
    // BOUNDED: each pass halves [low, high), about 30 passes for years of chunks
    while (high - low > 1n) {
      const middle = (low + high) / 2n;
      if (await chunkStartAt(store, series, head, keyOf(middle * slotsPerChunk), after, signal, true)) low = middle;
      else high = middle;
    }
    const last = await chunkStartAt(store, series, head, keyOf(low * slotsPerChunk), after, signal);
    let end = null;
    for (const samples of last?.samples ?? []) {
      for (let offset = samples.length - 1; offset >= 0; --offset) {
        if (samples[offset].kind === 'missing') continue;
        if (end === null || last.chunkStart + BigInt(offset) + 1n > end) end = last.chunkStart + BigInt(offset) + 1n;
        break;
      }
    }
    if (end !== null) return { from: msOf(first), to: msOf(end) };
    high = low;   // its samples all missing: the last chunk start before it
  }
  return { from: msOf(first), to: msOf(first + 1n) };
}

/** ImmutableLayerRegistry.PublishGrace and ReadMargin, in ticks: five minutes each, for an hour's slice. */
const PUBLISH_GRACE_TICKS = 5n * 60n * 10000000n;
const READ_MARGIN_TICKS = 5n * 60n * 10000000n;
const HOUR_TICKS = 3600n * 10000000n;
/** The most a key summary may be (LayerKeySummary.DefaultMaxBytesPerLayer): a larger file is not read, as the engine reads none. */
const MAX_KEY_SUMMARY_BYTES = 8 * 1024 * 1024;
/** LayerKeySummary's bounds on what it stores (MaxStoredFamilies, MaxStoredFieldBytes). */
const MAX_SUMMARY_FAMILIES = 8192;
const MAX_SUMMARY_FIELD_BYTES = 16 * 1024;
const KEY_SUMMARY_MAGIC = [0x4c, 0x4b, 0x53, 0x32];   // 'LKS2'

/** ImmutableLayerRegistry.ScaledToSpan: a span shorter than an hour scales an hour's interval down in proportion (in doubles, as the engine does). */
function scaledToSpan(fullTicks, spanTicks) {
  return spanTicks >= HOUR_TICKS ? fullTicks : BigInt(Math.trunc(Number(fullTicks) * Number(spanTicks) / Number(HOUR_TICKS)));
}

function floorDivide(a, b) { const q = a / b; return (a % b !== 0n && (a < 0n) !== (b < 0n)) ? q - 1n : q; }

/**
 * The family path segments a layer's key summary names (LayerKeySummary.TryParse, its families only: each one's bounds and fingerprints are skipped),
 * or null when there is none or it does not read, which leaves the layer unsummarized as the engine leaves it.
 * @param {Uint8Array|null} bytes
 * @returns {Set<string>|null}
 */
export function keySummaryFamilies(bytes) {
  if (!bytes || bytes.length > MAX_KEY_SUMMARY_BYTES || bytes.length < 8) return null;
  for (let i = 0; i < KEY_SUMMARY_MAGIC.length; ++i) if (bytes[i] !== KEY_SUMMARY_MAGIC[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const u32 = () => { if (at + 4 > bytes.length) throw new RangeError('short'); const v = view.getUint32(at, false); at += 4; return v; };
  const skip = (n) => { if (n > bytes.length - at) throw new RangeError('short'); at += n; };
  try {
    const count = u32();
    if (count > MAX_SUMMARY_FAMILIES) return null;
    const families = new Set();
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    for (let family = 0; family < count; ++family) {
      const length = u32();
      if (length > MAX_SUMMARY_FIELD_BYTES || length > bytes.length - at) return null;
      const segment = utf8.decode(bytes.subarray(at, at + length));
      at += length;
      skip(1);   // complete
      if (at >= bytes.length) return null;
      const tag = bytes[at++];
      if (tag !== 0) for (let bound = 0; bound < 2; ++bound) { const n = u32(); if (n > MAX_SUMMARY_FIELD_BYTES) return null; skip(n); }
      skip(u32() * 8);   // the fingerprints
      // A segment this reader cannot name discards the whole summary, as the engine discards one it cannot parse.
      if (!parseFamilySegment(segment)) return null;
      families.add(segment);
    }
    return families;
  } catch {
    return null;
  }
}

/**
 * Whether `layer` holds family `kind` of type `typeNumber` (DatabaseLayer.WroteFamilyAsync for a layer over storage nobody rewrites): its key
 * summary's answer, else its type folder's listing; null when neither says (no summary, and no listing or an empty one). Kept per layer and type,
 * since a registered layer's content never changes.
 */
async function wroteFamily(store, layer, kind, typeNumber, signal) {
  store.wroteFamilies ??= new Map();
  const id = `${layer.folder}|${typeNumber}`;
  let known = store.wroteFamilies.get(id);
  if (!known) {
    known = (async () => {
      const summary = keySummaryFamilies(await store.files.get(`${layer.folder}/keys.summary`, { signal, mimeCandidates: ['application/octet-stream'] }).catch(() => null));
      if (summary) return { summary };
      try {
        const listed = await store.files.list(`${layer.folder}/${typeFolder(typeNumber)}`, { signal });
        return listed.length ? { kinds: new Set(listed.map((entry) => entry.name.replace(/\/$/, ''))) } : null;
      } catch (e) {
        if (e?.code === 'NO_LISTING') return null;
        throw e;
      }
    })();
    store.wroteFamilies.set(id, known);
    known.catch(() => store.wroteFamilies.delete(id));
  }
  const held = await known;
  if (!held) return null;
  const segment = familySegment(kind, typeNumber);
  if (held.summary) return held.summary.has(segment);
  return held.kinds.has(segment.slice(typeFolder(typeNumber).length + 1));
}

/**
 * Which of `hours` raw slice spans from `firstHour` are final for statistic id `statistic` (see the Pledge).
 * @param {import('./layers.js').Store} store
 * @param {{ number: number, samplePeriod: number, rawSpan: number }} series
 * @param {number} statistic
 * @param {bigint} firstHour
 * @param {number} hours
 * @param {{ now?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<boolean[]>}
 */
export async function finalHours(store, series, statistic, firstHour, hours, options = {}) {
  const { signal } = options;
  const final = new Array(hours).fill(false);
  const spanTicks = BigInt(series.rawSpan) * 10000000n;
  const hourSlots = BigInt(series.rawSpan / series.samplePeriod);
  const nowTicks = BigInt(Math.trunc(options.now ?? Date.now())) * 10000n;
  const closedThroughHour = floorDivide(nowTicks - scaledToSpan(PUBLISH_GRACE_TICKS, spanTicks) - scaledToSpan(READ_MARGIN_TICKS, spanTicks), spanTicks) - firstHour;
  const holders = new Array(hours).fill(0);
  const holder = new Array(hours).fill(null);
  const count = BigInt(hours);
  // BOUNDED by the type's stacks, each by the hours asked; a stack's entry times are its slice's, the series' raw span from its start (SliceStackView)
  for (const layer of store.immutableLayers?.get(series.number) ?? []) {
    if (typeof layer.startTicks !== 'bigint') continue;
    const holdsSamples = (await wroteFamily(store, layer, 'samples', series.number, signal)) !== false;
    if (!holdsSamples) continue;
    const from = floorDivide(layer.startTicks, spanTicks) - firstHour;
    const to = floorDivide(layer.startTicks + spanTicks - 1n, spanTicks) - firstHour;
    for (let hour = from < 0n ? 0n : from; hour <= to && hour < count; ++hour) { ++holders[Number(hour)]; holder[Number(hour)] = layer; }
  }
  for (let hour = 0; hour < hours; ++hour) {
    // A SLICE'S STACK ANSWERS FROM ITS AGGREGATES ONLY ONCE MARKED DERIVED (DESIGN.Slicing.md, "Work requests, markers and reads")
    const settled = holders[hour] === 1 && holder[hour].derived === true;
    final[hour] = BigInt(hour) < closedThroughHour && (holders[hour] === 0 || settled);
  }
  // THE SETTLING BAND: a samples chunk published and not yet settled into its slice makes its hour provisional (hours are whole chunks)
  const head = compact.encode(statistic);
  const firstChunk = firstHour * hourSlots;
  const endChunk = (firstHour + count) * hourSlots;
  for (const layer of store.layers.filter((l) => l.role === 'settling')) {
    for await (const [key] of store.tree(layer, 'samples', series.number).range({ from: head + compact.encode(firstChunk), to: head + compact.encode(endChunk), signal, maxPages: MAX_PAGES })) {
      const start = compact.tryDecode(key, head.length);
      if (start === null) continue;
      const hour = floorDivide(start.big, hourSlots) - firstHour;
      if (hour >= 0n && hour < count) final[Number(hour)] = false;
    }
  }
  return final;
}
