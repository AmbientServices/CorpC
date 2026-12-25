/**
 * <pitch>
 * The drill view's right pane: the file content viewer (port of FileContentView, BEHAVIOR.Common §9.2) for one record, with the search's
 * matches marked and stepped through (BEHAVIOR.Search §7, agreed 2026-10-31).
 * </pitch>
 * <pledge>
 * `show(id, terms, { land })` shows the record `id` — a piece from its record, a file from its content, an id that cannot be read as unavailable —
 * with every match of `terms` marked `mark.cf-kw` (shell/marks.js, the KWIC's matcher; the piece form's header lines are not text to match), at
 * most MAX_VIEWER_MARKS. With no `land` it scrolls so the first match's line is at the top and no match is current; `land: 'first' | 'last'` makes
 * that match current instead. `step(dir)` makes the next (+1) or previous (−1) match current and scrolls it into view: false, with nothing
 * changed, when there is none that way. `w` (`toggleWrap`) wraps. Text streamed in later is marked too and the current match kept.
 * </pledge>
 * <plan>
 * A FILE is read in bounded pieces (2 MB first, 512 KB more whenever the reader scrolls within a pane of the loaded end) from its BLOB in the store,
 * or — a split document on the store — its recomposition from the pieces, or the corpus as the fallback (session.openContent), with a NUL in the
 * first 4 KB meaning binary (a hex dump of the first 64 KB, never marked). The text is one `<pre>`: the marks are its only elements beside the
 * header, which is why they are capped (the matches past the cap are neither marked nor stepped to).
 * </plan>
 */

import * as core from '../../core/index.js';
import { VIEW_FIRST_BYTES, VIEW_MORE_BYTES } from './source.js';
import { markElement } from '../../shell/marks.js';

export const MORE_BELOW = '— more below — PgDn streams the rest —';
/** The most matches the viewer marks (Web decision: one text block, not a virtual list; BEHAVIOR.Search §7). */
export const MAX_VIEWER_MARKS = 5000;
const BINARY_PROBE_BYTES = 4096;
const HEX_BYTES = 64 * 1024;

/** Line endings CR, LF, CRLF and LFCR each become one break; every other control character but TAB shows as `.`. */
export function cleanText(text) {
  return String(text ?? '')
    .replace(/\r\n|\n\r|\r|\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '.');
}

