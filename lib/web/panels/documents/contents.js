// The Contents PANE (port of Views/ContentsPane.cs): the corpus's headings as a tree beside the reading pane, read only as far as it is opened
// (src/session/contents.js). It shows what the text shows: the top rows are each document's outermost headings (a document with none: its first line),
// named by their own text — no file names, no shorter contents labels. The caret's place is marked in bold; a click or ENTER takes the text to a row; a double click in the text
// opens the tree down to its place (the view calls `reveal`).
//
// Virtualized like the Contents list: the open nodes are flattened into `visible` (its length is what is open, never the corpus) and only the
// rows in view plus an overscan are in the DOM. Reads go through one ContentsSource, which is not re-entrant, so they are chained one after
// another; each is cancelled with the pane (`dispose`).

import * as core from '../../core/index.js';
import { ContentsSource } from '../../../session/contents.js';

/** One row's height, in px (fixed, as the Contents list's, so the window is arithmetic). */
export const ROW_PX = 24;
/** Documents read per page as the list nears its end (each one's outermost headings are read with it). */
export const DOCUMENTS_PAGE = 50;
/** Pages a reveal reads looking for the document it needs. */
export const MAX_REVEAL_PAGES = 64;
/** Rows drawn above and below the visible ones. */
const OVERSCAN = 20;
/** The marker of a node that may hold headings not yet shown, and of one whose headings are shown. */
const CLOSED = '▸';
const OPENED = '▾';

