/**
 * <pitch>
 * Sets of record ids, as a query's answers and a session's lookups produce them, combined (AND, OR, NOT) without ever holding more than the
 * caller pages through: `NOT draft` over a million records costs draft's postings plus the pages actually read, never a million-entry array.
 * </pitch>
 * <pledge>
 * Every set is ASCENDING in id order (NOT reading order), never duplicated, and never materialised past what the caller asks for. Ids are the
 * session's (src/session/session.js): numbers, compared with `<`. Three shapes share one small interface — `size`, `isComplement`,
 * `page(start, n, {signal})` (async: what a list pages through) and an async iterator — and the two in-memory ones add synchronous
 * `at/has/indexOf/lowerBound/slice`:
 *   RidList          an ascending array (a posting list, or the result of merging some); treat `ids` as read-only, it may be a cache's
 *   RidComplement    "every id in [0, universe) except these" — for a DENSE universe (unit tests); at(k) is a binary search over the excluded list
 *   StreamComplement "every id of an IdStream except these" — what NOT yields over a session
 * One module URL (`/session/rids.js`) serves the display and every session, so `instanceof RidList` holds across them.
 * </pledge>
 * <plan>
 * Every set operation is a linear merge, or a galloping search when one side is much smaller, over ascending inputs; a complement pages its
 * universe lazily and skips the excluded ids as it goes.
 * </plan>
 */

/** An ascending, duplicate-free list of ids. Treat `ids` as read-only: posting lists are shared with the backend's cache. */
export class RidList {
  constructor(ids) { this.ids = ids ?? []; }
  get size() { return this.ids.length; }
  get isComplement() { return false; }
  at(k) { return k >= 0 && k < this.ids.length ? this.ids[k] : undefined; }
  has(id) { return lowerBound(this.ids, id) < this.ids.length && this.ids[lowerBound(this.ids, id)] === id; }
  /** The position of `id` in the set, or -1. */
  indexOf(id) { const i = lowerBound(this.ids, id); return i < this.ids.length && this.ids[i] === id ? i : -1; }
  /** The position of the first member >= id (size when none) — what "the hit at or after this piece" needs. */
  lowerBound(id) { return lowerBound(this.ids, id); }
  slice(start = 0, end = this.size) { return this.ids.slice(start, end); }
  toArray() { return this.ids.slice(); }
  async page(start, n) { const s = Math.max(0, start); return this.ids.slice(s, s + Math.max(0, n)); }
  [Symbol.iterator]() { return this.ids[Symbol.iterator](); }
  async *[Symbol.asyncIterator]() { yield* this.ids; }
}

/** Every rid in [0, universe) except `excluded` (ascending, all < universe). */
export class RidComplement {
  constructor(excluded, universe) {
    this.excluded = excluded ?? [];
    this.universe = universe;
  }
  get size() { return this.universe - this.excluded.length; }
  get isComplement() { return true; }
  has(rid) {
    if (!Number.isInteger(rid) || rid < 0 || rid >= this.universe) return false;
    const i = lowerBound(this.excluded, rid);
    return !(i < this.excluded.length && this.excluded[i] === rid);
  }
  // The k-th member: the smallest r with r - (excluded below or at r) == k. Binary search over the excluded list: member k is k plus the number
  // of excluded rids that precede it, and that count is monotone in k.
  at(k) {
    if (!Number.isInteger(k) || k < 0 || k >= this.size) return undefined;
    let lo = 0, hi = this.excluded.length;   // find the count j of excluded rids below the answer: largest j with excluded[j-1] - (j-1) <= k
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.excluded[mid] - mid <= k) lo = mid + 1; else hi = mid;
    }
    return k + lo;
  }
  indexOf(rid) {
    if (!this.has(rid)) return -1;
    return rid - lowerBound(this.excluded, rid);
  }
  lowerBound(rid) {
    if (rid <= 0) return 0;
    if (rid >= this.universe) return this.size;
    return rid - lowerBound(this.excluded, rid);
  }
  slice(start = 0, end = this.size) {
    start = Math.max(0, start); end = Math.min(this.size, end);
    const out = [];
    if (end <= start) return out;
    let rid = this.at(start);
    let j = lowerBound(this.excluded, rid);
    while (out.length < end - start && rid < this.universe) {
      if (j < this.excluded.length && this.excluded[j] === rid) { ++j; ++rid; continue; }
      out.push(rid++);
    }
    return out;
  }
  toArray() { return this.slice(0, this.size); }
  async page(start, n) { return this.slice(start, start + n); }
  async *[Symbol.asyncIterator]() { yield* this; }
  *[Symbol.iterator]() {
    let j = 0;
    for (let rid = 0; rid < this.universe; ++rid) {
      if (j < this.excluded.length && this.excluded[j] === rid) { ++j; continue; }
      yield rid;
    }
  }
}

/** How often StreamComplement remembers where a position was, so paging deep into a big complement resumes rather than rewalks. */
const CHECKPOINT_EVERY = 1024;
/** The universe page StreamComplement and intersectStream read at a time. */
const UNIVERSE_PAGE = 2048;
/** The most universe pages one walk reads (2^31 ids is not a corpus, it is a runaway). */
const MAX_UNIVERSE_PAGES = 1 << 20;

// The `after` that resumes a stream AT `id` (ids are integers).
const before = (id) => id - 1;

/**
 * Every id of `universe` (a session IdStream: `page(after, max, {signal})`, `size`) except `excluded` — ascending, and a SUBSET of the
 * universe (the evaluator only subtracts what it found inside it, so size = universe.size − excluded.length). A position is reached by
 * walking the universe from the nearest checkpoint; nothing but the checkpoints (one id per 1,024 members) is kept.
 */
