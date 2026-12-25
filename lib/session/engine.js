/**
 * <pitch>
 * THE ENGINE API: what the mapping (src/session/mapping.js) asks an engine, in the shape the server's engine API answers
 * (../AtomicFileDatabaseServer/WIRE_CONTRACT.md and the corpus routes, CorpusBrowseRoutes.cs), so the one mapping sits over the engine translated
 * to JavaScript in the browser and, to come, over the server's engine over HTTP, and a feature an engine gains is mapped once (SPEC "The engine
 * API inside the store session").
 * </pitch>
 * <pledge>
 * Implemented by shape (nothing tests `instanceof Engine`): by the in-browser engine's edge (src/store/engine.js `BrowserEngine`, over
 * `StoreSession`) and (2026-11-21) by the server's engine over HTTP (src/server/engine.js `HttpEngine`, every member a route answers today; the rest
 * throw, naming the route to come). Each member is one of the server's corpus routes, with the
 * route's arguments and its answer's shape, or an ADDITION the session needs that no route answers yet — named so below, with the route it adds.
 * What the session needs and this lacks is added HERE, to every engine and to the server's routes, never worked out in the mapping.
 * IDS are strings here too (SPEC "Ids are strings"): a record id in decimal, no sign, no leading zeros. A member taking an id also takes a whole
 * number from 0 (callers written before ids were strings); anything else names no record. An id-valued member of a stored record is an id or null
 * (a source root's `parentFolderId`, the engine's −1). A set of ids is an `IdSet` (src/session/idsets.js); a query answers a page of hits.
 * RECORDS come back as the route sends them, `{ id, path, entry }` (corpus/entry/{id}; POST corpus/entries for many): `entry` is the record AS
 * STORED, in the wire's casing (camelCase: `parentFolderId`, `fileName`, `level` counting up from the leaf, `json`, `headings`, …). Beside it, the
 * facts about the record that take reads or follow the engine's own rules, which a reader cannot work out from the record alone (additions the
 * route now sends, 2026-11-21, piece 2: the server's RecordFacts): `kind` ('folder' | 'file' | 'heading' | 'body'), `level` (as stored, counted up from the bottom: SPEC "Levels count up from the bottom"), `depth` (a heading's nesting depth), `address` (a piece's display
 * address), `documentId` (the file a piece belongs to; a file's own id) and `pre` (preformatted: shown as a block, never reflowed). `path` is the file's or folder's path relative to the source root, '/' separators, and
 * null for a piece (the route's `relativePath`; its `path` is the whole FsPath, kept as it was).
 * FACTS READ AT OPEN (2026-11-21, piece 2) have a route too: `name`, `sourceRoot`, `hasBlobs`, `outlineBackward` and `stats` (its walk counts `documents`,
 * `pieces`, `headings`, `maxLevel`) are GET corpus/info's, counted from the index; `types` and `stats.records` corpus/indexes'.
 * WHO DOES WHAT (2026-11-02; SPEC "Who does what"): this answers data, what the store offers, and the work that needs index lookups or computing
 * over the corpus (the walk, the outline, addresses, nesting depths); a DOCUMENTED rule is the explorer's and is never asked here — a field's
 * kind, its value type, its canonical casing, a term's written form (src/session/fields.js).
 * WHAT THE STORE OFFERS: `indexes()` (corpus/indexes), read once at open, `{ frequency, phrase, wildcard, records, nearWildcards,
 * structuralPatterns, types }`, `types` each record type with its record count.
 * TERMS AND IDS take their routes' arguments and answer their shapes: `fields` (corpus/fields, a page of paths), `terms` (corpus/terms),
 * `ids` (corpus/ids: a term, a wildcard, every id; `type` scopes it), `postings` (corpus/postings), `children` (corpus/children); a phrase, a
 * proximity and corpus/weights cross inside the query. A field arrives in its canonical spelling and a term in its written form; `Level` and
 * `Headings.N` are the stored levels, counted up from the bottom (`terms(…, {stored})` gives a term's stored spelling).
 * A wildcard answers its EXACT matches: a record whose term the index stored truncated is checked here, as the server's route checks it.
 * THE QUERY (2026-11-03; docs/QUERY_LANGUAGE.md §9): `query(request, { after, limit })` (corpus/query) takes `{ rank, filter, top, scope }` and
 * answers `{ tree, ranking, count, hits, next }`, a page of hits after a cursor, in bounded memory; a phrase, a proximity and a relevance weight
 * cross inside it.
 * A QUERY ACROSS CORPORA (2026-11-12; docs/QUERY_LANGUAGE.md §11): `statistics(request)` (corpus/statistics) answers `{ records, terms, lengths }`, what
 * the request's relevance scores divide by in this corpus, or null for a request that is not ranked; a request carrying `statistics` (several corpora's
 * summed) is scored by them, so the corpora's scores merge.
 * TIME SERIES (2026-11-19) in the routes' shapes (WIRE_CONTRACT.md section 8): `timeSeriesNames`, `timeSeriesDeclaration` and `queryTimeSeries`, the
 * numbers of a point's value carried as their spelling (exact, or a served double's, below); and (2026-12-01) `timeSeriesExtent`, the span a statistic's samples cover.
 * FILES (2026-11-19) in the route's shapes (CorpusFileRoutes): `fileHead` and `fileGet`, and `fileSource` (where an element loads a file without the
 * engine reading it); the session's blob members and a file's contents (`openContent`, src/session/content.js) are the mapping's, made of these.
 * TABLES (2026-11-19) in the table routes' shapes (WIRE_CONTRACT.md section 2): `tableNames`, `describeTable`, `tableIndexes`, `tableTerms`,
 * `tableTermRecords`, `tableFind`, `tableGet`, `tableCount`, `tableRotations`, `tableTermPostings`; the session's tables interface (src/session/tables.js)
 * is made of them, and the saved statistic views are read through it.
 * SPHERES (2026-11-19) in the sphere routes' shapes: `sphereNames`, `describeSphere`, `sphereIndexes`, `sphereTerms`, `sphereTermHits`, `sphereHits`,
 * `sphereGet`, read by the tables interface as its spheres.
 * THE STORE'S OWN DESCRIPTION (2026-11-19) in `GET schemas` and `GET trees`' shapes: `schemas` (every registered type with each field as `describeTable`
 * describes one) and `trees` (every stored tree: `tree`, `holds`, `type`, `number`), what the tables interface's `(schemas)` and `(trees)` rows are made of.
 * A log table's relevance figures (2026-11-20) in /relevance's shape: `tableRelevance`, which a ranked log search asks a window at a time.
 * THE CORPUS'S TEXT INDEXES AS TABLES (2026-11-20) in `GET corpus/rotations` and `GET corpus/termPostings`' shapes: `corpusRotations` (`{ field, term,
 * suffixStart, key }`, the field and the term as stored) and `corpusTermPostings` (`{ term, id, freq, positions }`, the term as stored, from a stored
 * prefix), what the Tables view's `(wildcard)` and `[postings]` rows are made of.
 * STORED ENTRIES (2026-11-20) in `GET stored/range`'s shape (WIRE_CONTRACT.md section 10): `storedRange({ tree, after, limit })` answers `{ entries: [{ key,
 * value }], next }`, a page of one stored tree's entries (a segment `trees` lists) with every layer merged, in key order after a key, each key and value in
 * the engine's own JSON form; an engine that cannot read a tree refuses it. Nothing in the explorer reads it yet (SPEC "How much the caller does", level 4).
 * THE STORE'S OWN DESCRIPTION (2026-12-23; the Database info page): `location` (fixed at open: a URL, or a local folder's name), `sideObject(name)` (GET
 * side/explorer/{name}: an explorer setting beside the data, `about.json` the store's title and description) and `census()` (one listing of the whole
 * store; no route yet, so the server's engine answers null).
 * STILL IN THE SESSION'S SHAPE (2026-10-30; SPEC "Where it stands"): `tables` (the engine's own objects, for the engine members a table's records carry).
 * CANCELLATION as the session's: every async member takes an options object LAST that may carry `signal`.
 * </pledge>
 * <plan>
 * This module holds only the contract: the typedefs and `Engine`, whose required members throw "not implemented" so a missing one is loud.
 * </plan>
 * <priority>
 * 1. The server's shape over the in-browser engine's convenience: where the two could differ, this answers as the route does, and the in-browser
 *    engine converts at its edge. (private)
 * </priority>
 */

