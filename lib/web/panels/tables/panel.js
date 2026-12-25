/**
 * <pitch>
 * The TABLES view (port of Views/TablesView.cs): what the store holds, as tables. Each table and its indexes down the left; the selected
 * one's rows in columns on the right; an index's TERMS with their record counts, sought by typing a prefix; and the records carrying one
 * term. «an index is a thing to look at and not only a thing that makes queries fast».
 * </pitch>
 * <pledge>
 * Read through the SESSION (src/session/session.js): its record types, its indexed fields, records in id order, terms and their ids, a term's ids
 * within a type scope (`findIds(field, term, { schemaType })`, 2026-10-30). Corpus ids are the session's strings; a customer-defined table's rows
 * come from `session.tables` with that table's own ids until the tables interface (SPEC "What the display does not do"). The checklist is
 * docs/BEHAVIOR.Tables.md; where the web departs from the model, README.md here.
 * </pledge>
 */
//
// THE RIGHT PANE IS A STREAMING WINDOW. Rows arrive a page at a time from a cursor (sources.js) — a small first page, «a screenful arrives
// at once and the rest pages in behind it», then larger ones as the selection or the visible window nears the loaded end — and the DOM holds
// only the rows in view plus an overscan, however many have been loaded. Nothing materialises a whole table or a whole index.
// COLUMN WIDTHS COME FROM THE PAGE IN HAND, capped so one long text field cannot push the rest off; the columns past the edge are reached
// BY COLUMNS (← →), the `#` column staying put so a scrolled table can still say which row this is.
// EVERY NEW ROW IS A NEW QUESTION: selecting another table or index starts a new generation whose signal aborts the previous one (latest
// wins), and a page that lands for an older generation is dropped.
// HISTORY (Common §5.2 rule 7): what the right pane shows is an entry of the browser's history (`#tab=tables&field=…&seek=…&term=…&row=…
// &record=…`). Choosing a table or an index, a term's records, the first letter of a seek, and a record panel each push one (a walk down the
// left list by keys is ONE entry); moving the selection and further typing rewrite it. ESC's steps are Back when the entry behind is that
// step (it always is, unless the page opened there cold).
//
// See README.md in this directory for every place the web departs from the model, and docs/BEHAVIOR.Tables.md for the checklist.

import { registerPanel } from '../../shell/explorer.js';
import * as core from '../../core/index.js';
import * as cells from './cells.js';
import { EntrySource, IdListSource, TermSource, StreamSource, rotationRow, postingRow, schemaScope } from './sources.js';
import { openLayer, recordLines } from './record.js';
import * as runtime from './runtime.js';
import { addStylesheet } from '../../shell/stylesheet.js';

/** The first page after any reset (FirstPageSize): SMALL ON PURPOSE, so a narrow prefix or a big table answers at once. */
export const FIRST_PAGE_SIZE = 64;
/** Every later page (RecordPageSize). */
export const PAGE_SIZE = 200;
/** The next page is asked for when the selection or the visible window comes this close to the loaded end (RecordPrefetchRows). */
export const PREFETCH_ROWS = 100;
/** Typing is a SEEK, debounced (_NarrowDelay): seven letters would otherwise start seven scans and cancel six of them. */
export const NARROW_DELAY_MS = 250;
/** A load shorter than this shows no activity note at all rather than blinking one on and off (_NoteDelay). */
export const NOTE_DELAY_MS = 250;
/** Widths are measured over this many loaded rows. */
export const WIDTH_SAMPLE_ROWS = 200;
/** A sideways wheel notch moves this many columns (WheelColumns). */
export const WHEEL_COLUMNS = 3;
/** At most this many indexes are listed under one table (IndexSummaryLimit). */
export const INDEX_SUMMARY_LIMIT = 500;
/** The part of the left pane's width the table list takes (LeftPercent). */
export const LEFT_PERCENT = 28;
/** Rows drawn above and below the visible window, in screens: the DOM stays bounded at about three screens. */
const OVERSCAN_SCREENS = 1;
/** The most pages a restore reads to put the selection back where it was (a bound, not a promise). */
const MAX_RESTORE_PAGES = 64;

/** What the wildcard index's row is called (WildcardRowName): parenthesized, so it cannot be mistaken for a field of that name. */
export const WILDCARD_ROW_NAME = '(wildcard)';
/** A session that cannot say which optional text indexes it keeps keeps none it can show: no wildcard row and no postings rows, rather than empty ones. */
const NO_TEXT_INDEXES = Object.freeze({ wildcard: false, frequency: false, phrase: false });
/** The right pane's states that list what the store COMPUTES and are sought by typing (the seek line shows): terms, rotations, postings. */
const SEEKING_MODES = new Set(['terms', 'rotations', 'postings']);

const LOADING_ROW = '    (loading…)';
const ORDER_NOTE = 'order is: this reader\'s own (the session entry\'s fields); # is the record\'s own id and stays in place when scrolling.';

// The stylesheet is waited for before the first page is read: without it the records list is not yet a bounded scroll box, every row
// "is visible", and the near-end rule would page in far more than a screenful. Bounded: a sheet that never loads stops the wait.
const STYLESHEET_WAIT_MS = 3000;
let stylesheet = null;
// Linked once, or found inline in the single-file build (shell/stylesheet.js).
function ensureStylesheet() {
  if (stylesheet) return stylesheet;
  const loaded = addStylesheet(document, new URL('./tables.css', import.meta.url).href);
  stylesheet = new Promise((resolve) => {
    const t = setTimeout(resolve, STYLESHEET_WAIT_MS);
    loaded.then(() => { clearTimeout(t); resolve(); });
  });
  return stylesheet;
}

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

const plainKey = (e) => !e.altKey && !e.ctrlKey && !e.metaKey;

class TablesPanel {
  constructor(ctx) {
    this.ctx = ctx;
    this.session = ctx.session;
    this.crumbs = new core.BreadcrumbCache(this.session);
    this.maxId = 0;              // the longest id seen so far (the # column's width), never an id computed from counts
    // left pane
    this.leftRows = [];
    this.leftSel = -1;
    // right pane
    this.mode = 'none';          // 'table' | 'terms' | 'narrowed' | 'rotations' | 'postings' | 'none'
    this.narrowed = null;        // { term, shown } while narrowed
    this.scopeType = null;       // a SchemaType value the reader crossed from
    this.scope = null;           // its id filter (the type's universe, never materialised), built lazily
    this.shownPrefix = '';       // the prefix the current term list was read with (the title's)
    this.columns = [];
    this.rows = [];
    this.done = true;
    this.loading = false;
    this.message = '';
    this.sel = 0;
    this.colStart = 0;
    this.widths = [];
    this.gen = 0;
    this.source = null;
    this.seekTimer = 0;
    this.paneChars = 80;
    this.rowHeight = 20;
    this.visibleRows = 20;
    this.lastFocus = 'left';
    this.layer = null;
    this.stats = { enumerations: 0, pages: [] };
    this.wheelAcc = 0;
    this.drawn = { first: -1, last: -1, key: '' };
    this.counted = new Map();    // table name -> the exact record count learned since the listing (C, or paging it to its end)
    this.counting = null;        // the table a count is running for
    this.build();
    this.listTables();
  }

  // ---- DOM ------------------------------------------------------------------------------------------------------------------------

  build() {
    const root = this.root = el('div', 'tables');
    root.style.setProperty('--tables-left', `${LEFT_PERCENT}%`);

    const left = el('section', 'tables-left');
    left.append(el('div', 'tables-pane-title', 'tables'));
    this.leftList = el('div', 'tables-list cf-mono');
    this.leftList.tabIndex = 0;
    this.leftList.setAttribute('role', 'listbox');
    this.leftList.setAttribute('aria-label', 'tables and indexes');
    left.append(this.leftList);

    const right = this.rightPane = el('section', 'tables-right');
    const titleRow = el('div', 'tables-pane-title tables-right-title');
    this.titleEl = el('span', 'tables-title');
    this.colNoteEl = el('span', 'tables-colnote');
    const columnsButton = el('button', 'tables-button tables-columns-button', 'columns');
    columnsButton.type = 'button';
    columnsButton.title = 'what the index declared and why the columns are in this order (O)';
    columnsButton.tabIndex = -1;
    columnsButton.addEventListener('click', () => this.columnsReport());
    titleRow.append(this.titleEl, this.colNoteEl, columnsButton);

    this.headerEl = el('div', 'tables-header cf-mono');
    this.headerEl.setAttribute('aria-hidden', 'true');

    this.seekBox = el('div', 'tables-seek cf-mono');
    this.seekLabel = el('span', 'tables-seek-label');
    this.seekInput = el('input', 'tables-seek-input');
    Object.assign(this.seekInput, { type: 'text', spellcheck: false, autocomplete: 'off' });
    this.seekInput.setAttribute('aria-label', 'seek a term by its first letters');
    this.seekBox.append(this.seekLabel, this.seekInput);
    this.seekBox.hidden = true;

    this.records = el('div', 'tables-records cf-mono');
    this.records.tabIndex = 0;
    this.records.setAttribute('role', 'listbox');
    this.records.setAttribute('aria-label', 'records');
    this.spacer = el('div', 'tables-spacer');
    this.windowEl = el('div', 'tables-window');
    this.records.append(this.spacer, this.windowEl);
    this.measureEl = el('span', 'tables-measure cf-mono', '0000000000');
    this.measureEl.setAttribute('aria-hidden', 'true');

    right.append(titleRow, this.headerEl, this.seekBox, this.records, this.measureEl);
    root.append(left, right);

    // ---- events ----
    this.leftList.addEventListener('click', (e) => {
      const row = e.target.closest?.('.tables-left-row');
      if (row) {
        const i = Number(row.dataset.index);
        if (i !== this.leftSel) this.remember();
        this.selectLeft(i);
      }
      this.leftList.focus({ preventScroll: true });
    });
    this.leftList.addEventListener('dblclick', (e) => {
      if (e.target.closest?.('.tables-left-row')) this.focusStop('records');
    });
    this.records.addEventListener('click', (e) => {
      const row = e.target.closest?.('.tables-row');
      if (row && row.dataset.index !== undefined) this.select(Number(row.dataset.index), { reveal: false });
      if (this.ownerDocument.activeElement !== this.seekInput || !this.seeking) this.records.focus({ preventScroll: true });
    });
    this.records.addEventListener('dblclick', (e) => {
      const row = e.target.closest?.('.tables-row');
      if (!row || row.dataset.index === undefined) return;
      this.select(Number(row.dataset.index), { reveal: false });   // select first, activate second
      this.activate();
    });
    this.records.addEventListener('scroll', () => this.drawRows());
    right.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.seekInput.addEventListener('input', () => this.scheduleSeek());
    root.addEventListener('focusin', (e) => {
      if (e.target === this.leftList) this.lastFocus = 'left';
      else if (e.target === this.seekInput) this.lastFocus = 'seek';
      else if (e.target === this.records) this.lastFocus = 'records';
    });
    // F2 is claimed by the shell on `document`; this panel's own listener runs first, so a search started from HERE is scoped by where the
    // reader stands (ExplorerApp.NewSearch: «SCOPED BY WHATEVER IS ON TOP»). The shell skips a key already defaultPrevented.
    root.addEventListener('keydown', (e) => {
      if (e.key === 'F2' && plainKey(e) && !e.shiftKey && !this.layer) { e.preventDefault(); this.scopedSearch(); }
    });
    this.resizer = new ResizeObserver(() => this.measure());
    this.resizer.observe(this.records);
  }