export class StreamComplement {
  constructor(excluded, universe) {
    this.excluded = excluded ?? [];
    this.universe = universe;
    this.count = Number.isInteger(universe?.size) ? Math.max(0, universe.size - this.excluded.length) : null;
    this.checkpoints = [null];   // checkpoints[k] = the `after` that starts position k * CHECKPOINT_EVERY (null = the stream's start)
  }
  get isComplement() { return true; }
  /** The member count; null until ensureSize() has counted a stream that could not say how big it is. */
  get size() { return this.count; }

  async ensureSize(options) {
    if (this.count !== null) return this.count;
    // A universe that can COUNT itself (the store's allIds: from postings, a few index reads) is not walked: walking a million-record
    // universe to count it reads every record page of the store.
    if (typeof this.universe?.count === 'function') {
      const n = await this.universe.count(options);
      if (Number.isInteger(n)) { this.count = Math.max(0, n - this.excluded.length); return this.count; }
    }
    let seen = 0;
    for await (const _ of this.#walk(0, options)) ++seen;   // eslint-disable-line no-unused-vars
    this.count = seen;
    return seen;
  }

  // Members from position `start` on, in order, lazily; records checkpoints as it passes them.
  async *#walk(start, options) {
    const k = Math.min(Math.floor(start / CHECKPOINT_EVERY), this.checkpoints.length - 1);
    let position = k * CHECKPOINT_EVERY;
    let after = this.checkpoints[k];
    let j = after === null ? 0 : lowerBound(this.excluded, after + 1);
    for (let pages = 0; pages < MAX_UNIVERSE_PAGES; ++pages) {
      const ids = await this.universe.page(after, UNIVERSE_PAGE, options);
      if (!ids || ids.length === 0) return;
      for (const id of ids) {
        after = id;
        while (j < this.excluded.length && this.excluded[j] < id) ++j;
        if (j < this.excluded.length && this.excluded[j] === id) continue;
        if (position % CHECKPOINT_EVERY === 0 && position / CHECKPOINT_EVERY === this.checkpoints.length) this.checkpoints.push(before(id));
        if (position >= start) yield id;
        ++position;
      }
      if (ids.length < UNIVERSE_PAGE) return;
    }
  }

  /** Up to `n` members from position `start`, ascending. */
  async page(start, n, options) {
    const out = [];
    if (!(n > 0)) return out;
    for await (const id of this.#walk(Math.max(0, start), options)) {
      out.push(id);
      if (out.length >= n) break;
    }
    return out;
  }

  async *[Symbol.asyncIterator]() { yield* this.#walk(0); }
}

/**
 * `list` (ascending array) ∩ `stream` (an IdStream): one universe page per stretch of the list, fetched from the list's own next member, so
 * a sparse list over a big universe reads only the universe pages its members fall in.
 */
export async function intersectStream(list, stream, options) {
  const out = [];
  let i = 0;
  for (let pages = 0; i < list.length && pages < MAX_UNIVERSE_PAGES; ++pages) {
    const ids = await stream.page(before(list[i]), UNIVERSE_PAGE, options);
    if (!ids || ids.length === 0) break;
    const last = ids[ids.length - 1];
    let j = 0;
    while (i < list.length && list[i] <= last) {
      const x = list[i];
      while (j < ids.length && ids[j] < x) ++j;
      if (j < ids.length && ids[j] === x) out.push(x);
      ++i;
    }
    if (ids.length < UNIVERSE_PAGE) break;
  }
  return out;
}

/** First index i with a[i] >= x (a.length when none). */
export function lowerBound(a, x, lo = 0, hi = a.length) {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Galloping pays when one side is at least this many times the other: log search per small-side element instead of a walk of the big one.
const GALLOP_RATIO = 16;

/** a ∩ b for ascending arrays. */
export function intersect(a, b) {
  if (a.length > b.length) [a, b] = [b, a];
  const out = [];
  if (a.length === 0) return out;
  if (b.length >= a.length * GALLOP_RATIO) {
    let lo = 0;
    for (const x of a) {
      lo = gallop(b, x, lo);
      if (lo >= b.length) break;
      if (b[lo] === x) out.push(x);
    }
    return out;
  }
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    if (x === y) { out.push(x); ++i; ++j; } else if (x < y) ++i; else ++j;
  }
  return out;
}

/** a ∪ b for ascending arrays. */
export function union(a, b) {
  if (a.length === 0) return b.slice();
  if (b.length === 0) return a.slice();
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    if (x === y) { out.push(x); ++i; ++j; } else if (x < y) { out.push(x); ++i; } else { out.push(y); ++j; }
  }
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}

/** a \ b for ascending arrays. */
export function difference(a, b) {
  if (b.length === 0 || a.length === 0) return a.slice();
  const out = [];
  if (b.length >= a.length * GALLOP_RATIO) {
    let lo = 0;
    for (const x of a) {
      lo = gallop(b, x, lo);
      if (lo >= b.length || b[lo] !== x) out.push(x);
    }
    return out;
  }
  let i = 0, j = 0;
  while (i < a.length) {
    const x = a[i];
    while (j < b.length && b[j] < x) ++j;
    if (j < b.length && b[j] === x) { ++i; ++j; continue; }
    out.push(x); ++i;
  }
  return out;
}

// First index >= from with a[index] >= x, by exponential then binary search.
function gallop(a, x, from) {
  let step = 1, hi = from;
  while (hi < a.length && a[hi] < x) { from = hi + 1; hi = from + step; step *= 2; }
  return lowerBound(a, x, from, Math.min(hi + 1, a.length));
}

/** Wraps an ascending array (or passes a set through). */
export function ridSet(x) {
  if (x instanceof RidList || x instanceof RidComplement || x instanceof StreamComplement) return x;
  return new RidList(Array.isArray(x) ? x : []);
}
