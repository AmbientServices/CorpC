/**
 * <pitch>
 * A QUERY ANSWERED BELOW THE SESSION: a query request in (docs/QUERY_LANGUAGE.md §9); its evaluated tree (every clause's count), how its hits are
 * ordered, and a page of hits out. The display never combines sets of ids or ranks, so a session whose engine is elsewhere (server-centric) answers
 * the same question where its engine is (SPEC "Queries are evaluated by data access").
 * </pitch>
 * <pledge>
 * `answerQuery(engine, request, { after, limit, signal })` is the engine API's `query` for an engine that evaluates in the browser (src/store/engine.js
 * converts its ids to strings). `request` is §9's `{ rank, filter, top, scope, stemming }`; a parse (parser.js) is taken too, made a request by
 * `requestOf` with `options.scope` and `options.stemming`. A request that is not that form is refused whole, and so is a query's TEXT
 * (2026-11-06, James: what reads data takes a structure; the caller parses). The answer, in the engine's own ids:
 * - `tree`: the set expression §5 builds from `rank` and `filter` (parser.js `setExpression`, in §9's shape: positive conjuncts beside top-level
 *   NOTs grouped under one `and`), clause for clause, `{ clause, count, children }`, `clause` the node without its children; null when there is no
 *   expression. A leaf stemming expanded also carries `stems` and `stemmed` (evaluator.js's Pledge).
 * - `ranking`: null when the request has no `rank`; else `{ terms: [{ clause, weight, count, stemmed }], byRelevance, records, maxScore }`: the scored terms,
 *   whether they score by relevance (BM25) rather than coordination level, the record count BM25 divides by (null when not by relevance), and the
 *   highest score in the result (0 when nothing scores).
 * - `count`: how many hits there are, TOP's cut applied.
 * - `hits`: at most `limit` (default 200, at most 1,000) hits after `after`, `{ id, score? }` (`score` when ranked), in the result's order: by score
 *   highest first, ties ascending id, or unranked ascending id. `after` with a position and no id asks for the page at that position, which the
 *   engine reads its way to.
 * - `next`: the cursor `{ id, position, score? }` of the page after this one, null at the end.
 * - `stems` (2026-11-02): with `stemming` naming a language, every expansion its positive bare words were searched (or, for ranking terms an unranked
 *   read does not evaluate, would be searched) by: `{ field, word, language, stem, words, complete, refused }`, `words` the forms, the word
 *   itself among them; `refused` null or why the word was searched exactly. Empty without stemming. What the display marks and reports.
 *   (2026-11-03) Under `auto`, `language` names the field's languages (`english+german`), and an expansion that left a language out (it needs the
 *   wildcard index) says which in `leftOut` and why in `leftOutBecause`.
 * - `chosen` (2026-11-03): with `stemming` 'auto', what was picked, as the query pane's title says it (`auto: english`, `auto: english (guessed)`): the
 *   default word field's (SearchText) where it was stemmed, else the first field's; null otherwise (a language chosen by hand, or off).
 * Every count in the answer is known when it resolves. An aborted signal rejects with an AbortError.
 * (2026-11-12, §11) A request carrying `statistics` `{ records, terms, lengths }` is scored by them in place of the engine's own figures (ranking.js),
 * and its ranking's `records` is theirs. `statisticsOf(engine, request, { signal })` is the engine API's `statistics`: the request's own figures here,
 * to be summed with other corpora's, or null for a request that is not ranked or an engine that cannot weigh.
 * </pledge>
 * <plan>
 * evaluator.js evaluates the set expression into clause streams and counts; a page is read from the result's stream after the cursor's id (the
 * stream the last page was read from, when this one starts past it), or, when ranked, ranking.js scores one pass over the result and keeps the
 * best RANKED_WINDOW hits after the cursor, so the pages that follow are read from them without another pass. The last KEPT_REQUESTS evaluated
 * requests are kept per engine (counts, scored terms, the ranking's facts, the window of ranked hits, the open result stream), so paging one result
 * does not evaluate it again; a first page evaluates afresh. MEMORY: per kept request its tree, a page per stream it holds open, and at most
 * RANKED_WINDOW hits.
 * </plan>
 * <priority>docs/QUERY_LANGUAGE.md §9, "Priority" (2026-11-05), which binds every engine that answers a query.</priority>
 */

import { evaluate, scoredTerms, expandPositive } from './evaluator.js';
import { prepareRanking, rankPage, relevanceStatistics } from './ranking.js';
import { takeIds } from './streams.js';
import { setExpression } from '../../shared/query/parser.js';
import { requestOf } from '../../shared/query/request.js';
import { signalOf, throwIfAborted } from '../loader.js';
import { AUTO, describeChosen } from '../../shared/detect.js';

