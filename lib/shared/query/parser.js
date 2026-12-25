// Parses a human-typed query into RANKING TERMS and a BOOLEAN QUERY, or reports the FIRST error with its character position. The language is
// ../../../../../docs/QUERY_LANGUAGE.md (one specification for this parser, the explorer's QueryParser and its WordQuery), and every case of
// docs/QUERY_LANGUAGE.cases.json is run against this file (test/unit/query-conformance.test.js).
// NEVER THROWS: every malformed intermediate state of a live-typed query is a positioned failure the search line renders inline.
// (2026-11-11) `parseLog` parses a second language with the same tokens and grammar, the LOG query language (../../../../../docs/LOG_QUERY_LANGUAGE.md,
// tracked apart; its cases run in test/unit/log-query-conformance.test.js): AND always, ranking only when asked, `=` as `:`, and comparisons
// (`<`, `>`, `<=`, `>=`, `!=`); nothing of it reaches `parse`.
//
// Tokens: whitespace separates; `(` and `)` are tokens; a quoted string is one token; a bare run is everything else up to whitespace, a
// parenthesis or a quote. Inside either a backslash introduces an escape (text.js). `field:value` is one token when the part before the first
// ':' is a field path (a non-empty run of ASCII letters, digits, `. _ @ -`); otherwise the colon is part of the bare run.
// KEYWORDS are `AND`, `OR`, `NOT`, `RANK` and its alias `WITH`, `WEIGHT` and `TOP`, and only when the token is EXACTLY that text: all capitals, a whole bare run, not
// quoted, not escaped, not field-scoped. `and`, `Not`, `"AND"`, `AND`, `x:AND` and `AND-gate` are terms.
// TERMS go through the indexer's tokenizer (words.js): a bare run is its words, each a term of its own; a quoted string is a PHRASE of its words
// (one word: that word); a field-scoped term follows its field (a word field as above, a value field keeps the whole value exactly); a term
// with no word in it (all punctuation) is kept as written and matches nothing.
// WILDCARDS: in a BARE run an unescaped `*` is any run of characters (an escaped one, `*`, is a literal star; quoted, a star is punctuation).
// Aimed at words, the run splits at the tokenizer's breaks except a star, and a piece holding a star is ONE lowercased wildcard (no case split
// inside it); aimed at a whole-value field, the whole decoded value is the pattern, case kept. A pattern is written in the conditions' syntax (`*`
// any run, `\*` a literal star, `\\` a backslash; src/shared/wildcard.js). A wildcard with no other text is an error at its first star.
// TWO PARTS: the terms before the first `AND`, `OR`, `NOT` or `(` are ranking terms; after `RANK` / `WITH` every term up to
// the next keyword or parenthesis is a ranking term, wherever it stands (and out of the boolean query). The keyword that begins the boolean query sets its DEFAULT JOINER (`OR` → OR, anything else
// AND) and adds nothing else; a query that starts with `AND` or `OR` is boolean only, and not ranked unless a RANK term exists. Precedence in
// the boolean query: NOT, then AND, then OR; parentheses group and are kept as structure; a one-operand AND/OR collapses; a bare run's words
// splice into the surrounding AND (under an OR default they stay an AND of their own).
// (2026-10-22) `WEIGHT v` is RANK with a weight (v digits 1..9999; a ranking term of weight other than 1 carries `weight`). `TOP n` (digits
// 1..2147483647), anywhere outside parentheses and at most once, is taken out before anything else is read and keeps the first n records of the
// result (`top`). A quoted string followed DIRECTLY by `/n` or `@n` (then whitespace, a parenthesis or the end) is a PROXIMITY: its words within n
// consecutive positions, in order for `/`, in any order for `@` (ordered with n its word count is the phrase; one word is that word). A quoted
// string followed directly by `:` and a value is a field scope whose path is the quoted text (`"Murder Weapons":gun`).
// (2026-10-23) In a bare run an unescaped `?` is a wildcard character too, exactly one character, wherever `*` is one — except a `?` that ENDS a
// piece and is that piece's only wildcard, which stays punctuation so a pasted question finds its words (`fail?` is the word `fail`; on a value
// field `Title:What?` is the exact value). A QUOTED run with no break and no wildcard, then one unescaped `?` (`"fail?"`), is that one wildcard word
// on a word field, how the trailing `?` is written as a wildcard; any other quoted string is as before, and a value field's stays exact. `OPROX n` and `UPROX n` (keywords) are the proximity written as a prefix: every term after n up to the
// next keyword, parenthesis or the end gives it SLOTS in order (a bare run its words and wildcards, a quoted string its words), all in one field;
// a slot may be a wildcard. The whole proximity is ONE term: it does not end the ranking terms or a RANK/WEIGHT run. It reduces as the quoted form
// does (one slot: that word or wildcard; ordered, no wildcard, range its slot count: the phrase).
//
// Nodes:  { type: 'term', field: string|null, term: string, quoted?: true }  { type: 'phrase', field: string|null, words: string[], bare?: boolean[] }
//         { type: 'wildcard', field: string|null, pattern: string }
//         { type: 'near', field: string|null, words: string[], range: number, ordered: boolean, like?: boolean[], bare?: boolean[] }
//         (`like`, one flag per word, only when some word is a wildcard in the conditions' syntax)
//         { type: 'and'|'or', children: Node[] }  { type: 'not', child: Node }
//         (a ranking term may also carry `weight: number`, never 1)
// Result: { ok: true, root, rank, query, ranked, top }  |  { ok: false, error: string, position: number }
//   rank, query, ranked, top are the spec's parsed form (section 7; top null when there is no TOP). root is the same query as ONE SET EXPRESSION
//   (section 5), for the evaluator and every consumer that answers sets: the boolean query itself when it has a positive part (the ranking terms
//   only order it); else `(rank₁ OR … OR rankₙ) AND NOT x₁ AND … AND NOT xₘ`, the exclusions being the boolean query's top-level NOT conjuncts.