/**
 * A stored corpus record (FsEntry) as the wire carries it: camelCase, ids as strings. Absent members are absent or null.
 * @typedef {object} StoredEntry
 * @property {string|null} parentFolderId  a piece's FILE; a file's or folder's folder; null for a source root
 * @property {string} fileName
 * @property {string} extension
 * @property {boolean} isFolder
 * @property {string|null} schemaType
 * @property {number|null} size
 * @property {string|null} createdUtc
 * @property {string|null} lastModifiedUtc  ISO 8601
 * @property {number|null} level         AS STORED: counts up from the leaf; DOCUMENT_LEVEL a file
 * @property {string|null} sectionId     the heading this record sits directly under (a part file: the heading the previous part left open)
 * @property {string|null} tumbler       the stored reading-order key
 * @property {string|null} text          a piece's own text
 * @property {string|null} preview       a piece's text as the model previews it, where `text` is absent
 * @property {string|null} reference
 * @property {string|null} anchor
 * @property {Record<string, string[]>|null} json      the fence bag / Json map, verbatim (keys are dot paths); `hidden`, `popup` and `toc` among them
 * @property {Record<string, string[]>|null} headings
 * @property {string[]|null} links
 * @property {string[]|null} styles
 * @property {string|null} blob          the PATH, in the database's file system, of the copy of a FILE's own bytes (FsEntry.Blob)
 */

