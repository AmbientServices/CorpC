// The hits pane (port of HitListView): one item per id the query returned, each TWO rows that move and highlight as one — the reference line
// (WHERE in the document: the breadcrumb, or the display path when there is none) and an indented KWIC line from the PIECE'S OWN TEXT.
//
// PAGED, NEVER MATERIALISED. The result may be the whole corpus (a NOT), read through its async `page(start, n)` only, which the session answers a
// page at a time from the engine (src/session/queryhits.js); ids are the session's, in id order (not reading order) — or, for a ranked query, in
// score order (src/session/query/ranking.js), which pages the same way. The list reserves placeholder items a page (100) at
// a time and asks for the next page only when the selection or the visible window comes within 10 items of the loaded end, one page in
// flight. A page's placeholders are reserved atomically, so the selection and the scroll position never jump when it lands.
// VIRTUALIZED. Only the visible items plus about one screen either side exist in the DOM; a spacer reserves the loaded height, so the
// scrollbar is honest for what is loaded. Items are reused by position, so a double click lands on the element it began on.
// CAPTURED ONCE, FITTED PER RENDER. The KWIC capture is kept per hit; fitting to the pane's width in characters (and the middle ellipsis of
// the reference line) is recomputed from memory on resize — no fetch.

import * as core from '../../core/index.js';
import { readHeadOf, KWIC_SOURCE_BYTES } from './source.js';

export const PAGE_SIZE = 100;
export const PREFETCH_MARGIN = 10;
/** A restored selection deeper than this many pages is not chased: the list lands on the first hit instead. */
export const MAX_RESTORE_PAGES = 50;
/** One item is two rows of this height (px); CSS uses the same numbers (search.css). */
export const LINE_PX = 20;
export const ITEM_PX = 2 * LINE_PX;
/** Horizontal padding of an item, both sides together (px) — what the width in characters is measured inside. */
const ITEM_PADDING_PX = 16;
const FILE_KWIC_CONCURRENCY = 4;

export const LOADING_TEXT = '(loading…)';
export const UNAVAILABLE_TEXT = '(record unavailable)';
export const SOURCE_UNAVAILABLE_TEXT = '(source unavailable)';
export const HIDDEN_SUFFIX = '  · not shown';
export const NOTE_SUFFIX = '  · note';

/** MiddleEllipsize: keep ⌊(w−1)/2⌋ head characters and the rest from the tail around `…`. */
export function middleEllipsis(text, width) {
  text = String(text ?? '');
  if (!(width > 0)) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  const head = Math.floor((width - 1) / 2);
  const tail = width - 1 - head;
  return text.slice(0, head) + '…' + (tail > 0 ? text.slice(text.length - tail) : '');
}

/** What separates a hit's ranking score from its reference line (HitListView.ScoreSeparator). */
const SCORE_SEPARATOR = ' │ ';

let listSerial = 0;

