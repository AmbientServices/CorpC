/**
 * <pitch>
 * THE TABLES INTERFACE (2026-11-19; SPEC "What the display does not do"): the store's customer-defined tables in display terms, read through the engine
 * API's table members in the table routes' shapes, so the Tables view (and every reader of a table) reads any engine's tables the same way: the
 * in-browser engine's and, with `ServerSession`, the server's.
 * </pitch>
 * <pledge>
 * `MappedTables.over(api)` reads the engine's table listing and each table's description (at most MAX_TABLES); `list()` answers `{ tables, note }`, the
 * customer-defined tables as `MappedTable`s and the spheres as `MappedSphere`s (read through the sphere routes' shapes), by name ignoring case, and `note`
 * the discovery note the engine API's `tableNames` answers (2026-11-21, piece 2: GET tables' `note`, any engine's, never read from its own objects); `table(name)` one by name. A `MappedTable` answers what the
 * view reads: `columns()` (TableColumnOrder over the described fields), `selectedTexts(record, names)` (each named field's selected text from the
 * record's JSON, src/store/tables.js `textOfRecordJson`), `recordJson(record)` (the record box's text), `records()`, `record(id)`,
 * `count()`, `indexes()` (each path with its index kind and term kind), `terms(path, prefix, { max, after })` (`[term, count]`, a page continuing the one
 * before), `termRecords(path, stored)` and `termIds`, `formatTerm` / `storedPrefix` / `scalarKindOf` (by the path's term kind), `rotations(fragment)` and
 * `postings(path, prefix)`, and a log search's relevance figures: `canWeigh` and `weigh(test, ids)` (each record's relevance weight for one ranking test,
 * the engine API's `tableRelevance`, 2026-11-20) and `countIndexed()` (a detection's sample spread). Records are the routes' JSON and ids strings. The derived `(schemas)` rows are made of the engine API's `schemas`
 * (each field's kind and index by the rules a store's own rows follow, as the console's served session makes them) and the `(trees)` rows of its `trees`
 * (2026-11-19).
 * </pledge>
 * <plan>
 * Descriptions are read once, at open. A page of terms continues the stream of the page before when it asks after that page's last term (one stream kept
 * per table, at most MAX_PARKED_TERM_STREAMS); any other page starts a stream of its own from its prefix and skips to its place. Nothing is held beyond the
 * listing, the descriptions and those parked streams.
 * </plan>
 */

import { sortColumns, textOfRecordJson, indentedJson, termKindOf, formatTerm, toStoredPrefix, compareIgnoringCase, INDEX_KIND } from '../store/tables.js';
import { throwIfAborted } from '../store/files.js';

/** The most tables a session lists: a store's tables are its schema's types, which no store has thousands of. */
export const MAX_TABLES = 1000;
/** The most term streams a table keeps parked for a next page (a list being paged, its seek, a search's suggestions). */
const MAX_PARKED_TERM_STREAMS = 4;
/** The most records one /relevance call weighs (the route's own limit); a log search's window is far fewer. */
const MAX_RELEVANCE_IDS = 100_000;

/** A described field's term kind, as the column's scalar kind names it (RecordScalarKind), by its type tag. */
const SCALAR_KINDS = Object.freeze({
  string: 'String', bool: 'Boolean', int: 'Integer', long: 'Long', double: 'Double', decimal: 'Decimal', dateTime: 'DateTime', date: 'DateOnly',
  time: 'TimeOnly', timeSpan: 'TimeSpan', guid: 'Guid',
});

/** A described field's column kind (src/web/panels/tables/cells.js KIND), by its type tag and shape. */
function columnKindOf(field) {
  switch (field.type) {
    case 'string': return 'Text';
    case 'int': case 'long': return 'Integer';
    case 'double': case 'decimal': return 'Number';
    case 'bool': return 'Boolean';
    case 'date': return 'Date';
    case 'dateTime': return 'DateTime';
    case 'time': return 'Time';
    case 'timeSpan': return 'Duration';
    default: return field.shape === 'list' || field.shape === 'set' ? 'Array' : field.shape === 'map' || field.shape === 'object' ? 'Object' : 'Unknown';
  }
}