/**
 * One record as the engine API answers it: the route's `{ id, path, entry }` and the facts beside it (the Pledge above).
 * @typedef {object} EngineRecord
 * @property {string} id
 * @property {string|null} path              a file's or folder's path relative to the source root, '/' separators; null for a piece
 * @property {StoredEntry} entry
 * @property {'folder'|'file'|'heading'|'body'} kind
 * @property {number} level                  as stored, counted up from the bottom: 0 body, 1.. a heading (1 the innermost), DOCUMENT_LEVEL a file or a folder
 * @property {number} [depth]                (2026-11-19) a heading's nesting depth in its document, 1 its outermost (what an indent and an address count); 0 otherwise
 * @property {string|null} address           a piece's display address (`1.2.1`); null for a file, a folder, or a chain that does not resolve
 * @property {string|null} documentId        the file a piece belongs to; a file's own id; null for a folder
 * @property {boolean} pre                   preformatted
 */

/**
 * The engine API (the Pledge above). Implementations satisfy it by shape; every required member here throws "not implemented".
 */
export class Engine {
  // ---- facts read at open (a server engine: GET corpus/info and corpus/indexes) ----------------------------------------------------------
  /** @type {string} */ name = '';
  /** @type {'store'} */ backend = 'store';
  /** @type {{name: string, count: number|null}[]} */ types = [];
  /** @type {{records: number|null, documents: number|null, pieces: number|null, headings: number|null, maxLevel: number|null}} */
  stats = { records: null, documents: null, pieces: null, headings: null, maxLevel: null };
  /** @type {{requests: number, bytes: number, hits: number, misses: number}} */ io = { requests: 0, bytes: 0, hits: 0, misses: 0 };
  /** @type {string|null} */ sourceRoot = null;
  /** @type {string} (2026-12-23) where the store was opened from: a URL, or a local folder's name (never its path) */ location = '';
  /** @type {string|null} */ corpusUrl = null;
  /** @type {boolean} */ hasBlobs = false;
  /** @type {boolean} */ ranksByRelevance = false;
  /** @type {boolean} */ outlineBackward = false;

