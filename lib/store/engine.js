/**
 * <pitch>
 * The in-browser engine's EDGE: where the engine translated to JavaScript (`StoreSession`, src/store/session.js) answers
 * the engine API (src/session/engine.js) — in the server's shape and with string ids — so the mapping above it cannot tell it from the server's
 * engine (SPEC "The engine API inside the store session").
 * </pitch>
 * <pledge>
 * Realizes the engine API's Pledge (src/session/engine.js) over an engine whose ids are JS numbers. `engine` is that engine, for the query
 * evaluator below the session and for tests; nothing above the engine API reads it.
 * Terms and ids are the engine's own reads in the routes' shapes (2026-11-02): a store lists its record type's declared fields (src/session/fields.js)
 * then the map entries its index holds, as corpus/fields lists CorpusFields' fixed paths then the discovered ones; a wildcard is checked exactly
 * here (src/session/query/evaluator.js `findLikeExact`), as the server's route checks it.
 * </pledge>
 * <plan>
 * Each member converts its arguments by `idIn`, asks the engine, and converts the answer by `idOut` (src/session/idsets.js); sets are wrapped as
 * `IdSet`s, which convert only what is read, and a query's page of hits is converted whole (2026-11-03: at most 1,000). A record answer is built from the engine's own entry. The engine's ids are JS numbers below 2^53; one past that is a change here and in the
 * engine, never above the engine API. (2026-11-20) `tableRelevance` WEIGHS HERE, as the server's engine does behind /relevance (src/session/logsearch.js
 * `relevanceWeights` over the table's own counts, lengths and terms, each record's frequency counted in its text); a table's indexed count and a non-word
 * test's document frequency are counted once per table object (a store read in the browser is one reading, which no write changes), at most
 * MAX_REMEMBERED_FIGURES, where a search would otherwise count them again every window.
 * </plan>
 */

import { Engine } from '../session/engine.js';
import { idIn, idOut, IdSet } from '../session/idsets.js';
import { ENTRY_TYPE, STORE_FIXED_PATHS, compareCodePoints } from '../session/fields.js';
import { intersectStream } from '../session/rids.js';
import { wireValueOf, isoDuration, preferredViewOf, MAX_SAMPLES_PER_SERIES } from '../session/statistics.js';
import { recordJsonWithOpen } from './tables.js';
import { logTableOf, evaluate, relevanceWeights } from '../session/logsearch.js';
import { storedRange } from './stored.js';
import { withoutTrailingZeros } from './sortable.js';

const MAX_ENTRIES = 10_000;
/** CorpusFields.DefaultPageSize and MaxPageSize: a field listing's page. */
const DEFAULT_FIELD_PAGE = 200;
export const MAX_FIELD_PAGE = 1000;
/** The most counts a weighing keeps per table (an indexed count, and a document frequency per non-word ranking test). */
const MAX_REMEMBERED_FIGURES = 256;

const hasValue = (v) => v !== null && v !== undefined;
const placementOut = (p) => (p ? { ...p, id: idOut(p.id), documentId: idOut(p.documentId) } : null);

function targetIn(target) {
  if (!target || typeof target !== 'object') return null;
  if ('id' in target) return { id: idIn(target.id) };
  if ('documentId' in target) return { documentId: idIn(target.documentId) };
  if ('last' in target) return { last: idIn(target.last) };
  return null;
}

/** A stored property name in the wire's casing (camelCase): the model's members are Pascal, and a lower first letter is the whole change. */
const camel = (name) => (name.length > 0 ? name[0].toLowerCase() + name.slice(1) : name);

/** The store's record (`entry.raw`, the decoded FsEntry) in the wire's casing, its ids as strings and its blob the copy's path, as the session read it. */
function storedOfStore(e) {
  const stored = {};
  for (const [k, v] of Object.entries(e.raw ?? {})) stored[camel(k)] = v;
  stored.parentFolderId = idOut(e.raw?.ParentFolderId);
  stored.sectionId = idOut(e.raw?.SectionId);
  stored.blob = e.blob ?? null;
  return stored;
}

/** A condition that matches every record (the wire's `{"Always":true}`, or an empty object). */
const isMatchAll = (condition) => !condition || (typeof condition === 'object' && (Object.keys(condition).length === 0 || condition.Always === true));

/** TextIndexOptions as /prepare names them (RuntimeDatabaseEndpoint.TextName): the stored flags 1 and 2 and both; anything else the default. */
function textName(options) {
  switch (options) {
    case 1: return 'whole';
    case 2: return 'words';
    case 3: return 'both';
    case 0: return 'none';
    default: return 'default';
  }
}

