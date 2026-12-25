/**
 * <pitch>
 * The Search panel (port of SearchView + HitDrillView): a read-only scope prefix and the query line over a 20/80 split of the evaluated
 * query tree and the two-row hit list, with a term-autocomplete overlay under the caret.
 * </pitch>
 * <pledge>
 * Parses here (its errors and their positions as the reader types) and asks the session for the rest (`session.query`, 2026-10-30): the tree's
 * counts, the RANK rows' facts and the hits in order, a page at a time. Ids are the session's strings. A piece hit is opened with this search
 * (`documents.openAt(id, { query: { text, scope } })`), which puts the reading view in query mode (BEHAVIOR.Documents §3.10); the drill view
 * marks the matches in its file pane and steps through them with CTRL+← / → (§7). The behaviour is docs/BEHAVIOR.Search.md and README.md here.
 * (2026-11-02) THE STEMMING SETTING: off, or a language of src/shared/stemming.js, chosen in the control at the end of the query line (or turned on
 * and off with CTRL+M) and remembered in this browser (localStorage, STEMMING_KEY), never in the database. The query typed here is asked with it
 * (`session.query`'s `stemming`), and the marks, the drill and a piece opened in query mode carry it; a refused or cut-short expansion is said in
 * the status line. A stored query is never asked with it (the reading view asks those itself, unstemmed).
 * (2026-11-03) The setting may also be `auto`, each field's own language(s) (src/shared/detect.js), and `auto` is what a reader who never chose
 * gets: the remembered value is the language, `auto` or `off` (anything else is off too), and nothing remembered is `auto`. Under `auto` the
 * query pane's title says what was picked (`query · stemming auto: english`, as the console explorer's does), and a language left out because it
 * needs the wildcard index is said in the status line.
 * (2026-11-20, James) WHAT IS SEARCHED is the "search in" drop-down above the query line (the console's SearchScreen): `Documents`, the default, or any
 * customer-defined table that is not a sphere's member, by name ignoring case; F4 puts the keyboard on it. A table is searched as a log
 * (panels/logs `createLogSearch`, the former Logs tab), whose keys, entry state and API this panel forwards while it is chosen. A change of choice carries
 * the query line's text over and rewrites the entry in place; a store with no documents opens on its first table. `api.open({ table })` (and
 * `openLog`) opens a table's search, `api.open({ scope, query })` the documents'; the entry of a table's search is `{ target, logs }` (urlstate.js writes
 * it as `tab=search&table=…`, and still reads an older `tab=logs` link).
 * </pledge>
 */
//
// TYPING NEVER BLOCKS. An edit restarts a 250 ms timer and asks for suggestions for the token at the caret (latest wins); when the timer fires
// the query is parsed and evaluated in the background (latest wins: ctx.latest('q')) and the panes are replaced only by the newest result.
// THE KEYS ARRIVE HERE rather than at each pane (TypeAndPickKeys): typing and the caret keys always reach the query line; ↑ ↓ PageUp PageDown
// always reach the hit list — or the tree while it has focus; ENTER opens the selected hit from wherever the focus is; TAB / Shift+TAB cycle
// line → tree → hits; BACKSPACE always edits the query here and never means Back. While the overlay is open over the focused line, its
// ↑ ↓ ENTER ESC come first.
// A HIT IN A DOCUMENT IS A PLACE IN IT: a piece opens the reading view there (ctx.explorer.documents.openAt); a file — which has no place to
// be taken to — opens the side-by-side drill (hits left, the file right) as a mode of this panel.
// HISTORY (Common §5.2 rule 7): a search is an entry of the browser's history (`#tab=search&scope=…&q=…&hit=<id>`); typing and moving the
// selection rewrite it in place; F2 / Ctrl+S here, a search opened from elsewhere, and the drill each push a new one. ESC and Back are the
// same pop: the drill closes, the previous search comes back re-evaluated with its hit selected.

import { registerPanel } from '../../shell/explorer.js';
import * as core from '../../core/index.js';
import { HitList } from './hitlist.js';
import { TreeList, queryRows, errorRows } from './tree.js';
import { SourceViewer } from './viewer.js';
import { addStylesheet } from '../../shell/stylesheet.js';
import { stemmingLanguages, isStemmingLanguage } from '../../../shared/stemming.js';
import { AUTO } from '../../../shared/detect.js';
import { createLogSearch } from '../logs/panel.js';

export const DEBOUNCE_MS = 250;
export const DRILL_RETARGET_MS = 150;
export const OVERLAY_MAX_WIDTH = 40;
/** A hit named by id alone (a pasted link's `hit=`) is looked for among this many of the result's first ids, where the set cannot say where it is. */
export const MAX_HIT_SEEK = 10_000;

/** Where this browser remembers the Stemming setting (a language, `auto`, or `off`; nothing remembered is `auto`). */
export const STEMMING_KEY = 'wfdbx.search.stemming';
/** (2026-11-03) What CTRL+M turns stemming on in when none was chosen before, and the setting of a reader who never chose: each field's own language. */
export const DEFAULT_STEMMING = AUTO;
/** How the remembered setting says off, told apart from nothing remembered (which is `auto`). */
const STEMMING_OFF = 'off';

/** Whether `value` is a Stemming setting that stems: a language, or `auto`. */
export const isStemmingSetting = (value) => value === AUTO || isStemmingLanguage(value);

/** The remembered Stemming setting: a language or `auto`, or null for off; `auto` when nothing is remembered or storage cannot be read. */
export function rememberedStemming() {
  try {
    const value = globalThis.localStorage?.getItem(STEMMING_KEY);
    if (value === null || value === undefined) return DEFAULT_STEMMING;
    return isStemmingSetting(value) ? value : null;   // 'off', or a language this build does not know
  } catch { return DEFAULT_STEMMING; }
}

function rememberStemming(language) {
  try { globalThis.localStorage?.setItem(STEMMING_KEY, language ?? STEMMING_OFF); } catch { /* a preference that cannot be kept is not worth an error */ }
}