  get ownerDocument() { return this.root.ownerDocument; }

  // ---- the left pane ------------------------------------------------------------------------------------------------------------

  listTables() {
    const session = this.session;
    const stats = session.stats ?? {};
    this.leftList.replaceChildren(el('div', 'tables-left-placeholder', 'reading the tables…'));
    // THE STORE'S OTHER TABLES (GetTableSummariesAsync): its customer-defined tables by name, then the schemas and the trees, which describe the store rather than
    // hold its data. A customer-defined table arrives UNCOUNTED, as the model's does (counting one reads every record of it; C counts it).
    const listing = this.listRuntimeTables();
    if (listing.note) this.ctx.status.set(`note: ${listing.note.split('\n')[0]}`);
    const others = listing.rows.some((r) => r.table.kind === 'runtime');
    if (stats.records === 0 && !others) {
      this.leftRows = [];
      this.leftList.replaceChildren(el('div', 'tables-left-placeholder', '(no tables — this index holds no documents)'));
      this.setMode('none', '');
      return;
    }
    // The record TYPES the store holds (a corpus store holds one, `document`); each is a table of its records in id order. A corpus with no records is no
    // row at all (CorpusTableAsync: «an always-present row reading "0 records" would be a permanent piece of furniture describing nothing»).
    const tables = (stats.records === 0 ? [] : session.types ?? []).map((t) => ({ name: t.name, count: t.count ?? null, kind: 'entries', columns: cells.ENTRY_COLUMNS }));
    if (tables.length === 0 && !others) {
      // Say what WAS seen, so an unexpected answer explains itself.
      const known = (n) => (Number.isFinite(n) ? cells.n0(n) : '?');
      this.leftList.replaceChildren(el('div', 'tables-left-placeholder',
        `(no tables in this store — it holds ${known(stats.pieces)} pieces in ${known(stats.documents)} documents and ${cells.n0(session.fields().length)} indexes)`));
      this.setMode('none', '');
      return;
    }
    this.leftRows = tables.map((table) => ({ kind: 'table', key: `table:${table.name}`, table }));
    this.leftRows.push(...listing.rows);
    this.drawLeft();
    this.selectLeft(0);
    // THE INDEXES COME SECOND, as in the model: they are inserted under their table a moment after the tables list, and the selection is
    // carried across BY NAME, so a reader who has already moved is not moved back. The whole list is the session's once loadFields() has
    // finished (the store discovers its map entries — Json.<key>, Headings.<n> — with a walk of its index; fields() alone is what it knew at
    // open); a failed discovery lists what is known. A customer-defined table's are one descent per indexed path of its index.
    const listed = Promise.resolve(typeof this.session.loadFields === 'function' ? this.session.loadFields({ signal: this.ctx.signal }) : null);
    const runtimeIndexes = Promise.all(listing.rows.filter((r) => r.table.kind === 'runtime' || r.table.kind === 'sphere')
      .map((r) => r.table.runtime.indexes({ signal: this.ctx.signal }).then((indexes) => ({ row: r, indexes }), (error) => ({ row: r, error }))));
    Promise.all([listed.catch(() => {}), runtimeIndexes]).then(([, lists]) => { if (!this.ctx.signal.aborted) this.insertIndexes(lists); }, () => {});
  }

  /** The session's customer-defined tables and its two derived ones as left-pane rows (none on a session without `tables`). */
  listRuntimeTables() {
    const tables = this.session.tables;
    if (!tables) return { rows: [], note: null };
    let listing;
    try { listing = tables.list(); } catch (e) { return { rows: [], note: `could not list the store's tables: ${e?.message ?? e}` }; }
    // A SPHERE is a row of its own (decision 28), named as itself and marked as one; its records are counted from its typeId terms a moment after the listing.
    const rows = listing.tables.map((t) => ({
      kind: 'table', key: `table:${t.name}`,
      table: { name: t.name, display: t.kind === 'sphere' ? `${t.sphere}  [sphere]` : t.name, count: null, kind: t.kind, runtime: t, fieldCount: t.fieldCount },
    }));
    for (const row of rows.filter((r) => r.table.kind === 'sphere')) {
      row.table.runtime.count({ signal: this.ctx.signal }).then((n) => { if (!this.ctx.signal.aborted) this.learnCount(row.table.name, n); }, () => {});
    }
    let schemaRows = [];
    try { schemaRows = tables.schemaRows(); } catch { schemaRows = []; }
    rows.push({ kind: 'table', key: `table:${runtime.SCHEMAS_TABLE}`, table: { name: runtime.SCHEMAS_TABLE, count: schemaRows.length, kind: 'schemas', fieldCount: runtime.SCHEMA_COLUMNS.length, rows: schemaRows } });
    // THE TREES ARE PROBED, not listed (a static host cannot list a folder), so they are counted when they are opened rather than to draw this row.
    rows.push({ kind: 'table', key: `table:${runtime.TREES_TABLE}`, table: { name: runtime.TREES_TABLE, count: null, kind: 'trees', fieldCount: runtime.TREE_COLUMNS.length } });
    return { rows, note: listing.note };
  }

  insertIndexes(runtimeLists = []) {
    this.insertRuntimeIndexes(runtimeLists);
    const owner = this.leftRows.findIndex((r) => r.kind === 'table' && r.table.kind === 'entries');
    if (owner < 0) { this.finishIndexes(); return; }
    const table = this.leftRows[owner].table;
    // The indexes the session lists for this type (a single-type store lists them all under it).
    const fields = this.session.fields().filter((f) => !f.type || f.type === table.name || this.session.types.length <= 1);
    const cut = fields.length > INDEX_SUMMARY_LIMIT;
    const selectedKey = this.leftRows[this.leftSel]?.key;
    // THE OPTIONAL TEXT INDEXES ARE TABLES TOO (the model's KeptTextIndexes): each word index's postings BESIDE the index they read — the frequency
    // and phrase data have no family of their own to list apart — and the wildcard rotations after the indexes. A table keeping none lists neither.
    const kept = this.keptTextIndexes();
    const rows = [];
    for (const field of fields.slice(0, INDEX_SUMMARY_LIMIT)) {
      rows.push({ kind: 'index', key: `index:${field.path}`, table, field });
      if (kept.frequency && field.kind === 'word') rows.push({ kind: 'postings', key: `postings:${field.path}`, table, field, phrase: kept.phrase });
    }
    if (kept.wildcard) rows.push({ kind: 'wildcard', key: `wildcard:${table.name}`, table });
    this.leftRows.splice(owner + 1, 0, ...rows);
    if (cut) this.ctx.status.set(`${table.name} has more indexed fields than one listing shows — showing the first ${cells.n0(INDEX_SUMMARY_LIMIT)}`);
    const back = this.leftRows.findIndex((r) => r.key === selectedKey);
    if (back >= 0) this.leftSel = back;
    this.finishIndexes();
  }

  /**
   * Each customer-defined table's indexes under it (GetIndexSummariesAsync), with a word index's postings beside it and the wildcard rotations after them where the
   * store keeps those indexes (the model's per-table KeptTextIndexes). The selection is carried across by key.
   */
  insertRuntimeIndexes(lists) {
    const selectedKey = this.leftRows[this.leftSel]?.key;
    for (const { row, indexes, error } of lists) {
      const owner = this.leftRows.indexOf(row);
      if (owner < 0) continue;
      if (error) { if (!core.isAbortError(error)) this.ctx.status.error(`could not list the indexes of ${row.table.display ?? row.table.name}: ${error?.message ?? error}`); continue; }
      const table = row.table;
      // WHAT THIS TABLE KEEPS (the model's per-table KeptTextIndexes): a sphere's row keeps none of its own, its members do.
      const kept = { ...NO_TEXT_INDEXES, ...(table.runtime.kept ?? {}) };
      const rows = [];
      for (const index of indexes) {
        const field = { path: index.path, kind: index.kind };
        rows.push({ kind: 'index', key: `tindex:${table.name}:${index.path}`, table, field });
        if (kept.frequency && index.kind === runtime.WORDS_INDEX_KIND) rows.push({ kind: 'postings', key: `tpostings:${table.name}:${index.path}`, table, field, phrase: kept.phrase });
      }
      if (indexes.length >= INDEX_SUMMARY_LIMIT) this.ctx.status.set(`${table.name} has more indexed fields than one listing shows — showing the first ${cells.n0(INDEX_SUMMARY_LIMIT)}`);
      if (kept.wildcard) rows.push({ kind: 'wildcard', key: `wildcard:${table.name}`, table });
      this.leftRows.splice(owner + 1, 0, ...rows);
    }
    const back = this.leftRows.findIndex((r) => r.key === selectedKey);
    if (back >= 0) this.leftSel = back;
  }

