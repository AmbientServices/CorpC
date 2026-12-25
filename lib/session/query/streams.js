/**
 * <pitch>
 * Sets of record ids as STREAMS: ascending, read a page at a time, and combined (and, or, a difference, a check of each candidate) without ever
 * holding more than a page per stream — what a query is evaluated with, whatever the corpus's size (SPEC "Queries are evaluated by data access",
 * "In bounded memory").
 * </pitch>
 * <pledge>
 * A stream answers `read(after)`: its ids greater than `after` (null: from its start) as one PAGE — ascending, never duplicated, at least one id —
 * or null when it holds none past `after`. `after` never decreases from one call to the next on one stream; a caller that has to go back opens the
 * stream again. A read does not consume: the same `after` twice answers the same page, so a caller may look past what it takes. A page may carry,
 * aligned to its `ids`, a term's `frequencies` and `positions` where the store keeps them (null where it does not), and an `and` built `aligned`
 * carries `columns`, each input's data aligned to the page. A page is the caller's to keep. `estimate` is an upper bound on the stream's size where
 * one is known cheaply (null when not); an `and` leads with its rarest input by it. Ids are the engine's numbers. Every loop is bounded, and an
 * aborted signal rejects with an AbortError.
 * </pledge>
 * <plan>
 * Every operator is a merge of pages over BufferedStream: `and` reads its rarest input's page and asks each other input for the ids in that page's
 * range, `or` answers up to the smallest last id of its inputs' pages, a difference reads its first input's page and removes the second's ids in its
 * range, a check decides a page of candidates at a time. A stream over a term's posting segments reopens its read at the bucket of an `after` past
 * what it holds, so a sparse `and` skips what it does not need. A union of terms too many to open at once (a wildcard's) is a BITMAP over a window of
 * WINDOW_IDS ids, filled term by term: a corpus within one window reads each term once.
 * MEMORY: a page per open stream (a posting segment is at most 32,768 ids; any other page at most PAGE_IDS), a window's bitmap (WINDOW_IDS / 8
 * bytes) per bitmap stream.
 * </plan>
 */

import { throwIfAborted } from '../loader.js';
import { yieldIfDue } from '../../shared/yielding.js';

/** The ids a page holds at most, where the stream chooses (a posting segment is its own page). */
export const PAGE_IDS = 4096;
/** The ids one bitmap window covers: 4,194,304 ids, a 512 KB bitmap. */
export const WINDOW_IDS = 1 << 22;
/** The most pages one operation reads before it is a runaway (2^24 pages is far past any corpus). */
const MAX_READS = 1 << 24;

/** First index i >= lo with a[i] > x (a.length when none). */
export function upperBound(a, x, lo = 0, hi = a.length) {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] <= x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** The rows [from, to) of a page, its data with them. */
export function slicePage(page, from, to = page.ids.length) {
  if (from === 0 && to === page.ids.length) return page;
  const out = { ids: page.ids.slice(from, to) };
  if (page.frequencies) out.frequencies = page.frequencies.slice(from, to);
  if (page.positions) out.positions = page.positions.slice(from, to);
  if (page.columns) out.columns = page.columns.map((c) => sliceColumn(c, from, to));
  return out;
}

const sliceColumn = (c, from, to) => ({ frequencies: c.frequencies?.slice(from, to) ?? null, positions: c.positions?.slice(from, to) ?? null });

// The rows of `page` whose index `keep` holds, in order.
function pickRows(page, keep) {
  const out = { ids: keep.map((i) => page.ids[i]) };
  if (page.frequencies) out.frequencies = keep.map((i) => page.frequencies[i]);
  if (page.positions) out.positions = keep.map((i) => page.positions[i]);
  if (page.columns) out.columns = page.columns.map((c) => ({ frequencies: c.frequencies ? keep.map((i) => c.frequencies[i]) : null, positions: c.positions ? keep.map((i) => c.positions[i]) : null }));
  return out;
}

/** The contract: `read(after)` and `estimate` (the Pledge above). */
export class Stream {
  /** @type {number|null} */ estimate = null;
  /** @param {number|null} after @returns {Promise<{ ids: number[], frequencies?: number[]|null, positions?: number[][]|null, columns?: object[] }|null>} */
  async read(after) { return null; }
}

