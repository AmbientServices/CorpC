// A posting list as stored in an index leaf: DeltaIndexSetCodec (AtomicFileDatabase/AtomicFileDatabase/DeltaIndexSetCodec.cs) — the matching ids as RUNS,
// nibble-packed by NibbleScalarCoder (NibbleScalarCoder.cs) — and the modification wrapper every layer's index entry carries
// (IndexSetLayerChangeDeltaValueCodec in DeltaIndexChunkCodec.cs).
//
// Runs: `count`, then the first run's `start` and `end - start`, then per later run `start - previousEnd - 2` and `end - start` (both biased so
// zero is the commonest case: two runs never touch, and a run is at least one id). Runs are INCLUSIVE [start, end] pairs, ascending, disjoint.
// Nibble scalars: groups of a continuation bit then three value bits, most significant group first, MSB-first within each byte, the whole value
// biased by one; at most 22 groups; a block is padded to a byte.
// Ids follow the long rule (varint.js `toSafe`): a Number when safe, else a decimal string. Counts come from the runs without materializing ids.
// No Node imports: this module runs unchanged in the browser.

import { ScalarReader } from '../varint.js';

const MAX_GROUPS = 22;
const SAFE_GROUPS = 17;   // 17 groups of 3 bits is 51 bits: a plain Number stays exact
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Index modification kinds, as persisted (IndexSetLayerChangeDeltaValueCodec). */
export const INDEX_KIND = Object.freeze({ json: 0, rangeAdd: 1, rangeRemove: 2, assign: 3, nothing: 4 });
const KIND_NAME = Object.fromEntries(Object.entries(INDEX_KIND).map(([name, value]) => [value, name]));

/** A reader of nibble-packed scalars (NibbleScalarCoder.Reader). */
export class NibbleReader {
  constructor(block) {
    this.block = block;
    this.bit = 0;
  }

  /** One scalar as a BigInt. */
  big() {
    const n = this.#read();
    return typeof n === 'bigint' ? n : BigInt(n);
  }

  /** One scalar: a Number when it is safe, else a BigInt. */
  read() { return this.#read(); }

  #bitAt() {
    const index = this.bit >> 3;
    if (index >= this.block.length) throw new RangeError('An encoded index block ended in the middle of a scalar.');
    const value = (this.block[index] >> (7 - (this.bit & 7))) & 1;
    ++this.bit;
    return value;
  }

  #read() {
    let n = 0;
    let big = null;
    for (let group = 0; group < MAX_GROUPS; ++group) {
      const more = this.#bitAt();
      const bits = (this.#bitAt() << 2) | (this.#bitAt() << 1) | this.#bitAt();
      if (big === null && group < SAFE_GROUPS) {
        n = n * 8 + bits;
      } else {
        big ??= BigInt(n);
        // The C# accumulates in a ulong, so a 22-group value wraps exactly as it does there.
        big = BigInt.asUintN(64, (big << 3n) | BigInt(bits));
      }
      if (more === 0) {
        if (big === null) return n - 1;
        const value = BigInt.asUintN(64, big - 1n);
        return value <= MAX_SAFE ? Number(value) : value;
      }
    }
    throw new RangeError('An encoded index block holds a scalar longer than any 64-bit value can be.');
  }
}

/**
 * Decodes an id-set block into its runs (DeltaIndexSetCodec.ReadRuns).
 * @param {Uint8Array} block exactly the set's bytes
 * @returns {Array<[number|string, number|string]>} inclusive [start, end] runs, ascending; values follow the long rule
 */
export function decodeRuns(block) {
  const reader = new NibbleReader(block);
  const runCount = reader.read();
  if (runCount === 0) return [];
  if (typeof runCount === 'bigint' || runCount > block.length * 2) {
    // Every run costs at least two nibble groups, so a count past twice the block's bytes cannot be honest.
    throw new RangeError(`An index block claims ${runCount} runs in ${block.length} bytes.`);
  }
  const runs = new Array(runCount);
  let start = reader.read();
  let end = add(start, reader.read());
  runs[0] = [safe(start), safe(end)];
  for (let i = 1; i < runCount; ++i) {
    start = add(add(end, reader.read()), 2);
    end = add(start, reader.read());
    runs[i] = [safe(start), safe(end)];
  }
  return runs;
}

// Long arithmetic that stays in Numbers while it can. The C# wraps a long; ids never approach that, but a corrupt block must not loop.
function add(a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    const sum = a + b;
    if (Number.isSafeInteger(sum)) return sum;
  }
  return BigInt.asIntN(64, BigInt(a) + BigInt(b));
}

function safe(value) {
  if (typeof value === 'number') return value;
  return value <= MAX_SAFE && value >= -MAX_SAFE ? Number(value) : value.toString();
}

/** How many ids a run list holds, without expanding it (IIndexSet.Count). Follows the long rule. */
export function countRuns(runs) {
  let total = 0;
  for (const [start, end] of runs) {
    if (typeof start !== 'number' || typeof end !== 'number') return countRunsBig(runs);
    total += end - start + 1;
    if (!Number.isSafeInteger(total)) return countRunsBig(runs);
  }
  return total;
}

function countRunsBig(runs) {
  let total = 0n;
  for (const [start, end] of runs) total += BigInt(end) - BigInt(start) + 1n;
  return total <= MAX_SAFE ? Number(total) : total.toString();
}

/** How many ids an id-set block holds, straight from its bytes. */
export function countIds(block) { return countRuns(decodeRuns(block)); }

/**
 * The ids of a run list in ascending order (IIndexSet.Ids), lazily.
 * @param {Array<[number|string, number|string]>} runs
 */
export function* idsOf(runs) {
  for (const [start, end] of runs) {
    if (typeof start === 'number' && typeof end === 'number') {
      for (let id = start; id <= end; ++id) yield id;
    } else {
      for (let id = BigInt(start); id <= BigInt(end); ++id) yield safe(id);
    }
  }
}

/**
 * The ids of a run list as an array, refusing to build one larger than `max` (the caller's memory bound).
 * @param {Array<[number|string, number|string]>} runs
 * @param {number} [max=Infinity]
 */
export function expandIds(runs, max = Infinity) {
  const count = countRuns(runs);
  if (typeof count !== 'number' || count > max) throw new RangeError(`The set holds ${count} ids, past the ${max} the caller allows to expand.`);
  const out = new Array(count);
  let i = 0;
  for (const id of idsOf(runs)) out[i++] = id;
  return out;
}

/**
 * One index entry's value block (IndexSetLayerChangeDeltaValueCodec.Read): a kind scalar, then the id set (for the three set-carrying kinds) or
 * the modification's own JSON (kind 0).
 * @param {Uint8Array} block exactly the entry's block
 * @returns {{ kind: 'rangeAdd'|'rangeRemove'|'assign'|'nothing'|'json', runs?: Array, json?: unknown }}
 */
export function decodeIndexValue(block) {
  const reader = new ScalarReader(block);
  const kindNumber = reader.number();
  const kind = KIND_NAME[kindNumber];
  const rest = block.subarray(reader.offset);
  switch (kind) {
    case 'rangeAdd':
    case 'rangeRemove':
    case 'assign':
      return { kind, runs: decodeRuns(rest) };
    case 'nothing':
      return { kind };
    case 'json':
      // Anything the binary kinds do not cover keeps its own JSON form (a chain, a cancel, a later modification type).
      return { kind, json: JSON.parse(new TextDecoder('utf-8').decode(rest)) };
    default:
      throw new RangeError(`An index chunk carries modification kind ${kindNumber}, which this build does not recognize.`);
  }
}