  finishIndexes() {
    this.drawLeft();
    this.indexesListed = true;
    // A context named before the indexes were listed (a reload on an index, a pasted link) is put on screen now that its row exists.
    const pending = this.pendingRestore;
    this.pendingRestore = null;
    if (pending) this.restore(pending);
  }

  /** Which optional text indexes the session keeps; none when it cannot say (or answers with an error), so such a table simply lists no such rows. */
  keptTextIndexes() {
    try {
      return typeof this.session.keptTextIndexes === 'function' ? { ...NO_TEXT_INDEXES, ...this.session.keptTextIndexes() } : NO_TEXT_INDEXES;
    } catch {
      return NO_TEXT_INDEXES;
    }
  }

  leftLabel(row) {
    if (row.kind === 'table') {
      const fields = row.table.fieldCount ?? (row.table.columns ?? []).filter((c) => c !== cells.ID_COLUMN).length;
      // A store that cannot count a type cheaply says nothing rather than a wrong number («"0 rec" for "not counted" would be a lie about the data»);
      // a count learned since (C, or paging the table to its end) is said.
      const known = this.counted?.get(row.table.name) ?? row.table.count;
      const count = Number.isFinite(known) ? `${cells.n0(known)} rec, ` : '';
      return `${row.table.display ?? row.table.name}  (${count}${fields} fld)`;
    }
    if (row.kind === 'postings') return `  · ${row.field.path}  [postings: ${row.phrase ? 'tf+positions' : 'tf'}]`;
    if (row.kind === 'wildcard') return `  · ${WILDCARD_ROW_NAME}  [rotations]`;
    return `  · ${row.field.path}  [${row.field.kind}]`;
  }

  drawLeft() {
    const frag = document.createDocumentFragment();
    this.leftRows.forEach((row, i) => {
      const item = el('div', `tables-left-row cf-row is-${row.kind}`);
      item.setAttribute('role', 'option');
      item.dataset.index = String(i);
      item.dataset.key = row.key;
      item.id = `tables-left-${i}`;
      item.append(el('span', 'tables-left-label', this.leftLabel(row)));
      if (row.kind === 'index') {
        // A term count only when the session knows it cheaply (`FieldInfo.terms`; a store's listing has none): nothing rather than 0.
        const terms = Number.isFinite(row.field.terms) ? `${cells.n0(row.field.terms)} terms` : '';
        item.append(el('span', 'tables-left-count', terms));
        item.title = `${row.field.path}: ${row.field.kind} index${row.field.valueType ? ` of ${row.field.valueType} values` : ''}${terms ? `, ${terms}` : ''}`;
      } else if (row.kind === 'postings') {
        item.title = `${row.field.path}: every posting of its terms, with each record's frequency${row.phrase ? ' and positions' : ''} (the frequency${row.phrase ? ' and phrase indexes' : ' index'})`;
      } else if (row.kind === 'wildcard') {
        item.title = `${row.table.name}: the wildcard index, every rotation of every text term; typing lists every term containing it`;
      }
      if (i === this.leftSel) { item.setAttribute('aria-selected', 'true'); item.classList.add('is-selected'); }
      frag.append(item);
    });
    this.leftList.replaceChildren(frag);
    if (this.leftSel >= 0) this.leftList.setAttribute('aria-activedescendant', `tables-left-${this.leftSel}`);
    this.leftList.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }

  /** Selecting a row loads it at once (every selection change; latest wins). «A NEW ROW IS A NEW QUESTION.» */
  selectLeft(i, { state } = {}) {
    if (i < 0 || i >= this.leftRows.length) return false;
    const row = this.leftRows[i];
    this.leftSel = i;
    this.drawLeft();
    clearTimeout(this.seekTimer);
    if (state) {
      this.seekInput.value = state.prefix ?? '';
      this.narrowed = state.narrowed ?? null;
      this.setScopeType(state.scopeType ?? null);
      this.colStart = state.colStart ?? 0;
    } else {
      this.seekInput.value = '';
      this.narrowed = null;
      // A SCHEMA TYPE is a place the reader is still in: moving to another index of the same table keeps it; a table drops it.
      if (row.kind === 'table') this.setScopeType(null);
      this.colStart = 0;
    }
    this.reset({ select: state?.sel ?? 0, scrollTop: state?.scrollTop, selectTerm: state?.selectTerm ?? null });
    return true;
  }

  /** Whether the right pane lists what the store computes, sought by typing: an index's terms, the wildcard rotations, a word index's postings. */
  get seeking() { return SEEKING_MODES.has(this.mode); }

  setScopeType(type) {
    if (this.scopeType === type) return;
    this.scopeType = type;
    this.scope = null;
  }

  get leftRow() { return this.leftRows[this.leftSel] ?? null; }
  /** The table that owns what the right pane shows (an index's is document). */
  get ownerTable() { return this.leftRow?.table ?? null; }

  // ---- the right pane: states and loading ------------------------------------------------------------------------------------------

  setMode(mode, message) {
    this.mode = mode;
    this.rows = [];
    this.done = true;
    this.message = message;
    this.columns = [];
    this.widths = [];
    this.drawRight();
  }

  /** Starts a new generation for the current left row / narrowing / prefix: a new source, the first page, and the old one abandoned. */
  reset({ select = 0, scrollTop, selectTerm = null } = {}) {
    const row = this.leftRow;
    ++this.gen;
    this.signal = this.ctx.latest('rows');
    this.rows = [];
    this.done = false;
    this.loading = false;
    this.sel = 0;
    this.wantSel = select > 0 ? select : 0;
    this.wantTerm = selectTerm;
    this.restorePages = 0;
    this.wantScroll = scrollTop;
    this.records.scrollTop = 0;
    // The prefix the rows on screen were read with (the entry's seek=): a letter typed but not yet sought is not yet a context.
    this.appliedPrefix = row && row.kind !== 'table' ? this.seekInput.value : '';
    this.changed();
    const session = this.session;
    if (!row) { this.setMode('none', ''); return; }
    const t = row.table.runtime ?? null;   // a customer-defined table's reader (src/store/tables.js RuntimeTable), null for the corpus and the derived tables
    // A runtime or derived table's cells are SELECTED TEXT drawn by kind (TableValueFormat.TextCell); the corpus's are its entry's values.
    this.texts = t || row.table.kind === 'schemas' || row.table.kind === 'trees' ? runtime.runtimeTexts : cells.textsOf;
    const sphere = t?.kind === 'sphere' ? t : null;
    if (row.kind === 'table') {
      this.mode = 'table';
      if (row.table.kind === 'entries') {
        this.columns = cells.entryColumns(row.table.columns);
        this.source = new EntrySource(session);
      } else if (sphere) {
        this.columns = runtime.runtimeColumns(sphere);
        this.source = new runtime.SphereRowSource(sphere);
      } else if (t) {
        this.columns = runtime.runtimeColumns(t);
        this.source = new runtime.RuntimeRowSource(t, this.columns);
      } else if (row.table.kind === 'schemas') {
        this.columns = runtime.derivedColumns(runtime.SCHEMA_COLUMNS);
        this.source = new runtime.DerivedSource(async () => row.table.rows ?? []);
      } else if (row.table.kind === 'trees') {
        this.columns = runtime.derivedColumns(runtime.TREE_COLUMNS);
        this.source = new runtime.DerivedSource((signal) => session.tables.treeRows({ signal }));
      } else {
        this.columns = [];
        this.source = null;
      }
      this.message = this.source ? 'reading the records…' : `(this reader does not know a “${row.table.kind}” table)`;
    } else if (row.kind === 'wildcard') {
      this.mode = 'rotations';
      this.columns = cells.rotationColumns();
      this.source = this.rotationSource(this.seekInput.value, t);
      this.message = 'reading the rotations…';
    } else if (row.kind === 'postings') {
      this.mode = 'postings';
      this.columns = cells.postingColumns(row.phrase);
      this.source = this.postingSource(row.field.path, this.seekInput.value, t);
      this.message = 'reading the postings…';
    } else if (this.narrowed) {
      this.mode = 'narrowed';
      if (sphere) {
        this.columns = runtime.runtimeColumns(sphere);
        this.source = new runtime.SphereTermRowSource(sphere, row.field.path, this.narrowed.term);
      } else if (t) {
        this.columns = runtime.runtimeColumns(t);
        this.source = new runtime.RuntimeTermRowSource(t, this.columns, row.field.path, this.narrowed.term);
      } else {
        this.columns = cells.entryColumns(row.table.columns);
        this.source = this.narrowedSource(row.field.path, this.narrowed.term);
      }
      this.message = 'reading the records…';
    } else {
      this.mode = 'terms';
      this.columns = cells.termColumns();
      this.texts = cells.textsOf;
      this.source = t ? this.runtimeTermSource(t, row.field.path, this.seekInput.value) : this.termSource(row.field.path, this.seekInput.value);
      this.message = 'reading the terms…';
    }
    if (this.mode === 'rotations' || this.mode === 'postings') this.texts = cells.textsOf;
    this.measureWidths();
    if (!this.seeking && this.ownerDocument.activeElement === this.seekInput) this.records.focus({ preventScroll: true });
    this.drawRight();
    if (this.source) this.loadMore();
    else this.done = true;
  }

  /** What the reader typed as a stored prefix of `path`'s terms: translated by the field's kind, lower-cased for a word field. */
  storedPrefixOf(path, typed) {
    const kind = core.termKindOf(this.session.field(path) ?? path);
    const prefix = core.toStoredPrefix(kind, typed ?? '') ?? '';
    // A word field holds lowercased tokens; the reader's capitals would otherwise seek nothing (the same rule as the suggestions, SPEC).
    return this.session.isWordField(path) ? prefix.toLowerCase() : prefix;
  }

  /** How a term of `path` is drawn: query text of its written form, and never blank. */
  termDisplay(path) {
    const kind = core.termKindOf(this.session.field(path) ?? path);
    return (term) => (term === '' ? '(empty)' : core.encode(core.formatTerm(kind, term)));
  }