/** A rebuilt value type as /describe's type tag (RuntimeDatabaseEndpoint.TypeTagOf); a collection, an object, a float and the rest are `json`. */
function typeTagOf(value) {
  if (!value) return 'json';
  if (value.shape === 'enum') return 'enum';
  if (value.shape !== 'simple') return 'json';
  switch (value.simple) {
    case 'Bool': return 'bool';
    case 'String': return 'string';
    case 'I32': return 'int';
    case 'I64': return 'long';
    case 'R64': return 'double';
    case 'Decimal': return 'decimal';
    case 'DateTime': return 'dateTime';
    case 'Date': return 'date';
    case 'Time': return 'time';
    case 'TimeSpan': return 'timeSpan';
    case 'Guid': return 'guid';
    default: return 'json';
  }
}

/** A `json` field's shape (RuntimeDatabaseEndpoint.ShapeOf): a list (an array; a set is stored as one), a map or an object; null for a scalar one. */
function shapeOf(value) {
  if (typeTagOf(value) !== 'json' || !value) return null;
  if (value.shape === 'array') return 'list';
  if (value.shape === 'map') return 'map';
  if (value.shape === 'object') return 'object';
  return null;
}

/** One field as /describe writes it. */
function fieldDescriptionOf(field) {
  const shape = shapeOf(field.value);
  return {
    name: field.name, type: typeTagOf(field.value), indexed: field.indexed !== false, unique: field.unique === true, nullable: field.value?.nullable === true,
    text: textName(field.textOptions), autodetect: !!field.autodetect, any: !!field.any, importance: field.importance ?? 'Normal',
    shape, element: shape === 'list' || shape === 'map' ? typeTagOf(field.value.element) : null,
    sphereWide: field.sphereWide ?? null, alsoOwn: !!field.sphereWide && field.alsoOwn === true,
  };
}

/** {@link Engine} over an engine whose ids are numbers (the Pledge above). */
export class BrowserEngine extends Engine {
  /** Each table's remembered counts for weighing (`#figuresOf`), forgotten with the table. */
  #figures = new WeakMap();

  /** @param {object} engine  a `StoreSession` */
  constructor(engine) {
    super();
    this.engine = engine;
    // Fixed at open: passed through as they are.
    for (const name of ['name', 'backend', 'types', 'stats', 'io', 'sourceRoot', 'corpusUrl', 'hasBlobs', 'ranksByRelevance', 'outlineBackward']) {
      Object.defineProperty(this, name, { get: () => engine[name], set: (v) => { engine[name] = v; }, enumerable: true, configurable: true });
    }
    // (2026-12-23) read through, never set: the engine's own (an engine made before it had one answers '')
    Object.defineProperty(this, 'location', { get: () => engine.location ?? '', enumerable: true, configurable: true });
  }

  /** The engine API's record answer for the engine's entry `e`. */
  recordOf(e) {
    if (!e) return null;
    return {
      id: idOut(e.id), path: e.path ?? null, entry: storedOfStore(e),
      kind: e.kind, level: e.level, depth: e.depth ?? 0, address: e.address ?? null, documentId: idOut(e.documentId), pre: !!e.pre,
    };
  }

  // ---- records and structure ------------------------------------------------------------------------------------------------------------

  async entry(id, options) { const n = idIn(id); return n === null ? null : this.recordOf(await this.engine.record(n, options)); }

  async entries(ids, options) {
    // EACH ONCE, as the engine API's Pledge says (2026-11-21: an id asked twice was answered twice; the server's route answers it once)
    const known = [...new Set([...(ids ?? [])].slice(0, MAX_ENTRIES).map(idIn).filter(hasValue))];
    return (await this.engine.records(known, options)).filter(Boolean).map((e) => this.recordOf(e));
  }

  async entryAtPath(path, options) { return this.recordOf(await this.engine.entryAtPath(path, options)); }
  async documentPath(id, options) { const n = idIn(id); return n === null ? null : this.engine.documentPath(n, options); }
  async sectionOf(id, options) { const n = idIn(id); return n === null ? null : idOut(await this.engine.sectionOf(n, options)); }
  async childrenOf(id, options) { const n = idIn(id); return new IdSet(n === null ? [] : await this.engine.childrenOf(n, options)); }
  async documentIds(options) { return (await this.engine.documentIds(options)).map(idOut); }

