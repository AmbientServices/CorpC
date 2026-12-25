// The RUNS an index leaf carries after its body (DESIGN.IndexAppendices.md; DeltaChunkFormat.HopPendingDeletesRun / ReadAppendixRun in
// AtomicFileDatabase/AtomicFileDatabase/DeltaIndexChunkCodec.cs, PostingAppendixCodec.cs): the engine's pending-deletes run first, then, on a store that
// keeps the frequency or phrase index (format 2), the FREQUENCY run and then the PHRASE run, identified by position. A page with appendix data but no
// pending-deletes list writes an EMPTY pending-deletes run (its 0 terminator) so the positions still name the runs; a page with frequencies and no
// positions simply ends after the frequency run; a page with no data ends where it always did.
//
// A run is a sequence of PARTS, then a 0. Each part: the sub-record `entries * 2 | continuation`, `stored`, `saved` (varints; `saved` 0 = the content is
// raw, else it is raw deflate of `stored` bytes inflating to `stored + saved`), then the content. An appendix run's parts TILE the page's entries from
// entry 0 in order, stopping after the last entry with data; with the continuation bit a part's FIRST entry is the previous part's LAST. A part's content
// is one varint byte length per entry it covers (0 = none here), then those contributions back to back. An entry's BLOCK is its contributions in part
// order: a sequence of self-delimiting PIECES (`varint byteLength, varint postings, nibbles`), never cut across contributions.
//   frequency piece  ones-run NibbleScalarCoder values: 0 starts a run of single occurrences, the next value being its length − 1; any other v is one
//                    posting of frequency v + 1
//   phrase piece     per posting its count − 1, its first TERM position, then each later position as its gap − 1
// Nothing here runs unless a ranking or phrase read asks (codec/index.js `dataAt`): a boolean read never hops, inflates or decodes a run.
// No Node imports: this module runs unchanged in the browser.

import { ScalarReader } from '../varint.js';
import { FormatError, MAXIMUM_INFLATE_RATIO } from '../frame.js';
import { inflateRaw } from '../inflate.js';
import { NibbleReader } from './indexset.js';

/** How many parts one run may hold before it is refused as corrupt (DeltaChunkFormat.MaxPartsPerRun). */
export const MAX_PARTS_PER_RUN = 1 << 16;
/** How many pieces or postings one block may claim before it is refused (PostingAppendixCodec.MaxPostingsPerBlock). */
export const MAX_POSTINGS_PER_BLOCK = 1 << 24;
/** The largest position a phrase block may hold (a C# int). */
const MAX_POSITION = 0x7fffffff;

/**
 * Where the run after the one starting at `at` begins (DeltaChunkFormat.HopPendingDeletesRun): part by part by their stored lengths, nothing inflated.
 * The chunk's end when nothing follows; -1 when the run does not parse.
 * @param {Uint8Array} bytes the chunk as stored
 * @param {number} at where the run begins (the body's end, for the pending-deletes run)
 */
export function hopRun(bytes, at) {
  if (at >= bytes.length) return bytes.length;
  const reader = new ScalarReader(bytes, at);
  try {
    for (let parts = 0; parts <= MAX_PARTS_PER_RUN && reader.remaining > 0; ++parts) {
      if (reader.big() === 0n) return reader.offset;
      const stored = reader.number();
      reader.big();   // saved bytes
      if (stored > reader.remaining) return -1;
      reader.offset += stored;
    }
  } catch {
    return -1;
  }
  return -1;
}

/**
 * Where the run starting at `at` ends, from as much of the chunk as has ARRIVED (a streamed read deciding where to stop): -1 while the run's end has
 * not arrived yet (or it does not parse: the read then goes on to the object's end, and the decode reports it). Nothing is inflated.
 * @param {Uint8Array} prefix the chunk's first bytes
 * @param {number} at where the run begins
 */
export function runEndWithin(prefix, at) {
  if (at >= prefix.length) return -1;
  const reader = new ScalarReader(prefix, at);
  try {
    for (let parts = 0; parts <= MAX_PARTS_PER_RUN && reader.remaining > 0; ++parts) {
      if (reader.big() === 0n) return reader.offset;
      const stored = reader.number();
      reader.big();   // saved bytes
      if (stored > reader.remaining) return -1;
      reader.offset += stored;
    }
  } catch {
    return -1;
  }
  return -1;
}

/**
 * Reads one APPENDIX run beginning at `at` (DeltaChunkFormat.ReadAppendixRun): each of `entryCount` entries' contributions in part order (null for an
 * entry with none), and where the run ended. An absent run (the bytes end at `at`) reads as none for every entry. Every part is inflated on its own.
 * @param {Uint8Array} runs the bytes from the frequency run on
 * @param {number} at where this run begins
 * @param {number} entryCount the page's entry count
 * @returns {Promise<{ contributions: Array<Uint8Array[]|null>, end: number }>}
 */
