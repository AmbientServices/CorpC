/**
 * <pitch>
 * Drawing ONE piece as DOM (the model's ReelLine + PieceStyles + PieceLinks.MarkOf/StyleOf, translated), with its stored links and emphasis read
 * back exactly as the model reads them, so a store shows the same spans here as in the terminal explorer.
 * </pitch>
 * <pledge>
 * The STORE holds a piece's plain text plus stored link and emphasis spans (FsEntry.Text / Links / Styles), decoded here exactly as PieceLinks.Decode /
 * PieceStyles.Decode read them — a span the text cannot hold is DROPPED, never clamped. READ STRICTLY, IGNORED LENIENTLY (as the model's): a link entry
 * is its mark, ONE space, start and length in ASCII digits and nothing else, then the target; an emphasis entry is everything up to its first space
 * (marks it does not know ignored), then start and length in ASCII digits and nothing else, and a colour is one of the model's DocumentColor names
 * (ASCII case ignored; never a number, a hexadecimal value or a comma list). A count past 2147483647 (the model's int), or a span whose end would pass
 * the text or 2147483647, makes the entry malformed. A malformed entry is never an error: it is that one span fewer, never the field. `decodeLink` /
 * `decodeStyle` take a negative or absent text length as "no text to check against", as the model's -1 is. At most 512 links and 1024 emphasis
 * entries are kept, counted as the model counts them (entries read, not the spans an entry is drawn as).
 * </pledge>
 * <plan>
 * The spans go through the shared safe renderer (`inline.spansToHtml` — it escapes by default and whitelists tags), then the spans are rewritten
 * into the reading view's own markup so that no corpus target is ever an `href` the browser could follow by itself. The panel handles every click;
 * the markup only says what KIND of span it is and what it names. Counts are read digit by digit and refused once past the model's int, because a
 * JavaScript number is a double and would otherwise read a count the model refuses (and lose precision past 2^53).
 *
 * A PICTURE keeps its glyph at its place in the text — the thing a reader clicks, TABs to and hovers — and EVERY picture of a piece is drawn
 * there, not only the first as the model's terminal art is (DocumentsView.PictureOf): a browser is built for pictures in hypertext. This file
 * only says where each picture is (src/web/core/assets.js, through the shell's `pictures`) and, when its size is already known, holds a box of
 * that size open; pictures.js loads, decodes and places it when its glyph nears the screen.
 * </plan>
 */

import * as inline from '../../../shared/inline.js';
import { readTarget, describeLink, isQuiet, isPopupAnchor, LINK_KIND } from '../../../shared/links.js';
import { pictureFormat } from '../../core/assets.js';
import { pictureBox, markMissing, isInlineSize } from './pictures.js';

/** What the web draws or opens as a picture (the model's _ViewableImages, less TIFF, plus SVG through <img> only: core/assets.js). */
export { DRAWABLE_PICTURES as VIEWABLE_IMAGES } from '../../core/assets.js';
/** A piece longer than this is drawn cut, with a note that the rest is searchable (Web decision; the model caps a piece at 1,024 wrapped rows). */
export const MAX_PIECE_CHARS = 131_072;
/** The deepest indent, in steps (DocumentToc.MaxIndentLevels). */
export const MAX_INDENT_STEPS = 32;
/** A tooltip is at most this many characters (MaxTipChars). */
export const MAX_TIP_CHARS = 96;

/** The directory of a document path ('' for a file at the corpus root), '/'-separated. */
export function dirOf(path) {
  const p = String(path ?? '');
  const at = p.lastIndexOf('/');
  return at < 0 ? '' : p.slice(0, at);
}

/** A span's description clipped for a tooltip. */
export function tipText(text) {
  const s = String(text ?? '');
  return s.length > MAX_TIP_CHARS ? s.slice(0, MAX_TIP_CHARS) + '…' : s;
}

// PieceLinks: `<L|I> <start> <length> <target>[\t<label>]`; PieceStyles: `<marks>[#colour] <start> <length>`.
const STYLE_MARKS = { b: inline.STYLE.BOLD, i: inline.STYLE.ITALIC, u: inline.STYLE.UNDERLINE, s: inline.STYLE.STRIKE, '^': inline.STYLE.SUP, v: inline.STYLE.SUB, m: inline.STYLE.MARK };
const COLOURS = new Set(['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'grey', 'brightred', 'brightgreen', 'brightyellow',
  'brightblue', 'brightmagenta', 'brightcyan']);
// DocumentColor's names, as StoredText.AsciiLower writes them; 'default' is a name too, but it is no colour, so it reads as none
const MAX_LINKS = 512;     // PieceLinks.MaxLinksPerPiece
const MAX_STYLES = 1024;   // PieceStyles.MaxStylesPerPiece

