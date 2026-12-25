/**
 * <pitch>
 * ONE QUERY ACROSS SEVERAL CORPORA (2026-11-12; docs/QUERY_LANGUAGE.md §11), with one order: the engines (the engine API, src/session/engine.js —
 * an in-browser one over a store, or, to come, a server's) are asked as one, and a ranked query's scores are on one scale across them, so the best hit
 * of any comes first. The explorer's AtomicFileDatabaseExplorer/Data/FederatedQuery.cs, in the engine API's shape. Built ahead of a screen that uses it.
 * </pitch>
 * <pledge>
 * `federatedQuery(engines, request, { signal })` runs §11's two steps: every engine's figures for the request (`statistics`), summed
 * (`sumStatistics`), then the request in every engine scored by the sum, without its TOP. Where an engine gives no figures (one that cannot weigh, or
 * has no `statistics`), every engine scores by its own and the query is `approximate`; so is one where some engine does not rank by relevance. A
 * request that is not ranked asks for no figures. It answers `{ count, ranked, byRelevance, approximate, statistics, tree, answers, page }`:
 * - `count` the engines' counts summed, cut to the request's TOP; `tree` each clause's counts summed (`{ clause, count, children }`), null where the
 *   engines' trees differ in shape; `answers` each engine's own first answer, by index; `statistics` the summed figures, null when not ranked or
 *   approximate.
 * - `page(after, limit, { signal })` answers `{ hits: [{ source, id, score? }], next }`: at most `limit` hits (1 to 1,000) after the cursor, never past
 *   `count` — ranked, by score highest first, ties by engine index, then each engine's own order; not ranked, each engine's hits in its own order, the
 *   engines in theirs. `next` is `{ after: [each engine's cursor or null], position }`, null at the end; a page may be asked after any cursor this query
 *   gave. An aborted signal rejects with an AbortError.
 * </pledge>
 * <plan>
 * The engines are asked at once. A page reads at most `limit` hits from each engine after its own cursor and merges them, so it costs a page from
 * every engine and holds k pages: bounded memory, whatever the corpora's sizes. Nothing is kept between pages but the first answers, so a cursor alone
 * says where a page starts.
 * </plan>
 */

import { sumStatistics } from './ranking.js';
import { signalOf, throwIfAborted } from '../loader.js';

/** The most hits a page holds. */
const MAX_LIMIT = 1000;
const MAX_TREE_DEPTH = 512;

/**
 * @param {object[]} engines  the corpora's engines (each with `query` and, to share figures, `statistics`), in the order ties are broken by
 * @param {object} request  §9's request; its own `statistics` are replaced by the engines' summed figures
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function federatedQuery(engines, request, options = {}) {
  const signal = signalOf(options);
  if (!Array.isArray(engines) || engines.length === 0) throw new TypeError('a query across corpora needs at least one engine');
  // TOP is the merge's cut: each engine is asked for its whole order, read only as far as the merge takes it.
  const { statistics: _ignored, ...rest } = request;   // eslint-disable-line no-unused-vars
  const each = { ...rest, top: null };
  const ranked = (request.rank ?? []).length > 0;
  let shared = null;
  let approximate = false;
  if (ranked) {
    const parts = await Promise.all(engines.map((e) => (typeof e.statistics === 'function' ? e.statistics(each, { signal }) : null)));
    if (parts.every((p) => p !== null && p !== undefined)) shared = sumStatistics(parts);
    else approximate = engines.length > 1;
  }
  const asked = shared ? { ...each, statistics: shared } : each;
  const answers = await Promise.all(engines.map((e) => e.query(asked, { limit: 1, signal })));
  throwIfAborted(signal);
  if (ranked && engines.length > 1 && !answers.every((a) => a.ranking?.byRelevance)) approximate = true;
  const sum = answers.reduce((n, a) => n + (a.count ?? 0), 0);
  const count = request.top === null || request.top === undefined ? sum : Math.min(request.top, sum);
  const before = (a, sa, b, sb) => {
    if (ranked && (a.score ?? 0) !== (b.score ?? 0)) return (a.score ?? 0) > (b.score ?? 0);
    return sa < sb;   // each engine's own hits come in its own order, so only the heads of different engines compete
  };

  async function page(after = null, limit = 200, pageOptions = {}) {
    const pageSignal = signalOf(pageOptions);
    if (after !== null && (!Array.isArray(after?.after) || after.after.length !== engines.length)) throw new TypeError('the cursor is not one of this query\'s');
    const position = after?.position ?? 0;
    const n = Math.min(Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(limit) ? limit : 200)), Math.max(0, count - position));
    if (n <= 0) return { hits: [], next: null };
    const cursors = after === null ? engines.map(() => null) : [...after.after];
    const pending = await Promise.all(engines.map(async (e, s) => ((cursors[s]?.position ?? 0) >= answers[s].count ? [] : (await e.query(asked, { after: cursors[s], limit: n, signal: pageSignal })).hits)));
    throwIfAborted(pageSignal);
    const taken = engines.map(() => 0);
    const hits = [];
    for (let guard = 0; hits.length < n && guard < n; ++guard) {
      let best = -1;
      for (let s = 0; s < engines.length; ++s) {
        if (taken[s] >= pending[s].length) continue;
        if (best < 0 || before(pending[s][taken[s]], s, pending[best][taken[best]], best)) best = s;
      }
      if (best < 0) break;
      const hit = pending[best][taken[best]++];
      hits.push({ source: best, id: hit.id, ...(ranked ? { score: hit.score } : {}) });
    }
    for (let s = 0; s < engines.length; ++s) {
      if (taken[s] === 0) continue;
      const last = pending[s][taken[s] - 1];
      cursors[s] = { id: last.id, position: (cursors[s]?.position ?? 0) + taken[s], ...(ranked ? { score: last.score } : {}) };
    }
    return { hits, next: hits.length === n && position + n < count ? { after: cursors, position: position + n } : null };
  }

  return {
    count,
    ranked,
    byRelevance: ranked && answers.every((a) => a.ranking?.byRelevance),
    approximate,
    statistics: approximate ? null : shared,
    tree: summedTree(answers.map((a) => a.tree ?? null), 0),
    answers,
    page,
  };
}

// The engines' trees with each clause's counts summed, when every one has the same shape; null otherwise.
function summedTree(trees, depth) {
  const first = trees[0];
  if (depth > MAX_TREE_DEPTH || !first) return null;
  let count = 0;
  for (const t of trees) {
    if (!t || (t.children ?? []).length !== (first.children ?? []).length) return null;
    count += t.count ?? 0;
  }
  const children = [];
  for (let c = 0; c < (first.children ?? []).length; ++c) {
    const child = summedTree(trees.map((t) => t.children[c]), depth + 1);
    if (child === null) return null;
    children.push(child);
  }
  return { clause: first.clause, count, children };
}
