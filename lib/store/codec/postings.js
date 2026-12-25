// Posting SEGMENTS (AtomicFileDatabase/AtomicFileDatabase/PostingSegments.cs): a term's hit list is stored under one key per 32,768-id BUCKET of the ids it
// holds — `term + NUL + SortableCompactNumber(id >> 15)` — so no single entry grows with the corpus. A read reassembles a term by scanning its
// contiguous segment range [term + NUL, term + U+0001) and concatenating the runs; the seam where one bucket's last id meets the next bucket's
// first coalesces back into one run.
// Buckets are arithmetic, never stored state. A term never contains NUL (StripForS3 and the numeric encodings guarantee it).
// No Node imports: this module runs unchanged in the browser.

import { encode as encodeCompact, tryDecode as tryDecodeCompact } from '../compactnumber.js';
import { countRuns } from './indexset.js';

/** The separator between a term and its bucket (PostingSegments.Separator). */
export const SEPARATOR = '\u0000';
/** How far an id is shifted to give its bucket (PostingSegments.BucketShift): 32,768 ids per bucket. */
export const BUCKET_SHIFT = 15;
/** The suffix of every bucket-zero key, which a page with only bucket-zero keys elides: NUL + SortableCompactNumber(0). */
export const ZERO_BUCKET_SUFFIX = SEPARATOR + encodeCompact(0);

/** The bucket an id falls in. */
export function bucketOf(id) {
  return typeof id === 'number' ? Math.floor(id / 2 ** BUCKET_SHIFT) : Number(BigInt(id) >> BigInt(BUCKET_SHIFT));
}

/** The stored key of `term`'s segment holding `id` (PostingSegments.Key). */
export function segmentKey(term, id) { return keyForBucket(term, bucketOf(id)); }

/** The stored key of `term`'s segment for `bucket` (PostingSegments.KeyForBucket). */
export function keyForBucket(term, bucket) { return term + SEPARATOR + encodeCompact(bucket); }

/** The inclusive low bound of `term`'s segment range (PostingSegments.LowBound). */
export function lowBound(term) { return term + SEPARATOR; }

/** The exclusive high bound of `term`'s segment range (PostingSegments.HighBound). */
export function highBound(term) { return `${term}\u0001`; }

export function isZeroBucketKey(key) { return key.endsWith(ZERO_BUCKET_SUFFIX); }

/**
 * Splits a segment key into its term and bucket (PostingSegments.TryParse): forwards from the key's only NUL; nothing may follow the bucket.
 * @returns {{ term: string, bucket: number|string } | null}
 */
export function parseSegmentKey(key) {
  const separator = key.indexOf(SEPARATOR);
  if (separator < 1) return null;
  const found = tryDecodeCompact(key, separator + 1);
  if (!found || found.consumed !== key.length - separator - 1) return null;
  return { term: key.slice(0, separator), bucket: found.value };
}

/**
 * Reassembles one term from its segments' run lists, IN BUCKET ORDER (the order the keys sort in), into one canonical run list: runs that touch
 * across a bucket seam coalesce. Ids follow the long rule.
 * @param {Iterable<Array<[number|string, number|string]>>} segmentRuns
 * @returns {Array<[number|string, number|string]>}
 */
export function mergeSegmentRuns(segmentRuns) {
  const out = [];
  for (const runs of segmentRuns) {
    for (const run of runs) {
      const last = out[out.length - 1];
      if (last && adjacent(last[1], run[0])) last[1] = run[1];
      else out.push([run[0], run[1]]);
    }
  }
  return out;
}

function adjacent(end, start) {
  if (typeof end === 'number' && typeof start === 'number') return start === end + 1;
  return BigInt(start) === BigInt(end) + 1n;
}

/** How many ids a reassembled term holds. */
export function countSegmentRuns(segmentRuns) { return countRuns(mergeSegmentRuns(segmentRuns)); }
