// The LOG query language's binder (docs/LOG_QUERY_LANGUAGE.md): a parse (parser.js parseLog) bound to the table it searches, as the condition the
// engine answers, in the wire's condition JSON (AtomicFileDatabaseServer/WIRE_CONTRACT.md, section 5). The C# LogQuery (FileCorpus) is the model, and both
// are held to docs/LOG_QUERY_LANGUAGE.cases.json (test/unit/log-query-conformance.test.js).
//
// Pitch: the log query language is text for a person; a table answers conditions. This is the one translation between them in the browser, so the
// web explorer asks a table what the C# explorer asks it for the same text.
// Pledge: as LogQuery's. A term with a field tests that field, and with none the table's ANY index (`*`) where it has one, else an OR over its fields
// indexed by words. A bare NUMBER is `Equal` to that number and a bare `true`/`false` `Equal` to that boolean; otherwise a word on a field that holds
// words is `HasWord`, anything else `Equal` to the text. A phrase is `HasPhrase`, a proximity `HasNear`, a wildcard `HasWordLike` on words and `Like`
// on whole values; a stemmed word the OR of its forms. A comparison is the matching order test, its value a number when it reads as one and unquoted,
// else text; a text comparison on a field indexed only by words is refused, as is a name a closed table does not declare in a comparison. The time
// range is a separate condition (`within`).
// Plan: pure data work over the parse's nodes, bounded by the parser's nesting depth; never touches a store.

import { parseLog, MAX_NESTING_DEPTH } from './parser.js';
import { parseWords } from '../words.js';

/** The stored name of a table's time. */
export const TIME_FIELD = 'timestampUtc';

/** The name a condition gives the ANY index. */
export const ANY_FIELD = '*';

const hasWords = (text) => text === 'words' || text === 'both';
const hasWhole = (text) => text === 'whole' || text === 'both';

/**
 * What a log query needs to know of the table it searches: its declared fields (`{ name, type, indexed, text, any }`, `text` one of none, whole, words,
 * both, default; `name` as stored), how it is open (`{ text, autodetect, any }`, or null for a closed table), and whether it keeps a time.
 */
export class LogTable {
  constructor(fields, open, hasTime) {
    this.fields = Object.freeze([...fields]);
    this.open = open ?? null;
    this.hasTime = !!hasTime;
    Object.freeze(this);
  }

  /** Whether the table has an ANY index: open with `any`, or a field declaring `any`. */
  get hasAny() { return this.open?.any === true || this.fields.some((f) => f.any && f.indexed !== false); }

  /** The declared field `name` names, ignoring case, or null. */
  declared(name) {
    const lower = name.toLowerCase();
    return this.fields.find((f) => f.name.toLowerCase() === lower) ?? null;
  }

  /** Whether a term aimed at `field` (null: no field) splits into words: as LogTable.IsWordField. */
  isWordField(field) {
    const target = this.resolve(field);
    switch (target.kind) {
      case 'declared': return hasWords(target.field.text);
      case 'open': return hasWords(this.open?.text);
      case 'any': return this.#anyHoldsWords;
      default: return true;
    }
  }

  get #anyHoldsWords() { return (this.open?.any === true && hasWords(this.open.text)) || this.fields.some((f) => f.any && f.indexed !== false && hasWords(f.text)); }

  /** What a field name written in a query names: `{ kind: declared|open|any|wordFields|literal, path, field }`. */
  resolve(field) {
    if (field === null || field === undefined) return this.hasAny ? { kind: 'any', path: ANY_FIELD } : { kind: 'wordFields', path: null };
    if (field === ANY_FIELD) return { kind: 'any', path: ANY_FIELD };
    const dot = field.indexOf('.');
    const head = dot < 0 ? field : field.slice(0, dot);
    const declared = this.declared(head);
    if (declared) return { kind: 'declared', path: dot < 0 ? declared.name : declared.name + field.slice(dot), field: declared };
    if (this.open) return { kind: 'open', path: field };
    return { kind: 'literal', path: null };
  }
}

/** Parses `text` for `table`: its fields decide which terms split into words. */
export function parseLogQuery(text, table) {
  return parseLog(text, { isWordField: (field) => table.isWordField(field) });
}

class BindError extends Error {}

/** The condition `root` asks of `table` → `{ condition, error }`; a null root (an empty query) is every entry (`condition` null, no error). */
export function bindLogQuery(root, table) {
  if (root === null || root === undefined) return { condition: null, error: null };
  try {
    return { condition: node(root, table, 0), error: null };
  } catch (e) {
    if (e instanceof BindError) return { condition: null, error: e.message };
    throw e;
  }
}

/** The test of one word in a field as written (null: no field), whose path the engine reads a word's forms and a field's language at. */
export function wordTest(field, word, table) {
  try { return leaf(field, table, () => ({ HasWord: word })); } catch (e) { if (e instanceof BindError) return { Never: true }; throw e; }
}

