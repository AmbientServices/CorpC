/**
 * <pitch>
 * The ORDER a ranked query's hits are shown in (docs/QUERY_LANGUAGE.md §5 "The order"), kept apart from the evaluator, whose results stay
 * ascending id streams (SPEC "Query results are sets of rids, ascending"): the set answers WHICH records, this answers in what order to list them,
 * a page at a time. Data access: it runs below the session, over an engine's own ids (src/session/query/query.js; writing a score down is the
 * display's, src/web/core/score.js, 2026-10-30).
 * </pitch>
 * <pledge>
 * Where the session weighs (`session.ranksByRelevance`: a store's own, whatever indexes it keeps, since 2026-11-11) the score is RELEVANCE
 * (QueryEvaluator.RankAsync): the sum over the query's distinct SCORED TERMS (below) of each one's weight in the record,
 * TextRelevance.TermWeight = BM25 — a word's from its postings' frequencies (where they carry none, the frequency counted in the record's own text,
 * `session.frequencyInRecord`, as CorpusQuerySource's weigher counts it) and the record's length in the field (its `~dl` term, session.lengthsOf;
 * none weighs as average, as every record does in a store keeping no frequencies) (the default fields: its FileName weight plus its SearchText weight), a phrase's or a wildcard's, which has no one
 * frequency, a single occurrence's at its own document frequency and average length. Where the session cannot weigh (ranksByRelevance false) it
 * is the COORDINATION LEVEL: the summed weights of the scored terms (phrases, proximities and wildcards included) a record satisfies. Highest first;
 * ties ascending id (the explorer's own order) either way.
 * (2026-10-22) The SCORED TERMS are the ranking terms when there are any, and only them; with none, the boolean query's positive terms
 * (evaluator.js scoredTerms). Each one's contribution is multiplied by its WEIGHT (`WEIGHT v`; a term written twice counts once, at its largest), so
 * the coordination level is the sum of the weights of the scored terms a record holds. A proximity scores as a phrase does. `TOP n` then keeps the
 * first n records of the order, ranked or not (query.js).
 * (2026-11-02, stemming) A bare word that stood for several forms (a scored term's `stemmed`) is ONE term scored as a wildcard is, whatever forms
 * a record holds; one whose expansion found only the word itself scores as that word.
 * (2026-10-24) Either way each record's score is then multiplied by its BOOST (FsEntry.BoostNumerator / BoostDenominator, RankBoost; a missing one is
 * 1), read from the two boost fields' indexes.
 * (2026-11-03) A PAGE AT A TIME: `rankPage(result, prepared, { after, keep })` answers the best `keep` hits after a cursor (`{ score, id }`: those
 * scoring less, or as much with a greater id), each `{ id, score }`, and the highest score in the whole result (`maxScore`, 0 when nothing scores).
 * `prepareRanking(session, scored)` reads once what every page needs (the record count N, each word's document frequency, each field's mean length).
 * SHARED STATISTICS (docs/QUERY_LANGUAGE.md §11): `prepareRanking(…, { statistics })` divides by them in
 * place of the session's own figures — N their records, a word's df its holders in each field, a field's mean their total over their count, any
 * other term's df its holders — each the session's own where they do not name the term (by its clause as written) or the field.
 * `relevanceStatistics(session, scored)` gives the session's own figures, to be summed with other corpora's.
 * </pledge>
 * <plan>
 * One pass over the result's stream per page: each page of the result is scored as it is read — a scored term's postings read beside it over the
 * same range (with their frequencies where relevance needs them), each record's length and boost from a window of WINDOW_IDS ids read from their
 * indexes — and the best `keep` past the cursor kept in a heap. Where the postings carry no frequencies a page's holders of the scored words are read
 * once (`session.records`), whatever number of words weighs them, as a phrase's candidates are. MEMORY: a page per stream, a window's lengths (a byte
 * per id per field) and boosts (only the records that have one), a page's holders' records where they are read, and the heap of `keep` hits; never a
 * score per hit of the result.
 * </plan>
 */

import { rangeOf, WINDOW_IDS } from './streams.js';
import { parseWords } from '../../shared/words.js';
import { defaultFields, positiveLeaves, scoredTerms } from './evaluator.js';
import { signalOf, throwIfAborted, isAbortError } from '../loader.js';
import { engineOf } from '../mapping.js';
import { yieldIfDue } from '../../shared/yielding.js';
import { termWeight } from './bm25.js';

