/**
 * <pitch>
 * The page URL as the NAME OF A CONTEXT (Common §5.2 rule 7): which tab, and — per panel — the place, the query, the layer on top. One small
 * module so every panel's part of the grammar is in one place, and so the shell can compare two entries without asking the panels.
 * </pitch>
 * <pledge>
 * The grammar below. `parse` returns a panel's snapshot shape with only what a URL can carry; ids in it are the session's strings (2026-10-30), and
 * a snapshot saved with numbers (before ids were strings) writes the same hash. The short `#id=<r>` / `#rid=<r>` forms still read.
 * </pledge>
 */
//
// THE CONTEXT LIVES IN THE HASH (`#tab=documents&id=12&record=40`, URLSearchParams form, parameters in a fixed order). pushState with a changed
// path or query is refused on a file:// page, and the hash works everywhere; the store's own address stays in the query (?store=
// ?corpus= ?cache=), untouched. A hash names "mostly the same" context — the place, the query, the selection — not scroll pixels: the full
// state of an entry (a panel's snapshot) rides in history.state, so a reload of the same tab gets that back; a pasted link gets the hash.
//
//   documents   id=<caret piece>  level=<collapsed outline level>  contents=<id> record=<id> file=<id> (the layers, bottom first)
//               note=<popup id> | endnote=<query>  q=<query mode's query> scope=<its scope, the search prefix's form> (BEHAVIOR.Documents §3.10)
//               stem=<the language its bare words were stemmed in, when they were (2026-11-02)>
//   search      scope=<prefix form: "type:<T> in:<field>">  q=<query>  hit=<selected hit id>  drill=<hit the drill shows>
//   tables      table=<name> | field=<index path> | postings=<word index path> | wildcard=<table>  type=<scope schema type>  seek=<typed prefix>
//               term=<stored term>  row=<selected row>  record=<id>; a CUSTOMER-DEFINED table's index or postings name their table too (table=<name>&field=<path>,
//               table=<name>&postings=<path>), the corpus's by path alone as before
//
// A panel's STATE here is its snapshot's shape (panels/*/panel.js); parse() returns the same shape with only what a URL can carry.

import { asId, isId } from '../core/ids.js';
import { isStemmingLanguage } from '../../shared/stemming.js';
import { AUTO } from '../../shared/detect.js';

const TABS = new Set(['documents', 'tables', 'search', 'logs', 'statistics']);
const LAYER_KINDS = ['contents', 'record', 'file'];
// An id is the session's string (SPEC "Ids are strings"); a snapshot saved before ids were strings carries a number, which names the same record.
const idOf = (raw) => asId(raw);
const MAX_LAYERS = 8;

/** `{ field, schemaType }` → `type:X in:Y` (the search prefix's words, without its bar), or '' for no scope. */
export function scopeText(scope) {
  if (!scope) return '';
  const field = scope.field ?? scope.fieldScope ?? null;
  const parts = [];
  if (scope.schemaType) parts.push(`type:${scope.schemaType}`);
  if (field) parts.push(`in:${field}`);
  return parts.join(' ');
}

/** The inverse of scopeText: `type:Markdown in:Headings.2` → `{ schemaType, field }`; null when it names neither. */
export function parseScope(text) {
  const s = String(text ?? '').replace(/│.*$/u, '').trim();
  if (!s) return null;
  const m = /^(?:type:(.+?))?\s*(?:in:(\S+))?$/u.exec(s);
  if (!m || (!m[1] && !m[2])) return null;
  return { field: m[2] ?? null, schemaType: m[1]?.trim() || null };
}

// ---- serialise ---------------------------------------------------------------------------------------------------------------------

/**
 * The hash for a context: `#tab=…&…`. An unknown tab carries only its name (a panel registered by someone else has no grammar here).
 * @param {string} tab @param {object} [state]  that panel's snapshot
 */
