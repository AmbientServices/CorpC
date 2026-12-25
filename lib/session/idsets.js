/**
 * <pitch>
 * Ids as the explorer hands them out: decimal strings, and sets of them read as a count and pages. One module for the conversion, so an engine
 * that keeps its ids as numbers turns them into the strings the engine API and the session carry in exactly one way (SPEC "Ids are strings").
 * </pitch>
 * <pledge>
 * `idOut` writes an engine's id as the string handed out (decimal, no sign, no leading zeros), or null for none (null, undefined, the engine's −1).
 * `idIn` reads one back: a string of that form, or a whole number from 0 (a caller written before ids were strings); anything else is null, which
 * names no record. An `IdSet` is a set of ids: its `size`, and its ids by `at`, `has`, `page`, `slice`, `toArray` and iteration, in the order the
 * engine keeps them (ascending, which a reader must not rely on). A query's hits are a `QueryHits` (src/session/queryhits.js; 2026-11-03).
 * </pledge>
 * <plan>
 * An `IdSet` wraps the engine's own list and converts each id as it is read, so a set of a million ids is never copied. An engine's ids are JS
 * numbers below 2^53 (src/store/session.js); one past that is a change here and in that engine, never above the engine API.
 * </plan>
 */

import { lowerBound } from './rids.js';

/** The most digits an id has: 2^64 is 20 digits. */
const MAX_ID_DIGITS = 20;

/** The engine's id for `id` (a decimal string, or a whole number from 0), or null when it names no record. */
export function idIn(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id >= 0 ? id : null;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_DIGITS || !/^\d+$/.test(id)) return null;
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : null;
}

/** The id handed out for the engine's `id`: decimal, or null for none (null, undefined, the engine's −1). */
export function idOut(id) {
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : null;
}

const listOf = (x) => (Array.isArray(x) ? x : Array.isArray(x?.ids) ? x.ids : x ? [...x] : []);

/**
 * A set of ids as the session hands one out: its size and its ids, ascending as the engine keeps them (an order a reader must not rely on). Wraps
 * the engine's ascending list; each id is converted as it is read.
 */
export class IdSet {
  /** @param {number[]|{ids: number[]}} engineIds  ascending, duplicate-free */
  constructor(engineIds) { this.engineIds = listOf(engineIds); }
  get size() { return this.engineIds.length; }
  get length() { return this.engineIds.length; }
  /** @param {number} k @returns {string|undefined} */
  at(k) { return k >= 0 && k < this.engineIds.length ? idOut(this.engineIds[k]) : undefined; }
  /** @param {string} id */
  has(id) {
    const n = idIn(id);
    if (n === null) return false;
    const i = lowerBound(this.engineIds, n);
    return i < this.engineIds.length && this.engineIds[i] === n;
  }
  /** @returns {string[]} */
  slice(start = 0, end = this.size) { return this.engineIds.slice(start, end).map(idOut); }
  /** @returns {string[]} */
  toArray() { return this.slice(); }
  /** @returns {Promise<string[]>} */
  async page(start, n) { const s = Math.max(0, start); return this.slice(s, s + Math.max(0, n)); }
  *[Symbol.iterator]() { for (const id of this.engineIds) yield idOut(id); }
}