  termSource(path, typed) {
    const prefix = this.storedPrefixOf(path, typed);
    this.shownPrefix = typed ?? '';
    const display = this.termDisplay(path);
    const onEnumerate = () => { this.root.dataset.termReads = String(++this.stats.enumerations); };
    const scoped = !!this.scopeType;
    const inner = { current: null };
    // The scope is built once, on the first page, so choosing a row never awaits.
    return this.lazySource(async () => {
      const scope = scoped ? this.ensureScope() : null;
      inner.current = new TermSource(this.session, path, prefix, { scope, display, onEnumerate });
      return inner.current;
    });
  }

  // THE IDS COME FROM THE INDEX ENTRY — findIds(field, storedTerm) — «not from a condition spelling the term again, which would encode an
  // already-encoded term and match nothing». Inside a scope type the records are those OF that type (the SchemaType index itself excepted:
  // its postings ARE the type).
  narrowedSource(path, term) {
    return this.lazySource(async (signal) => {
      const ids = this.scopeType && path !== 'SchemaType' ? await this.ensureScope().ids(path, term, signal) : await this.session.findIds(path, term, { signal });
      return new IdListSource(this.session, ids);
    });
  }

  // THE WILDCARD INDEX's rows. THE TYPING IS A FRAGMENT, not a term prefix: the rotations starting with it are every term CONTAINING it, which is the
  // question the index exists to answer, and the store seeks it once per field. LOWERED, as a word pattern is lowered, because the words it rotates
  // are stored lower-cased and a fragment typed in capitals would find none of them.
  rotationSource(typed, table = null) {
    this.shownPrefix = typed ?? '';
    const fragment = core.toLowerInvariant(typed ?? '');
    if (table) return new StreamSource((signal) => table.rotations(fragment, { signal }), rotationRow);
    return new StreamSource((signal) => this.session.enumerateRotations(fragment, { signal }), rotationRow);
  }

  // A word index's POSTINGS: one row per posting, term by term in the index's order and sought by typing as the term list is. A POSTING IS A
  // RECORD'S, so the row carries that record's id.
  postingSource(path, typed, table = null) {
    this.shownPrefix = typed ?? '';
    if (table) {
      return new StreamSource((signal) => table.postings(path, table.storedPrefix(path, typed ?? ''), { signal }), (p) => postingRow(p, (term) => runtime.displayTerm(table, path, term)));
    }
    const display = this.termDisplay(path);
    return new StreamSource((signal) => this.session.enumeratePostings(path, this.storedPrefixOf(path, typed), { signal }), (p) => postingRow(p, display));
  }

  // A runtime index's terms: what the reader typed encoded back the way the index stores the field's kind (TermDisplay.ToStoredPrefix), so typing
  // `2026` into a date index asks for terms that begin with that year.
  runtimeTermSource(table, path, typed) {
    this.shownPrefix = typed ?? '';
    const onEnumerate = () => { this.root.dataset.termReads = String(++this.stats.enumerations); };
    return new runtime.RuntimeTermSource(table, path, table.storedPrefix(path, typed ?? ''), { onEnumerate });
  }

  lazySource(make) {
    let inner = null;
    return {
      get done() { return inner ? inner.done : false; },
      async page(n, signal) {
        if (!inner) inner = await make(signal);
        return inner.page(n, signal);
      },
    };
  }

  ensureScope() {
    if (!this.scopeType) return null;
    if (!this.scope || this.scope.type !== this.scopeType) this.scope = schemaScope(this.session, this.scopeType);
    return this.scope;
  }

  /** Pulls the next page. One load in flight at a time; a page for an older generation is dropped. */
  async loadMore() {
    if (this.loading || this.done || !this.source) return;
    const gen = this.gen, signal = this.signal, source = this.source;
    const n = this.rows.length === 0 ? FIRST_PAGE_SIZE : PAGE_SIZE;
    const what = this.noun;
    this.loading = true;
    const promise = source.page(n, signal);
    const settled = promise.then(() => {}, () => {});
    // The activity note only for a load that is actually slow: «the common fast page shows nothing at all».
    const note = setTimeout(() => {
      if (gen === this.gen && !signal.aborted) {
        const loaded = this.rows.length;
        this.ctx.status.busy(settled, loaded > 0 ? `loading ${what}… ${cells.n0(loaded)} loaded` : `loading ${what}`);
      }
    }, NOTE_DELAY_MS);
    settled.then(() => clearTimeout(note));
    let page;
    try {
      page = await promise;
    } catch (e) {
      if (gen !== this.gen) return;
      this.loading = false;
      if (core.isAbortError(e)) return;
      // A stream that faulted is DONE: an automatic prefetch must never hammer a broken enumerator. What loaded stays on screen.
      this.done = true;
      const name = this.ownerTable?.name ?? 'the table';
      if (this.rows.length === 0) this.message = `could not read ${name}: ${e?.message ?? e}`;
      else this.ctx.status.error(`could not read more of ${name}: ${e?.message ?? e}`);
      this.drawRight();
      return;
    }
    if (gen !== this.gen) return;
    this.loading = false;
    this.stats.pages.push(`${n}:${page.length}`);
    this.root.dataset.pages = this.stats.pages.slice(-8).join(',');
    let widest = this.maxId;
    const texts = this.texts ?? cells.textsOf;
    for (const row of page) {
      row.texts = texts(this.columns, row);
      this.rows.push(row);
      if (row.id !== undefined && row.id !== null && String(row.id).length > String(widest).length) widest = row.id;
    }
    // A longer id than any seen re-measures the # column (ids ascend within a table, so this settles after the first page or two). Only the length of
    // an id is read: an id is the session's string, never a number to compare.
    const idGrew = String(widest).length > String(this.maxId).length;
    this.maxId = widest;
    this.done = source.done;
    // PAGING A TABLE TO ITS END COUNTS IT, as the model's view learns it: the row's label says so from then on.
    const owner = this.ownerTable;
    if (this.done && this.mode === 'table' && owner && !Number.isFinite(owner.count) && !this.counted.has(owner.name)) this.learnCount(owner.name, this.rows.length);
    if (this.rows.length === 0 && this.done) {
      this.message = this.emptyLabel;
    } else this.message = '';
    if (this.rows.length - page.length < WIDTH_SAMPLE_ROWS || idGrew) this.measureWidths();
    // Coming back from a term's records puts the selection back on that term (a Web decision: the model re-reads from the top).
    if (this.wantTerm !== null && this.mode === 'terms') {
      const at = this.rows.findIndex((r) => r.term === this.wantTerm);
      if (at >= 0 || this.done || ++this.restorePages > MAX_RESTORE_PAGES) {
        this.wantTerm = null;
        if (at >= 0) { this.sel = at; this.reveal(); }
      } else {
        this.drawRight();
        this.loadMore();
        return;
      }
    }
    // A restore asked for a row further down: keep reading (bounded) until it is loaded, then put the selection there.
    if (this.wantSel > 0) {
      if (this.wantSel < this.rows.length || this.done || ++this.restorePages > MAX_RESTORE_PAGES) {
        this.sel = Math.min(this.wantSel, this.rowCount() - 1);
        this.wantSel = 0;
        if (this.wantScroll !== undefined) { this.records.scrollTop = this.wantScroll; this.wantScroll = undefined; } else this.reveal();
      } else {
        this.drawRight();
        this.loadMore();
        return;
      }
    }
    this.drawRight();
    this.nearEnd();
  }

  /** What the right pane's rows are called, for its activity notes (TablesView.Noun). */
  get noun() {
    switch (this.mode) {
      case 'terms': return 'terms';
      case 'rotations': return 'rotations';
      case 'postings': return 'postings';
      default: return 'records';
    }
  }

  /** What an empty right pane says (TablesView.EmptyLabel). */
  get emptyLabel() {
    switch (this.mode) {
      case 'terms': return '(no terms under this index)';
      case 'rotations': return '(no rotations: none stored yet, or none start with that)';
      case 'postings': return '(no postings under this index)';
      default: return '(no records in this table)';
    }
  }

  /** Rows the list shows: the loaded rows, plus the `(loading…)` tail while more may arrive. */
  rowCount() { return this.rows.length + (this.done ? 0 : 1); }

  // Near-end paging: from keys, clicks, wheel scrolls or a taller pane alike.
  nearEnd() {
    if (this.done || this.loading) return;
    // Never more than a window's height: a list that is not (yet) a bounded scroll box must not count its whole length as "visible".
    const view = Math.min(this.records.clientHeight, this.ownerDocument.defaultView?.innerHeight ?? this.records.clientHeight);
    const lastVisible = Math.floor((this.records.scrollTop + view) / this.rowHeight);
    if (Math.max(this.sel, lastVisible) >= this.rows.length - PREFETCH_ROWS) this.loadMore();
  }

  // ---- measuring and laying out columns ------------------------------------------------------------------------------------------

  measure() {
    const ch = this.measureEl.getBoundingClientRect().width / 10;
    const width = this.records.clientWidth;
    if (!(ch > 0) || !(width > 0)) return;   // hidden: measure again when shown
    const probe = this.windowEl.querySelector('.tables-row');
    const rowHeight = probe ? probe.getBoundingClientRect().height : 0;
    if (rowHeight > 0) this.rowHeight = rowHeight;
    const style = getComputedStyle(this.records);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const paneChars = Math.max(1, Math.floor((width - padding) / ch));
    const visibleRows = Math.max(1, Math.floor(this.records.clientHeight / this.rowHeight));
    // Rebuilding on a CHANGE only, so this converges.
    if (paneChars === this.paneChars && visibleRows === this.visibleRows) return;
    this.paneChars = paneChars;
    this.visibleRows = visibleRows;
    this.drawRight();
    this.nearEnd();
  }

