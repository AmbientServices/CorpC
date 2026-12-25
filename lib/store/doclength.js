// DOCUMENT LENGTHS (the engine's DocumentLength): a record's length in a positioned field, bucketed, stored as a `~dl` term whose value is the field's
// encoded portion, the separator and the bucket. BM25 divides a term's frequency by it (session.js fieldLengths for the corpus, tables.js for a table).
// Pitch: one place for the bucket rules both readers need. Pledge: as DocumentLength.Bucket and LowerBound, exactly. Plan: pure arithmetic.

/** DocumentLength.PropertyPath: the property a record's length in each positioned field is stored under, one term per record per field. */
export const DOCUMENT_LENGTH_PROPERTY_PATH = '~dl';
/** DocumentLength.Separator: between the field's encoded portion and the bucket in a length term's value. */
export const DOCUMENT_LENGTH_SEPARATOR = '\u0002';

/** DocumentLength.Bucket: the length itself below 16, else 16 + 8 per doubling past 16 + the next three bits. */
export function lengthBucket(length) {
  if (!(length >= 16)) return Math.max(0, Math.trunc(length) || 0);
  const log = 31 - Math.clz32(length);   // at least 4
  const sub = (length >>> (log - 3)) & 7;
  return 16 + (log - 4) * 8 + sub;
}

/** DocumentLength.LowerBound: the smallest length in `bucket`, the length a bucket stands for. */
export function lengthLowerBound(bucket) {
  if (bucket < 16) return Math.max(0, bucket);
  const log = Math.trunc((bucket - 16) / 8) + 4;
  const sub = (bucket - 16) % 8;
  return (8 + sub) * 2 ** (log - 3);
}

/** DocumentLength.MaxBucket: that of int.MaxValue (231). */
export const MAX_LENGTH_BUCKET = lengthBucket(0x7fffffff);
