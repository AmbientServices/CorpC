// The word rules: a port of AtomicFileDatabaseExplorer's Schema/TextTokenizer.cs AND the engine's FullTextValue.ParseWords
// (AtomicFileDatabase/AtomicFileDatabase/FullTextValue.cs). ONE implementation, run by the indexer on every piece's plain text and by the
// browser on every query term aimed at a word field, so a term typed or pasted into a query is split exactly as the index was.
//
// What the model does, in two steps, and why both are here:
//   1. TextTokenizer.Words — maximal runs of Unicode letters/digits (char.IsLetterOrDigit, per UTF-16 code unit), each capped at
//      MAX_TOKEN_CHARS, joined by single spaces, CASE PRESERVED (lowercasing here would destroy the evidence step 2 splits on).
//   2. FullTextValue.ParseWords — splits at whitespace/punctuation/symbols/controls, at a lower->upper case change, at the end of
//      an acronym run (HTTPServer -> http|server), at a digit->letter change (utf8Encoding -> utf8|encoding, never the reverse),
//      yields each CJK character on its own, and lowercases every token with invariant (simple, per-character) mapping.
// The indexed word rule is the COMBINATION (indexWords). Every predicate below is the .NET char classification it replaces,
// evaluated per UTF-16 code unit exactly as .NET does, so a lone surrogate is never a letter and an astral character never
// survives step 1.
// No Node imports: this module runs unchanged in the browser.

import { toStoredLower } from './storedcase.js';

/** The longest token step 1 emits; a longer letter/digit run is truncated (TextTokenizer.MaxTokenChars). */
export const MAX_TOKEN_CHARS = 32;

/** The longest indexed word; applied to name words and query words (PreviewReader.MaxIndexedWordChars / CapWord). */
export const MAX_INDEXED_WORD_CHARS = 48;

// Per-code-unit classification bits, computed once for the whole BMP on first use (65,536 regex tests, a few ms) so the hot loops
// are a typed-array lookup rather than a regex per character.
const LETTER_OR_DIGIT = 1;   // char.IsLetterOrDigit: L* or Nd
const LETTER = 2;            // char.IsLetter: L*
const DIGIT = 4;             // char.IsDigit: Nd
const UPPER = 8;             // char.IsUpper: Lu
const LOWER = 16;            // char.IsLower: Ll
const BREAK = 32;            // char.IsPunctuation || IsControl || IsSymbol || IsWhiteSpace
const WHITE = 64;            // char.IsWhiteSpace

let classes = null;

function classTable() {
  if (classes) return classes;
  const table = new Uint8Array(65536);
  const letter = /\p{L}/u, digit = /\p{Nd}/u, upper = /\p{Lu}/u, lower = /\p{Ll}/u;
  const brk = /[\p{P}\p{S}\p{Cc}]/u, space = /[\p{Zs}\p{Zl}\p{Zp}]/u;
  for (let c = 0; c < 65536; ++c) {
    // A lone surrogate is none of these in .NET; the regexes agree (a lone surrogate matches no property), but skip them outright.
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const s = String.fromCharCode(c);
    let bits = 0;
    if (letter.test(s)) bits |= LETTER | LETTER_OR_DIGIT;
    if (digit.test(s)) bits |= DIGIT | LETTER_OR_DIGIT;
    if (upper.test(s)) bits |= UPPER;
    if (lower.test(s)) bits |= LOWER;
    // .NET's IsWhiteSpace is Zs/Zl/Zp plus U+0009..U+000D and U+0085 (all of which are also Cc, hence breaks either way).
    if (space.test(s) || (c >= 0x09 && c <= 0x0d) || c === 0x85) bits |= WHITE | BREAK;
    if (brk.test(s)) bits |= BREAK;
    table[c] = bits;
  }
  classes = table;
  return table;
}

