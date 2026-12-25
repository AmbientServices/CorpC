/**
 * <pitch>
 * The Statistics panel's zoom and move (2026-11-23; the model's `LogTimeRange.Zoomed` and `Slid`): what range "+", "-", "←", "→" and the wheel over the
 * chart turn the range on show into, as plain arithmetic the panel and its tests share.
 * </pitch>
 * <pledge>
 * A range is `{ back }` (a length in milliseconds measured back from now: a preset, or a zoom of one) or `{ from, to }` (UTC milliseconds; `to` null for
 * an open end, read as now). `zoomed(range, factor, now)` is the range `factor` times as long, rounded to whole minutes and held between
 * `MIN_ZOOM_MS` and `MAX_ZOOM_MS`: a `{ back }` stays one, still ending now; a pair keeps its middle. `slid(range, fraction, now)` moves it by `fraction`
 * of its length (negative is earlier): a `{ back }` moved earlier becomes a pair, and a pair moved to now, or within a tenth of its length of it, becomes
 * the `{ back }` of its length again. `backLabel(ms)` names a `{ back }` as the model's label does ("past hour", "past 8 minutes", "past 2 days").
 * (2026-12-01) `samplesWindowOf(extent)` is the window the panel opens on over samples spanning `extent`: their last hour, or all of them.
 * </pledge>
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The shortest range a zoom narrows to: a minute (the model's `LogTimeRange.MinimumZoomSpan`). */
export const MIN_ZOOM_MS = MINUTE;
/** The longest range a zoom widens to: 3,660 days (the model's `LogTimeRange.MaximumZoomSpan`). */
export const MAX_ZOOM_MS = 3660 * DAY;

/** The range as the window a chart shows at `now`: a `{ back }` ends now, an open end is now. */
function windowOf(range, now) {
  if (range.back !== undefined && range.back !== null) return { from: now - range.back, to: now };
  const to = range.to ?? now;
  return { from: range.from ?? to - HOUR, to };
}

/** A length in whole minutes, within the zoom's bounds. */
function clampSpan(ms) {
  const minutes = Math.round(ms / MINUTE) * MINUTE;
  return Math.min(MAX_ZOOM_MS, Math.max(MIN_ZOOM_MS, minutes));
}

/** @param {{back?: number|null, from?: number|null, to?: number|null}} range @param {number} factor @param {number} now */
export function zoomed(range, factor, now) {
  if (!(factor > 0)) throw new RangeError('a zoom factor is positive');
  const { from, to } = windowOf(range, now);
  const span = clampSpan(Math.min((to - from) * factor, MAX_ZOOM_MS));
  if (range.back !== undefined && range.back !== null) return { back: span };
  const middle = from + (to - from) / 2;
  return { from: middle - span / 2, to: middle - span / 2 + span };
}

/** @param {{back?: number|null, from?: number|null, to?: number|null}} range @param {number} fraction @param {number} now */
export function slid(range, fraction, now) {
  const { from, to } = windowOf(range, now);
  const span = to - from;
  const by = span * fraction;
  if (to + by >= now - span / 10) return { back: span };   // within a tenth of its length of now: the clock moved on while the reader looked
  return { from: from + by, to: to + by };
}

/** How much of the samples the panel opens on, back from the latest (the model's `StatisticsView.SamplesSpan`, 2026-12-01): all of them when they span less. */
export const SAMPLES_SPAN_MS = HOUR;

/**
 * The window over samples spanning `extent` (`{ from, to }`, epoch milliseconds), as the model's `StatisticsView.SamplesWindow`: its last
 * `SAMPLES_SPAN_MS`, or all of it when it spans that or less, and whether that is all of it.
 * @param {{ from: number, to: number }} extent @returns {{ from: number, to: number, whole: boolean }}
 */
export function samplesWindowOf(extent) {
  return extent.to - extent.from > SAMPLES_SPAN_MS ? { from: extent.to - SAMPLES_SPAN_MS, to: extent.to, whole: false } : { from: extent.from, to: extent.to, whole: true };
}

/** How a `{ back }` reads, as the model's `LogTimeRange.Label`: whole days, else whole hours, else minutes. @param {number} ms */
export function backLabel(ms) {
  const plural = (unit, count) => (count === 1 ? `past ${unit}` : `past ${count} ${unit}s`);
  if (ms >= DAY && ms % DAY === 0) return plural('day', ms / DAY);
  if (ms >= HOUR && ms % HOUR === 0) return plural('hour', ms / HOUR);
  return plural('minute', Math.trunc(ms / MINUTE));
}