/**
 * A stream that holds the page it last fetched and answers reads from it until `after` passes its last id; a subclass's `fetch(after)` gives the
 * next page of ids greater than `after` (or null at the end), and is called with `after` never decreasing. An operator that has looked at its
 * inputs past the last id it returned sets `decided` to how far: the ids up to it that it did not return are not in the stream, so the next fetch
 * starts there and never asks its inputs again for ids they have read past.
 */
export class BufferedStream extends Stream {
  #page = null;
  #ended = false;
  /** @type {number|null} */ decided = null;
  constructor(signal = null) { super(); this.signal = signal; }

  async read(after) {
    for (let reads = 0; reads < MAX_READS; ++reads) {
      const page = this.#page;
      if (page) {
        const ids = page.ids;
        if (after === null || after < ids[ids.length - 1]) return after === null ? page : slicePage(page, upperBound(ids, after));
      }
      if (this.#ended) return null;
      throwIfAborted(this.signal);
      const from = this.decided === null ? after : after === null ? this.decided : Math.max(after, this.decided);
      const next = await this.fetch(from);
      if (!next || next.ids.length === 0) { this.#ended = true; this.#page = null; return null; }
      this.#page = next;
      if (after === null) return next;
    }
    throw new RangeError('a stream read more pages than any corpus holds');
  }

  /** @param {number|null} after @returns {Promise<object|null>} */
  async fetch(after) { return null; }
}

/** An ascending array (and its data) as a stream, PAGE_IDS at a time: what a caller already holds whole (a small list, a test's fixture). */
export class ArrayStream extends BufferedStream {
  /** @param {number[]} ids @param {{ frequencies?: number[], positions?: number[][] }|null} [data] @param {AbortSignal|null} [signal] @param {number} [pageIds] */
  constructor(ids, data = null, signal = null, pageIds = PAGE_IDS) {
    super(signal);
    this.ids = ids ?? [];
    this.data = data;
    this.pageIds = Math.max(1, pageIds);
    this.estimate = this.ids.length;
  }
  async fetch(after) {
    const from = after === null ? 0 : upperBound(this.ids, after);
    if (from >= this.ids.length) return null;
    const page = slicePage({ ids: this.ids, frequencies: this.data?.frequencies ?? null, positions: this.data?.positions ?? null }, from, Math.min(this.ids.length, from + this.pageIds));
    if (!page.frequencies) delete page.frequencies;
    if (!page.positions) delete page.positions;
    return page;
  }
}

/** Ascending inclusive runs `[[first, last], …]` as a stream, PAGE_IDS ids at a time; the runs are the caller's (compact: a range is two numbers). */
export class RunsStream extends BufferedStream {
  constructor(runs, signal = null) {
    super(signal);
    this.runs = runs ?? [];
    let n = 0;
    for (const [s, e] of this.runs) n += e - s + 1;
    this.estimate = n;
  }
  async fetch(after) {
    let i = 0;
    if (after !== null) {
      let lo = 0, hi = this.runs.length;   // the first run ending past `after`
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.runs[mid][1] <= after) lo = mid + 1; else hi = mid; }
      i = lo;
    }
    const ids = [];
    for (; i < this.runs.length && ids.length < PAGE_IDS; ++i) {
      const [s, e] = this.runs[i];
      for (let id = after === null ? s : Math.max(s, after + 1); id <= e && ids.length < PAGE_IDS; ++id) ids.push(id);
    }
    return ids.length ? { ids } : null;
  }
}

/**
 * A term's postings as a stream: `open(from)` reads its posting segments in id order from the segment holding `from` (null: the first), each a page
 * `{ ids, frequencies, positions }`. A read past the segment being held by more than a bucket opens the read again there, so the segments between are
 * not read.
 */
