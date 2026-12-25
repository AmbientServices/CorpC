// The LOG SEARCH in the browser (docs/LOG_QUERY_LANGUAGE.md, sections 4 and 5): a bound condition (shared/query/logquery.js) tested on a table's
// entries as the engine tests them, newest first across a time range a window at a time, in id order on a table with no time, by relevance
// when the query ranks (the coordination level where the table cannot be weighed). The C# LogSearch (FileCorpus) and the engine's conditions (ConditionJsonPath, the string text tests) are the model.
//
// Pitch: a store of logs opened in the browser has no server to ask; this answers a log query from the store's own files, as the model answers it
// from the engine, so the two explorers find the same entries in the same order.
// Pledge:
//   - `logTableOf(table)` is a RuntimeTable's shape for the language (its fields' text options, `any`, its `open`, whether it keeps a time: the
//     engine's Timestamp member `timestampUtc`).
//   - `evaluate(condition, entry, logTable)` tests one entry (its record JSON as the engine writes it) as the engine's conditions do: And, Or, Not,
//     Always, Never; on a declared field, an open property (dotted into its value, arrays followed) or `*` (every value posted to the ANY index):
//     Equal and NotEqual, the order tests, HasWord, HasPhrase, HasNear (words, wildcard and any-of slots), HasWordLike and Like. A string leaf holds the
//     typed values the engine's indexer finds in it (shared/typedterms.js), so a number operand matches "error 404", and a date or time operand compares
//     the dates or times a string holds; a declared dateTime field compares as an instant. Text tests pass only on a string.
//   - `newestFirst` yields the entries a condition matches with from <= time < to, each once, newest first (equal times by descending id), reading
//     the table's time index a WINDOW at a time (a window over 2,000 entries halved, down to a millisecond; one far under doubled), so memory is a window
//     and a page costs the window it reads. `rankedByRelevance` orders them by BM25 (the best RANK_CAP) whatever indexes the table keeps
//     (2026-11-11), asking the table's `weigh(test, ids)` (the engine API's `tableRelevance`, the server's /relevance; 2026-11-20) for each ranking
//     term's weights in each window's entries it matches, as LogSearch.RankedAsync asks its Weigh; `relevanceWeights(source, logTable, test, entries)`
//     is that weighing (RecordCollection.RelevanceWeightsAsync), what an engine in the browser answers /relevance with; `ranked`, for a table that cannot be weighed, by the coordination level (the summed WEIGHTs of the ranking terms each matches),
//     highest first, newest first within a score, reading the range once to learn the scores and once per score. `idOrder` is a table with no time.
//     `countMatches` counts in the range, up to a cap.
// Plan: a window's candidates are the ids under the time index's terms in it, read by a prefix seek of the window's common packed-time prefix; each
// candidate's record is read and tested. Bounded: windows by a count, depths by the parser's nesting limit and the JSON walk's.

import { parseWords } from '../shared/words.js';
import { typedTermsOf } from '../shared/typedterms.js';
import { WildcardPattern } from '../shared/wildcard.js';
import { phraseHolds, nearHolds } from '../shared/positions.js';
import { listsWithinRange } from '../shared/proximity.js';
import { LogTable, TIME_FIELD, ANY_FIELD } from '../shared/query/logquery.js';
import { termWeight } from './query/bm25.js';

/** The most entries one window holds before it is halved. */
export const WINDOW_CAP = 2000;
const FIRST_SPAN = 60_000;
const NARROWEST_SPAN = 1;
const MAX_WINDOWS = 10_000_000;
const MAX_DEPTH = 300;

// ---- the table's shape ---------------------------------------------------------------------------------------------------------

