/**
 * <pitch>
 * Keyword-in-context for a hit, and the terms a query's matches are marked by (the header comment below).
 * </pitch>
 * <pledge>
 * `positiveTerms(parse, { stems })` is what KWIC and every mark use: the query's terms not under a NOT, a phrase one term, a wildcard a matcher,
 * and (2026-11-02) a stemmed bare word each form it was searched by, so what is marked is what matched. `capture` / `fit` / `kwic` and
 * `matchSpans` read text by the indexer's tokenizer and return structure, never HTML.
 * </pledge>
 * <plan>
 * One tokenizer pass over at most MAX_SCAN_CHARS characters; `fit` chooses what shows in a width as KwicFormat.Fit does.
 * </plan>
 */
// Keyword-in-context for a hit (port of Kwic + KwicFormat): the words around the first occurrences of the query's positive terms, taken
// from the PIECE'S OWN TEXT — never its file, which would quote a different part of the document than the part that matched.
// Capture is width-agnostic (up to MAX_KEYWORDS occurrences in text order, CONTEXT_WORDS words either side, groups that touch merged);
// fit() then chooses what shows in `width` characters exactly as KwicFormat.Fit does — as many keywords as fit at one word of context,
// then the context widened symmetrically — but returns a STRUCTURE a panel renders (text runs, marked runs, elision gaps), not HTML.
// Matching is THE QUERY'S: the text is read by the indexer's tokenizer (parseTokens) and a term matches the words the query matched — a word term
// a word, a phrase (a term of several words) its words in a row, marked as ONE span, a wildcard term (wildcardTerm) a word its pattern fits.
// With no occurrence the leading words are returned and hasKeyword is false.

import { plainText } from '../../session/entries.js';
import { parseWords, parseTokens } from '../../shared/words.js';
import { WildcardPattern } from '../../shared/wildcard.js';

export const MAX_KEYWORDS = 3;
export const CONTEXT_WORDS = 8;
export const LEADING_WORDS = 24;
export const DEFAULT_WIDTH = 160;
/** A piece longer than this is scanned only this far (the model's MaxScanChars). */
export const MAX_SCAN_CHARS = 4 * 1024 * 1024;
const ELLIPSIS = '…';

/**
 * A wildcard as a highlight term: `{ type: 'wildcard', text, pattern }`, `pattern` lowered (highlighting is case-insensitive). KWIC and the viewer mark
 * every WORD of the text (by the indexer's tokenizer) that the pattern matches — the words the wildcard found — rather than its literal pieces.
 * @param {string} patternText  in the conditions' syntax
 */
export function wildcardTerm(patternText) {
  return Object.freeze({ type: 'wildcard', text: String(patternText), pattern: WildcardPattern.parse(patternText).lowered() });
}

/** Whether a highlight term is a wildcard matcher (wildcardTerm) rather than a string. */
export const isWildcardTerm = (t) => t !== null && typeof t === 'object' && t.type === 'wildcard';

/**
 * The positive (non-negated) terms of a query tree, distinct as the tokenizer reads them, in first-seen order — what KWIC and the reader mark.
 * A phrase is ONE term, its words joined by a space (KWIC marks it where its words stand in a row, as the query matched it); a wildcard its matcher;
 * a proximity each of its words, a term of its own (they need not stand in a row), a wildcard word its matcher.
 * @param {object} root  a parse tree (parser.js), or a parse (`{ rank, query }`): the ranking terms, then the boolean query — since 2026-10-22 the
 *   `root` alone may not hold the ranking terms (they only order a boolean query that has a positive part)
 * @param {{ stems?: { word: string, words: string[] }[] }} [options]  (2026-11-02) the expansions the query was searched by (`session.query`'s
 *   `stems`): a BARE word with one stands for its FORMS, each a term of its own (a bare term, a proximity's bare slot, a phrase's bare slot — whose
 *   phrase is then its words apart, as a proximity's are), so what is marked is what matched; a quoted word stays itself
 */