import { ESCAPE, isWhiteSpace, isKeyword, readEscape, quote } from './text.js';
import { parseWords as sharedParseWords, toLowerInvariant } from '../words.js';
import { STAR, QUESTION, PATTERN_ESCAPE, patternQueryText, WildcardPattern } from '../wildcard.js';

/**
 * Parenthesis / NOT nesting accepted before a query is rejected as too deep (the recursion guard for fuzzed input). 12 since 2026-12-10 (256 before), as
 * every engine's (QueryParser.MaxNestingDepth): a clause then nests at most 28 deep, the deepest the server's routes write (docs/QUERY_LANGUAGE.md section 6).
 */
export const MAX_NESTING_DEPTH = 12;

/** The model's default word-indexed paths, used when no index is supplied to say which fields hold words. */
export function defaultIsWordField(path) { return path === 'SearchText' || path === 'Name' || /^Headings\.\d+$/.test(path); }

// (2026-11-02) A term written QUOTED carries `quoted: true`, and a phrase or proximity some of whose words were written BARE (a prefix proximity's
// terms) carries `bare`, one flag per word: stemming (an explorer setting) expands bare words only, so a quoted word or phrase stays as written.
export const term = (field, value, quoted) => Object.freeze(quoted ? { type: 'term', field: field ?? null, term: value, quoted: true } : { type: 'term', field: field ?? null, term: value });
export const phrase = (field, words, bare) => Object.freeze(bare?.some(Boolean)
  ? { type: 'phrase', field: field ?? null, words: Object.freeze([...words]), bare: Object.freeze(bare.map(Boolean)) }
  : { type: 'phrase', field: field ?? null, words: Object.freeze([...words]) });
export const wildcard = (field, pattern) => Object.freeze({ type: 'wildcard', field: field ?? null, pattern });
export const near = (field, words, range, ordered, like, bare) => {
  const node = { type: 'near', field: field ?? null, words: Object.freeze([...words]), range, ordered: !!ordered };
  if (like?.some(Boolean)) node.like = Object.freeze(like.map(Boolean));
  if (bare?.some(Boolean)) node.bare = Object.freeze(bare.map(Boolean));
  return Object.freeze(node);
};
export const and = (children) => Object.freeze({ type: 'and', children: Object.freeze([...children]) });
export const or = (children) => Object.freeze({ type: 'or', children: Object.freeze([...children]) });
export const not = (child) => Object.freeze({ type: 'not', child });
/** (2026-11-11) A comparison of the LOG query language (docs/LOG_QUERY_LANGUAGE.md): `op` one of `>`, `>=`, `<`, `<=`; `quoted` only when written quoted. */
export const compare = (field, op, value, quoted) => Object.freeze(quoted ? { type: 'compare', field, op, value, quoted: true } : { type: 'compare', field, op, value });

class ParseError extends Error {
  constructor(message, position) { super(message); this.position = position; }
}

/** The largest proximity range and WEIGHT (docs/QUERY_LANGUAGE.md §3, §4). */
export const MAX_PROXIMITY_RANGE = 9999;
export const MAX_WEIGHT = 9999;
/** The largest TOP: a 32-bit signed integer's largest value, as the model's parsers hold it. */
export const MAX_TOP = 2147483647;

const T_TERM = 'Term', T_AND = 'And', T_OR = 'Or', T_NOT = 'Not', T_RANK = 'Rank', T_WEIGHT = 'Weight', T_TOP = 'Top', T_OPROX = 'Oprox', T_UPROX = 'Uprox', T_LPAREN = 'LParen', T_RPAREN = 'RParen', T_END = 'End';
const KEYWORD_KINDS = Object.freeze({ AND: T_AND, OR: T_OR, NOT: T_NOT, RANK: T_RANK, WITH: T_RANK, WEIGHT: T_WEIGHT, TOP: T_TOP, OPROX: T_OPROX, UPROX: T_UPROX });
// A token that stands for one term: a term, or a proximity's keyword, whose terms after it make one term with it.
const isTermStart = (k) => k === T_TERM || k === T_OPROX || k === T_UPROX;

const isBreak = (c) => isWhiteSpace(c) || c === '(' || c === ')' || c === '"';
const isFieldPathChar = (c) => /[A-Za-z0-9._@-]/.test(c);
export function isFieldPath(s) {
  if (!s || s.length === 0) return false;
  for (const c of s) if (!isFieldPathChar(c)) return false;
  return true;
}

/**
 * Parses `queryText` as a BOOLEAN-ONLY query, as if it began with `AND`: no ranking terms, terms side by side ANDed. For query text STORED in a
 * document (an `fdb-query:` link), written to mean exactly that before ranking terms existed (port of QueryParser.ParseBooleanOnly).
 * An error's position is in `queryText` itself. Never throws.
 * (2026-10-22) Text that begins (a `TOP n` before it aside) with `RANK`, `WITH` or `WEIGHT` is read AS WRITTEN: it asks for ranking terms, and the
 * `AND` reading would refuse it as a dangling `AND`.
 */
export function parseBooleanOnly(queryText, options = {}) {
  const lead = leadingKind(queryText);
  if (lead === T_RANK || lead === T_WEIGHT) return parse(queryText, options);
  if (lead === T_AND || lead === T_OR) {
    const already = parse(queryText, options);
    if (already.ok && !already.ranked) return already;   // it already says so
  }
  const prefix = 'AND ';
  const parsed = parse(prefix + (queryText ?? ''), options);
  return parsed.ok ? parsed : { ok: false, error: parsed.error, position: Math.max(0, parsed.position - prefix.length) };
}

// The kind of the first token of `queryText`, a leading `TOP` and the token after it skipped; null when it cannot be tokenized (the prefixed parse
// then reports the error) or holds nothing.
function leadingKind(queryText) {
  if (typeof queryText !== 'string') return null;
  let tokens;
  try { tokens = tokenize(queryText); } catch { return null; }
  const at = tokens[0].kind === T_TOP ? 2 : 0;
  return tokens[Math.min(at, tokens.length - 1)].kind;
}