export class HitList {
  /**
   * @param {{ session: import('../../../session/session.js').Session, doc: Document, corpusUrl: string, label?: string,
   *           onActivate?: (hit: object, position: number) => void, onSelectionChange?: (hit: object|null, position: number) => void }} options
   */
  constructor({ session, doc, corpusUrl, label = 'hits', onActivate, onSelectionChange }) {
    this.session = session;
    this.doc = doc;
    this.corpusUrl = corpusUrl;
    this.onActivate = onActivate ?? (() => {});
    this.onSelectionChange = onSelectionChange ?? (() => {});
    this.domId = `search-hits-${++listSerial}`;
    this.ids = null;
    this.total = 0;
    this.terms = [];
    this.showScores = false;   // whether each reference line leads with its ranking score (CTRL+R)
    this.scoreWidth = 0;       // the widest score of the current result, so the references line up
    this.hits = [];
    this.selected = -1;
    this.inFlight = false;
    this.generation = 0;
    this.controller = null;
    this.pendingSelect = -1;
    this.pendingScrollTop = null;
    this.items = new Map();      // position → element (the rendered window)
    this.chWidth = 0;
    this.renderQueued = false;

    const el = (tag, cls) => { const e = doc.createElement(tag); if (cls) e.className = cls; return e; };
    this.element = el('div', 'search-hits cf-mono');
    this.element.tabIndex = 0;
    this.element.setAttribute('role', 'listbox');
    this.element.setAttribute('aria-label', label);
    this.spacer = el('div', 'search-hits-spacer');
    this.probe = el('span', 'search-hits-probe');
    this.probe.setAttribute('aria-hidden', 'true');
    this.probe.textContent = '0000000000';
    this.element.append(this.spacer, this.probe);
    this.#syncData();

    this.element.addEventListener('scroll', () => { this.#queueRender(); });
    this.element.addEventListener('click', (e) => {
      const item = e.target.closest?.('.search-hit');
      if (item) this.select(Number(item.dataset.position), { scroll: false });
    });
    // Select first, activate second: the click of the first press selected THIS row, so the double click can only open it.
    this.element.addEventListener('dblclick', (e) => {
      const item = e.target.closest?.('.search-hit');
      if (!item) return;
      const position = Number(item.dataset.position);
      this.select(position, { scroll: false });
      this.activate(position);
    });
    this.resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { this.chWidth = 0; this.#queueRender(); }) : null;
    this.resizeObserver?.observe(this.element);
  }

  // ---- the result set --------------------------------------------------------------------------------------------------------------

  /**
   * A new result set: everything the old one had in flight is aborted, the list empties and the first page is requested at once.
   * @param {object|null} ids   a query's hits (src/session/queryhits.js: `size`, async `page(start, n)`, and when ranked `isRanked`, `scoreOf`,
   *                            `byRelevance`, `maxScore`) or any id set with `size` and `page` — or null to clear
   * @param {string[]} terms   the positive terms (KWIC)
   * @param {{ selectIndex?: number, scrollTop?: number }} [restore]  a selection to land on once it has loaded
   */
  setResult(ids, terms = [], restore = {}) {
    this.controller?.abort();
    this.controller = new AbortController();
    ++this.generation;
    this.ids = ids ?? null;
    this.total = ids?.size ?? 0;
    this.scoreWidth = this.#widestScore();
    this.terms = terms ?? [];
    this.hits = [];
    this.selected = -1;
    this.inFlight = false;
    const wanted = Number.isInteger(restore.selectIndex) ? restore.selectIndex : -1;
    this.pendingSelect = wanted >= 0 && wanted < this.total && wanted < MAX_RESTORE_PAGES * PAGE_SIZE ? wanted : -1;
    this.pendingScrollTop = this.pendingSelect >= 0 && Number.isFinite(restore.scrollTop) ? restore.scrollTop : null;
    for (const item of this.items.values()) item.remove();
    this.items.clear();
    this.element.scrollTop = 0;
    if (this.total > 0) this.#loadNext();
    this.#syncData();
    this.render();
  }

  clear() { this.setResult(null); }

  /** Whether the current result carries ranking scores (a ranked query). */
  get hasScores() { return !!this.ids?.isRanked; }

  /** Shows or hides each hit's score (CTRL+R on the page); nothing to show for a result that is not ranked. */
  setShowScores(show) {
    if (this.showScores === !!show) return;
    this.showScores = !!show;
    for (const item of this.items.values()) item._chars = -1;   // every painted row's reference line changes
    this.render();
  }

  /** The score that leads `id`'s reference line, padded to the result's widest, with its separator; '' when scores are hidden or absent. */
  scorePrefix(id) {
    if (!this.showScores || !this.hasScores || id === null || id === undefined) return '';
    return core.formatScore(this.ids.scoreOf(id), this.ids.byRelevance).padStart(this.scoreWidth) + SCORE_SEPARATOR;
  }

  // The score column's width from the first page: the result's highest score written, and 0's (a result's unscored members show 0). A score
  // written with decimals can be wider than a higher one without (a boosted coordination level, 4.5 beside 10), so each page read widens it too
  // (#widenScores): the session hands out its highest score and a page's, never every score of the result (2026-11-03).
  #widestScore() {
    if (!this.ids?.isRanked) return 0;
    const zero = core.formatScore(0, this.ids.byRelevance).length;
    return Math.max(zero, core.formatScore(this.ids.maxScore ?? 0, this.ids.byRelevance).length);
  }

  // Widens the score column to fit the scores of `ids` (a page just read), every painted row repainted when it grows.
  #widenScores(ids) {
    if (!this.hasScores) return;
    let widest = this.scoreWidth;
    for (const id of ids) if (id !== null && id !== undefined) widest = Math.max(widest, core.formatScore(this.ids.scoreOf(id), this.ids.byRelevance).length);
    if (widest === this.scoreWidth) return;
    this.scoreWidth = widest;
    for (const item of this.items.values()) item._chars = -1;
  }

  get selectedHit() { return this.selected >= 0 ? this.hits[this.selected] ?? null : null; }
  get loaded() { return this.hits.length; }

  #loadNext() {
    if (this.inFlight || !this.ids || this.hits.length >= this.total) return;
    const start = this.hits.length;
    const n = Math.min(PAGE_SIZE, this.total - start);
    // Reserve the page's rows in one step, so the list's length changes once and nothing already on screen moves. Their ids arrive with the
    // page read (a complement's page is a walk of the universe, so it is async like everything else).
    const page = Array.from({ length: n }, () => ({ id: null, state: 'loading', kind: null, ref: '', suffix: '', capture: null, sourceUnavailable: false, rev: 0 }));
    this.hits.push(...page);
    if (this.selected < 0 && this.pendingSelect < 0) this.#setSelected(0);
    this.inFlight = true;
    const generation = this.generation;
    const signal = this.controller.signal;
    this.#syncData();
    this.#fill(page, start, signal)
      .catch((e) => {
        if (core.isAbortError(e) || signal.aborted) return;
        // A read that failed leaves its rows openable: one row per id the query returned, whatever happened to its record.
        for (const hit of page) if (hit.state === 'loading') { hit.state = 'unavailable'; hit.ref = UNAVAILABLE_TEXT; ++hit.rev; }
      })
      .finally(() => {
        if (generation !== this.generation) return;
        this.inFlight = false;
        this.#syncData();
        this.#queueRender();
        if (this.pendingSelect >= 0) {
          if (this.pendingSelect < this.hits.length) {
            const target = this.pendingSelect;
            const scrollTop = this.pendingScrollTop;
            this.pendingSelect = -1;
            this.pendingScrollTop = null;
            this.#setSelected(target);
            if (scrollTop !== null) this.element.scrollTop = scrollTop; else this.#scrollIntoView(target);
            this.render();
          } else {
            this.#loadNext();   // chasing a restored selection: page on until it is loaded (bounded by MAX_RESTORE_PAGES)
            return;
          }
        }
        this.#checkNearEnd();
      });
  }

