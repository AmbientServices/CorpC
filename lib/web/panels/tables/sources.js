/**
 * <pitch>
 * The row streams the right pane pages through (TablesView's record and term enumerators): each is a cursor that hands out the NEXT `n`
 * rows on request and remembers where it stopped, so a table of any size is read only as far as the reader has scrolled.
 * </pitch>
 * <pledge>
 * `page(n, signal)` resolves to at most `n` rows; a page shorter than asked for — or `done` — ends the stream.
 * A record row is `{ id, entry, file }` (`file`: the entry's FILE record — the entry itself for a file — or null), or `{ id, missing: true }`.
 * Everything is read through the SESSION (src/session/session.js): records in the order `allIds(null).page` gives them, then `records`; a term's
 * ids (`findIds`, within a type scope `findIds(field, term, { schemaType })`, 2026-10-30); an index's terms (`enumerateTerms`). Ids are the
 * session's strings; id order is not reading order and nothing here assumes it is.
 * </pledge>
 * <plan>
 * None of them holds more than the page it is producing; the grid keeps the rows it has been given (a bounded, reader-paced amount).
 * </plan>
 */

import * as core from '../../core/index.js';
// Control characters escaped as `\uXXXX`, as a stored key is shown (PageInspector.PathForDisplay in the model).
import { printableKey } from './cells.js';

/** The most terms a SCOPED page examines per row it is asked for, so a scope that excludes almost everything cannot turn one page into a walk of the whole index. */
const SCOPED_SCAN_FACTOR = 20;

// Records for a page of ids, each with its file (the `doc` column), read through the session's shared document cache.
async function rowsFor(session, ids, signal) {
  if (ids.length === 0) return [];
  const entries = await session.records(ids, { signal });
  const documents = core.documentsOf(session);
  const files = await Promise.all(entries.map((e) => {
    if (!e) return null;
    if (core.entries.isFile(e)) return e;
    if (e.documentId === null || e.documentId === undefined) return null;
    return documents.get(e.documentId, { signal }).catch((err) => { if (core.isAbortError(err) || signal?.aborted) throw err; return null; });
  }));
  core.throwIfAborted(signal);
  return ids.map((id, i) => (entries[i] ? { id, entry: entries[i], file: files[i] } : { id, missing: true }));
}

/** Every record of the corpus type, in ID order (the `document` table). */
export class EntrySource {
  constructor(session) {
    this.session = session;
    this.stream = session.allIds(null);
    this.after = null;
    this.read = 0;
    this.done = session.stats?.records === 0;
  }

  async page(n, signal) {
    const ids = await this.stream.page(this.after, n, { signal });
    const rows = await rowsFor(this.session, ids, signal);
    if (ids.length > 0) this.after = ids[ids.length - 1];
    this.read += ids.length;
    // A stream that knows its size ends on the last page it asked for; one that does not ends on the first short page.
    const size = Number.isInteger(this.stream.size) ? this.stream.size : null;
    this.done = ids.length < n || (size !== null && this.read >= size);
    return rows;
  }
}

/**
 * The records of an id set (a term's ids: the NARROWED state), paged; each page reads the records its ids name and no others.
 * The set is the session's own answer, never copied.
 */
export class IdListSource {
  constructor(session, ids) { this.session = session; this.ids = ids; this.next = 0; this.done = this.count === 0; }
  get count() { return this.ids.size ?? this.ids.length; }
  async page(n, signal) {
    const slice = this.ids.slice(this.next, this.next + n);
    const rows = await rowsFor(this.session, slice, signal);
    this.next += slice.length;
    this.done = this.next >= this.count;
    return rows;
  }
}

/**
 * The terms of one index that start with a prefix, ascending (the index's own order), each with its record count — «counts are free of
 * extra I/O»: they come with the enumeration. With a `scope` (a SchemaType scope, see schemaScope) a term is counted INSIDE it and a term
 * with none there is OMITTED («a term whose hits all lie outside the scoped type is not a term OF that type»).
 * `onEnumerate` is told about every enumeration started (the tests count them to prove the seek is debounced).
 */