/**
 * (2026-11-11) Parses `queryText` in the LOG query language (docs/LOG_QUERY_LANGUAGE.md), which shares this parser's tokens, keywords and grammar and
 * differs in three things: operands with no keyword between them are always ANDed (a leading AND or OR says nothing) and nothing ranks unless
 * RANK, WITH or WEIGHT says so; a field takes `=` as it takes `:`, or a comparison instead (`<`, `>`, `<=`, `>=`, `!=`, the last NOT of the same term);
 * and an empty query is no error but every entry (`ok` with a null `root`). Never throws. The C# QueryParser.ParseLog is the model.
 * @param {string} queryText
 * @param {{ isWordField: (path: string|null) => boolean, parseWords?: (text: string) => string[] }} options
 *   isWordField: whether a field (null: no field) holds words, as the bound table's schema says (logquery.js LogTable.isWordField).
 */
export function parseLog(queryText, options) {
  const isWordField = options.isWordField;
  const parseWords = options.parseWords ?? sharedParseWords;
  const everything = (top) => ({ ok: true, root: null, rank: Object.freeze([]), query: null, ranked: false, top });
  if (typeof queryText !== 'string' || [...queryText].every(isWhiteSpace)) return everything(null);
  try {
    const { tokens, top } = takeTop(tokenize(queryText, true));
    if (tokens.length <= 1) return everything(top);
    // a field of null is no field: the log query's word rule is asked for it as for any field
    const state = { t: tokens, i: 0, fieldScope: null, isWordField, nullIsField: true, parseWords, rank: [], defaultOr: false };
    const first = tokens[0];
    if (first.kind === T_AND || first.kind === T_OR) {
      ++state.i;
      if (!isUnaryStart(peek(state).kind)) throw new ParseError(`dangling '${first.text}'`, first.position);
    }
    const query = isUnaryStart(peek(state).kind) ? parseOr(state, 0) : null;
    const rest = peek(state);
    if (rest.kind !== T_END) return { ok: false, error: `unexpected '${describe(rest)}'`, position: rest.position };
    const rank = Object.freeze([...state.rank]);
    const root = setExpression(rank, query);
    if (root === null) return { ok: false, error: 'empty query', position: 0 };
    return { ok: true, root, rank, query, ranked: rank.length > 0, top };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, error: e.message, position: e.position };
    return { ok: false, error: `could not parse query: ${e?.message ?? e}`, position: 0 };
  }
}

/**
 * Parses `queryText`, or returns a positioned failure. Never throws.
 * @param {string} queryText
 * @param {{ fieldScope?: string|null, isWordField?: (path: string) => boolean, parseWords?: (text: string) => string[] }} [options]
 *   fieldScope: the field the query is asked WITHIN (a scope's field), which decides whether a bare term is words or a whole value.
 *   isWordField: which field paths hold words — pass `index.isWordField.bind(index)`; defaults to SearchText, Name and Headings.N.
 */
export function parse(queryText, options = {}) {
  const fieldScope = options.fieldScope ?? null;
  const isWordField = options.isWordField ?? defaultIsWordField;
  const parseWords = options.parseWords ?? sharedParseWords;
  if (typeof queryText !== 'string' || [...queryText].every(isWhiteSpace)) {
    return { ok: false, error: 'empty query', position: 0 };
  }
  try {
    const { tokens, top } = takeTop(tokenize(queryText));
    if (tokens.length <= 1) return { ok: false, error: 'empty query', position: 0 };   // only the End sentinel remained
    const state = { t: tokens, i: 0, fieldScope, isWordField, parseWords, rank: [], defaultOr: false };
    const first = tokens[0].kind;
    const booleanOnly = first === T_AND || first === T_OR;
    // The ranking terms: every term before the first AND, OR, NOT or '(' (RANK terms are collected by peek wherever they stand).
    if (!booleanOnly) {
      for (let guard = 0; guard < tokens.length; ++guard) {
        const tok = peek(state);
        if (tok.kind === T_OPROX || tok.kind === T_UPROX) { state.rank.push(readProximity(state)); continue; }
        if (tok.kind !== T_TERM) break;
        ++state.i;
        state.rank.push(...termNodes(state, tok));
      }
    }
    let query = null;
    const opener = peek(state);
    if (opener.kind === T_AND || opener.kind === T_OR) {
      // The keyword that begins the boolean query sets its default joiner and adds nothing else to the tree.
      ++state.i;
      state.defaultOr = opener.kind === T_OR;
      if (!isUnaryStart(peek(state).kind)) throw new ParseError(`dangling '${opener.text}'`, opener.position);
      query = parseOr(state, 0);
    } else if (opener.kind === T_NOT || opener.kind === T_LPAREN) {
      query = parseOr(state, 0);
    }
    const rest = peek(state);
    if (rest.kind !== T_END) return { ok: false, error: `unexpected '${describe(rest)}'`, position: rest.position };
    const rank = Object.freeze([...state.rank]);
    const ranked = !booleanOnly || rank.length > 0;
    return { ok: true, root: setExpression(rank, query), rank, query, ranked, top };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, error: e.message, position: e.position };
    // Defensive: a fuzzable parser must never surface an exception to its caller, whatever the input.
    return { ok: false, error: `could not parse query: ${e?.message ?? e}`, position: 0 };
  }
}

/**
 * The spec's "one set expression" (section 5, 2026-10-22): `core AND NOT x…`, the core being the boolean query's positive part, or with none
 * `rank₁ OR … OR rankₙ`; the ranking terms only order a query with a positive part. (2026-11-05, §9's `tree`) Positive conjuncts beside top-level
 * NOTs are grouped under one `and`, so the tree shows what the query matched before the exclusions, as every engine's tree does; a query with no
 * top-level NOT is returned as it stands, structure and all.
 */
export function setExpression(rank, query) {
  const rankCore = () => (rank.length === 1 ? rank[0] : or(rank));
  if (query === null) return rank.length === 0 ? null : rankCore();
  const conjuncts = query.type === 'and' ? query.children : [query];
  const exclusions = conjuncts.filter((c) => c.type === 'not');
  if (exclusions.length === 0) return query;
  const positive = conjuncts.filter((c) => c.type !== 'not');
  if (positive.length === 0 && rank.length === 0) return query;   // only exclusions: they apply to every record
  const core = positive.length === 0 ? rankCore() : positive.length === 1 ? positive[0] : and(positive);
  return and([core, ...exclusions]);
}