/**
 * What the status line says about a query's expansions (session.query's `stems`): the words refused (searched as written, and why) or cut short;
 * null when every expansion was whole.
 * @param {{ word: string, refused: string|null, complete: boolean }[]} stems
 */
export function stemmingNotice(stems) {
  const refused = [...new Map((stems ?? []).filter((x) => x?.refused).map((x) => [x.word, x.refused])).entries()];
  const partial = [...new Set((stems ?? []).filter((x) => x && !x.refused && x.complete === false).map((x) => x.word))];
  const leftOut = [...new Map((stems ?? []).filter((x) => x && !x.refused && x.leftOut?.length).flatMap((x) => x.leftOut.map((l) => [l, x.leftOutBecause]))).keys()];
  const parts = [];
  if (refused.length > 0) parts.push(`stemming: searched exactly as written — ${refused[0][1]} (${refused.map(([w]) => w).join(', ')})`);
  // (2026-11-03, auto) a language among a field's that this store cannot stem in: the others' forms were searched
  if (leftOut.length > 0) parts.push(`stemming: ${leftOut.join(', ')} ${leftOut.length === 1 ? 'needs' : 'need'} the wildcard index, which this database does not keep, so ${leftOut.length === 1 ? 'its' : 'their'} forms were left out`);
  if (partial.length > 0) parts.push(`stemming: the forms of ${partial.join(', ')} were cut short (too many words read); more may match`);
  return parts.length > 0 ? parts.join('; ') : null;
}

const cssHref = new URL('./search.css', import.meta.url).href;

// Linked once, or found inline in the single-file build (shell/stylesheet.js).
function ensureStylesheet(doc) {
  addStylesheet(doc, cssHref);
}

/** `{ field, schemaType }` or null — from whatever shape a caller passed (`field` or `fieldScope`). */
export function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const field = scope.field ?? scope.fieldScope ?? null;
  const schemaType = scope.schemaType ?? null;
  return field || schemaType ? { field: field || null, schemaType: schemaType || null } : null;
}

const sameScope = (a, b) => (a?.field ?? null) === (b?.field ?? null) && (a?.schemaType ?? null) === (b?.schemaType ?? null);

/**
 * The positive terms as KWIC and the viewer mark them (core/querymarks.js, where the reading view's query mode reads them too, so the hit list
 * and the marks in a document can never disagree about what matched).
 */
export const highlightTerms = core.highlightTerms;

/**
 * The ranking terms the tree shows apart (`treeRows`' second argument), each with its own count and weight: only when the set expression does not
 * hold them — the boolean query has a positive part, so they order its records and do not widen it (docs/QUERY_LANGUAGE.md §5). Null otherwise
 * (they are the root's own rows then).
 * @param {{ root: object, query: object|null, rank: object[], scored?: { node: object, weight: number, evaluated: { hitCount: number } }[] }} outcome  core.search's
 */
export function rankingRowsOf(outcome) {
  if (!outcome?.rank?.length || outcome.root !== outcome.query || !outcome.scored?.length) return null;
  return outcome.scored.map(({ node, weight, evaluated }) => ({ node, weight, hitCount: evaluated.hitCount }));
}