// Kept here for its callers: the positive leaves of an evaluated tree, and a parse's scored terms (evaluator.js).
export { positiveLeaves, scoredTerms };

/** The two fields a record's ranking boost is stored in (FsEntry.BoostNumerator, BoostDenominator). */
export const BOOST_FIELDS = ['BoostNumerator', 'BoostDenominator'];
/** RankBoost.MaxTerm and MaxValue: a stored pair outside these is no boost (1). */
export const BOOST_MAX_TERM = 1_000_000;
export const BOOST_MAX_VALUE = 9999;
// The most distinct values read per boost field: far more than any corpus declares, and a bound on a field nothing should have filled.
const MAX_BOOST_TERMS = 4096;
/** The most pages one pass reads before it is a runaway. */
const MAX_READS = 1 << 24;

/**
 * RankBoost.Of: the value of the boost `numerator`/`denominator`, or 1 when either is not a whole number from 1, or the reduced pair or the value is out
 * of range.
 */
export function boostValue(numerator, denominator) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 1 || denominator < 1) return 1;
  let a = numerator, b = denominator;
  while (b !== 0) [a, b] = [b, a % b];   // Euclid: bounded, the operands at least halve every two steps
  const n = numerator / a, d = denominator / a;
  if (n > BOOST_MAX_TERM || d > BOOST_MAX_TERM || n > d * BOOST_MAX_VALUE || d > n * BOOST_MAX_VALUE) return 1;
  return n / d;
}

// BM25 itself (TextRelevance) is src/session/query/bm25.js, a module that imports nothing, so a log search's weighing (src/session/logsearch.js), which
// the in-browser engine answers /relevance with, reads it without importing the query evaluator; it is re-exported here for this module's readers.
export { BM25_K1, BM25_B, termWeight } from './bm25.js';

/**
 * What every page of one ranked query needs, read once: whether it ranks by relevance, the record count BM25 divides by, and for each scored term
 * how it scores — a word term its fields, tokens and their document frequencies, any other its single weight.
 * @param {object} session  the engine that evaluated the query
 * @param {{ node: object, weight: number, evaluated: object }[]} scored  evaluator.js scoredTerms
 * @param {{ scope?: object|null, signal?: AbortSignal }} [options]
 */
export async function prepareRanking(session, scored, options = {}) {
  session = engineOf(session);
  const signal = signalOf(options);
  const byRelevance = !!session.ranksByRelevance && typeof session.termStream === 'function';
  // (2026-11-12, §11) Shared figures, summed over several corpora: they replace this engine's own wherever they name the term or the field.
  const shared = byRelevance ? options.statistics ?? null : null;
  let records = null;
  if (shared) records = Number(shared.records) || 0;
  else if (byRelevance) {
    try {
      records = Number(await session.indexedRecordCount?.({ signal })) || 0;
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw e;
      records = 0;
    }
  }
  const fieldScope = options.scope?.fieldScope ?? options.scope?.field ?? null;
  const lengths = new Map();   // field → session.lengthsOf(field), read once
  const lengthsOf = async (field) => {
    if (!lengths.has(field)) lengths.set(field, typeof session.lengthsOf === 'function' ? await session.lengthsOf(field, { signal }) : null);
    return lengths.get(field);
  };
  const terms = [];
  for (const { node, weight = 1, evaluated, stemmed } of scored) {
    const figures = shared ? sharedTermOf(shared, node) : null;
    if (byRelevance && weighedAsWord(session, node, stemmed, fieldScope)) {
      const fields = await wordFields(session, node.field ?? fieldScope, node.term, lengthsOf, signal);
      if (shared) {
        for (const f of fields) {
          const held = f.tokens.length === 1 ? figures?.fields?.find((x) => x.field === f.field)?.holders : undefined;
          if (held !== undefined) f.dfs = [Number(held)];
          const length = shared.lengths.find((x) => x.field === f.field);
          if (length) f.average = length.counted > 0 ? length.total / length.counted : 0;
        }
      }
      terms.push({ kind: 'word', weight, fields });
    } else {
      // A phrase, a proximity, a wildcard or a stemmed word (the OR of its forms, 2026-11-02) has no one frequency: a single occurrence's weight at
      // its own document frequency (§11: the shared one, where the figures name the term).
      const df = figures ? Number(figures.holders) : evaluated.hitCount;
      terms.push({ kind: 'member', evaluated, value: (byRelevance ? termWeight(1, df, Math.max(records, df)) : 1) * weight });
    }
  }
  const boostTerms = await boostTermsOf(session, signal);
  return { session, byRelevance, records: byRelevance ? records : null, terms, boostTerms, signal };
}