  // ---- records and structure ------------------------------------------------------------------------------------------------------------

  /**
   * One record (GET corpus/entry/{id}, with the facts beside it).
   * @param {string} id @param {{signal?: AbortSignal}} [options] @returns {Promise<EngineRecord|null>} null when there is no such record
   */
  async entry(id, options) { throw notImplemented('entry'); }

  /**
   * Several records (POST corpus/entries): those that exist, each once, in `ids`' order (the route's order is unspecified; a reader matches by id).
   * @param {string[]} ids  at most 10,000 @param {{signal?: AbortSignal}} [options] @returns {Promise<EngineRecord[]>}
   */
  async entries(ids, options) { throw notImplemented('entries'); }

  /** The file or folder record at a path relative to the source root (an addition: corpus/path). @returns {Promise<EngineRecord|null>} */
  async entryAtPath(path, options) { return null; }

  /** A document's path relative to the source root; a piece answers its file's (an addition, beside corpus/entry's `path`). @returns {Promise<string|null>} */
  async documentPath(id, options) { throw notImplemented('documentPath'); }

  /** The record's SectionId (an addition: the record's `entry.sectionId`, without the record). @returns {Promise<string|null>} */
  async sectionOf(id, options) { throw notImplemented('sectionOf'); }

  /** The records whose SectionId is `id` (an addition: corpus/section/{id}). @returns {Promise<import('./idsets.js').IdSet>} */
  async childrenOf(id, options) { throw notImplemented('childrenOf'); }

  /** The documents' file ids in reading order (an addition: corpus/documents). @returns {Promise<string[]>} */
  async documentIds(options) { throw notImplemented('documentIds'); }

  /** Headings in reading order, a page at a time (an addition: corpus/outline); the session's `outline` (src/session/session.js). */
  async outline(options) { throw notImplemented('outline'); }

  // ---- the reading-order walk (an addition: corpus/walk); each the session's member of the same name ---------------------------------------
  async first(options) { throw notImplemented('first'); }
  async last(options) { throw notImplemented('last'); }
  async next(id, options) { throw notImplemented('next'); }
  async previous(id, options) { throw notImplemented('previous'); }
  async seek(target, options) { throw notImplemented('seek'); }
  async window(id, options) { throw notImplemented('window'); }
  async position(id, options) { throw notImplemented('position'); }
  async placeAt(ordinal, options) { return null; }

  // ---- what the store offers, fields, terms and ids (the routes' shapes; the Pledge above) -----------------------------------------------

  /**
   * What the store offers (corpus/indexes), read once at open.
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ frequency: boolean, phrase: boolean, wildcard: boolean, records: number, nearWildcards: boolean, structuralPatterns: boolean, types: {name: string, count: number|null}[] }>}
   */
  async indexes(options) { throw notImplemented('indexes'); }

  /**
   * A page of the indexed paths (corpus/fields): the fixed paths, then the discovered ones; `after` is the previous page's last path.
   * @param {{ type?: string|null, limit?: number, after?: string|null, signal?: AbortSignal }} [options]
   * @returns {Promise<{ paths: string[], nextAfter: string|null, truncated: boolean, scanned: number }>}
   */
  async fields(options) { throw notImplemented('fields'); }

  /**
   * A field's terms in the index's order (corpus/terms): `{ term, count }` with `counts`, `{ term }` without; `type` scopes the counts.
   * @param {string} field @param {{ prefix?: string, type?: string|null, counts?: boolean, after?: string, max?: number, stored?: boolean, signal?: AbortSignal }} [options]
   * @returns {AsyncGenerator<{ term: string, count?: number }>}
   */
  // eslint-disable-next-line require-yield
  async *terms(field, options) { throw notImplemented('terms'); }