/** char.IsLetterOrDigit for one UTF-16 code unit. */
export function isLetterOrDigit(code) { return (classTable()[code] & LETTER_OR_DIGIT) !== 0; }
/** char.IsLetter for one UTF-16 code unit. */
export function isLetter(code) { return (classTable()[code] & LETTER) !== 0; }
/** char.IsDigit (Unicode Nd) for one UTF-16 code unit. */
export function isDigit(code) { return (classTable()[code] & DIGIT) !== 0; }
/** char.IsWhiteSpace for one UTF-16 code unit. */
export function isWhiteSpace(code) { return (classTable()[code] & WHITE) !== 0; }
/** char.IsUpper for one UTF-16 code unit. */
export function isUpper(code) { return (classTable()[code] & UPPER) !== 0; }
/** char.IsLower for one UTF-16 code unit. */
export function isLower(code) { return (classTable()[code] & LOWER) !== 0; }

/** .NET string.Trim(): removes char.IsWhiteSpace code units from both ends (JS trim() differs on U+0085 and U+FEFF). */
export function netTrim(s) {
  let start = 0, end = s.length;
  while (start < end && isWhiteSpace(s.charCodeAt(start))) ++start;
  while (end > start && isWhiteSpace(s.charCodeAt(end - 1))) --end;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

/** .NET string.TrimStart(). */
export function netTrimStart(s) {
  let start = 0;
  while (start < s.length && isWhiteSpace(s.charCodeAt(start))) ++start;
  return start === 0 ? s : s.slice(start);
}

/** .NET string.TrimEnd(). */
export function netTrimEnd(s) {
  let end = s.length;
  while (end > 0 && isWhiteSpace(s.charCodeAt(end - 1))) --end;
  return end === s.length ? s : s.slice(0, end);
}

/** The engine's case table (AmbientTypes' PortableCase): simple, per-code-point lower-casing, the same on every host — never the browser's own full mapping. */
export function toLowerInvariant(s) { return toStoredLower(s); }

/**
 * TextTokenizer.Tokenize: maximal runs of letters/digits, LOWERCASED, each truncated to MAX_TOKEN_CHARS.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (!text) return [];
  const table = classTable();
  const tokens = [];
  let token = '';
  for (let i = 0; i < text.length; ++i) {
    const c = text.charCodeAt(i);
    if (table[c] & LETTER_OR_DIGIT) {
      if (token.length < MAX_TOKEN_CHARS) token += toStoredLower(text[i]);
    } else if (token.length > 0) {
      tokens.push(token);
      token = '';
    }
  }
  if (token.length > 0) tokens.push(token);
  return tokens;
}

/**
 * TextTokenizer.Words: the letter/digit runs of `text`, CASE PRESERVED, each capped at MAX_TOKEN_CHARS, joined by single spaces.
 * @param {string} text
 * @returns {string}
 */
export function textWords(text) {
  if (!text) return '';
  const table = classTable();
  const words = [];
  let start = -1;
  for (let i = 0; i <= text.length; ++i) {
    const inRun = i < text.length && (table[text.charCodeAt(i)] & LETTER_OR_DIGIT) !== 0;
    if (inRun) { if (start < 0) start = i; continue; }
    if (start >= 0) {
      // Truncated, not split: the extra characters of an over-long run are dropped (the next run starts a new token).
      words.push(i - start > MAX_TOKEN_CHARS ? text.slice(start, start + MAX_TOKEN_CHARS) : text.slice(start, i));
      start = -1;
    }
  }
  return words.join(' ');
}

// FullTextValue's CJK test, including every surrogate (a surrogate pair is one astral character, handled on its own).
// Parser version "1" (the engine's current): each block's upper end is inclusive, so U+2FDF, U+4DBF, U+9FFF and U+FAFF are words of their own.
function isAsian(c) {
  return (c >= 0x2e80 && c <= 0x2fdf)
    || (c >= 0x3000 && c < 0x3100)
    || (c >= 0x3400 && c <= 0x4dbf)
    || (c >= 0x4e00 && c <= 0x9fff)
    || (c >= 0xf900 && c <= 0xfaff)
    || (c >= 0xd800 && c <= 0xdfff);
}

/**
 * FullTextValue.ParseWords, ported line for line: the engine's word splitter and lowercaser.
 * @param {string} s
 * @returns {string[]}
 */
export function parseWords(s) {
  const words = [];
  splitWords(s, (start, end) => words.push(toLowerInvariant(s.slice(start, end))));
  return words;
}

/**
 * FullTextValue.ParseTokens: the words of `s` as parseWords splits and lowers them, each with where it stands in `s` (UTF-16 offsets), for a caller
 * that marks the text a word came from (the KWIC, the viewer). One splitter with parseWords, so the two can never disagree.
 * @param {string} s
 * @returns {{ word: string, start: number, length: number }[]}
 */
export function parseTokens(s) {
  const tokens = [];
  splitWords(s, (start, end) => tokens.push({ word: toLowerInvariant(s.slice(start, end)), start, length: end - start }));
  return tokens;
}

// The splitter behind parseWords and parseTokens: calls `emit(start, end)` for each word, in order.
function splitWords(s, emit) {
  if (!s) return;
  const table = classTable();
  let wordStart = -1;
  let chars;
  let offset;
  for (offset = 0; offset < s.length; ++offset) {
    const c = s.charCodeAt(offset);
    const bits = table[c];
    // A CASE CHANGE inside a word is a boundary: lower -> upper, or the end of an acronym run (upper followed by upper-then-lower).
    const caseChange = (bits & UPPER) !== 0 && offset > wordStart + 1
      && ((table[s.charCodeAt(offset - 1)] & LOWER) !== 0
        || ((table[s.charCodeAt(offset - 1)] & UPPER) !== 0 && offset + 1 < s.length && (table[s.charCodeAt(offset + 1)] & LOWER) !== 0));
    // A DIGIT-TO-LETTER change is a boundary too; letter-to-digit deliberately is not (utf8, x64, covid19 stay whole).
    const digitToLetter = (bits & LETTER) !== 0 && offset > wordStart + 1 && (table[s.charCodeAt(offset - 1)] & DIGIT) !== 0;
    if (caseChange || digitToLetter) {
      emit(wordStart + 1, offset);
      wordStart = offset - 1;
    }
    if (bits & BREAK) {
      chars = offset - wordStart;
      ++wordStart;
      if (chars > 1) emit(wordStart, offset);
      wordStart = offset;
    } else if (isAsian(c)) {
      // A surrogate PAIR is one character and is indexed as one; a lone surrogate is not a character and yields no term.
      const high = c >= 0xd800 && c <= 0xdbff;
      const next = offset + 1 < s.length ? s.charCodeAt(offset + 1) : 0;
      const width = high && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
      chars = offset - wordStart;
      ++wordStart;
      if (chars > 1) emit(wordStart, offset);
      const surrogate = c >= 0xd800 && c <= 0xdfff;
      if (width === 2 || !surrogate) emit(offset, offset + width);
      offset += width - 1;
      wordStart = offset;
    }
  }
  chars = offset - wordStart;
  ++wordStart;
  if (chars > 1) emit(wordStart, offset);
}

/** PreviewReader.CapWord: truncates one word to MAX_INDEXED_WORD_CHARS. */
export function capWord(word) {
  return word.length > MAX_INDEXED_WORD_CHARS ? word.slice(0, MAX_INDEXED_WORD_CHARS) : word;
}

/**
 * THE indexed word rule: TextTokenizer.Words then FullTextValue.ParseWords (then CapWord, a no-op after the 32-char cap).
 * The indexer uses it for SearchText, Headings.N and Name; the browser uses it on every query term aimed at a word field.
 * @param {string} text
 * @returns {string[]}
 */
export function indexWords(text) {
  if (!text) return [];
  return parseWords(textWords(text)).map(capWord);
}

/**
 * The words a query term aimed at a word field must ALL match (implicit AND). Deliberately the same rule as indexWords rather
 * than the model's bare ParseWords, so a term pasted verbatim out of a document always tokenizes to words the index holds
 * (they differ only for over-long runs and characters that are neither letters/digits nor breaks, e.g. U+00B2 or an emoji).
 * @param {string} term the escape-decoded term
 * @returns {string[]}
 */
export function queryWords(term) {
  return indexWords(term);
}