/** A described field's scalar kind: its own, or a list's elements'; null for a map, an object or an enum. */
function scalarKindOf(field) {
  if (field.type !== 'json') return SCALAR_KINDS[field.type] ?? null;
  return field.shape === 'list' || field.shape === 'set' ? SCALAR_KINDS[field.element] ?? null : null;
}

/** ExplorerSession.IndexKindOf: the declared text option, exactly; anything else (none, or both) is the ordered whole-value index. */
function indexKindOf(field) {
  if (field?.text === 'words') return INDEX_KIND.words;
  if (field?.text === 'whole') return INDEX_KIND.values;
  return INDEX_KIND.ordered;
}

/** The `(schemas)` rows of `GET schemas`' types: one per field, its kind and index by the rules a store's own rows follow (ExplorerSession.SchemaRowsAsync). */
function schemaRowsOf(types) {
  const rows = [];
  for (const { type, fields } of types) {
    for (const field of fields ?? []) rows.push([type, field.name, field.type === 'enum' ? 'Unknown' : columnKindOf(field), field.indexed ? 'true' : 'false', field.unique ? 'true' : 'false', indexKindOf(field)]);
  }
  return rows;
}

/** Whether decimal id `a` is past decimal id `b` (ids are strings: digits, no sign, no leading zeros). */
const idPast = (a, b) => a.length > b.length || (a.length === b.length && a > b);

/**
 * `path`'s terms from `prefix` as `[term, count]`, at most `max`, past `after` (a stored term), read from `open(signal)`'s stream of `{ term, count }`. A page
 * that ended at its `max` PARKS its stream in `parked`; a later page asking past exactly that page's last term takes it back and continues it, and any
 * other starts a stream of its own from the prefix and skips to its place, so two enumerations at once (a search and its suggestions) never share one.
 */
async function* pagedTerms(parked, open, path, prefix, options) {
  const key = `${path}\u0000${prefix}\u0000${options.after ?? ''}`;
  let stream = parked.get(key) ?? null;
  if (stream) parked.delete(key);
  else {
    stream = { pending: null, iterator: open(options.signal)[Symbol.asyncIterator]() };
    if (options.after !== undefined && options.after !== null) {
      // BOUNDED by the stream: skipped to the term asked after
      for (;;) {
        const { done, value } = await stream.iterator.next();
        if (done) return;
        if (value.term > options.after) { stream.pending = value; break; }
      }
    }
  }
  const max = options.max ?? Infinity;
  let last = null;
  let isParked = false;
  try {
    for (let given = 0; given < max; ++given) {
      throwIfAborted(options.signal);
      let value = stream.pending;
      stream.pending = null;
      if (!value) {
        const next = await stream.iterator.next();
        if (next.done) return;
        value = next.value;
      }
      last = value.term;
      yield [value.term, value.count];
    }
    // PARKED for the page after this one; the oldest parked stream is let go past MAX_PARKED_TERM_STREAMS
    if (last !== null) {
      parked.set(`${path}\u0000${prefix}\u0000${last}`, stream);
      isParked = true;
      for (const [held, waiting] of parked) {
        if (parked.size <= MAX_PARKED_TERM_STREAMS) break;
        waiting.iterator.return?.();
        parked.delete(held);
      }
    }
  } finally {
    // A READER THAT STOPPED PARTWAY (a seek that found its term, a page aborted) lets its stream go rather than leave it open
    if (!isParked) stream.iterator.return?.();
  }
}