  /**
   * The ids a read names (corpus/ids): a term's or a wildcard pattern's (exact) as an `IdSet`, every id as a lazy id stream; `type` scopes them.
   * @param {{ field?: string, term?: string, pattern?: object|string, all?: boolean }} read @param {{ type?: string|null, signal?: AbortSignal }} [options]
   */
  async ids(read, options) { throw notImplemented('ids'); }

  /** Each record holding a term (corpus/postings): `{ id, freq }`, `freq` where the store keeps frequencies. @returns {AsyncGenerator<{ id: string, freq?: number }>} */
  // eslint-disable-next-line require-yield
  async *postings(field, term, options) { throw notImplemented('postings'); }

  /** The ids whose parent is `parentId` (corpus/children). @returns {Promise<import('./idsets.js').IdSet>} */
  async children(parentId, options) { throw notImplemented('children'); }

  /**
   * A word's FORMS (GET corpus/stems?field=&word=&language=; 2026-11-02, stemming): the words `field` holds with `word`'s stem in `language`,
   * `{ stem, words, complete }` (src/session/query/stems.js's Pledge, RecordCollection.ExpandStemAsync). A language whose plan reads fragments on an
   * engine without the wildcard index is refused (the route's 409) with an error whose `code` is STEM_NEEDS_WILDCARD_INDEX; a language that names no
   * stemmer, or a word of several words, is a RangeError (the route's 400).
   * @param {string} field @param {string} word @param {string} language @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ stem: string, words: string[], complete: boolean }>}
   */
  async expandStem(field, word, language, options) { throw notImplemented('expandStem'); }

  /**
   * A query (POST corpus/query; docs/QUERY_LANGUAGE.md §9): a page of hits after `after`, with every clause's count, the ranking's facts and, where
   * the request names a stemming language, every expansion its bare words were searched by (`stems`).
   * @param {{ rank: object[], filter: object|null, top: number|null, scope: { field: string|null, type: string|null }, stemming?: string|null }} request
   * @param {{ after?: { id: string, position?: number, score?: number }|null, limit?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ tree: object|null, ranking: object|null, count: number, hits: { id: string, score?: number }[], next: object|null, stems: object[], chosen: string|null }>}  (chosen: what `auto` picked, 2026-11-03)
   */
  async query(request, options) { throw notImplemented('query'); }

  /**
   * (2026-11-12) What a ranked request's relevance scores divide by here (POST corpus/statistics; docs/QUERY_LANGUAGE.md §11): `{ records, terms:
   * [{ clause, holders, fields: [{ field, holders }] }], lengths: [{ field, total, counted }] }`, to be summed with other corpora's and sent back as
   * the request's `statistics`; null for a request that is not ranked, or an engine that cannot weigh.
   * @param {{ rank: object[], filter: object|null, top: number|null, scope: { field: string|null, type: string|null }, stemming?: string|null }} request
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ records: number, terms: object[], lengths: object[] }|null>}
   */
  async statistics(request, options) { throw notImplemented('statistics'); }

  /**
   * The language(s) a field's words are written in (GET corpus/languages?field=; 2026-11-03, `auto` stemming): `{ languages, guessed, reads }`,
   * src/session/query/stems.js's Pledge and src/shared/detect.js's (RecordCollection.DetectStemmingLanguagesAsync); worked out once per field and
   * kept. An engine that cannot tell (a server that predates the route) answers null, and a query then searches words exactly.
   * @param {string} field @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ languages: string[], guessed: boolean, reads: number }|null>}
   */
  async detectStemmingLanguages(field, options) { return null; }

  // ---- time series (2026-11-19; the routes' shapes, WIRE_CONTRACT.md section 8) --------------------------------------------------------------

