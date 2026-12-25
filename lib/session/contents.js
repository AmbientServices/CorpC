/**
 * <pitch>
 * The reads behind the Documents panel's Contents pane (the model's ContentsSource): the corpus's documents in reading order, and the headings
 * directly under any one of them, read only when that node is opened. A table of contents for a whole corpus cannot be built before it is shown
 * (CorpusL's chapters alone are 47,000 headings), so the tree is read one node at a time and costs, per node opened, that node's branching factor.
 * </pitch>
 * <pledge>
 * Built on the session interface alone, so it answers alike over every session. The rules below are the model's. Not re-entrant: one call at a
 * time (the pane serialises them).
 * </pledge>
 * <plan>
 * Documents from `session.documentIds()` (or a walk of reading order where a session has none); a node's children from `childrenOf`, ordered by
 * their stored tumblers — a data-access detail kept here, below the session, never in the display. Heading ids are told from paragraphs by the
 * index (`findIds('Level', n)`), so paragraphs are never read.
 * </plan>
 */
// Rules, as the model's:
// - THE PANE SHOWS WHAT THE TEXT SHOWS: its top rows (`nextRoots`) are each document's outermost headings — no file names — and a document with no
//   heading at all is one row, its first line. A heading is named by its own text as the reading view prints it, never a shorter contents label.
// - Documents come in reading order; a PART file that continues a document set (one carrying a sectionId) is not a document of its own — its
//   headings appear under the headings it continues.
// - A node's children are the headings DIRECTLY under it, in reading order, hidden ones left out (with what they contain), INCLUDING the headings a
//   later part adds: a part begins inside the heading the previous part left open, and a part's top heading belongs to the innermost heading still
//   open at the boundary that is OUTER to it (DocumentBreadcrumb's rule). Levels count up from the bottom, so "outer" is a LARGER level, and a
//   document is DOCUMENT_LEVEL. A HIDDEN heading is never listed but is still STRUCTURE: a corpus that titles its paragraphs with hidden headings
//   ends a part inside one, and the boundary is found only if the hidden heading is on the open chain.
// - Paragraphs are never read: which ids are headings is asked of the index once, by level (`findIds('Level', n)`), up to MAX_INDEXED_HEADING_IDS
//   ids in all; past that a candidate is read to be told apart.
// Not re-entrant: one call at a time (the pane serialises them).

import { signalOf, throwIfAborted } from './loader.js';
import { documentsOf, MAX_SCAN } from './records.js';
import * as entries from './entries.js';
import { DOCUMENT_LEVEL } from './session.js';

/** The most heading ids kept from the index, over all levels, to tell a heading from a paragraph without reading either. */
export const MAX_INDEXED_HEADING_IDS = 1_000_000;
/** The most later parts one node's children are followed into. */
export const MAX_CARRIED_PARTS = 4096;
/** How deep the last-child chain, and a section chain, is followed; deeper is corruption, not structure. */
export const MAX_DEPTH = 64;
/** The most sections whose content is remembered before the memory is cleared (a memory: losing it costs reads, never answers). */
export const MAX_REMEMBERED = 16_384;
/** The most records one batched read asks for (the session's own cap). */
const RECORDS_PER_READ = 10_000;

export class ContentsSource {
  /** @param {import('./session.js').Session} session */
  constructor(session) {
    this.session = session;
    this.documentsDone = false;
    this.direct = new Map();     // section id -> { headings (all, hidden flagged), carried }
    this.children = new Map();   // node id -> headings
    this.headingLevels = null;   // [RidList] — the levels small enough to keep
    this.files = null;           // RidList of every FILE, or null when the backend cannot say
    this.everyLevelKept = true;
    this.lastPlace = undefined;  // the last place of the last document paged in; undefined before the first page
  }