export function positiveTerms(root, options = {}) {
  const forms = formsByWord(options.stems);
  const formsOf = (w) => { const f = forms.get(parseWords(w)[0] ?? w); return f && f.size > 1 ? [...f] : null; };
  if (root && !root.type && (Array.isArray(root.rank) || 'query' in root)) {
    root = { type: 'or', children: [...(root.rank ?? []), ...(root.query ? [root.query] : [])] };
  }
  const ordered = [];
  const seen = new Set();
  const add = (t) => {
    const key = parseWords(t).join(' ');
    if (key.length > 0 && !seen.has(key)) { seen.add(key); ordered.push(t); }
  };
  const addWildcard = (pattern) => {
    if (!seen.has(`*${pattern}`)) { seen.add(`*${pattern}`); ordered.push(wildcardTerm(pattern)); }
  };
  const walk = (node, negated, depth) => {
    if (!node || depth > 512) return;
    switch (node.type) {
      case 'term':
        if (!negated) { const f = node.quoted ? null : formsOf(node.term); if (f) f.forEach(add); else add(node.term); }
        break;
      case 'phrase':
        if (negated) break;
        // A phrase one of whose bare words was stemmed matched any of its forms there: its words are marked apart, as a proximity's are.
        if (node.bare?.some((b, k) => b && formsOf(node.words[k]))) node.words.forEach((w, k) => { const f = node.bare[k] ? formsOf(w) : null; if (f) f.forEach(add); else add(w); });
        else add(node.words.join(' '));
        break;
      case 'near':
        // A proximity's wildcard word (`like`, OPROX/UPROX) marks the words it matches, as a wildcard term does; a stemmed bare word its forms.
        if (!negated) {
          node.words.forEach((w, k) => {
            if (node.like?.[k]) { addWildcard(w); return; }
            const f = node.bare?.[k] ? formsOf(w) : null;
            if (f) f.forEach(add); else add(w);
          });
        }
        break;
      case 'wildcard':
        // A wildcard is a MATCHER, not a string: it marks the words it matches (see wildcardTerm), where the model marks its literal pieces.
        if (!negated) addWildcard(node.pattern);
        break;
      case 'not': walk(node.child, true, depth + 1); break;   // anything under a NOT is excluded from highlighting
      case 'and': case 'or': for (const c of node.children) walk(c, negated, depth + 1); break;
    }
  };
  walk(root, false, 0);
  return ordered;
}

// Each expanded word's forms, joined across the fields it was searched in (a mark does not know which field its text came from).
function formsByWord(stems) {
  const out = new Map();
  for (const x of Array.isArray(stems) ? stems : []) {
    if (!x || typeof x.word !== 'string' || !Array.isArray(x.words)) continue;
    let set = out.get(x.word);
    if (!set) out.set(x.word, set = new Set([x.word]));
    for (const w of x.words) if (typeof w === 'string' && w.length > 0) set.add(w);
  }
  return out;
}

/**
 * The KWIC of a piece: `fit(capture(plainText(entry), terms), width)`.
 * @param {object} piece  a session entry
 * @param {string[]} terms
 * @param {{ width?: number }} [options]
 */
export function kwic(piece, terms, options = {}) {
  return kwicOfText(plainText(piece), terms, options);
}

/** The KWIC of plain text. */
export function kwicOfText(text, terms, options = {}) {
  const content = String(text ?? '');
  const truncated = content.length > MAX_SCAN_CHARS;
  return fit(capture(truncated ? content.slice(0, MAX_SCAN_CHARS) : content, terms, truncated), options.width ?? DEFAULT_WIDTH);
}

/**
 * The width-agnostic capture: `{ tokens: [{ text, isKeyword, trailingGap, matches: [[start, length], …] }], hasKeyword, leadingElided,
 * trailingElided }`.
 */
export function capture(content, terms, truncated = false) {
  const units = unitsOf(content, matchSpans(content, terms));
  if (units.length === 0) return { tokens: [], hasKeyword: false, leadingElided: false, trailingElided: false };
  const keywordAt = [];
  for (let i = 0; i < units.length && keywordAt.length < MAX_KEYWORDS; ++i) if (units[i].isKeyword) keywordAt.push(i);
  if (keywordAt.length === 0) {
    // No keyword: keep the head so the row still says something about the piece.
    const take = Math.min(LEADING_WORDS, units.length);
    return { tokens: units.slice(0, take), hasKeyword: false, leadingElided: false, trailingElided: take < units.length || truncated };
  }
  const tokens = [];
  let emittedThrough = -1;
  let leadingElided = false;
  for (const at of keywordAt) {
    let from = Math.max(0, at - CONTEXT_WORDS);
    const to = Math.min(units.length - 1, at + CONTEXT_WORDS);
    if (emittedThrough < 0) leadingElided = from > 0;
    else if (from > emittedThrough + 1) { if (tokens.length > 0) tokens[tokens.length - 1] = { ...tokens[tokens.length - 1], trailingGap: true }; }
    else from = emittedThrough + 1;   // windows touch or overlap: continue the same group with no gap marker
    for (let i = from; i <= to; ++i) if (i > emittedThrough) tokens.push(units[i]);
    emittedThrough = Math.max(emittedThrough, to);
  }
  return { tokens, hasKeyword: true, leadingElided, trailingElided: emittedThrough < units.length - 1 || truncated };
}