export async function readAppendixRun(runs, at, entryCount) {
  const contributions = new Array(entryCount).fill(null);
  if (at >= runs.length) return { contributions, end: at };
  let tiling = 0;
  const reader = new ScalarReader(runs, at);
  for (let parts = 0; parts <= MAX_PARTS_PER_RUN; ++parts) {
    let countAndContinuation, stored, saved;
    try {
      countAndContinuation = reader.big();
      if (countAndContinuation === 0n) return { contributions, end: reader.offset };
      stored = reader.number();
      saved = reader.number();
    } catch (error) {
      throw new FormatError(`An appendix part's sub-record is corrupt: ${error.message}`, { cause: error });
    }
    const count = Number(countAndContinuation >> 1n);
    const continuation = (countAndContinuation & 1n) !== 0n;
    if (stored > reader.remaining) throw new FormatError('An appendix part runs past the end of the chunk; the run is corrupt.');
    if (saved > 0 && stored + saved > stored * MAXIMUM_INFLATE_RATIO) throw new FormatError(`An appendix part claims to inflate past ${MAXIMUM_INFLATE_RATIO}x its stored bytes; the run is corrupt.`);
    let content = runs.subarray(reader.offset, reader.offset + stored);
    reader.offset += stored;
    if (saved > 0) {
      try { content = await inflateRaw(content, stored + saved); } catch (error) { throw new FormatError(`An appendix part did not inflate: ${error.message}`, { cause: error }); }
    }
    const first = continuation ? tiling - 1 : tiling;
    if (first < 0 || first + count > entryCount) throw new FormatError('An appendix run covers more entries than its page holds; the run is corrupt.');
    const lengths = new ScalarReader(content);
    const sizes = new Array(count);
    try {
      for (let k = 0; k < count; ++k) sizes[k] = lengths.number();
    } catch (error) {
      throw new FormatError(`An appendix part's length table is corrupt: ${error.message}`, { cause: error });
    }
    let offset = lengths.offset;
    for (let k = 0; k < count; ++k) {
      if (offset + sizes[k] > content.length) throw new FormatError("An appendix part's contributions run past the part; the run is corrupt.");
      if (sizes[k] > 0) (contributions[first + k] ??= []).push(content.subarray(offset, offset + sizes[k]));
      offset += sizes[k];
    }
    tiling = first + count;
  }
  throw new FormatError(`An appendix run has more than ${MAX_PARTS_PER_RUN} parts; the run is corrupt.`);
}

/** The pieces an entry's contributions concatenate to: `{ nibbles, postings }` each (PostingAppendixCodec.Pieces). */
function* piecesOf(contributions) {
  for (const contribution of contributions) {
    const reader = new ScalarReader(contribution);
    for (let guard = 0; reader.remaining > 0; ++guard) {
      if (guard > MAX_POSTINGS_PER_BLOCK) throw new FormatError('An appendix contribution holds more pieces than any block could.');
      let byteLength, postings;
      try {
        byteLength = reader.number();
        postings = reader.number();
      } catch (error) {
        throw new FormatError(`An appendix piece's header is corrupt: ${error.message}`, { cause: error });
      }
      if (postings <= 0 || byteLength > reader.remaining) throw new FormatError('An appendix piece runs past its contribution, or holds no posting.');
      yield { nibbles: contribution.subarray(reader.offset, reader.offset + byteLength), postings };
      reader.offset += byteLength;
    }
  }
}

// One nibble value as a Number; a value past 2^53 cannot be an honest frequency, count or gap.
function nibble(reader) {
  const value = reader.read();
  if (typeof value !== 'number') throw new FormatError('An appendix piece holds a value past any frequency or position.');
  return value;
}

/**
 * Decodes `count` frequencies from an entry's frequency contributions (PostingAppendixCodec.DecodeFrequencies), in its ids' order.
 * @param {Uint8Array[]} contributions
 * @param {number} count the entry's id count
 * @returns {number[]}
 */
export function decodeFrequencies(contributions, count) {
  const frequencies = new Array(count);
  let filled = 0;
  try {
    for (const { nibbles, postings } of piecesOf(contributions)) {
      if (filled + postings > count) throw new FormatError("A frequency block holds more postings than its entry's ids.");
      const reader = new NibbleReader(nibbles);
      const end = filled + postings;
      while (filled < end) {
        const value = nibble(reader);
        if (value === 0) {
          const run = nibble(reader) + 1;
          if (run > end - filled) throw new FormatError("A frequency block's run of single occurrences runs past its piece.");
          for (let k = 0; k < run; ++k) frequencies[filled++] = 1;
        } else {
          if (value + 1 > MAX_POSITION) throw new FormatError('A frequency block holds a frequency past any text.');
          frequencies[filled++] = value + 1;
        }
      }
    }
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`A frequency block is corrupt: ${error.message}`, { cause: error });
  }
  if (filled !== count) throw new FormatError(`A frequency block holds ${filled} postings for an entry of ${count} ids.`);
  return frequencies;
}

/**
 * Decodes `count` postings' positions from an entry's phrase contributions (PostingAppendixCodec.DecodePositions), in its ids' order.
 * @param {Uint8Array[]} contributions
 * @param {number} count the entry's id count
 * @returns {number[][]} each strictly ascending, non-empty
 */
export function decodePositions(contributions, count) {
  const positions = new Array(count);
  let filled = 0;
  try {
    for (const { nibbles, postings } of piecesOf(contributions)) {
      if (filled + postings > count) throw new FormatError("A phrase block holds more postings than its entry's ids.");
      const reader = new NibbleReader(nibbles);
      for (let p = 0; p < postings; ++p) {
        const length = nibble(reader) + 1;
        if (length > MAX_POSTINGS_PER_BLOCK) throw new FormatError('A phrase block claims an impossible number of positions for one posting.');
        const list = new Array(length);
        let previous = -1;
        for (let k = 0; k < length; ++k) {
          const value = nibble(reader);
          const position = k === 0 ? value : previous + value + 1;
          if (position > MAX_POSITION) throw new FormatError('A phrase block holds a position past any text.');
          list[k] = previous = position;
        }
        positions[filled++] = list;
      }
    }
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`A phrase block is corrupt: ${error.message}`, { cause: error });
  }
  if (filled !== count) throw new FormatError(`A phrase block holds ${filled} postings for an entry of ${count} ids.`);
  return positions;
}
