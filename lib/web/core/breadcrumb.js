// The DERIVED breadcrumb of a piece (port of DocumentBreadcrumb): the names of the headings it sits inside, outermost first, joined by
// ':'. Headings only — never the file or folder, because every surface showing a breadcrumb already says which document it is.
//
// ANCESTRY COMES FROM THE SECTION LINKS (`sectionId`) AND NOTHING ELSE — never from the tumbler, which states order, not containment.
// A DOCUMENT SET IS ONE DOCUMENT: a part begins wherever the previous one stopped, so the headings containing its opening pieces are in an
// EARLIER file. When the walk reaches the top of a part (a piece with no section of its own) it steps THROUGH the part's file via the
// file's own `sectionId` — the heading the previous part left open — and carries on. The FLOOR keeps that honest: once the walk has left the
// piece's own file, a carried heading at or below the largest unit already climbed past was CLOSED by it and is stepped over, not named
// (a part opening with "Chapter 14" is contained by the book, not by the Chapter 13 the previous part ended in).
// A HIDDEN ancestor is skipped, not stopped at — hiding a paragraph's reference line must not also hide its book.
// Bounded twice (MAX_DEPTH names, MAX_STEPS links) and cycle-safe, because a corrupt link is data rather than an impossibility; a link
// that cannot be read ends the walk with what it has.

import { nameOf, sizeRank, isFile, isPiece, sectionIdOf } from '../../session/entries.js';
import { signalOf } from '../../session/loader.js';
import { documentsOf } from '../../session/records.js';

export const SEPARATOR = ':';
/** The most names a walk collects; a chain longer than this is corrupt, not deep. */
export const MAX_DEPTH = 64;
/** The most links followed in total, counting ones that name nothing (hidden ancestors, closed carried headings, part files). */
export const MAX_STEPS = 4 * MAX_DEPTH;

/** Joins crumbs (outermost first) into the displayed line. Colons inside a heading ("Dolor 1:1") are left alone, as the model does. */
export function compose(crumbs) { return crumbs.map((c) => c.name).join(SEPARATOR); }

/**
 * The ancestor headings of `entry`, outermost first, as `[{ id, name }]`.
 * @param {object} entry   a session entry (a piece)
 * @param {(id: number, signal?: AbortSignal) => Promise<object|null>} read   reads any record by id (null when absent)
 * @param {AbortSignal} [signal]
 */
export async function ancestors(entry, read, signal) {
  const names = [];
  if (!entry || !isPiece(entry)) return names;
  const visited = new Set();
  // The largest unit the walk has climbed past, in the model's size ranking; only ENFORCED once the walk has left the piece's own file,
  // because inside one document the links are the splitter's own stack and increase by construction.
  let floor = sizeRank(entry.level ?? 0);
  let carried = false;
  let documentId = entry.documentId ?? null;
  let next = sectionIdOf(entry);
  for (let step = 0; step < MAX_STEPS && names.length < MAX_DEPTH; ++step) {
    if (next === null) {
      // The top of this part: its FILE is a step, not a stop. A file with no carry (an ordinary document, or the first part) ends the walk.
      if (documentId === null || visited.has(`file:${documentId}`)) break;
      visited.add(`file:${documentId}`);
      const file = await read(documentId, signal);
      if (!file) break;
      carried = true;
      next = sectionIdOf(file);
      if (next === null) break;
      continue;
    }
    if (visited.has(next)) break;   // a cycle is corrupt data; stopping keeps a damaged store browsable
    visited.add(next);
    const section = await read(next, signal);
    if (!section) break;
    // A section link that names a FILE (rather than a heading) is read as that file: step through it.
    if (isFile(section)) { documentId = section.id; next = null; visited.delete(`file:${documentId}`); continue; }
    documentId = section.documentId ?? documentId;
    const rank = sizeRank(section.level ?? 0);
    // Already closed: something the walk passed through was at least as large a unit, so this carried heading does not contain the piece.
    if (carried && rank <= floor) { next = sectionIdOf(section); continue; }
    floor = Math.max(floor, rank);
    const name = nameOf(section);
    if (name !== null) names.push({ id: section.id, name });
    next = sectionIdOf(section);
  }
  names.reverse();   // collected nearest-first; a breadcrumb reads outermost-first
  return names;
}

/**
 * Section headings remembered for ONE screenful of work (DocumentBreadcrumb.Cache), so a page of hits from one chapter costs the handful
 * of headings above it once. A miss is remembered too, so a broken link is not re-read per row. It caches HEADINGS (few), never the
 * pieces being placed; as a guard against misuse as a long-lived cache it forgets everything past MAX_REMEMBERED entries. Files come from
 * the session's shared document cache.
 */
export class BreadcrumbCache {
  static MAX_REMEMBERED = 1024;   // a screenful of hits sits under tens of headings; 1,024 records is ~2 MB

  /** @param {import('../../session/session.js').Session} session */
  constructor(session) {
    this.session = session;
    this.sections = new Map();
  }

  async read(id, signal) {
    if (this.sections.has(id)) return this.sections.get(id);
    const documents = documentsOf(this.session);
    const held = documents.peek(id);
    if (held) return held;
    const entry = await this.session.record(id, { signal });
    this.remember(id, entry ?? null);
    return entry ?? null;
  }

  remember(id, entry) {
    if (this.sections.size >= BreadcrumbCache.MAX_REMEMBERED) this.sections.clear();
    this.sections.set(id, entry);
  }

  async #entryOf(entryOrId, signal) {
    // An id is the session's string (or a number from an older caller); an entry is an object.
    return entryOrId !== null && typeof entryOrId === 'object' ? entryOrId : this.session.record(entryOrId, { signal });
  }

  /** The crumbs `[{ id, name }]` of a piece (an entry, or an id), outermost first; [] for a file. */
  async levels(entryOrId, options) {
    const signal = signalOf(options);
    const entry = await this.#entryOf(entryOrId, signal);
    if (!entry) return [];
    return ancestors(entry, (id, sig) => this.read(id, sig), signal);
  }

  /** The breadcrumb line of a piece. */
  async forPiece(entryOrId, options) { return compose(await this.levels(entryOrId, options)); }

  /**
   * The header-line form: the breadcrumb WITH the piece's own name on the end when it has one (the reading view's sticky row does this so
   * standing on the outermost heading still says where that is). Returns crumbs; compose() them for the line.
   */
  async levelsWithSelf(entryOrId, options) {
    const signal = signalOf(options);
    const entry = await this.#entryOf(entryOrId, signal);
    if (!entry) return [];
    const crumbs = await this.levels(entry, signal);
    const own = entry.level > 0 && isPiece(entry) ? nameOf(entry) : null;
    if (own !== null) crumbs.push({ id: entry.id, name: own });
    return crumbs;
  }
}

/** One-shot breadcrumb of a piece without a shared cache. */
export async function breadcrumbOf(session, entryOrId, options) { return new BreadcrumbCache(session).forPiece(entryOrId, options); }