/** One customer-defined table, read through the engine API (the Pledge above). */
export class MappedTable {
  /**
   * @param {object} api  the engine API
   * @param {{ name: string, fieldCount: number, sphere: string|null }} listed  its listing line
   * @param {object} description  its /describe answer
   * @param {object|null} own  the engine's own table of this name, for the engine members its records carry, or null
   */
  constructor(api, listed, description, own) {
    this.api = api;
    /** What this table is, for a lister: a customer-defined table. */
    this.kind = 'runtime';
    this.name = listed.name;
    this.sphere = listed.sphere ?? description.sphere ?? null;
    this.space = description.identifierSpace ?? null;
    this.description = description;
    this.fields = description.fields ?? [];
    this.fieldCount = listed.fieldCount ?? this.fields.length;
    this.open = description.open ?? null;
    this.kept = { wildcard: !!description.wildcard, frequency: !!description.frequency, phrase: !!description.phrase };
    /** Whether a ranked log search can ask `weigh`: the engine weighs whatever indexes the table keeps (`relevance`), an older server only where it keeps frequencies. */
    this.canWeigh = !!(description.relevance || description.frequency);
    this.byName = new Map(this.fields.map((field) => [field.name.toLowerCase(), field]));
    this.own = own;
    /** The members of the engine classes the table declares (in every record's JSON, never its properties): the engine's own list, else the time a timestamped table keeps. */
    this.engineMembers = own?.engineMembers ?? (description.timestamp ? [{ name: 'timestampUtc' }] : []);
    /** Term streams a page ended at its `max`, by path, prefix and that page's last term (see `terms`). */
    this.parkedTerms = new Map();
  }

  /** The columns the view draws: `{ name, kind, key, importance, scalarKind }` in TableColumnOrder's order. */
  columns() {
    return sortColumns(this.fields.map((field) => ({ name: field.name, kind: columnKindOf(field), key: field.unique === true, importance: field.importance ?? 'Normal', scalarKind: scalarKindOf(field) })));
  }

  /** Each named field's selected text from the record's JSON, in `names` order; null where absent (a name matches a property ignoring case, as the routes' JSON is cased). */
  selectedTexts(record, names) {
    return names.map((name) => {
      const field = this.byName.get(name.toLowerCase());
      if (!field || !record || typeof record !== 'object') return null;
      const key = Object.hasOwn(record, field.name) ? field.name : Object.keys(record).find((k) => k.toLowerCase() === field.name.toLowerCase());
      return key === undefined ? null : textOfRecordJson(record[key]);
    });
  }

  /** The record box's text: the record's JSON as TableRecordView.Indent writes it. */
  recordJson(record) { return record ? indentedJson(record) : null; }

  /** The table's records in the store's order from past `after` (an id), streamed: `{ id, record }`. */
  async *records(options = {}) {
    const after = options.after === null || options.after === undefined ? null : String(options.after);
    for await (const found of this.api.tableFind(this.name, {}, { signal: options.signal })) {
      if (after !== null && !idPast(found.id, after)) continue;
      yield found;
    }
  }

  /** One record by its id, or null. */
  async record(id, options) { return this.api.tableGet(this.name, String(id), options); }

  /** How many records the table holds. */
  async count(options) { return (await this.api.tableCount(this.name, {}, options)).count; }

  /** The paths its index holds terms under, each `{ path, kind, scalarKind }`: its field's index kind (by its root), ordered for anything else. */
  async indexes(options) {
    const listed = (await this.api.tableIndexes(this.name, options))?.paths ?? [];
    return listed.map((path) => {
      const dot = path.indexOf('.');
      const field = this.#fieldOf(dot > 0 ? path.slice(0, dot) : path);
      return { path, kind: field ? indexKindOf(field) : INDEX_KIND.ordered, scalarKind: field && dot < 0 ? scalarKindOf(field) : null };
    });
  }