  /**
   * The database's time series (GET ts): `{ timeSeries: [name, …] }`, in registration order; none from an engine that reads none.
   * @param {{signal?: AbortSignal}} [options] @returns {Promise<{ timeSeries: string[] }>}
   */
  async timeSeriesNames(options) { return { timeSeries: [] }; }

  /**
   * One series' declaration (GET ts/{series}): `{ name, samplePeriod, chunkSpan, statistics: [{ name, title, description, units, type, precision,
   * profile, views }] }`, durations ISO 8601, each statistic's `views` the `{ name, temporal, spatial, order }` it may be read under; null where the
   * route answers 404 (no such series). An engine may leave out what the session never reads (the route's `summaries`, `missingSamples`, the
   * expected range) and list only the views it reads.
   * @param {string} name @param {{signal?: AbortSignal}} [options] @returns {Promise<object|null>}
   */
  async timeSeriesDeclaration(name, options) { return null; }

  /**
   * A query set over one series (POST ts/{series}/query): `set` is `{ fromUtc, toUtc, maxPoints, queries: [{ statistic }] }` (times ISO 8601), the
   * answer `{ fromUtc, toUtc, step, answers: [{ statistic, view, series: [{ group, points: [{ timeUtc, value, final }] }] }] }`, `step` an ISO 8601
   * duration and each point's `value` as the route spells it, its NUMBERS AS THEIR SPELLING in a string (`123000E-5`; src/session/statistics.js
   * `valueOfWire` reads it), since a JS number would lose digits: the in-browser engine's the exact decimal, the server's (2026-12-09, its query route
   * answering doubles) the double nearest it, as written; null where the route answers 404. A query naming no statistic of the series is a
   * RangeError (the route's 400). The route's other query members (a source or its patterns, `grouping`, `view`, `perSecond`, a `step`) are the
   * server's; an engine that does not offer one refuses it with a RangeError rather than answer something else.
   * @param {string} name @param {object} set @param {{signal?: AbortSignal}} [options] @returns {Promise<object|null>}
   */
  async queryTimeSeries(name, set, options) { return null; }

  /**
   * (2026-12-01) The span a statistic's samples cover (GET ts/{series}/extent?statistic=): `{ fromUtc, toUtc }`, ISO 8601, the earliest slot's start and
   * the latest slot's end holding a sample, both null when none is held; every statistic's when `statistic` is null. Null where the route answers 404 (no
   * such series, or a server older than the route); a statistic the series does not declare is a RangeError (the route's 400).
   * @param {string} name @param {string|null} statistic @param {{signal?: AbortSignal}} [options] @returns {Promise<object|null>}
   */
  async timeSeriesExtent(name, statistic, options) { return null; }

  // ---- files (2026-11-19; the route's shapes, GET/HEAD files/{path}, CorpusFileRoutes) -------------------------------------------------------

  /**
   * A file of the database's file system (HEAD files/{path}): `{ path, length, contentType, etag, lastModified }` (the route's Content-Length,
   * Content-Type, ETag and Last-Modified; `lastModified` ISO 8601), or null where the route answers 404. `path` is a record's `blob` as stored.
   * @param {string} path @param {{signal?: AbortSignal}} [options] @returns {Promise<object|null>}
   */
  async fileHead(path, options) { return null; }

  /**
   * A window of a file's bytes (GET files/{path} with one `Range: bytes=` window): `{ bytes, total }`, `bytes` [offset, offset + length) clamped to the
   * file (none past its end, the route's 416), `total` its length; the whole file without a length; null where the route answers 404.
   * @param {string} path @param {{offset?: number, length?: number, signal?: AbortSignal}} [options] @returns {Promise<{ bytes: Uint8Array, total: number }|null>}
   */
  async fileGet(path, options) { return null; }