/**
 * (2026-11-12, §11) The figures `prepareRanking` divides by here, for the scored terms `scored`: `{ records, terms, lengths }`, each term named by
 * its clause as written, with its holders whatever the filter keeps and, for a word weighed by its frequency, its holders in each field it is
 * weighed in; each such field's length total over the records with a length there. Null where the engine cannot weigh. (A word of several tokens
 * names no field: no one count stands for it, and the scoring engine's own are used.)
 * @param {object} session  the engine
 * @param {{ node: object, weight: number, evaluated: object, stemmed?: boolean }[]} scored  evaluator.js scoredTerms
 * @param {{ scope?: object|null, signal?: AbortSignal }} [options]
 */
export async function relevanceStatistics(session, scored, options = {}) {
  session = engineOf(session);
  const signal = signalOf(options);
  if (!session.ranksByRelevance || typeof session.termStream !== 'function') return null;
  const records = Number(await session.indexedRecordCount?.({ signal })) || 0;
  const fieldScope = options.scope?.fieldScope ?? options.scope?.field ?? null;
  const cache = new Map();
  const lengthsOf = async (field) => {
    if (!cache.has(field)) cache.set(field, typeof session.lengthsOf === 'function' ? await session.lengthsOf(field, { signal }) : null);
    return cache.get(field);
  };
  const terms = [];
  const lengths = [];
  for (const { node, evaluated, stemmed } of scored) {
    let fields = [];
    if (weighedAsWord(session, node, stemmed, fieldScope)) {
      const weighed = await wordFields(session, node.field ?? fieldScope, node.term, lengthsOf, signal);
      fields = weighed.filter((f) => f.tokens.length === 1).map((f) => ({ field: f.field, holders: f.dfs[0] }));
      for (const f of weighed) {
        if (!lengths.some((l) => l.field === f.field)) lengths.push({ field: f.field, total: f.lengths?.total ?? 0, counted: f.lengths?.counted ?? 0 });
      }
    }
    terms.push({ clause: writtenClause(node), holders: evaluated.hitCount, fields });
  }
  return { records, terms, lengths };
}

// Whether a scored term weighs by its frequency (a word), or as one occurrence at its own count: a phrase, a proximity, a wildcard, a stemmed word.
// (A `Level` or `Headings.N` term is one stored term since 2026-11-19, so it weighs as a word.)
function weighedAsWord(session, node, stemmed, fieldScope) {
  return node.type === 'term' && !stemmed;
}

/**
 * (2026-11-12, §11) Several corpora's figures added: records, each term's holders in total and in each field, each field's length total and count;
 * a term or field one lacks counts 0 there. Names keep the order they were first seen in (RelevanceStatistics.Sum).
 * @param {{ records: number, terms: object[], lengths: object[] }[]} parts
 */
export function sumStatistics(parts) {
  let records = 0;
  const terms = new Map();   // clause key → { clause, holders, fields: Map(field → holders) }
  const lengths = new Map();   // field → { total, counted }
  for (const part of parts) {
    records += Number(part.records) || 0;
    for (const t of part.terms ?? []) {
      const key = canonical(writtenClause(t.clause));
      const sum = terms.get(key) ?? terms.set(key, { clause: writtenClause(t.clause), holders: 0, fields: new Map() }).get(key);
      sum.holders += Number(t.holders) || 0;
      for (const f of t.fields ?? []) sum.fields.set(f.field, (sum.fields.get(f.field) ?? 0) + (Number(f.holders) || 0));
    }
    for (const l of part.lengths ?? []) {
      const sum = lengths.get(l.field) ?? lengths.set(l.field, { total: 0, counted: 0 }).get(l.field);
      sum.total += Number(l.total) || 0;
      sum.counted += Number(l.counted) || 0;
    }
  }
  return {
    records,
    terms: [...terms.values()].map((t) => ({ clause: t.clause, holders: t.holders, fields: [...t.fields].map(([field, holders]) => ({ field, holders })) })),
    lengths: [...lengths].map(([field, { total, counted }]) => ({ field, total, counted })),
  };
}

