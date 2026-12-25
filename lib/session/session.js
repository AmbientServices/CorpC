/**
 * <pitch>
 * THE SESSION: the one way the explorer's display reads a database. The shell and the panels ask it for records, sets of ids, terms, reading
 * order, the outline, tables, pictures and a file's contents, and never learn whether the answer came from files decoded in the browser or from a
 * server — so the display can be put over any database source, and any source behind the display
 * (SPEC "Three modes, two layers").
 * </pitch>
 * <pledge>
 * Implemented by shape (an implementation need not extend `Session`, so nothing tests `instanceof Session`). `openSession` hands out the
 * MAPPING (src/session/mapping.js `MappedSession`) over an engine that answers the ENGINE API (src/session/engine.js, the server's shape;
 * 2026-10-30): the in-browser engine's edge (src/store/engine.js) over `StoreSession` (src/store/session.js; client-centric and mixed-mode: a
 * store's own files decoded in the browser); to come, the server's engine over HTTP (server-centric, `ServerSession`). Every implementation
 * gives the same answers on the same data; where they could differ the store session answers as the model does and the others answer as it does.
 * NOTHING ABOVE THIS INTERFACE KNOWS WHICH IMPLEMENTATION IT HAS: no id arithmetic, no chunk paths, no page names, no stored keys, no backend's
 * own record, no test of where the files come from, no set algebra, no ranking.
 * IDS (SPEC "Ids are strings", 2026-10-30). An id is an opaque STRING: the engine's record id written in decimal (no sign, no leading zeros). The
 * display compares ids for equality and keys maps by them; it never parses, orders or computes with one. A member taking an id also takes a whole
 * number from 0 (callers written before ids were strings); anything else names no record. A set of ids is an `IdSet` (src/session/idsets.js):
 * its `size` and its ids, by `at`, `page`, `slice`, `toArray`. READING ORDER IS NOT ID ORDER — it is the tumbler walk (first/last/next/previous/
 * seek/window). A store synced in reading order happens to number its pieces in that order, which is exactly the assumption the display must
 * not make.
 * QUERIES are the session's (`query`): the display parses, the session evaluates and ranks and hands back counts and pages of hits — with the
 * bare words stemmed when the caller names a language (`stemming`, 2026-11-02; never for a stored query, which the caller asks unstemmed). The members
 * the evaluator reads below the session (postings, phrases, proximities, field lengths, the indexed record count) are an engine's, not the
 * display's: the mapping leaves them at the defaults below.
 * LEVELS count up from the bottom everywhere, as stored (SPEC "Levels count up from the bottom"): 0 body, 1 the innermost heading level, larger
 * levels larger units, DOCUMENT_LEVEL a file, in queries too (`Level` terms, `Headings.N` fields). A heading's nesting depth (`depth`, 1 its
 * document's outermost) is what an indent and an address count; a list of headings is in reading order, outermost (largest level) first.
 * ENTRIES carry every field of `Entry`; an absent value is null, never undefined.
 * CANCELLATION. Every async member takes an options object LAST that may carry `signal` (or is the AbortSignal itself); an aborted call rejects
 * with a DOMException named AbortError. A page fetch shared by several callers is aborted only when all of them have given up.
 * OPTIONAL MEMBERS (blobs, ranking, phrases, the kept text indexes, tables, `placeAt`, `entryAtPath`, and since 2026-12-23 `sideObject` and `census`) have the defaults below (false, null,
 * empty); the display tests for a feature before relying on it.
 * Opening: `openSession(url, options)` opens the store whose `<url>database.json.gz` exists, and refuses (`NOT_A_STORE`) a folder holding
 * none; a local folder (`options.source`) likewise (SPEC "Choosing a backend").
 * </pledge>
 * <plan>
 * This module holds only the contract: the typedefs, `Session` (whose required members throw "not implemented" so a missing override is loud,
 * and whose optional ones hold the defaults), and `openSession`, which loads an implementation on demand. It lives in src/session/, served at
 * `/session/` beside `/wfdbx/`, `/shared/` and `/store/*.js` (the dev server, the exe's `web` verb, the build's `lib/session/`, the bundle).
 * </plan>
 * <pin>
 * The members and shapes listed in SPEC "The session interface" are the contract with every display built on it: a change to one is announced
 * there, in the same change.
 * </pin>
 * <priority>
 * 1. The same answer from every implementation over a faster implementation-specific shortcut: the display must never learn which it has. (public)
 * 2. Keeping the display ignorant of where data comes from over saving a call: a question the display needs answered becomes a member here. (private)
 * </priority>
 */

/** A file record's level (the model's FsEntry.DocumentLevel). */
export const DOCUMENT_LEVEL = 2147483647;
export const BODY_LEVEL = 0;