  // «COLUMN WIDTHS COME FROM THE PAGE IN HAND, not from the schema»: the longest of the name and the first rows' cells, clamped to 1…28.
  measureWidths() {
    const sample = this.rows.slice(0, WIDTH_SAMPLE_ROWS);
    this.widths = this.columns.map((c, i) => {
      let w = c.name.length;
      for (const row of sample) w = Math.max(w, row.texts[i].length);
      // The identity column is sized for the largest id SEEN, and never narrower than the record count's digits (a store's ids are at
      // least that many): an id is never clipped (Web decision; the model measures it like any other).
      if (c.name === cells.ID_COLUMN) {
        const records = this.session.stats?.records;
        w = Math.max(w, String(this.maxId).length, Number.isFinite(records) ? String(Math.max(0, records - 1)).length : 1);
      }
      return Math.min(Math.max(w, 1), cells.MAX_COLUMN_CHARS);
    });
  }

  /** Which columns this frame draws: the frozen ones, then the scrolled window from `colStart`, added while they fit. */
  layout() {
    const cols = this.columns, w = this.widths;
    // FROZEN: the `#` column when the table has more than one column («WHICH ROW IS THIS»). Term lists freeze nothing.
    const frozen = this.mode !== 'terms' && cols.length > 1 && cols[0].name === cells.ID_COLUMN ? [0] : [];
    const scrollable = [];
    for (let i = 0; i < cols.length; ++i) if (!frozen.includes(i)) scrollable.push(i);
    this.colStart = Math.min(Math.max(0, this.colStart), Math.max(0, scrollable.length - 1));
    const shown = [];
    let used = 0, count = 0;
    for (const i of frozen) { used += (shown.length ? 1 : 0) + w[i]; shown.push(i); }
    // The FROZEN columns and the leftmost scrolled one always go in, however narrow the pane; the rest are DROPPED FROM THE RIGHT.
    for (let k = this.colStart; k < scrollable.length; ++k) {
      const need = (shown.length ? 1 : 0) + w[scrollable[k]];
      if (count > 0 && used + need > this.paneChars) break;
      used += need; shown.push(scrollable[k]); ++count;
    }
    return {
      frozen, scrollable, shown, count, used,
      moreLeft: this.colStart > 0,
      moreRight: this.colStart + count < scrollable.length,
      all: shown.length === cols.length,
    };
  }

  /** ← → by one column; Ctrl for the ends. Scrolling right when the last column is shown does nothing. */
  scrollColumns(delta, toEnd = false) {
    if (this.columns.length === 0) return;
    const before = this.colStart;
    if (toEnd && delta < 0) this.colStart = 0;
    else if (toEnd) {
      for (let guard = 0; guard < this.columns.length && this.layout().moreRight; ++guard) ++this.colStart;
    } else {
      for (let step = 0; step < Math.abs(delta); ++step) {
        if (delta > 0 && !this.layout().moreRight) break;
        this.colStart += delta > 0 ? 1 : -1;
        if (this.colStart < 0) { this.colStart = 0; break; }
      }
    }
    if (this.colStart !== before) this.drawRight();
  }

  onWheel(e) {
    const sideways = e.deltaX !== 0 && Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY || e.deltaX : 0;
    if (!sideways) return;
    e.preventDefault();
    const px = e.deltaMode === 1 ? sideways * 33 : e.deltaMode === 2 ? sideways * 100 : sideways;
    // A mouse notch is one event of ~100px; a trackpad sends many small ones, which add up to notches.
    let notches;
    if (Math.abs(px) >= 40) { notches = Math.sign(px) * Math.max(1, Math.round(Math.abs(px) / 100)); this.wheelAcc = 0; }
    else {
      this.wheelAcc += px;
      notches = Math.trunc(this.wheelAcc / 100);
      this.wheelAcc -= notches * 100;
    }
    if (notches) this.scrollColumns(notches * WHEEL_COLUMNS);
  }

  // ---- drawing ------------------------------------------------------------------------------------------------------------------

  title() {
    const row = this.leftRow;
    if (!row) return '';
    const scope = this.scopeType ? ` (${this.scopeType})` : '';
    if (row.kind === 'table') return `${row.table.display ?? row.table.name}${scope}`;
    const typed = this.shownPrefix ? ` ▸ ${this.shownPrefix}…` : '';
    if (row.kind === 'wildcard') return `${row.table.display ?? row.table.name} ▸ wildcard rotations${typed}`;
    if (row.kind === 'postings') return `${row.table.display ?? row.table.name} ▸ ${row.field.path} postings${typed}`;
    const base = `${row.table.display ?? row.table.name} ▸ ${row.field.path}`;
    if (this.mode === 'narrowed' && this.narrowed) return `${base} = ${this.narrowed.shown}`;
    return this.shownPrefix ? `${base}${scope} ▸ ${this.shownPrefix}…` : `${base}${scope}`;
  }

  drawRight() {
    const lay = this.layout();
    this.lay = lay;
    this.titleEl.textContent = this.title();
    this.colNoteEl.replaceChildren();
    if (this.columns.length > 0 && !lay.all) {
      // «A table that fits scrolls nowhere and says nothing.» The arrows are also the mouse's way sideways (a click moves one column).
      const a = (lay.scrollable[this.colStart] ?? 0) + 1;
      const b = a - 1 + lay.count;
      const arrow = (text, delta, label) => {
        const span = el('span', 'tables-colnote-arrow', text);
        span.title = label;
        span.addEventListener('click', () => this.scrollColumns(delta));
        return span;
      };
      this.colNoteEl.append(`  [cols ${a}-${b} of ${this.columns.length}`);
      if (lay.moreLeft) this.colNoteEl.append(arrow(' ←', -1, 'one column left (←; Ctrl+← for the left edge)'));
      if (lay.moreRight) this.colNoteEl.append(arrow(' →', 1, 'one column right (→; Ctrl+→ for the far right)'));
      this.colNoteEl.append(']');
    }
    this.headerEl.replaceChildren(...lay.shown.map((i) => {
      const cell = el('span', 'tables-cell', cells.clip(this.columns[i].name, this.widths[i]));
      cell.style.width = `${this.widths[i]}ch`;
      return cell;
    }));
    this.headerEl.dataset.text = this.lineOf(lay, (i) => this.columns[i].name);
    const seek = this.seeking;
    if (!seek && this.ownerDocument.activeElement === this.seekInput) this.records.focus({ preventScroll: true });
    this.seekBox.hidden = !seek;
    this.seekInput.tabIndex = seek ? 0 : -1;
    // The wildcard rows are sought by a fragment ANYWHERE in a term, so the line says so rather than naming a field.
    if (seek) this.seekLabel.textContent = `${this.mode === 'rotations' ? 'contains' : this.leftRow.field.path} │ `;
    this.seekInput.setAttribute('aria-label', this.mode === 'rotations' ? 'list the terms containing this' : 'seek a term by its first letters');
    this.root.dataset.state = this.mode;
    this.root.dataset.loaded = String(this.rows.length);
    this.root.dataset.done = String(this.done);
    this.root.dataset.seek = this.appliedPrefix ?? '';   // the prefix the rows were read with: a typed letter is sought only after NARROW_DELAY_MS
    this.drawn.key = '';   // force the window to redraw
    this.drawRows();
  }

  lineOf(lay, textOf) {
    return lay.shown.map((i) => cells.fit(textOf(i), this.widths[i])).join(' ');
  }

  /** Draws the visible rows plus an overscan; the spacer reserves the loaded rows' height, so the scrollbar is honest. */
  drawRows() {
    const lay = this.lay ?? this.layout();
    const rh = this.rowHeight;
    const messageOnly = this.rows.length === 0;
    const total = messageOnly ? 1 : this.rowCount();
    this.spacer.style.height = `${total * rh}px`;
    const top = this.records.scrollTop;
    const visible = Math.max(1, Math.ceil(this.records.clientHeight / rh) || this.visibleRows);
    const overscan = visible * OVERSCAN_SCREENS;
    const first = Math.max(0, Math.floor(top / rh) - overscan);
    const last = Math.min(total - 1, Math.floor(top / rh) + visible + overscan);
    const key = `${this.gen}|${this.sel}|${this.colStart}|${this.paneChars}|${total}|${this.message}`;
    if (this.drawn.key === key && this.drawn.first === first && this.drawn.last === last) { this.nearEnd(); return; }
    this.drawn = { first, last, key };
    this.root.dataset.sel = String(messageOnly ? -1 : this.sel);
    const frag = document.createDocumentFragment();
    for (let i = first; i <= last; ++i) {
      const item = el('div', 'tables-row');
      if (messageOnly) {
        item.classList.add('is-message');
        item.textContent = this.message || (this.done ? '' : LOADING_ROW);
      } else if (i >= this.rows.length) {
        item.classList.add('is-loading');
        item.textContent = LOADING_ROW;
        item.dataset.index = String(i);
        item.setAttribute('role', 'option');
      } else {
        const row = this.rows[i];
        item.dataset.index = String(i);
        item.setAttribute('role', 'option');
        if (row.id !== undefined) item.dataset.id = String(row.id);
        for (let k = 0; k < lay.shown.length; ++k) {
          const c = lay.shown[k];
          const text = row.texts[c];
          const w = this.widths[c];
          // Each cell is a box exactly `w` characters wide, so a glyph wider than one cell (an image marker, CJK) cannot shift the columns after it.
          const cell = el('span', `tables-cell${this.columns[c].kind === cells.KIND.Integer ? ' is-number' : ''}`, cells.clip(text, w));
          cell.style.width = `${w}ch`;
          if (text.length > w) cell.title = text;   // the full value of a clipped cell (Web decision; the record has it too)
          if (text === cells.ABSENT) cell.classList.add('is-absent');
          item.append(cell);
        }
        const E = core.entries;
        if (row.entry && E.isPiece(row.entry) && E.isHidden(row.entry)) item.classList.add('is-hidden-piece');
        if (E.isHeading(row.entry)) item.classList.add('is-heading');
        else if (E.isFile(row.entry)) item.classList.add('is-file');
      }
      if (!messageOnly && i === this.sel) {
        item.setAttribute('aria-selected', 'true');
        item.classList.add('is-selected');
        item.id = 'tables-selected-row';
      }
      item.style.top = `${i * rh}px`;
      frag.append(item);
    }
    this.windowEl.replaceChildren(frag);
    if (!messageOnly && this.sel >= first && this.sel <= last) this.records.setAttribute('aria-activedescendant', 'tables-selected-row');
    else this.records.removeAttribute('aria-activedescendant');
    // The first row drawn tells us the real row height (fonts, zoom); a change re-lays the window once.
    const probe = this.windowEl.firstElementChild?.getBoundingClientRect().height;
    if (probe > 0 && Math.abs(probe - rh) > 0.5) { this.rowHeight = probe; this.drawn.key = ''; this.drawRows(); return; }
    this.nearEnd();
  }