// A term as §11 names it: the clause as the request wrote it, without its weight or children.
function writtenClause(node) {
  const { weight, children, child, ...own } = node;   // eslint-disable-line no-unused-vars
  return own;
}

// The same JSON whatever order its members were written in.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

// The shared figures of the term written as `node`, or null when they lack it (§11: figures are matched by the clause).
function sharedTermOf(shared, node) {
  const key = canonical(writtenClause(node));
  return shared.terms.find((t) => canonical(writtenClause(t.clause)) === key) ?? null;
}

// One term leaf's fields as relevance reads them (ExplorerSession.TermWeightsAsync): its field, or with none the default fields, whose weights add
// (the file-name field's, then SearchText's); a field the session does not index is the unknown-field rule's literal `field:term` over the default
// fields, as the evaluator found it. In each, a word field's term is its tokens, which weigh as the sum of their weights in the records holding
// them all; a value field's term, or a literal, is the one term.
async function wordFields(session, field, term, lengthsOf, signal) {
  let effectiveField = field;
  let effectiveTerm = term;
  if (field !== null && field !== undefined && !session.hasField(field)) { effectiveField = null; effectiveTerm = `${field}:${term}`; }
  const literal = effectiveTerm !== term;
  const fields = effectiveField === null || effectiveField === undefined ? defaultFields(session).filter((f) => session.hasField(f)) : [effectiveField];
  const out = [];
  for (const f of fields) {
    let tokens = [effectiveTerm];
    if (!literal && session.isWordField?.(f)) {
      const words = [...new Set(parseWords(effectiveTerm))];
      if (words.length > 0) tokens = words;
    }
    const dfs = [];
    for (const token of tokens) dfs.push(Number(await session.countIds(f, token, { signal })) || 0);
    out.push({ field: f, tokens, dfs, lengths: await lengthsOf(f) });
  }
  return out;
}

// Each boost field's values (ExplorerSession.BoostsAsync reads one term list per field): [{ k, field, term, value }]. None for a session without
// the fields (a store synced before boosts), and every record then weighs 1.
async function boostTermsOf(session, signal) {
  const out = [];
  if (typeof session?.enumerateTerms !== 'function' || typeof session.termStream !== 'function' || typeof session.hasField !== 'function') return out;
  for (const [k, field] of BOOST_FIELDS.entries()) {
    if (!session.hasField(field)) continue;
    for await (const [term] of session.enumerateTerms(field, '', { signal, max: MAX_BOOST_TERMS })) {
      const value = Number(term);
      if (Number.isSafeInteger(value) && value >= 1) out.push({ k, field, term, value });   // else not a number the sync wrote: it boosts nothing
    }
  }
  return out;
}

/**
 * One pass's scorer: the scored terms' streams opened afresh (a stream reads forward only), and the window of lengths and boosts the ids being scored
 * fall in. `score(ids)` scores one ascending page.
 */