  /** The field a path's root names: its own (ignoring case), else the one posting to that sphere path, which a member's sphere-wide terms are read by. */
  #fieldOf(root) {
    return this.byName.get(root.toLowerCase()) ?? this.fields.find((field) => field.sphereWide === root) ?? null;
  }

  /** The scalar kind that decodes `path`'s terms: its column's (a list's elements'), or a sphere path's posting field's; else null for the path-name fallback. */
  scalarKindOf(path) {
    const field = path.includes('.') ? null : this.#fieldOf(path);
    return field ? scalarKindOf(field) : null;
  }

  /** `path`'s stored term as a person reads it (TermDisplay.Format by the path's term kind). */
  formatTerm(path, stored) { return formatTerm(termKindOf(this, path), stored); }

  /** What a reader typed into `path`'s seek line, as a stored prefix (TermDisplay.ToStoredPrefix by the path's term kind). */
  storedPrefix(path, typed) { return toStoredPrefix(termKindOf(this, path), typed); }

  /** `path`'s terms from `prefix`, `[term, count]`, at most `max`, past `after` (a stored term), a page continuing the one before (`pagedTerms`). */
  async *terms(path, prefix = '', options = {}) {
    yield* pagedTerms(this.parkedTerms, (signal) => this.api.tableTerms(this.name, { path, prefix }, { signal }), path, prefix, options);
  }

  /** The records one stored term names: `{ id, record }`. */
  async *termRecords(path, stored, options) { yield* this.api.tableTermRecords(this.name, { path, term: stored }, options); }

  /** The ids one stored term names (a reader that reads the records itself). */
  async termIds(path, stored, options) {
    const ids = [];
    for await (const { id } of this.termRecords(path, stored, options)) ids.push(id);
    return ids;
  }

  /** The wildcard index as stored: `{ field, term, suffixStart, key }` from a stored fragment on. */
  async *rotations(fragment = '', options) {
    for await (const rotation of this.api.tableRotations(this.name, { fragment }, options)) yield { field: rotation.path, term: rotation.term, suffixStart: rotation.suffixStart, key: rotation.key };
  }

  /** Every posting of `path`'s terms from a stored prefix on: `{ term, id, frequency, positions }`. */
  async *postings(path, prefix = '', options) {
    for await (const posting of this.api.tableTermPostings(this.name, { path, prefix }, options)) yield { term: posting.term, id: posting.id, frequency: posting.freq ?? null, positions: posting.positions ?? null };
  }

  /**
   * (2026-11-20) Each of `ids`' relevance weight for one ranking test (a condition), by id, from the engine API's `tableRelevance` (/relevance), at most
   * MAX_RELEVANCE_IDS a call; null where the engine cannot weigh.
   * @returns {Promise<Map<string, number>|null>}
   */
  async weigh(test, ids, options) {
    const all = [...ids].map(String);
    const weights = new Map();
    for (let at = 0; at < all.length; at += MAX_RELEVANCE_IDS) {
      throwIfAborted(options?.signal);
      const answer = await this.api.tableRelevance(this.name, { test, ids: all.slice(at, at + MAX_RELEVANCE_IDS) }, options);
      if (!answer?.weights) return null;
      for (const [id, weight] of Object.entries(answer.weights)) weights.set(id, weight);
    }
    return weights;
  }

  /** How many records a detection spreads its sample over: the table's count (/count), which is the indexed count once its changes are projected. */
  async countIndexed(options) { return this.count(options); }
}

/** One sphere as a table, read through the engine API's sphere members: its rows its members' records with their types (the Pledge above). */
export class MappedSphere {
  /**
   * @param {object} api  the engine API
   * @param {{ name: string, fieldCount: number, records: number }} listed  its listing line
   * @param {object} description  its /describe answer (its declared paths)
   */
  constructor(api, listed, description) {
    this.api = api;
    /** What this table is, for a lister: a sphere. */
    this.kind = 'sphere';
    this.sphere = listed.name;
    this.name = `~sphere.${listed.name}`;
    this.fieldCount = listed.fieldCount ?? (description.fields ?? []).length;
    this.records = listed.records ?? null;
    this.fields = description.fields ?? [];
    this.byName = new Map(this.fields.map((field) => [field.name, field]));
    /** A sphere's rotations and postings are its members' to list. */
    this.kept = { wildcard: false, frequency: false, phrase: false };
    this.parkedTerms = new Map();
  }

  /** Its one column: the record's type (the view puts the record's own id before it). */
  columns() { return [{ name: 'type', kind: 'Text', key: true, importance: 'Normal', scalarKind: null }]; }

  /** How many records its members hold. */
  async count() { return this.records ?? 0; }

  /** Every member's records as `{ id, type }`, in id order, from past `after` (an id). */
  async *hits(options = {}) {
    const after = options.after === null || options.after === undefined ? null : String(options.after);
    for await (const hit of this.api.sphereHits(this.sphere, {}, { signal: options.signal })) {
      if (after !== null && !idPast(hit.id, after)) continue;
      yield { id: hit.id, type: hit.type };
    }
  }

  /** The member type of record `id`, or null. */
  async typeOf(id, options) { return (await this.api.sphereGet(this.sphere, String(id), options))?.type ?? null; }