const textName = (options) => {
  if (typeof options === 'string') return /words/i.test(options) && /whole/i.test(options) ? 'both' : /words/i.test(options) ? 'words' : /whole/i.test(options) ? 'whole' : 'default';
  if (typeof options !== 'number' || options < 0) return 'default';
  return (options & 3) === 3 ? 'both' : options & 2 ? 'words' : options & 1 ? 'whole' : 'none';
};
const typeName = (field) => {
  // (2026-11-19) A DESCRIBED field (the tables interface: /describe's type tag) maps by its tag, as LogTable.Of reads a descriptor
  if (typeof field.type === 'string') {
    switch (field.type) {
      case 'string': return 'string';
      case 'dateTime': return 'dateTime';
      case 'int': case 'long': return 'long';
      case 'double': case 'decimal': return 'double';
      case 'bool': return 'bool';
      default: return 'json';
    }
  }
  switch (field.value?.scalarKind) {
    case 'String': case 'Text': case 'ShortText': case 'Character': return 'string';
    case 'DateTime': case 'DateTimeOffset': return 'dateTime';
    case 'SignedByte': case 'Short': case 'Integer': case 'Long': case 'Byte': case 'UnsignedShort': case 'UnsignedInteger': case 'UnsignedLong': return 'long';
    case 'Single': case 'Double': case 'Decimal': return 'double';
    case 'Boolean': return 'bool';
    default: return 'json';
  }
};
const member = (object, name) => (object && typeof object === 'object' ? Object.entries(object).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] : undefined);

/** A RuntimeTable's shape for the log query language. */
export function logTableOf(table) {
  const fields = table.fields.map((f) => ({ name: f.name, type: typeName(f), indexed: f.indexed !== false, text: textName(f.textOptions ?? f.text), any: f.any === true, autodetect: f.autodetect === true }));
  const open = table.open ? { text: textName(member(table.open, 'textOptions') ?? member(table.open, 'text')), autodetect: member(table.open, 'autodetect') === true, any: member(table.open, 'any') === true } : null;
  const hasTime = (table.engineMembers ?? []).some((m) => m.name.toLowerCase() === TIME_FIELD.toLowerCase());
  const shape = new LogTable(fields, open, hasTime);
  // The members of the engine classes the table declares are in every record's JSON but are not its properties: never open, never in the ANY index.
  ENGINE_NAMES.set(shape, new Set((table.engineMembers ?? []).map((m) => m.name)));
  return shape;
}

/** Each shape's engine member names (from `logTableOf`); a shape built by hand has only the time and the index bookkeeping. */
const ENGINE_NAMES = new WeakMap();
const DEFAULT_ENGINE_NAMES = new Set([TIME_FIELD, 'indexSchema', 'indexParser']);

// ---- one entry, one condition ------------------------------------------------------------------------------------------------

/** Whether `entry` (a record's JSON object) matches `condition` (the wire's condition JSON) on `logTable`. */
export function evaluate(condition, entry, logTable, depth = 0) {
  if (depth > MAX_DEPTH || condition === null || typeof condition !== 'object') return false;
  const [key, test] = Object.entries(condition)[0] ?? [];
  switch (key) {
    case 'And': return test.every((c) => evaluate(c, entry, logTable, depth + 1));
    case 'Or': return test.some((c) => evaluate(c, entry, logTable, depth + 1));
    case 'Not': return !evaluate(test, entry, logTable, depth + 1);
    case 'Always': return true;
    case 'Never': return false;
    case undefined: return false;
    default: return testLeaves(leavesOf(key, entry, logTable), test, declaredTypeOf(key, logTable));
  }
}

function declaredTypeOf(key, logTable) {
  if (key === ANY_FIELD || key.includes('.')) return null;
  return logTable.declared(key)?.type ?? (key.toLowerCase() === TIME_FIELD.toLowerCase() && logTable.hasTime ? 'dateTime' : null);
}

// The values a condition's field names in `entry`: a declared field (ignoring case) or an open property, dotted into its value, arrays followed at each
// step and at the end (ConditionJsonPath.Collect); `*` every leaf of every value posted to the ANY index.
function leavesOf(key, entry, logTable) {
  if (key === ANY_FIELD) {
    const engineNames = ENGINE_NAMES.get(logTable) ?? DEFAULT_ENGINE_NAMES;
    const leaves = [];
    for (const [name, value] of Object.entries(entry ?? {})) {
      const declared = logTable.declared(name);
      if (declared ? declared.any : logTable.open?.any === true && !engineNames.has(name)) collectAll(value, leaves, 0);
    }
    return leaves;
  }
  const path = key.split('.');
  const head = Object.keys(entry ?? {}).find((name) => name === path[0]) ?? Object.keys(entry ?? {}).find((name) => name.toLowerCase() === path[0].toLowerCase() && logTable.declared(name));
  if (head === undefined) return [];
  const leaves = [];
  collectPath(entry[head], path, 1, leaves, 0);
  return leaves;
}