export class SegmentStream extends BufferedStream {
  #it = null;
  #heldLast = null;
  constructor(open, { estimate = null, signal = null, bucketIds = 32768 } = {}) {
    super(signal);
    this.open = open;
    this.estimate = estimate;
    this.bucketIds = bucketIds;
  }
  async fetch(after) {
    const from = after === null ? null : after + 1;
    if (this.#it === null || (from !== null && this.#heldLast !== null && from - this.#heldLast > this.bucketIds)) {
      await this.#it?.return?.();
      this.#it = this.open(from)[Symbol.asyncIterator]();
    }
    for (let reads = 0; reads < MAX_READS; ++reads) {
      const next = await this.#it.next();
      if (next.done) return null;
      const page = next.value;
      if (!page?.ids?.length) continue;
      this.#heldLast = page.ids[page.ids.length - 1];
      if (from !== null && this.#heldLast < from) { await yieldIfDue(); continue; }
      return page;
    }
    throw new RangeError('a posting read more segments than any corpus holds');
  }
}

/** A session's id stream (`page(after, max, {signal})`, ascending ids past `after`) as a stream: a scope's universe. */
export class PagedStream extends BufferedStream {
  constructor(source, signal = null) {
    super(signal);
    this.source = source;
    this.estimate = Number.isInteger(source?.size) ? source.size : null;
  }
  async fetch(after) {
    const ids = await this.source.page(after, PAGE_IDS, { signal: this.signal });
    return ids?.length ? { ids } : null;
  }
}

/**
 * The ids of `stream` in [lo, hi], with their data: what an operator reads of an input beside a page it holds. Successive calls on one stream take
 * ranges that ascend (each `lo` past the last `hi`), which keeps the stream's reads ascending.
 */
export async function rangeOf(stream, lo, hi) {
  const parts = [];
  let after = lo - 1;
  for (let reads = 0; reads < MAX_READS; ++reads) {
    const page = await stream.read(after);
    if (!page) break;
    const last = page.ids[page.ids.length - 1];
    const k = upperBound(page.ids, hi);
    if (k > 0) parts.push(k === page.ids.length ? page : slicePage(page, 0, k));
    if (k < page.ids.length || last >= hi) break;   // the range ends within this page: the next is not read
    after = last;
  }
  if (parts.length === 1) return parts[0];
  const out = { ids: parts.flatMap((p) => p.ids) };
  if (parts.some((p) => p.frequencies)) out.frequencies = parts.flatMap((p) => p.frequencies ?? p.ids.map(() => null));
  if (parts.some((p) => p.positions)) out.positions = parts.flatMap((p) => p.positions ?? p.ids.map(() => null));
  return out;
}

const rank = (s) => (Number.isFinite(s.estimate) ? s.estimate : Infinity);

/**
 * The ids every input holds. `aligned`: each page carries `columns`, input k's data (`frequencies`, `positions`) aligned to the page, in the inputs'
 * order — what a phrase or a proximity decided by stored positions reads.
 */
export class AndStream extends BufferedStream {
  constructor(inputs, { aligned = false, signal = null } = {}) {
    super(signal);
    this.inputs = inputs;
    this.aligned = aligned;
    const known = inputs.map(rank).filter(Number.isFinite);
    this.estimate = known.length ? Math.min(...known) : null;
    this.order = inputs.map((s, k) => k).sort((a, b) => rank(inputs[a]) - rank(inputs[b]));
  }
  async fetch(after) {
    const lead = this.inputs[this.order[0]];
    for (let reads = 0; reads < MAX_READS; ++reads) {
      const page = await lead.read(after);
      if (!page) return null;
      const lo = page.ids[0], hi = page.ids[page.ids.length - 1];
      let rows = page.ids.map((_, i) => i);   // the lead's rows still standing
      const found = new Array(this.inputs.length).fill(null);
      found[this.order[0]] = { page, at: null };
      for (let k = 1; k < this.order.length && rows.length > 0; ++k) {
        const other = await rangeOf(this.inputs[this.order[k]], lo, hi);
        const kept = [], at = [];
        let j = 0;
        for (const r of rows) {
          const id = page.ids[r];
          while (j < other.ids.length && other.ids[j] < id) ++j;
          if (j < other.ids.length && other.ids[j] === id) { kept.push(r); at.push(j); }
        }
        // Earlier inputs' row maps shrink with the lead's rows.
        for (let q = 1; q < k; ++q) {
          const f = found[this.order[q]];
          f.at = f.at.filter((_, i) => keptHas(kept, rows[i]));
        }
        rows = kept;
        found[this.order[k]] = { page: other, at };
      }
      this.decided = hi;
      if (rows.length === 0) { after = hi; await yieldIfDue(); throwIfAborted(this.signal); continue; }
      const out = { ids: rows.map((r) => page.ids[r]) };
      if (this.aligned) {
        out.columns = found.map((f, k) => {
          const at = k === this.order[0] ? rows : f.at;
          return { frequencies: f.page.frequencies ? at.map((i) => f.page.frequencies[i]) : null, positions: f.page.positions ? at.map((i) => f.page.positions[i]) : null };
        });
      }
      return out;
    }
    throw new RangeError('an and read more pages than any corpus holds');
  }
}

// Whether ascending `kept` holds row `r` (a binary search).
function keptHas(kept, r) {
  let lo = 0, hi = kept.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (kept[mid] < r) lo = mid + 1; else hi = mid; }
  return lo < kept.length && kept[lo] === r;
}

