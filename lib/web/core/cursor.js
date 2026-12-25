// The REEL (port of DocumentReel + the position rules of DocumentCursor): the whole corpus as ONE reading order, walked in either
// direction. Reading order is the SESSION's Tumbler walk (session.next/previous/window) — never id order; nothing is held beyond one window.
//
// A POSITION is a piece a reader may rest on: never a hidden one (fdb `hidden`, or a popup body) — hidden pieces are passed through,
// exactly as the model's cursor does. next()/previous() move one position and return false at the two ends of the CORPUS, leaving the
// reel where it was; crossing a document boundary is an ordinary step, and N steps out and back return to where it started.
// A reel opened at an OUTLINE LEVEL (a stored level, counted up from the bottom) steps only through the visible headings at that level or larger — a table of contents
// the reader pages through — and every promise above holds over that smaller sequence. Forward it pages the session's outline (the Level
// index), never the body; BACKWARD it reads the outline backward (`outline({ before })`) when the session offers it (`outlineBackward`,
// the store session does), else it scans forward from a lower bound it can prove: the nearest visible qualifying ancestor of where it stands
// (through a part file's carried section), else the document's first place — so a step back costs the siblings in between, not the corpus.
// seek() is the one move that is not a step: it lands on a named piece (following a link, opening a hit). Landing on a HIDDEN piece moves
// to the nearest visible line WITHOUT LEAVING WHAT CONTAINED IT: forward first (a hidden heading is followed by what it contains), but a
// popup body settles BACKWARD first, onto the words that launch it. See DocumentCursor.SeekAsync for the incident behind each rule.
//
// Screen rows (wrapping, a tall table read a row at a time) are the reading panel's business on the web: the browser lays text out, so a
// step here is a piece and the panel scrolls within it.

import { isHidden, isPopup, isPiece, isFile, sectionIdOf } from '../../session/entries.js';
import { signalOf, throwIfAborted } from '../../session/loader.js';
import { documentsOf, walk, MAX_SCAN } from '../../session/records.js';

export { MAX_SCAN };
/** How far up a section chain the containment and ancestor tests will climb. */
export const MAX_DEPTH = 64;
/** Documents a backward outline step may cross looking for a qualifying heading. */
const MAX_DOCUMENT_HOPS = 4096;
/** Outline entries requested per page while stepping. */
const OUTLINE_PAGE = 64;

/** A position: `{ id, entry, document }` — the piece's session entry and its FILE's entry (null when the file cannot be read). */

export class Reel {
  /**
   * Opens a reel positioned on `at` (seek rules apply), or on the first position of the corpus when `at` is omitted.
   * @param {import('../../session/session.js').Session} session
   * @param {{at?: number, outlineLevel?: number, signal?: AbortSignal}} [options]
   */
  static async open(session, options = {}) {
    const reel = new Reel(session, options);
    const signal = signalOf(options);
    if (options.at !== undefined && options.at !== null) {
      if (!(await reel.seek(options.at, signal))) await reel.toStart(signal);
    } else {
      await reel.toStart(signal);
    }
    return reel;
  }

  constructor(session, { outlineLevel = 0 } = {}) {
    this.session = session;
    this.outlineLevel = outlineLevel > 0 ? outlineLevel : 0;
    this.current = null;     // a position, or null when the corpus has no position at all
  }

  get id() { return this.current?.id ?? null; }

  /** Whether an entry is somewhere the reel may rest. */
  isPosition(entry) {
    if (!entry || !isPiece(entry) || isHidden(entry)) return false;
    return this.outlineLevel === 0 || (entry.level > 0 && entry.level >= this.outlineLevel);
  }

  #qualifies(entry) { return !!entry && isPiece(entry) && entry.level > 0 && entry.level >= this.outlineLevel; }

  async position(entry, signal) {
    const document = await documentsOf(this.session).get(entry.documentId, { signal }).catch((e) => { if (signal?.aborted) throw e; return null; });
    return { id: entry.id, entry, document };
  }