function collectPath(value, path, segment, into, depth) {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(value)) { for (const item of value) collectPath(item, path, segment, into, depth + 1); return; }
  if (segment === path.length) { into.push(value); return; }
  if (value && typeof value === 'object' && Object.hasOwn(value, path[segment])) collectPath(value[path[segment]], path, segment + 1, into, depth + 1);
}

function collectAll(value, into, depth) {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;
  if (Array.isArray(value)) { for (const item of value) collectAll(item, into, depth + 1); return; }
  if (typeof value === 'object') { for (const item of Object.values(value)) collectAll(item, into, depth + 1); return; }
  into.push(value);
}

function testLeaves(leaves, test, declaredType) {
  if (!test || typeof test !== 'object') return false;
  const [op, operand] = Object.entries(test)[0] ?? [];
  if (op === 'NotEqual') return !leaves.some((leaf) => same(leaf, operand, declaredType));
  return leaves.some((leaf) => passes(leaf, op, operand, declaredType));
}

function passes(leaf, op, operand, declaredType) {
  switch (op) {
    case 'Equal': return same(leaf, operand, declaredType);
    case 'Inside': return Array.isArray(operand) && operand.some((o) => same(leaf, o, declaredType));
    case 'GreaterThan': return ranks(leaf, operand, declaredType, (o) => o > 0);
    case 'GreaterThanOrEqual': return ranks(leaf, operand, declaredType, (o) => o >= 0);
    case 'LessThan': return ranks(leaf, operand, declaredType, (o) => o < 0);
    case 'LessThanOrEqual': return ranks(leaf, operand, declaredType, (o) => o <= 0);
    case 'HasWord': return typeof leaf === 'string' && holdsPhrase(leaf, parseWords(String(operand)));
    case 'HasPhrase': return typeof leaf === 'string' && holdsPhrase(leaf, (operand ?? []).flatMap((w) => parseWords(String(w))));
    case 'HasNear': return typeof leaf === 'string' && holdsNear(leaf, operand);
    case 'HasWordLike': return typeof leaf === 'string' && holdsWordLike(leaf, String(operand));
    case 'Like': return typeof leaf === 'string' && WildcardPattern.parse(String(operand)).isMatch(leaf);
    default: return false;
  }
}

// ---- equality and order (ConditionJsonPath.Same, Ranks) -------------------------------------------------------------------

function same(leaf, operand, declaredType) {
  if (declaredType === 'dateTime' && typeof leaf === 'string' && typeof operand === 'string') return instantOrder(leaf, operand) === 0;
  if (typeof leaf === 'string' && typeof operand === 'string') {
    if (leaf === operand) return true;
    const typed = typedOperand(operand);
    return typed !== null && holdsTyped(leaf, typed.kind, (held) => compareTyped(typed.kind, held, typed.value) === 0);
  }
  if (typeof leaf === 'number' && typeof operand === 'number') return leaf === operand;
  if (typeof leaf === 'string' && typeof operand === 'number') return holdsNumber(leaf, operand, (o) => o === 0);
  if (typeof leaf === 'string' && typeof operand === 'boolean') return holdsTyped(leaf, 'bool', (held) => held === operand);
  if (typeof leaf === 'boolean' && typeof operand === 'boolean') return leaf === operand;
  return leaf === null && operand === null;
}