/**
 * Where the terms occur in `content`: `[[start, end], …]` character spans in text order, none overlapping — the text read by the indexer's tokenizer,
 * a word term matching a word, a phrase its words in a row, a wildcard term a word its pattern matches (Kwic.Matches). The longest term starting at a
 * word wins.
 * @param {string} content
 * @param {(string|object)[]} terms  strings (one word, or a phrase's several) and wildcard terms
 */
export function matchSpans(content, terms) {
  const spans = [];
  const text = String(content ?? '');
  const sequences = [];
  const patterns = [];
  for (const t of terms ?? []) {
    if (isWildcardTerm(t)) patterns.push(t.pattern);
    else if (typeof t === 'string') { const words = parseWords(t); if (words.length > 0) sequences.push(words); }
  }
  if (text.length === 0 || (sequences.length === 0 && patterns.length === 0)) return spans;
  const words = parseTokens(text);
  for (let i = 0; i < words.length;) {
    let longest = patterns.some((p) => p.isMatch(words[i].word)) ? 1 : 0;
    for (const sequence of sequences) {
      if (sequence.length <= longest || i + sequence.length > words.length) continue;
      let all = true;
      for (let k = 0; k < sequence.length && all; ++k) all = words[i + k].word === sequence[k];
      if (all) longest = sequence.length;
    }
    if (longest === 0) { ++i; continue; }
    const last = words[i + longest - 1];
    spans.push([words[i].start, last.start + last.length]);
    i += longest;
  }
  return spans;
}

// The content's whitespace-delimited words (control characters counting as whitespace) as KWIC units, each word whole with its punctuation; a match
// that runs over several words (a phrase) makes them ONE keyword unit, its words joined by single spaces, so it is shown and counted as one term.
function unitsOf(content, spans) {
  const words = [];
  const re = /[^\s\u0000-\u001f\u007f-\u009f]+/gu;   // separators: whitespace and control characters
  for (let m; (m = re.exec(content)) !== null;) words.push([m.index, m.index + m[0].length]);
  const units = [];
  let s = 0;
  for (let w = 0; w < words.length;) {
    while (s < spans.length && spans[s][1] <= words[w][0]) ++s;
    if (s >= spans.length || spans[s][0] >= words[w][1]) {
      units.push({ text: content.slice(words[w][0], words[w][1]), isKeyword: false, trailingGap: false, matches: [] });
      ++w;
      continue;
    }
    // The words the run of spans covers, from this word to the one holding the end of the last span that begins before the unit ends.
    let last = w;
    const covered = [];
    for (; s < spans.length && spans[s][0] < words[last][1]; ++s) {
      covered.push(spans[s]);
      while (last + 1 < words.length && words[last + 1][0] < spans[s][1]) ++last;
    }
    let text = '';
    const offsets = [];
    for (let k = w; k <= last; ++k) {
      if (k > w) text += ' ';
      offsets.push(text.length - words[k][0]);   // added to a content offset inside word k, gives its offset in `text`
      text += content.slice(words[k][0], words[k][1]);
    }
    const at = (offset, end) => {
      for (let k = w; k <= last; ++k) if (offset >= words[k][0] && (end ? offset <= words[k][1] : offset < words[k][1])) return offset + offsets[k - w];
      return end ? text.length : 0;
    };
    const matches = covered.map(([start, end]) => { const from = at(Math.max(start, words[w][0]), false); return [from, Math.max(0, at(Math.min(end, words[last][1]), true) - from)]; });
    units.push({ text, isKeyword: true, trailingGap: false, matches });
    w = last + 1;
  }
  return units;
}
/**
 * Fits a capture into `width` characters. Returns
 * `{ parts: [{ text } | { text, mark: true } | { text: '…', gap: true }], text, hasKeyword, length }` — `text` is the same line as a plain
 * string (no marks), `length` its character count (never more than width, except that a single over-long word is hard-truncated).
 */
export function fit(snippet, width = DEFAULT_WIDTH) {
  const empty = { parts: [], text: '', hasKeyword: false, length: 0 };
  if (!(width > 0) || !snippet || snippet.tokens.length === 0) return empty;
  if (!snippet.hasKeyword) return finish(fitLeading(snippet, width), false, width);
  const groups = groupsOf(snippet);
  if (groups.length === 0) return finish(fitLeading(snippet, width), false, width);
  // Candidates are (keywords shown) × (context radius), both small and monotone: take as many keywords as fit at one word of context,
  // then spend what room is left widening the context symmetrically.
  const minimal = render(snippet, groups, 1, 1);
  if (measure(minimal) > width) return finish(minimal, true, width);   // not even one minimum form fits: truncate it rather than show nothing
  let shown = 1;
  let best = minimal;
  for (let candidate = 2; candidate <= groups.length; ++candidate) {
    const line = render(snippet, groups, candidate, 1);
    if (measure(line) > width) break;
    shown = candidate; best = line;
  }
  for (let radius = 2; radius <= CONTEXT_WORDS; ++radius) {
    const line = render(snippet, groups, shown, radius);
    if (measure(line) > width) break;
    best = line;
  }
  return finish(best, true, width);
}