  // Per hit, off the UI path: the record (pieces through the shared chunk cache, so a page from one chapter is one fetch), then the display
  // label (its document's name, or a raw file's path), then the breadcrumb with ONE cache for the page, then — for a file — the KWIC from the head of its source.
  async #fill(page, start, signal) {
    const session = this.session;
    const ids = await this.ids.page(start, page.length, { signal });
    core.throwIfAborted(signal);
    page.forEach((hit, i) => { hit.id = ids[i] ?? null; });
    this.#widenScores(ids);
    const present = page.filter((hit) => hit.id !== null);
    const records = await session.records(present.map((hit) => hit.id), { signal })
      .catch((e) => { if (core.isAbortError(e) || signal.aborted) throw e; return present.map(() => null); });
    core.throwIfAborted(signal);
    const documents = core.documentsOf(session);
    const files = await Promise.all(records.map((entry) => (entry && core.entries.isPiece(entry)
      ? documents.get(entry.documentId, { signal }).catch((e) => { if (core.isAbortError(e) || signal.aborted) throw e; return null; })
      : null)));
    core.throwIfAborted(signal);
    // A document is named by its text, a raw file by its path (core.pieceLabelOf); hits cluster in a few documents, whose names are read once.
    const labels = await Promise.all(records.map((entry, i) => (entry && (core.entries.isPiece(entry) || core.entries.isFile(entry))
      ? core.pieceLabelOf(session, files[i], entry, { signal }).catch((e) => { if (core.isAbortError(e) || signal.aborted) throw e; return ''; })
      : '')));
    core.throwIfAborted(signal);
    const terms = this.terms;
    present.forEach((hit, i) => {
      const entry = records[i];
      if (entry && core.entries.isPiece(entry)) {
        const document = files[i];
        hit.kind = 'piece';
        hit.piece = entry;
        hit.document = document;
        hit.ref = labels[i];
        hit.suffix = core.entries.isPopup(entry) ? NOTE_SUFFIX : core.entries.isHidden(entry) ? HIDDEN_SUFFIX : '';
        hit.capture = terms.length > 0 ? core.capture(core.entries.plainText(entry), terms) : null;
        hit.state = 'ready';
      } else if (entry && core.entries.isFile(entry)) {
        hit.kind = 'file';
        hit.document = entry;
        hit.ref = labels[i] || UNAVAILABLE_TEXT;
        hit.state = 'ready';
      } else {
        hit.state = 'unavailable';
        hit.ref = UNAVAILABLE_TEXT;
      }
      ++hit.rev;
    });
    for (const hit of page) if (hit.id === null) { hit.state = 'unavailable'; hit.ref = UNAVAILABLE_TEXT; ++hit.rev; }
    this.#queueRender();