export function hexDump(bytes, limit = HEX_BYTES) {
  const n = Math.min(bytes.length, limit);
  const lines = [];
  for (let at = 0; at < n; at += 16) {
    const row = bytes.subarray(at, Math.min(n, at + 16));
    const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = [...row].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${at.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }
  return lines.join('\n');
}

export class SourceViewer {
  constructor({ doc, session, corpusUrl }) {
    this.doc = doc;
    this.session = session;
    this.corpusUrl = corpusUrl;
    this.wrap = true;
    this.controller = null;
    this.reader = null;
    this.decoder = null;
    this.raw = '';
    this.loadingMore = false;
    this.terms = [];
    this.land = null;
    this.matches = [];        // the marked matches, each the marks it is drawn as (shell/marks.js markElement)
    this.current = -1;        // the current match (CTRL+→ / CTRL+←), −1: none
    this.element = doc.createElement('div');
    this.element.className = 'search-viewer cf-mono';
    this.element.tabIndex = 0;
    this.element.setAttribute('aria-label', 'file');
    this.body = doc.createElement('pre');
    this.body.className = 'search-viewer-text';
    this.element.append(this.body);
    this.element.addEventListener('scroll', () => this.maybeMore());
    this.#applyWrap();
  }

  toggleWrap() { this.wrap = !this.wrap; this.#applyWrap(); return this.wrap; }
  #applyWrap() { this.element.classList.toggle('is-wrapped', this.wrap); }

  /**
   * Shows the record `id` (a piece, a file, or an id that cannot be read) with the matches of `terms` marked; with no `land` the first match's
   * line is brought to the top, with `land: 'first' | 'last'` that match is made current.
   */
  async show(id, terms = [], { land = null } = {}) {
    this.#stop();
    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;
    this.terms = terms ?? [];
    this.land = land === 'first' || land === 'last' ? land : null;
    this.element.classList.remove('is-unavailable');
    this.#setText('');
    this.element.dataset.id = String(id);
    try {
      const entry = id === null || id === undefined ? null : await this.session.record(id, { signal });
      if (signal.aborted) return;
      if (entry && core.entries.isPiece(entry)) {
        const level = core.entries.levelOf(entry);
        const head = level > 0 ? `(document piece — heading ${level})` : '(document piece — body text)';
        this.#setText(cleanText(core.entries.plainText(entry)), { head: `${head}\n\n`, terms: this.terms });
        return;
      }
      if (!entry || !core.entries.isFile(entry)) { this.#unavailable(UNAVAILABLE_PATH); return; }
      // What it is called if it cannot be read: a document's name, a raw file's path (core.fileLabelOf).
      const path = await core.fileLabelOf(this.session, entry, { signal });
      if (signal.aborted) return;
      this.path = path;
      // The blob, the recomposition, or the corpus (session.openContent); none of them: unavailable, with why, and no request made.
      let opened;
      try { opened = await this.session.openContent(entry, { signal }); } catch (e) {
        if (core.isAbortError(e) || signal.aborted) return;
        this.#unavailable(path, e);
        return;
      }
      if (signal.aborted) { opened.reader.close(); return; }
      const reader = opened.reader;
      this.reader = reader;
      this.head = opened.label ? `(${opened.label})\n\n` : '';
      this.element.dataset.origin = opened.origin;
      let bytes;
      try { bytes = await reader.read(VIEW_FIRST_BYTES); } catch (e) {
        if (core.isAbortError(e) || signal.aborted) return;
        this.#unavailable(path, e);
        return;
      }
      if (signal.aborted) return;
      bytes = bytes ?? new Uint8Array(0);
      if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        const more = bytes.length > HEX_BYTES || !reader.done;
        reader.close();
        this.#setText(hexDump(bytes) + (more ? `\n… (binary — first ${Math.min(bytes.length, HEX_BYTES)} bytes shown)` : ''));
        this.element.classList.add('is-binary');
        return;
      }
      this.element.classList.remove('is-binary');
      this.decoder = new TextDecoder('utf-8');
      this.raw = this.decoder.decode(bytes, { stream: !reader.done });
      this.#renderFile();
    } catch (e) {
      if (core.isAbortError(e) || signal.aborted) return;
      this.#unavailable(this.path ?? '', e);
    }
  }

  // `keep`: text streamed in under what is shown — the marks redone, the current match kept, nothing scrolled.
  #renderFile({ keep = false } = {}) {
    const more = this.reader && !this.reader.done;
    this.#setText(cleanText(this.raw) + (more ? `\n${MORE_BELOW}` : ''), { head: this.head ?? '', terms: this.terms, keep });
  }

  /** Streams the next 512 KB when the reader is within one pane of the loaded end; one read in flight. */
  async maybeMore() {
    const reader = this.reader;
    if (!reader || reader.done || this.loadingMore) return;
    const el = this.element;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - el.clientHeight) return;
    this.loadingMore = true;
    const signal = this.controller?.signal;
    try {
      const bytes = await reader.read(VIEW_MORE_BYTES);
      if (signal?.aborted || reader !== this.reader) return;
      this.raw += this.decoder.decode(bytes ?? new Uint8Array(0), { stream: !reader.done });
      const keep = el.scrollTop;
      this.#renderFile({ keep: true });
      el.scrollTop = keep;
    } catch {
      // A failed paged read stops streaming and keeps what is shown.
      reader.close();
      if (reader === this.reader) { const keep = el.scrollTop; this.#renderFile({ keep: true }); el.scrollTop = keep; }
    } finally {
      this.loadingMore = false;
    }
  }

  /** How many matches are marked, and which is current (−1: none). */
  get matchCount() { return this.matches.length; }
  get currentMatch() { return this.current; }

  /** CTRL+→ / CTRL+←: the next / previous match becomes current. False (nothing changed) when there is none that way. */
  step(dir) {
    const next = this.current + (dir > 0 ? 1 : -1);
    if (this.matches.length === 0 || next < 0 || next >= this.matches.length || (this.current < 0 && dir < 0)) return false;
    this.#setCurrent(next, { scroll: true });
    return true;
  }

  // The header (the piece form's lines, a recomposition's label) is not text to match: it is a span the marking skips. THE QUERY'S MATCH, as the
  // KWIC finds it (core.matchSpans): a phrase where its words stand in a row, a wildcard where a word fits it.
  #setText(text, { head = '', terms = [], keep = false } = {}) {
    const current = keep ? this.current : -1;
    this.body.replaceChildren();
    if (head) {
      const h = this.doc.createElement('span');
      h.className = 'search-viewer-head';
      h.textContent = head;
      this.body.append(h);
    }
    this.body.append(this.doc.createTextNode(text));
    this.matches = (terms ?? []).length > 0 ? markElement(this.body, terms, { skip: '.search-viewer-head', max: MAX_VIEWER_MARKS }) : [];
    this.current = -1;
    this.element.dataset.current = '-1';
    if (keep) { if (current >= 0 && current < this.matches.length) this.#setCurrent(current, { scroll: false }); return; }
    if (this.matches.length === 0) { this.element.scrollTop = 0; return; }
    if (this.land) { this.#setCurrent(this.land === 'last' ? this.matches.length - 1 : 0, { scroll: true, top: this.land === 'first' }); return; }
    // The first line holding a match at the top (JumpToFirstTerm).
    this.element.scrollTop = 0;
    this.#scrollTo(this.matches[0][0], 0);
  }

  #setCurrent(index, { scroll, top = false }) {
    for (const m of this.matches[this.current] ?? []) m.classList.remove('is-current');
    this.current = index;
    const marks = this.matches[index] ?? [];
    for (const m of marks) m.classList.add('is-current');
    this.element.dataset.current = String(index);
    if (!scroll || marks.length === 0) return;
    const r = marks[0].getBoundingClientRect();
    const v = this.element.getBoundingClientRect();
    if (top) { this.#scrollTo(marks[0], 0); return; }
    // Off the pane: a third of the way down, so the lines before it read as its context.
    if (r.top < v.top || r.bottom > v.bottom) this.#scrollTo(marks[0], Math.floor(this.element.clientHeight / 3));
  }

  // Scrolls so `el`'s line starts `offset` pixels below the pane's top (inside its padding).
  #scrollTo(el, offset) {
    const r = el.getBoundingClientRect();
    const v = this.element.getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(this.element).paddingTop) || 0;
    this.element.scrollTop = Math.max(0, this.element.scrollTop + (r.top - v.top) - pad - offset);
  }

  #unavailable(path, error) {
    this.element.classList.add('is-unavailable');
    const block = this.doc.createElement('div');
    block.className = 'search-viewer-unavailable';
    const line = this.doc.createElement('div');
    line.textContent = `(source unavailable: ${path})`;
    block.append(line);
    if (error) {
      const why = this.doc.createElement('div');
      why.textContent = `${error.name ?? 'Error'}: ${error.message ?? error}`;
      block.append(why);
    }
    this.body.replaceChildren(block);
  }

  #stop() {
    this.controller?.abort();
    this.controller = null;
    this.reader?.close();
    this.reader = null;
    this.raw = '';
    this.head = '';
    this.path = null;
    this.loadingMore = false;
    delete this.element.dataset.origin;
  }

  dispose() { this.#stop(); }
}

const UNAVAILABLE_PATH = '(record unavailable)';