/**
 * One record, merged across layers, in the shape the panels read. Every backend fills every field it can; absent = null (never undefined).
 * @typedef {object} Entry
 * @property {string} id                 the record id
 * @property {'file'|'folder'|'heading'|'body'} kind
 * @property {number} level              as stored, counted up from the bottom (FsEntry.Level): 0 body, 1..n heading (1 the innermost), DOCUMENT_LEVEL file; folders DOCUMENT_LEVEL too
 * @property {number|null} storeLevel    the level as stored: the same as `level` since 2026-11-19 (kept for callers written before)
 * @property {number} [depth]             (2026-11-19) a heading's nesting depth in its document, 1 its outermost (what an indent and an address count); 0 otherwise
 * @property {string|null} tumbler       the STORED reading-order key: opaque on the store (ordinal order within one document; a file's is global)
 * @property {string|null} address       the display address (`1.2.1`) of a PIECE, derived from the section tree by the address rule (src/store/session.js addressOf) — null for a file, a folder, or an unresolvable chain
 * @property {string|null} sectionId     id of the heading this record sits DIRECTLY under; on a part FILE, the heading the previous part left open
 * @property {string|null} parentFolderId  a piece's FILE id; a file's folder id; null for a source root (the engine's -1)
 * @property {string|null} documentId    the file this piece belongs to (== parentFolderId for a piece); a file's own id; null for a folder
 * @property {string} fileName           (FsEntry.FileName) — a piece's is '' (its file's name is on documentId's record)
 * @property {string} extension
 * @property {string|null} path          a FILE's path relative to the corpus root, '/' separators; null on a piece
 * @property {string|null} schemaType    'Markdown', 'Folder', …
 * @property {number|null} size
 * @property {string|null} lastModifiedUtc  ISO 8601
 * @property {string} text               the piece's OWN plain text (FsEntry.Text, its links and styles in `links`/`styles`) — '' for a file
 * @property {string|null} reference     fdb `ref`, exact
 * @property {string|null} anchor        slug of `ref`
 * @property {boolean} hidden            fdb `hidden` or implied by popup — indexed, never displayed (the caller skips it; the walk does not)
 * @property {boolean} popup
 * @property {boolean} hiddenExplicit    the piece itself says `hidden` (fdb `hidden` / Json.hidden) — as opposed to hidden only because it is a popup
 * @property {'hidden'|'popup'|null} hiddenReason  why `hidden` is true: 'hidden' when explicit (whether or not it is also a popup), 'popup' when implied
 * @property {boolean} pre               preformatted: render as a block, never reflow (store: a laid-out table, its text holding both a newline and a `│`; verse, which has only lines, is not)
 * @property {string|null} toc           fdb `toc` contents label (navigation only)
 * @property {Record<string, string[]>|null} json   the fence bag / Json map, verbatim (keys are dot paths)
 * @property {Record<string, string[]>|null} headings  FsEntry.Headings (per-level words), as stored
 * @property {string[]|null} links       FsEntry.Links (store only)
 * @property {string[]|null} styles      FsEntry.Styles (store only)
 * @property {string|null} blob          FsEntry.Blob: the PATH, in the database's file system, of the copy of a FILE's own bytes (store only; null = no
 *                                        copy) — what the blob members below take
 * @property {object} raw                the stored record as the engine API carries it (src/session/engine.js `StoredEntry`: FsEntry in the wire's
 *                                        camelCase) — for the Tables view only
 */

/**
 * One indexed path.
 * @typedef {object} FieldInfo
 * @property {string} path      the query-language path (`SearchText`, `Headings.2`, `Json.groups`, `Level`, …) — what findIds/enumerateTerms take
 * @property {'word'|'value'} kind   word = tokens (lower-cased; query terms are tokenized, words ANDed); value = whole values, exact
 * @property {'string'|'integer'|'date'|'bool'} valueType   how a term is written back to a person (TermDisplay)
 * @property {string} type      the record type that declares it (`document`)
 * @property {number|null} terms  term count when the backend knows it cheaply, else null
 */

/**
 * A place in reading order.
 * @typedef {object} Placement
 * @property {string} id
 * @property {string} documentId  the file the piece belongs to
 * @property {string} tumbler    the stored ordering key (opaque; ordinal order within ONE document)
 */

/**
 * A lazy ascending id sequence. Never materialised by the backend beyond one page.
 * @typedef {object} IdStream
 * @property {() => AsyncIterator<string>} [Symbol.asyncIterator]
 * @property {(after: string|null, max: number, options?: {signal?: AbortSignal}) => Promise<string[]>} page  the ids after `after`, in the set's order, at most max
 * @property {number|null} size   the count when known cheaply, else null
 */

/**
 * The session interface (the Pledge above). The implementations satisfy it by shape without extending it, so never test `instanceof Session`;
 * one may extend it, and every required method here throws "not implemented" so a missing override is loud.
 */
export class Session {
  /** @type {string} corpus / store name (the store: its source root folder's leaf, as the explorer titles it) */ name = '';
  /** @type {'store'} */ backend = 'store';
  /** @type {{name: string, count: number|null}[]} record types the store holds (the corpus type is 'document') */ types = [];
  /** @type {{records: number|null, documents: number|null, pieces: number|null, headings: number|null, maxLevel: number|null}} */
  stats = { records: null, documents: null, pieces: null, headings: null, maxLevel: null };
  /** @type {{requests: number, bytes: number, hits: number, misses: number}} network accounting (the web's cost model) */
  io = { requests: 0, bytes: 0, hits: 0, misses: 0 };
  /**
   * The absolute folder the corpus was synced FROM — the store's source-root folder record (`ParentFolderId == -1`), whose FileName is the
   * base FsPath prefixes every path with (`C:\Corpora\SetL`, say). A store without blobs holds no copy of the corpus's pictures, so for it
   * this is where they are, and what the shell names when it asks for them. Null when unknown (a store that is not a file corpus).
   * @type {string|null}
   */
  sourceRoot = null;
  /**
   * (2026-12-23) Where the store was opened from, as the info page names it: its URL, or a local folder's NAME (the browser never gives a folder's path).
   * @type {string}
   */
  location = '';
  /**
   * Where the corpus's own files are served (`?corpus=`, the exe's and the dev server's `/corpus/`), as given at open: the fallback for pictures
   * and file contents. Null when this page has none.
   * @type {string|null}
   */
  corpusUrl = null;