  async outline(options = {}) {
    const asked = { ...options };
    for (const k of ['from', 'before']) {
      if (!hasValue(options[k])) continue;
      asked[k] = idIn(options[k]);
      if (asked[k] === null) return { entries: [], next: null, previous: null };
    }
    const page = await this.engine.outline(asked);
    const out = { ...page, entries: page.entries.map((e) => ({ ...e, id: idOut(e.id), documentId: idOut(e.documentId) })) };
    if ('next' in page) out.next = idOut(page.next);
    if ('previous' in page) out.previous = idOut(page.previous);
    return out;
  }

  // ---- the reading-order walk -----------------------------------------------------------------------------------------------------------

  async first(options) { return placementOut(await this.engine.first(options)); }
  async last(options) { return placementOut(await this.engine.last(options)); }
  async next(id, options) { const n = idIn(id); return n === null ? null : placementOut(await this.engine.next(n, options)); }
  async previous(id, options) { const n = idIn(id); return n === null ? null : placementOut(await this.engine.previous(n, options)); }

  async seek(target, options) {
    const t = targetIn(target);
    if (!t || Object.values(t)[0] === null) return null;
    return placementOut(await this.engine.seek(t, options));
  }

  async window(id, options) {
    const n = idIn(id);
    if (n === null) return { places: [], index: -1, atStart: true, atEnd: true };
    const w = await this.engine.window(n, options);
    return { ...w, places: w.places.map(placementOut) };
  }

  async position(id, options) { const n = idIn(id); return n === null ? null : this.engine.position(n, options); }
  async placeAt(ordinal, options) { return placementOut(await this.engine.placeAt(ordinal, options)); }

  // ---- what the store offers, fields, terms and ids (the routes' shapes) ---------------------------------------------------------------------

  /** What the store offers (corpus/indexes): its text indexes, what `ids` takes, and each record type with its record count. */
  async indexes(options) {
    const e = this.engine;
    const records = await e.indexedRecordCount(options);
    return {
      frequency: !!e.keepsFrequencies, phrase: !!e.keepsPositions, wildcard: !!e.hasWildcardIndex, records,
      // The structured forms the engine API's `ids` takes, as the server's route takes them: a proximity's wildcard slots and a pattern as its parts.
      nearWildcards: true, structuralPatterns: true,
      types: (e.types ?? []).map((t) => ({ name: t.name, count: t.count ?? (t.name === ENTRY_TYPE ? records : null) })),
    };
  }

  /**
   * A page of the indexed paths (corpus/fields): the fixed paths, then the ones discovered in the data, ascending in code-point order; paged by the
   * last path of the previous page. A store's fixed paths are its record type's declared ones (src/session/fields.js), so a page that ends inside them
   * costs no read; the discovered tail is the engine's walk of its index (StoreSession.loadFields). `type` narrows the server's
   * discovery to a schema type; this lists every path.
   * @param {{ type?: string|null, limit?: number, after?: string|null, signal?: AbortSignal }} [options]
   * @returns {Promise<{ paths: string[], nextAfter: string|null, truncated: boolean, scanned: number }>}
   */
  async fields(options = {}) {
    const e = this.engine;
    const page = Math.min(MAX_FIELD_PAGE, options.limit > 0 ? Math.trunc(options.limit) : DEFAULT_FIELD_PAGE);
    const after = options.after ?? null;
    const fixed = e.hasCorpus === false ? [] : [...STORE_FIXED_PATHS];
    let discovered = null;
    const at = after === null ? 0 : fixed.indexOf(after) + 1;
    const paths = at > 0 || after === null ? fixed.slice(at, at + page) : [];
    if (paths.length < page) {
      if (discovered === null) {
        await e.loadFields(options);
        discovered = e.fields().map((f) => f.path).filter((p) => !fixed.includes(p) && !p.startsWith('Headings.')).sort(compareCodePoints);
      }
      const inDiscovered = after !== null && at === 0;
      for (const p of discovered) {
        if (paths.length >= page) break;
        if (!inDiscovered || compareCodePoints(p, after) > 0) paths.push(p);
      }
    }
    return { paths, nextAfter: paths.length >= page ? paths[paths.length - 1] : null, truncated: false, scanned: 0 };
  }