export function toHash(tab, state) {
  const p = new URLSearchParams();
  if (typeof tab !== 'string' || !tab) return '';
  p.set('tab', tab);
  const s = state && typeof state === 'object' ? state : {};
  if (tab === 'documents') writeDocuments(p, s);
  else if (tab === 'search') { if (typeof s.target === 'string' && s.target) writeLogs(p, { ...(s.logs ?? {}), table: s.target }); else writeSearch(p, s); }
  else if (tab === 'tables') writeTables(p, s);
  else if (tab === 'logs') writeLogs(p, s);
  else if (tab === 'statistics') writeStatistics(p, s);
  return `#${stringify(p)}`;
}

// URLSearchParams form, but with the characters a person reads left as they are (`in:Headings.2`, a path's slashes, a space as +).
function stringify(p) {
  const enc = (v) => encodeURIComponent(v).replace(/%20/g, '+').replace(/%3A/gi, ':').replace(/%2F/gi, '/').replace(/%2C/gi, ',').replace(/%40/g, '@');
  return [...p].map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}

function writeDocuments(p, s) {
  const place = s.place ?? s;
  const caret = place.caretId ?? place.topId;
  if (isId(caret)) p.set('id', String(caret));
  const level = place.outlineLevel ?? place.level ?? 0;
  if (Number.isInteger(level) && level > 0) p.set('level', String(level));
  for (const layer of (Array.isArray(s.layers) ? s.layers : []).slice(0, MAX_LAYERS)) {
    if (LAYER_KINDS.includes(layer?.kind) && isId(layer.id)) p.append(layer.kind, String(layer.id));
  }
  if (s.note && isId(s.note.id)) p.set('note', String(s.note.id));
  else if (s.note && typeof s.note.query === 'string' && s.note.query) p.set('endnote', s.note.query);
  // Query mode: the search a hit was opened from, so a reload or a pasted link keeps its marks.
  if (s.query && typeof s.query.text === 'string' && s.query.text.trim()) {
    p.set('q', s.query.text);
    const scope = scopeText(s.query.scope);
    if (scope) p.set('scope', scope);
    if (typeof s.query.stemming === 'string' && s.query.stemming) p.set('stem', s.query.stemming);   // the language its bare words were stemmed in, or (2026-11-03) auto
  }
}

function writeSearch(p, s) {
  const scope = scopeText(s.scope);
  if (scope) p.set('scope', scope);
  if (typeof s.query === 'string' && s.query) p.set('q', s.query);
  const hit = s.selectedHit ?? s.id ?? null;
  if (isId(hit)) p.set('hit', String(hit));
  if (s.drill) p.set('drill', isId(s.drill.id) ? String(s.drill.id) : '');
}

function writeTables(p, s) {
  const row = typeof s.row === 'string' ? s.row : null;
  const owned = /^(tindex|tpostings):([^:]*):(.*)$/s.exec(row ?? '');
  if (owned) { p.set('table', owned[2]); p.set(owned[1] === 'tindex' ? 'field' : 'postings', owned[3]); }
  else if (row?.startsWith('index:')) p.set('field', row.slice('index:'.length));
  else if (row?.startsWith('postings:')) p.set('postings', row.slice('postings:'.length));
  else if (row?.startsWith('wildcard:')) p.set('wildcard', row.slice('wildcard:'.length));
  else if (row?.startsWith('table:')) p.set('table', row.slice('table:'.length));
  if (typeof s.scopeType === 'string' && s.scopeType) p.set('type', s.scopeType);
  if (typeof s.prefix === 'string' && s.prefix) p.set('seek', s.prefix);
  if (s.narrowed && typeof s.narrowed.term === 'string') p.set('term', s.narrowed.term);
  if (Number.isInteger(s.sel) && s.sel > 0) p.set('row', String(s.sel));
  if (isId(s.record)) p.set('record', String(s.record));
}

// ---- parse -------------------------------------------------------------------------------------------------------------------------