export class TermSource {
  constructor(session, field, prefix, { scope = null, display = (t) => t, onEnumerate = () => {} } = {}) {
    Object.assign(this, { session, field, prefix, scope, display, onEnumerate });
    this.after = undefined;
    this.done = false;
  }

  async page(n, signal) {
    const rows = [];
    const scanLimit = this.scope ? n * SCOPED_SCAN_FACTOR : n;
    let scanned = 0;
    // Unscoped: one enumeration of `n`. Scoped: enumerations of `n` until the page is full, the index ends, or the scan bound is reached.
    while (rows.length < n && scanned < scanLimit && !this.done) {
      const want = this.scope ? n : n - rows.length;
      let got = 0;
      this.onEnumerate();
      for await (const [term, count] of this.session.enumerateTerms(this.field, this.prefix, { max: want, after: this.after, signal })) {
        ++got; ++scanned;
        this.after = term;
        let inScope = count;
        if (this.scope) {
          inScope = await this.scope.count(this.field, term, signal);
          if (inScope === 0) continue;
        }
        rows.push(this.row(term, inScope));
        if (rows.length >= n) break;
      }
      if (got < want) this.done = true;
    }
    core.throwIfAborted(signal);
    // A scoped page that ran out of scan budget may come back short without being the end: the grid reads `done`, never the length.
    return rows;
  }

  row(term, count) {
    const shown = this.display(term);
    return { term, count, shown };
  }
}

/**
 * Rows from one of the session's streams (`enumerateRotations`, `enumeratePostings`): the stream is opened on the first page, with that page's signal
 * (a generation's pages share one), and each page pulls at most `n` items from it — so a stream of any length is read only as far as the reader has
 * scrolled. `toRow` turns an item into a row.
 */
export class StreamSource {
  constructor(open, toRow) { this.open = open; this.toRow = toRow; this.it = null; this.done = false; }
  async page(n, signal) {
    if (!this.it) this.it = this.open(signal)[Symbol.asyncIterator]();
    const rows = [];
    while (rows.length < n) {
      const { done, value } = await this.it.next();
      if (done) { this.done = true; break; }
      rows.push(this.toRow(value));
    }
    core.throwIfAborted(signal);
    return rows;
  }
}

/** The middle dot a rotation is drawn with between its suffix and its prefix (TablesView: `suffix·prefix`). */
export const ROTATION_JOIN = '·';

/** One rotation (`enumerateRotations`' item) as a row: drawn, with its stored key and stored term behind the cells. */
export function rotationRow(rotation) {
  const term = rotation.term;
  return {
    rotation: printableKey(term.slice(rotation.suffixStart) + ROTATION_JOIN + term.slice(0, rotation.suffixStart)),
    term, shown: term === '' ? '(empty)' : core.encode(term),
    field: rotation.field, listed: rotation.listed !== false, split: rotation.suffixStart, key: rotation.key,
  };
}

/** One posting (`enumeratePostings`' item) as a row: a RECORD's, so it carries the record's id; the term drawn by `display`, as the term list draws it. */
export function postingRow(posting, display) {
  return { id: posting.id, term: posting.term, shown: display(posting.term), frequency: posting.frequency ?? null, positions: posting.positions ?? null };
}

/** The ids of a session id set, as an array. */
export function idsOf(list) { return Array.isArray(list) ? list : typeof list?.toArray === 'function' ? list.toArray() : list?.ids ?? (list ? [...list] : []); }

/**
 * A SchemaType scope: the type's records (its files AND their pieces, SPEC "Query surface", Common OQ-C1), as the session finds a term's ids within it
 * (`findIds(field, term, { schemaType })`): `ids(field, term)` that set, `count(field, term)` its size. The set is the session's to work out.
 */
export function schemaScope(session, type) {
  const within = (field, term, signal) => session.findIds(field, term, { schemaType: type, signal });
  return {
    type,
    ids: within,
    count: async (field, term, signal) => (await within(field, term, signal)).size,
  };
}
