/**
 * <pitch>
 * THE MAPPING: the session the display holds, over an engine that answers the engine API below it (src/session/engine.js). It is where the
 * display's terms meet the engine's: a record as stored becomes an `Entry`, and every other question is passed to the engine. One module for
 * every engine, so a feature the engine gains is mapped once (SPEC "The engine API inside the store session").
 * </pitch>
 * <pledge>
 * Realizes {@link Session} (src/session/session.js) over the engine API: today the in-browser engine's edge (src/store/engine.js
 * `BrowserEngine`, over `StoreSession`). `openSession` returns one of these; nothing above it holds the engine.
 * IDS are strings on both sides (src/session/idsets.js), and pass through unchanged: an engine takes a whole number from 0 too, for callers written
 * before ids were strings.
 * ENTRIES. An `Entry` is built from the engine's record answer by fixed rules (`entryOf`): its kind, level (as stored), nesting depth, address, document and
 * preformatting as the engine says; the rest from the stored record (its text, or a piece's preview where it has none; `hidden` and
 * `popup` from its `json`'s `true` values; `toc` from `json.toc`). `raw` is the stored record as the engine API carries it.
 * FIELDS, TERMS AND IDS (2026-11-02; SPEC "Who does what"). `over` reads what the store offers (`indexes()`: the kept text indexes, each type with its
 * record count) and the first page of its fields; the field rules are the explorer's (src/session/fields.js), so `fields`, `field`, `isWordField`,
 * `hasField` and `canonicalPath` ask the engine nothing beyond its listing, and `loadFields` reads the rest of it. `findIds`, `countIds`, `findLike`,
 * `allIds` and `enumerateTerms` are the engine API's `ids` and `terms` with the field in its canonical spelling; a wildcard answers its exact
 * matches, so `findLike` leaves nothing `possible`; `expandStem` is the engine API's of that name (corpus/stems), the field likewise canonical.
 * THE QUERY (2026-11-03). `query(parsed, { scope, stemming })` sends §9's request (docs/QUERY_LANGUAGE.md; `requestOf`, the parser's side, with
 * each field in its canonical spelling and the stemming language) and answers in the session's shape, its hits a `QueryHits`
 * (src/session/queryhits.js) that asks the engine a page at a time after a cursor, and its `stems` every expansion the engine searched by.
 * WHAT IT DOES NOT OFFER. The members the query evaluator reads below the session (`termStream`, `likeStream`, `universeStream`, `lengthsOf`,
 * `postings`, `fieldLengths`, `indexedRecordCount`, `findPhrase`, `findNear`, `findNearSlots`, `phraseInRecord`, `nearInRecord`, `fieldValues`)
 * keep the interface's defaults here: a query is `query`'s.
 * THE CORPUS'S TEXT INDEXES AS TABLES (2026-11-20): `enumerateRotations` and `enumeratePostings` are the engine API's `corpusRotations` and
 * `corpusTermPostings` in the session's shape: a rotation's `listed` whether this session lists its field (a heading level as stored is not), a
 * posting's `term` its written form, decoded from the stored one by the field's value type, and `stored` that stored one.
 * THE STORE'S OWN DESCRIPTION (2026-12-23): `location`, `sideObject` and `census` are the engine API's, passed through.
 * FILES (2026-11-19): the blob members and a file's contents (`openContent`, src/session/content.js) are made here of the engine API's file members
 * (`fileHead`, `fileGet`, `fileSource`), so every engine shows a file the same way: its own URL or Blob where it has one, else its bytes, whole up to
 * HTTP_FILE_BYTES and streamed past that.
 * </pledge>
 * <plan>
 * `records` asks for the records at once (`entries`) and puts them in the order asked, a missing one null. Every other member asks the engine
 * and hands back its answer. A file stream and a file reader ask the engine a window at a time.
 * </plan>
 */