registerPanel('search', (ctx) => {
  const doc = ctx.element.ownerDocument;
  ensureStylesheet(doc);
  const session = ctx.session;
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  // ---- DOM ------------------------------------------------------------------------------------------------------------------------

  const root = el('div', 'search');
  const line = el('div', 'search-line');
  const prefix = el('span', 'search-prefix cf-mono');
  prefix.setAttribute('aria-label', 'scope');
  const input = el('input', 'search-input cf-field cf-mono');
  input.type = 'text';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'query');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  // The Stemming setting (2026-11-02): off, or the language whose forms each bare word stands for.
  const stemmingSelect = el('select', 'search-stemming cf-field');
  stemmingSelect.setAttribute('aria-label', 'stemming');
  stemmingSelect.title = 'Stemming: also find the other forms of each word not in quotes (Ctrl+M: on / off)';
  stemmingSelect.append(Object.assign(el('option', null, 'stemming off'), { value: '' }));
  stemmingSelect.append(Object.assign(el('option', null, 'stem: auto'), { value: AUTO }));   // (2026-11-03) each field's own language
  for (const language of stemmingLanguages()) stemmingSelect.append(Object.assign(el('option', null, `stem: ${language}`), { value: language }));
  line.append(prefix, input, stemmingSelect);

  const main = el('div', 'search-split search-split-query');
  const tree = new TreeList(doc);
  const queryPane = pane('query', tree.element, 'search-query-pane');
  const hits = new HitList({
    session, doc, corpusUrl: ctx.corpusUrl,
    onActivate: (hit, position) => openHit(hit, position),
    // Moving the selection is not a jump: the entry is rewritten with it (hit=<id>), so Back to this search re-selects it.
    onSelectionChange: () => { awaitedSelection = null; changed(); },
  });
  const hitsPane = pane('hits (0)', hits.element, 'search-hits-pane');
  main.append(queryPane.element, hitsPane.element);

  const overlay = el('div', 'search-overlay cf-overlay cf-mono');
  overlay.id = 'search-suggestions';
  overlay.setAttribute('role', 'listbox');
  overlay.setAttribute('aria-label', 'suggestions');
  overlay.hidden = true;
  input.setAttribute('aria-controls', overlay.id);

  // The drill view: a mode of this panel, not a shell entry.
  const drill = el('div', 'search-drill');
  drill.hidden = true;
  const drillTitle = el('div', 'search-drill-title', 'Hit');
  const drillSplit = el('div', 'search-split');
  let drillList = null;
  const viewer = new SourceViewer({ doc, session, corpusUrl: ctx.corpusUrl });
  const drillLeft = pane('hits', el('div'), 'search-drill-hits');
  const drillRight = pane('file: ', viewer.element, 'search-drill-file');
  drillSplit.append(drillLeft.element, drillRight.element);
  drill.append(drillTitle, drillSplit);

  root.append(line, main, drill, overlay);

  // (2026-11-20) WHAT IS SEARCHED: the documents (`root`) or a table searched as a log (`logsHost`), chosen in the drop-down above both.
  const screen = el('div', 'search-screen');
  const targetLine = el('div', 'search-target-line');
  const targetSelect = el('select', 'search-target cf-field');
  targetSelect.setAttribute('aria-label', 'search in');
  targetSelect.title = 'What is searched: the documents, or a table (F4)';
  targetLine.append(el('span', 'search-target-label', 'search in'), targetSelect, el('span', 'search-target-hint', 'F4'));
  const logsHost = el('div', 'search-logs');
  logsHost.hidden = true;
  screen.append(targetLine, root, logsHost);

  function pane(title, body, cls) {
    const section = el('section', `search-pane ${cls}`);
    const heading = el('div', 'search-pane-title', title);
    section.append(heading, body);
    return { element: section, title: heading };
  }

  // ---- state ----------------------------------------------------------------------------------------------------------------------

  let target = null;              // the table searched as a log, or null for the documents
  let logs = null;                // that log search, built when a table is first chosen
  let scope = null;
  let debounce = 0;
  let evaluations = 0;
  let lastEvaluated = null;       // { text, scope } of the result on screen
  let pendingRestore = null;      // a hit selection to land on when the next result arrives
  let pendingDrill = null;        // a drill to re-enter once that result is on screen ({ index, id })
  let awaitedSelection = null;    // the selection a restore asked for, until the list has landed it (what the entry must keep meanwhile)
  let suggestions = [];
  let overlaySelected = -1;
  let suppressSuggest = false;
  let terms = [];
  let inDrill = false;
  let drillReturnFocus = null;
  let drillTimer = 0;
  let stemming = rememberedStemming();       // the Stemming setting: a language or `auto`, or null for off
  let lastStemming = stemming ?? DEFAULT_STEMMING;   // what CTRL+M turns it back on in
  stemmingSelect.value = stemming ?? '';
  root.dataset.stemming = stemming ?? 'off';

  // The entry is rewritten, debounced by the shell (only while this panel is the one showing).
  const changed = () => { if (ctx.isActive()) ctx.history?.update?.(); };

  function setScope(next) {
    scope = normalizeScope(next);
    const text = core.buildPrefixText(scope);
    prefix.textContent = text;
    prefix.hidden = text.length === 0;
    root.dataset.scoped = String(text.length > 0);
  }
  setScope(null);
  root.dataset.pending = 'false';
  root.dataset.evaluations = '0';
  root.dataset.suggesting = 'false';

  const setHitsTitle = (n) => { hitsPane.title.textContent = `hits (${n})`; };
  const evalScope = () => (scope ? { field: scope.field, schemaType: scope.schemaType } : null);

  // ---- evaluation (debounced, latest wins) -----------------------------------------------------------------------------------------

  function restartDebounce() {
    clearTimeout(debounce);
    root.dataset.pending = 'true';
    debounce = setTimeout(() => { debounce = 0; runEvaluation(); }, DEBOUNCE_MS);
  }

  function clearPanes() {
    tree.clear();
    hits.clear();
    setHitsTitle(0);
    terms = [];
  }

  async function runEvaluation() {
    clearTimeout(debounce);
    debounce = 0;
    const text = input.value;
    const signal = ctx.latest('q');
    root.dataset.evaluations = String(++evaluations);
    // data-pending (a test hook) stays 'true' until THIS evaluation has put its result on screen: clearing it when the evaluation only
    // starts would leave a window, while the postings are still being read, in which the page looks settled on the previous result.
    root.dataset.pending = 'true';
    try { await evaluate(text, signal); } finally { if (!signal.aborted && !debounce) root.dataset.pending = 'false'; }
  }

  async function evaluate(text, signal) {
    const asked = { text, scope, stemming };
    const restore = pendingRestore;
    const drillWanted = pendingDrill;
    pendingRestore = null;
    pendingDrill = null;
    if (text.trim().length === 0) { lastEvaluated = asked; clearPanes(); return; }
    // The display parses (its errors and their positions); the session evaluates and ranks (SPEC "Queries are evaluated by data access").
    const parsed = core.parse(text, { fieldScope: scope?.field ?? null, isWordField: (p) => session.isWordField(p) });
    let answer = null;
    let failure = parsed.ok ? null : parsed;
    if (parsed.ok) {
      try {
        answer = await ctx.busy(session.query(parsed, { scope: evalScope(), signal, stemming }), 'searching');
      } catch (e) {
        if (core.isAbortError(e) || signal.aborted) return;
        failure = { error: e?.message ?? String(e), position: 0 };   // an evaluation failure is shown like a parse error at 0
      }
    }
    if (signal.aborted) return;
    lastEvaluated = asked;
    if (failure) {
      tree.setRows(errorRows(failure.error, failure.position), { error: true });
      hits.clear();
      setHitsTitle(0);
      terms = [];
      return;
    }
    // The ranking terms and the boolean query's positive terms: the root alone may not hold the ranking terms (2026-10-22: they only order a
    // boolean query that has a positive part).
    // A stemmed bare word marks every form it matched (answer.stems), so what is marked is what matched (2026-11-02).
    terms = highlightTerms(core.positiveTerms({ rank: parsed.rank, query: parsed.query }, { stems: answer.stems }));
    const notice = stemmingNotice(answer.stems);
    if (notice) ctx.status?.set?.(notice);
    // (2026-11-03) under auto the query pane says what was picked, as the console explorer's title does
    queryPane.title.textContent = answer.chosen ? `query · stemming ${answer.chosen}` : 'query';
    root.dataset.stemmingChosen = answer.chosen ?? '';
    tree.setRows(queryRows(answer.tree, answer.ranking, parsed.top));
    setHitsTitle(answer.count);   // TOP n keeps the first n
    // A ranked query lists its hits by score (relevance where the store keeps frequencies, else coordination level), highest first; an unranked one
    // in the set's own order (README "Order").
    const ordered = answer.hits;
    const selection = restore ? { ...restore, selectIndex: await positionOf(ordered, restore, signal) } : {};
    if (signal.aborted) return;
    hits.setResult(ordered, terms, selection);
    if (drillWanted && ordered?.size > 0) {
      const at = Number.isInteger(selection.selectIndex) && selection.selectIndex >= 0 ? selection.selectIndex : 0;
      const drillAt = Number.isInteger(drillWanted.index) ? drillWanted.index : await positionOf(ordered, { selectedHit: drillWanted.id }, signal);
      if (signal.aborted) return;
      enterDrill(at, { remember: false, drillIndex: Number.isInteger(drillAt) && drillAt >= 0 ? drillAt : at });
    }
  }

  // Where a remembered hit is in a result: its index when the entry kept one, else (a pasted link names only the id) where the set says it
  // is — at once for an in-memory list, by paging a bounded prefix otherwise. -1 when it is not among them: the first hit is selected.
  async function positionOf(ids, { selectIndex = null, selectedHit = null } = {}, signal) {
    if (Number.isInteger(selectIndex) && selectIndex >= 0) return selectIndex;
    selectedHit = core.asId(selectedHit);
    if (selectedHit === null || !ids) return -1;
    if (typeof ids.indexOf === 'function') return ids.indexOf(selectedHit);
    const n = Math.min(ids.size ?? 0, MAX_HIT_SEEK);
    for (let at = 0; at < n; at += 1000) {
      let page;
      try { page = await ids.page(at, Math.min(1000, n - at), { signal }); } catch { return -1; }
      if (signal?.aborted || !page?.length) return -1;
      const k = page.indexOf(selectedHit);
      if (k >= 0) return at + k;
    }
    return -1;
  }

  function onEdit() {
    // An edit supersedes the evaluation in flight too, not only the timer: its result would describe text no longer in the field.
    ctx.latest('q');
    restartDebounce();
    awaitedSelection = null;
    changed();   // typing is not a jump: this search's entry carries the new text (q=)
    if (suppressSuggest) { suppressSuggest = false; return; }
    updateSuggestions();
  }
  input.addEventListener('input', onEdit);

  // ---- autocomplete ---------------------------------------------------------------------------------------------------------------

  // Word-field terms are lower-cased by the tokenizer, so the prefix sent to a WORD field is lower-cased (Search §3.4 web decision b); a
  // value field's prefix is sent as typed. The field part of `field:prefix` keeps its case — paths are case-sensitive.
  function foldToken(raw) {
    let p = 0;
    while (p < raw.length && (raw[p] === '(' || /\s/u.test(raw[p]))) ++p;
    const quote = raw[p] === '"' ? 1 : 0;
    const body = raw.slice(p + quote);
    const colon = body.indexOf(':');
    if (colon >= 0 && core.isFieldPath(body.slice(0, colon))) {
      const field = body.slice(0, colon);
      if (!session.isWordField(field)) return raw;
      return raw.slice(0, p + quote + colon + 1) + body.slice(colon + 1).toLowerCase();
    }
    // A lone keyword (all capitals) is kept as typed, so the suggester still sees a keyword (S-35); lowered, `AND` would be the word `and`.
    if (core.isOperatorWord(body)) return raw;
    const target = scope?.field ?? null;
    return target && !session.isWordField(target) ? raw : raw.toLowerCase();
  }

  async function updateSuggestions() {
    const signal = ctx.latest('suggest');
    root.dataset.suggesting = 'true';
    signal.addEventListener('abort', () => { root.dataset.suggesting = 'false'; }, { once: true });
    try { await suggestFor(signal); } finally { if (!signal.aborted) root.dataset.suggesting = 'false'; }
  }

  async function suggestFor(signal) {
    const caret = input.selectionStart ?? input.value.length;
    const { start, token } = core.tokenAtCaret(input.value, caret);
    if (token.length === 0) { closeOverlay(); return; }
    let results;
    try {
      results = await core.suggest(session, scope ? { field: scope.field } : null, foldToken(token), { max: core.MAX_SUGGESTIONS, signal });
    } catch (e) {
      if (!core.isAbortError(e) && !signal.aborted) closeOverlay();   // a suggestion failure is non-fatal: no overlay
      return;
    }
    if (signal.aborted || doc.activeElement !== input) return;
    showOverlay(results.filter((s) => typeof s === 'string' && s.length > 0), start);
  }

  let chWidth = 0;
  function charWidth() {
    if (chWidth > 0) return chWidth;
    const probe = el('span', 'search-probe cf-mono', '0000000000');
    line.append(probe);
    chWidth = probe.getBoundingClientRect().width / 10 || 8;
    probe.remove();
    return chWidth;
  }

  function showOverlay(list, tokenStart) {
    if (list.length === 0) { closeOverlay(); return; }
    suggestions = list;
    overlaySelected = 0;
    const frag = doc.createDocumentFragment();
    list.forEach((s, i) => {
      const row = el('div', 'search-suggestion', s);
      row.id = `search-suggestion-${i}`;
      row.dataset.index = String(i);
      row.setAttribute('role', 'option');
      frag.append(row);
    });
    overlay.replaceChildren(frag);
    const longest = list.reduce((n, s) => Math.max(n, s.length), 0);
    const widthCh = Math.min(OVERLAY_MAX_WIDTH, Math.max(4, longest + 1));
    overlay.style.width = `calc(${widthCh}ch + 2px)`;
    overlay.hidden = false;
    // Under the token: the input's left edge + its padding + the token's column, less what the field has scrolled; clamped inside the panel.
    const rootBox = root.getBoundingClientRect();
    const inputBox = input.getBoundingClientRect();
    const padLeft = parseFloat(getComputedStyle(input).paddingLeft) || 0;
    let left = inputBox.left - rootBox.left + padLeft + tokenStart * charWidth() - input.scrollLeft;
    const maxLeft = Math.max(0, root.clientWidth - overlay.offsetWidth - 2);
    left = Math.min(Math.max(0, left), maxLeft);
    overlay.style.left = `${left}px`;
    overlay.style.top = `${inputBox.bottom - rootBox.top}px`;
    input.setAttribute('aria-expanded', 'true');
    paintOverlay();
  }

  function paintOverlay() {
    for (const row of overlay.children) {
      const on = Number(row.dataset.index) === overlaySelected;
      row.setAttribute('aria-selected', String(on));
      row.classList.toggle('is-selected', on);
      if (on) { input.setAttribute('aria-activedescendant', row.id); row.scrollIntoView?.({ block: 'nearest' }); }
    }
  }

  function closeOverlay() {
    ctx.latest('suggest');   // a request still in flight must not reopen it
    if (overlay.hidden) return;
    overlay.hidden = true;
    overlay.replaceChildren();
    suggestions = [];
    overlaySelected = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  const overlayOpen = () => !overlay.hidden && suggestions.length > 0;

  function moveOverlay(delta) {
    if (suggestions.length === 0) return;
    overlaySelected = Math.min(Math.max(overlaySelected + delta, 0), suggestions.length - 1);   // clamped, no wrap
    paintOverlay();
  }

  // Replace exactly the token around the CURRENT caret (it may have moved since), close, and do not reopen for this edit — but re-evaluate.
  function acceptSuggestion(i = overlaySelected) {
    const replacement = suggestions[i];
    if (replacement === undefined) { closeOverlay(); return; }
    const caret = input.selectionStart ?? input.value.length;
    const { text, caret: at } = core.applySuggestion(input.value, caret, replacement);
    closeOverlay();
    input.value = text;
    input.setSelectionRange(at, at);
    input.focus();
    ctx.latest('q');
    restartDebounce();
    changed();
  }

  overlay.addEventListener('mousedown', (e) => e.preventDefault());   // keep the caret in the field
  overlay.addEventListener('click', (e) => {
    const row = e.target.closest?.('.search-suggestion');
    if (row) acceptSuggestion(Number(row.dataset.index));
  });
  root.addEventListener('mousedown', (e) => { if (overlayOpen() && !overlay.contains(e.target)) closeOverlay(); });
  input.addEventListener('blur', () => { if (doc.activeElement !== input) closeOverlay(); });

  // ---- focus cycle: 0 = query line, 1 = tree, 2 = hits ---------------------------------------------------------------------------

  const focusables = () => [input, tree.element, hits.element];
  function focusIndex(i) {
    if (i !== 0) closeOverlay();   // a suggestion list floating over a pane the caret is no longer in is stale by definition
    focusables()[i].focus();
  }
  function currentFocus() { return focusables().indexOf(doc.activeElement); }

  // ---- opening a hit ---------------------------------------------------------------------------------------------------------------

  function openHit(hit, position) {
    if (!hit) return;
    // ENTER may beat the hit's own record (a fast reader, a cold store): what kind of hit it is decides where it opens, so ask for it first,
    // and act only if the reader is still on this hit when it lands.
    if (hit.kind === null && hit.state === 'loading') {
      if (hit.id === null || hit.id === undefined) return;   // not even its id has arrived: nothing to open yet
      session.record(hit.id).then((entry) => {
        if (!entry || hit.kind !== null) { if (hit.kind !== null) openHit(hit, position); return; }
        if (core.entries.isPiece(entry)) { closeOverlay(); openPiece(hit.id); } else enterDrill(position);
      }, () => enterDrill(position));
      return;
    }
    if (hit.kind === 'piece' && hit.state !== 'unavailable') {
      closeOverlay();
      openPiece(hit.id);   // the shell remembers this search (snapshot) before it shows the reading view
      return;
    }
    enterDrill(position);
  }

  // A piece hit opens the reading view in QUERY MODE (Documents §3.10): it carries this search — the query as evaluated, and its scope — whose
  // positive terms it marks and whose hits CTRL+← / → step through.
  function openPiece(id) {
    const query = lastEvaluated && lastEvaluated.text.trim() ? { text: lastEvaluated.text, scope: lastEvaluated.scope ?? null, stemming: lastEvaluated.stemming ?? null } : null;
    ctx.explorer.documents.openAt(id, query ? { query } : undefined);
  }

  // The drill is a context of its own (drill=<id>): entering it pushes an entry, unless a restore is putting one back.
  function enterDrill(position, { remember = true, drillIndex = position } = {}) {
    if (remember) ctx.history?.push?.();
    if (inDrill) leaveDrill({ focus: false });
    closeOverlay();
    drillReturnFocus = doc.activeElement;
    inDrill = true;
    root.dataset.mode = 'drill';
    main.hidden = true;
    line.hidden = true;
    drill.hidden = false;
    drillList?.dispose();
    drillList = new HitList({
      session, doc, corpusUrl: ctx.corpusUrl, label: 'hits',
      onSelectionChange: (hit) => {
        // Follow the selection after 150 ms of quiet, without taking focus from the list the reader is still stepping through. A selection a
        // CTRL step made lands on the hit's first or last match (landNext); any other leaves the viewer at its first match's line.
        clearTimeout(drillTimer);
        drillLand = landNext;
        changed();
        if (!hit) return;
        drillTimer = setTimeout(() => retarget(hit), DRILL_RETARGET_MS);
      },
    });
    drillList.setShowScores(showScores);
    drillLeft.element.replaceChild(drillList.element, drillLeft.element.lastChild);
    drillPosition = position;
    drillList.setResult(hits.ids, terms, { selectIndex: drillIndex, scrollTop: drillIndex === position ? hits.element.scrollTop : undefined });
    clearTimeout(drillTimer);
    shownId = undefined;
    retarget(hits.hits[drillIndex] ?? null);
    drillList.element.focus();
    changed();
  }
  let drillPosition = -1;
  let shownId;             // the hit the viewer was last pointed at (undefined: none since the drill opened)
  let drillLand = null;   // where the viewer lands on the next retarget: 'first' | 'last' after a CTRL step crossed to another hit, else null
  let landNext = null;    // set only while a CTRL step moves the drill list's selection

  // CTRL+→ / CTRL+← in the drill (Search §7): the viewer's next / previous match; past the file's last (first), the next (previous) hit of the
  // list, landing on its first (last) match once the viewer has followed it. Never awaits: the retarget is the selection's own.
  function drillStep(dir) {
    if (!drillList) return;
    if (viewer.step(dir)) return;
    const at = drillList.selected;
    const next = at + dir;
    if (next < 0) { ctx.status?.set?.('this is the first hit — CTRL+→ goes on through them'); return; }
    if (next >= drillList.total) { ctx.status?.set?.('this is the last hit — CTRL+← goes back through them'); return; }
    if (next >= drillList.loaded) return;   // the next page is still being read (it was asked for well before the selection got here)
    landNext = dir > 0 ? 'first' : 'last';
    try { drillList.select(next); } finally { landNext = null; }
  }

  // ESC / BACKSPACE in the drill: back to the hits — as a Back when the entry behind is this search without the drill.
  function unwindDrill() {
    const target = { ...snapshot(), drill: null };
    if (ctx.history?.unwind) ctx.history.unwind(target, { apply: () => leaveDrill() });
    else leaveDrill();
  }

  // The drill's right pane follows a HIT (its record already read by the list when it has landed; read here when it has not).
  function retarget(hit) {
    const id = hit?.id ?? null;
    // The drill list landing its first page selects the hit the viewer already shows: showing it again would only reset the reader's place in it.
    if (!drillLand && shownId !== undefined && id === shownId) return;
    shownId = id;
    // A split document is named by its text and a raw file by its leaf name, as before; the name lands when it is read.
    const titled = (entry) => {
      if (entry && core.entries.isFile(entry)) return core.documentNamesOf(session).peek(entry.id) ?? '';
      if (entry && core.entries.isPiece(entry)) return core.entries.leafPath(entry);
      return '(record unavailable)';
    };
    const current = () => viewer.element.dataset.id === String(id);
    const named = (entry) => {
      if (!entry || !core.entries.isFile(entry)) return;
      core.documentNamesOf(session).get(entry.id)
        .then((name) => { if (current()) drillRight.title.textContent = `file: ${name ?? core.entries.fileNameOf(entry)}`; }).catch(() => {});
    };
    const known = hit?.kind === 'file' ? hit.document : hit?.kind === 'piece' ? hit.piece : null;
    drillRight.title.textContent = `file: ${known || hit?.state === 'unavailable' || id === null ? titled(known) : ''}`;
    viewer.show(id, terms, { land: drillLand });
    drillLand = null;
    if (known) named(known);
    else if (id !== null && hit?.state !== 'unavailable') {
      session.record(id).then((entry) => { if (!current()) return; drillRight.title.textContent = `file: ${titled(entry)}`; named(entry); }).catch(() => {});
    }
  }

  function leaveDrill({ focus = true } = {}) {
    if (!inDrill) return false;
    inDrill = false;
    clearTimeout(drillTimer);
    drillList?.dispose();
    drillList?.element.replaceWith(el('div'));   // the drill list is rebuilt per drill; none lingers in the DOM
    drillList = null;
    viewer.dispose();
    drill.hidden = true;
    main.hidden = false;
    line.hidden = false;
    delete root.dataset.mode;
    hits.render();
    const back = drillReturnFocus && root.contains(drillReturnFocus) ? drillReturnFocus : hits.element;
    if (focus) back.focus();
    changed();
    return true;
  }

  function drillKey(e) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.altKey) return false;
    if (e.key === 'Escape' || (e.key === 'Backspace' && !ctrl)) { unwindDrill(); return true; }
    if (e.key === 'Enter') return true;   // the drill list has no activation (the model's has no handler)
    if (e.key === 'Tab') {
      (doc.activeElement === viewer.element ? drillList.element : viewer.element).focus();
      return true;
    }
    if (!ctrl && (e.key === 'w' || e.key === 'W')) { viewer.toggleWrap(); return true; }
    if (ctrl && (e.key === 's' || e.key === 'S')) { newSearch(); return true; }
    if (ctrl && !e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { drillStep(e.key === 'ArrowRight' ? +1 : -1); return true; }
    if (doc.activeElement === viewer.element) {
      // The viewer is a native scroller: its keys are the browser's; streaming more is checked once the scroll has happened.
      if (['ArrowDown', 'PageDown', 'End', ' '].includes(e.key)) setTimeout(() => viewer.maybeMore(), 0);
      return false;
    }
    if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(e.key)) return drillList.onKey(e);
    return false;
  }

  // ---- the entry (history.state) ---------------------------------------------------------------------------------------------------

  /** This search as its entry keeps it (urlstate.js: scope= q= hit= drill=), with the selection's index and scroll for a return. */
  function snapshot() {
    // A restore still evaluating keeps its selection, not the empty list it is replacing.
    const waiting = awaitedSelection && hits.selected < 0 ? awaitedSelection : null;
    const own = waiting ? { selectIndex: waiting.selectIndex ?? null, id: waiting.selectedHit ?? null, scrollTop: waiting.scrollTop } : hits.snapshot();
    const drillState = inDrill && drillList
      ? { index: drillList.selected, id: drillList.selectedHit?.id ?? null, from: drillPosition }
      : pendingDrill;
    return { scope, query: input.value, ...own, selectedHit: own.id ?? null, drill: drillState ?? null };
  }

  function lastEvaluatedIsCurrent() {
    return !debounce && !!lastEvaluated && lastEvaluated.text === input.value && sameScope(lastEvaluated.scope, scope) && lastEvaluated.stemming === stemming;
  }

  function restore(state) {
    if (!state || typeof state !== 'object') return;
    closeOverlay();
    const nextScope = normalizeScope(state.scope);
    const query = typeof state.query === 'string' ? state.query : '';
    const selection = {
      selectIndex: Number.isInteger(state.selectIndex) && state.selectIndex >= 0 ? state.selectIndex : null,
      scrollTop: state.scrollTop, selectedHit: state.selectedHit ?? state.id ?? null,
    };
    const drillWanted = state.drill && typeof state.drill === 'object' ? state.drill : null;
    // The same search is still on screen (the panel was never unmounted): put the selection back, re-read nothing.
    if (input.value === query && sameScope(scope, nextScope) && lastEvaluatedIsCurrent() && hits.ids) {
      if (drillWanted && inDrill && drillList) {
        if (Number.isInteger(drillWanted.index)) drillList.reselect({ selectIndex: drillWanted.index });
        return;
      }
      leaveDrill();
      if (selection.selectIndex !== null) hits.reselect(selection);
      if (drillWanted) {
        const at = Number.isInteger(drillWanted.from) ? drillWanted.from : Math.max(0, hits.selected);
        enterDrill(at, { remember: false, drillIndex: Number.isInteger(drillWanted.index) ? drillWanted.index : at });
      }
      return;
    }
    leaveDrill();
    setScope(nextScope);
    input.value = query;
    input.setSelectionRange(query.length, query.length);
    pendingRestore = selection;
    pendingDrill = drillWanted;
    awaitedSelection = selection;
    runEvaluation();
  }

  function open({ scope: nextScope = null, query = '' } = {}) {
    leaveDrill();
    closeOverlay();
    setScope(nextScope);
    const text = typeof query === 'string' ? query : '';
    input.value = text;
    // An opening query is EVALUATED, not merely typed in: the caller already chose it. No overlay for it.
    runEvaluation();
    input.focus();
    input.setSelectionRange(text.length, text.length);
  }

  // F2 / Ctrl+S here: a new entry (the search being left keeps its own, so ESC or Back returns to it, re-evaluated with its hit selected);
  // pushing ends the Forward branch by itself (C-17: Search → hit → Back → F2 → ALT+→ has nowhere to go).
  function newSearch() {
    ctx.history?.push?.();
    leaveDrill();
    open({ scope: null, query: '' });
  }

  // F2 and Ctrl+S on THIS page are a new unscoped search that keeps this one (the shell's F2 would only show the tab already showing).
  // Captured before the shell's own listener, and only while this tab is the active one.
  const onCapture = (e) => {
    if (!ctx.isActive() || e.defaultPrevented) return;
    const f2 = e.key === 'F2' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    const ctrlS = (e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && !e.altKey;
    // CTRL+R shows or hides the ranking scores, from any pane and the drill view alike; taken here so the browser's reload never sees it.
    const ctrlR = (e.key === 'r' || e.key === 'R') && (e.ctrlKey || e.metaKey) && !e.altKey;
    // CTRL+M turns stemming on (in the language last chosen) or off, from anywhere on this page but the drill (whose hits are the search's own).
    const ctrlM = (e.key === 'm' || e.key === 'M') && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !inDrill;
    if (target) {
      if (!f2 && !ctrlS) return;
      e.preventDefault();
      e.stopPropagation();
      ctx.history?.push?.();
      logs.api.show({ table: target, query: '' });
      return;
    }
    if (!f2 && !ctrlS && !ctrlR && !ctrlM) return;
    e.preventDefault();
    e.stopPropagation();
    if (ctrlR) toggleScores(); else if (ctrlM) setStemming(stemming ? null : lastStemming); else newSearch();
  };

  // The Stemming setting changed: remembered in this browser, said in the status line, and the search on screen asked again with it.
  function setStemming(language) {
    const next = isStemmingSetting(language) ? language : null;
    stemmingSelect.value = next ?? '';
    if (next === stemming) return;
    stemming = next;
    if (next) lastStemming = next;
    root.dataset.stemming = next ?? 'off';
    rememberStemming(next);
    ctx.status?.set?.(next === AUTO ? 'stemming on: each word not in quotes also finds its other forms, in the language its field is written in (auto)'
      : next ? `stemming on: each word not in quotes also finds its other forms (${next})` : 'stemming off: every word is found exactly as written');
    if (input.value.trim().length > 0) { ctx.latest('q'); runEvaluation(); }
  }
  stemmingSelect.addEventListener('change', () => setStemming(stemmingSelect.value || null));
  // The keys that choose in the control are its own, never the page's (TAB, F-keys and modified keys still are): ESC returns to the query line.
  stemmingSelect.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); input.focus(); return; }
    if (e.key !== 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey && !/^F[0-9]+$/.test(e.key)) e.stopPropagation();
  });

  // Whether hits show their ranking scores: one setting for the page, kept across queries and into the drill view until CTRL+R turns it off.
  let showScores = false;
  function toggleScores() {
    showScores = !showScores;
    hits.setShowScores(showScores);
    drillList?.setShowScores(showScores);
    const shown = inDrill && drillList ? drillList : hits;
    ctx.status?.set?.(!showScores ? 'ranking scores hidden'
      : !shown.hasScores ? 'ranking scores on: this query is not ranked, so its hits are in id order with no score'
      : shown.ids.byRelevance ? 'ranking scores shown: relevance (BM25)'
      : 'ranking scores shown: the summed weights of the ranking terms each hit holds');
  }
  doc.addEventListener('keydown', onCapture, true);

  // ---- keys -----------------------------------------------------------------------------------------------------------------------

  function onKey(e) {
    if (e.isComposing) return false;
    if (e.key === 'F4' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) { chooseTarget(); return true; }
    if (target) return logs.onKey(e);
    if (inDrill) return drillKey(e);
    const ctrl = e.ctrlKey || e.metaKey;
    const fieldFocused = doc.activeElement === input;
    if (overlayOpen() && fieldFocused && !e.altKey && !ctrl) {
      switch (e.key) {
        case 'ArrowDown': moveOverlay(1); return true;
        case 'ArrowUp': moveOverlay(-1); return true;
        case 'Enter': acceptSuggestion(); return true;
        case 'Escape': closeOverlay(); return true;
        default: break;
      }
    }
    if (e.key === 'Tab' && !e.altKey && !ctrl) {
      const current = currentFocus();
      focusIndex(current < 0 ? 0 : (current + (e.shiftKey ? 2 : 1)) % 3);
      return true;
    }
    if (e.key === 'Enter' && !e.altKey && !ctrl) { hits.activate(); return true; }
    if (e.key === 'Escape' && !e.altKey && !ctrl) {
      closeOverlay();   // also cancels a suggestion still in flight, which would otherwise open the overlay after this ESC
      // DECLINED, and the shell pops (Common §5.3 step 3): to the search F2 replaced (its own entry, as the model's pushed SearchView), to
      // where this search was opened from, or nothing at all (no message) with nowhere to go.
      return false;
    }
    const owner = ctx.keys.classify(e);
    if (owner === 'list') {
      // ↑ ↓ PageUp PageDown (and the Ctrl ends) move the hits — or the tree while it holds focus; the field keeps focus. Always consumed, so an
      // arrow at a boundary moves nothing else either (the browser would otherwise put the field's caret at an end).
      if (doc.activeElement === tree.element) tree.onKey(e); else hits.onKey(e);
      return true;
    }
    if (owner === 'field') return ctx.keys.route(e, { field: input, list: { element: hits.element, onKey: () => false } });
    return false;
  }

  // ---- what is searched (2026-11-20) ---------------------------------------------------------------------------------------------------

  /** The tables the drop-down offers: every customer-defined table that is not a sphere's member, as the session lists them (by name ignoring case). */
  function searchableTables() {
    return (session?.tables?.list?.().tables ?? []).filter((t) => t.kind === 'runtime' && !t.sphere).map((t) => t.name);
  }

  function fillTargets() {
    const names = searchableTables();
    if (target && !names.includes(target)) names.push(target);
    targetSelect.replaceChildren(Object.assign(el('option', null, 'Documents'), { value: '' }), ...names.map((name) => Object.assign(el('option', null, name), { value: name })));
    targetSelect.value = target ?? '';
  }

  /** Puts `next` (a table's name, or null for the documents) on screen, building the log search the first time; nothing is searched here. */
  function showTarget(next) {
    if (next === target) return;
    if (target === null) { closeOverlay(); leaveDrill({ focus: false }); } else logs?.deactivate();
    if (next !== null && !logs) logs = createLogSearch({ ...ctx, element: logsHost }, { table: next });
    target = next;
    if (next !== null && ![...targetSelect.options].some((o) => o.value === next)) fillTargets();
    targetSelect.value = next ?? '';
    root.hidden = next !== null;
    logsHost.hidden = next === null;
    screen.dataset.target = next === null ? 'documents' : 'table';
  }

  /** The reader's choice: `next` searched with the query line's text carried over, the entry rewritten in place. */
  function setTarget(next) {
    if (next === target) return;
    const carried = target === null ? input.value : logs.api.state().query;
    showTarget(next);
    if (next === null) open({ scope, query: carried });
    else { logs.api.show({ table: next, query: carried }); logs.activate(); }
    if (ctx.isActive?.()) ctx.history?.update?.();
  }

  // F4: the keyboard on the drop-down, its list open where the browser allows it.
  function chooseTarget() {
    targetSelect.focus();
    try { targetSelect.showPicker?.(); } catch { /* a browser that will not open it from a key still has it focused, where ↓ opens it */ }
  }

  targetSelect.addEventListener('change', () => setTarget(targetSelect.value || null));
  // The keys that choose in the control are its own, never the page's (TAB, F-keys and modified keys still are): ESC returns to the query line.
  targetSelect.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (target) logs.focus(); else input.focus(); return; }
    if (e.key !== 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey && !/^F[0-9]+$/.test(e.key)) e.stopPropagation();
  });

  fillTargets();
  // A STORE WITH NO DOCUMENTS has nothing for the documents' search to find: it opens on its first table (the console's SearchScreen does the same).
  if (Array.isArray(session?.types) && session.types.length === 0) {
    const first = searchableTables()[0];
    if (first) { showTarget(first); logs.api.show({ table: first, query: '' }); }
  }

  /** Opens a table's search (a jump: its own entry), on `args.table`, else the table on screen, else the first. */
  function openLog(args = {}) {
    const table = args.table ?? target ?? searchableTables()[0] ?? null;
    if (!table) { ctx.status?.set?.('this store has no table to search'); return undefined; }
    ctx.history?.push?.();
    showTarget(table);
    const shown = logs.api.show({ ...args, table });
    logs.activate();
    return shown;
  }

  return {
    element: screen,
    activate() { if (target) { logs.activate(); return; } if (!inDrill) input.focus(); hits.render(); },
    deactivate() { if (target) logs.deactivate(); else closeOverlay(); },
    focus() { if (target) logs.focus(); else if (inDrill) drillList?.element.focus(); else input.focus(); },
    onKey,
    snapshot() { return target ? { target, logs: logs.snapshot() } : snapshot(); },
    restore(state) {
      const table = typeof state?.target === 'string' && state.target ? state.target : null;
      if (table) { showTarget(table); logs.restore({ ...(state.logs ?? {}), table }); return; }
      showTarget(null);
      restore(state);
      if (!inDrill) input.focus();
    },
    enterFromOutside() { if (target) return; leaveDrill({ focus: false }); closeOverlay(); },
    api: {
      /** A new search (a jump: its own entry): a table's when `args.table` names one, else the documents'. From another panel the shell pushes that entry; from here this does. */
      open(args) {
        if (args?.table) return openLog(args);
        ctx.history?.push?.();
        showTarget(null);
        open(args ?? {});
        return undefined;
      },
      /** (2026-11-20) A table's search: `{ table, query, range, from, to }`, the table on screen (else the first) when none is named. */
      openLog(args) { return openLog(args ?? {}); },
      /** (2026-11-20) What is searched: a table's name, or null for the documents; `choose` changes it as the drop-down does. */
      target() { return target; },
      choose(table) { setTarget(table ?? null); },
      /** (2026-11-20) The table's search on screen, as the Logs panel's `state()` answered (null before a table was chosen). */
      logState() { return logs ? logs.api.state() : null; },
      setLogStemming(language) { logs?.api.setStemming(language); },
      /** For tests and other panels: what is on screen. */
      state() { return { target, scope, query: input.value, hitCount: hits.total, selectedId: hits.selectedHit?.id ?? null, drill: inDrill, stemming }; },
      /** The Stemming setting: a language of src/shared/stemming.js, `auto`, or null for off (as the control and CTRL+M set it). */
      setStemming(language) { setStemming(language); },
    },
    dispose() {
      logs?.dispose();
      clearTimeout(debounce);
      clearTimeout(drillTimer);
      doc.removeEventListener('keydown', onCapture, true);
      hits.dispose();
      drillList?.dispose();
      viewer.dispose();
    },
  };
});
