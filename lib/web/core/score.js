/**
 * <pitch>
 * How the hit list writes a hit's score (CTRL+R). Ranking is data access (src/session/query/ranking.js); writing a score down is the display's.
 * </pitch>
 * <pledge>
 * `formatScore(score, byRelevance)`: relevance to two decimals; a coordination level as the number it is, at most two decimals and none when whole;
 * anything that is not a finite number writes as 0 (QueryEvaluator's RankedHits.Format).
 * </pledge>
 */

/**
 * A score as the hit list shows it (QueryEvaluator's RankedHits.Format): relevance to two decimals, a coordination level as the number it is (at most two
 * decimals, none when whole).
 * @param {number} score
 * @param {boolean} byRelevance
 */
export function formatScore(score, byRelevance) {
  const value = Number.isFinite(score) ? score : 0;
  return byRelevance ? value.toFixed(2) : String(Math.round(value * 100) / 100);
}
