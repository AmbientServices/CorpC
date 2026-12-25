/**
 * <pitch>
 * The READING VIEW (port of Views/DocumentsView.cs): the whole corpus as one continuous text, virtualized, so reading a hundred-thousand-piece book
 * costs what reading a one-page note does.
 * </pitch>
 * <pledge>
 * Reads through the session alone (src/session/session.js). Ids are the session's strings (2026-10-30): compared, never parsed; an id from a URL,
 * an older history entry or a facade caller is read by `core.asId`. Nothing here assumes ids are dense or that reading order is id order. An end
 * note's search is the session's (`session.query`). The behaviour is docs/BEHAVIOR.Documents.md and README.md here.
 * </pledge>
 * <plan>
 * A WINDOW of consecutive positions is in the DOM — the viewport plus about one screen of overscan each way, never more than MAX_ROWS pieces —
 * extended at the edge being approached and trimmed at the far one. Every step past the window's edge is a Reel step (core/cursor.js): the
 * session's Tumbler walk, one window of reading order at a time. QUERY MODE (BEHAVIOR.Documents §3.10, agreed 2026-10-31) is a search carried
 * in from a hit: each piece is marked as it is drawn (shell/marks.js markElement over its own text nodes, the KWIC's matcher), the current match is a
 * class on its marks, and CTRL+← / → step within the caret piece at once or, past it, queue a step that one worker drains through the search's
 * unranked hits (core.HitSteps) — a caret move, never an entry. The rest is the header comment below.
 * </plan>
 */
//
// THERE IS A CARET, AND THE ARROWS MOVE IT — not the text. On the web the caret is a PIECE (the browser wraps prose; a terminal row does not
// exist here); ↓ on a piece taller than the pane scrolls it a line at a time before leaving it, which is how every word of it is reached.
// The wheel and PageUp/PageDown move the TEXT under a caret that keeps its place on the screen.
//
// KEYSTROKES NEVER AWAIT. A key records intent (a caret delta, a scroll distance) and returns; ONE drain task applies it, extending the window
// when the intent runs past its edge, so holding ↓ cannot queue one read per key repeat and the reader's last request is the one that wins.
// Every load (a jump, a collapse, Back) has its own AbortController and generation; a result for an older one is dropped.

import * as core from '../../core/index.js';
import { readTarget, LINK_KIND, anchorOf, SET_KEY } from '../../../shared/links.js';
import { findAnchor } from '../../../session/anchors.js';
import { renderPiece, spansOf, tipText, VIEWABLE_IMAGES } from './render.js';
import { OverlayStack, RecordPanel, ContentsList } from './overlays.js';
import { PictureLoader, openLocalPicture } from './pictures.js';
import { ContentsPane } from './contents.js';
import { markElement, unmarkElement } from '../../shell/marks.js';

const { entries } = core;

/** The most pieces the window holds (Web decision; the model renders exactly the screen's rows). */
export const MAX_ROWS = 400;
/** Most caret steps one keystroke may queue (MaxScrollPerStep). */
export const MAX_SCROLL_PER_STEP = 512;
/** Passes one drain makes before yielding a frame (MaxPassesPerPump). */
export const MAX_PASSES = 16;
/** Pieces looked at by one level-in descent (MaxDescentSteps). */
export const MAX_DESCENT_STEPS = 4096;
/** Hidden pieces stepped over looking for a document's first position (MaxHiddenSkipped). */
export const MAX_HIDDEN_SKIPPED = 4096;
/** Sideways slide per keypress / wheel notch, in ch (ColumnStep). */
export const SLIDE_STEP = 8;
/** The note panel's height, in lines (MaxNoteRows). */
export const MAX_NOTE_ROWS = 8;
/** End-note hits shown (MaxNoteHits). */
export const MAX_NOTE_HITS = 50;
/** Spans one TAB pass walks (MaxFocusSteps). */
export const MAX_FOCUS_STEPS = 4096;
/** How many positions one extension reads before re-measuring. */
const BATCH = 16;
/** Overscan kept on each side, in viewport heights; rows further than TRIM_SCREENS away are dropped. */
const OVERSCAN_SCREENS = 1.25;
const TRIM_SCREENS = 2.5;
/** The most hits an end note's scope filter reads records for (the filter needs each hit's file). */
const MAX_NOTE_SCAN = 100_000;
/** Hits read per page by that filter. */
const NOTE_PAGE = 256;
/** The most query-mode matches one piece marks (Web decision, BEHAVIOR.Documents §3.10). */
export const MAX_PIECE_MARKS = 2048;
/** The most CTRL+← / → steps queued while one is still reading (Web decision). */
export const MAX_HIT_STEPS = 64;
/** How often one step may land back on the piece it left (a hidden hit settling there) before it gives up. */
const MAX_SAME_LANDINGS = 16;
/** What in a drawn piece is not text to mark: a picture glyph, a drawn picture (its caption is its alt), the cut piece's note. */
const MARK_SKIP = '.documents-glyph, .documents-picture, .documents-more';
/** The Contents pane's share of the panel's width, in percent, unless the reader has moved it (ConsoleSettings.DefaultContentsPercent). */
export const DEFAULT_CONTENTS_PERCENT = 20;
/** The narrowest and widest the pane may be set, in percent. */
export const MIN_CONTENTS_PERCENT = 5;
export const MAX_CONTENTS_PERCENT = 60;
/** How far one `[` / `]` (or an arrow on the splitter) moves it, in points (ReadingView.ResizeStep). */
export const CONTENTS_STEP = 2;
/** Below this many characters of width the pane is an overlay over the text rather than a column (ReadingView.OverlayBelowColumns). */
export const OVERLAY_BELOW_CHARS = 80;
/** Where the reader's choice of width and visibility is kept: this browser's own storage, never the store (Web decision 24). */
export const CONTENTS_PREFS_KEY = 'wfdbx.documents.contents';

const isPlainKey = (e) => !e.altKey && !e.ctrlKey && !e.metaKey;
/** What a toolbar action returns when it has put the focus where it should stay. */
const KEEPS_FOCUS = Symbol('keeps focus');
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const fmt = (n) => Number(n).toLocaleString('en-US');

