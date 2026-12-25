/**
 * <pitch>
 * The query pane (port of QueryTreeView): the evaluated query as one row per node, with the connector rules of a directory listing and every
 * node's own hit count, or the two rows of a parse error.
 * </pitch>
 * <pledge>
 * Draws what the session answered (`session.query`'s `tree` and `ranking`, 2026-10-30) and reads nothing itself. A plain selectable list — rows are
 * selectable (arrows while it has focus, clicks) but never activated: ENTER on the tree opens the selected HIT, which is the page's rule, not this
 * pane's. At most MAX_TREE_ROWS rows, MAX_TREE_DEPTH deep. (2026-11-02) A bare word stemming expanded names its other forms after its label
 * (` ≈ runs, running`, at most MAX_ROW_FORMS), so the tree says what each row searched.
 * </pledge>
 */

/** Hard bound on rows drawn; a query tree is bounded by its text, this only guards a pathological one. */
export const MAX_TREE_ROWS = 2048;
const MAX_TREE_DEPTH = 512;

/** A term's display: `<term>` or `<field>:<term>`, the term in double quotes when it holds whitespace or is empty (no escaping on display). */
export function termLabel(node) {
  const t = node.term ?? '';
  const shown = t.length === 0 || /\s/u.test(t) ? `"${t}"` : t;
  return node.field ? `${node.field}:${shown}` : shown;
}

/** A phrase's display: its words in double quotes, `"big dog"` or `<field>:"big dog"`. */
export function phraseLabel(node) {
  const shown = `"${(node.words ?? []).join(' ')}"`;
  return node.field ? `${node.field}:${shown}` : shown;
}

/** A wildcard's display (QueryTreeView): its pattern in the conditions' syntax, `run*` or `<field>:Big*`. */
export function wildcardLabel(node) {
  return node.field ? `${node.field}:${node.pattern ?? ''}` : String(node.pattern ?? '');
}

/** A proximity's display: its words in double quotes and its range, `"tidal bore"/5` (ordered) or `<field>:"tidal bore"@5`. */
export function nearLabel(node) {
  // One with a wildcard word (2026-10-23) is shown in its prefix form, as written: `OPROX 5 dog run* cat`.
  if (node.like?.some(Boolean)) return `${node.ordered ? 'OPROX' : 'UPROX'} ${node.range} ${node.field ? `${node.field}:` : ''}${(node.words ?? []).join(' ')}`;
  return `${phraseLabel(node)}${node.ordered ? '/' : '@'}${node.range}`;
}

function labelOf(node) {
  switch (node?.type) {
    case 'and': return 'AND';
    case 'or': return 'OR';
    case 'not': return 'NOT';
    case 'term': return termLabel(node);
    case 'phrase': return phraseLabel(node);
    case 'near': return nearLabel(node);
    case 'wildcard': return wildcardLabel(node);
    default: return '?';
  }
}

/** The most forms a stemmed word's row names; the rest are counted. */
export const MAX_ROW_FORMS = 6;

// A stemmed leaf's forms (2026-11-02): ` ≈ run, runner, runs` — every form beyond the words as written, across the fields searched; '' for any other
// node, or a bare word whose expansion found nothing more.
function formsOf(e) {
  if (!e?.stemmed || !Array.isArray(e.stems)) return '';
  const written = new Set(e.stems.map((x) => x.word));
  const forms = [...new Set(e.stems.flatMap((x) => x.words ?? []))].filter((w) => !written.has(w));
  if (forms.length === 0) return '';
  const shown = forms.slice(0, MAX_ROW_FORMS).join(', ');
  return ` ≈ ${shown}${forms.length > MAX_ROW_FORMS ? `, … (+${forms.length - MAX_ROW_FORMS})` : ''}`;
}

/**
 * The rows of an evaluated tree (evaluator.js `Evaluated`): `["AND (1)", "├─ gamma (3)", "└─ quota (2)"]`. `ranking`, when given, is the ranking
 * terms the tree does not hold (they order a boolean query with a positive part, and do not widen it), drawn after it under a `RANK` row, each
 * with its own count and a weight other than 1 as `WEIGHT v`: `["RANK", "├─ space (4)", "└─ flight WEIGHT 2 (3)"]`.
 * @param {{ node: object, hitCount: number, children: object[] }} evaluated
 * @param {{ node: object, weight?: number, hitCount: number }[]|null} [ranking]
 */
export function treeRows(evaluated, ranking = null) {
  const rows = [];
  const walk = (e, lead, connector, depth) => {
    if (!e || rows.length >= MAX_TREE_ROWS || depth > MAX_TREE_DEPTH) return;
    rows.push(`${lead}${connector}${labelOf(e.node)}${formsOf(e)} (${e.hitCount})`);
    const kids = e.children ?? [];
    // Descendants inherit "│  " under a node with a sibling after it, three spaces under a last child; the root adds nothing.
    const childLead = depth === 0 ? '' : lead + (connector === '├─ ' ? '│  ' : '   ');
    kids.forEach((c, i) => walk(c, childLead, i === kids.length - 1 ? '└─ ' : '├─ ', depth + 1));
  };
  walk(evaluated, '', '', 0);
  if (ranking?.length > 0 && rows.length < MAX_TREE_ROWS) {
    rows.push('RANK');
    rows.push(...termRows(ranking, MAX_TREE_ROWS - rows.length));
  }
  return rows;
}