/** A UTC time as the wire writes one: RFC 3339, the fraction trimmed of trailing zeros and left out when it is zero (LogQuery.Time). */
export function wireTime(date) {
  const iso = date.toISOString();   // yyyy-mm-ddThh:mm:ss.fffZ
  return iso.replace(/\.(\d*?)0+Z$/, (all, kept) => (kept ? `.${kept}Z` : 'Z'));
}

/** The time range as one AND of its two bounds on the table's time, `from` inclusive and `to` exclusive (Dates). */
export function timeRange(from, to) {
  return { And: [{ [TIME_FIELD]: { GreaterThanOrEqual: wireTime(from) } }, { [TIME_FIELD]: { LessThan: wireTime(to) } }] };
}

/** `condition` within the time range, or the range alone when there is none. */
export function within(condition, from, to) {
  const bounds = timeRange(from, to).And;
  return { And: condition ? [...bounds, structuredClone(condition)] : bounds };
}

function node(n, table, depth) {
  if (depth > MAX_NESTING_DEPTH + 8) throw new BindError('query nesting too deep');
  switch (n.type) {
    case 'and': return { And: n.children.map((c) => node(c, table, depth + 1)) };
    case 'or': return { Or: n.children.map((c) => node(c, table, depth + 1)) };
    case 'not': return { Not: node(n.child, table, depth + 1) };
    case 'term': return term(n, table);
    case 'phrase': return leaf(n.field, table, () => ({ HasPhrase: [...n.words] }));
    case 'near': return leaf(n.field, table, () => ({ HasNear: nearTest(n) }));
    case 'wildcard': return leaf(n.field, table, (words) => (words ? { HasWordLike: n.pattern } : { Like: n.pattern }));
    case 'stem': return n.forms.length === 1 ? leaf(n.field, table, () => ({ HasWord: n.forms[0] })) : { Or: n.forms.map((form) => leaf(n.field, table, () => ({ HasWord: form }))) };
    case 'compare': return compareTest(n, table);
    default: throw new BindError(`a log query cannot hold a ${n.type}`);
  }
}

function nearTest(n) {
  const words = n.words.map((w, k) => (n.anyOf?.[k] ? { anyOf: [...n.anyOf[k]] } : w));
  const test = { words, range: n.range, ordered: n.ordered };
  if (n.like) test.like = [...n.like];
  return test;
}

function term(n, table) {
  const target = table.resolve(n.field);
  if (target.kind === 'literal') {
    // a name a closed table does not declare: the whole token is text with no field (the document language's literal-term rule, kept for URLs)
    const words = parseWords(`${n.field}:${n.term}`);
    if (words.length === 0) return { Never: true };
    const each = words.map((w) => term({ type: 'term', field: null, term: w, quoted: n.quoted }, table));
    return each.length === 1 ? each[0] : { And: each };
  }
  return leaf(n.field, table, (words) => {
    if (!n.quoted) {
      const number = numberOf(n.term);
      if (number !== null) return { Equal: number };
      const flag = booleanOf(n.term);
      if (flag !== null) return { Equal: flag };
    }
    return words ? { HasWord: n.term } : { Equal: n.term };
  });
}

const OPS = Object.freeze({ '>': 'GreaterThan', '>=': 'GreaterThanOrEqual', '<': 'LessThan', '<=': 'LessThanOrEqual' });

function compareTest(n, table) {
  const target = table.resolve(n.field);
  if (target.kind === 'literal') throw new BindError(`'${n.field}' is not a field of this table`);
  const number = n.quoted ? null : numberOf(n.value);
  return leaf(n.field, table, () => {
    if (number === null && wordsOnly(target, table) && !isTime(n.value)) throw new BindError(`'${n.field}' holds words, which have no order: compare it with a number or a time`);
    return { [OPS[n.op]]: number ?? n.value };
  });
}

function wordsOnly(target, table) {
  if (target.kind === 'declared') return target.field.type === 'string' && hasWords(target.field.text) && !hasWhole(target.field.text);
  if (target.kind === 'open') return hasWords(table.open?.text) && !hasWhole(table.open?.text);
  return false;
}

function leaf(field, table, test) {
  const target = table.resolve(field);
  switch (target.kind) {
    case 'wordFields': {
      const each = table.fields.filter((f) => f.indexed !== false && hasWords(f.text)).map((f) => ({ [f.name]: test(true) }));
      return each.length === 0 ? { Never: true } : each.length === 1 ? each[0] : { Or: each };
    }
    case 'literal': throw new BindError(`'${field}' is not a field of this table`);
    default: return { [target.path]: test(table.isWordField(field)) };
  }
}

// The number text is, as C#'s long then double parse reads it (a leading sign; a decimal point and exponent for a real); else null.
function numberOf(text) {
  if (/^[+-]?\d+$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const booleanOf = (text) => (text.toLowerCase() === 'true' ? true : text.toLowerCase() === 'false' ? false : null);

// Whether text is wholly an RFC 3339 date or time (LogQuery.IsTime).
const isTime = (text) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2}))?$/.test(text);