/** The hits a page holds unless the request says otherwise, and the most it may ask for. */
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;
/** The evaluated requests kept per engine. */
const KEPT_REQUESTS = 4;
/** The ranked hits one pass keeps past its cursor, for the pages that follow (about 100 KB). */
const RANKED_WINDOW = 4096;
const MAX_TREE_DEPTH = 512;
/** The most pages (or ranked passes) a read to a position makes before it is a runaway. */
const MAX_POSITION_READS = 1 << 24;
const CLAUSE_TYPES = new Set(['term', 'phrase', 'wildcard', 'near', 'and', 'or', 'not']);

const kept = new WeakMap();   // engine → Map(request key → state), oldest first

/**
 * @param {object} engine  a session that evaluates in the browser (StoreSession)
 * @param {object} query  §9's request, or a parse
 * @param {{ after?: { id: number, position?: number, score?: number }|null, limit?: number, scope?: object|null, stemming?: string|null,
 *           signal?: AbortSignal }} [options]  scope and stemming: for a parse, which carries neither
 */
export async function answerQuery(engine, query, options = {}) {
  const signal = signalOf(options);
  const request = requestFrom(query, options.scope ?? null, options.stemming ?? null, options.statistics ?? null);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(options.limit) ? options.limit : DEFAULT_LIMIT));
  const after = options.after ?? null;
  const state = await stateOf(engine, request, after === null, signal);
  const page = await pageOf(state, after, limit, signal);
  throwIfAborted(signal);
  return {
    tree: state.evaluated ? treeOf(state.evaluated, 0) : null,
    ranking: state.prepared ? {
      terms: state.scored.map(({ node, weight, evaluated, stemmed }) => ({ clause: node, weight, count: evaluated.hitCount, stemmed: !!stemmed })),
      byRelevance: state.prepared.byRelevance,
      records: state.prepared.records || null,
      maxScore: state.maxScore ?? 0,
    } : null,
    count: state.count,
    hits: page.hits,
    next: page.next,
    stems: state.stems,
    chosen: state.chosen ?? null,
  };
}

// What `auto` picked (the Pledge's `chosen`): the default word field's detection where there was one, else the first field's.
async function chosenOf(languages) {
  const found = (await Promise.all(languages.values())).filter(Boolean);
  return describeChosen(found.find((x) => x.field === 'SearchText') ?? found[0] ?? null);
}

// §9's request from what the caller handed in, checked.
function requestFrom(query, scope, stemming, statistics = null) {
  // (2026-11-06, James) What reads data takes a structure, never a query's text: the caller parses (src/shared/query/parser.js) and sends the parse or the request.
  if (typeof query === 'string') throw new TypeError('a query\'s text is not taken where data is read: parse it first and send the parse or section 9\'s request');
  if (query && 'ok' in query) return withStatistics(requestOf(query, scope, { stemming }), statistics);
  const rank = query?.rank ?? [];
  const filter = query?.filter ?? null;
  if (!Array.isArray(rank) || !rank.every((t) => isClause(t, 0) && !['and', 'or', 'not'].includes(t.type))) throw new TypeError('a request\'s rank is a list of terms');
  if (filter !== null && !isClause(filter, 0)) throw new TypeError('a request\'s filter is a clause or null');
  const top = query?.top ?? null;
  if (top !== null && !(Number.isSafeInteger(top) && top >= 1)) throw new TypeError('a request\'s top is a whole number from 1, or null');
  const language = query?.stemming ?? null;
  if (language !== null && typeof language !== 'string') throw new TypeError('a request\'s stemming is a language or null');
  return withStatistics({ rank, filter, top, scope: { field: query?.scope?.field ?? null, type: query?.scope?.type ?? null }, stemming: language || null }, query?.statistics ?? null);
}

// (2026-11-12, §11) A request with the statistics it is scored by, when it carries any; refused whole when they are not §11's shape.
function withStatistics(request, statistics) {
  if (statistics === null || statistics === undefined) return request;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const ok = typeof statistics === 'object' && count(statistics.records) && Array.isArray(statistics.terms) && Array.isArray(statistics.lengths)
    && statistics.terms.every((t) => isClause(t?.clause, 0) && count(t.holders) && Array.isArray(t.fields ?? []) && (t.fields ?? []).every((f) => typeof f?.field === 'string' && count(f.holders)))
    && statistics.lengths.every((l) => typeof l?.field === 'string' && count(l.total) && count(l.counted));
  if (!ok) throw new TypeError('a request\'s statistics are { records, terms: [{ clause, holders, fields }], lengths: [{ field, total, counted }] }');
  return { ...request, statistics };
}

