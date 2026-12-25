/**
 * <pitch>The layers the reading view pushes over itself: the record panel, the Contents list and the file content viewer (the comments below).</pitch>
 * <pledge>
 * Each layer is a context of the browser's history and unwinds as the shell's Back does (below). The FILE VIEWER shows a file's contents from where
 * the session has them (session.openContent: its copy in the store, a split document's recomposition, the corpus) as text or a hex dump, read in
 * bounded steps; a file whose copy is a video or a sound (its file-table type `video/*` / `audio/*`) is PLAYED in a `<video>` / `<audio>` over the
 * URL the shell gives for it (ctx.pictures.fileSource), which seeks, never read whole; one that cannot be shown says why.
 * </pledge>
 * <plan>Every read is the layer's own AbortController's; disposing a layer aborts it, pauses its media and revokes any object URL it made.</plan>
 */
// The layers the reading view pushes over itself (the model's pushed views): the RECORD PANEL (Views/RecordView.cs), the CONTENTS list
// (Views/TocView.cs) and the FILE CONTENT VIEWER (Views/FileContentView.cs). They stack — Contents → record → file — and ESC or Back closes
// the top one; the reading place underneath is never touched («Coming back from a screen pushed over this one… leaves the reader where they
// were»). BEHAVIOR.Common §9 gives the shell these; the shell has not built them, so the reading view carries its own (README.md).
// Each layer is a context of its own — an entry of the browser's history (`record=<id>`, `contents=<id>`, `file=<id>` in the hash) — so
// opening one pushes (hooks.onPush, before it opens), and ESC / BACKSPACE / ALT+← / the × unwind it (hooks.onUnwind: a Back when the entry
// behind is the reading without it). Forward reopens it.

import * as core from '../../core/index.js';

const { entries } = core;
const fmt = (n) => Number(n).toLocaleString('en-US');

/** The first bytes the file viewer reads, then the size of each further read (FileContentView). */
export const FIRST_READ = 2 * 1024 * 1024;
export const NEXT_READ = 512 * 1024;
const MORE_LINE = '— more below — PgDn streams the rest —';

export class OverlayStack {
  /** @param {{ onPush?: () => void, onChange?: () => void, onUnwind?: () => void }} [hooks] */
  constructor(host, onEmpty, hooks = {}) {
    this.host = host;
    this.stack = [];
    this.onEmpty = onEmpty;
    this.hooks = hooks;
  }

  get top() { return this.stack[this.stack.length - 1] ?? null; }
  get depth() { return this.stack.length; }

  /** Opens a layer over the others. `remember: false` — a restore putting an entry's layer back — pushes no entry. */
  open(layer, { remember = true } = {}) {
    if (remember) this.hooks.onPush?.();
    this.top?.element.classList.add('is-covered');
    this.stack.push(layer);
    this.host.append(layer.element);
    layer.opened?.();
    layer.focus();
    this.hooks.onChange?.();
  }

  close() {
    const layer = this.stack.pop();
    if (!layer) return false;
    layer.dispose?.();
    layer.element.remove();
    const below = this.top;
    if (below) { below.element.classList.remove('is-covered'); below.focus(); } else this.onEmpty?.();
    this.hooks.onChange?.();
    return true;
  }

  /** The reader closing the top layer (ESC, Back, the ×): one step of history when the view keeps one, else a plain close. */
  unwind() {
    if (!this.top) return false;
    if (this.hooks.onUnwind) this.hooks.onUnwind(); else this.close();
    return true;
  }

  closeAll() { while (this.close()) { /* bounded by the stack */ } }

  onKey(e) {
    const layer = this.top;
    if (!layer) return false;
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
    // ESC and Back close the top layer before they mean anything else (Common §9).
    if ((e.key === 'Escape' && plain) || (e.key === 'Backspace' && plain && !isEditable(e.target)) || (e.key === 'ArrowLeft' && e.altKey && !e.ctrlKey && !e.metaKey)) {
      this.unwind();
      return true;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) {
      // Chords are not the layer's (tab switching is the shell's before this); the reading keys must not act under a modal layer.
      return e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End';
    }
    layer.onKey?.(e);
    return true;   // a modal layer owns the keyboard
  }
}