  /**
   * Where an element can load a file's bytes WITHOUT the engine reading them (an addition, beside the route): `{ url }`, a URL whose server answers
   * ranges (the route itself); `{ blob }`, a Blob typed with the file's safe media type, made of the files of a folder the browser holds (nothing read
   * until it is read); or null, when the bytes come only through `fileGet`.
   * @param {string} path @param {{signal?: AbortSignal}} [options] @returns {Promise<{ url: string }|{ blob: Blob }|null>}
   */
  async fileSource(path, options) { return null; }

  // ---- tables (2026-11-19; the table routes' shapes, WIRE_CONTRACT.md section 2: `GET tables`, then each `POST t/{table}/…`) ---------------------
  // A record is the route's JSON (its declared fields, an open table's undeclared properties after them), an id a string. Names are the stored ones.

  /**
   * The tables (GET tables): `{ tables: [{ name, fieldCount, sphere }], note }`, every customer-defined table by name; none from an engine that holds none.
   * `note` (2026-11-21, piece 2) is the discovery note, the registered types whose stored schema cannot be read with the reason, or null.
   */
  async tableNames(options) { return { tables: [], note: null }; }

  /**
   * A table's stored schema (/describe): `{ fields: [{ name, type, indexed, unique, nullable, text, autodetect, any, importance, shape, element }], open,
   * timestamp, frequency, immutable, sphere, identifierSpace, relevance, wildcard, phrase }`, or null for no such table (the route's 404).
   */
  async describeTable(name, options) { return null; }

  /** The paths a table's index holds terms under (/indexes): `{ paths }`, in its order, at most 10,000; null for no such table. */
  async tableIndexes(name, options) { return null; }

  /** One path's terms from a stored prefix on (/terms): `{ term, count }` in the index's order, at most `limit`. */
  // eslint-disable-next-line require-yield
  async *tableTerms(name, read, options) {}

  /** The records one stored term names (/termRecords): `{ id, record }`, a record the term names but the table no longer holds left out. */
  // eslint-disable-next-line require-yield
  async *tableTermRecords(name, read, options) {}

  /**
   * A table's records (/find with ids): `{ id, record }`, after `skip`, at most `limit`, in the store's order; `condition` (WIRE_CONTRACT.md section 5) narrows
   * them, absent for every record. An engine that cannot evaluate a condition refuses it with a RangeError rather than answer another.
   */
  // eslint-disable-next-line require-yield
  async *tableFind(name, request, options) {}

  /** One record by its engine id (/get), or null. */
  async tableGet(name, id, options) { return null; }

  /** How many records a condition matches (/count): `{ count }`, every record without one. */
  async tableCount(name, request, options) { return { count: 0 }; }

  /**
   * (2026-11-20) Each record's relevance weight for one ranking test (/relevance, `{ test, ids }`): `{ weights: { "<id>": weight } }`, BM25 for a test of
   * one word on words and one occurrence at the test's own document frequency otherwise, whatever indexes the table keeps; `{ weights: null }` where the
   * engine cannot weigh. The ids all match the test; at most 100,000.
   */
  async tableRelevance(name, request, options) { return { weights: null }; }

  /** The table's wildcard index as stored (/rotations): `{ path, term, suffixStart, key }` from a stored fragment on; none where it keeps no wildcard index. */
  // eslint-disable-next-line require-yield
  async *tableRotations(name, request, options) {}

  /** Every posting of one path's terms from a stored prefix on (/termPostings): `{ term, id, freq, positions }`, the last two where the table keeps them. */
  // eslint-disable-next-line require-yield
  async *tableTermPostings(name, request, options) {}

  // ---- spheres (2026-11-19; the sphere routes' shapes: `GET spheres`, then each `POST s/{sphere}/…`) ------------------------------------------------

  /** The spheres (GET spheres): `{ spheres: [{ name, fieldCount, records }] }`, by name; none from an engine that holds none. */
  async sphereNames(options) { return { spheres: [] }; }

  /** A sphere's declared paths (/describe): `{ fields }`, each as a table's /describe describes a field; null for no such sphere. */
  async describeSphere(name, options) { return null; }