  /**
   * A document's path relative to `sourceRoot` (FsPath minus the base), '/'-separated — what a picture target in it resolves against
   * (`Path.Combine(Path.GetDirectoryName(documentPath), target)`, src/web/core/assets.js).
   * @param {string} docId  a file id (a piece id answers its file's path)
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<string|null>} null for an unknown id
   */
  async documentPath(docId, options) { throw notImplemented('documentPath'); }

  // ---- files' copies: a file's OWN bytes, copied into the database's file system at sync (src/store/filesystem.js; SPEC "Pictures and file
  // contents") ----------------------------------------------------------------------------------------------------------------------------------
  // Every member takes the copy's PATH (an entry's `blob`). A backend without copies (a store whose sync copied no file bytes) answers false / null
  // throughout, and the shell then falls back to the corpus (`?corpus=`) for pictures and file contents.

  /** @type {boolean} whether the store holds files' copies at all (its file system's file table has a page) */
  hasBlobs = false;

  /**
   * The FILE (or folder) entry at a corpus path — FsPath run backwards from the source root (`FileName` ∩ `ParentFolderId` per segment).
   * Null when nothing is there, or the backend cannot say.
   * @param {string} path  relative to the corpus root, '/'-separated, not encoded @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<Entry|null>}
   */
  async entryAtPath(path, options) { return null; }

  /** @param {string} path @returns {Promise<{path, name, length, contentType, mediaType, contentEncoding, createdUtc, modifiedUtc, version, reference}|null>} the file's entry */
  async blob(path, options) { return null; }

  /** @param {string} path @returns {Promise<string|null>} a URL the browser can fetch the bytes from directly, when there is one (the server's file route; an object URL from a local folder) */
  async blobUrl(path, options) { return null; }

  /**
   * @param {string} path @returns {Promise<Blob|null>} the bytes typed with the file's media type (the caller owns any object URL made of it); rejects
   * with an error named 'TooLarge' when they would not fit the session's in-memory cap
   */
  async blobFile(path, options) { return null; }

  /**
   * Where a file's bytes are shown from — the session decides, so the display never asks where the files come from: `{url, retryAsFile}`, a
   * URL an element loads directly, ranges answered (`retryAsFile` is always false since the file system: kept for callers written before it);
   * `{file}`, the bytes as a Blob for an object URL the caller owns; or `{stream: {length, contentType, mediaType, type}}`, a file too long to hold,
   * to be read through blobRead / blobStream (the display serves it to its element through its media service worker, `type` the type to give).
   * @param {string} path @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{url: string, retryAsFile: boolean}|{file: Blob}|{stream: object}|null>} null when there is no such file
   */
  async blobSource(path, options) { return null; }

  /**
   * A FILE entry's contents, read sequentially and byte-bounded, from wherever this session has them (src/session/content.js): the file's blob,
   * a split document read back from its pieces, or the corpus's own files (`corpusUrl`, given at open). Rejects with an error named 'NotFound'
   * whose message says why when nothing can be read.
   * @param {Entry} entry @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{reader: {read: (n: number) => Promise<Uint8Array|null>, done: boolean, close: () => void}, origin: 'blob'|'recomposed'|'corpus', label: string|null, path: string}>}
   */
  async openContent(entry, options) { throw notImplemented('openContent'); }

  /** @param {string} path @param {{offset?: number, length?: number, signal?: AbortSignal}} [options] @returns {Promise<Uint8Array|null>} a window of the bytes */
  async blobRead(path, options) { return null; }

  /** @param {string} path @param {{offset?: number, length?: number, signal?: AbortSignal}} [options] @returns {Promise<ReadableStream<Uint8Array>|null>} the same window, as a stream */
  async blobStream(path, options) { return null; }

  /** @param {string} path @returns {Promise<{read: (n: number) => Promise<Uint8Array|null>, done: boolean, total: number, close: () => void}|null>} a sequential reader */
  async blobReader(path, options) { return null; }

  /** @returns {FieldInfo[]} every indexed path with its kind, in the order the Tables view lists them. Synchronous: known at open. */
  fields() { throw notImplemented('fields'); }

  /**
   * `path` with its PROPERTY segment (up to the first dot) in the casing this backend keys it under — `json.groups` is `Json.groups` on a store,
   * `searchtext` is `SearchText` — and the rest exactly as written (it is data: a
   * group or field name the source wrote). Every member taking a field path reads it through this (CorpusFields.CanonicalPath).
   * @param {string} path @returns {string}
   */
  canonicalPath(path) { return path; }