  /**
   * A field's terms in the index's order (corpus/terms), `{ term, count }` with `counts` (`{ term }` without), from `prefix`, strictly after `after`,
   * at most `max`. `type` scopes the counts to a schema type's records and leaves out a term with none there, as the route does. `stored` gives each term
   * as the index stores it (the stored numbering of `Level` and `Headings.N`).
   * @param {string} field @param {{ prefix?: string, type?: string|null, counts?: boolean, after?: string, max?: number, stored?: boolean, signal?: AbortSignal }} [options]
   */
  async *terms(field, options = {}) {
    const e = this.engine;
    const type = options.type ?? null;
    if (type !== null && !options.counts) throw new Error("a 'type' scopes the counts, so it needs 'counts'");
    for await (const [term, count] of e.enumerateTerms(field, options.prefix ?? '', { max: options.max, after: options.after, stored: options.stored, signal: options.signal })) {
      if (!options.counts) { yield { term }; continue; }
      if (type === null) { yield { term, count }; continue; }
      const scoped = (await e.findIdsOfType(field, term, { schemaType: type }, options)).length;
      if (scoped > 0) yield { term, count: scoped };
    }
  }

  /** A word's forms (corpus/stems): the in-browser engine reads them itself (src/session/query/stems.js). */
  async expandStem(field, word, language, options) { return this.engine.expandStem(field, word, language, options); }

  /** A field's language(s) for `auto` stemming (corpus/languages): the in-browser engine detects them itself (src/shared/detect.js). */
  async detectStemmingLanguages(field, options) { return this.engine.detectStemmingLanguages?.(field, options) ?? null; }

  /**
   * The ids a read names (corpus/ids): `{ field, term }` a term's, `{ field, pattern }` a wildcard's EXACT matches (the pattern lowered on a word field,
   * a term the index stored truncated checked against its record), `{ all: true }` every id. `type` keeps a schema type's records (its files and their
   * pieces). A term or a pattern answers an `IdSet`; every id a lazy id stream (`size`, `page(after, max)`, iteration), as the route streams them.
   * @param {{ field?: string, term?: string, pattern?: object|string, all?: boolean }} read @param {{ type?: string|null, signal?: AbortSignal }} [options]
   */
  async ids(read, options = {}) {
    const e = this.engine;
    const type = options.type ?? null;
    const typeScope = type === null ? null : { schemaType: type };
    if (read?.all) return this.#idStream(e.allIds(typeScope, options));
    if (read?.pattern !== undefined && read?.pattern !== null) {
      // Loaded when first asked: the evaluator imports the mapping, which imports this module, and the build refuses an import cycle.
      const { findLikeExact } = await import('../session/query/evaluator.js');
      const matched = await findLikeExact(e, read.field, read.pattern, options);
      return new IdSet(typeScope ? await intersectStream(matched, e.allIds(typeScope, options), { signal: options.signal }) : matched);
    }
    if (read?.field === undefined || read?.term === undefined) throw new Error('a read names a field and a term, a field and a pattern, or every id');
    return new IdSet(typeScope ? await e.findIdsOfType(read.field, read.term, typeScope, options) : await e.findIds(read.field, read.term, options));
  }

  /** Each record holding a term, with the term's frequency in it where the store keeps frequencies (corpus/postings): `{ id, freq }`, in id order. */
  async *postings(field, term, options = {}) {
    const e = this.engine;
    if (!e.keepsFrequencies || typeof e.postings !== 'function') {
      for (const id of new IdSet(await e.findIds(field, term, options))) yield { id };
      return;
    }
    for await (const segment of e.postings(field, term, { signal: options.signal, positions: false })) {
      for (let i = 0; i < segment.ids.length; ++i) yield segment.frequencies ? { id: idOut(segment.ids[i]), freq: segment.frequencies[i] } : { id: idOut(segment.ids[i]) };
    }
  }

  /** The ids whose parent is `parentId` (corpus/children): a folder's contents, or a file's pieces. */
  async children(parentId, options) {
    const n = idIn(parentId);
    return new IdSet(n === null ? [] : await this.engine.findIds('ParentFolderId', String(n), options));
  }