    // The breadcrumb replaces the label once it lands; a piece with none keeps its label. One cache per page: hits cluster in a few sections.
    const crumbs = new core.BreadcrumbCache(session);
    await Promise.all(page.filter((h) => h.kind === 'piece').map(async (hit) => {
      let line = '';
      try { line = await crumbs.forPiece(hit.piece, { signal }); } catch (e) { if (core.isAbortError(e) || signal.aborted) throw e; }
      if (line) { hit.ref = line; ++hit.rev; this.#queueRender(); }
    }));

    // A file hit's KWIC comes from the head of its source file; a failed read says so on the KWIC line.
    if (terms.length > 0) {
      const files = page.filter((h) => h.kind === 'file' && h.document);
      for (let k = 0; k < files.length; k += FILE_KWIC_CONCURRENCY) {
        core.throwIfAborted(signal);
        await Promise.all(files.slice(k, k + FILE_KWIC_CONCURRENCY).map(async (hit) => {
          try {
            // The store's copy's first 256 KB (only the chunks they are in), a split document's recomposition, or the corpus (session.openContent); none: unavailable, no request.
            const text = await readHeadOf(session, hit.document, KWIC_SOURCE_BYTES, { signal });
            hit.capture = core.capture(text, terms);
          } catch (e) {
            if (core.isAbortError(e) || signal.aborted) throw e;
            hit.sourceUnavailable = true;
          }
          ++hit.rev;
          this.#queueRender();
        }));
      }
    }
  }