  /**
   * Up to `count` more documents, in reading order: [{ id, label }]. Empty once every document has been paged in (`documentsDone`).
   * From the backend's `documentIds()` where it has one; otherwise found by walking reading order a document at a time — its first place, then its
   * last (`seek({last})`), then the next — which every backend answers.
   */
  async nextDocuments(count, options) {
    const signal = signalOf(options);
    const page = [];
    if (this.documentsDone) return page;
    // THE BACKEND'S OWN LIST when it has one: the index's, a document at a time from memory, where the walk below costs reads per document.
    if (typeof this.session.documentIds === 'function') {
      this.documentList ??= await this.session.documentIds({ signal });
      this.documentAt ??= 0;
      while (page.length < count && this.documentAt < this.documentList.length) {
        const ids = this.documentList.slice(this.documentAt, this.documentAt + Math.max(count - page.length, 1));
        this.documentAt += ids.length;
        const files = await this.session.records(ids, { signal });
        files.forEach((file, i) => {
          if (!file || entries.sectionIdOf(file) !== null) return;   // gone, or a later part of a set: its headings sit under the ones it continues
          page.push({ id: ids[i], label: entries.fileNameOf(file) || `document ${ids[i]}` });
        });
      }
      if (this.documentAt >= this.documentList.length) this.documentsDone = true;
      return page;
    }
    for (let step = 0; page.length < count && step < MAX_SCAN; ++step) {
      throwIfAborted(signal);
      const place = this.lastPlace === undefined ? await this.session.first({ signal }) : await this.session.next(this.lastPlace, { signal });
      if (!place) { this.documentsDone = true; break; }
      const last = await this.session.seek({ last: place.documentId }, { signal });
      this.lastPlace = last?.id ?? place.id;
      const file = await documentsOf(this.session).get(place.documentId, { signal });
      if (entries.sectionIdOf(file) !== null) continue;   // a later part of a set: its headings sit under the ones it continues
      page.push({ id: place.documentId, label: entries.fileNameOf(file) || `document ${place.documentId}` });
    }
    return page;
  }

  /**
   * The top rows of the next `documents` documents, in reading order: [{ id, label, level, isDocument }] — each document's outermost visible headings,
   * or (isDocument) its first line when it has none. Empty once every document has been read (`documentsDone`).
   */
  async nextRoots(documents, options) {
    const signal = signalOf(options);
    const roots = [];
    for (const doc of await this.nextDocuments(documents, { signal })) {
      const top = await this.childrenOf(doc.id, DOCUMENT_LEVEL, { signal });
      if (top.length > 0) { for (const h of top) roots.push({ id: h.id, label: h.label, level: h.level, isDocument: false }); continue; }
      // NO HEADING AT ALL: the document is a row of its own, named by the first line a reader sees in it.
      let place = await this.session.seek({ documentId: doc.id }, { signal });
      for (let step = 0; place && step < MAX_SCAN; ++step) {
        const record = await this.session.record(place.id, { signal });
        if (record && !entries.isHidden(record)) { roots.push({ id: doc.id, label: firstLine(entries.plainText(record)), level: 0, isDocument: true }); break; }
        place = await this.session.next(place.id, { signal });
        if (place && place.documentId !== doc.id) break;
      }
    }
    return roots;
  }