// Takes `TOP n` out of the token stream (docs/QUERY_LANGUAGE.md §4): anywhere outside parentheses, at most once, n a bare run of ASCII digits from 1
// to MAX_TOP. The rest reads as though it were not there. → { tokens, top } (top null when there is none).
function takeTop(tokens) {
  let depth = 0;
  let top = null;
  const kept = [];
  for (let i = 0; i < tokens.length; ++i) {
    const tok = tokens[i];
    if (tok.kind === T_LPAREN) ++depth;
    else if (tok.kind === T_RPAREN) --depth;
    if (tok.kind !== T_TOP) { kept.push(tok); continue; }
    if (depth > 0) throw new ParseError('TOP is not allowed inside parentheses', tok.position);
    const n = wholeNumber(tokens[i + 1], MAX_TOP);
    if (n === null) throw new ParseError('TOP needs a whole number', tok.position);
    if (top !== null) throw new ParseError('TOP given twice', tok.position);
    top = n;
    ++i;   // the number
  }
  return { tokens: kept, top };
}

// The number a token spells when it is a bare, unescaped, unscoped run of ASCII digits from 1 to `max`; else null.
function wholeNumber(tok, max) {
  if (!tok || tok.kind !== T_TERM || tok.field !== null || tok.quoted || tok.escaped || !/^[0-9]+$/.test(tok.term)) return null;
  const n = Number(tok.term);
  return n >= 1 && n <= max ? n : null;
}

// ---- tokenizer -------------------------------------------------------------------------------------------------------------------

// (2026-11-11, log queries) The field operator at s[i], longest first: ':', and in a log query '<=', '>=', '!=', '=', '<' or '>'; null when none.
function fieldOperatorAt(s, i, log) {
  if (i >= s.length) return null;
  if (s[i] === ':') return ':';
  if (!log) return null;
  if (i + 1 < s.length && s[i + 1] === '=' && (s[i] === '<' || s[i] === '>' || s[i] === '!')) return s.slice(i, i + 2);
  return s[i] === '=' || s[i] === '<' || s[i] === '>' ? s[i] : null;
}

// Whether a field's value starts at s[i]: a quote, or anything but a break.
const valueStartsAt = (s, i) => i < s.length && (s[i] === '"' || !isBreak(s[i]));

// A field-scoped term's token from its value at s[i], just past its operator: a comparison (log queries) carries `op` and no proximity.
function fieldValueToken(s, i, field, start, op, opPosition) {
  const valueQuoted = s[i] === '"';
  const v = valueQuoted ? readQuoted(s, i, i) : readBareValue(s, i);
  let index = v.index;
  const comparison = op === ':' || op === '=' ? null : op;
  const proximity = valueQuoted && comparison === null ? proximityAt(s, index) : null;
  if (proximity) index = proximity.end;
  const token = { kind: T_TERM, field, term: v.value, position: start, quoted: valueQuoted, pattern: v.pattern ?? null, near: proximity, quotedWild: valueQuoted && !proximity ? quotedWildcard(v) : null };
  if (comparison !== null) { token.op = comparison; token.opPosition = opPosition; }
  return { token, index };
}

function tokenize(s, log = false) {
  const tokens = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (isWhiteSpace(c)) { ++i; continue; }
    if (c === '(') { tokens.push({ kind: T_LPAREN, field: null, term: '(', position: i }); ++i; continue; }
    if (c === ')') { tokens.push({ kind: T_RPAREN, field: null, term: ')', position: i }); ++i; continue; }
    const start = i;
    if (c === '"') {
      // A bare quoted string: a PHRASE of its words, never a keyword.
      const r = readQuoted(s, i, start);
      i = r.index;
      const quotedOp = log ? fieldOperatorAt(s, i, true) : null;
      if (quotedOp !== null) {
        // (2026-11-11, log queries) a quoted field path takes any field operator, and an operator with no value is an error at it
        if (!valueStartsAt(s, i + quotedOp.length)) throw new ParseError(`'${quotedOp}' needs a value`, i);
        const read = fieldValueToken(s, i + quotedOp.length, r.value, start, quotedOp, i);
        i = read.index;
        tokens.push(read.token);
        continue;
      }
      if (i + 1 < n && s[i] === ':' && !isWhiteSpace(s[i + 1]) && s[i + 1] !== '(' && s[i + 1] !== ')') {
        // A QUOTED FIELD PATH (2026-10-22): `"Murder Weapons":gun` scopes the value to the field the quoted text names, whatever it holds.
        ++i;   // consume ':'
        const valueQuoted = s[i] === '"';
        const v = valueQuoted ? readQuoted(s, i, i) : readBareValue(s, i);
        i = v.index;
        const proximity = valueQuoted ? proximityAt(s, i) : null;
        if (proximity) i = proximity.end;
        tokens.push({ kind: T_TERM, field: r.value, term: v.value, position: start, quoted: valueQuoted, pattern: v.pattern ?? null, near: proximity, quotedWild: valueQuoted && !proximity ? quotedWildcard(v) : null });
        continue;
      }
      const proximity = proximityAt(s, i);
      if (proximity) i = proximity.end;
      tokens.push({ kind: T_TERM, field: null, term: r.value, position: start, quoted: true, near: proximity, quotedWild: proximity ? null : quotedWildcard(r) });
      continue;
    }
    // The field-or-word prefix is scanned on the RAW text up to a break or the first ':'. A field path holds no backslash, so an escape in
    // the prefix simply stops it being one and the token falls through to the plain-word branch.
    let fw = i;
    if (log && s[i] === '*' && fieldOperatorAt(s, i + 1, true) !== null) ++i;   // a log query's field `*`, the ANY index (docs/LOG_QUERY_LANGUAGE.md, section 3)
    else if (log) { while (i < n && isFieldPathChar(s[i])) ++i; }   // a log query's field ends at its operator, which may be '=', '<', '>' or '!'
    else { while (i < n && !isBreak(s[i]) && s[i] !== ':') ++i; }
    const firstPart = s.slice(fw, i);
    const logOp = log ? fieldOperatorAt(s, i, true) : null;
    if (logOp !== null && (isFieldPath(firstPart) || firstPart === '*')) {
      if (!valueStartsAt(s, i + logOp.length)) throw new ParseError(`'${logOp}' needs a value`, i);
      const read = fieldValueToken(s, i + logOp.length, firstPart, start, logOp, i);
      i = read.index;
      tokens.push(read.token);
      continue;
    }
    if (!log && i < n && s[i] === ':' && isFieldPath(firstPart)) {
      ++i;   // consume ':'
      const valueQuoted = i < n && s[i] === '"';
      const r = valueQuoted ? readQuoted(s, i, i) : readBareValue(s, i);   // a bare value runs to a break; interior colons are kept
      i = r.index;
      const proximity = valueQuoted ? proximityAt(s, i) : null;
      if (proximity) i = proximity.end;
      // A field-scoped term is always a term, never a keyword.
      tokens.push({ kind: T_TERM, field: firstPart, term: r.value, position: start, quoted: valueQuoted, pattern: r.pattern ?? null, near: proximity, quotedWild: valueQuoted && !proximity ? quotedWildcard(r) : null });
      continue;
    }
    // A plain word: re-read from the start through the break, so a literal colon after an invalid prefix stays part of the word and every
    // escape in it is decoded.
    const r = readBareValue(s, start);
    i = r.index;
    const word = r.value;
    // Only the exact, unescaped spelling is a keyword: the decoded value of `AND` is "AND", but it was not written that way.
    if (!r.escaped && isKeyword(word)) tokens.push({ kind: KEYWORD_KINDS[word], field: null, term: word, text: word, position: start });
    else tokens.push({ kind: T_TERM, field: null, term: word, position: start, pattern: r.pattern, escaped: r.escaped });
  }
  tokens.push({ kind: T_END, field: null, term: '', position: n });
  return tokens;
}

