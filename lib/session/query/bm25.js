/**
 * <pitch>
 * BM25 (the engine's TextRelevance): a term's relevance weight in a record from its frequency, its document frequency, the record count and the record's
 * length, for a ranked query of the corpus and a ranked log search alike.
 * </pitch>
 * <pledge>
 * `termWeight(frequency, documentFrequency, records, length, averageLength)` is TextRelevance.TermWeight to the last bit the conformance vectors check;
 * `BM25_K1` and `BM25_B` are TextRelevance's K1 and B. Pure: no reads, no state.
 * </pledge>
 * <plan>
 * It imports nothing (2026-11-20), so any module may read it without an import cycle: the in-browser engine's weighing (src/store/engine.js
 * `tableRelevance`) reaches it through src/session/logsearch.js, below the query evaluator that src/session/query/ranking.js imports.
 * </plan>
 */

/** TextRelevance.K1: BM25's term-frequency saturation. */
export const BM25_K1 = 1.2;
/** TextRelevance.B: BM25's length normalization. */
export const BM25_B = 0.75;

/**
 * TextRelevance.TermWeight, BM25: the weight of a term occurring `frequency` times in a record `length` tokens long, held by `documentFrequency` of
 * `records` records, in a field averaging `averageLength`: idf × tf × (K1 + 1) / (tf + K1 × (1 − B + B × dl / avgdl)), idf = ln(1 + (N − df + 0.5) /
 * (df + 0.5)) with N at least df. A length or mean that is not positive weighs as average (ratio 1), and the lengths default to that. Zero when tf,
 * df or N is not positive.
 */
export function termWeight(frequency, documentFrequency, records, length = 1, averageLength = 1) {
  if (!(frequency > 0) || !(documentFrequency > 0) || !(records > 0)) return 0;
  const idf = Math.log(1 + (Math.max(records, documentFrequency) - documentFrequency + 0.5) / (documentFrequency + 0.5));
  const ratio = length > 0 && averageLength > 0 ? length / averageLength : 1;
  return idf * frequency * (BM25_K1 + 1) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * ratio));
}
