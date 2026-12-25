// An index set's PER-POSTING DATA and the MERGE RULE that layers it (PostingData / PostingSet in AtomicFileDatabase/AtomicFileDatabase/PostingSet.cs;
// IndexSetJsonConverter and LayerRangeAdd/Remove in RangeList.cs; DESIGN.IndexAppendices.md "The value type"). Read side only.
//
// A posting VALUE here is `{ runs, load }`: the ids as inclusive runs (what every boolean read uses) and `load`, null when the set carries no data,
// else a function that resolves the data `{ ids, freq, pos }` (ids ascending; `freq` one int ≥ 1 per id, `pos` one ascending list per id; a kind
// that is null is UNAVAILABLE for the set, not zero). The data is combined LAZILY, as the engine's PostingSet is: merging layers combines the runs
// at once and the data only when a ranking or phrase read calls `load`, so a boolean read never decodes a frequency or a position.
//
// The merge rule, applied oldest → newest exactly where the id sets are merged:
//   RangeAdd     an added id's data REPLACES what that id had; every other id keeps its own. An add without data, or a non-empty base without
//                it, leaves the result without data; a kind present on only one side is unavailable in the result.
//   RangeRemove  a removed id's data goes with it.
//   Assign       the assigned set as it is.
// The JSON form (log entries, drafts, a JSON-kind modification inside a page): a set with data is `{"ids": [range array], "freq": [...],
// "pos": [[...], ...]}` (a kind that is absent left out), a set without data the bare range array; `{"RangeRemove": …}` is always ids only.
// No Node imports: this module runs unchanged in the browser.

import { expandIds, countRuns } from './codec/indexset.js';

/**
 * Reads a set from its JSON form (IndexSetJsonConverter.FromElement): a range array (or null) as ids only, an object as ids with data.
 * @param {unknown} element the parsed JSON
 * @returns {{ runs: Array<[number, number]>, data: { ids: number[], freq: number[]|null, pos: number[][]|null }|null }}
 */
export function indexSetFromJson(element) {
  if (element === null || element === undefined) return { runs: [], data: null };
  if (Array.isArray(element)) return { runs: runsFromJson(element), data: null };
  if (typeof element !== 'object') throw new RangeError('An index set in JSON must be a range array or an object.');
  if (!('ids' in element)) throw new RangeError('A set with data needs its "ids".');
  const runs = runsFromJson(element.ids);
  const ids = expandIds(runs);
  const freq = Array.isArray(element.freq) ? element.freq.map(Number) : null;
  const pos = Array.isArray(element.pos) ? element.pos.map((list) => (Array.isArray(list) ? list.map(Number) : [])) : null;
  if (freq !== null && freq.length !== ids.length) throw new RangeError('A set with data needs one frequency per id.');
  if (pos !== null && pos.length !== ids.length) throw new RangeError('A set with data needs one position list per id.');
  return { runs, data: { ids, freq, pos } };
}

/** The range-array form (RangeListJsonConverter): each element a number (one id) or a `"first-last"` string (a dash-free one is one id). */
export function runsFromJson(array) {
  if (array === null || array === undefined) return [];
  if (!Array.isArray(array)) throw new RangeError('A range list must be a JSON array.');
  const runs = [];
  for (const item of array) {
    if (typeof item === 'number') { runs.push([checkId(item), checkId(item)]); continue; }
    if (typeof item !== 'string') throw new RangeError(`A range element must be a number or a "first-last" string, not ${typeof item}.`);
    const dash = item.indexOf('-');   // ids are non-negative, so the first '-' is the separator
    const first = checkId(Number(dash < 0 ? item : item.slice(0, dash)));
    const last = checkId(Number(dash < 0 ? item : item.slice(dash + 1)));
    if (last < first) throw new RangeError(`The range "${item}" ends before it starts.`);
    runs.push([first, last]);
  }
  return normalizeRuns(runs);
}

function checkId(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`An index set in JSON holds the id ${n}, which this reader cannot hold exactly.`);
  return n;
}

// Sorted and coalesced (RangeList.FromRanges): ranges may arrive in any order and may touch or overlap.
function normalizeRuns(runs) {
  const sorted = runs.slice().sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) { if (e > last[1]) last[1] = e; } else out.push([s, e]);
  }
  return out;
}

/**
 * A JSON-kind index modification (ModificationJsonConverter) as the steps it applies, oldest first: `{ op: 'nothing' }`, `{ op: 'assign', set }`,
 * `{ op: 'add', set }`, `{ op: 'remove', runs }`, each set as `indexSetFromJson` reads it. A Chain is its members in order. Anything else is refused:
 * a wrong merge is a silently wrong answer.
 * @param {unknown} json
 * @param {number} [depth]
 */
export function indexModificationSteps(json, depth = 0) {
  if (depth > 64) throw new RangeError('An index modification nests deeper than any writer produces.');
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new RangeError('An index modification in JSON must be an object.');
  const keys = Object.keys(json);
  if (keys.length !== 1) throw new RangeError(`An index modification in JSON names ${keys.length} kinds; it must name one.`);
  const [key] = keys;
  const payload = json[key];
  // an operator in any casing: written camelCase since 2026-12-09, PascalCase before (OperatorKeys in the engine)
  switch (key.toLowerCase()) {
    case 'nothing': return [{ op: 'nothing' }];
    case 'assign': return [{ op: 'assign', set: indexSetFromJson(payload) }];
    case 'rangeadd': return [{ op: 'add', set: indexSetFromJson(payload) }];
    case 'rangeremove': return [{ op: 'remove', runs: indexSetFromJson(payload).runs }];
    case 'chain': {
      if (!Array.isArray(payload)) throw new RangeError('A Chain modification holds an array.');
      return payload.flatMap((m) => indexModificationSteps(m, depth + 1));
    }
    default: throw new RangeError(`an index entry carries a '${key}' modification this port does not apply`);
  }
}