/** The ids any input holds. */
export class OrStream extends BufferedStream {
  constructor(inputs, signal = null) {
    super(signal);
    this.inputs = inputs;
    this.estimate = inputs.every((s) => Number.isFinite(s.estimate)) ? inputs.reduce((n, s) => n + s.estimate, 0) : null;
  }
  async fetch(after) {
    const pages = (await Promise.all(this.inputs.map((s) => s.read(after)))).filter(Boolean);
    if (pages.length === 0) return null;
    let bound = Infinity;
    for (const p of pages) bound = Math.min(bound, p.ids[p.ids.length - 1]);
    const ids = [];
    const at = pages.map(() => 0);
    for (let guard = 0; guard < MAX_READS; ++guard) {
      let min = Infinity;
      for (let k = 0; k < pages.length; ++k) if (at[k] < pages[k].ids.length && pages[k].ids[at[k]] < min) min = pages[k].ids[at[k]];
      if (min > bound) break;
      ids.push(min);
      for (let k = 0; k < pages.length; ++k) if (at[k] < pages[k].ids.length && pages[k].ids[at[k]] === min) ++at[k];
    }
    this.decided = bound;
    return { ids };
  }
}

/** The ids of `a` that `b` does not hold, with `a`'s data. */
export class DiffStream extends BufferedStream {
  constructor(a, b, signal = null) {
    super(signal);
    this.a = a;
    this.b = b;
    this.estimate = a.estimate;
  }
  async fetch(after) {
    for (let reads = 0; reads < MAX_READS; ++reads) {
      const page = await this.a.read(after);
      if (!page) return null;
      const lo = page.ids[0], hi = page.ids[page.ids.length - 1];
      const other = await rangeOf(this.b, lo, hi);
      this.decided = hi;
      if (other.ids.length === 0) return page;
      const keep = [];
      let j = 0;
      for (let i = 0; i < page.ids.length; ++i) {
        const id = page.ids[i];
        while (j < other.ids.length && other.ids[j] < id) ++j;
        if (!(j < other.ids.length && other.ids[j] === id)) keep.push(i);
      }
      if (keep.length) return pickRows(page, keep);
      after = hi;
      await yieldIfDue();
      throwIfAborted(this.signal);
    }
    throw new RangeError('a difference read more pages than any corpus holds');
  }
}

/**
 * The candidates `decide` keeps: `decide(page)` answers the rows of a page of at most `pageIds` candidates (with their data) to keep, ascending
 * indexes — a record read and tested, or the stored positions matched.
 */