// A PROXIMITY SUFFIX at s[i], right after a closing quote (2026-10-22): `/` or `@`, one or more ASCII digits, then whitespace, a parenthesis or the
// end. → { range, ordered, position (of the `/` or `@`), end (past the digits) }, or null when what follows is anything else (a new token, as before).
function proximityAt(s, i) {
  if (s[i] !== '/' && s[i] !== '@') return null;
  let k = i + 1;
  while (k < s.length && s[k] >= '0' && s[k] <= '9') ++k;
  if (k === i + 1) return null;
  if (k < s.length && !isWhiteSpace(s[k]) && s[k] !== '(' && s[k] !== ')') return null;
  return { range: Number(s.slice(i + 1, k)), ordered: s[i] === '/', position: i, end: k };
}

// Reads a double-quoted string starting at s[i] === '"' (opening at quotePos), returning the DECODED content and the index past the
// closing quote. An escaped quote does not end the string, which is why content is built while scanning rather than sliced and decoded.
function readQuoted(s, i, quotePos) {
  ++i;   // consume the opening quote
  const out = { value: '' };
  // Whether the last character came from an escape: `"fail\u003f"` ends in a literal question mark, never a wildcard.
  let lastEscaped = false;
  while (i < s.length && s[i] !== '"') {
    if (s[i] === ESCAPE) { i = escapeAt(s, i, out); lastEscaped = true; continue; }
    out.value += s[i];
    lastEscaped = false;
    ++i;
  }
  if (i >= s.length) throw new ParseError('unterminated quoted string', quotePos);
  return { value: out.value, index: i + 1, lastEscaped };
}

// A QUOTED TRAILING WILDCARD (docs/QUERY_LANGUAGE.md §3, 2026-10-23): a quoted string's decoded text that is P and one UNESCAPED `?`, P non-empty
// with no break (the breaks wildcardWords splits at) and no wildcard character in it, is ONE wildcard word on a word field, `fail?`. → P's
// characters, as wildcardWords takes them, or null for every other quoted string.
function quotedWildcard(read) {
  const value = read.value;
  if (read.lastEscaped || value.length < 2 || value[value.length - 1] !== QUESTION) return null;
  const chars = [];
  for (let k = 0; k < value.length - 1; ++k) {
    const c = value[k];
    if (c === QUESTION || c === STAR || isPatternBreak(c)) return null;
    chars.push({ value: c, isWild: false, position: 0 });
  }
  return chars;
}

// Reads an unquoted value up to the first UNESCAPED break, decoded. `escaped` reports whether any escape was consumed, because an encoded
// word can never be a keyword. `pattern` is the value's decoded characters when it holds an UNESCAPED star or question mark, each
// `{ value, isWild, position }` (an escaped one is literal; position is where the character was written), else null.
function readBareValue(s, i) {
  const out = { value: '' };
  const chars = [];
  let escaped = false;
  let anyWild = false;
  while (i < s.length && !isBreak(s[i])) {
    const at = i;
    if (s[i] === ESCAPE) {
      const before = out.value.length;
      i = escapeAt(s, i, out);
      escaped = true;
      for (let k = before; k < out.value.length; ++k) chars.push({ value: out.value[k], isWild: false, position: at });
      continue;
    }
    const wild = s[i] === STAR || s[i] === QUESTION;
    anyWild ||= wild;
    chars.push({ value: s[i], isWild: wild, position: at });
    out.value += s[i];
    ++i;
  }
  return { value: out.value, index: i, escaped, pattern: anyWild ? chars : null };
}

function escapeAt(s, i, out) {
  const r = readEscape(s, i, out);
  if (r.error) throw new ParseError(r.error, r.position);
  return r.index;
}

const isUnaryStart = (k) => k === T_TERM || k === T_NOT || k === T_LPAREN || k === T_OPROX || k === T_UPROX;

// ---- recursive descent ------------------------------------------------------------------------------------------------------------