  /** @param {string} path @returns {FieldInfo|undefined} */
  field(path) { const p = this.canonicalPath(path); return this.fields().find((f) => f.path === p); }

  /** @param {string} path @returns {boolean} whether `path` is a WORD field (terms are tokens) */
  isWordField(path) { return this.field(path)?.kind === 'word'; }

  /** @param {string} path @returns {boolean} whether the store indexes `path` at all */
  hasField(path) { return this.field(path) !== undefined; }

  /**
   * One record, merged across layers.
   * @param {string} id
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<Entry|null>} null when there is no such record (or it was deleted)
   */
  async record(id, options) { throw notImplemented('record'); }

  /**
   * Several records at once (the pages they share are fetched once). Order and length follow `ids`; a missing record is null.
   * @param {string[]} ids  at most 10,000
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<(Entry|null)[]>}
   */
  async records(ids, options) { throw notImplemented('records'); }

  /**
   * The ids indexed under exactly `term` in `field` (a value, or ONE word — the evaluator tokenizes and ANDs). `term` is the STORED form
   * as a person writes it: word fields already lower-cased; integers decimal (`"3"`, `"-12"`); dates ISO 8601; bools `true`/`false`.
   * `Level` terms and `Headings.N` fields are the stored levels, counted up from the bottom: `Level:1` / `Headings.1` are the innermost headings.
   * `schemaType` keeps only the records of that type (its files and their pieces), as a query's type scope restricts a leaf (2026-10-30).
   * @param {string} field
   * @param {string} term
   * @param {{schemaType?: string|null, signal?: AbortSignal}} [options]
   * @returns {Promise<import('./idsets.js').IdSet>} duplicate-free; empty for an unknown field or term
   */
  async findIds(field, term, options) { throw notImplemented('findIds'); }

  /**
   * Streams `[term, count]` for every term of `field` starting with `prefix`, ascending in the index's own order (strings: the stored
   * order, which for plain text is ordinal; numbers: numeric order), lazily — nothing past the last term yielded is fetched. `count` comes
   * from the posting runs (never materialised). `after` resumes strictly after that term (paging). Terms come back in the same written
   * form `findIds` takes.
   * @param {string} field
   * @param {string} [prefix]
   * @param {{max?: number, after?: string, stored?: boolean, signal?: AbortSignal}} [options]
   *   stored: yield the term as the INDEX stores it (the sortable spelling: `300011` for Level 1) — what the model's `terms` verb prints; on
   *   the store this is also the STORED numbering of `Level` / `Headings.<n>` (bottom-up); `after` and `prefix` stay in the written form
   * @returns {AsyncGenerator<[string, number]>}
   */
  // eslint-disable-next-line require-yield
  async *enumerateTerms(field, prefix, options) { throw notImplemented('enumerateTerms'); }

  /**
   * A WILDCARD read (RecordCollection.FindLikeAsync; docs/QUERY_LANGUAGE.md §5): the ids holding a term of `field` that `pattern` matches, and
   * apart from them the ids holding a term the index stored TRUNCATED that it may match, which the caller checks against the record. The pattern
   * is matched against the terms as the index holds them, so a caller matching words passes it lowered (src/shared/wildcard.js `lowered`).
   * @param {string} field
   * @param {import('../shared/wildcard.js').WildcardPattern|string} pattern  a pattern, or its text in the conditions' syntax
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ ids: import('./idsets.js').IdSet, possible: import('./idsets.js').IdSet }>}
   */
  async findLike(field, pattern, options) { throw notImplemented('findLike'); }

  /**
   * A word's FORMS (2026-11-02, stemming; the engine API's `expandStem`, GET corpus/stems): the words `field` holds whose stem in `language` is
   * `word`'s, `{ stem, words, complete }` — src/session/query/stems.js's Pledge. A refusal (a fragment-plan language without the wildcard index)
   * rejects with an error whose `code` is STEM_NEEDS_WILDCARD_INDEX. A query expands bare words itself when asked to (`query`'s `stemming`); this is
   * for a caller that wants the forms alone.
   * @param {string} field @param {string} word @param {string} language @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ stem: string, words: string[], complete: boolean }>}
   */
  async expandStem(field, word, language, options) { throw notImplemented('expandStem'); }

  /**
   * The language(s) `field`'s words are written in (2026-11-03, the Stemming setting `auto`; the engine API's `detectStemmingLanguages`, GET
   * corpus/languages): `{ languages, guessed, reads }`, src/shared/detect.js's Pledge, worked out once per field and kept for the session; null from a
   * session that cannot tell. A query resolves `auto` itself (`query`'s `stemming`); this is for a caller that wants the languages alone.
   * @param {string} field @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ languages: string[], guessed: boolean, reads: number }|null>}
   */
  async detectStemmingLanguages(field, options) { return null; }

  /**
   * The values a record holds at `field`, as strings, as the index read them (what a possible wildcard match is checked against).
   * @param {Entry} entry @param {string} field @param {{signal?: AbortSignal}} [options] @returns {Promise<string[]>}
   */
  async fieldValues(entry, field, options) { return []; }

