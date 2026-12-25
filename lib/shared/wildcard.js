// A WILDCARD PATTERN (port of AtomicFileDatabase/AtomicFileDatabase/WildcardPattern.cs): `*` stands for any run of characters, none included, and
// (2026-10-23) `?` for exactly one, one Unicode code point; a backslash makes the next character literal, so `\*` is a star, `\?` a question mark
// and `\\` a backslash (a trailing backslash is itself). The pattern is its PIECES, the literal text between wildcard characters, and its
// WILDCARDS, the wildcard character between each two pieces: one more piece than wildcards, the first anchored at a value's start and the last at
// its end, either possibly empty. Matching is ordinal, with no folding: a caller matching words lowercases both sides (`lowered`), as the
// tokenizer does. A pattern with no `?` is matched on UTF-16 code units, as it always was; one with a `?` on code points, its star-separated
// SEGMENTS (literal code points and any-one slots) the first anchored at the start, the last at the end, each inner one at its earliest place. One reading shared by the query parser, the evaluator and the store reader, so a term the index
// offers and the term the query accepts are judged by the same rule.
// AS STRUCTURE (2026-10-31): an API takes a pattern as its parts (`fromParts`, `toParts`; WildcardPart's JSON), never as text in the syntax above,
// which is what a person types: the explorer reads it with `parse` and sends `toParts()`.
// No Node imports and no DOM: the indexer, the store reader and the browser all run this file.

import { toLowerInvariant } from './tokenizer.js';

/** The wildcard character for any run (WildcardPattern.Star). */
export const STAR = '*';
/** The wildcard character for exactly one character (WildcardPattern.Question, 2026-10-23). */
export const QUESTION = '?';
/** A segment's code point standing for any one character (no code point is negative). */
const ANY_ONE = -1;
/** The escape character (WildcardPattern.Escape). */
export const PATTERN_ESCAPE = '\\';

/**
 * IndexSortable.StripForS3: the characters no stored string value holds (NUL, '/', DEL, U+FFFE, U+FFFF) each replaced by '_', and every LONE surrogate (one
 * that is not half of a pair) by U+FFFD, as a record's own JSON has it — the form a pattern's pieces take to be matched against STORED terms (`stored()`). A surrogate pair is
 * kept. Code-unit replacement, as the engine's.
 */
export function stripForS3(s) {
  return String(s).replaceAll('\u0000', '_').replaceAll('/', '_').replaceAll('\u007f', '_').replaceAll('￾', '_').replaceAll('￿', '_').replace(LONE_SURROGATE, REPLACEMENT_CHARACTER);
}

/** U+FFFD, what UTF-8 and a record's JSON make of a lone surrogate. */
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