// Ranking terms as rows under a RANK row, each with its count and a weight other than 1: `["├─ space (4)", "└─ flight WEIGHT 2 (3)"]`.
function termRows(terms, limit) {
  return terms.slice(0, Math.max(0, limit)).map((r, i) => {
    const weight = (r.weight ?? 1) === 1 ? '' : ` WEIGHT ${r.weight}`;
    return `${i === terms.length - 1 ? '└─ ' : '├─ '}${labelOf(r.node)}${weight} (${r.hitCount})`;
  });
}

/**
 * A whole query's rows (QueryTreeView.QueryRows): the set expression under a `FILTER` row, then how its records are ordered — a `RANK` row saying by
 * what, with the record count BM25 divides by, and every scored term with the records holding it (whatever the filter keeps) and a weight other than
 * 1 — or `UNRANKED (id order)` for a boolean-only query, then `TOP n` when the query has one:
 * `["FILTER", "└─ OR (5)", "   ├─ space (4)", "   └─ flight (3)", "RANK by relevance (BM25), 120 records indexed", "├─ space (4)", "└─ flight WEIGHT 2 (3)", "TOP 10"]`.
 * @param {{ node: object, hitCount: number, children: object[] }} evaluated
 * @param {{ terms: { node: object, weight?: number, hitCount: number }[], byRelevance: boolean, records?: number|null }|null} ranking  null when not ranked
 *   (the session's answer to the query: `session.query(…).ranking`)
 * @param {number|null} [top]
 */
export function queryRows(evaluated, ranking, top = null) {
  const rows = ['FILTER', ...treeRows(evaluated).map((row, i) => (i === 0 ? '└─ ' : '   ') + row)];
  if (!ranking) rows.push('UNRANKED (id order)');
  else {
    const records = Number.isFinite(ranking.records) && ranking.records > 0 ? `, ${ranking.records.toLocaleString('en-US')} records indexed` : '';
    rows.push(ranking.byRelevance ? `RANK by relevance (BM25)${records}` : 'RANK by coordination level');
    if ((ranking.terms ?? []).length === 0) rows.push('└─ (no positive term: every score is 0)');
    else rows.push(...termRows(ranking.terms, MAX_TREE_ROWS - rows.length));
  }
  if (Number.isInteger(top)) rows.push(`TOP ${top}`);
  return rows.slice(0, MAX_TREE_ROWS);
}

/** The two rows a parse (or evaluation) failure shows in place of the tree. */
export function errorRows(message, position) {
  return [`✗ parse error at position ${position}`, String(message ?? '')];
}

/** The pane: a focusable list of `white-space: pre` rows with one selected row. */
export class TreeList {
  constructor(doc) {
    this.doc = doc;
    this.element = doc.createElement('div');
    this.element.className = 'search-tree cf-mono';
    this.element.tabIndex = 0;
    this.element.setAttribute('role', 'listbox');
    this.element.setAttribute('aria-label', 'query');
    this.rows = [];
    this.isError = false;
    this.selected = -1;
    this.element.addEventListener('click', (e) => {
      const row = e.target.closest?.('.search-tree-row');
      if (row) this.select(Number(row.dataset.index));
    });
  }

  /** Replaces the rows (a new evaluation); the selection resets to the first row. */
  setRows(rows, { error = false } = {}) {
    this.rows = rows.slice(0, MAX_TREE_ROWS);
    this.isError = error;
    this.selected = this.rows.length > 0 ? 0 : -1;
    this.render();
  }

  clear() { this.setRows([]); }

  render() {
    const frag = this.doc.createDocumentFragment();
    this.rows.forEach((text, i) => {
      const row = this.doc.createElement('div');
      row.className = 'search-tree-row cf-row';
      if (this.isError) row.classList.add(i === 0 ? 'is-error-head' : 'is-error');
      row.dataset.index = String(i);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === this.selected));
      row.textContent = text;
      frag.append(row);
    });
    this.element.replaceChildren(frag);
  }

  select(i) {
    if (this.rows.length === 0) return false;
    const next = Math.min(Math.max(i, 0), this.rows.length - 1);
    const moved = next !== this.selected;
    this.selected = next;
    for (const row of this.element.children) row.setAttribute('aria-selected', String(Number(row.dataset.index) === next));
    this.element.children[next]?.scrollIntoView?.({ block: 'nearest' });
    return moved;
  }

  /** The list keys while the tree has focus. Always consumed: at a boundary nothing moves, and nothing else should either. */
  onKey(e) {
    const ctrl = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor(this.element.clientHeight / (this.element.firstElementChild?.offsetHeight || 24)));
    switch (e.key) {
      case 'ArrowDown': this.select(this.selected + 1); return true;
      case 'ArrowUp': this.select(this.selected - 1); return true;
      case 'PageDown': this.select(ctrl ? this.rows.length - 1 : this.selected + page); return true;
      case 'PageUp': this.select(ctrl ? 0 : this.selected - page); return true;
      case 'Home': this.select(0); return true;
      case 'End': this.select(this.rows.length - 1); return true;
      default: return false;
    }
  }
}