export class DocumentsView {
  /** @param {import('../../shell/explorer.js').PanelContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.session = ctx.session;
    this.status = ctx.status;
    this.maxLevel = Math.max(1, this.session.stats?.maxLevel ?? 6);
    this.rows = [];                 // [{ id, entry, doc, el }] in DOM (reading) order; `doc` is the piece's FILE entry
    this.positionAt = null;         // the caret's last known place in reading order: { id, ordinal, of, exact }
    this.corpusEmpty = false;       // the corpus has no position at all (known once the first load found none)
    this.outlineLevel = 0;
    this.caret = null;
    this.caretY = 0;                // the caret's anchor y in the viewport: the wheel and PageDown keep the caret under it
    this.caretTop = 0;              // the caret piece's top in the viewport, last seen (re-anchoring after a picture lands or a resize)
    this.slide = 0;                 // the view-level sideways offset of pre-formatted blocks, in ch
    this.gen = 0;
    this.loadCtl = null;
    this.atStart = false;
    this.atEnd = false;
    this.corpusTop = null;          // the outermost nesting depth seen so far; only ever shrinks (§3.9)
    this.failedPictures = new Map();   // picture key (its URL or local path) → why it could not be drawn: remembered for the view's life
    this.pendingMoves = 0;
    this.pendingPx = 0;
    this.draining = false;
    this.spanFocus = null;
    this.suppressDblclick = 0;
    this.started = false;
    this.noteInset = 0;
    this.crumbChain = [];
    this.crumbs = new core.BreadcrumbCache(this.session);
    this.lastTarget = null;         // where the last load aimed, for ESC on an empty collapsed view
    this.resumeLoad = null;         // [target, options] of a load cut short by leaving the tab; activate() finishes it
    this.pendingOpen = null;        // an openAt() that came before the first activate
    this.pendingPlace = null;       // a restore() (the context the page landed in) that came before it
    this.noteState = null;          // what the open note is: { id } (a popup) or { query, title } (an end note) — the entry's note=
    this.restoreGen = 0;            // a restore's layers and note are read async; a newer restore (or jump) drops an older one's
    this.query = null;              // QUERY MODE (§3.10): { text, scope, terms, steps } of the search a hit was opened from, or null
    this.matchAt = null;            // the current match: { rowId, index } into that row's `matches`
    this.lastHit = null;            // the hit a step last landed on and the row it settled on: { hitId, rowId }
    this.pendingHitSteps = 0;       // CTRL+← / → steps queued while one is reading
    this.hitStepping = false;
    this.stepLoad = false;          // true while a step starts its own load (which must not cancel the steps)
    this.#build();
    this.root.dataset.query = 'off';
    this.pictureLoader = this.#newPictureLoader();
    // A pictures folder chosen after the view was built (a page from file://): every row on screen is drawn again, now with its pictures.
    this.stopPictures = ctx.pictures?.onChange?.(() => this.#picturesChanged()) ?? null;
    // Each layer opened is a context of its own (an entry: record=, contents=, file=); ESC, BACKSPACE and ALT+← unwind one (Common §5.2 rule 7).
    this.overlays = new OverlayStack(this.root, () => this.pane.focus({ preventScroll: true }), {
      onPush: () => this.#remember(),
      onChange: () => this.#changed(),
      onUnwind: () => this.#unwindLayer(),
    });
  }

  // ---- DOM ------------------------------------------------------------------------------------------------------------------------

  #build() {
    const d = globalThis.document;
    const el = (tag, cls, attrs = {}) => { const e = d.createElement(tag); if (cls) e.className = cls; for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
    this.root = el('div', 'documents');
    const bar = el('div', 'documents-titlebar');
    this.titleEl = el('span', 'documents-title');
    this.titleEl.textContent = 'Documents';
    this.positionEl = el('button', 'documents-position cf-mono', { type: 'button', title: 'Where the caret is in the corpus — click to go to a piece number or a percentage' });
    this.positionEl.addEventListener('click', () => this.#openJump());
    this.jumpEl = el('form', 'documents-jump', { hidden: '' });
    this.jumpInput = el('input', 'cf-field documents-jump-input', { type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Go to piece number, percentage or record id', placeholder: 'piece number, 50% or #id' });
    this.jumpEl.append(this.jumpInput);
    this.jumpEl.addEventListener('submit', (e) => { e.preventDefault(); this.#submitJump(); });
    this.jumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.#closeJump(); }
    });
    this.jumpInput.addEventListener('blur', () => setTimeout(() => this.#closeJump(), 0));
    const tools = el('div', 'documents-toolbar', { role: 'toolbar', 'aria-label': 'Reading' });
    const button = (name, label, key, icon, action) => {
      const b = el('button', 'documents-tool', { type: 'button', 'aria-label': label, title: `${label} (${key})`, 'data-tool': name });
      b.innerHTML = icon;   // a constant inline SVG from this file, never corpus text
      // Focus goes back to the text after a tool, except where the tool put it somewhere on purpose (the Contents pane's).
      b.addEventListener('click', () => { if (action() !== KEEPS_FOCUS) this.pane.focus({ preventScroll: true }); });
      return b;
    };
    const sep = () => el('span', 'documents-tool-sep', { 'aria-hidden': 'true' });
    tools.append(
      button('back', 'Back', 'Backspace, Alt+←', ICONS.back, () => this.ctx.explorer.back()),
      button('forward', 'Forward', 'Alt+→', ICONS.forward, () => this.ctx.explorer.forward()),
      sep(),
      button('start', 'Go to start', 'Ctrl+Home, g', ICONS.start, () => this.goStart()),
      button('end', 'Go to end', 'Ctrl+End, G', ICONS.end, () => this.goEnd()),
      sep(),
      button('out', 'Level out', 'Alt+↑', ICONS.out, () => this.levelOut()),
      button('in', 'Level in', 'Alt+↓', ICONS.in, () => this.levelIn()),
      sep(),
      button('contents', 'Contents pane', 't', ICONS.contents, () => this.showOrHideContents()),
    );
    bar.append(this.titleEl, this.positionEl, this.jumpEl, tools);
    this.progressEl = el('div', 'documents-progress', { 'aria-hidden': 'true' });
    this.progressBar = el('div', 'documents-progress-bar');
    this.progressEl.append(this.progressBar);
    this.crumbsEl = el('nav', 'documents-crumbs', { 'aria-label': 'Where the caret is' });
    this.body = el('div', 'documents-bodyarea');
    this.pane = el('div', 'documents-pane', { tabindex: '0', role: 'document', 'aria-label': 'Reading pane' });
    this.column = el('div', 'documents-column cf-reading');
    this.edgeTop = el('div', 'documents-edge documents-edge-top', { 'aria-hidden': 'true' });
    this.edgeTop.textContent = 'reading…';
    this.flow = el('div', 'documents-flow');
    this.edgeBottom = el('div', 'documents-edge documents-edge-bottom', { 'aria-hidden': 'true' });
    this.edgeBottom.textContent = 'reading…';
    this.placeholderEl = el('div', 'documents-placeholder cf-muted');
    this.probe = el('span', 'documents-probe', { 'aria-hidden': 'true' });
    this.probe.textContent = '0000000000';
    this.column.append(this.edgeTop, this.flow, this.edgeBottom, this.placeholderEl, this.probe);
    this.pane.append(this.column);
    this.note = el('div', 'documents-note cf-overlay', { role: 'dialog', 'aria-label': 'note', hidden: '' });
    const noteTitle = el('div', 'documents-note-title');
    noteTitle.textContent = 'note';
    this.noteBody = el('div', 'documents-note-body', { tabindex: '0' });
    this.note.append(noteTitle, this.noteBody);
    this.body.append(this.pane, this.note);
    this.tip = el('div', 'documents-tip', { role: 'tooltip', hidden: '' });
    // THE CONTENTS PANE beside the text, a splitter between them (ReadingView): one grid, the pane on the left spanning the breadcrumb row and the
    // body. Narrow, the pane floats over the text instead and is closed until opened.
    this.contentsPrefs = readContentsPrefs();
    this.contents = new ContentsPane({ session: this.session, status: this.status, onNavigate: (n) => this.#navigateFromContents(n) });
    this.splitter = el('div', 'documents-splitter', { role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the contents', tabindex: '0',
      'aria-valuemin': String(MIN_CONTENTS_PERCENT), 'aria-valuemax': String(MAX_CONTENTS_PERCENT) });
    this.widthProbe = el('div', 'documents-width-probe', { 'aria-hidden': 'true' });
    this.main = el('div', 'documents-main');
    this.main.append(this.contents.el, this.splitter, this.crumbsEl, this.body, this.widthProbe);
    this.root.append(bar, this.progressEl, this.main, this.tip);
    this.contentsOpen = false;   // narrow only: the overlay is showing
    this.narrow = false;
    this.#applyContentsLayout();
    this.#placeholder('reading…');
    this.#listen();
  }

  #listen() {
    const pane = this.pane;
    let scrollQueued = false;
    pane.addEventListener('scroll', () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => { scrollQueued = false; this.#onScrolled(); });
    });
    pane.addEventListener('wheel', (e) => this.#onWheel(e), { passive: false });
    pane.addEventListener('pointerdown', (e) => this.#onPress(e));
    pane.addEventListener('click', (e) => this.#onClick(e));
    pane.addEventListener('dblclick', (e) => this.#onDblclick(e));
    pane.addEventListener('pointermove', (e) => this.#onHover(e));
    pane.addEventListener('pointerleave', () => this.#hideTip());
    this.crumbsEl.addEventListener('click', (e) => this.#onCrumbClick(e));
    this.crumbsEl.addEventListener('pointermove', (e) => this.#onCrumbHover(e));
    this.crumbsEl.addEventListener('pointerleave', () => this.#hideTip());
    this.note.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.note.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    // A picture arriving changes its piece's height: the caret piece must not move on screen (§6.8). pictures.js puts a picture into the flow
    // only once it is decoded and calls back at once; a late 'load' (an <img> the flow itself loads) re-anchors too.
    this.flow.addEventListener('load', (e) => { if (e.target?.tagName === 'IMG') this.#reanchor(); }, true);
    this.copyListener = (e) => this.#onCopy(e);
    globalThis.document.addEventListener('copy', this.copyListener);
    this.resize = new ResizeObserver(() => this.#onResize());
    this.resize.observe(this.pane);
    this.crumbResize = new ResizeObserver(() => this.#fitCrumbs());
    this.crumbResize.observe(this.crumbsEl);
    this.mainResize = new ResizeObserver(() => this.#checkNarrow());
    this.mainResize.observe(this.main);
    this.splitter.addEventListener('pointerdown', (e) => this.#onSplitterDown(e));
    this.splitter.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      this.resizeContents(e.key === 'ArrowLeft' ? -CONTENTS_STEP : CONTENTS_STEP);
    });
    this.lastSize = { w: 0, h: 0 };
  }

  #placeholder(text) {
    this.placeholderEl.textContent = text ?? '';
    this.placeholderEl.hidden = !text;
  }

  // ---- lifecycle (the panel seam) -----------------------------------------------------------------------------------------------

  activate() {
    this.#tabTitle();
    if (!this.started) {
      this.started = true;
      // A corpus with no position at all says so from the first load ('(no documents — …)'); nothing is known about it before a read.
      this.corpusTopReady = this.#readCorpusTop();
      const at = this.pendingOpen;
      const place = this.pendingPlace;
      this.pendingOpen = null;
      this.pendingPlace = null;
      if (at !== null) this.#openAt(at, { remember: false });
      else if (place) this.#applyPlace(place.place, place.arrival);
      else this.load('start', { placement: 'top' });
      if (place && (place.layers.length || place.note)) this.#reconcile(place.layers, place.note);
      return;
    }
    // A load the reader walked away from before it arrived (deactivate) is finished now, where it can be measured.
    if (this.resumeLoad) {
      const [target, options] = this.resumeLoad;
      this.resumeLoad = null;
      this.load(target, options);
      return;
    }
    // Re-activation reads nothing: the window, the caret and the outline level are exactly as they were (§3.2).
    this.#changed();
    this.#kick();   // moves queued while the tab was hidden wait for a pane that has a height
  }

  // The corpus-wide outermost nesting depth: 1 as soon as the corpus holds any heading (a document's outermost heading is depth 1), which one
  // outline read of the largest stored level tells. Indenting against it from the first screen means a paragraph sits at the same indent however
  // the reader arrived (Web decision; the model settles leftward as it reads).
  async #readCorpusTop() {
    try {
      const page = await this.session.outline({ level: this.maxLevel, max: 1, signal: this.ctx.signal });
      const top = page.entries.length > 0 ? 1 : null;
      if (top !== null && (this.corpusTop === null || top < this.corpusTop)) { this.corpusTop = top; this.#indentVars(); }
    } catch { /* the seen-headings rule still applies */ }
  }

  deactivate() {
    this.#hideTip();
    this.#closeJump();
    // A load still building when the tab is hidden cannot place anything (a hidden pane measures 0 everywhere), and its arrival message
    // would land on the panel now showing — clearing, say, the shell's "nothing to go forward to". It stops here and resumes on activate().
    if (this.building) {
      this.resumeLoad = this.buildingArgs;
      this.loadCtl?.abort();
    }
  }

  focus() { this.pane.focus({ preventScroll: true }); }

  dispose() {
    this.loadCtl?.abort();
    this.stopPictures?.();
    this.pictureLoader.dispose();
    globalThis.document.removeEventListener('copy', this.copyListener);
    this.resize.disconnect();
    this.crumbResize.disconnect();
    this.mainResize.disconnect();
    this.contents.dispose();
    this.overlays.closeAll();
  }

  /** The Contents pane as shown — the tests' window: its rows, whether it shows, whether it floats, and its width in percent. */
  contentsState() {
    return { showing: this.#contentsShowing(), narrow: this.narrow, widthPercent: this.contentsPrefs.widthPercent, focused: this.contents.hasFocus(), rows: this.contents.rows() };
  }

  /** The screen as history remembers it (§10): the piece at the top, the caret's piece, and the outline level. */
  place() {
    // A target is an id or 'start' / 'end'; only an id names a place to come back to.
    if (!this.caret || this.rows.length === 0) return core.isId(this.lastTarget)
      ? { topId: core.asId(this.lastTarget), caretId: core.asId(this.lastTarget), outlineLevel: this.outlineLevel } : null;
    const top = this.#rowAtY(this.#view().top + 1) ?? this.rows[0];
    return { topId: top.id, caretId: this.caret.id, outlineLevel: this.outlineLevel };
  }

  // Where the view is GOING: a load still building its window names its destination, not the window it is replacing (an entry pushed for a
  // jump is written before the jump has arrived, and Back pressed then must return to the place before it, Forward to the destination).
  #targetPlace() {
    if (!this.started && (this.pendingPlace || this.pendingOpen !== null)) {
      if (this.pendingOpen !== null) return { topId: this.pendingOpen, caretId: this.pendingOpen, level: 0, placement: 'middle' };
      return this.pendingPlace.place;
    }
    const args = this.resumeLoad ?? (this.building ? this.buildingArgs : null);
    if (args) {
      const [target, options] = args;
      const caretId = options.caretId ?? core.asId(target);   // a target is an id, or 'start' / 'end'
      return { topId: target, caretId, level: options.outlineLevel ?? 0, placement: options.placement ?? 'top' };
    }
    const p = this.place();
    return p ? { topId: p.topId, caretId: p.caretId, level: p.outlineLevel ?? 0 } : null;
  }

  /**
   * The context as its history entry keeps it (urlstate.js: id= level= contents= record= file= note= endnote=): the piece at the top, the
   * caret's piece, the outline level, the layers open over the reading (bottom first) and the note.
   */
  snapshot() {
    const place = this.#targetPlace() ?? { topId: null, caretId: null, level: this.outlineLevel };
    return {
      ...place,
      layers: this.overlays.stack.map((l) => ({ kind: l.kind, id: l.record?.id ?? null })).filter((l) => l.kind && l.id !== null),
      note: this.noteState,
      query: this.query ? { text: this.query.text, scope: this.query.scope, stemming: this.query.stemming ?? null } : null,
    };
  }

  /**
   * Puts an entry's context back (Back, Forward, a reload, a link): the place — relocated only when it is not the one on screen — then the
   * layers and the note. `info.from` is the context being left when it was this panel's too: Back out of a collapsed view the reader moved in
   * opens the reading at the caret's heading (what ESC does there), not where the collapse was made.
   * Also takes the place form `{ place: { topId, caretId, outlineLevel } }` (api.restore), which callers may still pass.
   */
  restore(state, info = {}) {
    if (!state || typeof state !== 'object') return;
    const s = state.place ? { ...state.place, level: state.place.outlineLevel ?? state.place.level ?? 0 } : state;
    const level = Number.isInteger(s.level) ? s.level : Number.isInteger(s.outlineLevel) ? s.outlineLevel : 0;
    // Ids as the session writes them, whatever the entry was saved with (one saved before ids were strings carries numbers).
    const topId = s.topId === 'start' || s.topId === 'end' ? s.topId : core.asId(s.topId);
    const caretId = core.asId(s.caretId);
    let place = { topId, caretId, level, placement: s.placement ?? null };
    const from = info.from ?? null;
    const unwindingCollapse = !!from && info.direction === 'back' && (from.level ?? 0) > 0 && level === 0;
    const fromCaret = core.asId(from?.caretId);
    if (unwindingCollapse && fromCaret !== null && fromCaret !== caretId) {
      place = { topId: fromCaret, caretId: fromCaret, level: 0, placement: 'top' };
    }
    let arrival = null;
    if (unwindingCollapse && info.gesture === 'escape') arrival = 'reading';
    else if (from && (info.direction === 'back' || info.direction === 'forward')) arrival = info.direction;
    const layers = Array.isArray(state.layers) ? state.layers : [];
    const note = state.note ?? null;
    // An entry's query mode comes back with it (§3.10); the place form (api.restore) says nothing about it and leaves it as it is.
    if (!state.place) this.#setQuery(state.query ?? null);
    ++this.restoreGen;
    if (!this.started) { this.pendingOpen = null; this.pendingPlace = { place, arrival, layers, note }; return; }
    if (!this.#isHere(place)) this.#applyPlace(place, arrival);
    this.#reconcile(layers, note);
  }

  // Whether the view is already at `place` (then a restore moves nothing: a layer closing leaves the reading exactly as it was).
  #isHere(place) {
    if (this.building || this.resumeLoad) return false;
    const here = this.place();
    if (!here || (here.outlineLevel ?? 0) !== place.level) return false;
    if (place.topId !== null && place.topId !== undefined) return here.topId === place.topId && (place.caretId === null || here.caretId === place.caretId);
    return place.caretId !== null && here.caretId === place.caretId;
  }

  #applyPlace(place, arrival) {
    const { topId, caretId, level } = place;
    if (topId === 'start' || topId === 'end') { this.load(topId, { placement: topId === 'end' ? 'bottom' : 'top', outlineLevel: level, arrival }); return; }
    if (core.isId(topId)) {
      this.load(topId, { placement: place.placement ?? 'top', outlineLevel: level, caretId: core.asId(caretId), arrival });
      return;
    }
    // A place named by the address alone (a pasted link, `#tab=documents&id=<r>`): the caret piece in the middle, as a hit opens (§3.6).
    if (core.isId(caretId)) {
      if (level > 0) this.load(caretId, { placement: 'top', outlineLevel: level, arrival });
      else this.#openAt(caretId, { remember: false });
      return;
    }
    this.load('start', { placement: 'top', outlineLevel: level, arrival });
  }

  // The layers and the note an entry names, put back over the reading: the layers the two share stay, the rest close, the missing ones open
  // (each record read afresh: an entry may be older than this page). Nothing here is a new entry; a newer restore abandons an older one.
  async #reconcile(layers, note) {
    const gen = this.restoreGen;
    const want = (Array.isArray(layers) ? layers : []).filter((l) => l && typeof l.kind === 'string' && core.isId(l.id))
      .map((l) => ({ ...l, id: core.asId(l.id) })).slice(0, 8);
    const have = this.overlays.stack;
    let keep = 0;
    while (keep < have.length && keep < want.length && have[keep].kind === want[keep].kind && have[keep].record?.id === want[keep].id) ++keep;
    while (this.overlays.depth > keep) this.overlays.close();
    const sameNote = (a, b) => (!a && !b) || (!!a && !!b && a.id === b.id && a.query === b.query);
    if (!sameNote(this.noteState, note)) this.#closeNote(true);
    for (const layer of want.slice(keep)) {
      let record = null;
      try { record = await this.session.record(layer.id, { signal: this.ctx.signal }); } catch { record = null; }
      if (gen !== this.restoreGen) return;
      if (!record) { this.status.set(`record ${layer.id} is no longer in this store`); break; }
      const made = layer.kind === 'record' ? new RecordPanel(this, record)
        : layer.kind === 'contents' ? new ContentsList(this, record)
          : layer.kind === 'file' ? new FileViewer(this, record) : null;
      if (made) this.overlays.open(made, { remember: false });
    }
    if (note && !sameNote(this.noteState, note)) {
      if (core.isId(note.id)) {
        const noteId = core.asId(note.id);
        let entry = null;
        try { entry = await this.session.record(noteId, { signal: this.ctx.signal }); } catch { entry = null; }
        if (gen !== this.restoreGen || !entry) return;
        this.#openNote(entries.plainText(entry) || '(this note is empty)', { id: noteId }, { remember: false });
      } else if (typeof note.query === 'string' && note.query) {
        this.#endNote(note.query, note.title ?? '', this.caret, { remember: false, gen });
      }
    }
  }

  // A facade call from another panel (a search hit): the shell has already pushed its entry, so openAt() must not push another. (The model
  // opens a hit in a FRESH reading view whose own history is empty; one history makes that true by itself: Back from here is the hits.)
  enterFromOutside() {
    this.fromOutside = true;
  }

  // A jump: a new entry (the shell rewrites the one being left with the place being left). Called BEFORE anything changes.
  #remember() {
    ++this.restoreGen;
    this.ctx.history?.push?.();
  }

  // The context changed in place (a caret step, a scroll, a layer, a load arriving): the entry is rewritten, debounced by the shell.
  #changed() {
    if (this.ctx.isActive()) this.ctx.history?.update?.();
  }

  // ESC / BACKSPACE / ALT+← over a layer: close the top one — as a Back when the entry behind is the reading without it.
  #unwindLayer() {
    const now = this.snapshot();
    const target = { ...now, layers: now.layers.slice(0, -1) };
    if (this.ctx.history?.unwind) this.ctx.history.unwind(target, { apply: () => this.overlays.close() });
    else this.overlays.close();
  }

  // ESC on a note, or a press on the document while one is open: the note closes. A press is SILENT (its own caret move must survive it).
  #unwindNote({ silent = false } = {}) {
    const target = { ...this.snapshot(), note: null };
    if (this.ctx.history?.unwind) this.ctx.history.unwind(target, { apply: () => this.#closeNote(true), silent });
    else this.#closeNote(true);
  }

  /**
   * api.openAt(id, { query }): a search hit, a TOC row, a link from elsewhere — centred, caret on it, settled off a hidden piece (§3.6, §3.7); a
   * FILE id opens that document's first position (Top). Resolves true when the place exists (the load is under way), false when it does not.
   * `query` ({ text, scope }, a search hit's) puts the view in query mode (§3.10); a call from another panel without one ends it; a call from
   * inside (the Contents pane) leaves it as it is.
   */
  openAt(id, options) {
    const outside = !!this.fromOutside;
    const remember = !outside && this.started;
    this.fromOutside = false;
    const query = options && typeof options === 'object' && 'query' in options ? options.query : undefined;
    if (outside || query !== undefined) this.#setQuery(query ?? null);
    if (!this.started) { this.pendingOpen = id; return Promise.resolve(true); }
    return this.#openAt(id, { remember });
  }

  async #openAt(id, { remember }) {
    id = core.asId(id);
    const gone = () => { this.status.set('that place is no longer part of any document here'); return false; };
    if (id === null) return gone();
    const gen = this.gen;
    let entry;
    try { entry = await this.session.record(id, { signal: this.ctx.signal }); } catch (e) { if (core.isAbortError(e)) return false; entry = null; }
    if (!entry || !(entries.isPiece(entry) || entries.isFile(entry))) return gone();
    if (entries.isFile(entry) && !(await this.session.seek({ documentId: id }, { signal: this.ctx.signal }))) return gone();
    // Another load began while the record was read (a newer jump): that one wins, and this one leaves no trace in history.
    if (gen !== this.gen) return false;
    if (remember) this.#remember();
    if (entries.isFile(entry)) {
      this.load(id, { placement: 'top', outlineLevel: 0, arrival: '' });
      return true;
    }
    this.#placeholderWhileLoading('going to the hit…');
    this.load(id, { placement: 'middle', outlineLevel: 0, arrival: '', noteOnPopup: true });
    return true;
  }

  #placeholderWhileLoading(text) {
    this.#clearRows();
    this.#placeholder(text);
  }

  // ---- loading a place ------------------------------------------------------------------------------------------------------------

  /**
   * Opens the window at `target` ('start', 'end', or a record id), with the arrival `placement` ('top' | 'middle' | 'bottom').
   * @param {'start'|'end'|number} target
   * @param {{ placement?: string, outlineLevel?: number, caretId?: number|null, arrival?: string|null, noteOnPopup?: boolean, strict?: boolean }} [options]
   *   strict: a destination that is not a position of a collapsed outline fails (§3.8) instead of landing on its container.
   * @returns {Promise<boolean|null>} true when it arrived, false when the destination could not be shown, null when a newer load (or
   *   leaving the tab) interrupted it — which says nothing about the destination.
   */
  async load(target, { placement = 'top', outlineLevel = this.outlineLevel, caretId = null, arrival = null, noteOnPopup = false, strict = false } = {}) {
    // Any load but a hit step's own is somewhere else to be: the steps still queued are dropped (and one reading is abandoned).
    if (!this.stepLoad && (this.hitStepping || this.pendingHitSteps !== 0)) { this.pendingHitSteps = 0; this.ctx.latest('documents-hits'); }
    this.loadCtl?.abort();
    this.resumeLoad = null;   // a newer destination supersedes one interrupted by leaving the tab
    const ctl = this.loadCtl = new AbortController();
    const signal = ctl.signal;
    const gen = ++this.gen;
    this.#closeNote(false);
    this.pendingMoves = 0;
    this.pendingPx = 0;
    this.slide = 0;
    this.#clearSpanFocus();
    this.outlineLevel = outlineLevel > 0 ? outlineLevel : 0;
    this.lastTarget = target;
    this.#updateTitle();
    // While this load builds its window the drain stands aside: two writers growing one edge would draw the same pieces twice.
    this.building = gen;
    this.buildingArgs = [target, { placement, outlineLevel: this.outlineLevel, caretId, arrival, noteOnPopup, strict }];
    this.#changed();
    const work = (async () => {
      await this.corpusTopReady;
      await this.#whenVisible(signal);
      const reel = new core.Reel(this.session, { outlineLevel: this.outlineLevel });
      let ok;
      let destination = null;
      if (target === 'start') ok = await reel.toStart(signal);
      else if (target === 'end') ok = await reel.toEnd(signal);
      else {
        destination = await this.session.record(target, { signal });
        if (strict && this.outlineLevel > 0 && destination && !reel.isPosition(destination)) {
          if (gen !== this.gen) return null;
          this.#clearRows();
          this.#placeholder(`${labelOf(destination)} is stored but could not be reached from its document`);
          this.#updateTitle();
          return false;
        }
        ok = await reel.seek(target, signal);
      }
      if (gen !== this.gen) return null;
      if (!ok && target === 'start' && this.outlineLevel === 0) this.corpusEmpty = true;
      if (ok) this.corpusEmpty = false;
      if (!ok) {
        this.#clearRows();
        this.#placeholder(this.outlineLevel > 0
          ? `(no headings at level ${this.outlineLevel} or above — ESC returns to reading)`
          : '(no documents — nothing in this store was split into pieces)');
        this.#updateTitle();
        if (arrival) this.status.set(arrival);
        return false;
      }
      this.crumbs = new core.BreadcrumbCache(this.session);
      this.#clearRows();
      this.#placeholder('');
      this.atStart = this.atEnd = false;
      const anchor = this.#insertRows([reel.current], +1)[0];
      // Fill around the destination first, then place it: a placement is a claim about heights that exist.
      const h = this.#view().h;
      for (let i = 0; i < 64; ++i) {
        const below = this.#bottomPx() - this.#rect(anchor).bottom;
        if (this.atEnd || below >= h * (1 + OVERSCAN_SCREENS)) break;
        await this.#extend(+1, BATCH, signal, gen);
      }
      for (let i = 0; i < 64; ++i) {
        const above = this.#rect(anchor).top - this.#topPx();
        if (this.atStart || above >= h * (1 + OVERSCAN_SCREENS)) break;
        await this.#extend(-1, BATCH, signal, gen);
      }
      if (gen !== this.gen) return null;
      this.#place(anchor, placement);
      const caretRow = (caretId !== null && this.#rowOf(caretId)) || anchor;
      this.#setCaret(caretRow);
      this.#anchorCaret();
      this.#noteCaretTop();
      this.#updateTitle();
      if (arrival !== null) { if (arrival) this.status.set(arrival); else this.status.clear(); }
      if (noteOnPopup && destination && entries.isPopup(destination)) this.#openNote(entries.plainText(destination) || '(this note is empty)', { id: destination.id }, { remember: false });
      else if (this.pendingPictureMessage) this.status.set(this.pendingPictureMessage, { tone: 'warn' });
      this.pendingPictureMessage = null;
      this.building = 0;
      this.#changed();
      this.#kick();
      return true;
    })();
    try {
      return await this.ctx.busy(work, this.outlineLevel > 0 ? `reading the headings at level ${this.outlineLevel}` : 'reading');
    } catch (e) {
      if (core.isAbortError(e) || gen !== this.gen) return null;   // superseded or interrupted: not an answer about the destination
      this.#clearRows();
      this.#placeholder(`could not read the documents: ${e?.message ?? e}`);
      return false;
    } finally {
      if (this.building === gen) this.building = 0;
    }
  }

  // Waits until the pane has a real height ("in the middle of the screen" is a claim about a HEIGHT), then one frame more.
  async #whenVisible(signal) {
    for (let i = 0; this.pane.clientHeight === 0; ++i) {
      if (signal.aborted) throw core.abortError(signal);
      await new Promise((resolve) => (i < 30 ? requestAnimationFrame(resolve) : setTimeout(resolve, 100)));
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (signal.aborted) throw core.abortError(signal);
  }

  #place(anchor, placement) {
    const v = this.#view();
    const r = this.#rect(anchor);
    const line = this.#lineHeight();
    let y;
    if (placement === 'middle') {
      const lines = Math.max(1, Math.floor(v.h / line));
      y = Math.floor((lines - 1) / 2) * line;
    } else if (placement === 'bottom') {
      y = v.h - r.height;
    } else y = 0;
    this.#scrollTo(this.pane.scrollTop + (r.top - v.top) - y);
    // The first piece of the corpus at the top: show the page's own top margin rather than scrolling past it.
    if (placement === 'top' && this.atStart && this.rows[0] === anchor) this.#scrollTo(0);
  }

  #clearRows() {
    for (const r of this.rows) this.pictureLoader.detach(r.el);
    this.flow.replaceChildren();
    this.rows = [];
    this.rowMap = new Map();
    this.caret = null;
    this.matchAt = null;
    this.edgeTop.hidden = this.edgeBottom.hidden = true;
    this.#scrollTo(0);
    this.crumbsEl.replaceChildren();
    this.crumbChain = [];
  }

  #rowOf(id) { return this.rowMap?.get(id) ?? null; }

  // ---- the window: extend, insert, trim --------------------------------------------------------------------------------------------

  /** Reads up to `n` positions beyond the window's edge in direction `dir` and inserts them. Returns how many came. */
  async #extend(dir, n, signal, gen) {
    if (this.rows.length === 0) return 0;
    if (dir > 0 ? this.atEnd : this.atStart) return 0;
    const edge = dir > 0 ? this.rows[this.rows.length - 1] : this.rows[0];
    const reel = new core.Reel(this.session, { outlineLevel: this.outlineLevel });
    // The reel is put ON the edge row rather than seeking it: nothing to read, and a hidden piece drawn as "X itself" steps like any other.
    reel.current = { id: edge.id, entry: edge.entry, document: edge.doc };
    // One window of the walk serves the whole batch (Reel.take), rather than a read per step.
    const got = await reel.take(dir, n, signal);
    const ended = got.length < n;
    if (gen !== this.gen) throw core.abortError(signal);
    if (ended) { if (dir > 0) this.atEnd = true; else this.atStart = true; }
    this.#insertRows(got, dir);
    this.#edges();
    return got.length;
  }

  /** Draws positions and inserts them at the bottom (dir +1, in order) or the top (dir −1, nearest first), keeping the text still. */
  #insertRows(positions, dir) {
    if (positions.length === 0) return [];
    let seenTopChanged = false;
    for (const p of positions) {
      const level = entries.depthOf(p.entry);
      if (level > 0 && !entries.isHidden(p.entry) && (this.corpusTop === null || level < this.corpusTop)) { this.corpusTop = level; seenTopChanged = true; }
    }
    if (seenTopChanged || !this.flow.style.getPropertyValue('--documents-top')) this.#indentVars();
    const made = positions.map((p) => {
      const el = this.#render(p.entry, p.document);
      const level = entries.depthOf(p.entry);   // indented by nesting depth; body one step under the deepest a heading can be
      el.style.setProperty('--documents-level', String(level > 0 ? level : this.maxLevel + 1));
      const row = { id: p.id, entry: p.entry, doc: p.document ?? null, el, matches: [] };
      this.#markRow(row);   // before it is in the document: its height is final when it arrives
      this.rowMap.set(row.id, row);
      return row;
    });
    if (dir > 0) {
      this.flow.append(...made.map((r) => r.el));
      this.rows.push(...made);
      for (const r of made) this.pictureLoader.attach(r.el);
    } else {
      const anchor = this.#stillRow(this.rows[0]);
      const before = anchor ? this.#rect(anchor).top : 0;
      made.reverse();
      this.flow.prepend(...made.map((r) => r.el));
      this.rows.unshift(...made);
      for (const r of made) this.pictureLoader.attach(r.el);
      if (anchor) this.#scrollTo(this.pane.scrollTop + this.#rect(anchor).top - before);
    }
    if (this.slide > 0) for (const r of made) this.#applySlideTo(r.el);
    return dir > 0 ? made : made.reverse();
  }

  // The row whose place on screen a change ABOVE it must keep: the caret's, when it is in the window. Not the first row: a heading that becomes
  // (or stops being) the flow's first child changes its own padding (documents.css), which moves everything under it — the caret included —
  // while the first row's own top stays put. Found with CorpusL's two maps arriving, which trimmed a heading to the top: 11.6 px.
  #stillRow(fallback) {
    return this.caret && this.rowMap?.get(this.caret.id) === this.caret ? this.caret : fallback;
  }

  #indentVars() {
    // Body is one step deeper than the deepest heading of the corpus; before any heading has been seen a document of prose has no indent.
    this.flow.style.setProperty('--documents-top', String(this.corpusTop ?? this.maxLevel + 1));
  }

  #edges() {
    const top = this.atStart || this.rows.length === 0;
    if (this.edgeTop.hidden !== top) {
      // The top edge row sits above the text: showing or hiding it must not move the text under the caret.
      const anchor = this.#stillRow(this.rows[0]);
      const before = anchor ? this.#rect(anchor).top : 0;
      this.edgeTop.hidden = top;
      if (anchor) this.#scrollTo(this.pane.scrollTop + this.#rect(anchor).top - before);
    }
    this.edgeBottom.hidden = this.atEnd || this.rows.length === 0;
  }

  #render(entry, document) {
    return renderPiece(entry, document, {
      corpusUrl: this.ctx.corpusUrl ? new URL(this.ctx.corpusUrl, globalThis.document.baseURI).href : null,   // null: no corpus files here
      pictures: this.ctx.pictures ?? null,
      sizeOf: (key) => this.pictureLoader.sizeOf(key),
      indentSteps: 0,
      failed: this.failedPictures,
    });
  }

  #newPictureLoader() {
    return new PictureLoader({
      pane: this.pane,
      pictures: this.ctx.pictures ?? null,
      failed: this.failedPictures,
      onArrive: () => this.#reanchor(),
      onFailure: (name, reason) => this.#namePictureFailure(name, reason),
    });
  }

  // The picture source changed (the reader chose the pictures folder): what failed before may draw now, and every row on screen is drawn again
  // in place, the caret piece kept where it is on screen.
  #picturesChanged() {
    const named = this.pictureLoader.named;
    this.pictureLoader.dispose();
    // What cannot be drawn whatever the source (a WMF, a target outside the corpus) stays remembered, and a failure the view has already named
    // is not named again; everything else is tried afresh from the new source.
    for (const key of [...this.failedPictures.keys()]) if (!/^(format|refused):/.test(key)) this.failedPictures.delete(key);
    this.pictureLoader = this.#newPictureLoader();
    this.pictureLoader.named = named;
    this.#clearSpanFocus();
    this.#noteCaretTop();
    for (const row of this.rows) {
      const el = this.#render(row.entry, row.doc);
      el.style.cssText = row.el.style.cssText;
      if (row === this.caret) { el.classList.add('is-caret'); el.setAttribute('aria-current', 'true'); }
      row.el.replaceWith(el);
      row.el = el;
      this.#markRow(row);   // every path that draws a piece marks it (§3.10)
      if (this.matchAt?.rowId === row.id) for (const m of row.matches[this.matchAt.index] ?? []) m.classList.add('is-current');
      if (this.slide > 0) this.#applySlideTo(el);
      this.pictureLoader.attach(el);
    }
    this.#reanchor();
  }

  /** Drops rows far from the viewport (and past MAX_ROWS), keeping the caret's row and the text still. */
  #trim() {
    if (this.rows.length < 2) return;
    const v = this.#view();
    const far = v.h * TRIM_SCREENS;
    const caretIndex = this.caret ? this.rows.indexOf(this.caret) : -1;
    let dropTop = 0;
    while (dropTop < this.rows.length - 1 && dropTop < caretIndex && this.#rect(this.rows[dropTop + 1]).bottom < v.top - far) ++dropTop;
    let dropBottom = 0;
    for (let i = this.rows.length - 1; i > Math.max(dropTop, caretIndex) && this.#rect(this.rows[i - 1]).top > v.bottom + far; --i) ++dropBottom;
    // The hard cap: the side farther from the caret gives way first.
    let excess = this.rows.length - dropTop - dropBottom - MAX_ROWS;
    while (excess > 0) {
      const above = caretIndex - dropTop, below = this.rows.length - dropBottom - 1 - caretIndex;
      if (above > below) ++dropTop; else ++dropBottom;
      --excess;
    }
    if (dropTop > 0) {
      const anchor = this.#stillRow(this.rows[dropTop]);
      const before = this.#rect(anchor).top;
      for (const r of this.rows.splice(0, dropTop)) { this.pictureLoader.detach(r.el); r.el.remove(); this.rowMap.delete(r.id); }
      this.atStart = false;
      this.#edges();
      this.#scrollTo(this.pane.scrollTop + this.#rect(anchor).top - before);
    }
    if (dropBottom > 0) {
      for (const r of this.rows.splice(this.rows.length - dropBottom, dropBottom)) { this.pictureLoader.detach(r.el); r.el.remove(); this.rowMap.delete(r.id); }
      this.atEnd = false;
      this.#edges();
    }
  }

  // ---- geometry --------------------------------------------------------------------------------------------------------------------

  #view() {
    const r = this.pane.getBoundingClientRect();
    const h = Math.max(1, this.pane.clientHeight - this.noteInset);
    return { top: r.top, bottom: r.top + h, h };
  }

  #rect(row) { return row.el.getBoundingClientRect(); }

  // The piece's TEXT box: its rect less the padding that spaces it from its neighbours.
  #box(row) {
    const r = row.el.getBoundingClientRect();
    const cs = getComputedStyle(row.el);
    const pt = parseFloat(cs.paddingTop) || 0, pb = parseFloat(cs.paddingBottom) || 0;
    const lh = parseFloat(cs.lineHeight) || this.#lineHeight();
    return { top: r.top + pt, bottom: r.bottom - pb, line: lh };
  }

  #topPx() { return this.rows.length ? this.#rect(this.rows[0]).top : 0; }
  #bottomPx() { return this.rows.length ? this.#rect(this.rows[this.rows.length - 1]).bottom : 0; }

  #lineHeight() {
    const lh = parseFloat(getComputedStyle(this.column).lineHeight);
    return lh > 0 ? lh : 26;
  }

  #chPx() {
    const w = this.probe.getBoundingClientRect().width / 10;
    return w > 0 ? w : 8;
  }

  /** The row under viewport y (client coordinates): the one containing it, or the next one below a gap. */
  #rowAtY(y) {
    const rows = this.rows;
    if (rows.length === 0) return null;
    let lo = 0, hi = rows.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#rect(rows[mid]).top <= y) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (found < 0) return rows[0];
    if (this.#rect(rows[found]).bottom <= y && found + 1 < rows.length) return rows[found + 1];
    return rows[found];
  }

  #noteCaretTop() { if (this.caret) this.caretTop = this.#rect(this.caret).top - this.#view().top; }

  // The caret's anchor y: a few pixels INSIDE its piece (clamped to the viewport), so sub-pixel layout drift cannot slide it off the piece.
  #anchorCaret() {
    if (!this.caret) return;
    const v = this.#view();
    const r = this.#rect(this.caret);
    this.caretY = clamp(r.top - v.top + Math.min(6, r.height / 2), 0, Math.max(0, v.h - 1));
    this.#noteCaretTop();
  }

  // Something above the caret changed height (a picture arrived): put the caret piece back where it was on screen.
  #reanchor() {
    if (!this.caret) return;
    const now = this.#rect(this.caret).top - this.#view().top;
    const delta = now - this.caretTop;
    // caretTop stays the TARGET: recording where each correction landed would let its sub-pixel error accumulate, picture after picture.
    if (Math.abs(delta) >= 0.5) this.#scrollTo(this.pane.scrollTop + delta);
  }

  #onResize() {
    const w = this.pane.clientWidth, h = this.pane.clientHeight;
    if (h === 0) return;   // the tab was hidden: nothing was resized that a reader could see, and nothing may be measured
    const was = this.lastSize;
    this.lastSize = { w, h };
    if (!this.caret || (was.w === w && was.h === h) || was.h === 0) { this.#kick(); return; }
    // The caret piece keeps its relative place: a resize must neither nudge the reader's place nor lose it.
    const fraction = was.h > 0 ? this.caretTop / was.h : 0;
    const target = fraction * h;
    const now = this.#rect(this.caret).top - this.#view().top;
    this.#scrollTo(this.pane.scrollTop + now - target);
    this.caretY = clamp(this.caretY * (h / was.h), 0, Math.max(0, h - 1));
    this.#noteCaretTop();
    this.#clampSlide();
    this.#kick();
  }

  // ---- the caret -------------------------------------------------------------------------------------------------------------------

  #setCaret(row) {
    if (this.caret === row) return;
    if (this.matchAt && this.matchAt.rowId !== row?.id) this.#clearCurrentMatch();
    if (this.caret) { this.caret.el.classList.remove('is-caret'); this.caret.el.removeAttribute('aria-current'); }
    this.caret = row;
    if (row) { row.el.classList.add('is-caret'); row.el.setAttribute('aria-current', 'true'); }
    this.#updateCrumbs();
    this.#updatePosition();
    this.#writeHash();
  }

  /** One caret step (↓ +1 / ↑ −1) using only what is in the window: 'done', 'need' (the window must grow first), or 'end'. */
  #stepCaret(dir) {
    const caret = this.caret;
    if (!caret) return 'need';
    const v = this.#view();
    const b = this.#box(caret);
    const i = this.rows.indexOf(caret);
    if (dir > 0) {
      // A piece taller than the pane is read a line at a time before the caret leaves it.
      if (b.bottom > v.bottom + 1) { this.#scrollBy(Math.min(b.line, b.bottom - v.bottom)); return 'done'; }
      if (i + 1 >= this.rows.length) return this.atEnd ? 'end' : 'need';
      const next = this.rows[i + 1];
      this.#setCaret(next);
      const nb = this.#box(next);
      const firstLineBottom = nb.top + Math.min(nb.line, nb.bottom - nb.top);
      if (firstLineBottom > v.bottom) this.#scrollBy(firstLineBottom - v.bottom);
      else if (nb.top < v.top) this.#scrollBy(nb.top - v.top);
    } else {
      if (b.top < v.top - 1) { this.#scrollBy(-Math.min(b.line, v.top - b.top)); return 'done'; }
      if (i <= 0) return this.atStart ? 'end' : 'need';
      const previous = this.rows[i - 1];
      this.#setCaret(previous);
      const pb = this.#box(previous);
      // Entering a piece backwards lands on its LAST line.
      const lastLineTop = pb.bottom - Math.min(pb.line, pb.bottom - pb.top);
      if (lastLineTop < v.top) this.#scrollBy(lastLineTop - v.top);
      else if (pb.bottom > v.bottom) this.#scrollBy(pb.bottom - v.bottom);
    }
    const v2 = this.#view();
    this.#anchorCaret();
    this.#noteCaretTop();
    return 'done';
  }

  // Every scroll this view makes goes through here, so a scroll event can tell the reader's own scrolling (wheel, scrollbar) from the
  // view's: only the reader's moves the caret to the piece under its anchor.
  #scrollTo(value) {
    this.pane.scrollTop = value;
    this.selfScrollTop = this.pane.scrollTop;
  }

  #scrollBy(dy) {
    if (!dy) return;
    this.#scrollTo(this.pane.scrollTop + dy);
    this.#noteCaretTop();
  }

  // After the text moved under the caret (wheel, PageDown, a scrollbar drag): the caret is the piece now under its anchor y.
  #caretFollowsScroll() {
    if (!this.caret || this.rows.length === 0) return;
    const v = this.#view();
    const y = v.top + clamp(this.caretY, 0, Math.max(0, v.h - 1));
    const r = this.#rect(this.caret);
    const slack = 4;   // layout rounding is not the reader moving the text
    if (!(r.top - slack <= y && r.bottom + slack > y)) {
      const row = this.#rowAtY(y);
      if (row && row !== this.caret) this.#setCaret(row);
    }
    this.#noteCaretTop();
  }

  #onScrolled() {
    this.#hideTip();
    this.#clearSpanFocus();
    if (this.pane.scrollTop !== this.selfScrollTop) this.#caretFollowsScroll();
    this.#updateTitle();
    this.#clampSlide();
    this.#kick();
  }

  /** Queues caret steps (never awaits). */
  moveCaret(dir) {
    this.pendingMoves = clamp(this.pendingMoves + dir, -MAX_SCROLL_PER_STEP, MAX_SCROLL_PER_STEP);
    this.#kick();
  }

  /** Queues a scroll of the text under the caret, in pixels (never awaits). */
  scrollText(px) {
    this.pendingPx += px;
    this.#kick();
  }

  #kick() {
    if (this.draining || this.building) { this.drainAgain = true; return; }
    this.#drain();
  }

  // THE one worker: applies queued caret steps and scrolls, grows the window where they run past it, keeps the overscan, trims the far side.
  async #drain() {
    this.draining = true;
    const gen = this.gen;
    const signal = this.loadCtl?.signal;
    let yielded = false;
    try {
      for (let pass = 0; pass < MAX_PASSES; ++pass) {
        this.drainAgain = false;
        // A hidden pane measures 0 everywhere, so every edge looks near: filling it would read on and on in a tab nobody sees. What is
        // queued waits; showing the tab again (activate, the resize from 0) kicks the drain.
        if (gen !== this.gen || this.rows.length === 0 || this.pane.clientHeight === 0) return;
        let need = 0;
        while (this.pendingMoves !== 0) {
          const dir = Math.sign(this.pendingMoves);
          const r = this.#stepCaret(dir);
          if (r === 'done') { this.pendingMoves -= dir; continue; }
          if (r === 'end') this.pendingMoves = 0; else need = dir;
          break;
        }
        if (need === 0 && this.pendingPx !== 0) need = this.#applyScroll();
        if (need !== 0) {
          const got = await this.#extend(need, BATCH, signal, gen);
          if (got === 0) { if (Math.sign(this.pendingMoves) === need) this.pendingMoves = 0; if (Math.sign(this.pendingPx) === need) this.pendingPx = 0; }
          continue;
        }
        const grew = await this.#fillStep(signal, gen);
        if (!grew && !this.drainAgain && this.pendingMoves === 0 && this.pendingPx === 0) return;
      }
      yielded = true;
    } catch (e) {
      if (!core.isAbortError(e) && gen === this.gen) this.status.set(`could not scroll: ${e?.message ?? e}`, { tone: 'error' });
    } finally {
      this.draining = false;
      // A kick that arrived while this drain ran (possibly for a newer load) is honoured; a drain that ran out of passes yields a frame.
      if (this.drainAgain || (yielded && gen === this.gen)) requestAnimationFrame(() => this.#kick());
    }
  }

  // Applies as much of the queued scroll as the window allows; returns the direction it must grow in to apply the rest (0 when done).
  #applyScroll() {
    const want = this.pendingPx;
    const dir = Math.sign(want);
    const max = this.pane.scrollHeight - this.pane.clientHeight;
    let room = dir > 0 ? max - this.pane.scrollTop : this.pane.scrollTop;
    // At the end of the corpus a page stops with the last position on the bottom row, as G puts it (not in the page's bottom margin).
    const v = this.#view();
    if (dir > 0 && this.atEnd) room = Math.min(room, Math.max(0, this.#bottomPx() - v.bottom));
    const step = Math.min(Math.abs(want), Math.max(0, room)) * dir;
    if (step !== 0) { this.#scrollTo(this.pane.scrollTop + step); this.pendingPx -= step; this.#caretFollowsScroll(); }
    if (Math.abs(this.pendingPx) < 1) { this.pendingPx = 0; return 0; }
    if (dir > 0 ? this.atEnd : this.atStart) { this.pendingPx = 0; return 0; }
    return dir;
  }

  // One growth of the overscan (or a trim); true when it changed something.
  async #fillStep(signal, gen) {
    const v = this.#view();
    const want = v.h * OVERSCAN_SCREENS;
    if (!this.atEnd && this.#bottomPx() - v.bottom < want) { await this.#extend(+1, BATCH, signal, gen); return true; }
    if (!this.atStart && v.top - this.#topPx() < want) { await this.#extend(-1, BATCH, signal, gen); return true; }
    this.#trim();
    this.#noteCaretTop();
    return false;
  }

  // ---- title, position, hash ---------------------------------------------------------------------------------------------------------

  #updateTitle() {
    const top = this.rows.length ? this.#rowAtY(this.#view().top + 1) : null;
    // The document is named by its text, never its file name (records.js documentNamesOf); until its name is read, the title is the panel's.
    const docId = top?.doc?.id ?? top?.entry?.documentId ?? null;
    const names = core.documentNamesOf(this.session);
    const name = docId === null ? null : names.peek(docId);
    if (docId !== null && name === null) {
      names.get(docId, { signal: this.ctx.signal }).then((n) => { if (n !== null) this.#updateTitle(); }, () => {});
    }
    let title = name !== null ? `Documents: ${name}` : 'Documents';
    if (this.outlineLevel > 0) title += `  · headings to level ${this.outlineLevel}`;
    if (this.titleEl.textContent !== title) { this.titleEl.textContent = title; this.#tabTitle(); }
  }

  #tabTitle() {
    const tab = globalThis.document.getElementById('cf-tab-documents');
    if (tab) tab.title = this.titleEl.textContent;
  }

  // The position bar is the SESSION's answer (`position(id)`): exact on a backend that knows ordinals cheaply, an
  // estimate on the store, which says so with a leading ≈. The caret moves at key speed; the answer lands when it lands (latest wins).
  #updatePosition() {
    const caret = this.caret;
    const of = this.positionAt?.of ?? this.session.stats?.pieces ?? null;
    if (!caret) { this.#drawPosition(null, of, true); return; }
    const signal = this.ctx.latest('documents-position');
    this.session.position(caret.id, { signal }).then((p) => {
      if (signal.aborted || this.caret !== caret) return;
      this.positionAt = p ? { id: caret.id, ordinal: p.ordinal, of: p.of, exact: p.exact !== false } : null;
      this.#drawPosition(p ? p.ordinal : null, p?.of ?? of, p ? p.exact !== false : true);
    }, () => { /* an aborted or failed read leaves the last answer on the bar */ });
  }

  #drawPosition(ordinal, of, exact) {
    const total = Number.isFinite(of) ? fmt(of) : '?';
    this.positionEl.textContent = ordinal === null ? `– / ${total}` : `${exact ? '' : '≈ '}${fmt(ordinal)} / ${total}`;
    this.positionEl.dataset.exact = exact ? 'true' : 'false';
    const fraction = ordinal === null || !(of > 1) ? 0 : Math.min(1, ordinal / (of - 1));
    this.progressBar.style.width = `${(fraction * 100).toFixed(3)}%`;
  }

  // The caret moved: this entry's place (and the page hash, `#tab=documents&id=<caret>`) is rewritten by the shell, debounced. A hash the
  // reader sets while a write is pending is a new entry of the browser's, which the pending write — the old entry's — can no longer reach.
  #writeHash() {
    if (!this.ctx.isActive() || !this.caret) return;
    this.#changed();
  }

  #openJump() {
    this.jumpEl.hidden = false;
    this.positionEl.hidden = true;
    const at = this.positionAt && this.caret && this.positionAt.id === this.caret.id ? this.positionAt : null;
    this.jumpInput.value = at ? String(at.ordinal) : this.caret ? `#${this.caret.id}` : '';
    this.jumpInput.focus();
    this.jumpInput.select();
  }

  #closeJump() {
    if (this.jumpEl.hidden) return;
    this.jumpEl.hidden = true;
    this.positionEl.hidden = false;
  }

  // The jump box: `#<id>` goes to a record by id (any backend); a piece NUMBER or a percentage is a place in reading order, which needs the
  // backend to answer "the place at ordinal n" (`placeAt`). A backend without it says so rather than guessing.
  async #submitJump() {
    const text = this.jumpInput.value.trim().replace(/,/g, '');
    this.#closeJump();
    this.pane.focus({ preventScroll: true });
    const byId = /^#\s*(\d+)$/.exec(text);
    if (byId) {
      const id = core.asId(byId[1]);
      const entry = id !== null ? await this.session.record(id).catch(() => null) : null;
      if (!entry || !(entries.isPiece(entry) || entries.isFile(entry))) { this.status.set(`there is no record #${byId[1]} to read here`); return; }
      this.#remember();
      this.load(id, { placement: entries.isFile(entry) ? 'top' : 'middle', outlineLevel: 0, arrival: `#${fmt(id)}` });
      return;
    }
    const of = this.positionAt?.of ?? this.session.stats?.pieces ?? null;
    let ordinal;
    const percent = /^(\d+(?:\.\d+)?)\s*%$/.exec(text);
    if (percent && of > 0) ordinal = Math.min(of - 1, Math.floor((Number(percent[1]) / 100) * of));
    else if (/^\d+$/.test(text)) ordinal = Number(text);
    if (!Number.isInteger(ordinal) || ordinal < 0 || !(of > 0) || ordinal >= of) {
      this.status.set(of > 0 ? `there is no piece ${text || '(nothing)'} here — pieces are numbered 0 to ${fmt(of - 1)}` : `there is no piece ${text || '(nothing)'} here`);
      return;
    }
    if (typeof this.session.placeAt !== 'function') {
      this.status.set(`this store cannot go to a piece by number — type #<id> to go to a record`);
      return;
    }
    const place = await this.session.placeAt(ordinal).catch(() => null);
    if (!place) { this.status.set(`there is no piece ${text} here`); return; }
    this.#remember();
    this.load(place.id, { placement: 'middle', outlineLevel: 0, arrival: `piece ${fmt(ordinal)}` });
  }

  // ---- the breadcrumb row (§8) -------------------------------------------------------------------------------------------------------

  async #updateCrumbs() {
    const caret = this.caret;
    // THE CONTENTS PANE STARTS READING once the text has a caret: its first reads would otherwise compete with the first screen's for the network.
    if (caret) this.contents.start();
    const signal = this.ctx.latest('documents-crumbs');
    if (!caret) { this.crumbChain = []; this.#renderCrumbs(); return; }
    try {
      const chain = await this.crumbs.levelsWithSelf(caret.entry, { signal });
      if (signal.aborted || this.caret !== caret) return;
      this.crumbChain = chain;
      this.#renderCrumbs();
      this.contents.setCaretPlace(caret.doc?.id ?? caret.entry.documentId, chain.map((c) => c.id));
    } catch (e) {
      if (!core.isAbortError(e)) this.crumbsEl.replaceChildren();
    }
  }

  #renderCrumbs() {
    const d = globalThis.document;
    const chain = this.crumbChain;
    const nodes = chain.map((c, i) => {
      const b = d.createElement('button');
      b.type = 'button';
      b.className = 'documents-crumb cf-crumb';
      b.dataset.id = String(c.id);
      const name = d.createElement('span');
      name.className = 'documents-crumb-name';
      name.textContent = c.name;
      b.append(name);
      // The separator after a level belongs to that level: a click between two names lands on the outer one.
      if (i < chain.length - 1) { const s = d.createElement('span'); s.className = 'documents-crumb-sep'; s.textContent = core.BREADCRUMB_SEPARATOR; b.append(s); }
      return b;
    });
    this.crumbsEl.replaceChildren(...nodes);
    this.#fitCrumbs();
  }

  // ElideFront: drop whole levels from the FRONT behind a leading "…" until the row fits; then cut the nearest level's own front.
  #fitCrumbs() {
    const row = this.crumbsEl;
    const buttons = [...row.querySelectorAll('.documents-crumb')];
    if (buttons.length === 0) return;
    row.querySelector('.documents-crumb-elision')?.remove();
    for (const b of buttons) { b.hidden = false; const n = b.querySelector('.documents-crumb-name'); const full = this.crumbChain.find((c) => String(c.id) === b.dataset.id)?.name; if (full !== undefined) n.textContent = full; }
    const fits = () => row.scrollWidth <= row.clientWidth + 1;
    if (fits()) return;
    const elision = globalThis.document.createElement('span');
    elision.className = 'documents-crumb-elision';
    elision.textContent = '…';
    elision.setAttribute('aria-hidden', 'true');
    row.prepend(elision);
    let first = 0;
    while (!fits() && first < buttons.length - 1) buttons[first++].hidden = true;
    if (fits()) return;
    const last = buttons[buttons.length - 1].querySelector('.documents-crumb-name');
    const text = last.textContent;
    let lo = 0, hi = text.length;
    while (lo < hi) {   // the longest tail that fits
      const mid = (lo + hi + 1) >>> 1;
      last.textContent = text.slice(text.length - mid);
      if (fits()) lo = mid; else hi = mid - 1;
    }
    last.textContent = text.slice(text.length - lo);
  }

  #onCrumbClick(e) {
    const b = e.target.closest?.('.documents-crumb');
    if (!b) return;   // the leading "…" stands for levels not on the row; the tooltip is how those are read
    const id = b.dataset.id;
    const name = this.crumbChain.find((c) => String(c.id) === id)?.name ?? '';
    this.#goTo(id, name);
    this.pane.focus({ preventScroll: true });
  }

  #onCrumbHover(e) {
    if (this.crumbChain.length === 0) { this.#hideTip(); return; }
    this.#showTip(core.compose(this.crumbChain), e.clientX, e.clientY, true);
  }

  // A breadcrumb level or a level move: stand still when the destination is on screen, else Middle. Remembered either way.
  #goTo(id, name) {
    const row = this.#rowOf(id);
    this.#remember();
    if (row) {
      const v = this.#view();
      const r = this.#rect(row);
      if (r.top >= v.top - 1 && r.bottom <= v.bottom + 1) {
        this.#setCaret(row);
        this.#anchorCaret();
        this.#noteCaretTop();
        this.status.set(name);
        return;
      }
    }
    this.load(id, { placement: 'middle', arrival: name, strict: true });
  }

  // ---- moves by level (§4 ALT+↑ / ALT+↓) -----------------------------------------------------------------------------------------------

  async levelOut() {
    const caret = this.caret;
    if (!caret) { this.status.set('nothing is loaded yet'); return; }
    const signal = this.ctx.latest('documents-level');
    try {
      const crumbs = await this.crumbs.levels(caret.entry, { signal });
      if (signal.aborted || this.caret !== caret) return;
      let id = null, name = '';
      if (crumbs.length > 0) ({ id, name } = crumbs[crumbs.length - 1]);
      else {
        // Out of the outermost heading there is nowhere further up: the TOP of the document (its first visible place).
        const documentId = caret.entry.documentId;
        const start = await this.session.seek({ documentId }, { signal });
        const first = start ? await core.scanVisible(this.session, start.id, +1, { signal, limit: MAX_HIDDEN_SKIPPED, documentId, inclusive: true }) : null;
        if (signal.aborted || this.caret !== caret) return;
        if (first) { id = first.id; name = entries.nameOf(first) ?? ''; if (!entries.isHeading(first)) name = firstWords(entries.plainText(first)); }
      }
      if (id === null || id === caret.id) { this.status.set('this is the top of the document'); return; }
      this.#goTo(id, name);
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not move a level: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  async levelIn() {
    const caret = this.caret;
    if (!caret) { this.status.set('nothing is loaded yet'); return; }
    if (!entries.isHeading(caret.entry)) { this.moveCaret(+1); return; }   // what "further in" degrades to at the bottom of the ladder
    const signal = this.ctx.latest('documents-level');
    try {
      let found = null;
      const { documentId, level } = caret.entry;
      // Hidden pieces are stepped THROUGH, so a chapter whose paragraphs are titled by hidden reference lines goes in to the first paragraph's TEXT.
      for await (const { entry } of core.walk(this.session, caret.id, +1, { signal, limit: MAX_DESCENT_STEPS, batch: 128 })) {
        if (!entry || entry.documentId !== documentId) break;
        if (entries.isHeading(entry) && entry.level >= level) break;   // a heading at or above the caret's level ends its section
        if (!entries.isHidden(entry)) { found = entry; break; }
      }
      if (signal.aborted || this.caret !== caret) return;
      if (!found) { this.moveCaret(+1); return; }
      this.#goTo(found.id, entries.nameOf(found) ?? firstWords(entries.plainText(found)));
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not move a level: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  // ---- the ends of the corpus ---------------------------------------------------------------------------------------------------------

  goStart() {
    if (this.rows.length === 0 && this.corpusEmpty) return;
    this.#remember();
    this.load('start', { placement: 'top' });
  }

  goEnd() {
    if (this.rows.length === 0 && this.corpusEmpty) { this.status.set('nothing to read'); return; }
    this.#remember();
    this.load('end', { placement: 'bottom' }).then((ok) => { if (ok === false && this.rows.length === 0 && this.outlineLevel === 0) this.status.set('nothing to read'); });
  }

  // ---- the collapsed outline (§3.8) ------------------------------------------------------------------------------------------------------

  toggleOutline(row) {
    const level = entries.levelOf(row.entry);
    if (!(level > 0)) return;
    const next = this.outlineLevel === level ? 0 : level;
    this.#remember();   // a collapse (and an expand by ENTER) is a context of its own: Back returns from it
    const label = next === 0 ? 'reading' : `headings to level ${next}`;
    this.status.set(next === 0 ? 'reading — ENTER on a heading collapses to its level'
      : `${label} — ENTER on a heading at that level opens it, ESC opens the one the caret is on, BACKSPACE returns`);
    this.load(row.id, { placement: 'top', outlineLevel: next, arrival: label });
  }

  // ESC on a collapsed view: the reading opens at the caret heading. The collapse was an entry of its own, so when the entry behind is the
  // reading this ESC IS Back (the popstate's restore opens the reading there); from a page that opened collapsed it happens in place.
  expandAtCaret() {
    const at = this.caret?.id ?? core.asId(this.lastTarget) ?? 'start';
    const expand = () => this.load(at, { placement: 'top', outlineLevel: 0, arrival: 'reading' });
    const target = { ...this.snapshot(), topId: at, caretId: core.asId(at), level: 0, layers: [], note: null };
    if (this.ctx.history?.unwind) this.ctx.history.unwind(target, { apply: expand });
    else expand();
  }

  // ---- the note panel (§6.6) --------------------------------------------------------------------------------------------------------------

  // A note is a context of its own (note=<popup id> / endnote=<query>): opening one is a jump, unless it arrives with the jump that opened it
  // (a popup hit) or a restore puts it back.
  #openNote(text, identity, { remember = true } = {}) {
    if (remember) this.#remember();
    this.#showNote(text);
    this.noteState = identity ?? null;
    this.#changed();
  }

  #showNote(text) {
    this.note.hidden = false;
    this.noteBody.textContent = text;
    this.#markNote();
    const line = parseFloat(getComputedStyle(this.noteBody).lineHeight) || 20;
    const paneLines = Math.floor(this.pane.clientHeight / line);
    const rows = Math.max(1, Math.min(MAX_NOTE_ROWS, paneLines - 3));
    this.noteBody.style.maxHeight = `${rows * line}px`;
    this.noteInset = this.note.getBoundingClientRect().height + 8;
    this.pane.style.paddingBottom = `${this.noteInset}px`;
    this.noteBody.scrollTop = 0;
    this.noteBody.focus({ preventScroll: true });
    this.status.set('ESC closes the note');
  }

  #closeNote(clearStatus = true) {
    if (this.note.hidden) return false;
    this.note.hidden = true;
    this.noteState = null;
    this.#changed();
    this.noteBody.textContent = '';
    this.noteInset = 0;
    this.pane.style.paddingBottom = '';
    // "ESC closes the note" is true only while there is a note to close: the hint and the note live and die together.
    if (clearStatus) this.status.clear();
    if (this.root.contains(globalThis.document.activeElement)) this.pane.focus({ preventScroll: true });
    return true;
  }

  get noteOpen() { return !this.note.hidden; }

  // Keys the note uses while open; a key it cannot use at its first/last line falls through to the document.
  #noteKey(e) {
    const body = this.noteBody;
    const page = Math.max(20, body.clientHeight - 20);
    const atTop = body.scrollTop <= 0, atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
    const line = parseFloat(getComputedStyle(body).lineHeight) || 20;
    switch (e.key) {
      case 'ArrowDown': if (atBottom) return false; body.scrollTop += line; return true;
      case 'ArrowUp': if (atTop) return false; body.scrollTop -= line; return true;
      case 'PageDown': if (atBottom) return false; body.scrollTop += page; return true;
      case 'PageUp': if (atTop) return false; body.scrollTop -= page; return true;
      case 'Home': if (atTop) return false; body.scrollTop = 0; return true;
      case 'End': if (atBottom) return false; body.scrollTop = body.scrollHeight; return true;
      default: return false;
    }
  }

  // ---- following spans (§6.5) -------------------------------------------------------------------------------------------------------------

  #rowOfElement(el) {
    const pieceEl = el?.closest?.('.documents-piece');
    return pieceEl ? this.#rowOf(pieceEl.dataset.id) : null;
  }

  follow(span, row) {
    const kind = span.dataset.kind;
    const raw = span.dataset.target ?? '';
    if (kind === 'image') { this.#openPicture(span); return; }
    const target = readTarget(raw);
    switch (target.kind) {
      case LINK_KIND.ANCHOR: this.#followAnchor(target.value, raw, row); return;
      case LINK_KIND.QUERY: this.#endNote(target.value, span.dataset.label ?? '', row); return;
      case LINK_KIND.CROSS_SET: this.status.set(`${raw} is in another document set, which this store does not hold`); return;
      case LINK_KIND.FILE: {
        // A file link that names a picture opens it as a picture glyph does; anything else is named (the model's OpenFile).
        const where = this.ctx.pictures?.resolve(row?.doc?.path ?? null, target.value) ?? null;
        if (!where || where.kind === 'refused') { this.status.set(where ? `${where.shown}: ${where.reason}` : target.value); return; }
        if (VIEWABLE_IMAGES.test(where.path) && where.kind === 'store') { this.#openStorePicture(where.path); return; }
        if (VIEWABLE_IMAGES.test(where.path) && where.kind !== 'none') { this.#openPictureAt(where.path, where.kind === 'url' ? where.url : null); return; }
        this.status.set(where.path);
        return;
      }
      case LINK_KIND.URL:
        // Named, not silently ignored; for the web's own schemes the name is a real link the reader may choose to open (Web decision).
        // The shell makes only http:, https: and mailto: a link; any other scheme stays plain text.
        if (/^(https?:|mailto:)/i.test(target.value)) { this.status.set(target.value, { href: target.value }); this.statusLinked = target.value; }
        else this.status.set(target.value);
        return;
      case LINK_KIND.UNKNOWN: this.status.set('that link points nowhere'); return;
      default: this.status.set(span.dataset.describe ?? 'that link points nowhere');   // NativeQuery, Program: a click still says what it is
    }
  }

  async #followAnchor(anchor, raw, row) {
    this.status.set(`following ${raw}…`);
    const signal = this.ctx.latest('documents-follow');
    try {
      const from = row?.doc?.id ?? null;
      let id = await findAnchor(this.session, anchor, from, { signal });
      const slug = anchorOf(anchor);
      if (id === null && slug && slug !== anchor) id = await findAnchor(this.session, slug, from, { signal });
      if (signal.aborted) return;
      if (id === null) { this.status.set(`nothing in this store answers to #${anchor}`); return; }
      const entry = await this.session.record(id, { signal });
      if (signal.aborted) return;
      if (!entries.isPiece(entry)) { this.status.set(`#${anchor} is not part of any document here`); return; }
      if (entries.isPopup(entry)) { this.#openNote(entries.plainText(entry) || '(this note is empty)', { id }); return; }
      this.#remember();
      this.load(id, { placement: 'top', arrival: `#${anchor}`, strict: true });
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not follow that link: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  // AN END NOTE is a question: following it runs the query and shows the hits — breadcrumb and text — in the note panel (§6.7). Scoped to
  // the document set the link's document came from: each hit's FILE says which (front matter `datastore`), so a scoped note reads its hits'
  // records a page at a time — at most MAX_NOTE_SCAN of them — while an unscoped one reads only the records it shows.
  async #endNote(query, title, row, { remember = true, gen = null } = {}) {
    this.status.set(`searching ${query}…`);
    const signal = this.ctx.latest('documents-endnote');
    const identity = { query, title: title ?? '' };
    // A restore's note is dropped when a newer restore or jump came while its search ran.
    const stale = () => gen !== null && gen !== this.restoreGen;
    try {
      // A STORED query was written when terms side by side meant AND; read as boolean only, it still means exactly that (docs/QUERY_LANGUAGE.md).
      const parsed = core.parseBooleanOnly(query, { isWordField: (p) => this.session.isWordField(p) });
      if (!parsed.ok) { if (!stale()) this.#openNote(`This note's search cannot be read: ${parsed.error}\n\n${query}`, identity, { remember }); return; }
      // The parse's root is the whole query as one set (the boolean query filtering, or with no positive part the ranking terms ORed; exclusions
      // applied); a phrase's check may read a file's contents. The session evaluates it.
      // A stored query that asked for ranking with RANK or WEIGHT lists its best hits first (scored by its ranking terms, evaluated apart where the
      // root does not hold them); otherwise the set's own (id) order. Either way a TOP n keeps its first n.
      const ids = (await this.session.query(parsed, { signal })).hits;
      if (signal.aborted) return;
      const scope = entries.jsonValue(row?.doc, SET_KEY);
      const documents = core.documentsOf(this.session);
      const found = ids.size ?? 0;
      const shown = [];   // entries
      let inScope = 0;
      if (scope === null) {
        inScope = found;
        const first = await ids.page(0, MAX_NOTE_HITS, { signal });
        shown.push(...(await this.session.records(first, { signal })).filter(Boolean));
      } else {
        for (let at = 0; at < Math.min(found, MAX_NOTE_SCAN); at += NOTE_PAGE) {
          const page = await ids.page(at, Math.min(NOTE_PAGE, MAX_NOTE_SCAN - at), { signal });
          if (page.length === 0) break;
          const records = await this.session.records(page, { signal });
          for (const entry of records) {
            if (!entry) continue;
            const file = entries.isFile(entry) ? entry : await documents.get(entry.documentId, { signal });
            if (entries.jsonValue(file, SET_KEY) !== scope) continue;
            ++inScope;
            if (shown.length < MAX_NOTE_HITS) shown.push(entry);
          }
        }
      }
      let text = title ? `${title}\n\n` : '';
      if (inScope === 0) {
        text += found > 0 && scope !== null ? `Nothing in ${scope} matches: ${query}` : `Nothing in this store matches: ${query}`;
      } else {
        const crumbs = new core.BreadcrumbCache(this.session);
        for (const entry of shown) {
          if (entries.isFile(entry)) { text += `${await core.fileLabelOf(this.session, entry, { signal })}\n${entries.titleOf(entry) ?? ''}\n\n`; continue; }
          const where = await crumbs.forPiece(entry, { signal });
          if (where) text += `${where}\n`;
          text += `${entries.plainText(entry)}\n\n`;
        }
        if (inScope > MAX_NOTE_HITS) text += `… and ${fmt(inScope - MAX_NOTE_HITS)} more.`;
      }
      if (signal.aborted || stale()) return;
      this.#openNote(text.trimEnd(), identity, { remember });
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not run that search: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  // A URL the reader may open is offered as the status message itself (status.set(text, { href })), and the offer is taken away again by
  // the next thing the reader does here: the URL stays named, as plain text.
  #clearStatusLink() {
    if (!this.statusLinked) return;
    const url = this.statusLinked;
    this.statusLinked = null;
    if (this.status.href === url && this.status.message === url) this.status.set(url);
  }

  // A glyph, or a drawn picture (an <img> in its block, or in its glyph): open the ORIGINAL — the corpus URL in a new tab, or the local file
  // as an object URL — and name it; a picture that cannot be drawn is named with why.
  #openPicture(el) {
    const glyph = el.classList?.contains('documents-glyph') ? el
      : el.closest?.('.documents-glyph') ?? el.closest?.('.documents-picture')?.previousElementSibling ?? null;
    const g = glyph?.classList?.contains('documents-glyph') ? glyph : null;
    const path = g?.dataset.path ?? el.dataset.path ?? '';
    if (g?.dataset.reason) { this.status.set(`${path || 'a picture'}: ${g.dataset.reason}`); return; }
    if (g && g.dataset.viewable === '1' && g.dataset.storePath && !g.dataset.src) { this.#openStorePicture(g.dataset.storePath); return; }
    if (g && g.dataset.viewable === '1') { this.#openPictureAt(g.dataset.localPath ?? path, g.dataset.src ?? null); return; }
    this.status.set(path || 'a picture, unnamed');
  }

  #openPictureAt(path, url) {
    if (url) { this.#openUrl(url, path); return; }
    this.status.set(path);
    openLocalPicture(this.ctx.pictures, path, (u) => globalThis.open(u, '_blank', 'noopener')).then(
      (opened) => { if (!opened) this.status.set(`${path}: the chosen folder has no such file`); },
      (e) => this.status.set(`could not open that picture: ${e?.message ?? e}`, { tone: 'error' }));
  }

  // A picture the STORE holds: its blob's URL in a new tab, or (a local store folder) a fresh object URL of it, revoked a while later.
  #openStorePicture(path) {
    this.status.set(path);
    this.ctx.pictures.locate(path).then((where) => {
      if (where.kind === 'url') { this.#openUrl(where.url, path); return; }
      if (where.kind === 'file') {
        const url = URL.createObjectURL(where.file);
        globalThis.open(url, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      this.status.set(`${path}: ${where.reason}`);
    }, (e) => this.status.set(`could not open that picture: ${e?.message ?? e}`, { tone: 'error' }));
  }

  #openUrl(url, path) {
    this.status.set(path);
    try { globalThis.open(url, '_blank', 'noopener'); } catch (e) { this.status.set(`could not open that picture: ${e?.message ?? e}`, { tone: 'error' }); }
  }

  // The FIRST picture a view cannot draw is named (pictures.js calls this once per view). A corpus shipped without its assets (a converted
  // document set whose study-aid buttons are .bmp files left behind) would otherwise put a new warning in the status line on nearly every page
  // turn; the reader has been told once that pictures are missing, and each glyph still names its file and why when pointed at or followed.
  #namePictureFailure(name, reason) {
    const message = `could not draw ${name}: ${reason}`;
    // A failure found while a load is still arriving is said after the arrival's own message, which would otherwise wipe it.
    if (this.building) this.pendingPictureMessage = message;
    else this.status.set(message, { tone: 'warn' });
  }

  // ---- TAB span focus (§6.4) ---------------------------------------------------------------------------------------------------------------

  #spansInView() {
    const v = this.#view();
    const out = [];
    for (const row of this.rows) {
      const r = this.#rect(row);
      if (r.bottom < v.top || r.top > v.bottom) continue;
      for (const s of spansOf(row.el)) {
        if (out.length >= MAX_FOCUS_STEPS) return out;
        const sr = s.getBoundingClientRect();
        if (sr.bottom >= v.top && sr.top <= v.bottom && sr.width + sr.height > 0) out.push(s);
      }
    }
    return out;
  }

  #cycleSpan(dir) {
    const spans = this.#spansInView();
    if (spans.length === 0) { this.#clearSpanFocus(); this.status.set('nothing on this screen to activate'); return; }
    let i = this.spanFocus ? spans.indexOf(this.spanFocus) : -1;
    i = i < 0 ? (dir > 0 ? 0 : spans.length - 1) : (i + dir + spans.length) % spans.length;
    this.#clearSpanFocus();
    this.spanFocus = spans[i];
    this.spanFocus.classList.add('is-span-focus');
    this.status.set(this.spanFocus.dataset.describe ?? '');
  }

  #clearSpanFocus() {
    if (this.spanFocus) this.spanFocus.classList.remove('is-span-focus');
    this.spanFocus = null;
  }

  // ---- sideways sliding (§3.4) -------------------------------------------------------------------------------------------------------------

  #slidesInView() {
    const v = this.#view();
    return [...this.flow.querySelectorAll('.documents-slide')].filter((s) => { const r = s.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; });
  }

  #room() {
    const ch = this.#chPx();
    let room = 0;
    for (const s of this.#slidesInView()) room = Math.max(room, (s.scrollWidth - s.clientWidth) / ch);
    return Math.ceil(room);
  }

  slideBy(dir) {
    if (dir > 0) {
      const room = this.#room();
      if (room <= this.slide) { if (room === 0) this.status.set('nothing on this screen is wider than the pane'); return; }
      this.slide = Math.min(room, this.slide + SLIDE_STEP);
    } else {
      if (this.slide === 0) return;
      this.slide = Math.max(0, this.slide - SLIDE_STEP);
    }
    this.#applySlide();
    if (this.slide > 0) this.status.set(`scrolled ${this.slide} columns right — HOME returns`);
    else this.status.clear();
  }

  #applySlide() { for (const s of this.flow.querySelectorAll('.documents-slide')) this.#applySlideTo(s); }

  #applySlideTo(el) {
    const ch = this.#chPx();
    for (const s of el.classList?.contains('documents-slide') ? [el] : el.querySelectorAll('.documents-slide')) s.scrollLeft = this.slide * ch;
  }

  #clampSlide() {
    if (this.slide === 0) return;
    const room = this.#room();
    if (this.slide > room) { this.slide = room; this.#applySlide(); if (this.slide === 0) this.status.clear(); }
  }

  // ---- selection and copy (§3.5) -------------------------------------------------------------------------------------------------------------

  #extendSelection(direction, granularity) {
    const sel = globalThis.getSelection();
    if (!sel) return;
    if (sel.rangeCount === 0 || !this.pane.contains(sel.anchorNode)) {
      if (!this.caret) return;
      const walker = globalThis.document.createTreeWalker(this.caret.el, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode();
      if (!first) return;
      sel.collapse(first, 0);
    }
    const saved = { anchorNode: sel.anchorNode, anchorOffset: sel.anchorOffset, focusNode: sel.focusNode, focusOffset: sel.focusOffset };
    sel.modify('extend', direction, granularity);
    const r = focusRect(sel.focusNode, sel.focusOffset);
    const v = this.#view();
    const moved = sel.focusNode !== saved.focusNode || sel.focusOffset !== saved.focusOffset;
    if (!moved || r.top < v.top - 1 || r.bottom > v.bottom + 1 || !this.pane.contains(sel.focusNode)) {
      sel.setBaseAndExtent(saved.anchorNode, saved.anchorOffset, saved.focusNode, saved.focusOffset);
      this.status.set('a selection reaches as far as the screen does');
    }
  }

  #collapseSelection() {
    const sel = globalThis.getSelection();
    if (sel && !sel.isCollapsed && this.pane.contains(sel.anchorNode)) sel.collapseToEnd();
  }

  #onCopy(e) {
    if (!this.ctx.isActive() || this.overlays.top) return;
    const active = globalThis.document.activeElement;
    if (active && active !== globalThis.document.body && !this.root.contains(active)) return;
    const sel = globalThis.getSelection();
    let text;
    if (sel && !sel.isCollapsed && this.root.contains(sel.anchorNode)) text = sel.toString();
    else {
      if (!this.caret) return;
      // THE LINE IS THE DEFAULT rather than nothing at all: the commonest thing a reader wants out of this screen is the paragraph they are on.
      text = entries.plainText(this.caret.entry);
      try {
        e.clipboardData.setData('text/plain', text);
        e.preventDefault();
      } catch (err) { this.status.set(`could not copy: ${err?.message ?? err}`, { tone: 'error' }); return; }
    }
    const lines = text.length === 0 ? 0 : text.split('\n').length;
    this.status.set(`copied ${fmt(lines)} line(s), ${fmt(text.length)} characters`);
  }

  // ---- mouse --------------------------------------------------------------------------------------------------------------------------------

  #onPress(e) {
    this.#clearStatusLink();
    this.#hideTip();
    this.#clearSpanFocus();
    if (e.button === 0 && this.noteOpen) this.#unwindNote({ silent: true });   // a press on the document is the reader moving on from the note
  }

  #onClick(e) {
    if (e.button !== 0) return;
    const span = e.target.closest?.('.documents-span');
    const picture = e.target.closest?.('.documents-picture img, .documents-picture .documents-caption');
    const row = this.#rowOfElement(e.target);
    if (span || picture) e.preventDefault();
    if (row) this.#caretTo(row);
    // Followed on the FIRST click; the double click it may turn into must not open whatever is now under the pointer — nor follow the same
    // span a second time (the second click of a pair, `detail` 2+, is part of the gesture the first one already answered; it matters when
    // the first follow completes between the two clicks, as it does from a warm cache).
    if ((span || picture) && e.detail > 1) { this.suppressDblclick = e.timeStamp; return; }
    if (span) {
      this.suppressDblclick = e.timeStamp;
      this.follow(span, row);
      return;
    }
    if (picture) { this.suppressDblclick = e.timeStamp; this.#openPicture(picture); }
  }

  #onDblclick(e) {
    if (this.suppressDblclick && e.timeStamp - this.suppressDblclick < 800) { this.suppressDblclick = 0; return; }
    if (e.target.closest?.('.documents-span, .documents-picture')) return;
    const row = this.#rowOfElement(e.target);
    if (!row) return;
    globalThis.getSelection()?.removeAllRanges();
    this.#caretTo(row);
    // A DOUBLE CLICK SHOWS THE LINE'S PLACE in the Contents pane (ReadingView), opening its headings down to it; it does not move the text.
    // ENTER keeps its meanings (§4).
    this.#revealInContents(row);
  }

  // ---- the Contents pane (ReadingView) -------------------------------------------------------------------------------------------------

  /** `t`: shows the pane (focused) when hidden, hides it (the text focused) when shown — the overlay opened or closed when narrow. Not how focus moves: TAB is. */
  toggleContents() { this.showOrHideContents(); }

  /** The toolbar's Contents button, and `t`: shows the pane (focused) or hides it. */
  showOrHideContents() {
    const showing = this.#contentsShowing();
    if (this.narrow) {
      if (showing) { this.#closeContentsOverlay(); return undefined; }
      this.contentsOpen = true;
    } else {
      this.contentsPrefs = { ...this.contentsPrefs, shown: !showing };
      writeContentsPrefs(this.contentsPrefs);
    }
    this.#applyContentsLayout();
    if (showing) { this.pane.focus({ preventScroll: true }); return undefined; }   // the text takes the focus back
    this.contents.focus();
    return KEEPS_FOCUS;
  }

  /** Moves the splitter by `points` percentage points, and keeps the width. */
  resizeContents(points) {
    const widthPercent = clamp(this.contentsPrefs.widthPercent + points, MIN_CONTENTS_PERCENT, MAX_CONTENTS_PERCENT);
    if (widthPercent === this.contentsPrefs.widthPercent) return;
    this.contentsPrefs = { ...this.contentsPrefs, widthPercent };
    writeContentsPrefs(this.contentsPrefs);
    this.#applyContentsLayout();
  }

  // TAB / SHIFT+TAB: between the pane and the text, when the pane is showing; false (declined) when it is not.
  #switchPane() {
    if (!this.#contentsShowing()) return false;
    if (this.contents.hasFocus()) this.pane.focus({ preventScroll: true });
    else this.contents.focus();
    return true;
  }

  #contentsShowing() { return this.narrow ? this.contentsOpen : this.contentsPrefs.shown; }

  #closeContentsOverlay() {
    this.contentsOpen = false;
    this.#applyContentsLayout();
    this.pane.focus({ preventScroll: true });
  }

  #applyContentsLayout() {
    const main = this.main;
    main.style.setProperty('--documents-contents-width', `${this.contentsPrefs.widthPercent}%`);
    main.classList.toggle('is-narrow', this.narrow);
    main.classList.toggle('is-contents-hidden', !this.narrow && !this.contentsPrefs.shown);
    main.classList.toggle('is-contents-open', this.narrow && this.contentsOpen);
    this.contents.el.hidden = !this.#contentsShowing();
    this.splitter.setAttribute('aria-valuenow', String(this.contentsPrefs.widthPercent));
  }

  // Narrow is a width in CHARACTERS of the panel's own face (the probe is 80ch wide), as the model's is in columns.
  #checkNarrow() {
    const narrow = this.main.clientWidth > 0 && this.main.clientWidth < this.widthProbe.offsetWidth;
    if (narrow === this.narrow) return;
    this.narrow = narrow;
    this.contentsOpen = false;   // a screen that has just become narrow does not start with the text covered
    if (this.contents.hasFocus()) this.pane.focus({ preventScroll: true });
    this.#applyContentsLayout();
  }

  #onSplitterDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const splitter = this.splitter;
    splitter.setPointerCapture?.(e.pointerId);
    splitter.classList.add('is-dragging');
    const move = (ev) => {
      const box = this.main.getBoundingClientRect();
      if (box.width <= 0) return;
      const widthPercent = clamp(Math.round(((ev.clientX - box.left) * 100) / box.width), MIN_CONTENTS_PERCENT, MAX_CONTENTS_PERCENT);
      if (widthPercent === this.contentsPrefs.widthPercent) return;
      // NOT KEPT PER MOVE: the width is written once, when the button comes up.
      this.contentsPrefs = { ...this.contentsPrefs, widthPercent };
      this.#applyContentsLayout();
    };
    const up = () => {
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', up);
      splitter.removeEventListener('pointercancel', up);
      splitter.classList.remove('is-dragging');
      writeContentsPrefs(this.contentsPrefs);
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
    splitter.addEventListener('pointercancel', up);
  }

  // A pick in the pane: the heading at the TOP of the text, caret on it, every time (a document with no heading: its first line); remembered for Back.
  #navigateFromContents(n) {
    if (n.isDocument) this.openAt(n.id);
    else { this.#remember(); this.load(n.id, { placement: 'top', arrival: n.label, strict: true }); }
    // THE OVERLAY HAS DONE ITS JOB once the text has moved: it closes. The column keeps focus.
    if (this.narrow) this.#closeContentsOverlay();
  }

  async #revealInContents(row) {
    if (this.narrow) { this.contentsOpen = true; this.#applyContentsLayout(); }
    else if (!this.contentsPrefs.shown) { this.contentsPrefs = { ...this.contentsPrefs, shown: true }; writeContentsPrefs(this.contentsPrefs); this.#applyContentsLayout(); }
    try {
      const chain = await this.crumbs.levelsWithSelf(row.entry, { signal: this.ctx.latest('documents-reveal') });
      await this.contents.reveal(row.doc?.id ?? row.entry.documentId, chain.map((c) => c.id));
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not find that place in the contents: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  #caretTo(row) {
    this.#setCaret(row);
    const v = this.#view();
    this.#anchorCaret();
    this.#noteCaretTop();
  }

  #onWheel(e) {
    this.#hideTip();
    this.#clearSpanFocus();
    const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (!sideways) return;   // vertical: native scrolling; the caret keeps its place on the screen (onScrolled)
    e.preventDefault();
    const delta = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
    if (delta !== 0) this.slideBy(delta > 0 ? +1 : -1);
  }

  #onHover(e) {
    // A drawn picture first: it may sit inside a link ([![alt](x)](x)), and what it says is its own alt and size, not the link's target.
    const img = e.target.closest?.('.documents-picture img');
    const span = img ? null : e.target.closest?.('.documents-span');
    if (span) { this.#showTip(tipText(span.dataset.describe ?? ''), e.clientX, e.clientY); return; }
    if (img) {
      const name = img.alt || (img.dataset.path ?? '').split('/').pop();
      this.#showTip(tipText(img.naturalWidth ? `${name} · ${img.naturalWidth}x${img.naturalHeight} pixels` : name), e.clientX, e.clientY);
      return;
    }
    this.#hideTip();
  }

  #showTip(text, x, y, wide = false) {
    if (!text) { this.#hideTip(); return; }
    const tip = this.tip;
    tip.textContent = text;
    tip.classList.toggle('is-wide', wide);
    tip.hidden = false;
    const ch = this.#chPx();
    const rootRect = this.root.getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let left = x + 2 * ch, top = y + 18;
    if (left + w > rootRect.right - 4) left = Math.max(rootRect.left + 4, rootRect.right - 4 - w);
    if (top + h > rootRect.bottom - 4) top = y - h - 8;
    tip.style.left = `${left - rootRect.left}px`;
    tip.style.top = `${top - rootRect.top}px`;
  }

  #hideTip() { if (!this.tip.hidden) this.tip.hidden = true; }

  // ---- ENTER, record panel, contents ---------------------------------------------------------------------------------------------------

  enter(row = this.caret) {
    if (!row) return;
    if (entries.isHeading(row.entry)) this.toggleOutline(row);
    else this.openRecord(row.id);
  }

  async openRecord(id) {
    try {
      const record = await this.session.record(id);
      if (!record) { this.status.set('that piece is no longer stored'); return; }
      this.overlays.open(new RecordPanel(this, record));
    } catch (e) {
      if (!core.isAbortError(e)) this.status.set(`could not open the piece: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  /** Contents of the caret piece's document (or of `record`, an entry, from the record panel). */
  async openContents(record = null) {
    try {
      if (!record) {
        if (!this.caret) return;
        record = this.caret.doc ?? (await core.documentsOf(this.session).get(this.caret.entry.documentId));
        if (!record) { this.status.set('that document is no longer stored'); return; }
      }
      this.overlays.open(new ContentsList(this, record));
    } catch (e) {
      this.status.set(`could not open the contents: ${e?.message ?? e}`, { tone: 'error' });
    }
  }

  // ---- keys (§4) -------------------------------------------------------------------------------------------------------------------------

  onKey(e) {
    if (this.overlays.top) return this.overlays.onKey(e);
    if (e.target === this.jumpInput) return false;
    if (e.target === this.splitter && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return true;   // the splitter's own (see #listen)
    // TAB moves between the Contents pane and the text, as TAB moves between panels everywhere (SHIFT+TAB the same back, with two panes); the
    // text walks its links with F6 instead.
    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey && this.#switchPane()) return true;
    if (this.contents.hasFocus()) {
      const plainKey = isPlainKey(e);
      if (plainKey && e.key === 't') { this.toggleContents(); return true; }
      if (plainKey && e.key === '[') { this.resizeContents(-CONTENTS_STEP); return true; }
      if (plainKey && e.key === ']') { this.resizeContents(CONTENTS_STEP); return true; }
      if (plainKey && e.key === 'Escape') {
        if (this.narrow) this.#closeContentsOverlay(); else this.pane.focus({ preventScroll: true });
        return true;
      }
      return this.contents.onKey(e);
    }
    this.#hideTip();
    this.#clearStatusLink();
    const key = e.key;
    if (key !== 'Tab' && key !== 'F6' && key !== 'Enter' && key !== 'Shift' && key !== 'Control' && key !== 'Alt' && key !== 'Meta') this.#clearSpanFocus();
    if (this.noteOpen) {
      if (key === 'Escape' && isPlainKey(e) && !e.shiftKey) { this.#unwindNote(); return true; }
      if (isPlainKey(e) && !e.shiftKey && this.#noteKey(e)) return true;
    }
    const plain = isPlainKey(e) && !e.shiftKey;
    const shiftOnly = e.shiftKey && isPlainKey(e);
    const altOnly = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    const ctrlOnly = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;

    // QUERY MODE's walk over the matches and hits (§3.10); declined outside it, so the keys mean nothing here rather than something surprising.
    if (ctrlOnly && (key === 'ArrowRight' || key === 'ArrowLeft')) {
      if (!this.query) return false;
      this.stepHits(key === 'ArrowRight' ? +1 : -1);
      return true;
    }

    // F6 walks the activatable spans on the screen (§6.4); TAB is the panes' (above), and with the pane hidden it is left to the browser's own focus order.
    if (key === 'F6' && !e.altKey && !e.ctrlKey && !e.metaKey) { this.#cycleSpan(e.shiftKey ? -1 : +1); return true; }
    if (key === 'Tab') return false;
    if (key === 'Enter' && plain) {
      if (this.spanFocus) { const span = this.spanFocus; this.follow(span, this.#rowOfElement(span)); return true; }
      if (this.caret) this.enter(this.caret);
      return true;
    }
    if (altOnly && key === 'ArrowUp') { this.levelOut(); return true; }
    if (altOnly && key === 'ArrowDown') { this.levelIn(); return true; }
    if (ctrlOnly && key === 'Home') { this.goStart(); return true; }
    if (ctrlOnly && key === 'End') { this.goEnd(); return true; }
    if (shiftOnly) {
      switch (key) {
        case 'ArrowDown': this.#extendSelection('forward', 'line'); return true;
        case 'ArrowUp': this.#extendSelection('backward', 'line'); return true;
        case 'ArrowRight': this.#extendSelection('forward', 'character'); return true;
        case 'ArrowLeft': this.#extendSelection('backward', 'character'); return true;
        case 'End': this.#extendSelection('forward', 'lineboundary'); return true;
        case 'Home': this.#extendSelection('backward', 'lineboundary'); return true;
        case ' ': this.#collapseSelection(); this.scrollText(-this.#pageStep()); return true;
        case 'G': this.goEnd(); return true;
        case 'T': this.openContents(); return true;
        case 'F': this.#followOnly(); return true;
        default: return false;
      }
    }
    if (!plain) return false;
    switch (key) {
      case 'ArrowDown': this.#collapseSelection(); this.moveCaret(+1); return true;
      case 'ArrowUp': this.#collapseSelection(); this.moveCaret(-1); return true;
      case 'PageDown': case ' ': this.#collapseSelection(); this.scrollText(this.#pageStep()); return true;
      case 'PageUp': this.#collapseSelection(); this.scrollText(-this.#pageStep()); return true;
      case 'ArrowRight': this.slideBy(+1); return true;
      case 'ArrowLeft': this.slideBy(-1); return true;
      case 'Home': this.#home(); return true;
      case 'End': this.#end(); return true;
      case 'g': this.goStart(); return true;
      case 'G': this.goEnd(); return true;
      case 't': this.toggleContents(); return true;
      case 'T': this.openContents(); return true;
      case 'f': case 'F': this.#followOnly(); return true;
      case 'Escape':
        if (this.narrow && this.contentsOpen) { this.#closeContentsOverlay(); return true; }
        if (this.outlineLevel > 0) { this.expandAtCaret(); return true; }
        if (this.query) { this.endQueryMode(); return true; }
        return false;   // declined: the shell's
      default: return false;
    }
  }

  // ---- query mode (§3.10) ------------------------------------------------------------------------------------------------------------------

  // The search this view carries, put on or taken off: every drawn piece and the note marked afresh. Nothing moves; no entry is pushed.
  #setQuery(query) {
    const plain = core.plainQuery(query);
    if (core.sameQuery(plain, this.query)) return false;
    this.pendingHitSteps = 0;
    this.ctx.latest('documents-hits');   // a step still reading is abandoned
    this.#clearCurrentMatch();
    this.lastHit = null;
    const stemSignal = this.ctx.latest('documents-stems');   // a stemmed query's forms still reading are for the query being left
    if (plain) {
      const { terms } = core.queryTermsOf(this.session, plain);
      this.query = { ...plain, terms, steps: new core.HitSteps(this.session, plain) };
    } else this.query = null;
    this.#remark();
    this.root.dataset.query = this.query ? 'on' : 'off';
    // A stemmed query (2026-11-02) marks its words as written at once, then — once the query has been read with its stemming — every form each
    // bare word matched, so what is marked is what matched. The stepping reads the same answer, so this costs no second evaluation.
    if (this.query?.stemming) {
      const query = this.query;
      this.root.dataset.stems = 'pending';
      query.steps.stems({ signal: stemSignal }).then((stems) => {
        if (stemSignal.aborted || query !== this.query) return;
        query.terms = core.queryTermsOf(this.session, query, stems).terms;
        this.#remark();
        this.root.dataset.stems = 'done';
      }, (e) => {
        if (stemSignal.aborted || core.isAbortError(e) || query !== this.query) return;
        this.root.dataset.stems = 'done';
        this.status.set(`the forms of its words could not be read: ${e?.message ?? e}`);
      });
    } else delete this.root.dataset.stems;
    return true;
  }

  // Every drawn piece and the open note marked afresh by the query's terms (none: unmarked).
  #remark() {
    this.#clearCurrentMatch();
    for (const row of this.rows) { unmarkElement(row.el); this.#markRow(row); }
    if (this.noteOpen) { unmarkElement(this.noteBody); this.#markNote(); }
  }

  /** ESC's step that ends query mode: the marks go, CTRL+← / → are declined again, the reading stays; the entry is rewritten without it. */
  endQueryMode() {
    if (!this.#setQuery(null)) return;
    this.status.set('query marks off — ESC again returns to the search');
    this.#changed();
  }

  #markRow(row) {
    const terms = this.query?.terms;
    row.matches = terms?.length ? markElement(row.el, terms, { skip: MARK_SKIP, max: MAX_PIECE_MARKS }) : [];
  }

  #markNote() {
    const terms = this.query?.terms;
    if (terms?.length) markElement(this.noteBody, terms, { max: MAX_PIECE_MARKS });
  }

  #clearCurrentMatch() {
    if (this.matchAt) for (const m of this.flow.querySelectorAll('mark.cf-kw.is-current')) m.classList.remove('is-current');
    this.matchAt = null;
  }

  // The caret piece's match `index` becomes current, brought into the pane when it is not in it (a third of the way down, its context above it).
  #setCurrentMatch(row, index) {
    this.#clearCurrentMatch();
    const marks = row?.matches?.[index];
    if (!marks?.length) return;
    for (const m of marks) m.classList.add('is-current');
    this.matchAt = { rowId: row.id, index };
    const v = this.#view();
    const r = marks[0].getBoundingClientRect();
    if (r.top < v.top || r.bottom > v.bottom) this.#scrollBy(r.top - v.top - Math.floor(v.h / 3));
    this.#anchorCaret();
    this.#noteCaretTop();
    this.#kick();
  }

  /**
   * CTRL+→ (+1) / CTRL+← (−1) in query mode. Never awaits: a step within the caret piece happens now; one that must leave it is queued for the one
   * worker (#hitDrain), and steps pressed while it reads are added to the queue (at most MAX_HIT_STEPS).
   */
  stepHits(dir) {
    if (!this.query) return false;
    if (this.hitStepping || this.pendingHitSteps !== 0) {
      this.pendingHitSteps = clamp(this.pendingHitSteps + dir, -MAX_HIT_STEPS, MAX_HIT_STEPS);
      if (!this.hitStepping) this.#hitDrain();
      return true;
    }
    if (this.#stepWithin(dir)) return true;
    this.pendingHitSteps = dir;
    this.#hitDrain();
    return true;
  }

  // The next / previous match inside the caret piece, if there is one; with none current the caret stands at the piece's start.
  #stepWithin(dir) {
    const caret = this.caret;
    if (!caret) return false;
    const matches = caret.matches ?? [];
    const at = this.matchAt?.rowId === caret.id ? this.matchAt.index : -1;
    const next = at < 0 ? (dir > 0 ? 0 : -1) : at + dir;
    if (next < 0 || next >= matches.length) return false;
    this.#setCurrentMatch(caret, next);
    return true;
  }

  async #hitDrain() {
    if (this.hitStepping) return;
    this.hitStepping = true;
    const signal = this.ctx.latest('documents-hits');
    try {
      for (let pass = 0; pass < MAX_HIT_STEPS && this.pendingHitSteps !== 0 && !signal.aborted; ++pass) {
        const dir = Math.sign(this.pendingHitSteps);
        this.pendingHitSteps -= dir;
        if (this.#stepWithin(dir)) continue;
        if (!(await this.#crossToHit(dir, signal))) { this.pendingHitSteps = 0; break; }
      }
    } catch (e) {
      this.pendingHitSteps = 0;
      if (!core.isAbortError(e) && !signal.aborted) this.status.set(`could not step to the next hit: ${e?.message ?? e}`, { tone: 'error' });
    } finally {
      this.hitStepping = false;
      // Steps pressed during the last pass are drained by a fresh worker (each pass is one step, and at most MAX_HIT_STEPS are ever queued).
      if (this.pendingHitSteps !== 0 && !signal.aborted) requestAnimationFrame(() => this.#hitDrain());
    }
  }

  // The next (previous) hit piece in reading order after the one the caret is on, landed on at its first (last) match. Not a jump: no entry. A
  // hit already in the window takes the caret where it is; any other is loaded Middle (and a collapsed outline opens up: a body hit is not one of
  // its rows). A hidden hit that settles onto the piece the step left is stepped past (lastHit says where the walk is, the caret where it shows).
  async #crossToHit(dir, signal) {
    const query = this.query;
    for (let attempt = 0; attempt < MAX_SAME_LANDINGS; ++attempt) {
      const caret = this.caret;
      if (!query || !caret || query !== this.query) return false;
      const from = this.lastHit?.rowId === caret.id ? this.lastHit.hitId : caret.id;
      const found = await query.steps.find(from, dir, { signal });
      if (signal.aborted || query !== this.query) return false;
      if (found === null) {
        this.status.set(query.steps.size === 0 ? 'this search has no hits to step through' : dir > 0 ? 'this is the last hit — CTRL+← goes back through them' : 'this is the first hit — CTRL+→ goes on through them');
        return false;
      }
      const { id, index } = found;
      const row = this.outlineLevel === 0 && !this.building ? this.#rowOf(id) : null;
      if (row) {
        this.#setCaret(row);
        const v = this.#view();
        const r = this.#rect(row);
        if (r.top < v.top || r.top > v.bottom - this.#lineHeight()) this.#place(row, 'middle');
        this.#anchorCaret();
        this.#noteCaretTop();
      } else {
        this.stepLoad = true;
        let loading;
        try { loading = this.load(id, { placement: 'middle', outlineLevel: 0, arrival: null, noteOnPopup: true }); } finally { this.stepLoad = false; }
        if ((await loading) !== true || signal.aborted || query !== this.query) return false;
      }
      const landed = this.caret;
      if (!landed) return false;
      this.lastHit = { hitId: id, rowId: landed.id };
      if (landed.id === caret.id) continue;
      const n = landed.matches?.length ?? 0;
      if (n > 0) this.#setCurrentMatch(landed, dir > 0 ? 0 : n - 1); else this.#clearCurrentMatch();
      this.status.set(`hit ${fmt(index + 1)} of ${fmt(query.steps.size)}`);
      this.#changed();
      return true;
    }
    return false;
  }

  // A page keeps one line of overlap, so the reader never loses the line they were on.
  #pageStep() { return Math.max(1, this.#view().h - this.#lineHeight()); }

  #home() {
    // HOME un-slides first: a reader who has slid a wide table right means the left edge before anything else.
    if (this.slide > 0) { this.slide = 0; this.#applySlide(); this.status.clear(); return; }
    if (!this.caret) return;
    const v = this.#view();
    const b = this.#box(this.caret);
    if (b.top < v.top) { this.#scrollBy(b.top - v.top); this.caretY = 0; }
  }

  #end() {
    if (!this.caret) return;
    const v = this.#view();
    const b = this.#box(this.caret);
    if (b.bottom > v.bottom) this.#scrollBy(b.bottom - v.bottom);
    this.#anchorCaret();
  }

  #followOnly() {
    const caret = this.caret;
    if (!caret) return;
    const spans = spansOf(caret.el);
    if (spans.length === 0) { this.status.set('nothing on this line points anywhere'); return; }
    if (spans.length > 1) { this.status.set(`${spans.length} links on this line — click the one to follow`); return; }
    this.follow(spans[0], caret);
  }

  /** What tests and tools may ask of the view (documented in README.md). */
  state() {
    return {
      caretId: this.caret?.id ?? null,
      topId: this.place()?.topId ?? null,
      outlineLevel: this.outlineLevel,
      rows: this.rows.length,
      firstId: this.rows[0]?.id ?? null,
      lastId: this.rows[this.rows.length - 1]?.id ?? null,
      position: this.positionAt,
      atStart: this.atStart,
      atEnd: this.atEnd,
      slide: this.slide,
      caretY: this.caretY,
      caretTop: this.caretTop,
      // The entries behind (ahead of) this one that are the reading view's, unbroken: how far Back (Forward) stays here.
      historyBack: this.ctx.history?.depth ?? 0,
      historyForward: this.ctx.history?.forwardDepth ?? 0,
      noteOpen: this.noteOpen,
      overlays: this.overlays.depth,
      // Query mode (§3.10): the query it carries, the caret piece's matches, and the current one.
      query: this.query ? this.query.text : null,
      matches: this.caret?.matches?.length ?? 0,
      currentMatch: this.matchAt && this.caret && this.matchAt.rowId === this.caret.id ? this.matchAt.index : -1,
      pictures: this.pictureLoader.stats(),
    };
  }
}

// ---- helpers ---------------------------------------------------------------------------------------------------------------------------

// Where a selection's focus is on screen: a collapsed range often has no rect of its own, so measure the character beside it.
function focusRect(node, offset) {
  const d = globalThis.document;
  if (node?.nodeType === Node.TEXT_NODE) {
    const range = d.createRange();
    const len = node.length;
    if (len === 0) return node.parentElement.getBoundingClientRect();
    if (offset < len) { range.setStart(node, offset); range.setEnd(node, offset + 1); } else { range.setStart(node, len - 1); range.setEnd(node, len); }
    const rects = range.getClientRects();
    return rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  }
  const el = node?.nodeType === Node.ELEMENT_NODE ? (node.childNodes[offset] ?? node) : node?.parentElement;
  return (el?.nodeType === Node.ELEMENT_NODE ? el : el?.parentElement ?? d.body).getBoundingClientRect();
}

function labelOf(entry) {
  return entries.nameOf(entry) ?? (entries.leafPath(entry) || 'that place');
}

function firstWords(text, max = 60) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max).trimEnd() + '…' : s;
}


const svg = (body) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS = {
  back: svg('<path d="M10 3 5 8l5 5"/>'),
  forward: svg('<path d="m6 3 5 5-5 5"/>'),
  start: svg('<path d="M3 3v10M12 3 7 8l5 5"/>'),
  end: svg('<path d="M13 3v10M4 3l5 5-5 5"/>'),
  out: svg('<path d="M8 13V4M4 7l4-4 4 4"/><path d="M3 14h10" opacity=".5"/>'),
  in: svg('<path d="M8 3v9M4 9l4 4 4-4"/><path d="M3 2h10" opacity=".5"/>'),
  contents: svg('<path d="M3 4h10M5 8h8M5 12h8"/><circle cx="3" cy="8" r=".6" fill="currentColor"/><circle cx="3" cy="12" r=".6" fill="currentColor"/>'),
};

// The reader's choice of the Contents pane's width and visibility, kept in this browser's own storage (Web decision 24): never in the store, so a
// read-only store or a frozen copy keeps it too. Storage that cannot be read or written (a private window, blocked site data) is the defaults.
function readContentsPrefs() {
  const defaults = { widthPercent: DEFAULT_CONTENTS_PERCENT, shown: true };
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(CONTENTS_PREFS_KEY) ?? 'null');
    if (!parsed || typeof parsed !== 'object') return defaults;
    const width = Number(parsed.widthPercent);
    return {
      widthPercent: Number.isFinite(width) ? clamp(Math.round(width), MIN_CONTENTS_PERCENT, MAX_CONTENTS_PERCENT) : DEFAULT_CONTENTS_PERCENT,
      shown: parsed.shown !== false,
    };
  } catch { return defaults; }
}

function writeContentsPrefs(prefs) {
  try { globalThis.localStorage?.setItem(CONTENTS_PREFS_KEY, JSON.stringify({ widthPercent: prefs.widthPercent, shown: prefs.shown })); }
  catch { /* a preference that cannot be kept is not worth an error */ }
}