/** A surrogate that is not half of a pair: a high one with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export class WildcardPattern {
  /** @param {string[]} pieces  at least one @param {string[]} [wildcards]  the wildcard between each two pieces (STAR or QUESTION); stars when omitted */
  constructor(pieces, wildcards) {
    if (!Array.isArray(pieces) || pieces.length === 0) throw new RangeError('A pattern has at least one piece.');
    this.pieces = Object.freeze(pieces.map(String));
    this.wildcards = Object.freeze(wildcards ? [...wildcards] : pieces.slice(1).map(() => STAR));
    if (this.wildcards.length !== this.pieces.length - 1) throw new RangeError('A pattern has one wildcard between each two pieces.');
    // Null when the pattern has no `?`; else its star-separated segments as code points, ANY_ONE for each `?`.
    this.segments = this.wildcards.includes(QUESTION) ? Object.freeze(segmentsOf(this.pieces, this.wildcards)) : null;
    Object.freeze(this);
  }

  /** Parses pattern text (null reads as empty). */
  static parse(pattern) {
    const text = pattern === null || pattern === undefined ? '' : String(pattern);
    const pieces = [];
    const wildcards = [];
    let piece = '';
    for (let i = 0; i < text.length; ++i) {
      const c = text[i];
      if (c === PATTERN_ESCAPE && i + 1 < text.length) { piece += text[++i]; continue; }
      if (c === STAR || c === QUESTION) { pieces.push(piece); wildcards.push(c); piece = ''; continue; }
      piece += c;
    }
    pieces.push(piece);
    return new WildcardPattern(pieces, wildcards);
  }

  /** A pattern from its pieces directly, a star between each two. */
  static fromPieces(pieces) { return new WildcardPattern([...pieces]); }

  /**
   * A pattern from its PARTS (WildcardPattern.FromParts, 2026-10-31): `{text}` literal (nothing in it is syntax), `{anyRun: true}`, `{anyOne: n}` with n
   * at least 1. The structural form an API takes; typed text is read by `parse` in the tool it was typed into, and sent as its parts.
   * @param {Array<{text?: string, anyRun?: boolean, anyOne?: number}>} parts
   */
  static fromParts(parts) {
    if (!Array.isArray(parts)) throw new TypeError('A pattern\'s parts are an array.');
    const pieces = [];
    const wildcards = [];
    let piece = '';
    for (const part of parts) {
      if (typeof part?.text === 'string') piece += part.text;
      else if (part?.anyRun === true) { pieces.push(piece); wildcards.push(STAR); piece = ''; }
      else if (Number.isInteger(part?.anyOne) && part.anyOne >= 1) for (let k = 0; k < part.anyOne; ++k) { pieces.push(piece); wildcards.push(QUESTION); piece = ''; }
      else throw new TypeError('A pattern\'s part is {text}, {anyRun: true} or {anyOne: n} with n at least 1.');
    }
    pieces.push(piece);
    return new WildcardPattern(pieces, wildcards);
  }

  /** The pattern as its PARTS (WildcardPattern.Parts): texts, runs and single characters in order, adjacent single characters counted together. */
  toParts() {
    const parts = [];
    for (let i = 0; i < this.pieces.length; ++i) {
      if (i > 0) {
        const last = parts[parts.length - 1];
        if (this.wildcards[i - 1] === STAR) parts.push({ anyRun: true });
        else if (last && last.anyOne !== undefined) last.anyOne += 1;
        else parts.push({ anyOne: 1 });
      }
      if (this.pieces[i].length > 0) parts.push({ text: this.pieces[i] });
    }
    return parts;
  }

  /** Whether the pattern has a wildcard character at all; without one it is an exact value. */
  get hasWildcard() { return this.pieces.length > 1; }

  /** Whether every piece is empty, so the pattern holds no literal text at all (`*`, `**`, `??`). */
  get isEmpty() { return this.pieces.every((p) => p.length === 0); }

  /** The anchored start: the text every match begins with (empty when the pattern starts with a wildcard). */
  get start() { return this.pieces[0]; }

  /** The anchored end (empty when the pattern ends with a wildcard; the start itself when it has none). */
  get end() { return this.pieces[this.pieces.length - 1]; }

  /** Every piece lowercased as the tokenizer lowercases words (ToLowerInvariant), for matching against words. */
  lowered() { return new WildcardPattern(this.pieces.map((p) => toLowerInvariant(p)), this.wildcards); }

  /** Every piece in the form a stored term's value takes (StripForS3), for matching against stored terms. */
  stored() { return new WildcardPattern(this.pieces.map(stripForS3), this.wildcards); }

  /** The pattern written back as text, every literal star, question mark and backslash escaped, so `parse` reads it back to the same pieces. */
  toString() {
    const escaped = this.pieces.map((p) => p.replaceAll(PATTERN_ESCAPE, PATTERN_ESCAPE + PATTERN_ESCAPE).replaceAll(STAR, PATTERN_ESCAPE + STAR).replaceAll(QUESTION, PATTERN_ESCAPE + QUESTION));
    let text = escaped[0];
    for (let i = 1; i < escaped.length; ++i) text += this.wildcards[i - 1] + escaped[i];
    return text;
  }

  /** Whether `value` matches: it starts with the first piece, ends with the last, and holds the inner ones in order between, none overlapping, each `?` one character. */
  isMatch(value) {
    if (value === null || value === undefined) return false;
    value = String(value);
    if (this.segments !== null) return segmentsMatch(this.segments, codePoints(value));
    const pieces = this.pieces;
    if (pieces.length === 1) return value === pieces[0];
    const start = pieces[0];
    const end = pieces[pieces.length - 1];
    if (value.length < start.length + end.length) return false;
    if (!value.startsWith(start) || !value.endsWith(end)) return false;
    // Each inner piece at its EARLIEST place after the one before: the earliest leaves the most room for what follows, so this finds a match
    // whenever one exists; the limit keeps every piece clear of the anchored end.
    let position = start.length;
    const limit = value.length - end.length;
    for (let i = 1; i < pieces.length - 1; ++i) {
      const piece = pieces[i];
      if (piece.length === 0) continue;
      if (limit - position < piece.length) return false;
      const at = value.indexOf(piece, position);
      if (at < 0 || at + piece.length > limit) return false;
      position = at + piece.length;
    }
    return position <= limit;
  }

  /**
   * Whether some value that STARTS WITH `known` could match: how a term the index stored truncated is judged when only its leading text is
   * known. A superset test: true does not mean the full value matches, false means it cannot.
   */
  couldMatchExtensionOf(known) {
    known = String(known);
    if (this.segments !== null) {
      // The first segment is anchored at the start: what is known must agree with it as far as both go, and with no star the value is no longer than it.
      const first = this.segments[0];
      const lead = codePoints(known);
      if (this.segments.length === 1 && lead.length > first.length) return false;
      for (let k = 0; k < Math.min(first.length, lead.length); ++k) if (first[k] !== ANY_ONE && first[k] !== lead[k]) return false;
      return true;
    }
    if (this.pieces.length === 1) return this.pieces[0].startsWith(known);
    const start = this.pieces[0];
    return start.length <= known.length ? known.startsWith(start) : start.startsWith(known);
  }

  /** The longest inner piece (not the anchored start or end), or null when there is none with text: the rotation read's key when both ends are open. */
  get longestInner() {
    let inner = null;
    for (let i = 1; i < this.pieces.length - 1; ++i) if (this.pieces[i].length > (inner?.length ?? 0)) inner = this.pieces[i];
    return inner;
  }
}