async function scorerOf(prepared) {
  const { session, byRelevance, records, signal } = prepared;
  // Where the postings carry no frequencies, a word's are counted in the records themselves (2026-11-11).
  const counting = byRelevance && !session.keepsFrequencies && typeof session.frequencyInRecord === 'function' && typeof session.records === 'function';
  const parts = [];
  for (const term of prepared.terms) {
    if (term.kind === 'member') { parts.push({ kind: 'member', stream: await term.evaluated.open(), value: term.value }); continue; }
    const fields = [];
    for (const f of term.fields) {
      const streams = await Promise.all(f.tokens.map((t) => session.termStream(f.field, t, { data: 'frequency', signal })));
      fields.push({ ...f, streams });
    }
    parts.push({ kind: 'word', weight: term.weight, fields });
  }
  let windowLo = -1;
  let lengthWindows = new Map();   // lengths object → Uint8Array over the window
  let boosts = new Map();          // id → boost other than 1, over the window
  const loadWindow = async (lo) => {
    const hi = lo + WINDOW_IDS;
    lengthWindows = new Map();
    for (const part of parts) {
      if (part.kind !== 'word') continue;
      for (const f of part.fields) if (f.lengths && !lengthWindows.has(f.lengths)) lengthWindows.set(f.lengths, await f.lengths.window(lo, hi));
    }
    boosts = await boostWindow(session, prepared.boostTerms, lo, hi, signal);
    windowLo = lo;
  };
  return {
    async score(ids) {
      const scores = new Float64Array(ids.length);
      // A page may cross a window's edge: each run of ids within one window is scored with that window.
      for (let from = 0; from < ids.length;) {
        const lo = Math.floor(ids[from] / WINDOW_IDS) * WINDOW_IDS;
        if (lo !== windowLo) await loadWindow(lo);
        let to = from;
        while (to < ids.length && ids[to] < lo + WINDOW_IDS) ++to;
        await scoreRange(parts, ids, from, to, scores, byRelevance, records, lengthWindows, windowLo, counting ? { session, signal } : null);
        for (let i = from; i < to; ++i) { const b = boosts.get(ids[i]); if (b !== undefined) scores[i] *= b; }
        from = to;
      }
      return scores;
    },
  };
}

// The most records one read asks for (session.records takes at most 10,000).
const RECORD_READ = 1000;

// Adds every part's contribution to scores[from..to) (ids ascending, all within the window at windowLo). `counting` (a store keeping no frequencies)
// has each word's frequency counted in the record itself: the words' holders in the range are gathered first, so each record is read once.
async function scoreRange(parts, ids, from, to, scores, byRelevance, records, lengthWindows, windowLo, counting = null) {
  const lo = ids[from], hi = ids[to - 1];
  const pending = [];   // counting: { i, f, weight } per record holding a word's every token in a field
  for (const part of parts) {
    if (part.kind === 'member') {
      const held = (await rangeOf(part.stream, lo, hi)).ids;
      let j = 0;
      for (let i = from; i < to; ++i) {
        while (j < held.length && held[j] < ids[i]) ++j;
        if (j < held.length && held[j] === ids[i]) scores[i] += part.value;
      }
      continue;
    }
    for (const f of part.fields) {
      // Each token's frequencies over the range; a record scores in this field only when it holds every token.
      const tokens = [];
      for (const stream of f.streams) tokens.push(await rangeOf(stream, lo, hi));
      const window = f.lengths ? lengthWindows.get(f.lengths) : null;
      const average = f.average ?? f.lengths?.average ?? 0;   // §11: the shared mean, where the figures name the field
      const at = tokens.map(() => 0);
      for (let i = from; i < to; ++i) {
        const id = ids[i];
        let sum = 0, all = true;
        for (let k = 0; k < tokens.length; ++k) {
          const t = tokens[k];
          while (at[k] < t.ids.length && t.ids[at[k]] < id) ++at[k];
          if (!(at[k] < t.ids.length && t.ids[at[k]] === id)) { all = false; break; }
          if (!byRelevance || counting) continue;
          const tf = t.frequencies?.[at[k]] ?? 1;   // a posting with no frequency counts once
          const bucket = window ? window[id - windowLo] : 0;
          const length = bucket > 0 ? f.lengths.length(bucket - 1) : 0;   // none known weighs as average
          sum += termWeight(tf, f.dfs[k], records, length, average);
        }
        if (!all) continue;
        if (counting) pending.push({ i, f, weight: part.weight });
        else scores[i] += (byRelevance ? sum : 1) * part.weight;
      }
    }
  }
  if (!counting || pending.length === 0) return;
  // ONE READ OF EACH HOLDER, whatever number of words it holds; a record gone since its postings were written counts each token once.
  const wanted = [...new Set(pending.map((p) => ids[p.i]))];
  const entries = new Map();
  for (let at = 0; at < wanted.length; at += RECORD_READ) {
    const chunk = wanted.slice(at, at + RECORD_READ);
    const read = await counting.session.records(chunk, { signal: counting.signal });
    throwIfAborted(counting.signal);
    chunk.forEach((id, k) => { if (read[k]) entries.set(id, read[k]); });
  }
  for (const { i, f, weight } of pending) {
    const entry = entries.get(ids[i]);
    let sum = 0;
    for (let k = 0; k < f.tokens.length; ++k) {
      const tf = entry ? counting.session.frequencyInRecord(entry, f.field, f.tokens[k]) : 1;
      sum += termWeight(tf, f.dfs[k], records, 0, 0);   // a store keeping no frequencies keeps no lengths: every record weighs as average
    }
    scores[i] += sum * weight;
  }
}

