/**
 * <pitch>
 * A parsed query as an ENGINE takes it (docs/QUERY_LANGUAGE.md §9): the ranking terms and the filter, named for what they do, with nothing left for
 * the engine to work out about the language — so every engine, in the browser or behind the server's `corpus/query`, answers the same request.
 * </pitch>
 * <pledge>
 * `requestOf(parsed, scope, { stemming })` turns a successful parse (parser.js `parse` / `parseBooleanOnly`) into `{ rank, filter, top, scope,
 * stemming }`: `filter` is the parse's `query`, `top` its TOP (null for none), `scope` `{ field, type }` from the search's scope (`fieldScope` or
 * `field`, and `schemaType`), `stemming` the language bare words are expanded in (null: none; a stored query is never asked with one). A
 * request with `rank` terms is ranked; one without is not. A parse §7 calls ranked that has no ranking terms scores the boolean query's positive
 * terms (§5), so those are sent as `rank`: they order the result and do not widen it, since the filter then has a positive part. A parse that is not
 * ranked is sent with no `rank`, its filter the whole set expression (the parse's `root`), so a parse a caller set `ranked: false` on to read its
 * hits in id order finds what it finds ranked. A failed parse is refused (thrown with its error and position).
 * </pledge>
 * <plan>
 * The positive terms are the filter's leaves not under a `not`, distinct by what they search for, in the order written; the walk is bounded by the
 * parser's nesting limit.
 * </plan>
 */

import { setExpression } from './parser.js';

const MAX_DEPTH = 512;

/**
 * @param {{ ok: boolean, rank?: object[], query?: object|null, ranked?: boolean, top?: number|null, error?: string, position?: number }} parsed
 * @param {{ field?: string|null, fieldScope?: string|null, schemaType?: string|null }|null} [scope]
 * @param {{ stemming?: string|null }} [options]  stemming: the language the bare words are expanded in (docs/QUERY_LANGUAGE.md §3), or null
 * @returns {{ rank: object[], filter: object|null, top: number|null, scope: { field: string|null, type: string|null }, stemming: string|null }}
 */
export function requestOf(parsed, scope = null, options = {}) {
  if (!parsed?.ok) throw Object.assign(new Error(parsed?.error ?? 'not a parsed query'), { position: parsed?.position ?? 0 });
  let filter = parsed.query ?? null;
  let rank = parsed.ranked ? [...(parsed.rank ?? [])] : [];
  if (parsed.ranked && rank.length === 0 && filter !== null) rank = positiveTerms(filter);
  // Not ranked, the result is still the whole set expression: ranking terms a caller asked to see unranked (a parse with `ranked` set false) find
  // what they find ranked, in id order.
  if (!parsed.ranked && (parsed.rank?.length ?? 0) > 0) filter = parsed.root ?? setExpression(parsed.rank, filter);
  return {
    rank,
    filter,
    top: Number.isInteger(parsed.top) ? parsed.top : null,
    scope: { field: scope?.fieldScope ?? scope?.field ?? null, type: scope?.schemaType ?? null },
    stemming: options?.stemming || null,
  };
}

/** A leaf's identity: what it searches for, its weight aside (evaluator.js termKey's rule). */
function leafKey(node) {
  switch (node?.type) {
    case 'term': return JSON.stringify(['term', node.field ?? null, node.term]);
    case 'phrase': return JSON.stringify(['phrase', node.field ?? null, node.words]);
    case 'wildcard': return JSON.stringify(['wildcard', node.field ?? null, node.pattern]);
    case 'near': return JSON.stringify(['near', node.field ?? null, node.words, node.range, node.ordered, node.like ?? null]);
    default: return null;
  }
}

/** The leaves of `node` not under a `not`, distinct, in the order written. */
export function positiveTerms(node) {
  const out = [];
  const seen = new Set();
  const walk = (n, depth) => {
    if (!n || depth > MAX_DEPTH) return;
    if (n.type === 'and' || n.type === 'or') { for (const c of n.children ?? []) walk(c, depth + 1); return; }
    if (n.type === 'not') return;
    const key = leafKey(n);
    if (key !== null && !seen.has(key)) { seen.add(key); out.push(n); }
  };
  walk(node, 0);
  return out;
}