/** The model's int.MaxValue: the largest count or span end a stored entry may name. */
const MAX_COUNT = 2147483647;

/**
 * StoredText.TryParseCount: one or more ASCII digits and nothing else (no sign, no white space, no NUL, no other script's digits), at most
 * MAX_COUNT; the count, or -1 when the field does not read.
 */
export function parseCount(digits) {
  if (typeof digits !== 'string' || digits.length === 0) return -1;
  let total = 0;
  for (let i = 0; i < digits.length; ++i) {   // bounded by the field's length; refused as soon as the total passes MAX_COUNT
    const c = digits.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
    total = total * 10 + (c - 48);
    if (total > MAX_COUNT) return -1;
  }
  return total;
}

/**
 * StoredText.Fits: whether a span of `length` at `start` lies inside a text of `textLength` units, or, with no text to check against (a negative or
 * absent length), whether its end is representable as the model's int at all. Never overflows: both sides stay below 2^32.
 */
export function spanFits(start, length, textLength) {
  if (start < 0 || length < 0) return false;
  if (length > MAX_COUNT - start) return false;   // the end would wrap the model's int
  if (typeof textLength !== 'number' || !(textLength >= 0)) return true;
  return start <= textLength && length <= textLength - start;
}

/** `text` with its ASCII letters A-Z lower-cased and every other character as it was (StoredText.AsciiLower; never a locale's or Unicode's folding). */
function asciiLower(text) { return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) | 0x20)); }

/** A stored link entry read back (PieceLinks.TryDecode), or null — dropped when it does not read or the text cannot hold it. */
export function decodeLink(entry, textLength) {
  if (typeof entry !== 'string' || entry.length < 6) return null;
  const mark = entry[0];
  if (mark !== 'L' && mark !== 'I') return null;
  // The mark is ONE character followed by a space: anything between them makes the entry malformed rather than being skipped over
  if (entry[1] !== ' ') return null;
  const lengthAt = entry.indexOf(' ', 2) + 1;
  const targetAt = lengthAt <= 0 ? -1 : entry.indexOf(' ', lengthAt) + 1;
  if (targetAt <= 0) return null;
  // ASCII digits only: a sign, white space or a trailing NUL makes the entry malformed rather than read
  const start = parseCount(entry.slice(2, lengthAt - 1));
  const length = parseCount(entry.slice(lengthAt, targetAt - 1));
  if (start < 0 || length <= 0) return null;
  // A span the text cannot hold is not clamped but dropped; checked as the model's int, so a length near its limit cannot pass where the model's would not
  if (!spanFits(start, length, textLength)) return null;
  const tail = entry.slice(targetAt);
  const tab = tail.indexOf('\t');
  return { kind: mark === 'I' ? 'image' : 'link', start, length, target: tab < 0 ? tail : tail.slice(0, tab), label: tab < 0 ? '' : tail.slice(tab + 1) };
}

/**
 * A stored emphasis entry read back (PieceStyles.TryDecode) as the spans the shared renderer draws, or null. An unknown mark or colour is
 * ignored rather than fatal, as the model's decoder does.
 */
export function decodeStyle(entry, textLength) {
  if (typeof entry !== 'string' || entry.length === 0) return null;
  // The head is everything before the FIRST space (only U+0020 separates, as the model's IndexOf(' ')); a mark it does not know is ignored below
  const startAt = entry.indexOf(' ') + 1;
  if (startAt <= 0) return null;
  const lengthAt = entry.indexOf(' ', startAt) + 1;
  if (lengthAt <= 0) return null;
  let head = entry.slice(0, startAt - 1);
  let color = null;
  const hash = head.indexOf('#');
  if (hash >= 0) {
    // A NAME only (InlineTags.TryParseColorName): ASCII case folded only, so no other script's letter can spell a name; never a number or a list
    const name = asciiLower(head.slice(hash + 1));
    if (COLOURS.has(name)) color = { name, css: null };
    head = head.slice(0, hash);
  }
  let flags = 0;
  for (const c of head) flags |= STYLE_MARKS[c] ?? 0;
  if (flags === 0 && !color) return null;
  // ASCII digits only: a sign, white space or a trailing NUL makes the entry malformed rather than read
  const start = parseCount(entry.slice(startAt, lengthAt - 1));
  const length = parseCount(entry.slice(lengthAt));
  if (start < 0 || length <= 0) return null;
  // Dropped rather than clamped, exactly as a link is; checked as the model's int
  if (!spanFits(start, length, textLength)) return null;
  // spansToHtml draws a span as emphasis tags OR as a colour; one carrying both becomes two spans over the same text.
  return flags && color ? [{ flags, start, length, color: null }, { flags: 0, start, length, color }] : [{ flags, start, length, color }];
}