  /** A record's box text, as its member's table shows it; null when no member holds it or the member is no table. */
  async recordJson(id, options) {
    const hit = await this.api.sphereGet(this.sphere, String(id), options);
    return hit?.record ? indentedJson(hit.record) : null;
  }

  /** Its own paths: `{ path, kind, scalarKind }`, kinds and scalar kinds its declaration's (the type-id path ordered). */
  async indexes(options) {
    const listed = (await this.api.sphereIndexes(this.sphere, options))?.paths ?? [];
    return listed.map((path) => {
      const dot = path.indexOf('.');
      const declared = this.byName.get(dot > 0 ? path.slice(0, dot) : path);
      return { path, kind: indexKindOf(declared), scalarKind: declared ? scalarKindOf(declared) : null };
    });
  }

  /** The scalar kind that decodes `path`'s terms: its declaration's for an undotted declared path, else null. */
  scalarKindOf(path) {
    if (path === 'type' || path.includes('.')) return null;
    const declared = this.byName.get(path);
    return declared ? scalarKindOf(declared) : null;
  }

  formatTerm(path, stored) { return formatTerm(termKindOf(this, path), stored); }
  storedPrefix(path, typed) { return toStoredPrefix(termKindOf(this, path), typed); }

  /** `path`'s values counted across every member, `[term, count]`, a page continuing the one before (`pagedTerms`). */
  async *terms(path, prefix = '', options = {}) {
    yield* pagedTerms(this.parkedTerms, (signal) => this.api.sphereTerms(this.sphere, { path, prefix }, { signal }), path, prefix, options);
  }

  /** The hits of one exact stored term: `{ id, type }`. */
  async termHits(path, stored, options) {
    const out = [];
    for await (const hit of this.api.sphereTermHits(this.sphere, { path, term: stored }, options)) out.push({ id: hit.id, type: hit.type });
    return out;
  }

  async *rotations() {}
  async *postings() {}
}

/** The store's tables through the engine API (the Pledge above). */
export class MappedTables {
  constructor(api, tables, own, schemas = [], note = null) {
    this.api = api;
    this.tables = tables;
    this.own = own;
    this.schemas = schemas;
    /** The discovery note, from the engine API's `tableNames` answer (2026-11-21, piece 2), or null. */
    this.note = note;
  }

  /** The listing and every table's description, read once. */
  static async over(api, options = {}) {
    const own = api.engine?.tables ?? null;
    const answer = await api.tableNames?.(options);
    const listed = (answer?.tables ?? []).slice(0, MAX_TABLES);
    const tables = [];
    for (const line of listed) {
      throwIfAborted(options.signal);
      const description = await api.describeTable(line.name, options);
      if (description) tables.push(new MappedTable(api, line, description, own?.table?.(line.name) ?? null));
    }
    for (const line of ((await api.sphereNames?.(options))?.spheres ?? []).slice(0, MAX_TABLES)) {
      throwIfAborted(options.signal);
      const description = await api.describeSphere(line.name, options);
      if (description) tables.push(new MappedSphere(api, line, description));
    }
    tables.sort((a, b) => compareIgnoringCase(a.name, b.name));
    const schemas = (await api.schemas?.(options))?.types ?? [];
    return new MappedTables(api, tables, own, schemaRowsOf(schemas), answer?.note ?? null);
  }

  /** The customer-defined tables and the spheres, by name ignoring case; `note` the engine's discovery note, as its `tableNames` answered it. */
  list() {
    // ONE ORDER, as the model lists them: by name ignoring case, a sphere by its register name (`~sphere.{name}`); sorted when read
    return { tables: this.tables, note: this.note };
  }

  /** The table named `name`, or null. */
  table(name) { return this.list().tables.find((table) => table.name === name) ?? null; }

  /** The derived `(schemas)` rows, from the engine API's `schemas` (read once, at open): `[type, field, kind, indexed, unique, index]` as text. */
  schemaRows() { return this.schemas; }

  /** The derived `(trees)` rows, from the engine API's `trees`: `[tree, holds, type, number]` as the model draws them, the type null for the type map. */
  async treeRows(options) {
    const { trees } = await this.api.trees?.(options) ?? { trees: [] };
    return (trees ?? []).map((tree) => [tree.tree, tree.holds, tree.type ?? null, String(tree.number)]);
  }
}
