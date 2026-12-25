/**
 * <pitch>
 * The LOG SEARCH (port of the model's LogSearchView, LogHitText, LogSuggestions and the record box's stepping): a table's entries searched in the LOG
 * query language (../../../../../docs/LOG_QUERY_LANGUAGE.md), over a time range chosen beside the query, newest first. Since 2026-11-20 it is no tab of
 * its own: it is the Search panel's search of a table, chosen in that panel's "search in" drop-down (panels/search/panel.js), as the console explorer's
 * Search screen offers it (SearchScreen).
 * </pitch>
 * <pledge>
 * `createLogSearch(ctx)` builds it into `ctx.element` and answers a panel's members (activate, deactivate, focus, onKey, snapshot, restore, api, dispose)
 * for the Search panel to forward; `api.show(args)` opens a search as `api.open` does without an entry of its own (the Search panel pushes the one it
 * needs). The table is chosen by the caller (the line's own table control stays hidden).
 * The top line is the TABLE (its customer-defined tables, those keeping a time first), the RANGE (the past 15 minutes to 30 days, measured back from when
 * the search runs, or a from-to pair of UTC times; the past 24 hours until chosen; a table with no time says it reads in id order), and the QUERY line.
 * Typing is debounced (250 ms) and the latest search wins (each one aborts the one before). A query that does not parse or bind says why in the clause
 * pane. The clause pane lists the query's clauses, each with its count in the range, counted in the background up to 100,000 (`100,000+`). The entries
 * pane draws two rows an entry: its time and leading columns, then the values the query matched as `name: …[match]…`; it pages 100 at a time as the
 * selection nears the end, and keeps only the rows in view in the DOM. ENTER opens the entry's JSON with the query's words marked, on the first
 * mark; CTRL+→ / CTRL+← step mark to mark and past the last or first to the next or previous entry; ESC closes it. Suggestions are offered under
 * the caret as on the model: the table's field names, then the ANY index's words, and after a field and its operator that field's values.
 * Reads go through the session's tables and src/session/logsearch.js; nothing is written. (2026-11-11) STEMMING is the control at the end of the
 * line, off or a language, remembered in this browser (LOGS_STEMMING_KEY): bare words stand for their forms (src/session/logstems.js), the clause pane
 * shows each with its forms and the marks mark them; `auto` detects each word path's language(s) from the table's words. A RANKED query is ordered by relevance whatever indexes the table
 * keeps (src/session/logsearch.js rankedByRelevance: BM25, the best 10,000 of the range; since 2026-11-11 also where it keeps no frequency index, each
 * word's frequency counted in the entry's own text and every entry weighing as average length), and by the coordination level only on a table that
 * cannot be weighed (its engine weighs nothing: `canWeigh`, 2026-11-20; the weights come from the engine API's `tableRelevance`).
 * </pledge>
 * <plan>
 * One AbortController per search; the hits are one async generator read a page at a time by a guarded loader; the counts run after the first page.
 * The list is virtualized by position (two 20 px rows an entry).
 * </plan>
 */

import { addStylesheet } from '../../shell/stylesheet.js';
import { matchSpans, positiveTerms } from '../../core/kwic.js';
import { parseLogQuery, bindLogQuery, TIME_FIELD } from '../../../shared/query/logquery.js';
import { logTableOf, newestFirst, ranked, rankedByRelevance, idOrder, countMatches } from '../../../session/logsearch.js';
import { stemLogQuery } from '../../../session/logstems.js';
import { stemmingLanguages, isStemmingLanguage } from '../../../shared/stemming.js';

/** Where this browser remembers the Logs panel's Stemming setting: a language or `auto`, or nothing for off (2026-11-11). */
export const LOGS_STEMMING_KEY = 'wfdbx.logs.stemming';
function rememberedLogStemming() {
  try { const v = globalThis.localStorage?.getItem(LOGS_STEMMING_KEY); return v === 'auto' || isStemmingLanguage(v) ? v : null; } catch { return null; }
}
function rememberLogStemming(language) {
  try { if (language) globalThis.localStorage?.setItem(LOGS_STEMMING_KEY, language); else globalThis.localStorage?.removeItem(LOGS_STEMMING_KEY); } catch { /* a preference that cannot be kept is not worth an error */ }
}