/**
 * A piece's stored emphasis entries read back (PieceStyles.Decode) as the spans the shared renderer draws. The cap counts ENTRIES kept, as the
 * model's does, not the spans an entry becomes (one with both emphasis and a colour is drawn as two).
 */
export function decodeStyles(stored, textLength) {
  const styles = [];
  let kept = 0;
  for (const e of stored ?? []) { if (kept >= MAX_STYLES) break; const s = decodeStyle(e, textLength); if (s) { styles.push(...s); ++kept; } }
  return styles;
}

/** Safe HTML for a store piece: its plain text and decoded spans, as a heading's inline run, a pre-formatted block, or a paragraph. */
function htmlOfText(entry, text, level, opts) {
  const links = [];
  for (const e of entry.links ?? []) { if (links.length >= MAX_LINKS) break; const l = decodeLink(e, text.length); if (l) links.push(l); }
  const styles = decodeStyles(entry.styles, text.length);
  if (entry.pre && level === 0) return `<pre class="cf-code"><code>${inline.escapeHtml(text)}</code></pre>`;
  const inner = inline.spansToHtml(text, links, styles, opts).replace(/\n/g, '<br>');
  return level > 0 ? inner : `<p>${inner}</p>`;
}

/**
 * Builds the element for one piece.
 * @param {object} piece      the piece's session entry (src/session/session.js `Entry`)
 * @param {object} document   its FILE's entry (its path resolves relative pictures), or null
 * @param {{ corpusUrl: string|null, pictures: object|null, sizeOf?: (key: string) => {w: number, h: number}|null, indentSteps: number,
 *           failed: Map<string, string> }} opts
 *   pictures: the shell's picture resolver (explorer.js `pictures`); failed: the view's memory of pictures it could not draw (key → reason)
 * @returns {HTMLElement}
 */
export function renderPiece(piece, document, opts) {
  const doc = globalThis.document;
  // a heading's size is its nesting depth (1 its document's outermost), not its stored level, which counts up from the bottom
  const level = piece.kind === 'heading' && piece.level > 0 ? Math.max(1, piece.depth ?? 1) : 0;
  const heading = level > 0;
  const el = doc.createElement('div');
  el.className = heading ? `documents-piece documents-heading documents-h${Math.min(level, 6)}` : 'documents-piece documents-body-piece';
  el.dataset.id = String(piece.id);
  if (heading) { el.setAttribute('role', 'heading'); el.setAttribute('aria-level', String(Math.min(level, 6))); }
  if (piece.pre) el.classList.add('documents-pre');
  // The one time a hidden piece is drawn: a landing whose document has nothing visible (settle case "X itself"). Muted, italic.
  if (piece.hidden || piece.popup) el.classList.add('documents-hidden-piece');

  let text = String(piece.text ?? '');
  let cut = 0;
  if (text.length > MAX_PIECE_CHARS) { cut = text.length - MAX_PIECE_CHARS; text = text.slice(0, MAX_PIECE_CHARS); }
  const renderOpts = { level, corpusUrl: opts.corpusUrl, docDir: dirOf(document?.path) };
  const html = htmlOfText(piece, text, level, renderOpts);
  const template = doc.createElement('template');
  template.innerHTML = html;   // spansToHtml's output: escaped text and whitelisted tags only (SPEC), never raw corpus text
  const content = template.content;
  const spans = [];

  // Links first (an image span inside a link stays inside it: the innermost span wins for drawing and clicks, PieceLinks.At).
  for (const a of content.querySelectorAll('a')) {
    const raw = a.getAttribute('data-target') ?? '';
    const target = readTarget(raw);
    const span = doc.createElement('a');
    span.className = 'documents-span cf-span';
    span.dataset.kind = target.kind;
    span.dataset.target = raw;
    if (target.value) span.dataset.value = target.value;
    const label = a.getAttribute('data-label');
    if (label) span.dataset.label = label;
    if (isQuiet(target)) span.classList.add('is-quiet');
    if (isPopupAnchor(target)) { span.classList.add('is-note'); span.dataset.kind = 'popup'; }
    if (target.kind === LINK_KIND.QUERY) span.classList.add('is-note');
    span.dataset.describe = describeLink({ kind: 'link', target: raw, label: label ?? '' });
    span.href = '#';            // never a corpus target: the panel follows it
    span.tabIndex = -1;
    span.draggable = false;
    span.append(...a.childNodes);
    a.replaceWith(span);
  }

  // Pictures: each glyph stays at its place in the text, and says where its picture is; pictures.js draws it there.
  for (const img of content.querySelectorAll('img.cf-img, span.cf-img-missing')) {
    const glyph = pictureGlyph(doc, img, document, opts);
    img.replaceWith(glyph);
    const box = glyph.dataset.picture === 'wait' ? knownBox(glyph, opts) : null;
    if (box) glyph.after(box);
  }

  for (const s of content.querySelectorAll('.documents-span')) spans.push(s);
  el.append(content);
  if (cut > 0) {
    const more = doc.createElement('span');
    more.className = 'documents-more';
    more.textContent = ` … (${cut.toLocaleString('en-US')} more characters not shown here; the whole piece is searchable)`;
    (el.lastElementChild && !heading ? el.lastElementChild : el).append(more);
  }
  // Pre-formatted pieces (fenced code, pipe tables) do not wrap; they sit in a slide container the view offsets sideways.
  if (piece.pre) {
    const block = el.querySelector(':scope > pre, :scope > table');
    if (block) {
      const slide = doc.createElement('div');
      slide.className = 'documents-slide';
      block.replaceWith(slide);
      slide.append(block);
    }
  }
  return el;
}