function ranks(leaf, operand, declaredType, holds) {
  if (declaredType === 'dateTime' && typeof leaf === 'string' && typeof operand === 'string') {
    const order = instantOrder(leaf, operand);
    return order !== null && holds(order);
  }
  if (typeof leaf === 'string') {
    if (typeof operand === 'number') return holdsNumber(leaf, operand, holds);
    const typed = typedOperand(operand);
    if (typed !== null) return holdsTyped(leaf, typed.kind, (held) => { const o = compareTyped(typed.kind, held, typed.value); return o !== null && holds(o); });
    if (typeof operand === 'string') return holds(utf8Order(leaf, operand));
    return false;
  }
  if (typeof leaf === 'number' && typeof operand === 'number') return holds(Math.sign(leaf - operand));
  return false;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function holdsNumber(text, operand, holds) {
  const terms = typedTermsOf(text, { booleans: false });
  if (Number.isInteger(operand) && terms.int.some(([v]) => holds(cmp(v, operand)))) return true;
  return Number.isFinite(operand) && terms.real.some(([v]) => holds(cmp(v, operand)));
}

function holdsTyped(text, kind, test) {
  return typedTermsOf(text, { booleans: kind === 'bool' })[kind].some(([v]) => test(v));
}

function compareTyped(kind, held, operand) {
  if (kind === 'date' || kind === 'time') return cmp(held, operand);
  return null;
}

// A string operand that is wholly a date (YYYY-MM-DD), a time of day (hh:mm[:ss[.f]]) or a duration (ISO 8601), as StoredTime reads one; else null.
function typedOperand(text) {
  if (typeof text !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return { kind: 'date', value: text };
  const time = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?$/.exec(text);
  if (time) return { kind: 'time', value: ((Number(time[1]) * 60 + Number(time[2])) * 60 + Number(time[3] ?? 0)) * 10_000_000 + Number((time[4] ?? '').padEnd(7, '0') || 0) };
  const duration = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(text);
  if (duration && text !== 'P' && !text.endsWith('T')) {
    const ticks = Math.round(((Number(duration[2] ?? 0) * 24 + Number(duration[3] ?? 0)) * 60 + Number(duration[4] ?? 0)) * 60 * 10_000_000 + Number(duration[5] ?? 0) * 10_000_000);
    return { kind: 'time', value: duration[1] ? -ticks : ticks };
  }
  return null;
}

function instantOrder(a, b) {
  const x = Date.parse(withZone(a));
  const y = Date.parse(withZone(b));
  return Number.isNaN(x) || Number.isNaN(y) ? null : cmp(x, y);
}
const withZone = (t) => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : /[zZ]|[+-]\d{2}:\d{2}$/.test(t) ? t : `${t}Z`);

// UTF-8 order is code point order (Utf8Order.Compare).
function utf8Order(a, b) {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); ++i) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return Math.sign(d);
  }
  return Math.sign(x.length - y.length);
}

// ---- the text tests (TextPhrase, NearWindow, the wildcard word) ---------------------------------------------------------------

function positionsOf(text) {
  const positions = new Map();
  parseWords(text).forEach((word, at) => { if (!positions.has(word)) positions.set(word, []); positions.get(word).push(at); });
  return positions;
}

function holdsPhrase(text, words) {
  if (words.length === 0) return false;
  const positions = positionsOf(text);
  return phraseHolds(words.map((w) => positions.get(w) ?? null));
}

function holdsNear(text, near) {
  const words = near?.words ?? [];
  if (words.length === 0) return false;
  const positions = positionsOf(text);
  const flags = near.like ?? [];
  const slots = words.map((w, k) => {
    if (w && typeof w === 'object') return { anyOf: (w.anyOf ?? []).map((f) => String(f)) };
    return flags[k] ? { pattern: WildcardPattern.parse(String(w)).lowered() } : { word: String(w) };
  });
  if (slots.every((s) => s.word !== undefined)) return nearHolds(slots.map((s) => s.word), slots.map((s) => positions.get(s.word) ?? null), near.range, near.ordered === true);
  const lists = slots.map((s) => {
    if (s.word !== undefined) return positions.get(s.word) ?? null;
    const merged = [];
    for (const [word, at] of positions) if (s.anyOf ? s.anyOf.includes(word) : !s.pattern.isEmpty && s.pattern.isMatch(word)) merged.push(...at);
    return merged.length ? merged.sort((a, b) => a - b) : null;
  });
  return listsWithinRange(lists, near.range, near.ordered === true);
}

function holdsWordLike(text, pattern) {
  const lowered = WildcardPattern.parse(pattern).lowered();
  return !lowered.isEmpty && parseWords(text).some((w) => lowered.isMatch(w));
}

// ---- the search ------------------------------------------------------------------------------------------------------------

