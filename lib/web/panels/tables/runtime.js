// The Tables view's RUNTIME and DERIVED tables (the model's imported tables, `(schemas)` and `(trees)`): their columns and the row cursors the right
// pane pages through, over the session's `tables` (src/store/tables.js — StoreTables / RuntimeTable). The corpus table's are in sources.js and cells.js.
//
// A customer-defined table's row is its fields' SELECTED TEXT (each value's text as the record JSON writes it), drawn by its column's kind (cells.textCell, the model's
// TableValueFormat.TextCell); an index's term is drawn as the model's TermDisplay writes it, then encoded as query text. Every cursor reads only as far as
// the reader has scrolled, as the corpus's do.

import * as core from '../../core/index.js';
import * as cells from './cells.js';

/** The names the derived tables are listed under (ExplorerSession.SchemasTableName / TreesTableName): bracketed, so no type can take one. */
export const SCHEMAS_TABLE = '(schemas)';
export const TREES_TABLE = '(trees)';
/** A runtime index's kind for a word field (TablesView.WordsIndexKind): the one whose postings carry frequencies and positions. */
export const WORDS_INDEX_KIND = 'words';

/** The columns a `(schemas)` row has (ExplorerSession._SchemaColumns). */
export const SCHEMA_COLUMNS = Object.freeze([
  { name: 'type', kind: cells.KIND.Text, key: true, importance: 'Normal' },
  { name: 'field', kind: cells.KIND.Text, key: true, importance: 'Normal' },
  { name: 'kind', kind: cells.KIND.Text, key: false, importance: 'Normal' },
  { name: 'indexed', kind: cells.KIND.Boolean, key: false, importance: 'Normal' },
  { name: 'unique', kind: cells.KIND.Boolean, key: false, importance: 'Normal' },
  { name: 'index', kind: cells.KIND.Text, key: false, importance: 'Normal' },
]);

/** The columns a `(trees)` row has (ExplorerSession._TreeColumns). */
export const TREE_COLUMNS = Object.freeze([
  { name: 'tree', kind: cells.KIND.Text, key: true, importance: 'Normal' },
  { name: 'holds', kind: cells.KIND.Text, key: false, importance: 'Normal' },
  { name: 'type', kind: cells.KIND.Text, key: false, importance: 'Normal' },
  { name: 'number', kind: cells.KIND.Integer, key: false, importance: 'Normal' },
]);

/**
 * A customer-defined table's grid columns: `#` (the record's own id, frozen) then the table's declared columns in TableColumnOrder's order, each reading the
 * row's selected text by position. A row is `{ id, texts?, values }` (`values` the selected texts in declared-column order).
 */
export function runtimeColumns(table) {
  const declared = table.columns();
  return [
    { name: cells.ID_COLUMN, kind: cells.KIND.Integer, key: true, importance: 'Normal', selected: false, get: (r) => r.id },
    ...declared.map((c, i) => ({ ...c, selected: true, get: (r) => r.values?.[i] ?? null })),
  ];
}

/** A derived table's columns, each reading the row's i-th value (already text). */
export function derivedColumns(columns) {
  return columns.map((c, i) => ({ ...c, selected: true, get: (r) => r.values?.[i] ?? null }));
}

/** The rendered text of every column of a runtime or derived row: selected text through textCell, the id as digits. */
export function runtimeTexts(columns, row) {
  return columns.map((c) => {
    if (!c.selected) return cells.render(c.get(row), c.kind);
    return row.missing ? cells.ABSENT : cells.textCell(c.get(row), c.kind);
  });
}

/** A customer-defined table's records in id order (EnumerateTableRowsAsync): each page reads the next `n` records and projects the declared columns. */
export class RuntimeRowSource {
  constructor(table, columns) {
    this.table = table;
    this.names = columns.filter((c) => c.selected).map((c) => c.name);
    this.it = null;
    this.done = false;
    this.read = 0;
  }

  async page(n, signal) {
    this.it ??= this.table.records({ signal })[Symbol.asyncIterator]();
    const rows = [];
    while (rows.length < n) {
      const { done, value } = await this.it.next();
      if (done) { this.done = true; break; }
      ++this.read;
      rows.push({ id: value.id, record: value.record, values: this.table.selectedTexts(value.record, this.names) });
    }
    core.throwIfAborted(signal);
    return rows;
  }
}

/**
 * The records of one term of a customer-defined table's index (EnumerateTermRowsAsync): THE IDS COME FROM THE INDEX ENTRY, read by its stored term, then each page
 * reads the records its ids name. A record the index names but the table no longer holds is SKIPPED, as the model skips it.
 */
export class RuntimeTermRowSource {
  constructor(table, columns, path, stored) {
    Object.assign(this, { table, path, stored });
    this.names = columns.filter((c) => c.selected).map((c) => c.name);
    this.ids = null;
    this.next = 0;
    this.done = false;
  }