export class ContentsPane {
  /**
   * @param {object} host  { session, status, onNavigate(node) }: what a pick asks the text to do
   */
  constructor(host) {
    this.host = host;
    this.session = host.session;
    this.source = new ContentsSource(this.session);
    this.controller = new AbortController();
    this.queue = Promise.resolve();   // reads one after another: the source is not re-entrant
    this.roots = [];
    this.visible = [];
    this.selected = -1;
    this.chain = new Set();
    this.started = false;
    this.paging = false;
    const d = globalThis.document;
    this.el = d.createElement('nav');
    this.el.className = 'documents-contents';
    this.el.setAttribute('aria-label', 'Contents');
    this.list = d.createElement('div');
    this.list.className = 'documents-contents-list';
    this.list.tabIndex = 0;
    this.list.setAttribute('role', 'tree');
    this.list.setAttribute('aria-label', 'Contents');
    this.spacer = d.createElement('div');
    this.spacer.className = 'documents-contents-spacer';
    this.itemsEl = d.createElement('div');
    this.itemsEl.className = 'documents-contents-items';
    this.message = d.createElement('div');
    this.message.className = 'documents-contents-message cf-muted';
    this.list.append(this.spacer, this.itemsEl, this.message);
    this.el.append(this.list);
    this.list.addEventListener('scroll', () => { this.#draw(); this.#maybeMore(); });
    this.list.addEventListener('click', (e) => this.#onClick(e));
    this.#message('reading the contents…');
  }

  /** Starts the first read; nothing after the first call. */
  start() {
    if (this.started) return;
    this.started = true;
    this.#page();
  }

  focus() { this.list.focus({ preventScroll: true }); }
  hasFocus() { return this.el.contains(globalThis.document.activeElement); }
  dispose() { this.controller.abort(); }

  /** Rows as shown, top to bottom — the tests' window ({ id, label, depth, expanded, bold }). */
  rows() { return this.visible.map((n) => ({ id: n.id, label: n.label, depth: n.depth, expanded: n.expanded, bold: this.chain.has(n.id), selected: n === this.visible[this.selected] })); }

  /**
   * Marks the caret line's place in bold: the headings containing it — or, in a document with no heading, the row standing for that document.
   */
  setCaretPlace(lineDocument, headings) {
    const next = new Set(headings.length > 0 ? headings : [lineDocument]);
    if (next.size === this.chain.size && [...next].every((id) => this.chain.has(id))) return;
    this.chain = next;
    this.#draw();
  }

  /**
   * Opens the path to a place — its outermost heading's row, then each further heading of `headings` — and selects the deepest row of it there
   * is; a place no heading contains selects the row standing for its document, when there is one.
   */
  async reveal(documentId, headings) {
    try {
      const top = headings.length > 0 ? headings[0] : documentId;
      let at = null;
      for (let page = 0; page <= MAX_REVEAL_PAGES; ++page) {
        at = this.roots.find((r) => r.id === top) ?? null;
        if (at || page === MAX_REVEAL_PAGES || !(await this.#page())) break;
      }
      if (!at) { this.host.status.set('that place is not in the contents'); return; }
      for (const id of headings.slice(1)) {
        if (!(await this.#open(at))) break;
        const next = at.children.find((c) => c.id === id);
        if (!next) break;
        at = next;
      }
      this.#rebuild();
      this.#select(this.visible.indexOf(at));
    } catch (e) {
      if (!core.isAbortError(e)) this.host.status.set(`could not find that place in the contents: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  /** The pane's own keys, when it has focus; false for anything it does not use. */
  onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey) return false;
    const node = this.visible[this.selected];
    const pageRows = Math.max(1, Math.floor(this.list.clientHeight / ROW_PX) - 1);
    switch (e.key) {
      case 'ArrowDown': this.#select(this.selected + 1); return true;
      case 'ArrowUp': this.#select(this.selected - 1); return true;
      case 'PageDown': this.#select(this.selected + pageRows); return true;
      case 'PageUp': this.#select(this.selected - pageRows); return true;
      case 'Home': this.#select(0); return true;
      case 'End': this.#select(this.visible.length - 1); return true;
      case 'ArrowRight':
        if (!node) return true;
        if (!node.expanded) this.#toggle(node);
        else if (node.children?.length) this.#select(this.selected + 1);
        return true;
      case 'ArrowLeft':
        if (!node) return true;
        if (node.expanded) this.#toggle(node);
        else if (node.parent) this.#select(this.visible.indexOf(node.parent));
        return true;
      case 'Enter':
        if (node) this.host.onNavigate(node);
        return true;
      default: return false;
    }
  }

  // Runs one read after the ones already queued, cancelled with the pane.
  #read(fn) {
    const run = this.queue.then(() => fn(this.controller.signal));
    this.queue = run.catch(() => {});
    return run;
  }

  // The next page of documents; false when nothing more was read.
  async #page() {
    if (this.source.documentsDone) return false;
    try {
      const page = await this.#read((signal) => this.source.nextRoots(DOCUMENTS_PAGE, { signal }));
      for (const root of page) {
        const n = node(root.id, root.label, root.level, null, root.isDocument);
        if (root.isDocument) n.children = [];   // a document with no heading holds nothing to open
        this.roots.push(n);
      }
      if (this.roots.length === 0 && this.source.documentsDone) this.#message('(no documents)');
      // ONE TOP ROW IS OPENED AT ONCE: a corpus that is a single book shows its parts, not a lone title the reader has to open first.
      if (this.source.documentsDone && this.roots.length === 1 && !this.roots[0].expanded && !this.roots[0].isDocument) await this.#open(this.roots[0]);
      this.#rebuild();
      return page.length > 0 || !this.source.documentsDone;
    } catch (e) {
      if (!core.isAbortError(e)) { this.#message(`could not read the contents: ${e?.message ?? e}`); }
      return false;
    }
  }

  // Opens a node, reading its children first when they have not been read; false when they could not be read.
  async #open(n) {
    if (!n.children) {
      const headings = await this.#read((signal) => this.source.childrenOf(n.id, n.isDocument ? core.DOCUMENT_LEVEL : n.level, { signal }));
      n.children ??= headings.map((h) => node(h.id, h.label, h.level, n, false));
    }
    n.expanded = true;
    return true;
  }

  async #toggle(n) {
    try {
      if (n.expanded) n.expanded = false;
      else await this.#open(n);
      this.#rebuild();
    } catch (e) {
      if (!core.isAbortError(e)) this.host.status.set(`could not read under that heading: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  #maybeMore() {
    if (this.paging || this.source.documentsDone) return;
    if (this.list.scrollTop + this.list.clientHeight * 2 < this.visible.length * ROW_PX) return;
    this.paging = true;
    this.#page().finally(() => { this.paging = false; });
  }

  // The open nodes, flattened in order: bounded by what is open, which is at most what has been read.
  #rebuild() {
    const keep = this.visible[this.selected] ?? null;
    const out = [];
    const pending = [[this.roots, 0]];
    while (pending.length > 0 && out.length < 1_000_000) {
      const top = pending[pending.length - 1];
      if (top[1] >= top[0].length) { pending.pop(); continue; }
      const n = top[0][top[1]++];
      out.push(n);
      if (n.expanded && n.children?.length && pending.length <= 65) pending.push([n.children, 0]);
    }
    this.visible = out;
    this.selected = keep ? out.indexOf(keep) : (out.length ? Math.min(Math.max(this.selected, 0), out.length - 1) : -1);
    if (out.length) this.#message('');
    this.spacer.style.height = `${out.length * ROW_PX}px`;
    this.#draw();
  }

  #message(text) { this.message.textContent = text ?? ''; this.message.hidden = !text; }

  #mayOpen(n) {
    if (n.children) return n.children.length > 0;
    return n.isDocument || n.level > 1;   // the innermost heading level (1: levels count up from the bottom) holds only text
  }

  // Virtualized: only the rows in view plus an overscan are in the DOM.
  #draw() {
    const top = this.list.scrollTop, h = this.list.clientHeight || 400;
    const first = Math.max(0, Math.floor(top / ROW_PX) - OVERSCAN);
    const last = Math.min(this.visible.length, Math.ceil((top + h) / ROW_PX) + OVERSCAN);
    const d = globalThis.document;
    const rows = [];
    for (let i = first; i < last; ++i) {
      const n = this.visible[i];
      const row = d.createElement('div');
      row.className = 'documents-contents-row cf-row';
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(n.depth + 1));
      row.dataset.index = String(i);
      row.dataset.id = String(n.id);
      row.style.top = `${i * ROW_PX}px`;
      row.style.paddingLeft = `calc(${Math.min(n.depth, 32) * 1.25}em + 4px)`;
      const toggle = d.createElement('span');
      toggle.className = 'documents-contents-toggle';
      if (this.#mayOpen(n)) {
        toggle.textContent = n.expanded ? OPENED : CLOSED;
        row.setAttribute('aria-expanded', n.expanded ? 'true' : 'false');
      }
      const label = d.createElement('span');
      label.className = 'documents-contents-label';
      label.textContent = n.label || '(untitled)';   // corpus text: textContent, never markup
      row.append(toggle, label);
      if (this.chain.has(n.id)) row.classList.add('is-caret-place');
      if (i === this.selected) { row.classList.add('is-selected'); row.setAttribute('aria-selected', 'true'); }
      rows.push(row);
    }
    this.itemsEl.replaceChildren(...rows);
  }

  #select(i) {
    if (this.visible.length === 0 || i < 0) return;
    this.selected = Math.max(0, Math.min(this.visible.length - 1, i));
    const y = this.selected * ROW_PX;
    if (y < this.list.scrollTop) this.list.scrollTop = y;
    else if (y + ROW_PX > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = y + ROW_PX - this.list.clientHeight;
    this.#draw();
    this.#maybeMore();
  }

  // A press on a row: its marker opens or closes it, anywhere else selects it and takes the text there.
  #onClick(e) {
    const row = e.target.closest?.('.documents-contents-row');
    if (!row) return;
    const i = Number(row.dataset.index);
    const n = this.visible[i];
    if (!n) return;
    this.selected = i;
    if (e.target.closest('.documents-contents-toggle') && this.#mayOpen(n)) { this.#toggle(n); this.list.focus({ preventScroll: true }); return; }
    this.#draw();
    this.list.focus({ preventScroll: true });
    this.host.onNavigate(n);
  }
}

function node(id, label, level, parent, isDocument) {
  return { id, label, level, parent, isDocument, depth: parent ? parent.depth + 1 : 0, expanded: false, children: null };
}