import { Session, DOCUMENT_LEVEL, BODY_LEVEL } from './session.js';
import { BrowserEngine, MAX_FIELD_PAGE } from '../store/engine.js';
import { FieldCatalog, STORE_FIXED_PATHS } from './fields.js';
import { IdSet } from './idsets.js';
import { signalOf } from './loader.js';
import { QueryHits, PAGE_HITS } from './queryhits.js';
import { requestOf } from '../shared/query/request.js';
import { valueOfWire, readStatisticViews, MAX_SAMPLES_PER_SERIES } from './statistics.js';
import { openContent as openContentOf } from './content.js';
import { MappedTables } from './tables.js';
import { mediaTypeOf, safeMediaType, leafNameOf, DEFAULT_MAX_IN_MEMORY_BYTES } from '../store/filesystem.js';
import { durationSeconds } from '../store/timeseries.js';
import { decodeTermValue } from '../store/sortable.js';

export { idIn, idOut, IdSet } from './idsets.js';

const MAX_RECORDS = 10_000;
/** The deepest a query's clauses are walked (the parser refuses nesting past 12). */
const MAX_CLAUSE_DEPTH = 512;
/** The most pages `loadFields` reads: CorpusFields.MaxPageSize paths each, far past any store's fields. */
const MAX_FIELD_PAGES = 1000;

/**
 * The engine under `session` when it is a mapping, else `session` itself: what the evaluator and ranking (src/session/query/) read, so a caller
 * written before 2026-10-30 that hands them the session `openSession` returned gets the answers it always did, in the engine's ids.
 */
export function engineOf(session) { return session instanceof MappedSession ? session.engine : session; }

/**
 * The `Entry` for an engine's record answer (the Pledge above), or null for none.
 * @param {import('./engine.js').EngineRecord|null} record @returns {import('./session.js').Entry|null}
 */
export function entryOf(record) {
  if (!record) return null;
  const d = record.entry ?? {};
  const json = d.json ?? null;
  const first = (k) => (json && Array.isArray(json[k]) && json[k].length ? String(json[k][0]) : null);
  const isTrue = (k) => !!(json && Array.isArray(json[k]) && json[k].some((v) => String(v).toLowerCase() === 'true'));
  const isPiece = record.kind === 'heading' || record.kind === 'body';
  const text = d.text ?? (isPiece ? d.preview ?? '' : '');
  const hiddenExplicit = isTrue('hidden');
  const entry = {
    id: record.id, kind: record.kind, level: record.level ?? (isPiece ? BODY_LEVEL : DOCUMENT_LEVEL),
    storeLevel: d.level ?? null, depth: record.depth ?? 0,
    tumbler: d.tumbler ?? null, address: record.address ?? null,
    sectionId: d.sectionId ?? null, parentFolderId: d.parentFolderId ?? null,
    documentId: record.documentId ?? null,
    fileName: d.fileName ?? '', extension: d.extension ?? '',
    path: record.path ?? null,
    schemaType: d.schemaType ?? null, size: d.size ?? null,
    lastModifiedUtc: d.lastModifiedUtc ?? null,
    text: String(text ?? ''),
    reference: d.reference ?? null, anchor: d.anchor ?? null,
    hidden: hiddenExplicit || isTrue('popup'), popup: isTrue('popup'),
    hiddenExplicit, hiddenReason: hiddenExplicit ? 'hidden' : isTrue('popup') ? 'popup' : null,
    pre: !!record.pre,
    toc: first('toc'), json, headings: d.headings ?? null, links: d.links ?? null, styles: d.styles ?? null,
    blob: d.blob ?? null,
    raw: d,
  };
  return entry;
}

/** {@link Session} over the engine API (the Pledge above). */
export class MappedSession extends Session {
  /**
   * @param {object} api  an engine API (src/session/engine.js); an engine whose ids are numbers (`StoreSession`, as callers
   *   before the engine API passed one) is put behind the in-browser engine's edge first
   */
  constructor(api) {
    super();
    this.api = typeof api?.entry === 'function' ? api : new BrowserEngine(api);
    // Fixed at open: passed through as they are.
    for (const name of ['name', 'backend', 'stats', 'io', 'sourceRoot', 'corpusUrl', 'hasBlobs', 'ranksByRelevance', 'outlineBackward']) {
      Object.defineProperty(this, name, { get: () => this.api[name], set: (v) => { this.api[name] = v; }, enumerable: true, configurable: true });
    }
    // (2026-12-23) read through: where the store was opened from
    Object.defineProperty(this, 'location', { get: () => this.api.location ?? '', enumerable: true, configurable: true });
    /** The fields the engine has listed so far, read by the documented rules. */
    this.catalog = new FieldCatalog();
    /** What the store offers (the engine API's `indexes()`), once `over` has read it. */
    this.offered = null;
    // Each record type with its record count: what the store offers, once `over` has read it; the engine's own until then.
    Object.defineProperty(this, 'types', { get: () => this.offered?.types ?? this.api.types, set: (v) => { this.api.types = v; }, enumerable: true, configurable: true });
  }