// One group per keyword: from just after the previous keyword (or a gap) to just before the next keyword, so growing a radius never steals
// another keyword's words.
function groupsOf(snippet) {
  const tokens = snippet.tokens;
  const keywords = [];
  tokens.forEach((t, i) => { if (t.isKeyword) keywords.push(i); });
  return keywords.map((at) => {
    let first = 0;
    for (let i = at - 1; i >= 0; --i) if (tokens[i].isKeyword || tokens[i].trailingGap) { first = i + 1; break; }
    let last = tokens.length - 1;
    for (let i = at; i < tokens.length; ++i) {
      if (i > at && tokens[i].isKeyword) { last = i - 1; break; }
      if (tokens[i].trailingGap) { last = i; break; }
    }
    return { keywordIndex: at, first, last };
  });
}

function render(snippet, groups, shown, radius) {
  const tokens = snippet.tokens;
  const parts = [];
  let emittedThrough = -1;
  for (let g = 0; g < shown && g < groups.length; ++g) {
    const group = groups[g];
    let from = Math.max(group.first, group.keywordIndex - radius);
    const to = Math.min(group.last, group.keywordIndex + radius);
    if (g > 0) from = Math.max(from, emittedThrough + 1);
    const gapBefore = g === 0 ? snippet.leadingElided || from > 0 : from > emittedThrough + 1 || tokens[emittedThrough].trailingGap;
    if (g === 0) { if (gapBefore) parts.push({ text: ELLIPSIS, gap: true }, { text: ' ' }); }
    else if (gapBefore) parts.push({ text: ' ' }, { text: ELLIPSIS, gap: true }, { text: ' ' });
    else parts.push({ text: ' ' });
    for (let i = from; i <= to; ++i) {
      if (i > from) parts.push({ text: ' ' });
      pushToken(parts, tokens[i]);
    }
    emittedThrough = to;
  }
  if (emittedThrough >= 0 && (emittedThrough < tokens.length - 1 || snippet.trailingElided)) parts.push({ text: ' ' }, { text: ELLIPSIS, gap: true });
  return parts;
}

// Marks ONLY the matched spans, so the punctuation a word was written with stays outside the mark.
function pushToken(parts, token) {
  if (!token.isKeyword || token.matches.length === 0) { parts.push({ text: token.text }); return; }
  let at = 0;
  for (const [start, length] of token.matches) {
    if (start > at) parts.push({ text: token.text.slice(at, start) });
    parts.push({ text: token.text.slice(start, start + length), mark: true });
    at = start + length;
  }
  if (at < token.text.length) parts.push({ text: token.text.slice(at) });
}

function fitLeading(snippet, width) {
  const tokens = snippet.tokens;
  const parts = [];
  let used = 0;
  for (let i = 0; i < tokens.length; ++i) {
    const word = tokens[i].text;
    const add = (used === 0 ? 0 : 1) + word.length;
    // Leave room for the " …" that says more text followed, unless this is the last word and nothing was elided.
    const last = i === tokens.length - 1 && !snippet.trailingElided;
    if (used + add + (last ? 0 : 2) > width) break;
    if (used !== 0) { parts.push({ text: ' ' }); ++used; }
    parts.push({ text: word });
    used += word.length;
    if (last) return parts;
  }
  if (used === 0) return [{ text: tokens[0].text }];
  parts.push({ text: ' ' }, { text: ELLIPSIS, gap: true });
  return parts;
}

function measure(parts) { return parts.reduce((n, p) => n + p.text.length, 0); }

// Merges adjacent plain runs and hard-truncates past the width, ending in an ellipsis so the cut is visible.
function finish(parts, hasKeyword, width) {
  let out = [];
  if (measure(parts) <= width) out = parts;
  else {
    let length = 0;
    const room = Math.max(0, width - 1);   // the cut is shown as a trailing ellipsis
    for (const p of parts) {
      if (length + p.text.length > room) {
        const text = p.text.slice(0, room - length);
        if (text) out.push({ ...p, text });
        break;
      }
      out.push(p);
      length += p.text.length;
    }
    out.push({ text: ELLIPSIS, gap: true });
  }
  const merged = [];
  for (const p of out) {
    const prev = merged[merged.length - 1];
    if (prev && !prev.mark && !prev.gap && !p.mark && !p.gap) prev.text += p.text;
    else merged.push({ ...p });
  }
  out = merged;
  return { parts: out, text: out.map((p) => p.text).join(''), hasKeyword, length: out.reduce((n, p) => n + p.text.length, 0) };
}