// The current token, after taking every `RANK term…` here out of the stream into the ranking terms: the boolean query reads as though they
// were not there. Like AND and OR, RANK sets how the terms after it join: every term up to the next keyword or parenthesis is a ranking
// term. `WEIGHT v` does the same with weight v (a whole number from 1 to MAX_WEIGHT, the token after it). Bounded by the token count (each pass
// consumes at least two tokens, the inner loop one each).
function peek(st) {
  for (let guard = 0; guard < st.t.length && (st.t[st.i].kind === T_RANK || st.t[st.i].kind === T_WEIGHT); ++guard) {
    const keyword = st.t[st.i];
    let weight = 1;
    if (keyword.kind === T_WEIGHT) {
      weight = wholeNumber(st.t[st.i + 1], MAX_WEIGHT);
      if (weight === null) throw new ParseError(`WEIGHT needs a whole number from 1 to ${MAX_WEIGHT}`, keyword.position);
      ++st.i;   // the number
    }
    if (!isTermStart(st.t[st.i + 1].kind)) throw new ParseError(`dangling '${keyword.text}'`, keyword.position);
    ++st.i;
    for (let run = 0; run < st.t.length && isTermStart(st.t[st.i].kind); ++run) {
      if (st.t[st.i].kind !== T_TERM) { st.rank.push(weighted(readProximity(st), weight)); continue; }
      if (st.t[st.i].op) throw new ParseError('a comparison cannot rank', st.t[st.i].position);
      st.rank.push(...termNodes(st, st.t[st.i++]).map((node) => weighted(node, weight)));
    }
  }
  return st.t[st.i];
}

/** `node` as a ranking term of `weight`: weight 1 carries no `weight` key (docs/QUERY_LANGUAGE.md §7). */
export function weighted(node, weight) {
  return weight === 1 || weight === undefined || weight === null ? node : Object.freeze({ ...node, weight });
}

function parseOr(st, depth) {
  const parts = [parseAnd(st, depth)];
  for (let guard = 0; guard < st.t.length; ++guard) {
    const tok = peek(st);
    if (tok.kind === T_OR) {
      ++st.i;
      if (!isUnaryStart(peek(st).kind)) throw new ParseError("dangling 'OR'", tok.position);
      parts.push(parseAnd(st, depth));
    } else if (st.defaultOr && isUnaryStart(tok.kind)) {
      parts.push(parseAnd(st, depth));   // under an OR default, adjacency binds as OR (a bare run's words stay an AND of their own)
    } else {
      break;   // End, ')' ends this OR chain
    }
  }
  return parts.length === 1 ? parts[0] : or(parts);
}

function parseAnd(st, depth) {
  const parts = [];
  addAndOperand(parts, peek(st), parseUnary(st, depth));
  for (let guard = 0; guard < st.t.length; ++guard) {
    const tok = peek(st);
    if (tok.kind === T_AND) {
      ++st.i;
      if (!isUnaryStart(peek(st).kind)) throw new ParseError("dangling 'AND'", tok.position);
      addAndOperand(parts, peek(st), parseUnary(st, depth));
    } else if (!st.defaultOr && isUnaryStart(tok.kind)) {
      addAndOperand(parts, tok, parseUnary(st, depth));   // implicit adjacency binds as AND under the AND default
    } else {
      break;   // End, ')' or OR ends this AND chain
    }
  }
  return parts.length === 1 ? parts[0] : and(parts);
}

// Splices in the children of a term's word split (a Term token can only parse to an AND that way), keeping the tree as flat as promised;
// a parenthesised group arrives under an LParen token and keeps its structure.
function addAndOperand(parts, operandStart, parsed) {
  if (operandStart.kind === T_TERM && parsed.type === 'and') parts.push(...parsed.children);
  else parts.push(parsed);
}

function parseUnary(st, depth) {
  const tok = peek(st);
  if (depth > MAX_NESTING_DEPTH) throw new ParseError('query nesting too deep', tok.position);
  switch (tok.kind) {
    case T_NOT: {
      ++st.i;
      if (!isUnaryStart(peek(st).kind)) throw new ParseError("dangling 'NOT'", tok.position);
      return not(parseUnary(st, depth + 1));
    }
    case T_LPAREN: {
      ++st.i;
      const inner = parseOr(st, depth + 1);
      const close = peek(st);
      if (close.kind !== T_RPAREN) throw new ParseError("missing ')'", close.position);
      ++st.i;
      return inner;
    }
    case T_TERM: {
      ++st.i;
      const nodes = termNodes(st, tok);
      return nodes.length === 1 ? nodes[0] : and(nodes);
    }
    case T_OPROX:
    case T_UPROX:
      return readProximity(st);
    default:
      throw new ParseError(`unexpected '${describe(tok)}'`, tok.position);
  }
}

// What one term token stands for, as a list of terms (a bare run's words) or one phrase. The TARGET FIELD's tokenization decides: a word
// field, and any term aimed at the default fields, go through the tokenizer; a value field's term stays exact, quoted or not. Under a scope the
// node's own field stays null — the evaluator supplies the scope.
function termNodes(st, tok) {
  // (2026-11-11, log queries) a comparison is one node, its value as written; != is NOT of the same term written with ':'
  if (tok.op === '!=') {
    const equal = termNodes(st, { ...tok, op: undefined });
    return [not(equal.length === 1 ? equal[0] : and(equal))];
  }
  if (tok.op) return [compare(tok.field, tok.op, tok.term, tok.quoted)];
  const targetField = tok.field ?? st.fieldScope;
  const split = targetField === null && !st.nullIsField ? true : st.isWordField(targetField);
  if (tok.near) return proximityNodes(st, tok, split);
  if (tok.quotedWild && split) return [wildcard(tok.field, patternText(tok.quotedWild, true) + QUESTION)];
  if (tok.pattern) {
    // A token whose only wildcard was a trailing question mark, punctuation after all, may come to no word: it is then kept as written.
    const wild = split ? wildcardWords(st, tok.field, tok.pattern) : [wholeValueWildcard(tok.field, tok.term, tok.pattern)];
    return wild.length > 0 ? wild : [term(tok.field, tok.term)];
  }
  if (!split) return [term(tok.field, tok.term)];
  const words = st.parseWords(tok.term);
  if (words.length === 0) return [term(tok.field, tok.term)];   // no word in it: kept as written, matches nothing
  if (words.length === 1) return [term(tok.field, words[0], tok.quoted)];
  if (tok.quoted) return [phrase(tok.field, words)];
  return words.map((w) => term(tok.field, w));
}