function isEditable(el) { return !!el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'); }

function layerShell(kind, title) {
  const d = globalThis.document;
  const element = d.createElement('div');
  element.className = `documents-layer documents-layer-${kind}`;
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-modal', 'true');
  const box = d.createElement('div');
  box.className = 'documents-layer-box cf-overlay';
  const head = d.createElement('div');
  head.className = 'documents-layer-title';
  const titleEl = d.createElement('span');
  titleEl.textContent = title;
  const close = d.createElement('button');
  close.type = 'button';
  close.className = 'documents-layer-close';
  close.setAttribute('aria-label', 'Close (Esc)');
  close.title = 'Close (Esc)';
  close.textContent = '×';
  head.append(titleEl, close);
  element.setAttribute('aria-label', title);
  const body = d.createElement('div');
  body.className = 'documents-layer-body';
  const foot = d.createElement('div');
  foot.className = 'documents-layer-foot cf-mono';
  box.append(head, body, foot);
  element.append(box);
  return { element, box, head, titleEl, close, body, foot };
}

// ---- the pager (Common §7.4) ----------------------------------------------------------------------------------------------------------

function pagerKey(pager, e) {
  const line = parseFloat(getComputedStyle(pager).lineHeight) || 18;
  const page = Math.max(line, pager.clientHeight - line);
  switch (e.key) {
    case 'ArrowDown': pager.scrollTop += line; return true;
    case 'ArrowUp': pager.scrollTop -= line; return true;
    case 'PageDown': case ' ': pager.scrollTop += page; return true;
    case 'PageUp': pager.scrollTop -= page; return true;
    case 'Home': pager.scrollTop = 0; return true;
    case 'End': pager.scrollTop = pager.scrollHeight; return true;
    default: return false;
  }
}

/** B / KB / MB / GB / TB in 1024 steps: bytes whole, the rest one decimal (the model's size format). */
export function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0, u = 0;
  while (value >= 1024 && u < units.length - 1) { value /= 1024; ++u; }
  return u === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[u]}`;
}

function formatUtc(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

const label = (name) => `${name.padEnd(10, ' ')}: `;

// ---- the record panel (Common §9.1) ---------------------------------------------------------------------------------------------------

/**
 * The title leaf of a record: a piece's `[tumbler]`; a file's label — a document's name, read once (until then empty), a raw file's path
 * (core.fileLabelOf) — written into the layer's title when it lands.
 */
function leafOf(record) { return entries.isFile(record) ? '' : entries.leafPath(record); }

function titleWithLeaf(view, parts, prefix, record) {
  const set = (leaf) => { parts.titleEl.textContent = `${prefix}${leaf}`; parts.element.setAttribute('aria-label', parts.titleEl.textContent); };
  if (!entries.isFile(record)) return;
  const known = core.documentNamesOf(view.session).peek(record.id);
  if (known !== null) { set(known); return; }
  core.fileLabelOf(view.session, record).then(set, () => {});
}

// The fence-bag keys the record panel names on lines of their own; the bag's other keys follow, verbatim.
const NAMED_KEYS = new Set(['ref', 'toc', 'hidden', 'popup']);

export class RecordPanel {
  /** @param {object} record  a session entry (a piece or a file) */
  constructor(view, record) {
    this.view = view;
    this.record = record;
    this.kind = 'record';
    const parts = layerShell('record', `Record: ${leafOf(record)}`);
    Object.assign(this, parts);
    titleWithLeaf(view, parts, 'Record: ', record);
    this.close.addEventListener('click', () => view.overlays.unwind());
    this.pager = globalThis.document.createElement('pre');
    this.pager.className = 'documents-pager is-wrapped';
    this.pager.tabIndex = 0;
    this.body.append(this.pager);
    this.foot.textContent = 'w wrap · t contents · o view · Esc close';
    this.wrap = true;
    const isFile = entries.isFile(record);
    this.section = isFile ? null : '(resolving…)';
    const documents = core.documentsOf(view.session);
    this.file = isFile ? record : documents.peek(record.documentId);
    this.#render();
    if (!isFile) {
      new core.BreadcrumbCache(view.session).forPiece(record).then((s) => { this.section = s; this.#render(); }, () => { this.section = ''; this.#render(); });
      if (!this.file) documents.get(record.documentId).then((f) => { this.file = f; this.#render(); }, () => {});
    }
  }

  #render() {
    const r = this.record;
    const lines = [];
    if (entries.isFile(r)) {
      const title = entries.titleOf(r);
      lines.push(label('Path') + entries.pathOf(r), label('Type') + (r.schemaType ?? 'Markdown'), label('Name') + entries.fileNameOf(r),
        label('Extension') + (r.extension ?? ''), label('Folder') + 'no', label('Size') + formatSize(r.size), label('Modified') + formatUtc(r.lastModifiedUtc),
        label('Level') + 'whole document (press t for its contents)');
      if (title) lines.push('', 'Preview:', title);
      lines.push('', 'Fields:');
      const fields = [];
      flatten(r.json ?? {}, '', fields);
      if (fields.length === 0) lines.push('  (none)');
      for (const [k, v] of fields) lines.push(`  ${k} = ${v}`);
    } else {
      const file = this.file;
      const text = entries.plainText(r);
      lines.push(label('Path') + entries.displayPath(file, r), label('Type') + (r.schemaType ?? file?.schemaType ?? 'Markdown'), label('Name') + entries.leafPath(r),
        label('Extension'), label('Folder') + 'no', label('Size') + formatSize(new TextEncoder().encode(r.text ?? '').length),
        label('Modified') + formatUtc(file?.lastModifiedUtc));
      if (this.section) lines.push(label('Section') + this.section);
      lines.push(label('Level') + (entries.isHeading(r) ? `heading ${r.level}` : 'body text'));
      if (text) lines.push('', 'Preview:', text);
      lines.push('', 'Fields:');
      const fields = [];
      if (r.reference !== null && r.reference !== undefined) fields.push(['ref', r.reference]);
      if (r.toc !== null && r.toc !== undefined) fields.push(['toc', r.toc]);
      // Explicit only (Entry.hiddenExplicit): a popup body is hidden by implication, which the `popup = true` line says.
      if (r.hiddenExplicit ?? (r.hidden && !r.popup)) fields.push(['hidden', 'true']);
      if (r.popup) fields.push(['popup', 'true']);
      const bag = {};
      for (const [k, v] of Object.entries(r.json ?? {})) if (!NAMED_KEYS.has(k)) bag[k] = v;
      flatten(bag, '', fields);
      if (fields.length === 0) lines.push('  (none)');
      for (const [k, v] of fields) lines.push(`  ${k} = ${v}`);
    }
    this.pager.textContent = lines.join('\n');
  }

  focus() { this.pager.focus({ preventScroll: true }); }

  onKey(e) {
    if (pagerKey(this.pager, e)) return;
    if (e.key === 'w' || e.key === 'W') {
      this.wrap = !this.wrap;
      this.pager.classList.toggle('is-wrapped', this.wrap);
      this.view.status.set(this.wrap ? 'word wrap on' : 'word wrap off');
    } else if (e.key === 't' || e.key === 'T') {
      this.view.overlays.open(new ContentsList(this.view, this.record));
    } else if (e.key === 'o' || e.key === 'O') {
      this.view.overlays.open(new FileViewer(this.view, this.record));
    }
  }
}

function flatten(value, prefix, out) {
  if (out.length > 4096) return;
  if (Array.isArray(value)) { for (const v of value) flatten(v, prefix, out); return; }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
    return;
  }
  out.push([prefix, String(value)]);
}

// ---- Contents (Documents §9, the model's TocView) --------------------------------------------------------------------------------------

const ROW_PX = 24;
const PAGE = 200;

export class ContentsList {
  /**
   * @param {object} record  a session entry: a FILE (its document's contents) or a HEADING (what its section contains); a body piece
   *   contains nothing
   */
  constructor(view, record) {
    this.view = view;
    this.session = view.session;
    this.record = record;
    this.kind = 'contents';
    this.all = false;
    const parts = layerShell('contents', `Contents: ${leafOf(record)}`);
    Object.assign(this, parts);
    titleWithLeaf(view, parts, 'Contents: ', record);
    this.close.addEventListener('click', () => view.overlays.unwind());
    const d = globalThis.document;
    this.list = d.createElement('div');
    this.list.className = 'documents-toc';
    this.list.tabIndex = 0;
    this.list.setAttribute('role', 'listbox');
    this.spacer = d.createElement('div');
    this.spacer.className = 'documents-toc-spacer';
    this.itemsEl = d.createElement('div');
    this.itemsEl.className = 'documents-toc-items';
    this.message = d.createElement('div');
    this.message.className = 'documents-toc-message cf-muted';
    this.list.append(this.spacer, this.itemsEl, this.message);
    this.body.append(this.list);
    this.foot.textContent = 'a all pieces / headings · Enter record · Esc close';
    this.list.addEventListener('scroll', () => { this.#draw(); this.#maybeMore(); });
    this.list.addEventListener('click', (e) => { const i = this.#itemAt(e); if (i >= 0) this.#select(i); });
    this.list.addEventListener('dblclick', (e) => { const i = this.#itemAt(e); if (i >= 0) { this.#select(i); this.#activate(); } });
    // What the list covers, in READING ORDER (never an id range): a document — its places until the walk leaves it — or a section — the
    // places after its heading until the next heading at the same or a larger level, or the document's end.
    this.documentId = entries.isFile(record) ? record.id : record.documentId;
    this.sectionLevel = entries.isHeading(record) ? record.level : null;
    this.empty = !entries.isFile(record) && !entries.isHeading(record);
    this.#reset();
  }

  // Whether a place (its outline row or entry) is past the end of what this list covers.
  #beyond(documentId, level) {
    if (documentId !== this.documentId) return true;
    return this.sectionLevel !== null && level > 0 && level >= this.sectionLevel;   // levels count up from the bottom
  }

  async #reset() {
    this.controller?.abort();
    this.controller = new AbortController();
    this.items = [];
    this.selected = -1;
    this.done = this.empty;
    this.loading = false;
    this.walker = null;
    this.next = undefined;
    this.spacer.style.height = '0px';
    this.itemsEl.replaceChildren();
    this.#message(this.all ? 'reading pieces…' : 'reading contents…');
    try {
      const signal = this.controller.signal;
      if (!this.empty) {
        // The first place covered: the document's first place, or the heading itself (which a section does not list).
        if (entries.isFile(this.record)) {
          const first = await this.session.seek({ documentId: this.record.id }, { signal });
          this.start = first ? { id: first.id, inclusive: true } : null;
        } else {
          this.start = { id: this.record.id, inclusive: false };
        }
        if (!this.start) this.done = true;
      }
      await this.#more();
    } catch (e) {
      if (!core.isAbortError(e)) this.#message(`could not read the contents: ${e?.message ?? e}`);
    }
  }

  #message(text) { this.message.textContent = text ?? ''; this.message.hidden = !text; }

  // One page more of rows: headings from the session's outline, or every piece from the reading-order walk (a document may hold 100,000).
  async #more() {
    if (this.done || this.loading) return;
    this.loading = true;
    const signal = this.controller.signal;
    try {
      const added = [];
      if (this.all) {
        this.walker ??= core.walk(this.session, this.start.id, +1, { signal, inclusive: this.start.inclusive, batch: 256 });
        for (let scanned = 0; added.length < PAGE && scanned < PAGE * 20; ++scanned) {
          const { value, done } = await this.walker.next();
          if (done || !value.entry) { this.done = true; break; }
          const e = value.entry;
          if (this.#beyond(e.documentId, entries.levelOf(e))) { this.done = true; break; }
          if (!entries.isHidden(e)) added.push({ id: e.id, level: entries.levelOf(e), depth: entries.depthOf(e), label: entries.contentsText(e) });
        }
      } else {
        const first = this.next === undefined;
        const page = await this.session.outline({ from: first ? this.start.id : this.next, max: PAGE, signal });
        for (const row of page.entries) {
          if (first && !this.start.inclusive && row.id === this.start.id) continue;   // a section lists what it contains, not itself
          if (this.#beyond(row.documentId, row.level)) { this.done = true; break; }
          if (!row.hidden) added.push({ id: row.id, level: row.level, depth: row.depth, label: entries.outlineLabel(row) });
        }
        this.next = page.next;
        if (page.next === null || page.next === undefined) this.done = true;
      }
      if (signal.aborted) return;
      this.items.push(...added);
      if (this.items.length === 0 && this.done) {
        this.#message(this.all ? '(no pieces — this file was not split into a document)' : '(no headings — this document has no table of contents)');
      } else this.#message('');
      if (this.selected < 0 && this.items.length) this.selected = 0;
      this.spacer.style.height = `${this.items.length * ROW_PX}px`;
      this.#draw();
    } finally {
      this.loading = false;
    }
    if (!this.done && this.list.scrollTop + this.list.clientHeight * 3 > this.items.length * ROW_PX) this.#more();
  }

  #maybeMore() {
    if (!this.done && !this.loading && this.list.scrollTop + this.list.clientHeight * 2 > this.items.length * ROW_PX) this.#more().catch(() => {});
  }

  // Virtualized: only the rows in view plus an overscan are in the DOM.
  #draw() {
    const top = this.list.scrollTop, h = this.list.clientHeight || 400;
    const first = Math.max(0, Math.floor(top / ROW_PX) - 20);
    const last = Math.min(this.items.length, Math.ceil((top + h) / ROW_PX) + 20);
    // Indent 2 × (d − m) where d is a row's nesting depth and m the smallest listed; body pieces sit one step under the deepest heading.
    const body = (this.session.stats?.maxLevel ?? 6) + 1;
    let m = Infinity;
    for (const it of this.items) { const l = it.level > 0 ? it.depth ?? 1 : body; if (l < m) m = l; }
    const d = globalThis.document;
    const nodes = [];
    for (let i = first; i < last; ++i) {
      const it = this.items[i];
      const row = d.createElement('div');
      row.className = 'documents-toc-row cf-row';
      row.setAttribute('role', 'option');
      row.dataset.index = String(i);
      row.dataset.id = String(it.id);
      row.style.top = `${i * ROW_PX}px`;
      const level = it.level > 0 ? it.depth ?? 1 : body;
      row.style.paddingLeft = `calc(${Math.min(32, level - m) * 2}ch + 8px)`;
      if (!(it.level > 0)) row.classList.add('is-body');
      row.textContent = it.label || '(empty)';
      if (i === this.selected) { row.classList.add('is-selected'); row.setAttribute('aria-selected', 'true'); }
      nodes.push(row);
    }
    this.itemsEl.replaceChildren(...nodes);
  }

  #itemAt(e) {
    const row = e.target.closest?.('.documents-toc-row');
    return row ? Number(row.dataset.index) : -1;
  }

  #select(i) {
    if (this.items.length === 0) return;
    this.selected = Math.max(0, Math.min(this.items.length - 1, i));
    const y = this.selected * ROW_PX;
    if (y < this.list.scrollTop) this.list.scrollTop = y;
    else if (y + ROW_PX > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = y + ROW_PX - this.list.clientHeight;
    this.#draw();
    this.#maybeMore();
  }

  async #activate() {
    const it = this.items[this.selected];
    if (!it) return;
    // ENTER on a Contents row opens the RECORD, as the model's TocView does (BEHAVIOR.Documents OQ-D1).
    const record = await this.session.record(it.id);
    if (record) this.view.overlays.open(new RecordPanel(this.view, record));
    else this.view.status.set('that piece is no longer stored');
  }

  focus() { this.list.focus({ preventScroll: true }); }
  dispose() { this.controller?.abort(); }

  onKey(e) {
    const pageRows = Math.max(1, Math.floor(this.list.clientHeight / ROW_PX));
    switch (e.key) {
      case 'ArrowDown': this.#select(this.selected + 1); return;
      case 'ArrowUp': this.#select(this.selected - 1); return;
      case 'PageDown': this.#select(this.selected + pageRows); return;
      case 'PageUp': this.#select(this.selected - pageRows); return;
      case 'Home': this.#select(0); return;
      case 'End': this.#select(this.items.length - 1); return;
      case 'Enter': this.#activate(); return;
      case 'a': case 'A': this.all = !this.all; this.#reset(); return;
      default:
    }
  }
}

// ---- the file content viewer (Common §9.2) -----------------------------------------------------------------------------------------------

export class FileViewer {
  constructor(view, record) {
    this.view = view;
    this.record = record;
    this.kind = 'file';
    const parts = layerShell('viewer', `View: ${leafOf(record)}`);
    Object.assign(this, parts);
    titleWithLeaf(view, parts, 'View: ', record);
    this.close.addEventListener('click', () => view.overlays.unwind());
    this.pager = globalThis.document.createElement('pre');
    this.pager.className = 'documents-pager is-wrapped';
    this.pager.tabIndex = 0;
    this.body.append(this.pager);
    this.foot.textContent = 'w wrap · Esc close';
    this.wrap = true;
    this.controller = new AbortController();
    this.pager.addEventListener('scroll', () => this.#maybeMore());
    if (!entries.isFile(record)) {
      const p = record;
      this.pager.textContent = `${entries.isHeading(p) ? `(document piece — heading ${p.level})` : '(document piece — body text)'}\n\n${entries.plainText(p)}`;
    } else {
      this.loaded = 0;
      this.text = '';
      this.head = '';
      this.decoder = new TextDecoder('utf-8');
      this.pager.textContent = 'reading…';
      this.#open();
    }
  }

  // The file's COPY in the store, a split document's recomposition from its pieces, or the corpus (session.openContent); none: unavailable, and no
  // request. A video or a sound the store holds a copy of is played instead (#openMedia).
  async #open() {
    try {
      if (await this.#openMedia()) return;
      const opened = await (this.view.session ?? this.view.ctx.session).openContent(this.record, { signal: this.controller.signal });
      if (this.controller.signal.aborted) { opened.reader.close(); return; }
      this.reader = opened.reader;
      this.head = opened.label ? `(${opened.label})\n\n` : '';
      this.pager.dataset.origin = opened.origin;
    } catch (e) {
      if (core.isAbortError(e)) return;
      this.pager.textContent = `(source unavailable: ${await this.#label()})\n${e?.message ?? e}`;
      return;
    }
    this.#read(FIRST_READ);
  }

  // A VIDEO or a SOUND the store holds a copy of is played, and seeks, in a <video> / <audio> over the URL the shell gives for it (the server's file
  // route, the media service worker's for a store over HTTP, or an object URL of a Blob made of a local folder's own files): the element reads only
  // the ranges it plays (Web decision: the model shows a file's bytes; a browser can play them, and DESIGN.BlobChunks.md *Media* asks that it do).
  // Anything else, or a session that cannot say what the copy is, is read as text or a hex dump as before. True when it took the file.
  async #openMedia() {
    const path = this.record?.blob;
    const source = this.view.ctx?.pictures?.fileSource;
    if (!path || typeof source !== 'function') return false;
    const signal = this.controller.signal;
    const entry = await (this.view.session ?? this.view.ctx.session).blob?.(path, { signal }).catch((e) => { if (core.isAbortError(e)) throw e; return null; });
    const kind = /^(video|audio)\//.exec(entry?.mediaType ?? '')?.[1];
    if (!kind) return false;
    const where = await source(path, signal);
    if (signal.aborted) return true;
    if (where.kind === 'none') { this.pager.textContent = `(${kind} unavailable: ${where.reason})`; return true; }
    const media = globalThis.document.createElement(kind);
    media.className = 'documents-media';
    media.controls = true;
    media.preload = 'metadata';
    if (where.kind === 'file') this.objectUrl = URL.createObjectURL(where.file);
    media.src = where.kind === 'url' ? where.url : this.objectUrl;
    media.dataset.origin = where.streamed ? 'service-worker' : where.kind;
    this.media = media;
    this.pager.hidden = true;
    this.body.append(media);
    this.foot.textContent = 'Esc close';
    return true;
  }

  // What the file is called when it cannot be read: a document's name, a raw file's path (core.fileLabelOf).
  async #label() { return core.fileLabelOf(this.view.session ?? this.view.ctx.session, this.record).catch(() => ''); }

  async #read(length) {
    if (this.reading || !this.reader) return;
    this.reading = true;
    const from = this.loaded;
    try {
      const bytes = (await this.reader.read(length)) ?? new Uint8Array(0);
      if (this.controller.signal.aborted) return;
      if (from === 0 && bytes.subarray(0, 4096).includes(0)) { this.#hex(bytes, !this.reader.done); this.reader.close(); return; }
      this.loaded = from + bytes.length;
      const more = !this.reader.done;
      this.text += this.decoder.decode(bytes, { stream: more });
      this.more = more;
      this.pager.textContent = this.head + clean(this.text) + (more ? `\n${MORE_LINE}` : '');
    } catch (e) {
      if (core.isAbortError(e)) return;
      if (this.loaded === 0) this.pager.textContent = `(source unavailable: ${await this.#label()})\n${e?.name ?? 'Error'}: ${e?.message ?? e}`;
      this.more = false;
    } finally {
      this.reading = false;
    }
  }

  #hex(bytes, truncated = false) {
    const shown = bytes.subarray(0, 64 * 1024);
    const lines = [];
    for (let i = 0; i < shown.length; i += 16) {
      const row = shown.subarray(i, i + 16);
      const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ');
      const ascii = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
      lines.push(`${i.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${ascii}`);
    }
    if (truncated || bytes.length > shown.length) lines.push(`… (binary — first ${fmt(shown.length)} bytes shown)`);
    this.wrap = false;
    this.pager.classList.remove('is-wrapped');
    this.pager.textContent = lines.join('\n');
  }

  #maybeMore() {
    if (!this.more || this.reading) return;
    if (this.pager.scrollTop + this.pager.clientHeight * 2 >= this.pager.scrollHeight) this.#read(NEXT_READ);
  }

  focus() { (this.media ?? this.pager).focus({ preventScroll: true }); }
  dispose() {
    this.controller.abort();
    this.reader?.close();
    if (this.media) { this.media.pause?.(); this.media.removeAttribute('src'); this.media.load?.(); }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
  }

  onKey(e) {
    if (pagerKey(this.pager, e)) { this.#maybeMore(); return; }
    if (e.key === 'w' || e.key === 'W') {
      this.wrap = !this.wrap;
      this.pager.classList.toggle('is-wrapped', this.wrap);
      this.view.status.set(this.wrap ? 'word wrap on' : 'word wrap off');
    }
  }
}

// Line endings CR, LF, CRLF, LFCR are one break each; other control characters except TAB show as '.'.
function clean(text) {
  return text.replace(/\r\n|\n\r|\r/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '.');
}