  // Near-end paging: the selection OR the last visible item within the margin of the loaded end asks for the next page.
  #checkNearEnd() {
    if (this.inFlight || !this.ids || this.hits.length >= this.total) return;
    const lastVisible = Math.floor((this.element.scrollTop + this.element.clientHeight - 1) / ITEM_PX);
    const edge = this.hits.length - PREFETCH_MARGIN;
    if (this.selected >= edge || lastVisible >= edge) this.#loadNext();
  }

  // ---- selection -------------------------------------------------------------------------------------------------------------------

  #setSelected(position) {
    const changed = position !== this.selected;
    this.selected = position;
    const active = this.items.get(position);
    if (active) this.element.setAttribute('aria-activedescendant', active.id); else this.element.removeAttribute('aria-activedescendant');
    if (changed) this.onSelectionChange(this.selectedHit, position);
  }

  /** Selects a loaded item (clamped); scrolls the whole item into view unless told not to. False when nothing moved. */
  select(position, { scroll = true } = {}) {
    if (this.hits.length === 0) return false;
    const next = Math.min(Math.max(position | 0, 0), this.hits.length - 1);
    const moved = next !== this.selected;
    this.pendingSelect = -1;
    this.#setSelected(next);
    if (scroll) this.#scrollIntoView(next);
    this.render();
    this.#checkNearEnd();
    return moved;
  }

  #scrollIntoView(position) {
    const top = position * ITEM_PX;
    const el = this.element;
    // The spacer must already describe every reserved row: a page reserved since the last render would otherwise clamp this scroll to the
    // old height, leaving the selected row outside the rendered window (Ctrl+End just after the next page was asked for).
    this.spacer.style.height = `${this.hits.length * ITEM_PX}px`;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ITEM_PX > el.scrollTop + el.clientHeight) el.scrollTop = top + ITEM_PX - el.clientHeight;
  }

  get pageItems() { return Math.max(1, Math.floor(this.element.clientHeight / ITEM_PX)); }

  /** The list keys (↑ ↓ PageUp PageDown, Ctrl+Home/End, Ctrl+PageUp/PageDown, and Home/End for a list standing alone). Consumed. */
  onKey(e) {
    const ctrl = e.ctrlKey || e.metaKey;
    const last = this.hits.length - 1;
    // A key that arrives while a restored selection is still waiting for its page steps from THAT row, not from nothing (which would
    // land on the first hit): the reader sees the row they asked for as soon as it loads, and a keystroke never waits for it.
    const from = this.selected >= 0 ? this.selected : this.pendingSelect >= 0 && this.pendingSelect < this.hits.length ? this.pendingSelect : this.selected;
    switch (e.key) {
      case 'ArrowDown': this.select(from + 1); return true;
      case 'ArrowUp': this.select(from - 1); return true;
      case 'PageDown': this.select(ctrl ? last : from + this.pageItems); return true;
      case 'PageUp': this.select(ctrl ? 0 : from - this.pageItems); return true;
      case 'Home': this.select(0); return true;
      case 'End': this.select(last); return true;
      default: return false;
    }
  }

  /** Opens the item at `position` (default: the selected one). False when there is nothing to open. */
  activate(position = this.selected) {
    const hit = this.hits[position];
    if (!hit) return false;
    this.onActivate(hit, position);
    return true;
  }

  snapshot() { return { selectIndex: this.selected, id: this.selectedHit?.id ?? null, scrollTop: this.element.scrollTop }; }

  /** Puts a snapshot's selection and scroll back on the SAME result set (nothing is re-read). */
  reselect(state) {
    if (!state || !(state.selectIndex >= 0)) return;
    if (state.selectIndex < this.hits.length) {
      this.#setSelected(state.selectIndex);
      if (Number.isFinite(state.scrollTop)) this.element.scrollTop = state.scrollTop; else this.#scrollIntoView(state.selectIndex);
      this.render();
    }
  }

  // ---- rendering -------------------------------------------------------------------------------------------------------------------

  #queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => { this.renderQueued = false; this.render(); this.#checkNearEnd(); });
  }

  #chars() {
    if (!(this.chWidth > 0)) {
      const w = this.probe.getBoundingClientRect().width / 10;
      this.chWidth = w > 0 ? w : 8;
    }
    return Math.max(8, Math.floor((this.element.clientWidth - ITEM_PADDING_PX) / this.chWidth));
  }

  #syncData() {
    this.element.dataset.total = String(this.total);
    this.element.dataset.loaded = String(this.hits.length);
    this.element.dataset.loading = String(this.inFlight);
  }

  render() {
    const el = this.element;
    this.spacer.style.height = `${this.hits.length * ITEM_PX}px`;
    if (this.hits.length === 0) {
      for (const item of this.items.values()) item.remove();
      this.items.clear();
      return;
    }
    const height = el.clientHeight || 600;
    const overscan = Math.ceil(height / ITEM_PX);
    const first = Math.max(0, Math.floor(el.scrollTop / ITEM_PX) - overscan);
    const last = Math.min(this.hits.length - 1, Math.ceil((el.scrollTop + height) / ITEM_PX) + overscan);
    for (const [position, item] of this.items) {
      if (position < first || position > last) { item.remove(); this.items.delete(position); }
    }
    const chars = this.#chars();
    for (let position = first; position <= last; ++position) {
      let item = this.items.get(position);
      if (!item) {
        item = this.doc.createElement('div');
        item.className = 'search-hit';
        item.id = `${this.domId}-${position}`;
        item.dataset.position = String(position);
        item.setAttribute('role', 'option');
        item.style.top = `${position * ITEM_PX}px`;
        const ref = this.doc.createElement('div');
        ref.className = 'search-hit-ref';
        const line = this.doc.createElement('div');
        line.className = 'search-hit-kwic';
        item.append(ref, line);
        this.spacer.append(item);
        this.items.set(position, item);
      }
      this.#paint(item, this.hits[position], chars, position === this.selected);
    }
    const active = this.items.get(this.selected);
    if (active) el.setAttribute('aria-activedescendant', active.id);
  }

  #paint(item, hit, chars, selected) {
    if (item._selected !== selected) {
      item._selected = selected;
      item.setAttribute('aria-selected', String(selected));
      item.classList.toggle('is-selected', selected);
    }
    if (item._hit === hit && item._rev === hit.rev && item._chars === chars) return;
    item._hit = hit; item._rev = hit.rev; item._chars = chars;
    if (hit.id === null) delete item.dataset.id; else item.dataset.id = String(hit.id);
    item.dataset.state = hit.state;
    item.classList.toggle('is-unavailable', hit.state === 'unavailable');
    const [refEl, kwicEl] = item.children;
    const reference = hit.state === 'loading' ? LOADING_TEXT : hit.ref + hit.suffix;
    // THE SCORE LEADS, when shown: the ranked order's reason, never shortened itself, and the reference fitted to what remains.
    const score = this.scorePrefix(hit.id);
    refEl.textContent = score.length >= chars ? middleEllipsis(score, chars) : score + middleEllipsis(reference, chars - score.length);
    refEl.title = score + reference;
    // The KWIC line: two spaces of indent, then the snippet fitted to what is left; marks as <mark>, never HTML from the corpus.
    const frag = this.doc.createDocumentFragment();
    frag.append(this.doc.createTextNode('  '));
    if (hit.kind === 'file' && hit.sourceUnavailable) frag.append(this.doc.createTextNode(SOURCE_UNAVAILABLE_TEXT));
    else if (hit.capture) {
      for (const part of core.fit(hit.capture, Math.max(1, chars - 2)).parts) {
        if (part.mark) {
          const mark = this.doc.createElement('mark');
          mark.className = 'cf-kw';
          mark.textContent = part.text;
          frag.append(mark);
        } else frag.append(this.doc.createTextNode(part.text));
      }
    }
    kwicEl.replaceChildren(frag);
  }

  dispose() {
    this.controller?.abort();
    this.resizeObserver?.disconnect();
    ++this.generation;
  }
}