// Each record's boost other than 1 within [lo, hi) (ExplorerSession.BoostsAsync): one read per distinct value, over the window alone.
async function boostWindow(session, boostTerms, lo, hi, signal) {
  const found = new Map();   // id -> [numerator, denominator]
  for (const { k, field, term, value } of boostTerms) {
    throwIfAborted(signal);
    const stream = await session.termStream(field, term, { signal });
    for (const id of (await rangeOf(stream, lo, hi - 1)).ids) {
      const pair = found.get(id) ?? [1, 1];
      pair[k] = value;
      found.set(id, pair);
    }
  }
  const boosts = new Map();
  for (const [id, [n, d]] of found) { const value = boostValue(n, d); if (value !== 1) boosts.set(id, value); }
  return boosts;
}

/**
 * The best `keep` hits of `result` after `after` (`{ score, id }`, or null for the first page), highest score first and ties ascending id, each
 * `{ id, score }`; and `maxScore`, the highest score in the result. ONE PASS over the result's stream.
 * @param {{ open: () => Promise<object> }} result  an evaluated clause (evaluator.js)
 * @param {object} prepared  prepareRanking's
 * @param {{ after?: { score: number, id: number }|null, keep: number }} options
 */
export async function rankPage(result, prepared, { after = null, keep }) {
  const signal = prepared.signal;
  const scorer = await scorerOf(prepared);
  const stream = await result.open();
  const heap = new BestHits(Math.max(0, keep));
  let maxScore = 0, read = null;
  for (let reads = 0; reads < MAX_READS; ++reads) {
    const page = await stream.read(read);
    if (!page) return { hits: heap.sorted(), maxScore };
    const scores = await scorer.score(page.ids);
    for (let i = 0; i < page.ids.length; ++i) {
      const id = page.ids[i], score = scores[i];
      if (score > maxScore) maxScore = score;
      if (after === null || score < after.score || (score === after.score && id > after.id)) heap.offer(id, score);
    }
    read = page.ids[page.ids.length - 1];
    await yieldIfDue();
    throwIfAborted(signal);
  }
  throw new RangeError('a ranking read more pages than any corpus holds');
}

// The best n hits offered, by score descending then id ascending: a heap whose top is the worst kept.
class BestHits {
  constructor(n) { this.n = n; this.ids = []; this.scores = []; }
  // Whether hit a orders after hit b (is worse).
  static worse(sa, ia, sb, ib) { return sa < sb || (sa === sb && ia > ib); }
  offer(id, score) {
    if (this.n === 0) return;
    if (this.ids.length < this.n) { this.ids.push(id); this.scores.push(score); this.#up(this.ids.length - 1); return; }
    if (!BestHits.worse(this.scores[0], this.ids[0], score, id)) return;
    this.ids[0] = id; this.scores[0] = score;
    this.#down(0);
  }
  sorted() {
    const out = this.ids.map((id, i) => ({ id, score: this.scores[i] }));
    return out.sort((a, b) => b.score - a.score || a.id - b.id);
  }
  #swap(i, j) { [this.ids[i], this.ids[j]] = [this.ids[j], this.ids[i]]; [this.scores[i], this.scores[j]] = [this.scores[j], this.scores[i]]; }
  #up(i) {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!BestHits.worse(this.scores[i], this.ids[i], this.scores[p], this.ids[p])) return;
      this.#swap(i, p); i = p;
    }
  }
  #down(i) {
    for (let guard = 0; guard < 64; ++guard) {
      const l = 2 * i + 1, r = l + 1;
      let w = i;
      if (l < this.ids.length && BestHits.worse(this.scores[l], this.ids[l], this.scores[w], this.ids[w])) w = l;
      if (r < this.ids.length && BestHits.worse(this.scores[r], this.ids[r], this.scores[w], this.ids[w])) w = r;
      if (w === i) return;
      this.#swap(i, w); i = w;
    }
  }
}
