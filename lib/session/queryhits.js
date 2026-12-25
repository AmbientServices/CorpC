/**
 * <pitch>
 * A query's hits as the display pages them — `size`, `page(start, n)`, each hit's score — over an engine that answers a page at a time after a
 * cursor (the engine API's `query`, docs/QUERY_LANGUAGE.md §9), so the hit list reads any result, however big, without the result ever being held.
 * </pitch>
 * <pledge>
 * `new QueryHits(api, request, first)` over the answer to the request's first page. `size` is the answer's `count` (TOP's cut applied), `isRanked`
 * whether it is ranked, `byRelevance` whether its scores are relevance, `maxScore` the highest score in the result. `page(start, n, { signal })`
 * answers the ids at positions [start, start + n) in the result's order (fewer at its end). `scoreOf(id)` is the score of a hit a page read
 * recently (undefined when the result is not ranked; 0 for an id no page read lately). `ensureSize()` answers `size`. Ids are strings. An aborted
 * signal rejects with an AbortError.
 * </pledge>
 * <plan>
 * Pages of PAGE_HITS hits, each asked of the engine with the cursor the page before it ended on: the cursor at the start of every page read is kept
 * (a few numbers a page), so the page after one read is one request, and a page further on is asked for by its position alone (the engine reads its
 * way there); a page read lately is kept (KEPT_PAGES) with its scores. MEMORY: KEPT_PAGES pages of hits and a cursor per page read.
 * </plan>
 */

import { throwIfAborted, signalOf } from './loader.js';

/** The hits one page asks the engine for. */
export const PAGE_HITS = 200;
/** The pages kept after they are read, for the rows on screen and their scores. */
const KEPT_PAGES = 16;
/** The most pages one read walks. */
const MAX_WALK = 1 << 20;

export class QueryHits {
  /**
   * @param {{ query: Function }} api  the engine API
   * @param {object} request  §9's request
   * @param {{ count: number, ranking: object|null, hits: { id: string, score?: number }[], next: object|null }} first  the answer to its first page
   */
  constructor(api, request, first) {
    this.api = api;
    this.request = request;
    this.size = first.count;
    this.isRanked = first.ranking !== null && first.ranking !== undefined;
    this.byRelevance = !!first.ranking?.byRelevance;
    this.maxScore = first.ranking?.maxScore ?? 0;
    this.cursors = [null];        // cursors[k]: where page k starts (null: the result's start); undefined until the page before it is read
    this.pages = new Map();       // k → hits, the most recently read last
    this.#keep(0, first);
  }

  get isComplement() { return false; }

  async ensureSize() { return this.size; }

  /** The score of a hit a page read lately; undefined when the result is not ranked. */
  scoreOf(id) {
    if (!this.isRanked) return undefined;
    for (const hits of this.pages.values()) for (const h of hits) if (h.id === id) return h.score ?? 0;
    return 0;
  }

  /** The ids at positions [start, start + n), in the result's order. */
  async page(start, n, options) {
    const signal = signalOf(options);
    const out = [];
    start = Math.max(0, start | 0);
    const end = Math.min(this.size, start + Math.max(0, n | 0));
    for (let k = Math.floor(start / PAGE_HITS); k * PAGE_HITS < end; ++k) {
      const hits = await this.#pageAt(k, signal);
      const from = Math.max(0, start - k * PAGE_HITS), to = Math.min(hits.length, end - k * PAGE_HITS);
      for (let i = from; i < to; ++i) out.push(hits[i].id);
      if (hits.length < PAGE_HITS) break;
    }
    return out;
  }

  async *[Symbol.asyncIterator]() {
    for (let start = 0; start < this.size; start += PAGE_HITS) {
      const ids = await this.page(start, PAGE_HITS);
      if (ids.length === 0) return;
      yield* ids;
    }
  }

  // Page k's hits: kept, or read from the nearest page whose start is known, or — more than a page past it — asked for by its position, which the
  // engine reads its own way to (one request, however far).
  async #pageAt(k, signal) {
    const kept = this.pages.get(k);
    if (kept) { this.pages.delete(k); this.pages.set(k, kept); return kept; }
    let j = Math.min(k, this.cursors.length - 1);
    while (j > 0 && this.cursors[j] === undefined) --j;
    if (k - j > 1 && this.cursors[j] !== null) {
      throwIfAborted(signal);
      const answer = await this.api.query(this.request, { after: { position: k * PAGE_HITS }, limit: PAGE_HITS, signal });
      this.#keep(k, answer);
      return this.pages.get(k) ?? [];
    }
    for (let walked = 0; j <= k && walked < MAX_WALK; ++j, ++walked) {
      if (this.pages.has(j) && j < k) continue;
      if (j > 0 && this.cursors[j] === null) return [];   // the result ended before page j
      throwIfAborted(signal);
      const answer = await this.api.query(this.request, { after: this.cursors[j], limit: PAGE_HITS, signal });
      this.#keep(j, answer);
    }
    return this.pages.get(k) ?? [];
  }

  #keep(k, answer) {
    this.pages.delete(k);
    this.pages.set(k, answer.hits);
    if (this.cursors.length <= k + 1) this.cursors.length = k + 2;
    this.cursors[k + 1] = answer.next ?? null;
    // The first page stays: asking for it again is a new search (the engine evaluates a first page afresh).
    for (const key of this.pages.keys()) { if (this.pages.size <= KEPT_PAGES) break; if (key !== 0) this.pages.delete(key); }
  }
}