/**
 * The context a hash names: `{ tab, state }`, or null when the hash names none (empty, or no `tab=` and nothing a panel reads). A hash with
 * only `id=` is the reading view's (the short form `#id=<r>` / `#rid=<r>`, which existing links still carry and this still reads).
 * @param {string} hash  `location.hash` (with or without its '#')
 */
export function parse(hash) {
  const text = String(hash ?? '').replace(/^#/, '');
  if (!text) return null;
  let p;
  try { p = new URLSearchParams(text); } catch { return null; }
  let tab = p.get('tab');
  if (!tab && (p.has('id') || p.has('rid'))) tab = 'documents';
  if (!tab || !/^[a-z][a-z0-9-]*$/.test(tab)) return null;
  if (tab === 'documents') return { tab, state: readDocuments(p) };
  // (2026-11-20) a table's search is the Search panel's (`table=` names it); an older link's `tab=logs` names the same
  if ((tab === 'search' && p.has('table')) || tab === 'logs') return { tab: 'search', state: { target: p.get('table') || null, logs: readLogs(p) } };
  if (tab === 'search') return { tab, state: readSearch(p) };
  if (tab === 'tables') return { tab, state: readTables(p) };
  if (tab === 'statistics') return { tab, state: readStatistics(p) };
  return { tab, state: undefined };
}

function readDocuments(p) {
  const caretId = idOf(p.get('id') ?? p.get('rid'));
  const level = Number(p.get('level') ?? 0);
  const layers = [];
  for (const [k, v] of p) {
    if (layers.length >= MAX_LAYERS) break;
    const id = idOf(v);
    if (LAYER_KINDS.includes(k) && id !== null) layers.push({ kind: k, id });
  }
  const noteId = idOf(p.get('note'));
  const endnote = p.get('endnote');
  const note = noteId !== null ? { id: noteId } : endnote ? { query: endnote, title: '' } : null;
  const q = p.get('q');
  const stem = p.get('stem');
  const query = q && q.trim() ? { text: q, scope: parseScope(p.get('scope')), stemming: stem && (stem === AUTO || isStemmingLanguage(stem)) ? stem : null } : null;
  return { topId: null, caretId, level: Number.isInteger(level) && level > 0 && level < 64 ? level : 0, layers, note, query };
}

// (2026-11-11) The Logs panel (panels/logs): the table, the query, the range (a preset's index, or `custom` with its from and to).
function writeLogs(p, s) {
  if (typeof s.table === 'string' && s.table) p.set('table', s.table);
  if (typeof s.query === 'string' && s.query) p.set('q', s.query);
  if (typeof s.range === 'string' && s.range) p.set('range', s.range);
  if (s.range === 'custom') {
    if (typeof s.from === 'string' && s.from) p.set('from', s.from);
    if (typeof s.to === 'string' && s.to) p.set('to', s.to);
  }
}

function readLogs(p) {
  return { table: p.get('table') || null, query: p.get('q') ?? '', range: p.get('range') || null, from: p.get('from') ?? '', to: p.get('to') ?? '' };
}

// (2026-11-18) The Statistics panel (panels/statistics): the series, the statistic, the range (as the Logs panel's) and the style; (2026-11-19) or the saved view.
function writeStatistics(p, s) {
  if (typeof s.view === 'string' && s.view) p.set('view', s.view);
  if (typeof s.series === 'string' && s.series) p.set('series', s.series);
  if (typeof s.statistic === 'string' && s.statistic) p.set('statistic', s.statistic);
  if (typeof s.range === 'string' && s.range) p.set('range', s.range);
  if (s.range === 'custom') {
    if (typeof s.from === 'string' && s.from) p.set('from', s.from);
    if (typeof s.to === 'string' && s.to) p.set('to', s.to);
  }
  if (s.style === 'bars') p.set('style', 'bars');
}

function readStatistics(p) {
  return { view: p.get('view') || null, series: p.get('series') || null, statistic: p.get('statistic') || null, range: p.get('range') || null, from: p.get('from') ?? '', to: p.get('to') ?? '', style: p.get('style') === 'bars' ? 'bars' : 'line' };
}

function readSearch(p) {
  const hit = idOf(p.get('hit'));
  const drill = p.has('drill') ? { id: idOf(p.get('drill')), index: null } : null;
  return { scope: parseScope(p.get('scope')), query: p.get('q') ?? '', selectedHit: hit, selectIndex: null, drill };
}

function readTables(p) {
  const field = p.get('field');
  const postings = p.get('postings');
  const wildcard = p.get('wildcard');
  const table = p.get('table');
  const row = table && field ? `tindex:${table}:${field}` : table && postings ? `tpostings:${table}:${postings}`
    : field ? `index:${field}` : postings ? `postings:${postings}` : wildcard ? `wildcard:${wildcard}` : table ? `table:${table}` : null;
  const term = p.get('term');
  const sel = Number(p.get('row') ?? 0);
  return {
    row,
    scopeType: p.get('type') || null,
    prefix: p.get('seek') ?? '',
    narrowed: term !== null ? { term, shown: term } : null,
    sel: Number.isInteger(sel) && sel > 0 ? sel : 0,
    record: idOf(p.get('record')),
  };
}

// ---- comparing and unwinding -------------------------------------------------------------------------------------------------------

/**
 * What makes two entries the SAME CONTEXT: the hash less what moves within a context (the caret, the selected hit, the selected row).
 * ESC unwinds by one context; the shell pops to the previous entry only when that entry is the context the unwind lands in.
 */
export function contextKey(tab, state) {
  const hash = toHash(tab, state);
  if (!hash) return '';
  const p = new URLSearchParams(hash.slice(1));
  if (tab === 'documents') p.delete('id');
  if (tab === 'search') { p.delete('hit'); if (p.has('drill')) p.set('drill', ''); }
  if (tab === 'tables') p.delete('row');
  return stringify(p);
}

/**
 * The contexts a context is reached THROUGH, outermost first (not including itself): what ESC would unwind to, one step at a time. A link
 * opened cold is given these as entries under it, so its first Back is its first ESC rather than leaving the page. Bounded by the grammar.
 */
export function ancestors(tab, state) {
  if (!state || typeof state !== 'object') return [];
  const chain = [];
  if (tab === 'documents') {
    const layers = Array.isArray(state.layers) ? state.layers : [];
    const base = { ...state, layers: [], note: null };
    if (base.level > 0) chain.push({ ...base, level: 0 });
    for (let k = 0; k <= layers.length; ++k) chain.push({ ...base, layers: layers.slice(0, k) });
  } else if (tab === 'search') {
    if (state.drill) chain.push({ ...state, drill: null });
  } else if (tab === 'tables' && state.row) {
    // Tables' ESC, innermost first: the record layer, the term's records, the typed prefix. A SchemaType term IS the scope type it set, so
    // unwinding it drops both.
    const scopeType = state.narrowed && state.row === 'index:SchemaType' ? null : state.scopeType ?? null;
    const base = { ...state, scopeType, prefix: '', narrowed: null, record: null, sel: 0 };
    chain.push(base);
    if (state.prefix) chain.push({ ...base, prefix: state.prefix });
    if (state.narrowed) chain.push({ ...base, prefix: state.prefix ?? '', narrowed: state.narrowed, scopeType: state.scopeType ?? null });
    if (isId(state.record)) chain.push({ ...state, record: null });
  }
  // Each link one step from the next; the state itself is not its own ancestor, and of two links naming one context the later (nearer the
  // state: the list with the open record's row selected) is kept.
  const self = contextKey(tab, state);
  const steps = new Map();
  for (const s of chain) {
    const key = contextKey(tab, s);
    if (key !== self) steps.set(key, s);
  }
  return [...steps.values()];
}

/** Whether `tab` is one of the three panels this grammar knows. */
export const knownTab = (tab) => TABS.has(tab);