function isClause(node, depth) {
  if (!node || typeof node !== 'object' || !CLAUSE_TYPES.has(node.type) || depth > MAX_TREE_DEPTH) return false;
  if (node.type === 'and' || node.type === 'or') return Array.isArray(node.children) && node.children.every((c) => isClause(c, depth + 1));
  if (node.type === 'not') return isClause(node.child, depth + 1);
  return true;
}

// The evaluated request: kept per engine, the oldest dropped past KEPT_REQUESTS. A first page (`fresh`) evaluates it again, so a new search sees
// the store as it is now; a later page reads the evaluation its first page made.
async function stateOf(engine, request, fresh, signal) {
  const key = JSON.stringify([request.rank, request.filter, request.top, request.scope, request.stemming ?? null, request.statistics ?? null]);
  let states = kept.get(engine);
  if (!states) kept.set(engine, states = new Map());
  const known = states.get(key);
  states.delete(key);
  if (known && !fresh) { states.set(key, known); return known; }
  const state = await evaluateRequest(engine, request, signal);
  states.set(key, state);
  for (const k of states.keys()) { if (states.size <= KEPT_REQUESTS) break; states.delete(k); }
  return state;
}

async function evaluateRequest(engine, request, signal) {
  const root = setExpression(request.rank, request.filter);
  if (root === null) return { evaluated: null, scored: [], prepared: null, count: 0, maxScore: 0, window: null, reader: null, stems: [], chosen: null };
  const scope = { fieldScope: request.scope.field, schemaType: request.scope.type };
  // One expansion cache for the whole query: the set expression, the ranking terms and the marks' words share each (field, word)'s forms.
  const stemming = request.stemming ?? null;
  const stems = new Map();
  const languages = new Map();   // (2026-11-03, auto) each field's detected languages, shared as `stems` is
  const evaluated = await evaluate(root, engine, { scope, signal, stemming, stems, languages });
  const ranked = request.rank.length > 0;
  const scored = ranked ? await scoredTerms({ rank: request.rank }, evaluated, engine, { scope, signal, stemming, stems, languages }) : [];
  const prepared = ranked ? await prepareRanking(engine, scored, { scope, signal, statistics: request.statistics ?? null }) : null;
  if (stemming) await expandPositive([...request.rank, ...(request.filter ? [request.filter] : [])], engine, { scope, signal, stemming, stems, languages });
  const count = request.top === null ? evaluated.hitCount : Math.min(request.top, evaluated.hitCount);
  return { evaluated, scored, prepared, count, maxScore: null, window: null, reader: null, stems: await Promise.all(stems.values()), chosen: stemming === AUTO ? await chosenOf(languages) : null };
}

/**
 * (2026-11-12, §11) The engine API's `statistics` for an engine that evaluates in the browser: what `query`'s relevance scores would divide by here —
 * the indexed records, each scored term's holders whatever the filter keeps (named by the term as the request wrote it), a word's holders in each
 * field it is weighed in, and those fields' length totals; null for a request that is not ranked, or an engine that cannot weigh.
 * @param {object} engine  a session that evaluates in the browser (StoreSession)
 * @param {object} query  §9's request, or a parse
 * @param {{ scope?: object|null, stemming?: string|null, signal?: AbortSignal }} [options]  scope and stemming: for a parse, which carries neither
 */
export async function statisticsOf(engine, query, options = {}) {
  const signal = signalOf(options);
  const request = requestFrom(query, options.scope ?? null, options.stemming ?? null);
  const root = setExpression(request.rank, request.filter);
  if (root === null || request.rank.length === 0) return null;
  const scope = { fieldScope: request.scope.field, schemaType: request.scope.type };
  const stemming = request.stemming ?? null;
  const stems = new Map();
  const languages = new Map();
  const evaluated = await evaluate(root, engine, { scope, signal, stemming, stems, languages });
  const scored = await scoredTerms({ rank: request.rank }, evaluated, engine, { scope, signal, stemming, stems, languages });
  return relevanceStatistics(engine, scored, { scope, signal });
}