const pad = (n, w = 2) => String(n).padStart(w, '0');
const packed = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`; };
function termTime(stored) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.(\d{1,7}))?/.exec(stored);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) + Math.floor(Number((m[7] ?? '').padEnd(7, '0') || 0) / 10_000);
}
const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) ++i; return a.slice(0, i); };

/** An entry the search found: its id, its time (ms since 1970, UTC; null when it has none), its JSON object and its record JSON as the box shows it. */
async function hitOf(table, id, signal) {
  const record = await table.record(id, { signal });
  if (record === null) return null;
  const json = table.recordJson(record);
  const entry = JSON.parse(json);
  const time = typeof entry[TIME_FIELD] === 'string' ? Date.parse(withZone(entry[TIME_FIELD])) : NaN;
  return { id, time: Number.isNaN(time) ? null : time, entry, json };
}

// The ids under the time index's terms in [low, high), ascending; stopped (and reported) past `cap`.
async function windowIds(table, low, high, cap, narrowest, signal) {
  const prefix = commonPrefix(packed(low), packed(high - 1));
  const ids = [];
  for await (const [stored] of table.terms(TIME_FIELD, prefix, { signal })) {
    const time = termTime(stored);
    if (time === null || time < low) continue;
    if (time >= high) break;
    for (const id of await table.termIds(TIME_FIELD, stored, { signal })) {
      ids.push(id);
      if (ids.length > cap && !narrowest) return { ids, overflowed: true };
    }
  }
  return { ids, overflowed: false };
}

async function* windows(table, logTable, condition, from, to, options) {
  const signal = options.signal;
  const cap = Math.max(1, options.cap ?? WINDOW_CAP);
  const range = to - from;
  if (range <= 0) return;
  let span = Math.min(range, FIRST_SPAN);
  let high = to;
  for (let count = 0; high > from; ++count) {
    if (count >= MAX_WINDOWS) throw new RangeError(`a log search asked for more than ${MAX_WINDOWS} windows`);
    signal?.throwIfAborted();
    const low = Math.max(from, high - span);
    const narrowest = high - low <= NARROWEST_SPAN;
    const { ids, overflowed } = await windowIds(table, low, high, cap, narrowest, signal);
    if (overflowed) { span = Math.max(NARROWEST_SPAN, Math.floor((high - low) / 2)); continue; }
    const hits = [];
    for (const id of ids) {
      const hit = await hitOf(table, id, signal);
      if (hit && (condition === null || evaluate(condition, hit.entry, logTable))) hits.push(hit);
    }
    hits.sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || b.id - a.id);
    yield hits;
    high = low;
    if (ids.length < cap / 4 && span < range) span = Math.min(range, span * 2);
  }
}

/** The entries `condition` matches with `from` <= time < `to` (ms, UTC), newest first. */
export async function* newestFirst(table, logTable, condition, from, to, options = {}) {
  for await (const hits of windows(table, logTable, condition, from, to, options)) yield* hits;
}

/** The entries `condition` matches in the range by the coordination level of `rank` (conditions) and `weights`, highest first, newest first within a score. */
export async function* ranked(table, logTable, condition, rank, weights, from, to, options = {}) {
  const score = (entry) => rank.reduce((sum, term, k) => sum + (evaluate(term, entry, logTable) ? (weights[k] ?? 1) : 0), 0);
  const scores = new Set();
  for await (const hits of windows(table, logTable, condition, from, to, options)) for (const hit of hits) scores.add(score(hit.entry));
  for (const wanted of [...scores].sort((a, b) => b - a)) {
    for await (const hits of windows(table, logTable, condition, from, to, options)) for (const hit of hits) if (score(hit.entry) === wanted) yield hit;
  }
}

/** A table with no time: the entries `condition` matches, in id order. */
export async function* idOrder(table, logTable, condition, options = {}) {
  for await (const { id } of table.records({ signal: options.signal })) {
    const hit = await hitOf(table, id, options.signal);
    if (hit && (condition === null || evaluate(condition, hit.entry, logTable))) yield hit;
  }
}

/** How many entries `condition` matches in the range (all, with no range), counted no further than `cap`. */
export async function countMatches(table, logTable, condition, from, to, cap, options = {}) {
  let count = 0;
  const hits = from === null || to === null ? idOrder(table, logTable, condition, options) : newestFirst(table, logTable, condition, from, to, options);
  for await (const _ of hits) if (++count >= cap) break;
  return count;
}

// ---- relevance (LogSearch.RankedAsync with the engine's RelevanceWeightsAsync) -----------------------------------------------------------

/** The most entries a query ranked by relevance keeps: the best of the whole range (LogSearch.RankCap). */
export const RANK_CAP = 10_000;

/** The index path a field's words are read at (the engine planner's WordTermOf): a declared field's name, an open name as written, `~any` for `*`. */
export function wordPathOf(field, logTable) {
  const target = logTable.resolve(field);
  switch (target.kind) {
    case 'declared': return target.field.name + (field && field.includes('.') ? field.slice(field.indexOf('.')) : '');
    case 'open': return field;
    case 'any': return '~any';
    default: return null;
  }
}

// The one word a ranking term's condition tests on words, with its path, or null (RecordCollection.RelevanceWeightsAsync's two cases).
function oneWordOf(condition, logTable) {
  const [field, test] = Object.entries(condition ?? {})[0] ?? [];
  if (!field || field === 'And' || field === 'Or' || field === 'Not' || !test || typeof test.HasWord !== 'string') return null;
  const words = parseWords(test.HasWord);
  if (words.length !== 1) return null;
  const target = logTable.resolve(field === ANY_FIELD ? null : field);
  const holdsWords = target.kind === 'any' ? true : logTable.isWordField(field === ANY_FIELD ? null : field);
  const path = field === ANY_FIELD ? '~any' : wordPathOf(field, logTable);
  return holdsWords && path ? { field, path, word: words[0] } : null;
}

// How often `word` stands among the words the entry holds at `field` (a declared field, an open path, or `*`): a posting's frequency.
function frequencyIn(entry, field, word, logTable) {
  const leaves = leavesOf(field, entry, logTable);
  let n = 0;
  for (const leaf of leaves) if (typeof leaf === 'string') for (const w of parseWords(leaf)) if (w === word) ++n;
  return n;
}

/**
 * One ranking term's RELEVANCE WEIGHT in each of `entries` (`{ id, entry }`, which all match it): BM25 for a one-word term on words, one occurrence at the
 * term's own document frequency for any other (RecordCollection.RelevanceWeightsAsync's two cases). Whatever indexes the table keeps (2026-11-11): a
 * word's frequency is counted in the entry's own text, and a table with no `~dl` lengths weighs every entry as average. `source` is the table's own
 * figures: `countIndexed()`, `terms(path, prefix)` (`[stored, count]`), `fieldLengths(path, ids)` and `countMatching(test)`, keyed as `entries` are.
 * @returns {Promise<Map<*, number>>} each entry's weight by its id
 */
export async function relevanceWeights(source, logTable, test, entries, options = {}) {
  const signal = options.signal;
  const records = await source.countIndexed({ signal });
  const weights = new Map();
  const one = oneWordOf(test, logTable);
  if (!one) {
    const weight = termWeight(1, await source.countMatching(test, { signal }), records);
    for (const { id } of entries) weights.set(id, weight);
    return weights;
  }
  let documentFrequency = 0;
  for await (const [stored, count] of source.terms(one.path, one.word, { signal })) { if (stored === one.word) { documentFrequency = count; break; } }
  const { lengths, average } = await source.fieldLengths(one.path, entries.map((e) => e.id), { signal });
  for (const { id, entry } of entries) weights.set(id, termWeight(frequencyIn(entry, one.field, one.word, logTable), documentFrequency, records, lengths.get(id) ?? 0, average));
  return weights;
}

/**
 * The entries `condition` matches in the range by RELEVANCE (each ranking term's weight in each entry it matches, from the table's `weigh`, times the
 * term's WEIGHT, summed), highest first, then newest, then the greater id; the best RANK_CAP only. A term the table cannot weigh (`weigh` answering null)
 * counts its WEIGHT alone, as LogSearch.ScoresAsync does.
 */
export async function* rankedByRelevance(table, logTable, condition, rank, weights, from, to, options = {}) {
  const signal = options.signal;
  const best = [];
  const keep = () => {
    best.sort((a, b) => b.score - a.score || (b.hit.time ?? -Infinity) - (a.hit.time ?? -Infinity) || b.hit.id - a.hit.id);
    best.length = Math.min(best.length, RANK_CAP);
  };
  for await (const hits of windows(table, logTable, condition, from, to, options)) {
    const scores = new Map(hits.map((h) => [h.id, 0]));
    for (let k = 0; k < rank.length; ++k) {
      const weight = weights[k] ?? 1;
      const matched = hits.filter((h) => evaluate(rank[k], h.entry, logTable));
      if (matched.length === 0) continue;
      const relevance = await table.weigh(rank[k], matched.map((h) => h.id), { signal });
      for (const h of matched) scores.set(h.id, scores.get(h.id) + weight * (relevance === null ? 1 : relevance.get(h.id) ?? 0));
    }
    for (const h of hits) best.push({ hit: h, score: scores.get(h.id) });
    if (best.length > RANK_CAP * 2) keep();
  }
  keep();
  for (const { hit } of best) yield hit;
}
