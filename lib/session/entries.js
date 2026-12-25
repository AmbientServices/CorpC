/**
 * <pitch>
 * The vocabulary of a session's `Entry`: what a record IS, what it is CALLED, and how it is addressed on screen, in one place so the panels and
 * the data access beside the sessions cannot drift apart (the model keeps them on FsEntry / DocumentMetadata / DocumentBreadcrumb.Name).
 * </pitch>
 * <pledge>
 * Everything here reads a session ENTRY (src/session/session.js, `Entry`) — never a backend's own record — and is pure: no reads, no state.
 * </pledge>
 * <plan>
 * Plain functions over the entry's fields.
 * </plan>
 */

import { DOCUMENT_LEVEL, BODY_LEVEL } from './session.js';

/** The model's MaxContentsLabelChars: a contents label is one line of at most this many characters. */
export const MAX_CONTENTS_LABEL_CHARS = 256;
export { DOCUMENT_LEVEL, BODY_LEVEL };

/** 'file' | 'folder' | 'heading' | 'body' for an entry (null for none). */
export function kindOf(entry) {
  if (!entry) return null;
  if (entry.kind) return entry.kind;
  if (entry.level >= DOCUMENT_LEVEL) return 'file';
  return entry.level > 0 ? 'heading' : 'body';
}

export function isFile(entry) { return kindOf(entry) === 'file'; }
export function isFolder(entry) { return kindOf(entry) === 'folder'; }
/** A piece of a split document (a heading or body text) — what the reading view shows. */
export function isPiece(entry) { const k = kindOf(entry); return k === 'heading' || k === 'body'; }
export function isHeading(entry) { return kindOf(entry) === 'heading'; }

/** A heading's level as stored, counted up from the bottom (1 the innermost), 0 for body text and for anything that is not a piece. */
export function levelOf(entry) { return isHeading(entry) ? entry.level : 0; }

/** (2026-11-19) A heading's nesting depth in its document (1 its outermost: what an indent, a heading's size and Markdown's `#`s count), 0 otherwise. */
export function depthOf(entry) { return isHeading(entry) ? Math.max(1, entry.depth ?? 1) : 0; }

/** Hidden: the source never displayed it (fdb `hidden`, or implied by `popup`). Indexed, kept in the hierarchy, never shown. */
export function isHidden(entry) { return !!(entry && (entry.hidden || entry.popup)); }
export function isPopup(entry) { return !!(entry && entry.popup); }
export function isPreformatted(entry) { return !!(entry && entry.pre); }

/** The id of the heading this record sits directly under (a part file: the heading the previous part left open), or null. */
export function sectionIdOf(entry) {
  const s = entry?.sectionId;
  return s === null || s === undefined || s === -1 ? null : s;
}

/** The file a piece belongs to (a file's own id), or null. */
export function documentIdOf(entry) { return entry?.documentId ?? null; }

/** An entry's plain text (the store holds a piece's text plain, with its link and style spans beside it). */
export function plainText(entry) {
  if (!entry) return '';
  return String(entry.text ?? '');
}

/** One line, single-spaced and bounded — what a label has to be to be drawn as one (the model's DocumentMetadata.Flatten). */
export function flattenLabel(value) {
  if (typeof value !== 'string') return null;
  let out = '';
  let pendingSpace = false;
  for (const c of value) {
    if (/\s/u.test(c)) { pendingSpace = out.length > 0; continue; }
    if (out.length >= MAX_CONTENTS_LABEL_CHARS) break;
    if (pendingSpace) out += ' ';
    pendingSpace = false;
    out += c;
  }
  return out.length === 0 ? null : out;
}

/** The source's contents-pane label (fdb `toc`), flattened, or null. A NAVIGATION label only — never a replacement for the text. */
export function contentsLabel(entry) { return entry ? flattenLabel(entry.toc ?? null) : null; }

/**
 * What a heading is CALLED on a breadcrumb or a header line (DocumentBreadcrumb.Name): null for a hidden piece (a reader was never
 * shown it), else the contents label when there is one, else the plain text.
 */
export function nameOf(entry) {
  if (!entry || isHidden(entry)) return null;
  return contentsLabel(entry) ?? plainText(entry);
}

/** What a CONTENTS surface (TOC / outline row) calls a line: the label when the source gave one, else the text. Hidden-ness is the caller's filter. */
export function contentsText(entry) { return contentsLabel(entry) ?? plainText(entry); }

/** An outline row's label is already `toc`-or-text; flatten it the same way for display. */
export function outlineLabel(row) { return flattenLabel(row?.label) ?? ''; }

/** A file's leaf name: `notes.md` (FileName + Extension, or the last segment of its path). */
export function fileNameOf(file) {
  if (!file) return '';
  if (file.path) { const p = String(file.path); return p.slice(p.lastIndexOf('/') + 1); }
  return `${file.fileName ?? ''}${file.extension ?? ''}`;
}

/** A file's path relative to the corpus root ('/' separators), falling back to its leaf name. */
export function pathOf(file) { return file?.path ?? fileNameOf(file); }

/** The first value of a key in an entry's fence bag / Json map (front matter on a file), or null. */
export function jsonValue(entry, key) {
  const v = entry?.json?.[key];
  if (Array.isArray(v)) return v.length > 0 && v[0] !== null && v[0] !== undefined ? String(v[0]) : null;
  return v === null || v === undefined ? null : String(v);
}

/** A file's title as front matter gives it (`title:`), or null. */
export function titleOf(file) { return jsonValue(file, 'title'); }

/**
 * A piece's DISPLAY address (`1.3.2`) when the backend has one, else null. The store's stored tumbler is an ordering key, not an address
 * a person reads (session.js `Entry.tumbler` / `address`), so it is never shown; an entry from a backend that predates `address` (no such
 * member at all) still shows its tumbler, which there IS the display address.
 */
export function addressOf(entry) {
  if (!entry) return null;
  if ('address' in entry) return entry.address ?? null;
  return entry.tumbler ?? null;
}

/** `notes.md [1.3.2]` — a piece addressed within its document (`file` is its file entry); a file is just its path. */
export function displayPath(file, entry) {
  if (!entry || isFile(entry)) return pathOf(file ?? entry);
  const address = addressOf(entry);
  return `${pathOf(file)}${address ? ` [${address}]` : ''}`;
}

/** `[1.3.2]` — the leaf form, for a surface that already shows which document this is; `#<id>` when the backend has no address. */
export function leafPath(entry) {
  const address = addressOf(entry);
  if (address) return `[${address}]`;
  return entry && entry.id !== undefined && entry.id !== null ? `#${entry.id}` : '';
}

/**
 * A level as a size for comparison: a LARGER rank is a LARGER unit. Levels are stored that way (counted up from the bottom), so a heading's rank is its
 * level; a file outranks every heading and body text none.
 */
export function sizeRank(level) {
  if (level >= DOCUMENT_LEVEL) return Number.POSITIVE_INFINITY;
  if (!(level > 0)) return 0;
  return level;
}

/** How many indent steps an outline row gets, measured down from the outermost level present (DocumentToc.Indent), capped at 32. */
export function outlineIndent(level, outermostLevel = 1) {
  return Math.min(Math.max(outermostLevel - level, 0), 32);
}