  // ---- selection ------------------------------------------------------------------------------------------------------------------

  select(i, { reveal = true } = {}) {
    const total = this.rows.length === 0 ? 0 : this.rowCount();
    if (total === 0) return false;
    this.sel = Math.min(Math.max(0, i), total - 1);
    if (reveal) this.reveal();
    this.drawRows();
    this.changed();
    return true;
  }

  // Scrolls the WHOLE selected row into view, and only when it is not already there.
  reveal() {
    const rh = this.rowHeight, top = this.sel * rh, bottom = top + rh;
    const view = this.records;
    if (top < view.scrollTop) view.scrollTop = top;
    else if (bottom > view.scrollTop + view.clientHeight) view.scrollTop = bottom - view.clientHeight;
  }

  /** ↑ ↓ PageUp PageDown and the ends for the records list. At a boundary the key is returned unconsumed. */
  moveRecords(e) {
    const total = this.rows.length === 0 ? 0 : this.rowCount();
    if (total === 0) return false;
    const ctrl = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor(this.records.clientHeight / this.rowHeight) - 1);
    const last = Math.max(0, this.rows.length - 1);
    let to;
    switch (e.key) {
      case 'ArrowDown': if (ctrl) return false; to = this.sel + 1; if (to >= total) return false; break;
      case 'ArrowUp': if (ctrl) return false; to = this.sel - 1; if (to < 0) return false; break;
      case 'PageDown': to = ctrl ? last : Math.min(total - 1, this.sel + page); break;
      case 'PageUp': to = ctrl ? 0 : Math.max(0, this.sel - page); break;
      case 'Home': to = 0; break;
      case 'End': to = last; break;
      default: return false;
    }
    this.select(to);
    return true;
  }

  moveLeft(e) {
    const n = this.leftRows.length;
    if (n === 0) return false;
    const page = Math.max(1, Math.floor(this.leftList.clientHeight / 24) - 1);
    let to;
    switch (e.key) {
      case 'ArrowDown': to = this.leftSel + 1; if (to >= n) return false; break;
      case 'ArrowUp': to = this.leftSel - 1; if (to < 0) return false; break;
      case 'PageDown': to = (e.ctrlKey || e.metaKey) ? n - 1 : Math.min(n - 1, this.leftSel + page); break;
      case 'PageUp': to = (e.ctrlKey || e.metaKey) ? 0 : Math.max(0, this.leftSel - page); break;
      case 'Home': to = 0; break;
      case 'End': to = n - 1; break;
      default: return false;
    }
    if (to === this.leftSel) return true;
    this.remember({ via: 'left' });   // a walk down the list by keys is one entry, not one per row passed
    this.selectLeft(to);
    return true;
  }

  // ---- actions ------------------------------------------------------------------------------------------------------------------

  scheduleSeek() {
    clearTimeout(this.seekTimer);
    // The pending seek is cancelled by any newer edit or by leaving the row (selectLeft clears the timer).
    this.seekTimer = setTimeout(() => {
      if (!this.seeking) return;
      // The FIRST letter sought is a new context (Back / ESC clears it again); the letters after it only move within it.
      if (!this.appliedPrefix && this.seekInput.value) this.remember();
      this.reset();
    }, NARROW_DELAY_MS);
  }

  // ---- history (the shell's: the browser's) -------------------------------------------------------------------------------------------

  /** A jump: a new entry, the one being left keeping this pane as it was. Call BEFORE changing anything. */
  remember(options) { this.ctx.history?.push?.(options); }

  /** The pane changed in place (a selection, a page arriving): the entry is rewritten, debounced by the shell. */
  changed() { if (this.ctx.isActive()) this.ctx.history?.update?.(); }

  /** One of ESC's steps: a Back when the entry behind is `target`, else `apply()` here (see the shell's unwind). */
  unwind(target, apply) {
    if (this.ctx.history?.unwind) this.ctx.history.unwind(target, { apply });
    else apply();
  }

  /** A term as the term list draws it (the display a crossing carries in `narrowed.shown`); a runtime index's by its own table's kind. */
  displayTerm(path, term, table = null) {
    if (table?.runtime) return runtime.displayTerm(table.runtime, path, term);
    const kind = core.termKindOf(this.session.field(path) ?? path);
    return term === '' ? '(empty)' : core.encode(core.formatTerm(kind, term));
  }

  /** ENTER on the records list: cross to a term's records, or open a record. The `(loading…)` row is not a row. */
  activate() {
    const row = this.rows[this.sel];
    if (!row) return;
    if (this.mode === 'terms') this.crossToTerm(row);
    // A ROTATION IS A TERM'S, so ENTER goes to that term in its field's index, where its records are one more ENTER away.
    else if (this.mode === 'rotations') this.goToRotationTerm(row);
    // A POSTING IS A RECORD'S, and opens it as any record row does.
    else if (this.mode === 'table' || this.mode === 'narrowed' || this.mode === 'postings') this.openRecord(row);
  }

  /** Leaves a rotation for its term in its field's index, sought to the term and with it selected, so the term's records are one ENTER away. */
  goToRotationTerm(row) {
    const owner = this.ownerTable?.name ?? 'the table';
    const owned = this.ownerTable;
    const at = row.listed ? this.leftRows.findIndex((r) => r.kind === 'index' && r.table === owned && r.field.path === row.field) : -1;
    if (at < 0) { this.ctx.status.set(`${row.field} is not among the indexes listed for ${owner}`); return; }
    this.remember();
    // Selected as an arrow key would select it, then sought to the term as the reader's typing would seek it.
    this.selectLeft(at, { state: { prefix: row.term, scopeType: this.scopeType, selectTerm: row.term } });
    this.records.focus({ preventScroll: true });
  }

  crossToTerm(row) {
    const field = this.leftRow?.field;
    if (!field) return;
    this.remember();
    // Pass the STORED term, never the displayed one.
    this.narrowed = { term: row.term, shown: row.shown };
    if (field.path === 'SchemaType' && this.leftRow.table.kind === 'entries') this.setScopeType(row.term);
    this.colStart = 0;
    const hadSeekFocus = this.ownerDocument.activeElement === this.seekInput;
    this.reset();
    if (hadSeekFocus) this.records.focus({ preventScroll: true });
  }

  /** ESC — «ONE STEP AT A TIME, innermost first». False when there is nothing left to unwind (the shell's). */
  escape() {
    const now = this.snapshot();
    if (this.mode === 'narrowed') {
      const term = this.narrowed.term;
      this.unwind({ ...now, narrowed: null, scopeType: null, record: null }, () => {
        this.narrowed = null;
        this.setScopeType(null);
        this.reset({ selectTerm: term });
      });
      return true;
    }
    if (this.seeking && this.seekInput.value !== '') {
      clearTimeout(this.seekTimer);
      this.unwind({ ...now, prefix: '', record: null }, () => {
        this.seekInput.value = '';
        this.reset();
      });
      return true;
    }
    if (this.scopeType) {
      this.unwind({ ...now, scopeType: null, record: null }, () => {
        this.setScopeType(null);
        this.reset();
      });
      return true;
    }
    // A focus move is not a context: with an entry behind, this ESC is the Back the browser's arrow would be (Common §5.2 rule 7).
    if (this.ownerDocument.activeElement === this.records && !this.ctx.history?.canGoBack) { this.focusStop('left'); return true; }
    return false;
  }

  /** Where the reader is, in the terms a search understands (SearchScope). */
  searchScope() {
    const row = this.leftRow;
    if (!row) return { scope: null, query: '' };
    // NONE for an imported table: a search reads the corpus's text index, and a runtime or derived table is not in it.
    if (row.table.kind !== 'entries') return { scope: null, query: '' };
    const type = this.scopeType;
    if (row.kind === 'table') {
      if (row.table.kind !== 'entries') return { scope: null, query: '' };
      return { scope: type ? { schemaType: type } : null, query: '' };
    }
    // The wildcard rotations belong to no one field (QueryContext(type, null) in the model).
    if (row.kind === 'wildcard') return { scope: type ? { schemaType: type } : null, query: '' };
    const path = row.field.path;
    if (row.kind === 'postings') {
      // A posting's term, as an index's: its STORED value, encoded once.
      const posting = this.rows[this.sel];
      return { scope: { schemaType: type, field: path }, query: posting ? core.encode(posting.term) : '' };
    }
    if (this.mode === 'narrowed') {
      // A listing narrowed to one SchemaType value IS that type.
      if (path === 'SchemaType') return { scope: { schemaType: this.narrowed.term }, query: '' };
      return { scope: { schemaType: type, field: path }, query: '' };
    }
    const term = this.mode === 'terms' ? this.rows[this.sel] : null;
    // Drilling into a specific term lands on that term's RESULTS: its STORED value, encoded ONCE (never the display form encoded twice).
    return { scope: { schemaType: type, field: path }, query: term ? core.encode(term.term) : '' };
  }

  scopedSearch() {
    // (2026-11-11) A customer-defined table is searched as a log (docs/LOG_QUERY_LANGUAGE.md): (2026-11-20) the Search panel, on that table.
    const row = this.leftRow;
    if (row?.table?.kind === 'runtime') { this.ctx.explorer.search.openLog({ table: row.table.name }); return; }
    const { scope, query } = this.searchScope();
    this.ctx.explorer.search.open({ scope, query });
  }

  sayCount() {
    const table = this.ownerTable;
    if (!table) return;
    if (table.runtime || table.kind === 'trees') { this.countTable(table); return; }
    const count = Number.isFinite(table.count) ? table.count : this.session.stats?.records;
    this.ctx.status.set(Number.isFinite(count) ? `${table.name}: ${cells.n0(count)} records` : `${table.name}: the store does not say how many records`);
  }

  /**
   * Counts a table whose count the listing did not pay for (CountCurrentTable): a customer-defined table's is a read of every record's key, so it runs ON REQUEST
   * ONLY, in the background, and is ABANDONED by leaving the table (it runs under the row stream's signal). A count already learned is said at once.
   */
  async countTable(table) {
    const shown = table.display ?? table.name;
    const known = this.counted.get(table.name) ?? table.count;
    if (Number.isFinite(known)) { this.ctx.status.set(`${shown}: ${cells.n0(known)} records`); return; }
    if (this.counting === table.name) { this.ctx.status.set(`already counting ${shown}…`); return; }
    this.counting = table.name;
    this.ctx.status.set(`counting ${shown} — this reads every record of it; move to another table to abandon it`);
    const signal = this.signal;
    const work = table.runtime ? table.runtime.count({ signal }) : this.session.tables.treeRows({ signal }).then((rows) => rows.length);
    this.ctx.status.busy(work.then(() => {}, () => {}), `counting ${shown}`);
    try {
      const count = await work;
      if (signal.aborted) return;
      this.learnCount(table.name, count);
      this.ctx.status.set(`${shown}: ${cells.n0(count)} records`);
    } catch (e) {
      if (!core.isAbortError(e) && !signal.aborted) this.ctx.status.error(`could not count ${shown}: ${e?.message ?? e}`);
    } finally {
      if (this.counting === table.name) this.counting = null;
    }
  }

  /** Remembers a table's exact record count and redraws its label in place (Record), keeping the listing and the selection as they are. */
  learnCount(name, count) {
    if (this.counted.has(name)) return;
    this.counted.set(name, count);
    this.drawLeft();
  }

  async openRecord(row, { remember = true } = {}) {
    const id = row.id;
    if (row.missing) { this.ctx.status.set(`record ${id} is no longer in this store`); return; }
    const owner = this.ownerTable;
    // A CUSTOMER-DEFINED TABLE HAS NO ENTRY BEHIND A ROW, so its whole JSON is the honest answer (TableRecordView); a derived row describes the store and has no record.
    // A customer-defined table is read from the store's own objects (session.tables), whose record ids are still numbers until the tables interface
    // gives this view display terms (SPEC "What the display does not do"); an id a URL or a saved entry brought back is a string.
    if (owner?.runtime) { await this.openRuntimeRecord(owner, typeof id === 'string' && core.isId(id) ? Number(id) : id, row.record, { remember }); return; }
    if (owner && (owner.kind === 'schemas' || owner.kind === 'trees')) return;
    let record, file;
    const signal = this.ctx.latest('record');
    const E = core.entries;
    try {
      record = await this.session.record(id, { signal });
      file = !record ? null : E.isFile(record) ? record
        : await core.documentsOf(this.session).get(record.documentId, { signal }).catch((e) => { if (core.isAbortError(e)) throw e; return null; });
    } catch (e) {
      if (!core.isAbortError(e)) this.ctx.status.error(`could not open record ${id}: ${e?.message ?? e}`);
      return;
    }
    if (!record) { this.ctx.status.set(`record ${id} is no longer in this store`); return; }
    // A superseded open (a newer one, a restore, the tab left) draws nothing.
    if (signal.aborted) return;
    if (this.layer) this.layer.close();
    if (remember) this.remember();   // the record panel is a context of its own (record=<id>)
    const leaf = E.isFile(record) ? E.fileNameOf(record) : E.leafPath(record);
    let wrapped = true;
    let section;
    const fill = () => { layer.pager.textContent = recordLines(record, file, section).join('\n'); };
    const readHere = () => this.readRecord(record);
    const layer = this.layer = openLayer(this.root, {
      title: `Record: ${leaf}`,
      className: 'tables-record',
      buttons: [
        { label: 'Read here (Enter)', title: 'open the reading view at this record (Enter or r)', action: readHere, focus: true },
        { label: 'Close', title: 'Esc', action: (l) => l.dismiss() },
      ],
      onClose: () => { if (this.layer === layer) { this.layer = null; this.changed(); } },
      // ESC / BACKSPACE / Close: back to the list — a Back when the entry behind is the list without this record.
      onDismiss: (l) => this.unwind({ ...this.snapshot(), record: null }, () => l.close()),
      onKey: (e) => {
        if (!plainKey(e)) return false;
        if (e.key === 'Enter' || e.key === 'r' || e.key === 'R') {
          if (e.key === 'Enter' && e.target?.tagName === 'BUTTON') return false;   // a focused button's own Enter
          readHere(); return true;
        }
        if (e.key === 'w' || e.key === 'W') {
          wrapped = !wrapped;
          layer.pager.classList.toggle('is-wrapped', wrapped);
          this.ctx.status.set(wrapped ? 'word wrap on' : 'word wrap off');
          return true;
        }
        if (e.key === 't' || e.key === 'o') {
          this.ctx.status.set('contents and the file view are the reading view\'s — Read here (Enter) goes there');
          return true;
        }
        return false;
      },
    });
    layer.element.dataset.id = String(id);
    layer.recordId = id;
    this.changed();
    fill();
    if (E.isPiece(record)) {
      this.crumbs.forPiece(record, { signal }).then((text) => { section = text; if (!layer.closed) fill(); }, () => { section = ''; if (!layer.closed) fill(); });
    }
  }

  /**
   * ENTER on a customer-defined table's row: the WHOLE record as its JSON, indented (TableRecordView), read back by the row's id when the row did not carry it. Not
   * word-wrapped: JSON is structured by indentation, and wrapping destroys the cue that makes a nested object readable. Titled by the record's id (a Web
   * decision: the model titles it by the row's position in the listing, which a reload or a link does not know).
   */
  async openRuntimeRecord(table, id, carried, { remember = true } = {}) {
    const signal = this.ctx.latest('record');
    let text = null;
    try {
      // A sphere's record is its member table's, read there (decision 28).
      const record = table.runtime.kind === 'sphere' ? null : carried ?? await table.runtime.record(id, { signal });
      text = await runtime.recordBoxText(table.runtime, id, record, signal);
    } catch (e) {
      if (!core.isAbortError(e)) this.ctx.status.error(`could not open record ${id}: ${e?.message ?? e}`);
      return;
    }
    if (text === null) { this.ctx.status.set(`record ${id} is no longer in this store`); return; }
    if (signal.aborted) return;
    if (this.layer) this.layer.close();
    if (remember) this.remember();
    const layer = this.layer = openLayer(this.root, {
      title: `${table.display ?? table.name} #${id}`,
      wrap: false,
      className: 'tables-record',
      buttons: [{ label: 'Close', title: 'Esc', action: (l) => l.dismiss(), focus: true }],
      onClose: () => { if (this.layer === layer) { this.layer = null; this.changed(); } },
      onDismiss: (l) => this.unwind({ ...this.snapshot(), record: null }, () => l.close()),
      onKey: (e) => ((e.key === 'Enter' || e.key === ' ') && plainKey(e) && e.target?.tagName !== 'BUTTON' ? (layer.dismiss(), true) : false),
    });
    layer.element.dataset.id = String(id);
    layer.recordId = id;
    layer.pager.textContent = text;
    this.changed();
  }

  /** Jumps to the record in the reading view: a piece itself, a file its first place (the session's seek; a file with none says so). */
  async readRecord(record) {
    const E = core.entries;
    if (E.isFile(record)) {
      let first = null;
      try { first = await this.session.seek({ documentId: record.id }, { signal: this.ctx.latest('read') }); } catch (e) { if (core.isAbortError(e)) return; }
      if (!first) { this.ctx.status.set(`${E.fileNameOf(record)} has no pieces to read`); return; }
    }
    // The reading view takes the record's own id: a file opens at its document's first position. The record panel closes AFTER the jump,
    // so the entry left behind still has it open: Back from the reading returns to it, as the model's popped DocumentsView does.
    this.ctx.explorer.documents.openAt(record.id);
    this.layer?.close();
  }

  /** The columns report (o): what the index declared for this table, and why the columns are in that order. */
  columnsReport() {
    const row = this.leftRow;
    if (!row || this.columns.length === 0) { this.ctx.status.set('there are no columns here to report'); return; }
    if (this.layer) this.layer.close();
    const lay = this.layout();
    const name = this.mode === 'terms' || this.mode === 'postings' ? `${row.table.display ?? row.table.name} ▸ ${row.field.path}` : this.mode === 'rotations' ? `${row.table.display ?? row.table.name} ▸ ${WILDCARD_ROW_NAME}` : row.table.display ?? row.table.name;
    const lines = [];
    if (this.mode === 'terms') {
      lines.push('an index is listed as two columns: each term it holds, and how many records carry it (its posting count).');
      lines.push('terms are in the index\'s own ordinal order; typing seeks by prefix. A term has no record, so no # column.');
    } else if (this.mode === 'rotations') {
      lines.push('the wildcard index is listed as one row per stored rotation: the rotation (suffix·prefix), the term it rotates, the term\'s field, and where it splits.');
      lines.push('rotations are in stored order, field by field; typing lists the rotations starting with it, which is every term containing it. ENTER goes to the term in its field\'s index.');
    } else if (this.mode === 'postings') {
      lines.push('a word index\'s postings are listed as one row per posting: the term, the record (#), its term frequency (tf), and with the phrase index its first positions.');
      lines.push('postings are term by term in the index\'s own order, each term\'s in id order; typing seeks by term prefix. ENTER opens the record.');
    } else if (row.table.kind === 'entries') {
      lines.push(ORDER_NOTE);
      lines.push(`declared by this reader for ${row.table.name}: [${(row.table.columns ?? []).join(', ')}] — the session entry's fields (each record's own values: ENTER)`);
    } else {
      // A runtime or derived table's columns are its stored schema's, in TableColumnOrder's order, so the model's explanation is the true one here.
      lines.push('order is: most important first, keys before the rest at equal importance, then the schema\'s own order.');
      lines.push('importance is declared on the type ([Importance] on the property) and travels in the store\'s schema.');
    }
    lines.push('');
    lines.push(`${'column'.padEnd(32)} ${'kind'.padEnd(10)} ${'key'.padEnd(4)} ${'importance'.padEnd(10)} shown`);
    this.columns.forEach((c, i) => {
      const shown = lay.shown.includes(i) ? 'yes' : (lay.frozen.includes(i) || i < (lay.scrollable[this.colStart] ?? 0)) ? 'no (scrolled past)' : 'no (pane too narrow)';
      lines.push(`${c.name.padEnd(32)} ${c.kind.padEnd(10)} ${(c.key ? '*' : '').padEnd(4)} ${(c.importance ?? 'Normal').padEnd(10)} ${shown}`);
    });
    lines.push('');
    lines.push('a column declared Hidden is not listed above and is not drawn; its value is still in the record (ENTER).');
    const layer = this.layer = openLayer(this.root, {
      title: `${name} columns`,
      wrap: false,
      className: 'tables-report',
      buttons: [{ label: 'OK', action: (l) => l.close(), focus: true }],
      onClose: () => { if (this.layer === layer) this.layer = null; },
      onKey: (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && plainKey(e)) { layer.close(); return true; }
        return false;
      },
    });
    layer.pager.textContent = lines.join('\n');
  }

  // ---- focus ------------------------------------------------------------------------------------------------------------------------

  stops() {
    const s = [this.leftList];
    if (!this.seekBox.hidden) s.push(this.seekInput);
    s.push(this.records);
    return s;
  }

  focusStop(name) {
    const target = name === 'seek' && !this.seekBox.hidden ? this.seekInput : name === 'records' ? this.records : this.leftList;
    target.focus({ preventScroll: true });
  }

  /** TAB MOVES FOCUS, ALWAYS: table list → seek line (while shown) → records → table list. */
  cycleFocus(back) {
    const stops = this.stops();
    const at = stops.indexOf(this.ownerDocument.activeElement);
    const next = at < 0 ? 0 : (at + (back ? -1 : 1) + stops.length) % stops.length;
    stops[next].focus({ preventScroll: true });
  }

  focusedStop() {
    const a = this.ownerDocument.activeElement;
    return a === this.leftList ? 'left' : a === this.seekInput ? 'seek' : a === this.records ? 'records' : null;
  }

  // ---- keys -------------------------------------------------------------------------------------------------------------------------

  onKey(e) {
    if (this.layer) return this.layer.onKey(e);
    const where = this.focusedStop() ?? (this.root.contains(e.target) ? 'left' : null);
    if (where === null) return false;
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key === 'Tab' && !e.altKey && !ctrl) { this.cycleFocus(e.shiftKey); return true; }
    if (e.key === 'Escape' && plainKey(e)) return this.escape();
    if (ctrl && !e.altKey && (e.key === 's' || e.key === 'S')) { this.scopedSearch(); return true; }
    if (e.altKey) return false;   // Alt+← / Alt+→ are the shell's Back and Forward

    if (where === 'left') {
      if (this.moveLeft(e)) return true;
      if (e.key === 'Enter' && plainKey(e)) { this.focusStop('records'); return true; }
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey) { this.scrollColumns(e.key === 'ArrowLeft' ? -1 : 1, ctrl); return true; }
      return this.letter(e);
    }

    if (this.seeking) {
      if (e.key === 'Enter' && plainKey(e)) { this.activate(); return true; }
      // TYPE-AND-PICK: the arrows are the list's, the letters and caret keys the seek field's, whichever of the two has focus.
      const owner = this.ctx.keys.classify(e);
      if (owner === 'list') return this.moveRecords(e);
      if (owner === 'field') return this.ctx.keys.route(e, { field: this.seekInput, list: { element: this.records, onKey: (k) => this.moveRecords(k) } });
      return false;
    }

    // records list, table or narrowed state
    if (e.key === 'Enter' && plainKey(e)) { this.activate(); return true; }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey) { this.scrollColumns(e.key === 'ArrowLeft' ? -1 : 1, ctrl); return true; }
    if (this.moveRecords(e)) return true;
    return this.letter(e);
  }

  // Letters are commands only where they are not typing.
  letter(e) {
    if (!plainKey(e)) return false;
    switch (e.key) {
      case 's': case 'S': this.scopedSearch(); return true;
      case 'c': case 'C': this.sayCount(); return true;
      case 'o': case 'O': this.columnsReport(); return true;
      default: return false;
    }
  }

  // ---- the panel seam ---------------------------------------------------------------------------------------------------------------

  /** This pane as its entry keeps it (urlstate.js: table= / field= type= seek= term= row= record=), with the scroll and focus for a return. */
  snapshot() {
    const pending = this.pendingRestore;
    if (pending) return { ...pending };
    return {
      row: this.leftRow?.key ?? null,
      // In a term list, the prefix its terms were read with; in a term's records, the one kept for the way back (T-25).
      prefix: this.seeking ? this.appliedPrefix ?? '' : this.seekInput.value,
      narrowed: this.narrowed,
      scopeType: this.scopeType,
      sel: this.wantSel > 0 ? this.wantSel : this.sel,
      colStart: this.colStart,
      scrollTop: this.records.scrollTop,
      focus: this.lastFocus,
      record: core.asId(this.layer?.recordId),
    };
  }

  /** Puts an entry's pane back (Back, Forward, a reload, a link): the row, prefix, term and selection, then the record panel it names. */
  restore(state) {
    if (!state || typeof state !== 'object') return;
    const i = this.leftRows.findIndex((r) => r.key === state.row);
    // An index row not listed yet (the indexes come a moment after the tables): put back once insertIndexes has run.
    if (i < 0 && state.row && !this.indexesListed) { this.pendingRestore = state; return; }
    this.pendingRestore = null;
    const wantRecord = core.asId(state.record);
    if (this.layer && (wantRecord === null || core.asId(this.layer.recordId) !== wantRecord)) this.layer.close();
    const row = this.leftRows[i];
    // A term named by the address alone carries only its stored value: draw it as the term list does.
    const narrowed = state.narrowed && typeof state.narrowed.term === 'string' && row?.kind === 'index'
      ? { term: state.narrowed.term, shown: row.table.runtime ? this.displayTerm(row.field.path, state.narrowed.term, row.table) : state.narrowed.shown ?? this.displayTerm(row.field.path, state.narrowed.term) }
      : null;
    const prefix = typeof state.prefix === 'string' ? state.prefix : '';
    const scopeType = state.scopeType ?? null;
    const same = i === this.leftSel && prefix === this.seekInput.value && scopeType === this.scopeType
      && (narrowed?.term ?? null) === (this.narrowed?.term ?? null);
    this.lastFocus = state.focus ?? this.lastFocus;
    if (same) {
      // The panel was kept alive while hidden: nothing to re-read, only the place to put back.
      this.colStart = state.colStart ?? this.colStart;
      if (state.sel < this.rowCount()) this.sel = state.sel;
      this.records.scrollTop = state.scrollTop ?? this.records.scrollTop;
      this.drawRight();
    } else if (i >= 0) {
      this.selectLeft(i, { state: { ...state, prefix, scopeType, narrowed } });
    } else if (state.row) {
      this.ctx.status.set(`there is no ${state.row.replace(/^(\w+):/, '$1 ')} here`);
    }
    this.focusStop(this.lastFocus);
    if (wantRecord !== null && !this.layer) this.openRecord({ id: wantRecord }, { remember: false });
  }

  panel() {
    return {
      element: this.root,
      // A RETURN LEAVES FOCUS WHERE THE READER LEFT IT, falling back to the table list when that stop has gone.
      activate: () => {
        this.measure();
        this.drawRight();
        const stop = this.lastFocus === 'seek' && this.seekBox.hidden ? 'records' : this.lastFocus;
        requestAnimationFrame(() => { if (this.ctx.isActive() && !this.layer) this.focusStop(stop); });
      },
      deactivate: () => { clearTimeout(this.seekTimer); },
      focus: () => { if (this.layer) (this.layer.focusButton ?? this.layer.pager).focus(); else this.focusStop(this.lastFocus); },
      onKey: (e) => this.onKey(e),
      // No goBack/goForward: the record panel, a term's records and a seek are entries of the browser's history (the shell's).
      snapshot: () => this.snapshot(),
      restore: (state) => this.restore(state),
      searchScope: () => this.searchScope(),
      api: {
        /**
         * Shows a table, an index, a word index's postings or a table's wildcard rotations by name (and optionally seeks a prefix — for the rotations a
         * fragment): `explorer.tables.select({ table, field, postings, wildcard, prefix })` (`postings`: the field path; `wildcard: true`, of `table`
         * or the corpus table).
         */
        select: ({ table, field, postings, wildcard, prefix } = {}) => {
          const corpus = table ?? this.leftRows.find((r) => r.kind === 'table')?.table.name;
          // A customer-defined table's index and postings rows are keyed by their table, the corpus's by path alone (the addresses links already hold).
          const owned = table && this.leftRows.some((r) => r.key === `table:${table}` && r.table.runtime);
          const key = field ? (owned ? `tindex:${table}:${field}` : `index:${field}`) : postings ? (owned ? `tpostings:${table}:${postings}` : `postings:${postings}`) : wildcard ? `wildcard:${corpus}` : `table:${table}`;
          const i = this.leftRows.findIndex((r) => r.key === key);
          const what = field ? `index ${field}` : postings ? `postings table for ${postings}` : wildcard ? `wildcard index in ${corpus}` : `table ${table}`;
          if (i < 0) { this.ctx.status.set(`there is no ${what} here`); return false; }
          this.remember();
          this.selectLeft(i, prefix ? { state: { prefix, scopeType: this.scopeType } } : {});
          return true;
        },
        /** Where the reader stands, as `{ scope, query }` for a search (the model's SearchScope). */
        searchScope: () => this.searchScope(),
      },
      dispose: () => { this.resizer.disconnect(); clearTimeout(this.seekTimer); this.layer?.close(); },
    };
  }
}

// Registered LAST: the shell may mount the panel synchronously inside this call, so the class above must already be initialised.
registerPanel('tables', async (ctx) => {
  await ensureStylesheet();
  return new TablesPanel(ctx).panel();
});