  /** The paths a sphere's index holds terms under (/indexes): `{ paths }`; null for no such sphere. */
  async sphereIndexes(name, options) { return null; }

  /** One path's terms from a stored prefix on (/terms): `{ term, count }`, each counted across every member, at most `limit`. */
  // eslint-disable-next-line require-yield
  async *sphereTerms(name, read, options) {}

  /** The hits one stored term names (/termHits): `{ type, id }`. */
  // eslint-disable-next-line require-yield
  async *sphereTermHits(name, read, options) {}

  /** Every member's records (/hits): `{ type, id }` in identifier order, after `skip`, at most `limit`. */
  // eslint-disable-next-line require-yield
  async *sphereHits(name, request, options) {}

  /** One hit (/get): `{ type, record }`, its record as its member table's routes spell it, or null. */
  async sphereGet(name, id, options) { return null; }

  // ---- the store's own description (2026-11-19): GET schemas and GET trees ----------------------------------------------------------------

  /** `{ types: [{ type, fields }] }`: every registered type the store can describe, in register order, each field as `describeTable` describes one. */
  async schemas(options) { return { types: [] }; }

  /** `{ trees: [{ tree, holds, type, number }] }`: every tree the store holds, its type null for the store-wide type map. */
  async trees(options) { return { trees: [] }; }

  // ---- stored entries (2026-11-20): GET stored/range ------------------------------------------------------------------------------------------

  /**
   * A page of one stored tree's entries, every layer merged (stored/range, `{ tree, after, limit }`): `{ entries: [{ key, value }], next }` in key order
   * after `after` (a key's JSON text), each key and value in the engine's own JSON form, `next` the last key when more follow, else null.
   */
  async storedRange(request, options) { throw new Error('storedRange is not implemented by this engine'); }

  // ---- the corpus's text indexes as tables (2026-11-20): GET corpus/rotations and GET corpus/termPostings -------------------------------------

  /**
   * The corpus's wildcard index as stored (corpus/rotations, `{ fragment, limit }`): `{ field, term, suffixStart, key }`, field by field and each field's
   * in key order, only those starting with the STORED fragment, at most `limit`; none from a corpus that keeps no wildcard index.
   */
  // eslint-disable-next-line require-yield
  async *corpusRotations(request, options) {}

  /**
   * Every posting of one field's terms (corpus/termPostings, `{ field, prefix, limit }`): `{ term, id, freq, positions }`, term by term from the STORED
   * prefix and each term's in id order, the term as stored, `freq` and `positions` only where the corpus keeps them, at most `limit`.
   */
  // eslint-disable-next-line require-yield
  async *corpusTermPostings(request, options) {}

  // ---- the store's own description for the Database info page (2026-12-23) ---------------------------------------------------------------------

  /**
   * An explorer SETTING kept beside the data (GET side/explorer/{name}, the server's side-object route; on a store's files `explorer/{name}`): its bytes,
   * or null when there is none or it is larger than `maxBytes` (default 1 MiB). `about.json` is the store's title and description (src/session/storefacts.js).
   * @param {string} name  one path segment @param {{ signal?: AbortSignal, maxBytes?: number }} [options] @returns {Promise<Uint8Array|null>}
   */
  async sideObject(name, options) { return null; }

  /**
   * One listing of the whole store (src/store/census.js's answer: its objects by area and kind, its oldest and newest write), or null where the engine
   * cannot list its store. An ADDITION no route answers yet: the server's engine answers null, as the console explorer's served session does.
   * @param {{ signal?: AbortSignal, onProgress?: (objects: number) => void }} [options] @returns {Promise<object|null>}
   */
  async census(options) { return null; }

  // ---- still in the session's shape (the Pledge above): the session's member of the same name ----------------------------------------------
  get tables() { return null; }

  close() {}
}

function notImplemented(name) { return new Error(`Engine.${name} is not implemented by this engine`); }