/**
 * The glyph of one picture span: what it shows (U+1F5BC, the shared renderer's glyph), what it says on hover (the alt text), and where its
 * picture is — `data-store-path` (the picture's RECORD in the store, whose blob holds its bytes: pictures.js resolves it when the glyph nears
 * the screen), `data-src` (a corpus URL), `data-local-path` (a file in the folder the reader chose), or `data-reason` (why it cannot be
 * drawn: outside the corpus, a format the browser cannot draw, no pictures folder). `data-picture`: 'wait' (pictures.js will draw it or
 * name why not when it nears the screen), 'failed', or absent (nothing to draw). `data-key` is what failures and sizes are remembered by.
 */
function pictureGlyph(doc, img, document, opts) {
  const alt = img.getAttribute('alt') ?? img.getAttribute('data-alt') ?? '';
  const raw = img.getAttribute('data-target') ?? '';
  const glyph = doc.createElement('a');
  glyph.className = 'documents-span cf-span documents-glyph';
  glyph.dataset.kind = 'image';
  glyph.href = '#';
  glyph.tabIndex = -1;
  glyph.draggable = false;
  glyph.textContent = inline.IMAGE_GLYPH;
  glyph.dataset.alt = alt;
  glyph.dataset.describe = alt || 'a picture, unnamed';
  glyph.dataset.viewable = '0';
  const target = readTarget(raw);
  if (target.kind === LINK_KIND.URL) {
    glyph.dataset.path = target.value;   // a picture on the web at large: named, never fetched (a corpus's pictures come from the corpus)
    return glyph;
  }
  if (target.kind !== LINK_KIND.FILE || !opts.pictures) {
    glyph.dataset.path = target.value || raw;
    return glyph;
  }
  const where = opts.pictures.resolve(document?.path ?? null, target.value);
  if (where.kind === 'refused') {
    glyph.dataset.path = where.shown;
    glyph.dataset.name = where.shown.split(/[\\/]/).pop();
    glyph.dataset.key = `refused:${where.shown}`;
    glyph.dataset.picture = 'wait';
    markMissing(glyph, where.reason);
    return glyph;
  }
  glyph.dataset.path = where.path;
  glyph.dataset.name = where.name;
  if (!alt) glyph.dataset.describe = where.name;
  const format = pictureFormat(where.path);
  if (!format.drawable) {
    // Named, never fetched: a WMF is not something a browser can draw, whatever the server would send.
    glyph.dataset.key = `format:${where.path}`;
    glyph.dataset.picture = 'wait';
    markMissing(glyph, format.reason);
    return glyph;
  }
  if (where.kind === 'none') {
    // No source for pictures (a page from file:// before the pictures folder is chosen): muted, and the shell's bar says what to do.
    markMissing(glyph, where.reason);
    return glyph;
  }
  glyph.dataset.viewable = '1';
  if (where.kind === 'store') { glyph.dataset.storePath = where.path; glyph.dataset.key = `store:${where.path}`; }
  else if (where.kind === 'url') { glyph.dataset.src = where.url; glyph.dataset.key = where.url; }
  else { glyph.dataset.localPath = where.path; glyph.dataset.key = `local:${where.path}`; }
  const failed = opts.failed?.get(glyph.dataset.key);
  if (failed !== undefined) { glyph.dataset.picture = 'failed'; markMissing(glyph, failed); return glyph; }
  glyph.dataset.picture = 'wait';
  return glyph;
}

// A picture this view has drawn before gets its box at once, of its size, so its arrival moves nothing (a small one draws in the line: no box).
function knownBox(glyph, opts) {
  if (!glyph.dataset.src && !glyph.dataset.localPath && !glyph.dataset.storePath) return null;
  const size = opts.sizeOf?.(glyph.dataset.key);
  if (!size || isInlineSize(size)) return null;
  return pictureBox(glyph, size);
}

/** The spans a piece element carries, in reading order. */
export function spansOf(el) { return [...el.querySelectorAll('.documents-span')]; }