  /**
   * The headings directly under the document or heading `id`, in reading order: [{ id, label, level, tumbler }].
   * @param {number} id  a FILE or a heading piece
   * @param {number} level  its level as stored: DOCUMENT_LEVEL for a document
   */
  async childrenOf(id, level, options) {
    const signal = signalOf(options);
    await this.#ensureIndex(signal);
    const known = this.children.get(id);
    if (known) return known;
    const own = (await this.#direct(id, signal)).headings;
    const kids = own.filter((h) => !h.hidden);   // listed: the visible ones; the hidden ones still shape the chain below
    // THE HEADINGS STILL OPEN where this node's own part ends: the node, its last child, that one's last child... A later part begins inside the
    // innermost of them that it names as its section.
    const open = [{ id, level }];
    await this.#extendAlongLastChildren(open, own.at(-1) ?? null, signal);
    const seen = new Set();
    for (let part = 0; part < MAX_CARRIED_PARTS; ++part) {
      const carry = await this.#carrier(open, seen, signal);
      if (!carry) break;
      seen.add(carry.file);
      open.length = carry.index + 1;   // closed below the carrier: the part ended inside it
      let last = null;
      let ended = false;
      for (const top of (await this.#direct(carry.file, signal)).headings) {
        // Its parent is the innermost open heading OUTER to it (a larger level; the node itself when it is a document, DOCUMENT_LEVEL).
        let parent = -1;
        for (let i = open.length - 1; i >= 0 && parent < 0; --i) if (open[i].level > top.level) parent = i;
        if (parent < 0) { ended = true; break; }
        if (parent === 0 && !top.hidden) kids.push(top);
        open.length = parent + 1;
        open.push({ id: top.id, level: top.level });
        last = top;
      }
      if (ended) break;
      // The next part begins inside whatever is open at the end of this one: its last top heading, and that heading's last children within it.
      if (last) await this.#extendAlongLastChildren(open, (await this.#direct(last.id, signal)).headings.at(-1) ?? null, signal);
    }
    remember(this.children, id, kids);
    return kids;
  }

  /** The DOCUMENT an outermost heading belongs to — the file its section chain ends at — or null when the chain leads nowhere. */
  async documentOf(headingId, options) {
    const signal = signalOf(options);
    let at = headingId;
    for (let depth = 0; depth < MAX_DEPTH && at !== null && at !== undefined; ++depth) {
      const record = await this.session.record(at, { signal });
      if (!record) return null;
      if (entries.isFile(record)) return at;
      at = entries.sectionIdOf(record);
    }
    return null;
  }

  async #extendAlongLastChildren(open, from, signal) {
    let at = from;
    for (let step = 0; step < MAX_DEPTH && open.length < MAX_DEPTH && at; ++step) {
      open.push({ id: at.id, level: at.level });
      at = (await this.#direct(at.id, signal)).headings.at(-1) ?? null;
    }
  }

  async #carrier(open, seen, signal) {
    for (let index = open.length - 1; index >= 0; --index) {
      for (const file of (await this.#direct(open[index].id, signal)).carried) if (!seen.has(file)) return { index, file };
    }
    return null;
  }

  // One section's own content: its headings in reading order, and the later-part FILES that begin inside it (in their own reading order).
  async #direct(sectionId, signal) {
    const known = this.direct.get(sectionId);
    if (known) return known;
    const ids = (await this.session.childrenOf(sectionId, { signal })).toArray();
    const read = [];
    const files = [];
    for (const id of ids.slice(0, MAX_SCAN)) {
      if (this.headingLevels.some((list) => list.has(id))) read.push(id);   // a heading: read, for its text and place
      else if (this.files?.has(id)) files.push(id);                         // a later part's file
      else if (!this.everyLevelKept || !this.files) read.push(id);          // the index cannot say: read it to find out
      // otherwise the index has said it is text, and it is not read at all
    }
    const headings = [];   // every heading, the hidden ones flagged: they are not listed, but a part can end inside one
    const carried = [];
    if (files.length > 1) read.push(...files);   // several parts begin here: their tumblers order them
    else carried.push(...files.map((id) => ({ id, tumbler: '' })));
    for (let at = 0; at < read.length; at += RECORDS_PER_READ) {
      const chunk = read.slice(at, at + RECORDS_PER_READ);
      const records = await this.session.records(chunk, { signal });
      records.forEach((record, i) => {
        if (!record) return;
        if (entries.isFile(record)) { carried.push({ id: chunk[i], tumbler: record.tumbler ?? '' }); return; }
        if (!entries.isHeading(record)) return;
        // THE HEADING'S OWN TEXT, as the reading view prints it, never the shorter contents label a source may give.
        const hidden = entries.isHidden(record);
        headings.push({ id: chunk[i], label: hidden ? '' : firstLine(entries.plainText(record)), level: record.level, tumbler: record.tumbler ?? '', hidden });
      });
    }
    // Ordinal comparison of stored tumblers IS reading order within one file; part files are ordered the same way, by theirs.
    headings.sort((x, y) => ordinal(x.tumbler, y.tumbler));
    carried.sort((x, y) => ordinal(x.tumbler, y.tumbler));
    const direct = { headings, carried: carried.map((c) => c.id) };
    remember(this.direct, sectionId, direct);
    return direct;
  }

  async #ensureIndex(signal) {
    if (this.headingLevels) return;
    // EVERY HEADING LEVEL ASKED FOR BY NUMBER: one index lookup each, no record read. A level whose ids would take the kept total past the budget
    // is not kept, and then every candidate is read to be told apart — the same answer at the old price.
    const deepest = Math.min(Math.max(this.session.stats?.maxLevel ?? MAX_DEPTH, 1), MAX_DEPTH);
    const kept = [];
    let total = 0;
    let every = true;
    for (let level = 1; level <= deepest; ++level) {
      const found = await this.session.findIds('Level', String(level), { signal });
      if (found.size === 0) continue;
      if (total + found.size > MAX_INDEXED_HEADING_IDS) { every = false; continue; }
      kept.push(found);
      total += found.size;
    }
    // EVERY FILE, in one lookup (a file set is thousands, not millions): what tells a later part's file from a paragraph among a section's ids. A
    // backend that does not answer it leaves the unclaimed ids to be read.
    const files = await this.session.findIds('Level', String(DOCUMENT_LEVEL), { signal });
    this.files = files.size > 0 ? files : null;
    this.everyLevelKept = every;
    this.headingLevels = kept;
  }
}

function remember(map, key, value) {
  if (map.size >= MAX_REMEMBERED) map.clear();
  map.set(key, value);
}

function ordinal(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function firstLine(text) {
  const s = String(text ?? '');
  const end = s.search(/[\r\n]/);
  return (end < 0 ? s : s.slice(0, end)).trim();
}