  async page(n, signal) {
    // A TABLE THAT ANSWERS A TERM'S RECORDS WHOLE (the tables interface, 2026-11-19) is read once, its records with its ids
    if (this.table.termRecords) return this.#pageOfRecords(n, signal);
    this.ids ??= await this.table.termIds(this.path, this.stored, { signal });
    const rows = [];
    while (rows.length < n && this.next < this.ids.length) {
      const slice = this.ids.slice(this.next, this.next + (n - rows.length));
      this.next += slice.length;
      const records = await Promise.all(slice.map((id) => this.table.record(id, { signal })));
      slice.forEach((id, i) => { if (records[i]) rows.push({ id, record: records[i], values: this.table.selectedTexts(records[i], this.names) }); });
    }
    core.throwIfAborted(signal);
    this.done = this.next >= this.ids.length;
    return rows;
  }

  async #pageOfRecords(n, signal) {
    this.it ??= this.table.termRecords(this.path, this.stored, { signal })[Symbol.asyncIterator]();
    const rows = [];
    while (rows.length < n) {
      const { done, value } = await this.it.next();
      if (done) { this.done = true; break; }
      rows.push({ id: value.id, record: value.record, values: this.table.selectedTexts(value.record, this.names) });
    }
    core.throwIfAborted(signal);
    return rows;
  }
}

/**
 * One runtime index's terms from a prefix (TablesView.TermRowsAsync): each term DECODED by the table's declared kind (TermDisplay), encoded as query text,
 * and never blank; the stored term kept behind it for ENTER. `onEnumerate` is told about every enumeration started.
 */
export class RuntimeTermSource {
  constructor(table, path, prefix, { onEnumerate = () => {} } = {}) {
    Object.assign(this, { table, path, prefix, onEnumerate });
    this.after = undefined;
    this.done = false;
  }

  async page(n, signal) {
    const rows = [];
    this.onEnumerate();
    let got = 0;
    for await (const [term, count] of this.table.terms(this.path, this.prefix, { max: n, after: this.after, signal })) {
      ++got;
      this.after = term;
      rows.push({ term, count, shown: displayTerm(this.table, this.path, term) });
    }
    if (got < n) this.done = true;
    core.throwIfAborted(signal);
    return rows;
  }
}

/** A runtime index's term as its list draws it: decoded by its kind, query text, `(empty)` for an empty one. */
export function displayTerm(table, path, term) {
  const shown = table.formatTerm(path, term);
  return shown === '' ? '(empty)' : core.encode(shown);
}

/** A sphere's records in id order (Sphere.EnumerateHitsAsync): each row `{ id, values: [type] }`, its record read from its member's table on ENTER. */
export class SphereRowSource {
  constructor(sphere) { this.sphere = sphere; this.it = null; this.done = false; }
  async page(n, signal) {
    this.it ??= this.sphere.hits({ signal })[Symbol.asyncIterator]();
    const rows = [];
    while (rows.length < n) {
      const { done, value } = await this.it.next();
      if (done) { this.done = true; break; }
      rows.push({ id: value.id, values: [value.type] });
    }
    core.throwIfAborted(signal);
    return rows;
  }
}

/** The hits of one term of a sphere's path: THE IDS COME FROM THE INDEX ENTRY, each told its type by the member whose `typeId` postings hold it. */
export class SphereTermRowSource {
  constructor(sphere, path, stored) { Object.assign(this, { sphere, path, stored }); this.hits = null; this.next = 0; this.done = false; }
  async page(n, signal) {
    this.hits ??= await this.sphere.termHits(this.path, this.stored, { signal });
    const rows = this.hits.slice(this.next, this.next + n).map((h) => ({ id: h.id, values: [h.type] }));
    this.next += rows.length;
    this.done = this.next >= this.hits.length;
    core.throwIfAborted(signal);
    return rows;
  }
}

/** A derived table's rows (computed, so each page is a slice of the computed list). */
export class DerivedSource {
  constructor(compute) { this.compute = compute; this.rows = null; this.next = 0; this.done = false; }
  async page(n, signal) {
    this.rows ??= await this.compute(signal);
    const slice = this.rows.slice(this.next, this.next + n).map((values) => ({ values }));
    this.next += slice.length;
    this.done = this.next >= this.rows.length;
    core.throwIfAborted(signal);
    return slice;
  }
}

/** The record box's text for a customer-defined record (TableRecordView): its record JSON, indented; a sphere's record is its member table's. */
export async function recordBoxText(table, id, record, signal) {
  if (table.kind === 'sphere') return table.recordJson(id, { signal });
  return record ? table.recordJson(record) : null;
}