  async #land(entry, signal) {
    if (!entry) return false;
    this.current = await this.position(entry, signal);
    return true;
  }

  /** Moves to the first position of the corpus; false when there is none. */
  async toStart(signal) {
    if (this.outlineLevel > 0) return this.#land((await this.#headingsFrom(null, 1, signal))[0], signal);
    const first = await this.session.first({ signal });
    if (!first) return false;
    return this.#land(await scanVisible(this.session, first.id, +1, { signal, inclusive: true }), signal);
  }

  /** Moves to the last position of the corpus; false when there is none. */
  async toEnd(signal) {
    const last = await this.session.last({ signal });
    if (!last) return false;
    if (this.outlineLevel > 0) {
      const entry = await this.session.record(last.id, { signal });
      if (this.isPosition(entry)) return this.#land(entry, signal);
      return this.#land((await this.#headingsBefore(entry, 1, true, signal))[0], signal);
    }
    return this.#land(await scanVisible(this.session, last.id, -1, { signal, inclusive: true }), signal);
  }

  /** One position forward; false (and no move) at the end of the corpus. */
  async next(signal) { return (await this.take(+1, 1, signal)).length === 1; }

  /** One position back; false (and no move) at the start of the corpus. */
  async previous(signal) { return (await this.take(-1, 1, signal)).length === 1; }

  /**
   * Up to `n` positions onward in direction `dir`, nearest first; the reel ends on the last one taken. Fewer than `n` means the corpus
   * ended that way (the reel then rests on the last position there was). One window (or one outline page) serves many steps.
   */
  async take(dir, n, signal) {
    if (!this.current) return (dir > 0 ? await this.toStart(signal) : await this.toEnd(signal)) ? [this.current] : [];
    const want = Math.max(0, n | 0);
    let entries;
    if (this.outlineLevel > 0) {
      entries = dir > 0 ? await this.#headingsFrom(this.current.id, want, signal, true) : await this.#headingsBefore(this.current.entry, want, false, signal);
    } else {
      entries = [];
      const batch = Math.min(1000, Math.max(16, want * 2));
      for await (const { entry } of walk(this.session, this.current.id, dir, { signal, batch })) {
        if (this.isPosition(entry)) { entries.push(entry); if (entries.length >= want) break; }
      }
    }
    const out = [];
    for (const e of entries) out.push(await this.position(e, signal));
    if (out.length > 0) this.current = out[out.length - 1];
    return out;
  }

  /**
   * Lands on `id` (a piece, or a FILE — which means that document's first position). A hidden landing settles per the rules at the top
   * of this file; an outline reel lands on the qualifying heading at or before the id (its nearest qualifying ancestor), else the next.
   * False, with nothing moved, when the id names nothing the walk reaches.
   */
  async seek(id, signal) {
    const session = this.session;
    let entry = await session.record(id, { signal });
    if (!entry) return false;
    if (isFile(entry)) {
      const first = await session.seek({ documentId: entry.id }, { signal });
      if (!first) return false;
      entry = await session.record(first.id, { signal });
      if (!entry) return false;
    }
    if (!isPiece(entry)) return false;
    if (this.outlineLevel > 0) {
      if (this.isPosition(entry)) return this.#land(entry, signal);
      const container = await this.#qualifyingAncestor(entry, false, signal);
      if (container && !isHidden(container)) return this.#land(container, signal);
      const before = container ? (await this.#headingsBefore(container, 1, false, signal))[0] : null;
      if (before) return this.#land(before, signal);
      return this.#land((await this.#headingsFrom(entry.id, 1, signal))[0], signal);
    }
    if (this.isPosition(entry)) return this.#land(entry, signal);
    return this.#land(await settle(session, entry, signal), signal);
  }

  /** What history needs to come back here: `{ id, outlineLevel }`. */
  get place() { return this.current ? { id: this.current.id, outlineLevel: this.outlineLevel } : null; }

  // ---- outline stepping --------------------------------------------------------------------------------------------------------------

  // Up to `n` visible qualifying headings at or after `from` (null = the corpus start) in reading order; `exclusive` drops `from` itself.
  async #headingsFrom(from, n, signal, exclusive = false) {
    const out = [];
    let cursor = from;
    let examined = 0;
    for (let pages = 0; out.length < n && examined < MAX_SCAN && pages < MAX_SCAN; ++pages) {
      const page = await this.session.outline({ from: cursor, level: this.outlineLevel, max: Math.min(10_000, Math.max(OUTLINE_PAGE, n + 1)), signal });
      const ids = [];
      for (const row of page.entries) {
        ++examined;
        if (exclusive && row.id === from) continue;
        if (row.hidden || !(row.level >= this.outlineLevel)) continue;
        ids.push(row.id);
        if (out.length + ids.length >= n) break;
      }
      if (ids.length > 0) out.push(...(await this.session.records(ids, { signal })).filter(Boolean));
      // An empty page with a `next` is a backend's scan budget running out between qualifying headings, not the corpus end.
      if (page.next === null || page.next === undefined || page.next === cursor) break;
      cursor = page.next;
    }
    return out.slice(0, n);
  }

  // Up to `n` visible qualifying headings BEFORE `anchor` (an entry), nearest first. `docEnd`: the anchor is the LAST place of its
  // document, so every heading of that document counts (the anchor itself included) — how toEnd and a step back across a document boundary
  // start. Otherwise the anchor is a qualifying heading and the scan stops on reaching it.
  async #headingsBefore(anchor, n, docEnd, signal) {
    if (this.session.outlineBackward) return this.#headingsBeforeBackward(anchor, n, docEnd, signal);
    const session = this.session;
    const out = [];
    let examined = 0;
    for (let hops = 0; anchor && out.length < n && hops < MAX_DOCUMENT_HOPS && examined < MAX_SCAN; ++hops) {
      const bound = await this.#qualifyingAncestor(anchor, true, signal);
      const from = bound ? bound.id : (await session.seek({ documentId: anchor.documentId }, { signal }))?.id;
      if (from === undefined || from === null) break;
      const found = [];   // reading order
      let cursor = from;
      let inAnchorDocument = false;   // a bound may sit in an EARLIER part: the anchor's document ends only after it has begun
      scan: for (let pages = 0; pages < MAX_SCAN; ++pages) {
        const page = await session.outline({ from: cursor, level: this.outlineLevel, max: OUTLINE_PAGE, signal });
        for (const row of page.entries) {
          ++examined;
          if (docEnd) {
            if (row.documentId === anchor.documentId) inAnchorDocument = true;
            else if (inAnchorDocument) break scan;
          } else if (row.id === anchor.id) break scan;
          if (!row.hidden && row.level >= this.outlineLevel) found.push(row.id);
        }
        if (page.next === null || page.next === undefined || page.entries.length === 0 || examined >= MAX_SCAN) break;
        cursor = page.next;
      }
      const take = found.slice(Math.max(0, found.length - (n - out.length))).reverse();
      if (take.length > 0) out.push(...(await session.records(take, { signal })).filter(Boolean));
      if (out.length >= n) break;
      if (bound) {
        // Everything between the bound and the anchor was taken, the bound itself included: carry on above the bound.
        anchor = bound;
        docEnd = false;
        continue;
      }
      // Nothing more in this document before the anchor: the previous document, from its last place.
      const first = await session.seek({ documentId: anchor.documentId }, { signal });
      const before = first ? await session.previous(first.id, { signal }) : null;
      if (!before) break;
      anchor = await session.record(before.id, { signal });
      docEnd = true;
    }
    return out.slice(0, n);
  }

  // #headingsBefore over a session that reads the outline BACKWARD (`outline({ before })`): one read for a step up, whatever lies between —
  // no lower bound to prove, no forward scan. Pages back (`previous`) only when the page held too many hidden or deeper rows.
  async #headingsBeforeBackward(anchor, n, docEnd, signal) {
    const session = this.session;
    const out = [];
    let before = anchor.id;
    let inclusive = docEnd;
    for (let pages = 0; out.length < n && pages < MAX_SCAN; ++pages) {
      const page = await session.outline({ before, inclusive, level: this.outlineLevel, max: Math.min(10_000, n + 8), signal });
      const ids = [];
      for (let i = page.entries.length - 1; i >= 0 && out.length + ids.length < n; --i) {
        const row = page.entries[i];
        if (!row.hidden && row.level >= this.outlineLevel) ids.push(row.id);
      }
      if (ids.length > 0) out.push(...(await session.records(ids, { signal })).filter(Boolean));
      // An empty page with a `previous` is a backend's scan budget running out between qualifying headings (a level-1 step over a book's
      // chapters), not the corpus start: breaking there stopped a collapsed view short of its top. A `previous` that does not move is.
      if (page.previous === null || page.previous === undefined || (page.previous === before && !inclusive)) break;
      before = page.previous;
      inclusive = false;
    }
    return out.slice(0, n);
  }

  // The nearest qualifying heading ABOVE `entry` (its section chain, stepping THROUGH a part file via the file's carried section), visible
  // only when `visibleOnly`; null when there is none. Bounded and cycle-safe.
  async #qualifyingAncestor(entry, visibleOnly, signal) {
    const session = this.session;
    const visited = new Set();
    let current = entry;
    for (let depth = 0; current && depth < MAX_DEPTH * 2; ++depth) {
      let s = sectionIdOf(current);
      if (s === null && !isFile(current)) {
        // The top of a part: its file carries the heading the previous part left open.
        const file = await documentsOf(session).get(current.documentId, { signal });
        s = sectionIdOf(file);
      }
      if (s === null || visited.has(s)) return null;
      visited.add(s);
      const up = await session.record(s, { signal });
      if (!up) return null;
      if (this.#qualifies(up) && (!visibleOnly || !isHidden(up))) return up;
      current = up;
    }
    return null;
  }
}