  /** The engine's lazy id stream, its ids as strings. */
  #idStream(inner) {
    return {
      get size() { return inner.size; },
      async page(after, max, pageOptions) {
        const from = hasValue(after) ? idIn(after) : null;
        if (hasValue(after) && from === null) return [];
        return (await inner.page(from, max, pageOptions)).map(idOut);
      },
      async *[Symbol.asyncIterator]() { for await (const id of inner) yield idOut(id); },
    };
  }

  // ---- the corpus's text indexes in the routes' shapes (2026-11-20): GET corpus/rotations and GET corpus/termPostings -----------------------

  /** The wildcard index as stored (corpus/rotations): the store's own listing (StoreSession.enumerateRotations), as the route writes each line. */
  async *corpusRotations(request = {}, options) {
    let written = 0;
    const limit = request?.limit ?? Infinity;
    for await (const rotation of this.engine.enumerateRotations(request?.fragment ?? '', options)) {
      if (written++ >= limit) return;
      yield { field: rotation.field, term: rotation.term, suffixStart: rotation.suffixStart, key: rotation.key };
    }
  }

  /**
   * Every posting of a field's terms (corpus/termPostings): the store's own listing (StoreSession.enumeratePostings), the term as stored. The prefix is the
   * store's, which for a text field (the only one whose postings the Tables view lists) is the stored prefix the route takes.
   */
  async *corpusTermPostings(request, options) {
    let written = 0;
    const limit = request?.limit ?? Infinity;
    for await (const posting of this.engine.enumeratePostings(request.field, request.prefix ?? '', options)) {
      if (written++ >= limit) return;
      yield {
        term: posting.stored, id: idOut(posting.id),
        ...(posting.frequency === null || posting.frequency === undefined ? {} : { freq: posting.frequency }),
        ...(posting.positions ? { positions: posting.positions } : {}),
      };
    }
  }

  /**
   * A query (corpus/query; docs/QUERY_LANGUAGE.md §9): `request` in, `{ tree, ranking, count, hits, next }` out, a page of hits after `after`, its
   * ids and the cursor's as strings (src/session/query/query.js answers it in the engine's numbers).
   */
  /** What a ranked request's relevance scores divide by here (corpus/statistics; docs/QUERY_LANGUAGE.md §11): no ids cross, so it is the engine's own answer. */
  async statistics(request, options = {}) { return this.engine.statistics(request, options); }

  async query(request, options = {}) {
    const after = options.after ? { ...options.after, id: idIn(options.after.id) } : null;
    const answer = await this.engine.query(request, { ...options, after });
    return {
      ...answer,
      hits: answer.hits.map((h) => ({ ...h, id: idOut(h.id) })),
      next: answer.next ? { ...answer.next, id: idOut(answer.next.id) } : null,
    };
  }

  get tables() { return this.engine.tables ?? null; }
  // TIME SERIES in the routes' shapes (2026-11-19): the store's listing and its own reads (src/session/statistics.js `readStatistic`), each query of a
  // set read over the same range at the same cap, so the set's series align as the route's do.
  #series(name) { return (this.engine.timeSeries ?? []).find((series) => series.name === name) ?? null; }

  async timeSeriesNames() { return { timeSeries: (this.engine.timeSeries ?? []).map((series) => series.name) }; }

  async timeSeriesDeclaration(name) {
    const series = this.#series(name);
    if (!series) return null;
    return {
      name: series.name,
      samplePeriod: isoDuration(series.samplePeriod),
      chunkSpan: isoDuration(series.chunkSpan),
      statistics: series.statistics.map((statistic) => ({
        name: statistic.name, title: statistic.title, description: statistic.description, units: statistic.units, type: statistic.type,
        precision: statistic.precision, profile: statistic.profile || null, views: [preferredViewOf(statistic)],
      })),
    };
  }

  async queryTimeSeries(name, set, options) {
    const series = this.#series(name);
    if (!series || !this.engine.readStatistic) return null;
    if (set?.step !== undefined && set?.step !== null) throw new RangeError('queryTimeSeries: this engine chooses the step from maxPoints; a step is not offered');
    const queries = Array.isArray(set?.queries) ? set.queries : [];
    for (const query of queries) {
      const offered = ['statistic'];
      const extra = Object.keys(query ?? {}).filter((key) => !offered.includes(key) && query[key] !== undefined && query[key] !== null && !(key === 'grouping' && query[key] === 'all'));
      if (extra.length) throw new RangeError(`queryTimeSeries: this engine reads every source under a statistic's preferred view; ${extra.join(', ')} is not offered`);
      if (!series.statistics.some((statistic) => statistic.name === query.statistic)) throw new RangeError(`queryTimeSeries: ${name} declares no statistic '${query?.statistic}'`);
    }
    const from = Date.parse(set.fromUtc), to = Date.parse(set.toUtc);
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new RangeError('queryTimeSeries: fromUtc and toUtc are ISO 8601 times');
    const maxPoints = Math.min(MAX_SAMPLES_PER_SERIES, Math.max(1, Math.trunc(Number(set.maxPoints ?? MAX_SAMPLES_PER_SERIES))));
    const answer = { fromUtc: null, toUtc: null, step: null, answers: [] };
    for (const query of queries) {
      const reading = await this.engine.readStatistic(name, query.statistic, from, to, maxPoints, options);
      answer.fromUtc = withoutTrailingZeros(new Date(reading.fromUtc).toISOString());
      answer.toUtc = withoutTrailingZeros(new Date(reading.toUtc).toISOString());
      answer.step = isoDuration(reading.stepSeconds);
      answer.answers.push({
        statistic: query.statistic,
        view: preferredViewOf(reading.statistic),
        series: [{ group: null, points: reading.points.map((point) => ({ timeUtc: withoutTrailingZeros(new Date(point.time).toISOString()), value: wireValueOf(point.value), final: point.final })) }],
      });
    }
    return answer;
  }

  async timeSeriesExtent(name, statistic, options) {
    const series = this.#series(name);
    if (!series || !this.engine.statisticExtent) return null;
    if (statistic !== null && statistic !== undefined && !series.statistics.some((declared) => declared.name === statistic)) throw new RangeError(`timeSeriesExtent: ${name} declares no statistic '${statistic}'`);
    const extent = await this.engine.statisticExtent(name, statistic ?? null, options);
    const iso = (ms) => withoutTrailingZeros(new Date(ms).toISOString());
    return extent ? { fromUtc: iso(extent.from), toUtc: iso(extent.to) } : { fromUtc: null, toUtc: null };
  }
  // TABLES in the table routes' shapes (2026-11-19): the store's customer-defined tables (src/store/tables.js RuntimeTable), each record as the routes write it.

  /** A customer-defined table by its stored name, or null (a sphere and the derived rows are not tables the routes serve). */
  #table(name) {
    const table = this.engine.tables?.table?.(name) ?? null;
    return table?.kind === 'runtime' ? table : null;
  }

  #recordOf(table, record) { return record ? recordJsonWithOpen(record, [...table.fields, ...table.engineMembers], table.open !== null) : null; }

  async tableNames() {
    const listing = this.engine.tables?.list?.();
    const tables = (listing?.tables ?? []).filter((table) => table.kind === 'runtime');
    // (2026-11-21, piece 2) with the discovery note, as GET tables carries it: what the session's tables interface reads it from
    return { tables: tables.map((table) => ({ name: table.name, fieldCount: table.fieldCount, sphere: table.sphere ?? null })), note: listing?.note ?? null };
  }

  async describeTable(name) {
    const table = this.#table(name);
    if (!table) return null;
    return {
      fields: table.fields.map(fieldDescriptionOf),
      open: table.open ? { indexed: true, text: textName(table.open.textOptions), autodetect: !!table.open.autodetect, any: !!table.open.any } : null,
      timestamp: table.engineMembers.some((member) => member.name === 'timestampUtc'),
      frequency: !!table.kept.frequency,
      immutable: null,
      sphere: table.sphere ?? null,
      identifierSpace: table.space ?? null,
      relevance: true,
      wildcard: !!table.kept.wildcard,
      phrase: !!table.kept.phrase,
      nullable: !!table.nullable,
    };
  }

  async tableIndexes(name, options) {
    const table = this.#table(name);
    if (!table) return null;
    return { paths: (await table.indexes(options)).map((index) => index.path) };
  }

  async *tableTerms(name, read, options) {
    const table = this.#table(name);
    if (!table) return;
    let written = 0;
    const limit = read?.limit ?? Infinity;
    for await (const [term, count] of table.terms(read.path, read.prefix ?? '', { signal: options?.signal })) {
      if (written++ >= limit) return;
      yield { term, count };
    }
  }

  async *tableTermRecords(name, read, options) {
    const table = this.#table(name);
    if (!table) return;
    for (const id of await table.termIds(read.path, read.term, options)) {
      const record = await table.record(id, options);
      if (record) yield { id: idOut(id), record: this.#recordOf(table, record) };
    }
  }

  async *tableFind(name, request = {}, options) {
    const table = this.#table(name);
    if (!table) return;
    if (request.condition && !isMatchAll(request.condition)) throw new RangeError('tableFind: this engine reads every record; a condition is not offered yet');
    let skip = Math.max(0, Math.trunc(Number(request.skip ?? 0)));
    let left = request.limit === undefined || request.limit === null ? Infinity : Math.max(0, Math.trunc(request.limit));
    for await (const { id, record } of table.records({ signal: options?.signal })) {
      if (left <= 0) return;
      if (skip > 0) { --skip; continue; }
      --left;
      yield { id: idOut(id), record: this.#recordOf(table, record) };
    }
  }

  async tableGet(name, id, options) {
    const table = this.#table(name);
    const n = idIn(id);
    if (!table || n === null) return null;
    return this.#recordOf(table, await table.record(n, options));
  }

  async tableCount(name, request = {}, options) {
    const table = this.#table(name);
    if (!table) return { count: 0 };
    if (request.condition && !isMatchAll(request.condition)) throw new RangeError('tableCount: this engine counts every record; a condition is not offered yet');
    return { count: await table.count(options) };
  }

  async tableRelevance(name, request = {}, options) {
    const table = this.#table(name);
    if (!table || !request.test) return { weights: null };
    const signal = options?.signal;
    const logTable = logTableOf(table);
    const entries = [];
    for (const id of request.ids ?? []) {
      const n = idIn(id);
      const record = n === null ? null : await table.record(n, { signal });
      if (record) entries.push({ id: n, entry: this.#recordOf(table, record) });
    }
    const figures = this.#figuresOf(table);
    const source = {
      countIndexed: () => figures.remember('~rev', () => table.countIndexed({ signal }), signal),
      terms: (path, prefix) => table.terms(path, prefix, { signal }),
      fieldLengths: (path, ids) => table.fieldLengths(path, ids, { signal }),
      countMatching: (test) => figures.remember(JSON.stringify(test), async () => {
        let n = 0;
        for await (const { record } of table.records({ signal })) if (evaluate(test, this.#recordOf(table, record), logTable)) ++n;
        return n;
      }, signal),
    };
    const weights = await relevanceWeights(source, logTable, request.test, entries, { signal });
    return { weights: Object.fromEntries([...weights].map(([id, weight]) => [idOut(id), weight])) };
  }

  /**
   * A table's counts a weighing reads (its indexed count, a non-word test's document frequency), kept by test: a ranked search weighs each window, and a
   * table object is one reading of the store, which nothing writes, so each is counted once, not once a window. At most MAX_REMEMBERED_FIGURES per table,
   * the oldest forgotten first.
   */
  #figuresOf(table) {
    let figures = this.#figures.get(table);
    if (!figures) {
      const counted = new Map();
      figures = {
        async remember(key, count, signal) {
          // A SHARED COUNT ANOTHER SEARCH ABORTED is counted again for this one, whose own signal still stands: at most twice more, then once alone
          for (let attempt = 0; attempt < 3; ++attempt) {
            if (!counted.has(key)) {
              if (counted.size >= MAX_REMEMBERED_FIGURES) counted.delete(counted.keys().next().value);
              const counting = Promise.resolve().then(count);
              counted.set(key, counting);
              counting.catch(() => { if (counted.get(key) === counting) counted.delete(key); });   // a failed count is forgotten
            }
            try { return await counted.get(key); } catch (e) { if (e?.name !== 'AbortError' || signal?.aborted) throw e; }
          }
          return count();
        },
      };
      this.#figures.set(table, figures);
    }
    return figures;
  }

  async *tableRotations(name, request = {}, options) {
    const table = this.#table(name);
    if (!table) return;
    let written = 0;
    const limit = request.limit ?? Infinity;
    for await (const rotation of table.rotations(request.fragment ?? '', options)) {
      if (written++ >= limit) return;
      yield { path: rotation.field, term: rotation.term, suffixStart: rotation.suffixStart, key: rotation.key };
    }
  }

  async *tableTermPostings(name, request, options) {
    const table = this.#table(name);
    if (!table) return;
    let written = 0;
    const limit = request?.limit ?? Infinity;
    for await (const posting of table.postings(request.path, request.prefix ?? '', options)) {
      if (written++ >= limit) return;
      yield {
        term: posting.term, id: idOut(posting.id),
        ...(posting.frequency === null || posting.frequency === undefined ? {} : { freq: posting.frequency }),
        ...(posting.positions ? { positions: posting.positions } : {}),
      };
    }
  }

  // SPHERES in the sphere routes' shapes (2026-11-19): the store's spheres (src/store/tables.js SphereTable), each hit's record as its member table writes it.

  /** A sphere by its name (not its register name), or null. */
  #sphere(name) {
    const table = this.engine.tables?.table?.(`~sphere.${name}`) ?? null;
    return table?.kind === 'sphere' ? table : null;
  }

  async schemas() {
    const types = this.engine.tables?.schemaTypes?.() ?? [];
    return { types: types.map(({ type, fields }) => ({ type, fields: fields.map(fieldDescriptionOf) })) };
  }

  async trees(options) {
    const rows = this.engine.tables?.treeRows ? await this.engine.tables.treeRows(options) : [];
    return { trees: rows.map(([tree, holds, type, number]) => ({ tree, holds, type, number: Number(number) })) };
  }

  /** (2026-12-23) An explorer setting beside the data (`explorer/{name}`), or null; an engine that keeps none answers null. */
  async sideObject(name, options) { return this.engine.sideObject ? this.engine.sideObject(name, options) : null; }

  /** (2026-12-23) One listing of the whole store (src/store/census.js), or null where its host cannot list. */
  async census(options) { return this.engine.census ? this.engine.census(options) : null; }

  /** A page of one stored tree's merged entries (stored/range): src/store/stored.js, over the store the engine reads. */
  async storedRange(request, options = {}) {
    return storedRange(this.engine.store, request, options);
  }

  async sphereNames(options) {
    const spheres = (this.engine.tables?.list?.().tables ?? []).filter((table) => table.kind === 'sphere');
    const out = [];
    for (const sphere of spheres) out.push({ name: sphere.sphere, fieldCount: sphere.fieldCount, records: await sphere.count(options) });
    return { spheres: out };
  }

  async describeSphere(name) {
    const sphere = this.#sphere(name);
    return sphere ? { fields: [...sphere.declared.values()].map(fieldDescriptionOf) } : null;
  }

  async sphereIndexes(name, options) {
    const sphere = this.#sphere(name);
    return sphere ? { paths: (await sphere.indexes(options)).map((index) => index.path) } : null;
  }

  async *sphereTerms(name, read, options) {
    const sphere = this.#sphere(name);
    if (!sphere) return;
    let written = 0;
    const limit = read?.limit ?? Infinity;
    for await (const [term, count] of sphere.terms(read.path, read.prefix ?? '', { signal: options?.signal })) {
      if (written++ >= limit) return;
      yield { term, count };
    }
  }

  async *sphereTermHits(name, read, options) {
    const sphere = this.#sphere(name);
    if (!sphere) return;
    for (const hit of await sphere.termHits(read.path, read.term, options)) yield { type: hit.type, id: idOut(hit.id) };
  }

  async *sphereHits(name, request = {}, options) {
    const sphere = this.#sphere(name);
    if (!sphere) return;
    let skip = Math.max(0, Math.trunc(Number(request.skip ?? 0)));
    let left = request.limit === undefined || request.limit === null ? Infinity : Math.max(0, Math.trunc(request.limit));
    for await (const hit of sphere.hits({ signal: options?.signal })) {
      if (left <= 0) return;
      if (skip > 0) { --skip; continue; }
      --left;
      yield { type: hit.type, id: idOut(hit.id) };
    }
  }

  async sphereGet(name, id, options) {
    const sphere = this.#sphere(name);
    const n = idIn(id);
    if (!sphere || n === null) return null;
    const type = await sphere.typeOf(n, options);
    const table = type === null ? null : this.#table(type);
    const record = table ? await table.record(n, options) : null;
    return type === null ? null : { type, record: table ? this.#recordOf(table, record) : null };
  }

  // FILES in the route's shapes (2026-11-19): the engine's file system (src/store/filesystem.js), each read reading only the chunks its window covers.

  async fileHead(path, options) {
    const d = await this.engine.blob?.(path, options);
    if (!d) return null;
    return { path: d.path, length: d.length, contentType: d.contentType || 'application/octet-stream', etag: d.version ?? null, lastModified: d.modifiedUtc ?? null };
  }

  async fileGet(path, options = {}) {
    const d = await this.engine.blob?.(path, options);
    if (!d) return null;
    const offset = Math.max(0, Math.trunc(Number(options.offset ?? 0)));
    if (offset >= d.length) return { bytes: new Uint8Array(0), total: d.length };
    const bytes = await this.engine.blobRead(path, { offset, length: options.length, signal: options.signal });
    return { bytes: bytes ?? new Uint8Array(0), total: d.length };
  }

  /** The server's file route when the page has one; from a folder the browser holds, a Blob of its own files; else none (read through fileGet). */
  async fileSource(path, options) {
    if (this.engine.filesRoute) {
      const url = await this.engine.blobUrl(path, options);
      return url ? { url } : null;
    }
    if (!this.engine.files?.source) return null;
    const blob = await this.engine.blobFile(path, options).catch((e) => { if (e?.name === 'TooLarge') return null; throw e; });
    return blob ? { blob } : null;
  }

  close() { this.engine.close?.(); }
}