// A PROXIMITY token's term (docs/QUERY_LANGUAGE.md §3): its words within `range` positions. Only a field that holds words (or none) has positions;
// the range is from the word count to MAX_PROXIMITY_RANGE. Ordered with the range its word count is the phrase, and one word is that word.
function proximityNodes(st, tok, split) {
  if (!split) throw new ParseError('a proximity needs a field that holds words', tok.position);
  const { range, ordered, position } = tok.near;
  const words = st.parseWords(tok.term);
  if (range < Math.max(1, words.length) || range > MAX_PROXIMITY_RANGE) {
    throw new ParseError(`a proximity range must be from its number of words to ${MAX_PROXIMITY_RANGE}`, position);
  }
  if (words.length === 0) return [term(tok.field, tok.term)];   // no word in it: kept as written, matches nothing
  if (words.length === 1) return [term(tok.field, words[0], true)];
  if (ordered && range === words.length) return [phrase(tok.field, words)];
  return [near(tok.field, words, range, ordered)];
}

// `OPROX n term…` or `UPROX n term…` at the current token (docs/QUERY_LANGUAGE.md §3, QueryParser.ReadProximity): every term after n up to the next
// keyword or parenthesis gives the proximity its slots in order, a bare run its words and wildcards and a quoted string its words, all in one field.
// Reduced as a quoted proximity is: one slot is that word or wildcard, an ordered one with no wildcard as wide as its slots the phrase.
function readProximity(st) {
  const keyword = st.t[st.i];
  const ordered = keyword.kind === T_OPROX;
  ++st.i;
  const range = wholeNumber(st.t[st.i], MAX_PROXIMITY_RANGE);
  if (range === null) throw new ParseError(`${keyword.text} needs a whole number from 1 to ${MAX_PROXIMITY_RANGE}`, keyword.position);
  ++st.i;
  if (st.t[st.i].kind !== T_TERM) throw new ParseError(`dangling '${keyword.text}'`, keyword.position);
  const terms = [];
  let field = null;
  let fieldNamer = null;
  // Bounded by the token count: each pass consumes one token.
  for (let guard = 0; guard < st.t.length && st.t[st.i].kind === T_TERM; ++guard) {
    const tok = st.t[st.i++];
    if (tok.near) throw new ParseError('a proximity cannot hold a proximity', tok.near.position);
    if (tok.op) throw new ParseError('a proximity cannot hold a comparison', tok.position);
    if (tok.field !== null) {
      if (field !== null && field !== tok.field) throw new ParseError("a proximity's terms must be in one field", tok.position);
      field = tok.field;
      fieldNamer ??= tok;
    }
    terms.push(tok);
  }
  const target = field ?? st.fieldScope;
  if (target !== null && !st.isWordField(target)) throw new ParseError('a proximity needs a field that holds words', fieldNamer?.position ?? keyword.position);
  const words = [];
  const like = [];
  const bare = [];
  for (const tok of terms) {
    const slots = tok.quotedWild ? [wildcard(field, patternText(tok.quotedWild, true) + QUESTION)]
      : tok.pattern ? wildcardWords(st, field, tok.pattern) : st.parseWords(tok.term).map((w) => term(field, w));
    for (const slot of slots) {
      words.push(slot.type === 'wildcard' ? slot.pattern : slot.term);
      like.push(slot.type === 'wildcard');
      bare.push(!tok.quoted);
    }
  }
  // Terms with no word in them are kept as written, and match nothing.
  if (words.length === 0) return term(field, terms.map((tok) => tok.term).join(' '));
  if (range < words.length) throw new ParseError(`a proximity range must be from its number of words to ${MAX_PROXIMITY_RANGE}`, keyword.position);
  if (words.length === 1) return like[0] ? wildcard(field, words[0]) : term(field, words[0], !bare[0]);
  if (!like.includes(true)) return ordered && range === words.length ? phrase(field, words, bare) : near(field, words, range, ordered, null, bare);
  return near(field, words, range, ordered, like, bare);
}

// A whole value with wildcards: the pattern is the value, case kept, a literal star, question mark or backslash escaped (docs/QUERY_LANGUAGE.md
// §3); a value whose only wildcard is a trailing question mark is the exact value, question mark and all.
function wholeValueWildcard(field, value, chars) {
  if (endsInLoneQuestion(chars)) return term(field, value);
  if (chars.every((c) => c.isWild)) throw new ParseError('a wildcard needs some text', chars.find((c) => c.isWild).position);
  return wildcard(field, patternText(chars, false));
}

// Whether a piece's only wildcard character is a question mark at its end: punctuation, so a pasted question finds its words (§3, 2026-10-23).
function endsInLoneQuestion(piece) {
  return piece.length > 0 && piece[piece.length - 1].isWild && piece[piece.length - 1].value === QUESTION && piece.filter((c) => c.isWild).length === 1;
}

// The breaks a bare run aimed at words splits at (QueryParser.WildcardWords: char.IsPunctuation, IsControl, IsSymbol, IsWhiteSpace), tested one
// UTF-16 code unit at a time as the C# tests a char: a surrogate half is neither, so an astral character stays inside its piece.
const PATTERN_BREAK = /^[\p{P}\p{S}\p{Cc}]$/u;
const isPatternBreak = (c) => isWhiteSpace(c) || PATTERN_BREAK.test(c);