  /**
   * Every id in scope, ascending, lazily (what NOT subtracts from). `typeScope` null = every record of the corpus type; `{schemaType}`
   * narrows to files of that schema type and their pieces.
   * @param {{schemaType?: string}|null} [typeScope]
   * @param {{signal?: AbortSignal}} [options]
   * @returns {IdStream}
   */
  allIds(typeScope, options) { throw notImplemented('allIds'); }

  /**
   * How many ids `term` has in `field`, from the posting runs (never materialised) — what a hit counter shows before the hits are listed.
   * @param {string} field @param {string} term @param {{signal?: AbortSignal}} [options] @returns {Promise<number>}
   */
  async countIds(field, term, options) { return (await this.findIds(field, term, options)).size; }

  /**
   * A QUERY, evaluated and ranked by data access (SPEC "Queries are evaluated by data access"): the display parses (src/shared/query/parser.js,
   * for its errors and their positions as the reader types) and gets back the evaluated tree with every node's count, how its hits are ordered,
   * and the hits a page at a time. A failed parse is refused with its own error (`position` on the error). The answer's shape is the mapping's
   * (src/session/mapping.js `query`, 2026-11-03): `tree` `{ node, hitCount, children }` per clause, `ranking` null or `{ terms, byRelevance,
   * records, maxScore }`, `count`, and `hits` a QueryHits (src/session/queryhits.js) that reads the engine a page at a time. The default, for an
   * engine evaluating in the browser over its own reads, answers the engine API's shape instead (src/session/query/query.js's Pledge).
   * @param {object} query  a parse (`parse` or `parseBooleanOnly`), never the query's text (2026-11-06: what reads data takes a structure)
   * @param {{ scope?: { field?: string|null, schemaType?: string|null }|null, signal?: AbortSignal, stemming?: string|null }} [options]
   *   stemming: a language of src/shared/stemming.js, which expands each bare word to its forms (docs/QUERY_LANGUAGE.md §3 "Stemming"), or
   *   (2026-11-03) 'auto', each field's own language(s) (`detectStemmingLanguages`); null or absent: every word exactly as written
   * @returns {Promise<{ tree: object, ranking: object|null, hits: object, count: number }>}
   */
  async query(query, options) {
    const { answerQuery } = await import('./query/query.js');
    return answerQuery(this, query, options);
  }

  // ---- ranking and phrases: the frequency and phrase indexes (store format 2; SPEC "Query surface") ------------------------------------------
  // ENGINE MEMBERS (2026-10-30): what the query evaluator reads below the session, with the engine's own (numeric) ids — `fieldValues` above, and
  // `postings`, `indexedRecordCount`, `fieldLengths`, `findPhrase`, `findNear`, `findNearSlots`, `phraseInRecord`, `nearInRecord` here. The
  // mapping the display holds offers none of them (it keeps these defaults); a query is `query`'s.
  // A backend whose postings carry no frequencies (a store created without the indexes, or stamped below format 2) answers null for them, and a
  // phrase or a proximity is decided on each candidate's positions, worked out from the record by the engine's own numbering (`phraseInRecord`,
  // `nearInRecord`); (2026-11-11) a ranked query still orders by relevance there, each word's frequency counted the same way (`frequencyInRecord`).
  // A backend that cannot weigh at all keeps `ranksByRelevance` false and orders by coordination level.

  /** @type {boolean} whether a ranked query orders by RELEVANCE (BM25, query/ranking.js): from the postings' frequencies, or where they carry none from `frequencyInRecord` */
  ranksByRelevance = false;

  /**
   * One term's postings with their data, segment by segment in id order: `{ ids, frequencies, positions }` (aligned to `ids`; each null where the
   * store keeps none for that segment). Only a backend that `ranksByRelevance` implements it. `positions: false` asks for frequencies alone (a
   * ranking): `positions` may then be null, and the store backend reads its index pages no deeper than their frequency run.
   * @param {string} field @param {string} term  as `findIds` takes them @param {{signal?: AbortSignal, positions?: boolean}} [options]
   * @returns {AsyncGenerator<{ ids: number[], frequencies: number[]|null, positions: number[][]|null }>}
   */
  // eslint-disable-next-line require-yield
  async *postings(field, term, options) { throw notImplemented('postings'); }

  // ---- the optional text indexes as tables (the Tables view's `(wildcard)` and `[postings]` rows, 2026-10-24) ------------------------------
  // A backend that keeps none of them answers all false and streams nothing, and the Tables view then lists no such rows.

  /**
   * Which optional text indexes the corpus table keeps (the model's KeptTextIndexes): the wildcard index's rotations, and the frequencies and positions
   * its text postings carry. Synchronous: known at open.
   * @returns {{ wildcard: boolean, frequency: boolean, phrase: boolean }}
   */
  keptTextIndexes() { return { wildcard: false, frequency: false, phrase: false }; }

  /**
   * The WILDCARD INDEX as stored (RecordCollection.EnumerateWildcardRotationsAsync): each rotation of each text term, field by field and each field's in
   * key order; only those starting with `fragment` (STORED text: a caller matching words lowers it first), which is every term containing it.
   * @param {string} [fragment] @param {{signal?: AbortSignal}} [options]
   * @returns {AsyncGenerator<{ field: string, listed: boolean, term: string, suffixStart: number, key: string }>}  `term` the stored value; `key` the
   *   rotation's stored key; `listed` false when `field` is not one `fields()` lists (a stored heading level on a store of several ladders)
   */
  // eslint-disable-next-line require-yield
  async *enumerateRotations(fragment, options) {}