export class CheckStream extends BufferedStream {
  constructor(candidates, decide, { pageIds = PAGE_IDS, signal = null } = {}) {
    super(signal);
    this.candidates = candidates;
    this.decide = decide;
    this.pageIds = pageIds;
    this.estimate = candidates.estimate;
  }
  async fetch(after) {
    for (let reads = 0; reads < MAX_READS; ++reads) {
      let page = await this.candidates.read(after);
      if (!page) return null;
      if (page.ids.length > this.pageIds) page = slicePage(page, 0, this.pageIds);
      const keep = await this.decide(page);
      throwIfAborted(this.signal);
      this.decided = page.ids[page.ids.length - 1];
      if (keep.length) return keep.length === page.ids.length ? page : pickRows(page, keep);
      after = page.ids[page.ids.length - 1];
      await yieldIfDue();
    }
    throw new RangeError('a check read more pages than any corpus holds');
  }
}

/**
 * The union of sources too many to open as streams at once (a wildcard's terms, a type's documents and their pieces), a window of WINDOW_IDS ids at
 * a time: `fill(lo, hi, set)` calls `set(id)` (or `setRun(first, last)`) for every id in [lo, hi) it holds and answers whether it holds any id at or
 * past `hi`. Memory is the window's bitmap.
 */
export class BitmapStream extends BufferedStream {
  #lo = -1;
  #bits = null;
  #more = true;
  constructor(fill, { signal = null, estimate = null, windowIds = WINDOW_IDS } = {}) {
    super(signal);
    this.fill = fill;
    this.estimate = estimate;
    this.windowIds = windowIds;
  }
  async #load(lo) {
    const size = this.windowIds;
    const bits = this.#bits ?? new Uint8Array(size >>> 3);
    bits.fill(0);
    const set = (id) => { const i = id - lo; if (i >= 0 && i < size) bits[i >>> 3] |= 1 << (i & 7); };
    const setRun = (first, last) => { for (let id = Math.max(first, lo), end = Math.min(last, lo + size - 1); id <= end; ++id) set(id); };
    this.#more = !!(await this.fill(lo, lo + size, set, setRun));
    this.#bits = bits;
    this.#lo = lo;
  }
  async fetch(after) {
    let start = after === null ? 0 : after + 1;
    for (let windows = 0; windows < MAX_READS; ++windows) {
      const lo = Math.floor(start / this.windowIds) * this.windowIds;
      if (lo !== this.#lo) {
        if (this.#lo >= 0 && lo > this.#lo && !this.#more) return null;
        await this.#load(lo);
      }
      const ids = [];
      const bits = this.#bits;
      for (let i = start - lo; i < this.windowIds && ids.length < PAGE_IDS; ++i) {
        const byte = bits[i >>> 3];
        if (byte === 0 && (i & 7) === 0) { i += 7; continue; }
        if (byte & (1 << (i & 7))) ids.push(lo + i);
      }
      if (ids.length) return { ids };
      if (!this.#more) return null;
      start = lo + this.windowIds;
      throwIfAborted(this.signal);
    }
    throw new RangeError('a bitmap read more windows than any corpus holds');
  }
}

/** An empty stream. */
export class EmptyStream extends Stream {
  estimate = 0;
  async read() { return null; }
}

/** How many ids `stream` holds: a pass over it. */
export async function countStream(stream, signal = null) {
  let n = 0, after = null;
  for (let reads = 0; reads < MAX_READS; ++reads) {
    const page = await stream.read(after);
    if (!page) return n;
    n += page.ids.length;
    after = page.ids[page.ids.length - 1];
    await yieldIfDue();
    throwIfAborted(signal);
  }
  throw new RangeError('a count read more pages than any corpus holds');
}

/** Every page of `stream`, in order. */
export async function* iterateStream(stream, signal = null) {
  let after = null;
  for (let reads = 0; reads < MAX_READS; ++reads) {
    const page = await stream.read(after);
    if (!page) return;
    yield page;
    after = page.ids[page.ids.length - 1];
    throwIfAborted(signal);
  }
  throw new RangeError('a stream read more pages than any corpus holds');
}

/** Up to `n` ids of `stream` past `after`, ascending. */
export async function takeIds(stream, after, n) {
  const out = [];
  for (let reads = 0; reads < MAX_READS && out.length < n; ++reads) {
    const page = await stream.read(after);
    if (!page) break;
    for (const id of page.ids) { out.push(id); if (out.length >= n) break; }
    after = out[out.length - 1];
  }
  return out;
}
