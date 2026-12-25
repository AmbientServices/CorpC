/**
 * <pitch>
 * The small cancellation and caching helpers every session shares: an optional AbortSignal read from `signal` or `{ signal }`, the error an
 * aborted read rejects with, and a least-recently-used map bounded by entry count.
 * </pitch>
 * <pledge>
 * Every async session method takes an optional AbortSignal as its LAST argument, either bare or as `{ signal }`; `signalOf` reads it and
 * `throwIfAborted` rejects with an AbortError (a DOMException, as fetch uses). `LruCache` never holds more than its bound, except entries the
 * caller says cannot be evicted yet.
 * </pledge>
 */

/** Accepts `signal`, `{ signal }` or nothing. */
export function signalOf(options) {
  if (!options) return undefined;
  if (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) return options;
  return options.signal ?? undefined;
}

/** The error an aborted read rejects with (a DOMException named AbortError, as fetch uses). */
export function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  try { return new DOMException('The operation was aborted.', 'AbortError'); } catch { const e = new Error('aborted'); e.name = 'AbortError'; return e; }
}

export function isAbortError(e) { return e?.name === 'AbortError'; }

export function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }

/**
 * A least-recently-used map bounded by entry count. Exported because a panel may want the same shape for its own derived data (the
 * model's DocumentSections is this, bounded by lines).
 */
export class LruCache {
  constructor(max) { this.max = Math.max(1, max | 0); this.map = new Map(); }
  get size() { return this.map.size; }
  has(key) { return this.map.has(key); }
  peek(key) { return this.map.get(key); }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key); this.map.set(key, value);   // re-insert: Map order is recency order
    return value;
  }
  set(key, value, canEvict) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    this.evict(canEvict);
  }
  delete(key) { return this.map.delete(key); }
  keys() { return [...this.map.keys()]; }
  // Oldest first. An entry the caller says cannot go yet (an in-flight fetch somebody is waiting on) is skipped, so the bound is exceeded
  // only by work that is actively wanted, and is restored as soon as that work settles.
  evict(canEvict = () => true) {
    if (this.map.size <= this.max) return;
    for (const [key, value] of this.map) {
      if (this.map.size <= this.max) break;
      if (canEvict(value, key)) this.map.delete(key);
    }
  }
}