  /**
   * Every POSTING of `field`'s terms (RecordCollection.EnumerateTermPostingsAsync), term by term in `enumerateTerms`' order and each term's in id order,
   * lazily: a term's postings are read only when the caller reaches it.
   * @param {string} field @param {string} [prefix]  as `enumerateTerms` takes it @param {{signal?: AbortSignal}} [options]
   * @returns {AsyncGenerator<{ term: string, stored: string, id: string, frequency: number|null, positions: number[]|null }>}
   */
  // eslint-disable-next-line require-yield
  async *enumeratePostings(field, prefix, options) {}

  /**
   * The store's OTHER tables (SPEC "Customer-defined tables", 2026-10-27): its customer-defined tables (each type whose stored schema rebuilds, a sphere's members among
   * them), `(schemas)` and `(trees)` — `{ list(), table(name), schemaRows(), treeRows({signal}) }` (src/store/tables.js StoreTables) — or null for a backend
   * that holds none, whose Tables view then lists the corpus alone.
   * @type {object|null}
   */
  get tables() { return null; }

  /**
   * (2026-11-18) The store's TIME SERIES (src/store/timeseries.js `listTimeSeries`): each `{ name, samplePeriod, statistics }`, its statistics
   * `{ name, title, units, type, ... }`; none for a backend that holds none, whose Statistics view then says so.
   * @type {object[]}
   */
  get timeSeries() { return []; }

  /**
   * (2026-11-18) One statistic over [from, to) under its preferred view, a point per step, as the model's ReadStatisticAsync answers (src/session/
   * statistics.js `readStatistic`); null for a backend that reads no time series, or holds no such statistic.
   * @param {string} series @param {string} statistic @param {Date|number} from @param {Date|number} to @param {number} maxPoints
   * @param {{signal?: AbortSignal}} [options]
   */
  async readStatistic(series, statistic, from, to, maxPoints, options) { return null; }

  /**
   * (2026-12-01) The span statistic `statistic` of time series `series` covers (every statistic's when null): `{ from, to }`, epoch milliseconds, the
   * earliest slot's start and the latest slot's end holding a sample, as the model's GetStatisticExtentAsync gives it; null for a backend that reads no
   * time series, holds no such series or statistic, or holds no sample of it. What the Statistics panel opens on before a range is chosen.
   * @param {string} series @param {string|null} statistic @param {{signal?: AbortSignal}} [options] @returns {Promise<{from: number, to: number}|null>}
   */
  async statisticExtent(series, statistic, options) { return null; }

  /**
   * (2026-11-19) The store's saved statistic views, by name (src/session/statistics.js `readStatisticViews`, the model's GetStatisticViewsAsync): each
   * `{ name, title, description, range, lines }`; none for a backend that reads none, or a store that saved none. Read only: the explorer never saves one.
   * @param {{signal?: AbortSignal}} [options] @returns {Promise<object[]>}
   */
  async statisticViews(options) { return []; }

  /** @param {{signal?: AbortSignal}} [options] @returns {Promise<number|null>} how many records are indexed (relevance's N), null when unknown */
  async indexedRecordCount(options) { return null; }

  /**
   * The lengths of `ids` in `field` (absent when unknown) and the field's mean length, for BM25's length normalization; null when the backend keeps
   * none, and every record then weighs as average.
   * @param {string} field @param {Iterable<number>} ids @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ lengths: Map<number, number>, average: number }|null>}
   */
  async fieldLengths(field, ids, options) { return null; }

  /**
   * The records whose `field` holds `words` at consecutive term positions, decided by the phrase index; null when the backend keeps no positions,
   * and the caller then decides each candidate by `phraseInRecord`.
   * @param {string} field @param {string[]} words @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<import('./rids.js').RidList|null>}
   */
  async findPhrase(field, words, options) { return null; }

  /**
   * The records whose `field` holds `words` within `range` consecutive term positions (in the written order when `ordered`), decided by the phrase
   * index; null when the backend keeps no positions, and the caller then decides each candidate by `nearInRecord` (docs/QUERY_LANGUAGE.md §3, a
   * proximity).
   * @param {string} field @param {string[]} words @param {number} range @param {boolean} ordered @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<import('./rids.js').RidList|null>}
   */
  async findNear(field, words, range, ordered, options) { return null; }

  /**
   * A proximity with WILDCARD slots (`like`, 2026-10-23) decided by the postings for `candidates`: each slot's positions its term's, or for a
   * wildcard the union of every matching term's, matched with every slot a position of its own (NearSlotMatcher). `{ matched, undecided }`, the
   * undecided (a matching term stored truncated, a posting without positions) for the caller to decide by `nearInRecord`; null when the backend
   * keeps no positions, and the caller then decides every candidate so.
   * @param {string} field @param {string[]} words @param {number} range @param {boolean} ordered @param {boolean[]} like
   * @param {number[]} candidates @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ matched: number[], undecided: number[] }|null>}
   */
  async findNearSlots(field, words, range, ordered, like, candidates, options) { return null; }

