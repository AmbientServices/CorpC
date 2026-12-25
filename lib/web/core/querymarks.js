/**
 * <pitch>
 * A search carried past its hit list: the terms its matches are marked by, and its hit pieces stepped through in reading order — what the
 * reading view's QUERY MODE and the drill view's file pane share (docs/BEHAVIOR.Documents.md §3.10, docs/BEHAVIOR.Search.md §7; agreed 2026-10-31).
 * </pitch>
 * <pledge>
 * - `highlightTerms(terms)`: the positive terms as KWIC and the marks use them, distinct as the tokenizer reads them (a phrase and a whole value
 *   ONE term each, a wildcard a matcher, passed on as it is).
 * - `plainQuery(query)` / `sameQuery(a, b)`: a query as an entry keeps it (`{ text, scope, stemming }`, or null for none; `stemming` the language
 *   its bare words were stemmed in, or null — 2026-11-02), and whether two are one search.
 * - `queryTermsOf(session, { text, scope }, stems)`: the query parsed as the Search page parses it, and its highlight terms — a stemmed bare word
 *   its forms, given the expansions it was searched by (`session.query`'s `stems`); `{ parsed: null, terms: [] }` for a query that does not parse.
 * - `compareIds(a, b)`: the order of two ids as the decimal numbers they are. Used ONLY where an ascending set is the contract (a query's
 *   unranked hits, Search §4.2); elsewhere ids are compared for equality alone (core/ids.js).
 * - `HitSteps`: `new HitSteps(session, { text, scope })`; `find(id, dir, { signal })` resolves `{ id, index }` of the next (dir +1) or previous
 *   (−1) hit PIECE after `id` in reading order — `index` its place in the ascending set, whose size is `size` once read — or null when there is
 *   none (or the query does not parse); `after(id, dir, { signal })` is that id alone; `stems({ signal })` the expansions the query's bare words
 *   were searched by (none without stemming). Rejects with an AbortError when aborted.
 * </pledge>
 * <plan>
 * The hits are the query evaluated again UNRANKED, with its stemming (`session.query` of the parse with `ranked: false`; an unranked TOP kept, a ranked one dropped,
 * since the n best are not a set in reading order), whose ids come ascending: reading order for pieces. That set is read once per HitSteps (the
 * first step that needs it) and kept; `after` finds where `id` falls by a binary search of one-id pages (≤ MAX_PROBES), then reads pages of
 * PAGE ids in the step's direction, at most MAX_HIT_SCAN ids, skipping the ones that are not pieces (files). No DOM here (src/web/core is
 * DOM-free): the marking of drawn text is src/web/shell/marks.js.
 * </plan>
 */

import { parse } from '../../shared/query/parser.js';
import { parseWords } from '../../shared/words.js';
import { isPiece } from '../../session/entries.js';
import { positiveTerms, isWildcardTerm } from './kwic.js';
import { asId } from './ids.js';

/** The most one-id page reads one binary search makes (2^64 ids need 64). */
export const MAX_PROBES = 64;
/** The most ids one step reads past the binary search's place looking for a piece. */
export const MAX_HIT_SCAN = 4096;
/** Ids read per page while scanning. */
const PAGE = 64;

/**
 * The positive terms as KWIC and the marks use them, as the query matched them: a phrase (core.positiveTerms gives it whole) and a term that holds
 * several words (a whole value, `Reference:"Deployment Guide"`) are each ONE term, marked where their words stand in a row; a wildcard is a matcher.
 * Distinct as the tokenizer reads them.
 * @param {(string|object)[]} terms
 */
export function highlightTerms(terms) {
  const out = [];
  const seen = new Set();
  for (const t of terms ?? []) {
    // A wildcard is a matcher (core.wildcardTerm), passed on as it is: it marks the words it matches.
    if (isWildcardTerm(t)) { if (!seen.has(`*${t.text}`)) { seen.add(`*${t.text}`); out.push(t); } continue; }
    const key = parseWords(String(t)).join(' ');
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(String(t));
  }
  return out;
}

/** `{ text, scope }` as a plain value (what an entry and the hash keep), or null for no query. */
export function plainQuery(query) {
  if (!query || typeof query !== 'object' || typeof query.text !== 'string' || query.text.trim().length === 0) return null;
  const s = query.scope && typeof query.scope === 'object' ? query.scope : null;
  const field = s ? (s.field ?? s.fieldScope ?? null) : null;
  const schemaType = s?.schemaType ?? null;
  const stemming = typeof query.stemming === 'string' && query.stemming ? query.stemming : null;
  return { text: query.text, scope: field || schemaType ? { field: field || null, schemaType: schemaType || null } : null, stemming };
}

/** Whether two plain queries are the same search. */
export function sameQuery(a, b) {
  const x = plainQuery(a), y = plainQuery(b);
  if (!x || !y) return !x && !y;
  return x.text === y.text && (x.scope?.field ?? null) === (y.scope?.field ?? null) && (x.scope?.schemaType ?? null) === (y.scope?.schemaType ?? null)
    && x.stemming === y.stemming;
}