// ---------------------------------------------------------------------------------------------------------------- the data, in ids' order

/**
 * PostingData.With: `base` with `added`'s ids taking `added`'s data. A kind present on only one side is unavailable in the result.
 * @param {{ ids: number[], freq: number[]|null, pos: number[][]|null }} base
 * @param {{ ids: number[], freq: number[]|null, pos: number[][]|null }} added
 */
export function withData(base, added) {
  const keepFreq = base.freq !== null && added.freq !== null;
  const keepPos = base.pos !== null && added.pos !== null;
  const ids = [];
  const freq = keepFreq ? [] : null;
  const pos = keepPos ? [] : null;
  let i = 0, j = 0;
  while (i < base.ids.length || j < added.ids.length) {
    const takeAdded = j < added.ids.length && (i >= base.ids.length || added.ids[j] <= base.ids[i]);
    if (takeAdded) {
      if (i < base.ids.length && base.ids[i] === added.ids[j]) ++i;   // the add replaces this id's data
      ids.push(added.ids[j]);
      if (freq) freq.push(added.freq[j]);
      if (pos) pos.push(added.pos[j]);
      ++j;
    } else {
      ids.push(base.ids[i]);
      if (freq) freq.push(base.freq[i]);
      if (pos) pos.push(base.pos[i]);
      ++i;
    }
  }
  return { ids, freq, pos };
}

/**
 * PostingData.Without: `base` without the ids `removed` holds; a removed id's data goes with it.
 * @param {{ ids: number[], freq: number[]|null, pos: number[][]|null }} base
 * @param {Array<[number, number]>} removed inclusive runs, ascending
 */
export function withoutData(base, removed) {
  const ids = [];
  const freq = base.freq ? [] : null;
  const pos = base.pos ? [] : null;
  let r = 0;
  for (let i = 0; i < base.ids.length; ++i) {
    const id = base.ids[i];
    while (r < removed.length && removed[r][1] < id) ++r;
    if (r < removed.length && removed[r][0] <= id) continue;
    ids.push(id);
    if (freq) freq.push(base.freq[i]);
    if (pos) pos.push(base.pos[i]);
  }
  return { ids, freq, pos };
}

// ---------------------------------------------------------------------------------------------------------------- posting values and the merge

// A load that runs once (PostingSet.Data: loaded on first access), however many readers ask.
function once(load) {
  let promise = null;
  return () => (promise ??= Promise.resolve().then(load));
}

/**
 * A posting value from one stored page entry's set: its runs, and a loader of `{ ids, freq, pos }` from the entry's `data()` (codec/index.js), whose
 * ids are the runs expanded.
 * @param {Array} runs @param {(() => Promise<{freq: number[]|null, pos: number[][]|null}|null>)|undefined|null} data
 */
export function storedPostingValue(runs, data) {
  if (typeof data !== 'function') return { runs, load: null };
  return {
    runs,
    load: once(async () => {
      const loaded = await data();
      return loaded ? { ids: expandIds(runs), freq: loaded.freq, pos: loaded.pos } : null;
    }),
  };
}

/** A posting value from a set read from JSON (`indexSetFromJson`). */
export function jsonPostingValue(set) {
  return { runs: set.runs, load: set.data ? once(() => set.data) : null };
}

const isEmpty = (value) => value === null || value === undefined || value.runs.length === 0;

/**
 * PostingSet.Union: `base` with `added`'s ids added, keeping the merge rule. Lazy: the runs now, the data when `load` is called.
 * @param {{ runs: Array, load: Function|null }|null} base the merged value beneath (null: absent)
 * @param {{ runs: Array, load: Function|null }} added
 * @param {(a: Array, b: Array) => Array} union the runs' union (layers.js unionRuns)
 */
export function unionPostings(base, added, union) {
  const runs = isEmpty(base) ? added.runs : union(base.runs, added.runs);
  // An add without data, or a non-empty base without it, leaves the union without data: the kinds are unavailable for some id, so for the set.
  if (added.load === null || (!isEmpty(base) && base.load === null)) return { runs, load: null };
  if (isEmpty(base)) return { runs, load: added.load };
  return {
    runs,
    load: once(async () => {
      const a = await added.load();
      if (!a) return null;
      const b = await base.load();
      return b ? withData(b, a) : null;
    }),
  };
}

/**
 * PostingSet.Except: `base` without the `removed` runs, a removed id's data going with it.
 * @param {{ runs: Array, load: Function|null }|null} base
 * @param {Array} removed
 * @param {(a: Array, b: Array) => Array} subtract the runs' difference (layers.js subtractRuns)
 */
export function exceptPostings(base, removed, subtract) {
  if (isEmpty(base)) return { runs: [], load: null };
  const runs = subtract(base.runs, removed);
  if (base.load === null) return { runs, load: null };
  return { runs, load: once(async () => { const b = await base.load(); return b ? withoutData(b, removed) : null; }) };
}

/** How many postings a value holds, from its runs. */
export function postingCount(value) { return isEmpty(value) ? 0 : countRuns(value.runs); }