  /**
   * Whether ONE record holds `words` at consecutive positions of `field`, the positions worked out from the record by the engine's positioned walk
   * (shared/positions.js) and matched by PhraseMatcher.Holds — the code that decides is the code that indexed (DESIGN.IndexAppendices.md,
   * "Without the phrase index").
   * @param {Entry} entry @param {string} field @param {string[]} words
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<boolean>}
   */
  async phraseInRecord(entry, field, words, options) { throw notImplemented('phraseInRecord'); }

  /**
   * (2026-11-11) How often `term` stands in `field` of ONE record that holds it, counted on the positions `phraseInRecord` works out (the engine's
   * positioned walk): the frequency the frequency index would have stored (RecordCollection.TermFrequenciesInAsync), at least 1, since a term the
   * walk does not position (a typed value) counts once. What a ranked query weighs a word by where the postings carry no frequencies.
   * @param {Entry} entry @param {string} field @param {string} term
   * @returns {number}
   */
  frequencyInRecord(entry, field, term) { throw notImplemented('frequencyInRecord'); }

  /**
   * Whether ONE record holds `words` within `range` consecutive positions of `field` (in the written order when `ordered`; a word written twice
   * needs two occurrences), on the same positions `phraseInRecord` works out, matched by the engine's window test (NearWindow; shared/proximity.js) —
   * a proximity is decided by the same rule as a phrase, never by a text test. (2026-10-23)
   * `options.like` flags the words that are WILDCARD slots (in the conditions' syntax, lowercased): each takes the positions of every word it
   * matches, and every slot a position of its own (NearWindow's DistinctHolds; shared/proximity.js `listsWithinRange`).
   * @param {Entry} entry @param {string} field @param {string[]} words @param {number} range @param {boolean} ordered
   * @param {{signal?: AbortSignal, like?: boolean[]}} [options]
   * @returns {Promise<boolean>}
   */
  async nearInRecord(entry, field, words, range, ordered, options) { throw notImplemented('nearInRecord'); }

  /**
   * Completes `fields()`: the store backend knows its schema-level fields at open (and the map entries its index root page names), and
   * discovers every other map entry (`Json.<key>`, `Headings.<n>`) with a skip walk over the index — one seek per field. Call it where the
   * whole list is shown (the Tables view's index list); `fields()` returns the full list afterwards.
   * @param {{signal?: AbortSignal}} [options] @returns {Promise<FieldInfo[]>}
   */
  async loadFields(options) { return this.fields(); }

  // ---- reading order (== DocumentReel + DocumentCursor) -----------------------------------------------------------------------------
  // The PLACES are the corpus's PIECES (headings and body), never a file or a folder — as the model's reel. Order: documents in the order of
  // their FILE's stored tumbler (a global, ingest-order key), then each document's pieces depth-first through the SectionId tree, siblings in
  // stored-tumbler order (a piece tumbler restarts in every document, so it orders only within one). Nothing is skipped — hidden is the
  // caller's rule. A Placement's documentId says which document a place is in; a step across a document boundary is an ordinary step.

  /** @param {{signal?: AbortSignal}} [options] @returns {Promise<Placement|null>} the first place of the corpus */
  async first(options) { throw notImplemented('first'); }
  /** @param {{signal?: AbortSignal}} [options] @returns {Promise<Placement|null>} the last place of the corpus */
  async last(options) { throw notImplemented('last'); }
  /** @param {string} id @param {{signal?: AbortSignal}} [options] @returns {Promise<Placement|null>} the place after `id`, null at the end */
  async next(id, options) { throw notImplemented('next'); }
  /** @param {string} id @param {{signal?: AbortSignal}} [options] @returns {Promise<Placement|null>} the place before `id`, null at the start */
  async previous(id, options) { throw notImplemented('previous'); }
  /**
   * `{id}`: that piece's own place (a FILE id: its document's first place). `{documentId}`: that document's first place. `{last: documentId}`:
   * that document's last place.
   * @param {{id: string}|{documentId: string}|{last: string}} target
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<Placement|null>} null when the target has no place (a folder, an empty document, an unknown id)
   */
  async seek(target, options) { throw notImplemented('seek'); }
  /**
   * A bounded window of reading order around `id`: up to `before` places before it, the place itself, up to `after` after it, in reading
   * order. The cheap way to fill a screen (the sections it crosses are read once each). `before`/`after` capped at 1,000 each.
   * @param {string} id
   * @param {{before?: number, after?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<{places: Placement[], index: number, atStart: boolean, atEnd: boolean}>} `index` = where `id` sits (-1 if it has no place)
   */
  async window(id, options) { throw notImplemented('window'); }

  // ---- structure ----------------------------------------------------------------------------------------------------------------------

