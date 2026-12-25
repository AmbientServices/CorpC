// The PROXIMITY match (docs/QUERY_LANGUAGE.md §3, 2026-10-22), a port of the engine's window test (NearWindow.Holds, Condition.cs), over POSITIONS
// only: the store's positional read (session.findNear) and the decision on a candidate's own positions where the store keeps none
// (session.nearInRecord, shared/positions.js nearTest) both take it, so the two decide it the same way. The written words all within a RANGE of n
// consecutive word positions of one field, the range counting every position from the first of the words to the last, both included. ORDERED
// (`/n`): in the order written, other words allowed between them. UNORDERED (`@n`): in any order. A word written twice needs two occurrences (two
// distinct positions). Every loop runs over the given position lists, so the work is bounded by their lengths.

/**
 * Whether `words` stand within `range` positions, given each word's positions.
 * @param {string[]} words  the proximity's words as written (a repeat needs as many occurrences)
 * @param {(word: string) => (number[]|undefined)} positionsOf  a word's positions in the field, ASCENDING (none: undefined or empty)
 * @param {number} range  at least words.length (a narrower range holds nothing, as NearWindow rules)
 * @param {boolean} ordered
 */
export function withinRange(words, positionsOf, range, ordered) {
  if (!words?.length || !(range >= words.length)) return false;
  return ordered ? orderedWithin(words, positionsOf, range) : unorderedWithin(words, positionsOf, range);
}

// For each position of the first word, the EARLIEST later position of each next word in turn: that greedy choice ends the run as soon as any
// choice could, so the start fits exactly when its greedy end does. A word with no position after the run ends it for every later start too.
function orderedWithin(words, positionsOf, range) {
  const lists = words.map((w) => positionsOf(w) ?? []);
  if (lists.some((l) => l.length === 0)) return false;
  for (const start of lists[0]) {
    let at = start;
    let fits = true;
    for (let k = 1; k < lists.length; ++k) {
      const i = upperBound(lists[k], at);
      if (i >= lists[k].length) return false;
      at = lists[k][i];
      if (at - start + 1 > range) { fits = false; break; }
    }
    if (fits) return true;
  }
  return false;
}

// A window over every occurrence of the words, by position: it holds a match when each distinct word occurs in it as often as it was written.
function unorderedWithin(words, positionsOf, range) {
  const need = new Map();
  for (const w of words) need.set(w, (need.get(w) ?? 0) + 1);
  const distinct = [...need.keys()];
  const events = [];
  for (let d = 0; d < distinct.length; ++d) {
    const list = positionsOf(distinct[d]) ?? [];
    if (list.length < need.get(distinct[d])) return false;
    for (const p of list) events.push([p, d]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const wanted = distinct.map((w) => need.get(w));
  const counts = new Array(distinct.length).fill(0);
  let satisfied = 0;
  let left = 0;
  for (let right = 0; right < events.length; ++right) {
    const d = events[right][1];
    if (++counts[d] === wanted[d]) ++satisfied;
    while (events[right][0] - events[left][0] + 1 > range) {
      const e = events[left++][1];
      if (counts[e]-- === wanted[e]) --satisfied;
    }
    if (satisfied === distinct.length) return true;
  }
  return false;
}

/**
 * NearWindow.Holds over SLOTS (2026-10-23): whether one position from each list falls within `range` consecutive positions, each list taking a
 * position OF ITS OWN — a word written twice arrives as the same list twice and needs two occurrences, and two different lists that share a
 * position (a wildcard slot and a word it matches) cannot both take it. Ordered: list k's position after list k − 1's.
 * @param {(number[]|null|undefined)[]} lists  each slot's positions, ASCENDING, in the slots' order (none: the record does not hold that slot)
 * @param {number} range @param {boolean} ordered
 */
export function listsWithinRange(lists, range, ordered) {
  if (!lists?.length || !(range >= lists.length)) return false;
  if (lists.some((l) => !l || l.length === 0)) return false;
  return ordered ? orderedWithin(lists, (l) => l, range) : unorderedListsWithin(lists, range);
}

// NearWindow.UnorderedHolds: the same list given twice counted as needing two; when two different lists meet at one position, DistinctHolds.
function unorderedListsWithin(lists, range) {
  const distinct = [];
  const needed = [];
  for (const list of lists) {
    const at = distinct.indexOf(list);
    if (at < 0) { distinct.push(list); needed.push(1); } else ++needed[at];
  }
  const events = [];
  for (let t = 0; t < distinct.length; ++t) for (const p of distinct[t]) events.push([p, t]);
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Two different lists at one position cannot be counted apart, since only one of them may take it: each needs a position of its own.
  for (let e = 1; e < events.length; ++e) if (events[e][0] === events[e - 1][0]) return distinctHolds(lists, range);
  const have = new Array(distinct.length).fill(0);
  let satisfied = 0;
  let left = 0;
  for (let right = 0; right < events.length; ++right) {
    const t = events[right][1];
    if (++have[t] === needed[t]) ++satisfied;
    while (satisfied === distinct.length) {
      if (events[right][0] - events[left][0] + 1 <= range) return true;
      const leaving = events[left][1];
      if (have[leaving]-- === needed[leaving]) --satisfied;
      ++left;
    }
  }
  return false;
}

// NearWindow.DistinctHolds: for each window starting at a position some list holds, whether every list can take a DIFFERENT position within it,
// by a bipartite matching of lists to positions. A list with at least as many positions in the window as there are lists can always be matched
// whatever the others take, so only its first that many are offered, which bounds a window's work by the cube of the list count.
function distinctHolds(lists, range) {
  const count = lists.length;
  const starts = [...new Set(lists.flat())].sort((a, b) => a - b);
  const offered = lists.map(() => []);
  for (const start of starts) {
    const last = start + range - 1;
    let everyList = true;
    for (let s = 0; s < count && everyList; ++s) {
      const list = lists[s];
      offered[s].length = 0;
      for (let at = lowerBound(list, start); at < list.length && list[at] <= last && offered[s].length < count; ++at) offered[s].push(list[at]);
      everyList = offered[s].length > 0;
    }
    if (everyList && everyListMatched(offered)) return true;
  }
  return false;
}

// NearWindow.EveryListMatched: augmenting paths, found breadth first so nothing recurses.
function everyListMatched(offered) {
  const owner = new Map();
  const held = new Array(offered.length).fill(0);
  for (let s = 0; s < offered.length; ++s) {
    // From list s, a breadth-first search over lists for a free position; reachedBy maps a position to the list that reached it.
    const reachedBy = new Map();
    const queue = [s];
    let free = -1;
    for (let head = 0; head < queue.length && free < 0; ++head) {
      const list = queue[head];
      for (const position of offered[list]) {
        if (reachedBy.has(position)) continue;
        reachedBy.set(position, list);
        if (!owner.has(position)) { free = position; break; }
        queue.push(owner.get(position));
      }
    }
    if (free < 0) return false;
    // Shift each list on the path onto the position that reached it, freeing the one it held for the list before it (bounded by the list count).
    for (let position = free, step = 0; step <= offered.length; ++step) {
      const list = reachedBy.get(position);
      const previous = held[list];
      owner.set(position, list);
      held[list] = position;
      if (list === s) break;
      position = previous;
    }
  }
  return true;
}

// The first index of ascending `a` whose value is at least `x`.
function lowerBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// The first index of ascending `a` whose value is greater than `x`.
function upperBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] <= x) lo = mid + 1; else hi = mid;
  }
  return lo;
}