// A bare run with wildcards aimed at words: split at the tokenizer's breaks except a wildcard character; a piece holding one is ONE lowercased
// wildcard word (no case split inside it), and every other piece is words as usual. A question mark ending a piece that holds no other wildcard
// is punctuation, so that piece is words too.
function wildcardWords(st, field, chars) {
  const nodes = [];
  let piece = [];
  const flush = () => {
    if (piece.length === 0) return;
    if (endsInLoneQuestion(piece)) piece = piece.slice(0, -1);
    if (piece.some((c) => c.isWild)) {
      if (piece.every((c) => c.isWild)) throw new ParseError('a wildcard needs some text', piece[0].position);
      nodes.push(wildcard(field, patternText(piece, true)));
    } else {
      for (const w of st.parseWords(piece.map((c) => c.value).join(''))) nodes.push(term(field, w));
    }
    piece = [];
  };
  for (const c of chars) {
    if (!c.isWild && isPatternBreak(c.value)) { flush(); continue; }
    piece.push(c);
  }
  flush();
  return nodes;
}

// The characters as a pattern in the conditions' syntax: a wildcard character as itself, a literal star, question mark or backslash escaped.
// Lowercased one code unit at a time, as the C# lowercases each char.
function patternText(chars, lower) {
  let text = '';
  for (const c of chars) {
    if (c.isWild) { text += c.value; continue; }
    if (c.value === STAR || c.value === QUESTION || c.value === PATTERN_ESCAPE) text += PATTERN_ESCAPE;
    text += lower ? toLowerInvariant(c.value) : c.value;
  }
  return text;
}

function describe(t) {
  switch (t.kind) {
    case T_RPAREN: return ')';
    case T_LPAREN: return '(';
    case T_AND: case T_OR: case T_NOT: case T_RANK: case T_WEIGHT: case T_TOP: case T_OPROX: case T_UPROX: return t.text;
    case T_END: return 'end of query';
    default: return t.field === null ? t.term : `${t.field}${t.op ?? ':'}${t.term}`;
  }
}

/**
 * Renders a node back as readable query text (for the query-tree pane); terms are encoded so the text parses back to the same node inside a
 * boolean query. A phrase is its words in double quotes. A wildcard is its pattern as a bare run (patternQueryText: a literal star as `*`,
 * since a quoted star is punctuation). A proximity is its words quoted with `/n` (ordered) or `@n`; a field that is not a field path is quoted.
 */
export function nodeText(node, encodeTerm) {
  const inner = (c) => (c.type === 'and' || c.type === 'or' ? `(${nodeText(c, encodeTerm)})` : nodeText(c, encodeTerm));
  const scope = (field) => (field === null || field === undefined ? '' : isFieldPath(field) ? `${field}:` : `${quote(field)}:`);
  // a prefix proximity's slot: a wildcard as its pattern, a bare word bare, and a word written quoted (2026-11-02) quoted, so each keeps its flag
  const slot = (n, w, k) => scope(n.field) + (n.like?.[k] ? wildcardQueryText(w) : n.bare?.[k] ? (encodeTerm ? encodeTerm(w) : w) : `"${w}"`);
  switch (node?.type) {
    case 'term': return scope(node.field) + (node.quoted ? `"${node.term}"` : encodeTerm ? encodeTerm(node.term) : node.term);
    // A phrase with a bare word came from a prefix proximity, and is written as one so its words stay bare.
    case 'phrase': return node.bare?.some(Boolean)
      ? `OPROX ${node.words.length} ${node.words.map((w, k) => slot(node, w, k)).join(' ')}`
      : scope(node.field) + `"${node.words.join(' ')}"`;
    // A proximity with a wildcard or a bare word is written as its prefix form, since a quoted star or question mark is punctuation.
    case 'near': return node.like?.some(Boolean) || node.bare?.some(Boolean)
      ? `${node.ordered ? 'OPROX' : 'UPROX'} ${node.range} ${node.words.map((w, k) => slot(node, w, k)).join(' ')}`
      : scope(node.field) + `"${node.words.join(' ')}"${node.ordered ? '/' : '@'}${node.range}`;
    case 'wildcard': return scope(node.field) + wildcardQueryText(node.pattern);
    case 'not': return `NOT ${inner(node.child)}`;
    case 'and': return node.children.map(inner).join(' AND ');
    case 'or': return node.children.map(inner).join(' OR ');
    default: return '';
  }
}

// A wildcard as query text: a bare run (patternQueryText), except a word whose only wildcard is a trailing `?`, which bare would be punctuation,
// written quoted (`"fail?"`, §3's quoted trailing wildcard).
function wildcardQueryText(pattern) {
  const parsed = WildcardPattern.parse(pattern);
  if (parsed.wildcards.length === 1 && parsed.wildcards[0] === QUESTION && parsed.pieces[1] === '' && parsed.pieces[0].length > 0) return `"${parsed.pieces[0]}?"`;
  return patternQueryText(parsed);
}

/**
 * Renders a whole parse (`{ rank, query, ranked }`) back as query text that parses to the same parse: the ranking terms lead, the boolean
 * query follows in parentheses (so its keywords never become the leading one), and a boolean-only query starts with `AND`. A run of ranking terms
 * of one weight other than 1 follows `WEIGHT v` (a later run of weight 1, `RANK`), and a `TOP n` leads.
 */
export function queryText(parsed, encodeTerm) {
  const rank = parsed?.rank ?? [];
  const query = parsed?.query ?? null;
  const top = Number.isInteger(parsed?.top) ? `TOP ${parsed.top} ` : '';
  const parts = [];
  let weight = 1;
  let prefixNear = false;
  for (const t of rank) {
    const w = t.weight ?? 1;
    // A proximity written as OPROX/UPROX takes every term after it: a keyword ends it before the next ranking term.
    if (w !== weight || prefixNear) parts.push(w === 1 ? 'RANK' : `WEIGHT ${w}`);
    weight = w;
    parts.push(nodeText(t, encodeTerm));
    prefixNear = (t.type === 'near' && !!t.like?.some(Boolean)) || ((t.type === 'near' || t.type === 'phrase') && !!t.bare?.some(Boolean));
  }
  if (query !== null) {
    if (!parsed.ranked && rank.length === 0) return `${top}AND ${nodeText(query, encodeTerm)}`;
    parts.push(`(${nodeText(query, encodeTerm)})`);
  }
  return top + parts.join(' ');
}