export const DEBOUNCE_MS = 250;
export const PAGE = 100;
export const COUNT_CAP = 100_000;
const ROW_PX = 20;
const ITEM_PX = ROW_PX * 2;
const OVERSCAN = 6;
const MAX_SUGGESTIONS = 8;
const PRESETS = Object.freeze([['past 15 minutes', 15 * 60_000], ['past hour', 3_600_000], ['past 24 hours', 86_400_000], ['past 7 days', 7 * 86_400_000], ['past 30 days', 30 * 86_400_000]]);
const DEFAULT_PRESET = 2;
const ENGINE_NAMES = new Set(['indexSchema', 'indexParser']);
const TYPED_SEGMENTS = ['.int', '.real', '.date', '.time', '.bool', '.null'];
const cssHref = new URL('./logs.css', import.meta.url).href;

// ---- what a hit shows (LogHitText) ------------------------------------------------------------------------------------------------

const pad = (n, w = 2) => String(n).padStart(w, '0');
const timeText = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`; };
const flat = (t) => String(t).replace(/[\r\n\t]+/g, ' ');
const textOf = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

/** The first row: the time, then the leading columns' values (the time and absent columns skipped). */
export function referenceRow(hit, columns) {
  const parts = [hit.time === null ? '(no time)' : timeText(hit.time)];
  for (const column of columns) {
    if (column.toLowerCase() === TIME_FIELD.toLowerCase()) continue;
    const key = Object.keys(hit.entry).find((k) => k.toLowerCase() === column.toLowerCase());
    if (key !== undefined && hit.entry[key] !== null) parts.push(textOf(hit.entry[key]));
  }
  return flat(parts.join('  '));
}

/** The second row: up to `max` leaves the query matched (its words, or a path it names), as `path: …[match]…`. */
export function matchedRow(entry, terms, named, max = 3) {
  const shown = [];
  const walk = (value, path, depth) => {
    if (shown.length >= max || depth > 64 || value === null || value === undefined) return;
    if (Array.isArray(value)) { for (const v of value) walk(v, path, depth + 1); return; }
    if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, depth + 1); return; }
    const text = textOf(value);
    const spans = matchSpans(text, terms);
    if (spans.length === 0 && !named.has(path.toLowerCase())) return;
    shown.push(`${path}: ${snippet(text, spans[0] ?? null)}`);
  };
  walk(entry, '', 0);
  return flat(shown.join('  '));
}

function snippet(text, span) {
  const WINDOW = 48;
  if (!span) return text.length <= WINDOW ? text : `${text.slice(0, WINDOW)}…`;
  const [start, end] = Array.isArray(span) ? span : [span.start, span.end];
  const from = Math.max(0, start - Math.floor((WINDOW - (end - start)) / 2));
  const to = Math.min(text.length, Math.max(end, from + WINDOW));
  return `${from > 0 ? '…' : ''}${text.slice(from, start)}[${text.slice(start, end)}]${text.slice(end, to)}${to < text.length ? '…' : ''}`;
}

/** The paths a parse names outside a NOT (LogHitText.NamedFields), lowercased. */
export function namedFields(root) {
  const named = new Set();
  const walk = (n, depth) => {
    if (!n || depth > 300 || n.type === 'not') return;
    if (n.type === 'and' || n.type === 'or') { for (const c of n.children) walk(c, depth + 1); return; }
    if ((n.type === 'compare' || n.type === 'term') && n.field && n.field !== '*') named.add(n.field.toLowerCase());
  };
  walk(root, 0);
  return named;
}

// ---- suggestions (LogSuggestions) ---------------------------------------------------------------------------------------------

/** The field names a table's index paths name (typed segments stripped; the engine's own members and `~` paths left out). */
export function fieldNamesOf(paths) {
  const names = [];
  for (let path of paths) {
    if (path.startsWith('~') || ENGINE_NAMES.has(path)) continue;
    for (const s of TYPED_SEGMENTS) if (path.endsWith(s)) { path = path.slice(0, -s.length); break; }
    if (path && !names.includes(path)) names.push(path);
  }
  return names;
}

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'RANK', 'WITH', 'WEIGHT', 'TOP', 'OPROX', 'UPROX']);

/** Up to `max` replacement tokens for `token`: a field's values after its operator; else field names, then the ANY index's words. */
export async function suggestFor(table, names, paths, hasAny, token, max, signal) {
  let t = token.replace(/^[(\s]+/, '');
  if (t.startsWith('"')) t = t.slice(1);
  if (KEYWORDS.has(t)) return [];
  const found = [];
  const m = /^([A-Za-z0-9._@-]+)(<=|>=|!=|[:=<>])(.*)$/.exec(t);
  if (m) {
    const [, field, op, prefix] = m;
    const path = paths.find((p) => p === field) ?? paths.find((p) => p.toLowerCase() === field.toLowerCase());
    if (!path) return [];
    for await (const [term] of table.terms(path, prefix.replace(/^"/, ''), { signal, max: max * 2 })) {
      const value = /\s/.test(term) ? `"${term}"` : term;
      if (!found.includes(field + op + value)) found.push(field + op + value);
      if (found.length >= max) break;
    }
    return found;
  }
  for (const name of names) {
    if (name.toLowerCase().startsWith(t.toLowerCase()) && !found.includes(`${name}:`)) found.push(`${name}:`);
    if (found.length >= max) return found;
  }
  if (hasAny && t.length > 0) {
    for await (const [term] of table.terms('~any', t.toLowerCase(), { signal, max: max * 4 })) {
      if (/\s/.test(term) || found.includes(term)) continue;
      found.push(term);
      if (found.length >= max) break;
    }
  }
  return found;
}

// ---- the panel ------------------------------------------------------------------------------------------------------------

/** Builds the log search into `ctx.element` (the Pledge above), opening on `initial.table` once the tables are listed (else the first). */
export function createLogSearch(ctx, initial = {}) {
  const doc = ctx.element.ownerDocument;
  addStylesheet(doc, cssHref);
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  const root = el('div', 'logs');
  const line = el('div', 'logs-line');
  const tableSelect = el('select', 'logs-table cf-field');
  tableSelect.setAttribute('aria-label', 'table');
  tableSelect.hidden = true;   // (2026-11-20) the Search panel's "search in" drop-down chooses the table
  const rangeSelect = el('select', 'logs-range cf-field');
  rangeSelect.setAttribute('aria-label', 'time range');
  PRESETS.forEach(([label], k) => rangeSelect.append(Object.assign(el('option', null, label), { value: String(k) })));
  rangeSelect.append(Object.assign(el('option', null, 'from … to …'), { value: 'custom' }));
  rangeSelect.value = String(DEFAULT_PRESET);
  const fromInput = Object.assign(el('input', 'logs-from cf-field cf-mono'), { type: 'text', placeholder: 'from (UTC)', hidden: true });
  const toInput = Object.assign(el('input', 'logs-to cf-field cf-mono'), { type: 'text', placeholder: 'to (UTC)', hidden: true });
  fromInput.setAttribute('aria-label', 'from');
  toInput.setAttribute('aria-label', 'to');
  const input = Object.assign(el('input', 'logs-input cf-field cf-mono'), { type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'words, field:value, field>=n, NOT …' });
  input.setAttribute('aria-label', 'query');
  // (2026-11-11) Stemming: off, or the language whose forms each bare word stands for (docs/LOG_QUERY_LANGUAGE.md, section 3).
  const stemmingSelect = el('select', 'logs-stemming cf-field');
  stemmingSelect.setAttribute('aria-label', 'stemming');
  stemmingSelect.title = 'Stemming: also find the other forms of each word not in quotes';
  stemmingSelect.append(Object.assign(el('option', null, 'stemming off'), { value: '' }));
  stemmingSelect.append(Object.assign(el('option', null, 'stem: auto'), { value: 'auto' }));   // each word path's own language(s), detected
  for (const language of stemmingLanguages()) stemmingSelect.append(Object.assign(el('option', null, `stem: ${language}`), { value: language }));
  stemmingSelect.value = rememberedLogStemming() ?? '';
  line.append(tableSelect, rangeSelect, fromInput, toInput, input, stemmingSelect);
  const body = el('div', 'logs-body');
  const tree = el('ul', 'logs-tree cf-mono');
  tree.setAttribute('aria-label', 'clauses');
  const hitsFrame = el('div', 'logs-hits');
  const hitsTitle = el('div', 'logs-hits-title', 'entries');
  const viewport = el('div', 'logs-viewport cf-mono');
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'listbox');
  viewport.setAttribute('aria-label', 'entries');
  const spacer = el('div', 'logs-spacer');
  const rowsLayer = el('div', 'logs-rows');
  viewport.append(spacer, rowsLayer);
  hitsFrame.append(hitsTitle, viewport);
  const box = el('pre', 'logs-record cf-mono');
  box.hidden = true;
  box.tabIndex = 0;
  box.setAttribute('aria-label', 'entry');
  const overlay = el('ul', 'logs-overlay cf-mono');
  overlay.hidden = true;
  body.append(tree, hitsFrame, box);
  root.append(line, body, overlay);
  ctx.element.append(root);

  let tables = [];
  let table = null;
  let shape = null;
  let columns = [];
  let names = [];
  let paths = [];
  let run = null;           // the running search: { controller, hits, cursor, done, loading, terms, named }
  let selected = -1;
  let debounce = 0;
  let pending = false;
  let wantedTable = initial.table ?? null;   // a table a restored state names before the tables are listed   // a search is scheduled (the debounce has not fired yet)
  let suggestController = null;
  let suggestions = [];
  let suggestAt = -1;
  let opened = -1;
  let marks = [];
  let mark = -1;

  const say = (message) => ctx.status?.set?.(message);

  async function loadTables() {
    const listed = ctx.session?.tables?.list?.().tables ?? [];
    const runtime = listed.filter((t) => t.kind === 'runtime');
    const timed = runtime.filter((t) => logTableOf(t).hasTime);
    tables = [...timed, ...runtime.filter((t) => !timed.includes(t))];
    tableSelect.replaceChildren(...tables.map((t) => Object.assign(el('option', null, t.name), { value: t.name })));
    if (tables.length && !table) await useTable(tables.some((t) => t.name === wantedTable) ? wantedTable : tables[0].name);
  }

  async function useTable(name) {
    const found = tables.find((t) => t.name === name) ?? null;
    table = found;
    tableSelect.value = name;
    shape = found ? logTableOf(found) : null;
    columns = found ? found.columns().map((c) => c.name) : [];
    rangeSelect.disabled = !shape?.hasTime;
    try { paths = found ? (await found.indexes()).map((i) => i.path) : []; } catch { paths = []; }
    names = fieldNamesOf(paths);
    search();
  }

  function range() {
    if (!shape?.hasTime) return null;
    if (rangeSelect.value === 'custom') {
      const from = fromInput.value.trim() ? Date.parse(withZone(fromInput.value.trim())) : -8.64e15;
      const to = toInput.value.trim() ? Date.parse(withZone(toInput.value.trim())) : Date.now() + 1;
      return Number.isNaN(from) || Number.isNaN(to) ? { error: 'a time is written 2026-11-11 or 2026-11-11T08:00:00Z' } : to <= from ? { error: 'the range ends before it starts' } : { from, to };
    }
    const now = Date.now();
    return { from: now - PRESETS[Number(rangeSelect.value)][1], to: now + 1 };
  }
  const withZone = (t) => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : /[zZ]|[+-]\d{2}:\d{2}$/.test(t) ? t : `${t}Z`);

  function showTree(rows) { tree.replaceChildren(...rows.map((r) => el('li', r.error ? 'logs-error' : null, r.text))); }

  function stop() { run?.controller.abort(); run = null; }

  /** Parses, binds and runs the query on the line (the latest wins). */
  function search() {
    clearTimeout(debounce);
    pending = false;
    stop();
    if (ctx.isActive?.()) ctx.history?.update?.();   // the entry names this search (its table, query and range), rewritten in place
    closeBox();
    selected = -1;
    if (!table || !shape) { showTree([{ text: 'no table to search', error: true }]); renderHits(); return; }
    const written = parseLogQuery(input.value, shape);
    if (!written.ok) { showTree([{ text: `✗ parse error at position ${written.position}`, error: true }, { text: written.error, error: true }]); renderHits(); return; }
    const language = stemmingSelect.value || null;
    const controller = new AbortController();
    run = { controller, hits: [], cursor: null, done: false, loading: false, top: written.top, terms: [], named: new Set() };
    renderHits();
    const current = run;
    // STEMMED FIRST, off the keystroke: each bare word's forms are a read of the table's word index (src/session/logstems.js).
    (language ? stemLogQuery(written, language, table, shape, { signal: controller.signal }) : Promise.resolve({ parsed: written, stems: [] })).then(({ parsed, stems }) => {
      if (run !== current) return;
      const refused = stems.find((x) => x.refused);
      if (refused) say(`stemming: '${refused.word}' was searched as written (${refused.refused})`);
      start(current, written, parsed, stems);
    }, (e) => { if (run === current && e?.name !== 'AbortError') { showTree([{ text: `✗ ${e?.message ?? e}`, error: true }]); current.done = true; renderHits(); } });
  }

  // Binds the (stemmed) parse and starts its search and its counts.
  function start(current, written, parsed, stems) {
    const bound = bindLogQuery(parsed.root, shape);
    const rank = parsed.rank.map((t) => bindLogQuery(t, shape));
    const error = bound.error ?? rank.find((r) => r.error)?.error;
    if (error) { showTree([{ text: `✗ ${error}`, error: true }]); current.done = true; renderHits(); return; }
    const when = range();
    if (when?.error) { showTree([{ text: `✗ ${when.error}`, error: true }]); current.done = true; renderHits(); return; }
    const options = { signal: current.controller.signal };
    const generator = when === null ? idOrder(table, shape, bound.condition, options)
      : rank.length ? (table.canWeigh ? rankedByRelevance : ranked)(table, shape, bound.condition, rank.map((r) => r.condition), parsed.rank.map((t) => t.weight ?? 1), when.from, when.to, options)
        : newestFirst(table, shape, bound.condition, when.from, when.to, options);
    current.cursor = generator[Symbol.asyncIterator]();
    current.terms = positiveTerms(written.root, { stems: stems.map((x) => ({ word: x.word, words: x.forms })) });
    current.named = namedFields(written.root);
    const clauses = clausesOf(parsed);
    showTree(clauses.map((c) => ({ text: `${'  '.repeat(c.depth)}${c.label} (…)` })));
    renderHits();
    loadMore().then(() => countClauses(current, clauses, when));
  }

  function clausesOf(parsed) {
    const out = [];
    const walk = (n, depth) => {
      if (depth > 300) return;
      out.push({ node: n, depth, label: labelOf(n) });
      for (const c of n.type === 'and' || n.type === 'or' ? n.children : n.type === 'not' ? [n.child] : []) walk(c, depth + 1);
    };
    if (parsed.query) walk(parsed.query, 0);
    for (const t of parsed.rank) out.push({ node: t, depth: 0, label: `RANK ${labelOf(t)}${t.weight && t.weight !== 1 ? ` WEIGHT ${t.weight}` : ''}` });
    return out;
  }

  async function countClauses(current, clauses, when) {
    for (let k = 0; k < clauses.length; ++k) {
      if (run !== current || current.controller.signal.aborted) return;
      const bound = bindLogQuery(clauses[k].node, shape);
      let shown = '?';
      if (!bound.error) {
        try {
          const n = await countMatches(table, shape, bound.condition, when?.from ?? null, when?.to ?? null, COUNT_CAP, { signal: current.controller.signal });
          shown = n >= COUNT_CAP ? `${COUNT_CAP.toLocaleString('en-US')}+` : n.toLocaleString('en-US');
        } catch (e) { if (e?.name === 'AbortError') return; shown = '?'; }
      }
      if (run !== current) return;
      const item = tree.children[k];
      if (item) item.textContent = `${'  '.repeat(clauses[k].depth)}${clauses[k].label} (${shown})`;
    }
  }

  async function loadMore() {
    const current = run;
    if (!current || current.done || current.loading || !current.cursor) return;
    current.loading = true;
    try {
      for (let n = 0; n < PAGE; ++n) {
        if (current.top !== null && current.hits.length >= current.top) { current.done = true; break; }
        const next = await current.cursor.next();
        if (next.done) { current.done = true; break; }
        const hit = next.value;
        current.hits.push({ ...hit, reference: referenceRow(hit, columns), matched: `  ${matchedRow(hit.entry, current.terms, current.named)}` });
      }
    } catch (e) {
      if (e?.name !== 'AbortError') { current.done = true; say(`the search stopped: ${e?.message ?? e}`); }
    } finally {
      current.loading = false;
    }
    if (run !== current) return;
    if (selected < 0 && current.hits.length) selected = 0;
    renderHits();
  }

  function renderHits() {
    const hits = run?.hits ?? [];
    hitsTitle.textContent = `entries (${hits.length.toLocaleString('en-US')}${run && !run.done ? ` loaded${shape?.hasTime ? ', newest first' : ''}…` : ''})`;
    spacer.style.height = `${hits.length * ITEM_PX}px`;
    const top = Math.max(0, Math.floor(viewport.scrollTop / ITEM_PX) - OVERSCAN);
    const count = Math.ceil((viewport.clientHeight || 400) / ITEM_PX) + OVERSCAN * 2;
    const rows = [];
    for (let k = top; k < Math.min(hits.length, top + count); ++k) {
      const item = el('div', k === selected ? 'logs-hit logs-selected' : 'logs-hit');
      item.style.top = `${k * ITEM_PX}px`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(k === selected));
      item.dataset.index = String(k);
      item.append(el('div', 'logs-ref', hits[k].reference), el('div', 'logs-matched', hits[k].matched));
      rows.push(item);
    }
    rowsLayer.replaceChildren(...rows);
    if (run && !run.done && selected >= hits.length - 20) loadMore();
  }

  function select(index) {
    const hits = run?.hits ?? [];
    if (!hits.length) return;
    selected = Math.max(0, Math.min(hits.length - 1, index));
    const y = selected * ITEM_PX;
    if (y < viewport.scrollTop) viewport.scrollTop = y;
    else if (y + ITEM_PX > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = y + ITEM_PX - viewport.clientHeight;
    renderHits();
  }

  // ---- the entry box: marks and stepping -------------------------------------------------------------------------------------

  function openBox(index, landOnLast = false) {
    const hits = run?.hits ?? [];
    if (index < 0 || index >= hits.length) return;
    opened = index;
    select(index);
    const text = JSON.stringify(hits[index].entry, null, 2);
    marks = matchSpans(text, run.terms).map((s) => (Array.isArray(s) ? s : [s.start, s.end]));
    box.replaceChildren();
    let at = 0;
    marks.forEach(([start, end], k) => {
      box.append(doc.createTextNode(text.slice(at, start)));
      const m = el('mark', 'logs-mark', text.slice(start, end));
      m.dataset.mark = String(k);
      box.append(m);
      at = end;
    });
    box.append(doc.createTextNode(text.slice(at)));
    box.hidden = false;
    hitsFrame.hidden = true;
    mark = marks.length ? (landOnLast ? marks.length - 1 : 0) : -1;
    showMark();
    box.focus();
  }

  function showMark() {
    for (const m of box.querySelectorAll('mark.logs-current')) m.classList.remove('logs-current');
    const current = box.querySelector(`mark[data-mark="${mark}"]`);
    if (current) { current.classList.add('logs-current'); current.scrollIntoView?.({ block: 'nearest' }); }
  }

  async function step(forward) {
    if (forward && mark + 1 < marks.length) { ++mark; showMark(); return; }
    if (!forward && mark > 0) { --mark; showMark(); return; }
    const next = opened + (forward ? 1 : -1);
    if (next < 0) { say('this is the first entry — Ctrl+→ goes on through them'); return; }
    if (next >= (run?.hits.length ?? 0)) {
      if (run && !run.done) { await loadMore(); if (next < run.hits.length) { openBox(next, !forward); return; } }
      say('this is the last entry — Ctrl+← goes back through them');
      return;
    }
    openBox(next, !forward);
  }

  function closeBox() {
    if (box.hidden) return false;
    box.hidden = true;
    hitsFrame.hidden = false;
    opened = -1;
    renderHits();
    return true;
  }

  // ---- suggestions ------------------------------------------------------------------------------------------------------------

  function tokenAtCaret() {
    const text = input.value;
    const caret = input.selectionStart ?? text.length;
    let start = caret;
    while (start > 0 && !/[\s()]/.test(text[start - 1])) --start;
    let end = caret;
    while (end < text.length && !/[\s()]/.test(text[end])) ++end;
    return { start, end, token: text.slice(start, end) };
  }

  function suggest() {
    suggestController?.abort();
    const { start, token } = tokenAtCaret();
    if (!token || !table) { closeOverlay(); return; }
    const controller = new AbortController();
    suggestController = controller;
    suggestFor(table, names, paths, shape?.hasAny ?? false, token, MAX_SUGGESTIONS, controller.signal).then((found) => {
      if (suggestController !== controller) return;
      suggestions = found;
      suggestAt = start;
      overlay.replaceChildren(...found.map((s, k) => el('li', k === 0 ? 'logs-suggest logs-selected' : 'logs-suggest', s)));
      overlay.hidden = found.length === 0;
      overlay.dataset.selected = '0';
    }).catch(() => { /* a suggestion that cannot be read is no suggestion */ });
  }

  function closeOverlay() { suggestController?.abort(); overlay.hidden = true; suggestions = []; }

  function moveOverlay(delta) {
    const k = Math.max(0, Math.min(suggestions.length - 1, Number(overlay.dataset.selected ?? 0) + delta));
    overlay.dataset.selected = String(k);
    [...overlay.children].forEach((li, i) => li.classList.toggle('logs-selected', i === k));
  }

  function acceptSuggestion() {
    const k = Number(overlay.dataset.selected ?? 0);
    const chosen = suggestions[k];
    closeOverlay();
    if (chosen === undefined) return;
    const { start, end } = tokenAtCaret();
    input.value = input.value.slice(0, start) + chosen + input.value.slice(end);
    input.setSelectionRange(start + chosen.length, start + chosen.length);
    schedule();
  }

  function schedule() { clearTimeout(debounce); stop(); pending = true; debounce = setTimeout(search, DEBOUNCE_MS); }

  // ---- events ---------------------------------------------------------------------------------------------------------------

  input.addEventListener('input', () => { schedule(); suggest(); });
  stemmingSelect.addEventListener('change', () => { rememberLogStemming(stemmingSelect.value || null); search(); });
  tableSelect.addEventListener('change', () => useTable(tableSelect.value));
  rangeSelect.addEventListener('change', () => { const custom = rangeSelect.value === 'custom'; fromInput.hidden = toInput.hidden = !custom; search(); });
  fromInput.addEventListener('change', search);
  toInput.addEventListener('change', search);
  viewport.addEventListener('scroll', () => renderHits());
  viewport.addEventListener('click', (e) => { const item = e.target.closest?.('.logs-hit'); if (item) select(Number(item.dataset.index)); });
  viewport.addEventListener('dblclick', (e) => { const item = e.target.closest?.('.logs-hit'); if (item) openBox(Number(item.dataset.index)); });
  overlay.addEventListener('mousedown', (e) => { const li = e.target.closest?.('li'); if (!li) return; e.preventDefault(); overlay.dataset.selected = String([...overlay.children].indexOf(li)); acceptSuggestion(); });

  function onKey(e) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (!overlay.hidden && doc.activeElement === input) {
      if (e.key === 'ArrowDown') { moveOverlay(1); return true; }
      if (e.key === 'ArrowUp') { moveOverlay(-1); return true; }
      if (e.key === 'Enter') { acceptSuggestion(); return true; }
      if (e.key === 'Escape') { closeOverlay(); return true; }
    }
    if (!box.hidden) {
      if (ctrl && !e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { step(e.key === 'ArrowRight'); return true; }
      if (e.key === 'Escape' && !ctrl && !e.altKey) { closeBox(); viewport.focus(); return true; }
      return false;
    }
    if (e.key === 'Enter' && !ctrl && !e.altKey && selected >= 0 && doc.activeElement !== tableSelect && doc.activeElement !== rangeSelect) { openBox(selected); return true; }
    const page = Math.max(1, Math.floor((viewport.clientHeight || 400) / ITEM_PX) - 1);
    const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
    if (e.key in moves && !e.altKey && doc.activeElement !== tableSelect && doc.activeElement !== rangeSelect) { select((selected < 0 ? 0 : selected) + moves[e.key]); return true; }
    return false;
  }

  loadTables();

  return {
    element: root,
    activate() { input.focus(); renderHits(); },
    deactivate() { closeOverlay(); },
    focus() { if (!box.hidden) box.focus(); else input.focus(); },
    onKey,
    snapshot() { return { table: table?.name ?? null, query: input.value, range: rangeSelect.value, from: fromInput.value, to: toInput.value }; },
    restore(state) {
      if (!state) return;
      if (state.range) { rangeSelect.value = state.range; fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom'; }
      if (typeof state.from === 'string') fromInput.value = state.from;
      if (typeof state.to === 'string') toInput.value = state.to;
      if (typeof state.query === 'string') input.value = state.query;
      if (!tables.length) { wantedTable = state.table ?? null; return; }   // listed later: loadTables opens it
      if (state.table && state.table !== table?.name) useTable(state.table); else search();
    },
    api: {
      /** Opens a search of `table` (a customer-defined table's name), with `query` on the line and `range` a preset's index or 'custom'. */
      open(args = {}) {
        ctx.history?.push?.();
        return this.show(args);
      },
      /** (2026-11-20) As `open`, without an entry of its own: the Search panel, which pushes the entry, opens it so. */
      show(args = {}) {
        if (typeof args.query === 'string') input.value = args.query;
        if (args.range !== undefined) { rangeSelect.value = String(args.range); fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom'; }
        if (args.from !== undefined) fromInput.value = args.from;
        if (args.to !== undefined) toInput.value = args.to;
        if (args.table && args.table !== table?.name) return useTable(args.table);
        search();
        return undefined;
      },
      /** For tests and other panels: what is on screen. */
      /** The Stemming setting: a language, or null for off. */
      setStemming(language) { stemmingSelect.value = language ?? ''; rememberLogStemming(language ?? null); search(); },
      state() { return { stemming: stemmingSelect.value || null, table: table?.name ?? null, query: input.value, hitCount: run?.hits.length ?? 0, done: !pending && (run?.done ?? true), selected, opened, mark, marks: marks.length, ids: (run?.hits ?? []).map((h) => h.id), entries: (run?.hits ?? []).slice(0, 200).map((h) => h.entry), overlay: overlay.hidden ? [] : [...suggestions], tree: [...tree.children].map((li) => li.textContent) }; },
    },
    dispose() { clearTimeout(debounce); stop(); suggestController?.abort(); },
  };
}

const labelOf = (n) => {
  switch (n.type) {
    case 'and': return 'AND';
    case 'or': return 'OR';
    case 'not': return 'NOT';
    case 'term': return `${n.field ? `${n.field}:` : ''}${n.quoted ? `"${n.term}"` : n.term}`;
    case 'phrase': return `${n.field ? `${n.field}:` : ''}"${n.words.join(' ')}"`;
    case 'wildcard': return `${n.field ? `${n.field}:` : ''}${n.pattern}`;
    case 'near': return `${n.field ? `${n.field}:` : ''}"${n.words.join(' ')}"${n.ordered ? '/' : '@'}${n.range}`;
    case 'compare': return `${n.field}${n.op}${n.value}`;
    case 'stem': return `${n.field ? `${n.field}:` : ''}${n.word} ~ {${n.forms.join(', ')}}`;
    default: return '?';
  }
};