  /** The cursor of the next page of the engine's field listing. */
  #fieldsAfter = null;

  /**
   * The mapping over `api`, with what the store offers and the first page of its fields read: what `openSession` hands out. The first page asked of a
   * store is its record type's declared fields alone, which the engine lists without reading (src/session/fields.js); `loadFields` reads the rest.
   * @param {object} api  as the constructor takes it @param {{signal?: AbortSignal}} [options] @returns {Promise<MappedSession>}
   */
  static async over(api, options) {
    const session = new MappedSession(api);
    const signal = signalOf(options);
    session.offered = await session.api.indexes({ signal });
    await session.#fieldPage({ limit: STORE_FIXED_PATHS.length, signal });
    session.#timeSeries = await timeSeriesOf(session.api, signal);
    session.#tables = await MappedTables.over(session.api, { signal });
    return session;
  }

  /** The tables interface (src/session/tables.js), read at open; null until `over` has read it. */
  #tables = null;

  /** The time series the engine listed at open, in the session's shape (`timeSeriesOf`). */
  #timeSeries = [];

  /** The in-browser engine below the engine API (its own ids), for the query evaluator and tests; null over any other engine. */
  get engine() { return this.api.engine ?? null; }

  /** The store's tables through the engine API's table members (src/session/tables.js); the engine's own objects for a session made without `over`. */
  get tables() { return this.#tables ?? this.api.tables ?? null; }
  get timeSeries() { return this.#timeSeries; }

  // ---- files' copies (2026-11-19): the session's blob members, made of the engine API's file members ---------------------------------------

  /** Object URLs `blobUrl` made from Blobs the engine handed out, by path: kept while held, the oldest revoked past BLOB_OBJECT_URLS. */
  #objectUrls = new Map();

  /** The file's entry (the session's Pledge), from the route's HEAD answer: what it does not carry (an encoding, a creation time, a reference) is null. */
  async blob(path, options) {
    if (typeof path !== 'string' || !path) return null;
    const head = await this.api.fileHead(path, options);
    if (!head) return null;
    return {
      path: head.path ?? path, name: leafNameOf(head.path ?? path), length: head.length, contentType: head.contentType, mediaType: mediaTypeOf(head.contentType),
      contentEncoding: null, createdUtc: null, modifiedUtc: head.lastModified ?? null, version: head.etag ?? null, reference: null,
    };
  }

  /** A URL the browser fetches the file from directly: the engine's (a server's route), or an object URL of the Blob it hands out (kept while held). */
  async blobUrl(path, options) {
    const source = await this.api.fileSource(path, options);
    if (source?.url) return source.url;
    if (!source?.blob) return null;
    const live = this.#objectUrls.get(path);
    if (live) return live;
    const url = URL.createObjectURL(source.blob);
    for (const [held, made] of this.#objectUrls) {
      if (this.#objectUrls.size < BLOB_OBJECT_URLS) break;
      URL.revokeObjectURL(made);
      this.#objectUrls.delete(held);
    }
    this.#objectUrls.set(path, url);
    return url;
  }

  /** The bytes as a Blob typed with the file's safe media type: the engine's own Blob, else read whole; 'TooLarge' past the in-memory cap. */
  async blobFile(path, options) {
    const source = await this.api.fileSource(path, options);
    if (source?.blob) return source.blob;
    const head = await this.api.fileHead(path, options);
    if (!head) return null;
    if (head.length > DEFAULT_MAX_IN_MEMORY_BYTES) throw Object.assign(new Error(`${leafNameOf(head.path ?? path)} is ${head.length} bytes, more than this page holds in memory at once`), { name: 'TooLarge' });
    const got = await this.api.fileGet(path, options);
    return got ? new Blob([got.bytes], { type: safeMediaType(head.contentType) }) : null;
  }

  /** Where the bytes are shown from (the session's Pledge): the engine's URL, its Blob, the bytes of a file of at most HTTP_FILE_BYTES, else a stream. */
  async blobSource(path, options) {
    const source = await this.api.fileSource(path, options);
    if (source?.url) return { url: source.url, retryAsFile: false };
    if (source?.blob) return { file: source.blob };
    const head = await this.api.fileHead(path, options);
    if (!head) return null;
    if (head.length <= HTTP_FILE_BYTES) {
      const got = await this.api.fileGet(path, options);
      if (got) return { file: new Blob([got.bytes], { type: safeMediaType(head.contentType) }) };
    }
    return { stream: { length: head.length, contentType: head.contentType, mediaType: mediaTypeOf(head.contentType), type: safeMediaType(head.contentType) } };
  }

  /** The bytes [offset, offset + length), clamped to the file; null when there is no such file. */
  async blobRead(path, options = {}) {
    const got = await this.api.fileGet(path, options);
    return got ? got.bytes : null;
  }

  /** The same window as a stream, pulled BLOB_STREAM_PULL bytes at a time (cancelling it stops the reads); null when there is no such file. */
  async blobStream(path, options = {}) {
    const head = await this.api.fileHead(path, options);
    if (!head) return null;
    const start = Math.max(0, Math.trunc(Number(options.offset ?? 0)));
    const end = Math.min(head.length, options.length === undefined ? head.length : start + Math.max(0, Math.trunc(options.length)));
    let at = start;
    const api = this.api;
    return new ReadableStream({
      async pull(controller) {
        if (at >= end) { controller.close(); return; }
        const got = await api.fileGet(path, { offset: at, length: Math.min(BLOB_STREAM_PULL, end - at), signal: options.signal });
        if (!got || got.bytes.length === 0) { controller.close(); return; }
        at += got.bytes.length;
        controller.enqueue(got.bytes);
      },
    });
  }

  /** A sequential, byte-bounded reader (read(n) / done / total / close; src/session/content.js); null when there is no such file. */
  async blobReader(path, options = {}) {
    const head = await this.api.fileHead(path, options);
    if (!head) return null;
    const api = this.api;
    const signal = signalOf(options);
    let at = 0;
    let closed = false;
    const reader = {
      done: head.length === 0,
      total: head.length,
      async read(n) {
        if (closed || at >= head.length) { reader.done = true; return null; }
        const got = await api.fileGet(path, { offset: at, length: Math.max(1, Math.trunc(n)), signal });
        if (!got || got.bytes.length === 0) { reader.done = true; return null; }
        at += got.bytes.length;
        reader.done = at >= head.length;
        return got.bytes;
      },
      close() { closed = true; reader.done = true; },
    };
    return reader;
  }

  /** A file's contents (the session's Pledge; src/session/content.js): its copy, else a split document put back together, else the corpus's file. */
  async openContent(entry, options) {
    return openContentOf(this, entry, { corpusUrl: this.corpusUrl ?? null, signal: signalOf(options) });
  }

  /**
   * One statistic over [from, to) (the session's Pledge): the engine API's query set of that one statistic, its answer read back into the session's
   * reading, each value exact from its spelling; null when the series or the statistic is not one the engine listed.
   */
  async readStatistic(seriesName, statisticName, from, to, maxPoints, options) {
    const series = this.#timeSeries.find((candidate) => candidate.name === seriesName);
    const statistic = series?.statistics.find((candidate) => candidate.name === statisticName);
    if (!statistic) return null;
    const set = { fromUtc: new Date(from).toISOString(), toUtc: new Date(to).toISOString(), maxPoints: Math.min(MAX_SAMPLES_PER_SERIES, Math.max(1, Math.trunc(maxPoints))), queries: [{ statistic: statisticName }] };
    const answer = await this.api.queryTimeSeries(seriesName, set, options);
    const first = answer?.answers?.[0];
    if (!first) return null;
    return {
      series: seriesName,
      statistic,
      fromUtc: Date.parse(answer.fromUtc),
      toUtc: Date.parse(answer.toUtc),
      stepSeconds: durationSeconds(answer.step),
      view: first.view?.name ?? String(first.view ?? ''),
      points: (first.series?.[0]?.points ?? []).map((point) => ({ time: Date.parse(point.timeUtc), value: valueOfWire(point.value), final: point.final === true })),
    };
  }

  /**
   * (2026-12-01) The span a statistic's samples cover (the session's Pledge): the engine API's extent, as epoch milliseconds; null when the series or
   * the statistic is not one the engine listed, the engine refuses it, or nothing holds a sample.
   */
  async statisticExtent(seriesName, statisticName, options) {
    const series = this.#timeSeries.find((candidate) => candidate.name === seriesName);
    if (!series || (statisticName !== null && statisticName !== undefined && !series.statistics.some((candidate) => candidate.name === statisticName))) return null;
    let answer;
    try { answer = await this.api.timeSeriesExtent(seriesName, statisticName ?? null, options); }
    catch (e) { if (e instanceof RangeError) return null; throw e; }   // the route's 400, as the model's served session reads it
    const from = Date.parse(answer?.fromUtc ?? ''), to = Date.parse(answer?.toUtc ?? '');
    return Number.isFinite(from) && Number.isFinite(to) ? { from, to } : null;
  }
  /** (2026-12-23) An explorer setting beside the data: the engine API's `sideObject`. */
  async sideObject(name, options) { return (await this.api.sideObject?.(name, options)) ?? null; }

  /** (2026-12-23) One listing of the whole store: the engine API's `census`, null where the engine cannot list. */
  async census(options) { return (await this.api.census?.(options)) ?? null; }

  /** (2026-11-19) The store's saved statistic views, read through the tables interface (`ExplorerViews`, src/session/statistics.js `readStatisticViews`). */
  async statisticViews(options) { return readStatisticViews(this.tables, options); }

  async documentPath(docId, options) { return this.api.documentPath(docId, options); }
  async entryAtPath(path, options) { return entryOf(await this.api.entryAtPath(path, options)); }

  // ---- fields: the engine's paths read by the documented rules (src/session/fields.js) -----------------------------------------------------

  fields() { return this.catalog.list(this.stats?.maxLevel ?? null); }
  canonicalPath(path) { return this.catalog.canonical(path); }
  field(path) { return this.catalog.field(path, this.stats?.maxLevel ?? null); }
  isWordField(path) { return this.catalog.isWordField(path); }
  hasField(path) { return this.field(path) !== undefined; }

  /** Completes `fields()` with every path the engine lists, a page at a time. */
  async loadFields(options) {
    for (let n = 0; n < MAX_FIELD_PAGES && !this.catalog.complete; ++n) await this.#fieldPage({ limit: MAX_FIELD_PAGE, signal: signalOf(options) });
    return this.fields();
  }

  /** The text indexes the store keeps, from what it offers (`indexes()`, read at open by `over`). */
  keptTextIndexes() {
    const o = this.offered;
    return { wildcard: !!o?.wildcard, frequency: !!o?.frequency, phrase: !!o?.phrase };
  }

  async #fieldPage(options) {
    const page = await this.api.fields({ ...options, after: this.#fieldsAfter });
    this.catalog.add(page);
    this.#fieldsAfter = page.nextAfter ?? null;
    if (this.#fieldsAfter === null) this.catalog.complete = true;
  }

  async record(id, options) { return entryOf(await this.api.entry(id, options)); }

  async records(ids, options) {
    const list = [...(ids ?? [])].slice(0, MAX_RECORDS);
    const found = new Map((await this.api.entries(list, options)).map((r) => [r.id, r]));
    // An id asked as a number (a caller written before ids were strings) finds the record the engine names in decimal.
    return list.map((id) => entryOf(found.get(typeof id === 'number' ? String(id) : id) ?? null));
  }

  /**
   * As {@link Session#findIds}; `options.schemaType` keeps only the records of that type (its files and their pieces), as a query's type scope does.
   * @returns {Promise<import('./idsets.js').IdSet>}
   */
  async findIds(field, term, options) {
    return this.api.ids({ field: this.canonicalPath(field), term: String(term) }, { type: options?.schemaType ?? null, signal: signalOf(options) });
  }

  async countIds(field, term, options) { return (await this.findIds(field, term, options)).size; }

  /** A wildcard read answers its exact matches (the engine checks a term it stored truncated), so nothing is left `possible`. */
  async findLike(field, pattern, options) {
    return { ids: await this.api.ids({ field: this.canonicalPath(field), pattern }, { signal: signalOf(options) }), possible: new IdSet([]) };
  }

  async *enumerateTerms(field, prefix, options = {}) {
    const asked = { prefix: prefix ?? '', counts: true, after: options.after, max: options.max, stored: options.stored, signal: signalOf(options) };
    for await (const { term, count } of this.api.terms(this.canonicalPath(field), asked)) yield [term, count];
  }

  async expandStem(field, word, language, options) { return this.api.expandStem(this.canonicalPath(field), word, language, options); }

  async detectStemmingLanguages(field, options) { return (await this.api.detectStemmingLanguages?.(this.canonicalPath(field), options)) ?? null; }

  /** The wildcard index as stored (the `(wildcard)` row): the engine API's `corpusRotations`, each field marked by whether this session lists it. */
  async *enumerateRotations(fragment = '', options) {
    for await (const r of this.api.corpusRotations({ fragment: fragment ?? '' }, options)) {
      yield { field: r.field, listed: this.hasField(r.field), term: r.term, suffixStart: r.suffixStart, key: r.key };
    }
  }

  /** Every posting of a field's terms (the `[postings]` row): the engine API's `corpusTermPostings`, each term in its written form and as stored. */
  async *enumeratePostings(field, prefix = '', options) {
    const path = this.canonicalPath(field);
    const valueType = this.field(path)?.valueType ?? 'string';
    for await (const p of this.api.corpusTermPostings({ field: path, prefix: prefix ?? '' }, options)) {
      yield { term: decodeTermValue(valueType, p.term), stored: p.term, id: p.id, frequency: p.freq ?? null, positions: p.positions ?? null };
    }
  }

  /** Every id in scope, lazily: the engine's stream of them (`ids({ all })`), asked for when first read. */
  allIds(typeScope, options) {
    let inner = null;
    const open = () => (inner ??= this.api.ids({ all: true }, { type: typeScope?.schemaType ?? null, signal: signalOf(options) }));
    let resolved = null;
    return {
      get size() { return resolved?.size ?? null; },
      async page(after, max, pageOptions) { resolved = await open(); return resolved.page(after, max, pageOptions); },
      async *[Symbol.asyncIterator]() { resolved = await open(); yield* resolved; },
    };
  }
  /**
   * A query, answered by the engine (SPEC "Queries are evaluated by data access"): `query` is a parse (src/shared/query/parser.js), made §9's
   * request here (`requestOf`, its fields in their canonical spelling) with `options.scope`; a query's TEXT is refused (2026-11-06, James: what
   * reads data takes a structure; the display parses). Answers `{ tree, ranking, hits, count }` in the session's shape: `tree`
   * `{ node, hitCount, children }` per clause, `ranking` null or `{ terms: [{ node, weight, hitCount }], byRelevance, records, maxScore }`, `hits`
   * a QueryHits that asks the engine a page at a time. A failed parse is refused with its error and position.
   */
  async query(query, options = {}) {
    const signal = signalOf(options);
    const scope = options.scope ?? null;
    if (typeof query === 'string') throw new TypeError('a query\'s text is not taken where data is read: parse it first');
    const parsed = query;
    const request = this.#canonical(requestOf(parsed, scope, { stemming: options.stemming ?? null }));
    const first = await this.api.query(request, { limit: PAGE_HITS, signal });
    // A parse that ranks with nothing to score (its boolean query only exclusions) is sent with no `rank`, so the engine answers it unranked; the
    // query pane still says how it ranks, with no positive term, as the model's does (QueryTreeView.QueryRows). The order is the same either way.
    const nothingScored = parsed.ranked ? { terms: [], byRelevance: !!this.ranksByRelevance, records: this.offered?.records ?? null, maxScore: 0 } : null;
    return {
      tree: first.tree ? sessionTree(first.tree, 0) : null,
      ranking: first.ranking ? {
        terms: first.ranking.terms.map((t) => ({ node: t.clause, weight: t.weight, hitCount: t.count, stemmed: !!t.stemmed })),
        byRelevance: first.ranking.byRelevance, records: first.ranking.records, maxScore: first.ranking.maxScore,
      } : nothingScored,
      hits: new QueryHits(this.api, request, first),
      count: first.count,
      stems: first.stems ?? [],
      chosen: first.chosen ?? null,   // (2026-11-03) what `auto` picked, which the query pane's title says
    };
  }

  // The request with every clause's field in its canonical spelling (the explorer's rule; src/session/fields.js), a field it does not know kept as
  // written (the engine's unknown-field rule then reads it).
  #canonical(request) {
    const fix = (node, depth) => {
      if (!node || depth > MAX_CLAUSE_DEPTH) return node;
      if (node.type === 'and' || node.type === 'or') return { ...node, children: node.children.map((c) => fix(c, depth + 1)) };
      if (node.type === 'not') return { ...node, child: fix(node.child, depth + 1) };
      return node.field && this.hasField(node.field) ? { ...node, field: this.canonicalPath(node.field) } : node;
    };
    const field = request.scope.field && this.hasField(request.scope.field) ? this.canonicalPath(request.scope.field) : request.scope.field;
    return { ...request, rank: request.rank.map((t) => fix(t, 0)), filter: fix(request.filter, 0), scope: { ...request.scope, field } };
  }

  async first(options) { return this.api.first(options); }
  async last(options) { return this.api.last(options); }
  async next(id, options) { return this.api.next(id, options); }
  async previous(id, options) { return this.api.previous(id, options); }
  async seek(target, options) { return this.api.seek(target, options); }
  async window(id, options) { return this.api.window(id, options); }
  async outline(options) { return this.api.outline(options); }
  async sectionOf(id, options) { return this.api.sectionOf(id, options); }
  async documentIds(options) { return this.api.documentIds(options); }
  async childrenOf(id, options) { return this.api.childrenOf(id, options); }
  async position(id, options) { return this.api.position(id, options); }
  async placeAt(ordinal, options) { return this.api.placeAt(ordinal, options); }

  close() { this.api.close(); }
}

// The engine's tree in the session's shape: each clause's node rebuilt with its children's nodes under it.
function sessionTree(t, depth) {
  const children = depth < MAX_CLAUSE_DEPTH ? (t.children ?? []).map((c) => sessionTree(c, depth + 1)) : [];
  const kids = children.map((c) => c.node);
  const clause = t.clause ?? {};
  const node = clause.type === 'and' || clause.type === 'or' ? { ...clause, children: kids } : clause.type === 'not' ? { ...clause, child: kids[0] ?? null } : clause;
  const tree = { node, hitCount: t.count, children };
  if (t.stems) { tree.stems = t.stems; tree.stemmed = !!t.stemmed; }
  return tree;
}

/** Object URLs a mapping keeps for files (each a Blob the engine handed out: a folder's own files, or one file's bytes). */
const BLOB_OBJECT_URLS = 64;
/** The most bytes a file shown over HTTP is held as a whole (larger ones are streamed); the store reader's HTTP_FILE_BYTES. */
const HTTP_FILE_BYTES = 16 * 1024 * 1024;
/** Bytes a file stream asks the engine for at a time. */
const BLOB_STREAM_PULL = 256 * 1024;

/** The most time series a session lists: a store's series are a handful (one per process kind that records), and a listing past this is not one a screen shows. */
const MAX_TIME_SERIES = 1000;

/**
 * The engine's time series in the session's shape (src/session/session.js `timeSeries`): each `{ name, samplePeriod, chunkSpan, statistics }`,
 * durations in whole seconds, each statistic `{ name, title, units, description, type, precision, profile }`; a declaration the engine no longer
 * holds (dropped since the listing) or cannot read is left out, as the model's listing leaves out what it cannot open.
 */
async function timeSeriesOf(api, signal) {
  const listed = (await api.timeSeriesNames?.({ signal }))?.timeSeries ?? [];
  const found = [];
  for (const name of listed.slice(0, MAX_TIME_SERIES)) {
    const declared = await api.timeSeriesDeclaration(name, { signal });
    if (!declared) continue;
    try {
      found.push({
        name: declared.name ?? name,
        samplePeriod: durationSeconds(declared.samplePeriod),
        chunkSpan: declared.chunkSpan ? durationSeconds(declared.chunkSpan) : null,
        statistics: (declared.statistics ?? []).map((statistic) => ({
          name: String(statistic.name), title: statistic.title ?? null, units: statistic.units ?? null, description: statistic.description ?? null,
          type: String(statistic.type ?? 'raw'), precision: statistic.precision ?? null, profile: statistic.profile ?? null,
        })),
      });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;   // a duration this reader cannot read: the series is left out
    }
  }
  return found;
}