// A page of `limit` hits after `after` (the cursor's position counts the hits before the page). A cursor with a position and no id asks for the page
// at that position: the engine reads its way there.
async function pageOf(state, after, limit, signal) {
  const position = after?.position ?? 0;
  const n = Math.min(limit, state.count - position);
  if (!state.evaluated || n <= 0) {
    if (state.evaluated && state.prepared && state.maxScore === null) state.maxScore = (await rankPage(state.evaluated, state.prepared, { keep: 0 })).maxScore;
    return { hits: [], next: null };
  }
  if (after && (after.id === null || after.id === undefined) && position > 0) {
    const hits = await atPosition(state, position, n, signal);
    return { hits, next: nextOf(state, hits, position, n) };
  }
  let hits;
  if (!state.prepared) {
    // The stream the last page was read from goes on from where it stopped, when this page starts past it: pages read in order open it once.
    const from = after?.id ?? null;
    let reader = state.reader;
    if (!reader || (from ?? -1) < reader.last) reader = state.reader = { stream: await state.evaluated.open(), last: -1 };
    const ids = await takeIds(reader.stream, from, n);
    if (ids.length > 0) reader.last = ids[ids.length - 1];
    hits = ids.map((id) => ({ id }));
  } else {
    hits = fromWindow(state.window, after, n);
    if (hits === null) {
      const pass = await rankPage(state.evaluated, state.prepared, { after: after ? { score: after.score, id: after.id } : null, keep: Math.max(n, RANKED_WINDOW) });
      state.maxScore = pass.maxScore;
      state.window = { after, hits: pass.hits, complete: pass.hits.length < Math.max(n, RANKED_WINDOW) };
      hits = pass.hits.slice(0, n);
    }
  }
  throwIfAborted(signal);
  return { hits, next: nextOf(state, hits, position, n) };
}

// The cursor of the page after `hits`, which start at `position`; null at the end.
function nextOf(state, hits, position, n) {
  const last = hits[hits.length - 1];
  return hits.length === n && position + n < state.count ? { id: last.id, position: position + n, ...(state.prepared ? { score: last.score } : {}) } : null;
}

// The `n` hits from `position` on, read up to there: unranked, the result's stream counted past `position` ids a page at a time; ranked, a pass per
// RANKED_WINDOW hits before it, each keeping its window. Bounded memory either way; the work grows with `position`.
async function atPosition(state, position, n, signal) {
  if (!state.prepared) {
    const stream = await state.evaluated.open();
    let skipped = 0, after = null;
    for (let reads = 0; reads < MAX_POSITION_READS; ++reads) {
      const page = await stream.read(after);
      if (!page) return [];
      if (skipped + page.ids.length > position) {
        const ids = await takeIds(stream, page.ids[position - skipped - 1] ?? after, n);
        state.reader = { stream, last: ids[ids.length - 1] ?? -1 };
        return ids.map((id) => ({ id }));
      }
      skipped += page.ids.length;
      after = page.ids[page.ids.length - 1];
      throwIfAborted(signal);
    }
    throw new RangeError('a position past any corpus');
  }
  let cursor = null, at = 0;
  for (let passes = 0; passes < MAX_POSITION_READS; ++passes) {
    const pass = await rankPage(state.evaluated, state.prepared, { after: cursor, keep: RANKED_WINDOW });
    state.maxScore = pass.maxScore;
    if (pass.hits.length === 0) return [];
    if (at + pass.hits.length > position) {
      state.window = { after: cursor === null ? null : { ...cursor, position: at }, hits: pass.hits, complete: pass.hits.length < RANKED_WINDOW };
      return pass.hits.slice(position - at, position - at + n);
    }
    at += pass.hits.length;
    const last = pass.hits[pass.hits.length - 1];
    cursor = { score: last.score, id: last.id };
    throwIfAborted(signal);
  }
  throw new RangeError('a position past any corpus');
}

// The page after `after` from the window the last pass kept, or null when it does not hold all of it.
function fromWindow(window, after, n) {
  if (!window) return null;
  let from;
  if (after === null) from = window.after === null ? 0 : -1;
  else if (window.after !== null && window.after.id === after.id && window.after.score === after.score) from = 0;
  else {
    const at = window.hits.findIndex((h) => h.id === after.id && h.score === after.score);
    from = at < 0 ? -1 : at + 1;
  }
  if (from < 0) return null;
  if (from + n > window.hits.length && !window.complete) return null;
  return window.hits.slice(from, from + n);
}

// The tree without its streams: each clause the node less its children, with its count.
function treeOf(e, depth) {
  const children = depth < MAX_TREE_DEPTH ? (e.children ?? []).map((c) => treeOf(c, depth + 1)) : [];
  const tree = { clause: clauseOf(e.node), count: e.hitCount, children };
  if (e.stems) { tree.stems = e.stems; tree.stemmed = !!e.stemmed; }   // a stemmed leaf's expansions (2026-11-02), which the tree pane names
  return tree;
}

function clauseOf(node) {
  if (!node || typeof node !== 'object') return node;
  const { children, child, ...own } = node;   // eslint-disable-line no-unused-vars
  return own;
}