/**
 * The first VISIBLE piece after (`dir` +1) / before (`dir` -1) id `from` in reading order — `from` itself too when `inclusive` — or null.
 * Examines at most `limit` places; with `documentId` set, never leaves that document.
 * @returns {Promise<object|null>} the entry
 */
export async function scanVisible(session, from, dir, { signal, limit = MAX_SCAN, documentId, inclusive = false } = {}) {
  for await (const { entry } of walk(session, from, dir, { signal, limit, inclusive, batch: 32 })) {
    if (!entry) return null;
    if (documentId !== undefined && documentId !== null && entry.documentId !== documentId) return null;
    if (isPiece(entry) && !isHidden(entry)) return entry;
  }
  throwIfAborted(signal);
  return null;
}

/** Whether `entry` sits inside section `container` (an id; null = the top of document `documentId`) — the model's "depth did not decrease" test. */
export async function isWithin(session, entry, container, documentId, signal) {
  if (!entry || entry.documentId !== documentId) return false;
  if (container === null) return true;
  let s = sectionIdOf(entry);
  for (let depth = 0; depth < MAX_DEPTH && s !== null; ++depth) {
    if (s === container) return true;
    const up = await session.record(s, { signal });
    if (!up || up.documentId !== documentId) return false;
    s = sectionIdOf(up);
  }
  return false;
}

/** Where a landing on a HIDDEN piece settles (DocumentCursor.SettleOntoVisibleAsync): an entry — possibly the hidden one itself. */
export async function settle(session, hidden, signal) {
  const documentId = hidden.documentId;
  const container = sectionIdOf(hidden);
  const ahead = await scanVisible(session, hidden.id, +1, { signal, documentId });
  const behind = await scanVisible(session, hidden.id, -1, { signal, documentId });
  if (isPopup(hidden)) {
    // A note hangs on the words that launch it, and those precede it wherever its body is stored: backward first.
    if (behind && (await isWithin(session, behind, container, documentId, signal))) return behind;
    if (ahead && (await isWithin(session, ahead, container, documentId, signal))) return ahead;
    return behind ?? ahead ?? hidden;
  }
  // Forward first: a hidden heading is followed by the content it contains. A forward step that climbed OUT of what contained the hidden
  // piece has left it, and the visible line before it is the answer instead.
  if (ahead && (await isWithin(session, ahead, container, documentId, signal))) return ahead;
  if (behind) return behind;
  return ahead ?? hidden;
}