  /**
   * Headings in reading order: level ≥ 1 and < DOCUMENT_LEVEL, levels as stored, hidden included (flagged; hiding is the caller's rule).
   * @param {{from?: string|null, before?: string|null, inclusive?: boolean, level?: number, max?: number, signal?: AbortSignal}} [options]
   *   from: a record id — start at the first heading AT or AFTER it in reading order (null = corpus start);
   *   before: read BACKWARD instead — the `max` headings immediately BEFORE this id in reading order (at or before it with `inclusive`; a FILE
   *   id = before its first place; null = from the corpus end, the last place included), returned in READING order, with `previous` (the id
   *   to pass as `before` for the page before this one, null at the corpus start) instead of `next`. A backend that offers it sets
   *   `outlineBackward = true` (both do; the Reel's outline mode steps up with one read).
   *   level: only headings at this stored level or above, a larger level a larger unit (default: all); max: at most this many (default 200, cap 10,000)
   * @returns {Promise<{entries: {id: string, level: number, depth?: number, label: string, hidden: boolean, documentId: string|null}[], next?: string|null, previous?: string|null}>}
   *   `label` = the toc label when present else the text; `next` = the id to pass as `from` for the following page, null at the end
   */
  async outline(options) { throw notImplemented('outline'); }

  /** @param {string} id @param {{signal?: AbortSignal}} [options] @returns {Promise<string|null>} the record's SectionId (see Entry.sectionId) */
  async sectionOf(id, options) { throw notImplemented('sectionOf'); }

  /**
   * The documents' FILE ids in reading order (a set's later parts included; their `sectionId` says so) — what the Contents pane lists. From the
   * index alone, never a read per document. At most 65,536 (DocumentReel's discovery bound). A backend without it leaves the Contents pane to walk
   * reading order a document at a time.
   * @param {{signal?: AbortSignal}} [options] @returns {Promise<string[]>}
   */
  async documentIds(options) { throw notImplemented('documentIds'); }

  /**
   * The records whose SectionId is `id` (the pieces sitting directly under a heading; for a heading a previous part left open, also the
   * part FILES that continue it). ASCENDING ID order — use `position`/`window` for reading order.
   * @param {string} id @param {{signal?: AbortSignal}} [options] @returns {Promise<import('./idsets.js').IdSet>}
   */
  async childrenOf(id, options) { throw notImplemented('childrenOf'); }

  /**
   * Where `id` sits in reading order, for the position bar.
   * @param {string} id @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{ordinal: number, of: number, exact: boolean}|null>}  0-based ordinal among `of` places; `exact` false = an estimate
   */
  async position(id, options) { throw notImplemented('position'); }

  /**
   * The place at reading-order ordinal `n` (0-based) — the inverse of `position`, for the position bar's jump box. Null when out of range.
   * @param {number} ordinal @param {{signal?: AbortSignal}} [options] @returns {Promise<Placement|null>}
   */
  async placeAt(ordinal, options) { return null; }

  /** Releases caches. The session is unusable afterwards. */
  // ---- the store's own description (2026-12-23; the Database info page, src/session/storefacts.js) -----------------------------------------

  /**
   * An explorer SETTING kept beside the store's data (the console explorer's side objects, `explorer/{name}`): its bytes, or null when there is none,
   * it cannot be read, or it is larger than `maxBytes` (default 1 MiB). `about.json` holds the store's title and description (src/session/storefacts.js).
   * @param {string} name  one path segment @param {{ signal?: AbortSignal, maxBytes?: number }} [options] @returns {Promise<Uint8Array|null>}
   */
  async sideObject(name, options) { return null; }

  /**
   * One listing of the whole store, for the info page's size by area and kind and its dates (src/store/census.js's answer), or null where this session
   * cannot list its store (a host without a listing, a server's engine). Lists every folder: only when asked, and cancelled with `signal`.
   * @param {{ signal?: AbortSignal, onProgress?: (objects: number) => void }} [options] @returns {Promise<object|null>}
   */
  async census(options) { return null; }

  close() {}
}

function notImplemented(name) { return new Error(`Session.${name} is not implemented by this backend`); }

/**
 * Opens the AtomicFileDatabase store `url` names (its `database.json.gz`).
 * @param {string} url  base URL of the store folder ('/' appended when missing)
 * @param {{fetch?: typeof fetch, signal?: AbortSignal, cachePages?: number, cacheBytes?: number,
 *          listing?: 'dev'|'s3'|'autoindex'|'none'|{list: Function}, onFetch?: (path: string, promise: Promise<unknown>) => void,
 *          source?: import('../store/files.js').LocalSource}} [options]
 *   source: a LOCAL store folder (src/store/localfiles.js: picked, chosen or dropped on a page opened from disk); `url` is then ignored
 * @returns {Promise<Session>}
 */
export async function openSession(url, options = {}) {
  // The backend is handed THIS page's RidList: src/store/ never imports src/web/ (see src/store/session.js), so the id sets it
  // returns are instances of the very class the evaluator checks with instanceof.
  const [{ openBackend }, { BrowserEngine }, { RidList }, { MappedSession }] = await Promise.all([
    import('../store/session.js'), import('../store/engine.js'), import('./rids.js'), import('./mapping.js'),
  ]);
  // The engine answers in its own ids; the display holds the mapping over it (src/session/mapping.js), whose ids are strings.
  // Between the two, the engine's edge answers the engine API (src/store/engine.js), as the server's engine will.
  return MappedSession.over(new BrowserEngine(await openBackend(url, { ...options, core: { RidList } })), options);
}