// The pattern's star-separated segments as code points, each `?` as ANY_ONE.
function segmentsOf(pieces, wildcards) {
  const segments = [];
  let segment = codePoints(pieces[0]);
  for (let i = 1; i < pieces.length; ++i) {
    if (wildcards[i - 1] === STAR) { segments.push(segment); segment = []; } else segment.push(ANY_ONE);
    for (const p of codePoints(pieces[i])) segment.push(p);
  }
  segments.push(segment);
  return segments;
}

// The code points of `text`; an unpaired surrogate is a code point of its own (as the engine's CodePoints reads it).
function codePoints(text) {
  const points = [];
  for (const c of text) points.push(c.codePointAt(0));
  return points;
}

// Whether `value` holds `segment` at `at`.
function segmentAt(segment, value, at) {
  for (let k = 0; k < segment.length; ++k) if (segment[k] !== ANY_ONE && segment[k] !== value[at + k]) return false;
  return true;
}

// The first segment at the start, the last at the end, and each inner one at its EARLIEST place between, which leaves the most room for what follows.
function segmentsMatch(segments, value) {
  const first = segments[0];
  if (segments.length === 1) return value.length === first.length && segmentAt(first, value, 0);
  const last = segments[segments.length - 1];
  if (value.length < first.length + last.length) return false;
  if (!segmentAt(first, value, 0) || !segmentAt(last, value, value.length - last.length)) return false;
  let position = first.length;
  const limit = value.length - last.length;
  for (let i = 1; i < segments.length - 1; ++i) {
    const segment = segments[i];
    let at = position;
    while (at + segment.length <= limit && !segmentAt(segment, value, at)) ++at;
    if (at + segment.length > limit) return false;
    position = at + segment.length;
  }
  return position <= limit;
}

/** The patterns the query language's parser makes cannot hold these unescaped in a bare run; a whole-value pattern escapes them as \uXXXX. */
const needsUnicodeEscape = (c) => {
  const code = c.charCodeAt(0);
  return code <= 0x20 || (code >= 0x7f && code <= 0xa0) || c === '(' || c === ')' || c === ':' || c === STAR || c === QUESTION
    || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000;
};

/**
 * A pattern written as QUERY TEXT (a bare run of the query language, docs/QUERY_LANGUAGE.md §1 and §3) that the parser reads back to exactly this
 * pattern: a wildcard star as itself, a literal star as `*` (an escaped star is literal, and `\*` is no escape of the query language), a
 * backslash and a quote escaped, and whitespace, parentheses, colons and control characters as `\uXXXX` (a pattern cannot be quoted: quoted, a star
 * is punctuation).
 * @param {WildcardPattern|string} pattern  a pattern or its text in the conditions' syntax
 */
export function patternQueryText(pattern) {
  const parsed = pattern instanceof WildcardPattern ? pattern : WildcardPattern.parse(pattern);
  const pieces = parsed.pieces.map((piece) => {
    let out = '';
    for (const c of piece) {
      if (c.length === 1 && c === PATTERN_ESCAPE) out += '\\\\';
      else if (c === '"') out += '\\"';
      else if (c.length === 1 && needsUnicodeEscape(c)) out += `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
      else out += c;
    }
    return out;
  });
  let text = pieces[0];
  for (let i = 1; i < pieces.length; ++i) text += parsed.wildcards[i - 1] + pieces[i];
  return text;
}

/**
 * An ascending, duplicate-free union of many ascending id lists, in bounded working memory: lists are gathered and compacted (sorted, de-duplicated)
 * whenever what is pending outgrows twice what is held, so memory stays proportional to the RESULT, never to the sum of the lists (a pattern matching
 * ten thousand terms of one record holds that record once).
 */
export class IdAccumulator {
  constructor() { this.held = []; this.pending = []; this.pendingLength = 0; }
  add(ids) {
    if (!ids || ids.length === 0) return;
    this.pending.push(ids);
    this.pendingLength += ids.length;
    if (this.pendingLength > Math.max(65_536, 2 * this.held.length)) this.#compact();
  }
  #compact() {
    if (this.pending.length === 0) return;
    const all = this.held.slice();
    for (const ids of this.pending) for (const id of ids) all.push(id);   // a loop, not a spread: there may be tens of thousands of lists
    all.sort((a, b) => a - b);
    let n = 0;
    for (let i = 0; i < all.length; ++i) if (n === 0 || all[n - 1] !== all[i]) all[n++] = all[i];
    all.length = n;
    this.held = all;
    this.pending = [];
    this.pendingLength = 0;
  }
  /** The union, ascending. */
  result() { this.#compact(); return this.held; }
}