/**
 * The query parsed as the Search page parses it (its scope's field the default for unprefixed terms), and its highlight terms.
 * @param {{ isWordField: (path: string) => boolean }} session @param {{ text: string, scope?: object|null }} query
 * @param {{ word: string, words: string[] }[]} [stems]  the expansions its bare words were searched by
 * @returns {{ parsed: object|null, terms: (string|object)[] }}
 */
export function queryTermsOf(session, query, stems = []) {
  const q = plainQuery(query);
  if (!q) return { parsed: null, terms: [] };
  let parsed;
  try { parsed = parse(q.text, { fieldScope: q.scope?.field ?? null, isWordField: (p) => session.isWordField(p) }); } catch { return { parsed: null, terms: [] }; }
  if (!parsed?.ok) return { parsed: null, terms: [] };
  return { parsed, terms: highlightTerms(positiveTerms({ rank: parsed.rank, query: parsed.query }, { stems })) };
}

/** The order of two ids as decimal numbers (an id that is not one sorts first). */
export function compareIds(a, b) {
  const x = asId(a) ?? '', y = asId(b) ?? '';
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** A search's hit pieces in reading order, stepped through from a place (see the Pledge). */
export class HitSteps {
  /** @param {object} session @param {{ text: string, scope?: object|null }} query */
  constructor(session, query) {
    this.session = session;
    this.query = plainQuery(query);
    this.hits = null;        // the unranked answer's hits, once read
    this.expansions = [];    // its stemmed words' expansions (answer.stems)
    this.size = 0;
  }

  async #ensure(signal) {
    if (this.hits) return this.hits;
    const { parsed } = queryTermsOf(this.session, this.query);
    if (!parsed) return null;
    // Unranked, so its ids come in the set's own (ascending) order; a ranked query's TOP is dropped (the n best are not a range of reading order).
    const unranked = { ...parsed, ranked: false, top: parsed.ranked ? null : parsed.top };
    const answer = await this.session.query(unranked, { scope: this.query.scope, signal, stemming: this.query.stemming });
    if (signal?.aborted) throw abortError();
    const hits = answer?.hits ?? null;
    if (!hits) return null;
    const size = typeof hits.ensureSize === 'function' ? await hits.ensureSize({ signal }) : hits.size;
    if (signal?.aborted) throw abortError();
    this.size = Number.isInteger(size) ? size : Number.isInteger(hits.size) ? hits.size : 0;
    this.expansions = Array.isArray(answer.stems) ? answer.stems : [];
    this.hits = hits;
    return hits;
  }

  /** The expansions the query's bare words were searched by (the hits are read for them once, as a step would): none without stemming. */
  async stems({ signal } = {}) {
    if (!this.query?.stemming) return [];
    await this.#ensure(signal);
    return this.expansions;
  }

  async #at(k, signal) {
    const page = await this.hits.page(k, 1, { signal });
    if (signal?.aborted) throw abortError();
    return page?.[0] ?? null;
  }

  /**
   * The next (dir > 0) or previous hit piece after `id` in reading order, or null when there is none.
   * @param {string} id @param {number} dir @param {{ signal?: AbortSignal }} [options] @returns {Promise<string|null>}
   */
  async after(id, dir, options = {}) { return (await this.find(id, dir, options))?.id ?? null; }

  /**
   * As `after`, with the hit's place in the ascending set: `{ id, index }`, or null.
   * @param {string} id @param {number} dir @param {{ signal?: AbortSignal }} [options]
   */
  async find(id, dir, { signal } = {}) {
    const hits = await this.#ensure(signal);
    if (!hits || this.size === 0) return null;
    const n = this.size;
    // Where `id` falls: the first index whose id is not below it.
    let lo = 0, hi = n;
    for (let probe = 0; lo < hi && probe < MAX_PROBES; ++probe) {
      const mid = (lo + hi) >>> 1;
      const at = await this.#at(mid, signal);
      if (at !== null && compareIds(at, id) < 0) lo = mid + 1; else hi = mid;
    }
    const found = lo < n && (await this.#at(lo, signal)) === asId(id);
    let k = dir > 0 ? (found ? lo + 1 : lo) : lo - 1;
    for (let scanned = 0; scanned < MAX_HIT_SCAN && k >= 0 && k < n;) {
      const from = dir > 0 ? k : Math.max(0, k - PAGE + 1);
      const count = dir > 0 ? Math.min(PAGE, n - k) : k - from + 1;
      const ids = await hits.page(from, count, { signal });
      if (signal?.aborted) throw abortError();
      if (!ids?.length) return null;
      const records = await this.session.records(ids, { signal });
      if (signal?.aborted) throw abortError();
      const order = dir > 0 ? ids.map((_, i) => i) : ids.map((_, i) => ids.length - 1 - i);
      for (const i of order) if (records[i] && isPiece(records[i])) return { id: ids[i], index: from + i };
      scanned += ids.length;
      k = dir > 0 ? k + ids.length : from - 1;
    }
    return null;
  }
}
