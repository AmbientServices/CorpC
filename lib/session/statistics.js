/**
 * <pitch>
 * One statistic of a store's time series over a range, a value per step: what the Statistics panel graphs, answered as the engine answers the model's
 * Statistics view (ExplorerSession.ReadStatisticAsync, which asks TimeSeries.QueryAsync for every source in one series under the statistic's
 * preferred view), from the series' raw samples.
 * </pitch>
 * <pledge>
 * `readStatistic(store, series, statisticName, from, to, maxPoints, { signal, now })` (times as `Date`s or epoch milliseconds) returns `{ series, statistic,
 * fromUtc, toUtc, stepSeconds, view, points }` or null when the series declares no such statistic. The range and step are the engine's
 * (StatisticQueryPlan.Of): the step is the largest of the sample period and the range over the point cap (at most 4,000), rounded up to a whole number
 * of sample periods and grown until the floored start and ceiled end hold no more points than the cap; `points` holds one `{ time, value, final }` a step
 * (the step's start as epoch milliseconds, the value a StatisticValue: `{ kind: 'number', mantissa: bigint, scale }`, `missing`, `+inf`, `-inf` or `nan`,
 * and whether nothing can change it: every hour its step touches is final, store/timeseries.js finalHours, judged at `now`, `Date.now()` by default).
 * The value is the statistic's PREFERRED view of its profile (AmbientServices' AggregationProfiles; the profile stored, or its type's default): read
 * across sources first (every preferred view but Total's, at raw steps) or over time first, with the engine's arithmetic exactly (StatisticSummaryBuilder,
 * StatisticFold): sums exact and rounded once to the precision's wide digits (2D + 3), an average rounded once to D digits, half away from zero; min,
 * max and most recent keep the digits of what they chose; of values at one time the most recent is the larger, except across sources at one slot,
 * where it is the greatest source's (in key order). Its answers are the model's: `--dump-statistics` over the `statistics` store
 * (test/unit/store.statistics.test.js), its final flags included.
 * (2026-11-19) STORED VIEWS, read and never written: `readStatisticViews(tables)` lists the store's `ExplorerViews` records that read as views, by name;
 * `parseStatisticView(record)` reads one as the model's StatisticViews.Parse does, and `resolveStatisticView(view, timeSeries, now)` gives its range at
 * `now` and each line's statistic (or that it is missing), units, axis and colour as StatisticViews.Resolve does (PALETTE is the model's, in order);
 * held to the model's `--dump-statistics` `views`.
 * </pledge>
 * <plan>
 * The engine reads a settled hour from the aggregates or summaries its compaction derived, which give what the samples give; this reads the samples,
 * which are always kept beside them (DESIGN.TimeSeries.md, section 1, "written beside raw samples that are kept"), so one path answers every hour.
 * Times are BigInt ticks (an epoch time in ticks passes 2^53). Held: one chunk's per-slot builders per group (across sources first) or one step's builder
 * per source (over time first), the open steps' folds, and the points.
 * </plan>
 */

import { finalHours, sampleChunks } from '../store/timeseries.js';
import { throwIfAborted } from '../store/files.js';

/** The most points a series may hold (StatisticQuerySet.MaxSamplesPerSeries). */
export const MAX_SAMPLES_PER_SERIES = 4000;

const TICKS_PER_MS = 10000n;
const TICKS_PER_SECOND = 10000000n;
const MIN_SCALE = -512;
const MAX_SCALE = 511;
const MAX_STEP_PASSES = 64;
const MISSING = Object.freeze({ kind: 'missing' });
const NAN = Object.freeze({ kind: 'nan' });
const ZERO = Object.freeze({ kind: 'number', mantissa: 0n, scale: 0 });

/**
 * Each profile's preferred view (AmbientServices.AggregationProfiles.Describe(profile).Preferred, read from the assembly the engine uses): the
 * aggregation over time, the one across sources, and the order (`either` reads across sources first at raw steps, as the engine does).
 */
export const PREFERRED_VIEWS = Object.freeze({
  count: Object.freeze({ temporal: 'sum', spatial: 'sum', order: 'either' }),
  total: Object.freeze({ temporal: 'mostRecent', spatial: 'sum', order: 'overTimeFirst' }),
  level: Object.freeze({ temporal: 'average', spatial: 'sum', order: 'acrossSystemsFirst' }),
  mean: Object.freeze({ temporal: 'average', spatial: 'average', order: 'acrossSystemsFirst' }),
  peak: Object.freeze({ temporal: 'max', spatial: 'max', order: 'either' }),
  floor: Object.freeze({ temporal: 'min', spatial: 'min', order: 'either' }),
  latest: Object.freeze({ temporal: 'mostRecent', spatial: 'mostRecent', order: 'either' }),
});

/** A type's default profile (AggregationProfiles.DefaultFor). */
const DEFAULT_PROFILES = Object.freeze({ raw: 'mean', cumulative: 'count', min: 'floor', max: 'peak' });

const digitsOf = (precision) => (precision === 'high' ? 6 : 3);
const wideDigitsOf = (precision) => 2 * digitsOf(precision) + 3;
const pow10 = (n) => 10n ** BigInt(n);
const abs = (v) => (v < 0n ? -v : v);
const decimalDigits = (v) => v.toString().length;   // of a positive integer
const floorDiv = (value, divisor) => { const q = value / divisor; return (value % divisor !== 0n && (value < 0n) !== (divisor < 0n)) ? q - 1n : q; };
const ceilDiv = (value, divisor) => -floorDiv(-value, divisor);
const roundUp = (value, multiple) => ceilDiv(value, multiple) * multiple;

/** (numerator ÷ denominator) × 10^scale, negated when `negative`, rounded once to `digits` (StatisticSummaryBuilder.RoundQuotient). */
export function roundQuotient(numerator, denominator, scale, negative, digits) {
  const shift = Math.max(0, digits + 1 + decimalDigits(denominator) - decimalDigits(numerator));
  const scaled = numerator * pow10(shift);
  const quotient = scaled / denominator;
  const remainder = scaled % denominator;
  let scaleOut = scale - shift;
  const drop = decimalDigits(quotient) - digits;
  const unit = pow10(drop);
  let kept = quotient / unit;
  const below = quotient % unit;
  if (2n * (below * denominator + remainder) >= unit * denominator) ++kept;
  scaleOut += drop;
  if (kept === pow10(digits)) { kept /= 10n; ++scaleOut; }
  if (scaleOut > MAX_SCALE) return { kind: negative ? '-inf' : '+inf' };
  if (scaleOut < MIN_SCALE) return ZERO;
  return { kind: 'number', mantissa: negative ? -kept : kept, scale: scaleOut };
}

/** `value` canonical at `digits` significant digits, rounded half away from zero (StatisticValue.ToDigits / FromParts). */
export function toDigits(value, digits) {
  if (value.kind !== 'number') return value;
  const mantissa = BigInt(value.mantissa);
  if (mantissa === 0n) return ZERO;
  const magnitude = abs(mantissa);
  const low = pow10(digits - 1);
  if (magnitude >= low && magnitude < low * 10n) return mantissa === value.mantissa ? value : { kind: 'number', mantissa, scale: value.scale };
  const rounded = roundQuotient(magnitude, 1n, value.scale, mantissa < 0n, digits);
  if (rounded.kind !== 'number' || rounded.scale < MIN_SCALE || rounded.scale > MAX_SCALE) throw new RangeError(`A statistic's scale must lie in [${MIN_SCALE}, ${MAX_SCALE}].`);
  return rounded;
}

/** Orders two canonical values of one precision: −∞, the numbers, +∞ (StatisticValue.CompareOrdered; NaN and missing handled by the caller). */
function compareOrdered(a, b) {
  const rank = (v) => (v.kind === '-inf' ? -1 : v.kind === '+inf' ? 1 : 0);
  const rankA = rank(a), rankB = rank(b);
  if (rankA !== rankB || rankA !== 0) return Math.sign(rankA - rankB);
  const signA = a.mantissa > 0n ? 1 : a.mantissa < 0n ? -1 : 0;
  const signB = b.mantissa > 0n ? 1 : b.mantissa < 0n ? -1 : 0;
  if (signA !== signB || signA === 0) return Math.sign(signA - signB);
  const magnitude = a.scale !== b.scale ? Math.sign(a.scale - b.scale) : (abs(a.mantissa) > abs(b.mantissa) ? 1 : abs(a.mantissa) < abs(b.mantissa) ? -1 : 0);
  return signA * magnitude;
}

/** Of two values taken at one time: CompareOrdered, with NaN above +∞. */
function tieOrder(a, b) {
  const aNaN = a.kind === 'nan', bNaN = b.kind === 'nan';
  return aNaN || bNaN ? Number(aNaN) - Number(bNaN) : compareOrdered(a, b);
}

/** A decoded sample (codec/samples.js: a Number mantissa) as this module's value (a BigInt mantissa). */
const fromSample = (sample) => (sample.kind === 'number' ? { kind: 'number', mantissa: BigInt(sample.mantissa), scale: sample.scale } : sample);

/** An exact decimal sum (StatisticSummaryBuilder.ExactSum): an integer at the smallest scale of its terms. */
class ExactSum {
  constructor() { this.any = false; this.scale = 0; this.sum = 0n; }

  add(mantissa, scale) {
    if (mantissa === 0n) return;
    if (!this.any) { this.sum = mantissa; this.scale = scale; this.any = true; return; }
    if (scale < this.scale) { this.sum *= pow10(this.scale - scale); this.scale = scale; }
    this.sum += mantissa * pow10(scale - this.scale);
  }

  round(digits) { return !this.any || this.sum === 0n ? ZERO : roundQuotient(abs(this.sum), 1n, this.scale, this.sum < 0n, digits); }
}

/** One step's (or one slot's) summary of samples: count, min, max, the exact sum, and the most recent (StatisticSummaryBuilder, less the squares no view reads). */
class SummaryBuilder {
  constructor(precision) { this.precision = precision; this.reset(); }

  reset() {
    this.count = 0; this.ordered = false; this.min = this.max = this.last = MISSING; this.lastOffset = 0n;
    this.nanSample = this.sumPositiveInfinity = this.sumNegativeInfinity = false; this.sum = new ExactSum();
  }

  add(sample, offset) {
    if (sample.kind === 'missing') return;
    const value = toDigits(sample, digitsOf(this.precision));
    ++this.count;
    this.offerLast(value, offset);
    if (value.kind === 'nan') { this.nanSample = true; return; }
    if (value.kind === '+inf') this.sumPositiveInfinity = true;
    else if (value.kind === '-inf') this.sumNegativeInfinity = true;
    else this.sum.add(value.mantissa, value.scale);
    this.track(value);
  }

  offerLast(value, offset) {
    if (this.last.kind !== 'missing' && (offset < this.lastOffset || (offset === this.lastOffset && tieOrder(value, this.last) <= 0))) return;
    this.last = value;
    this.lastOffset = offset;
  }

  track(value) {
    if (!this.ordered) { this.min = this.max = value; this.ordered = true; return; }
    if (compareOrdered(value, this.min) < 0) this.min = value;
    if (compareOrdered(value, this.max) > 0) this.max = value;
  }

  toSummary() {
    if (this.count === 0) return { count: 0, min: MISSING, max: MISSING, sum: MISSING, last: MISSING, lastOffset: 0n };
    if (this.nanSample) return { count: this.count, min: NAN, max: NAN, sum: NAN, last: this.last, lastOffset: this.lastOffset };
    let sum;
    if (this.sumPositiveInfinity && this.sumNegativeInfinity) sum = NAN;
    else if (this.sumPositiveInfinity) sum = { kind: '+inf' };
    else if (this.sumNegativeInfinity) sum = { kind: '-inf' };
    else sum = this.sum.round(wideDigitsOf(this.precision));
    return { count: this.count, min: this.min, max: this.max, sum, last: this.last, lastOffset: this.lastOffset };
  }
}

/** A summary's value under one aggregation (StatisticQueryAccumulator.Extract): a sum at its wide digits, the rest at the precision's. */
function extract(summary, type, precision) {
  if (summary.count === 0) return MISSING;
  switch (type) {
    case 'sum': return summary.sum;
    case 'average':
      if (summary.sum.kind !== 'number') return summary.sum;
      if (summary.sum.mantissa === 0n) return ZERO;
      return roundQuotient(abs(summary.sum.mantissa), BigInt(summary.count), summary.sum.scale, summary.sum.mantissa < 0n, digitsOf(precision));
    case 'min': return summary.min;
    case 'max': return summary.max;
    case 'mostRecent': return summary.last;
    default: throw new Error(`a view names the aggregation ${type}, which is not one aggregation`);
  }
}

/** The second stage of a view: one aggregation of values already aggregated, exact (StatisticFold). */
class Fold {
  constructor(type, precision, wideInputs) {
    this.type = type; this.precision = precision; this.inputDigits = wideInputs ? wideDigitsOf(precision) : digitsOf(precision);
    this.count = 0; this.nan = this.positiveInfinity = this.negativeInfinity = false; this.sum = new ExactSum(); this.chosen = MISSING; this.chosenOffset = 0n;
  }

  add(value, offset) {
    if (value.kind === 'missing') return;
    value = toDigits(value, this.inputDigits);
    ++this.count;
    if (value.kind === 'nan') this.nan = true;
    else if (value.kind === '+inf') this.positiveInfinity = true;
    else if (value.kind === '-inf') this.negativeInfinity = true;
    else if (this.type === 'sum' || this.type === 'average') this.sum.add(value.mantissa, value.scale);
    switch (this.type) {
      case 'min': if (value.kind !== 'nan' && (this.chosen.kind === 'missing' || compareOrdered(value, this.chosen) < 0)) this.chosen = value; break;
      case 'max': if (value.kind !== 'nan' && (this.chosen.kind === 'missing' || compareOrdered(value, this.chosen) > 0)) this.chosen = value; break;
      case 'mostRecent':
        if (this.chosen.kind === 'missing' || offset > this.chosenOffset || (offset === this.chosenOffset && tieOrder(value, this.chosen) > 0)) { this.chosen = value; this.chosenOffset = offset; }
        break;
      default: break;
    }
  }

  result() {
    if (this.count === 0) return MISSING;
    switch (this.type) {
      case 'sum':
      case 'average': {
        if (this.nan || (this.positiveInfinity && this.negativeInfinity)) return NAN;
        if (this.positiveInfinity) return { kind: '+inf' };
        if (this.negativeInfinity) return { kind: '-inf' };
        const sum = this.sum.round(wideDigitsOf(this.precision));
        if (this.type === 'sum' || sum.mantissa === 0n) return sum;
        return roundQuotient(abs(sum.mantissa), BigInt(this.count), sum.scale, sum.mantissa < 0n, digitsOf(this.precision));
      }
      case 'min':
      case 'max': return this.nan ? NAN : this.chosen;
      case 'mostRecent': return this.chosen;
      default: throw new Error(`a view names the aggregation ${this.type}, which is not one aggregation`);
    }
  }
}

/** The plan (StatisticQueryPlan.Of): the step in slots, the first slot and the slot after the last, for every source in one series. */
export function plan(series, fromTicks, toTicks, maxPoints) {
  if (toTicks <= fromTicks) throw new RangeError('A range must end after it starts.');
  const cap = BigInt(Math.min(Math.max(1, maxPoints), MAX_SAMPLES_PER_SERIES));
  const period = BigInt(series.samplePeriod) * TICKS_PER_SECOND;
  const points = (candidate) => ceilDiv(toTicks, candidate) - floorDiv(fromTicks, candidate);
  let step = roundUp([period, ceilDiv(toTicks - fromTicks, cap)].reduce((a, b) => (a > b ? a : b)), period);
  for (let pass = 0; points(step) > cap; ++pass) {
    if (pass >= MAX_STEP_PASSES) throw new Error(`the step did not settle under the point cap of ${cap}`);
    const grow = step / cap > period ? step / cap : period;
    step = roundUp(step + grow, period);
  }
  const stepSlots = step / period;
  return { period, stepSlots, firstSlot: floorDiv(fromTicks, step) * stepSlots, endSlot: ceilDiv(toTicks, step) * stepSlots };
}

const toTicks = (time) => BigInt(Math.round(time instanceof Date ? time.getTime() : Number(time))) * TICKS_PER_MS;
const timeOf = (slot, period) => Number((slot * period) / TICKS_PER_MS);

/**
 * The statistic over the range (see the Pledge).
 * @param {import('../store/layers.js').Store} store
 * @param {object} series   a listTimeSeries entry
 * @param {string} statisticName
 * @param {Date|number} from
 * @param {Date|number} to
 * @param {number} maxPoints
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function readStatistic(store, series, statisticName, from, to, maxPoints, options = {}) {
  const statistic = series.statistics.find((s) => s.name === statisticName);
  if (!statistic) return null;
  const profile = PREFERRED_VIEWS[statistic.profile] ? statistic.profile : DEFAULT_PROFILES[statistic.type] ?? 'mean';
  const view = PREFERRED_VIEWS[profile];
  const precision = statistic.precision;
  const { period, stepSlots, firstSlot, endSlot } = plan(series, toTicks(from), toTicks(to), maxPoints);
  const pointCount = Number((endSlot - firstSlot) / stepSlots);
  const stepOf = (slot) => (slot - firstSlot) / stepSlots;
  const stepStart = (step) => firstSlot + step * stepSlots;
  const values = new Array(pointCount).fill(MISSING);
  const open = new Map();   // step -> Fold, for the one group
  const foldOf = (step, type, wide) => { let fold = open.get(step); if (!fold) open.set(step, fold = new Fold(type, precision, wide)); return fold; };
  const acrossFirst = view.order === 'acrossSystemsFirst' || view.order === 'either';
  const slotsPerChunk = BigInt(series.chunkSpan / series.samplePeriod);
  const chunkStartOf = (slot) => slot - (((slot % slotsPerChunk) + slotsPerChunk) % slotsPerChunk);
  // ACROSS SOURCES FIRST: a chunk's slots folded across its sources, then each slot offered to its step over time
  let chunkStart = null;
  let slots = [];
  let lasts = [];
  const finishChunk = () => {
    if (chunkStart === null) return;
    for (let offset = 0; offset < slots.length; ++offset) {
      if (slots[offset].count === 0) continue;
      const summary = { ...slots[offset].toSummary(), last: lasts[offset], lastOffset: 0n };
      const slot = chunkStart + BigInt(offset);
      const step = stepOf(slot);
      foldOf(step, view.temporal, view.spatial === 'sum').add(extract(summary, view.spatial, precision), slot - stepStart(step));
    }
    chunkStart = null;
    slots = [];
    lasts = [];
  };
  // OVER TIME FIRST: per source, its step's samples folded over time, then offered to the step across sources at the time its last was taken
  const sources = new Map();   // source -> { step, builder }
  const finishSource = (held) => {
    if (held.builder.count === 0) return;
    const summary = held.builder.toSummary();
    held.builder.reset();
    foldOf(held.step, view.spatial, view.temporal === 'sum').add(extract(summary, view.temporal, precision), summary.lastOffset);
  };
  for await (const chunk of sampleChunks(store, series, statistic.id, chunkStartOf(firstSlot), chunkStartOf(endSlot - 1n) + 1n, options)) {
    throwIfAborted(options.signal);
    const samples = chunk.samples;
    if (acrossFirst) {
      if (chunk.chunkStart !== chunkStart) { finishChunk(); chunkStart = chunk.chunkStart; }
      while (slots.length < samples.length) { slots.push(new SummaryBuilder(precision)); lasts.push(MISSING); }
      for (let offset = 0; offset < samples.length; ++offset) {
        const slot = chunk.chunkStart + BigInt(offset);
        if (slot < firstSlot || slot >= endSlot || samples[offset].kind === 'missing') continue;
        const value = fromSample(samples[offset]);
        slots[offset].add(value, 0n);
        lasts[offset] = toDigits(value, digitsOf(precision));   // the sources come in ascending order, so the greatest's stays
      }
    } else {
      for (let offset = 0; offset < samples.length; ++offset) {
        const slot = chunk.chunkStart + BigInt(offset);
        if (slot < firstSlot || slot >= endSlot || samples[offset].kind === 'missing') continue;
        const step = stepOf(slot);
        let held = sources.get(chunk.source);
        if (!held) sources.set(chunk.source, held = { step, builder: new SummaryBuilder(precision) });
        else if (held.step !== step) { finishSource(held); held.step = step; }
        held.builder.add(fromSample(samples[offset]), slot - stepStart(step));
      }
    }
  }
  if (acrossFirst) finishChunk();
  else for (const held of sources.values()) finishSource(held);
  for (const [step, fold] of open) values[Number(step)] = fold.result();
  // FINAL as the engine's accumulator says (StatisticQueryAccumulator.Answer): a point is final when every hour its step touches is
  const hourSlots = BigInt(series.rawSpan / series.samplePeriod);
  const floorHour = (slot) => { const q = slot / hourSlots; return slot % hourSlots !== 0n && slot < 0n ? q - 1n : q; };
  const firstHour = floorHour(firstSlot);
  const hours = pointCount > 0 ? Number(floorHour(endSlot - 1n) - firstHour + 1n) : 0;
  const finals = hours > 0 ? await finalHours(store, series, statistic.id, firstHour, hours, options) : [];
  const finalOf = (step) => {
    const first = floorHour(stepStart(step)) - firstHour;
    const last = floorHour(stepStart(step) + stepSlots - 1n) - firstHour;
    let settled = first >= 0n && last < BigInt(hours);
    for (let hour = first; settled && hour <= last; ++hour) settled = finals[Number(hour)];
    return settled;
  };
  return {
    series: series.name,
    statistic,
    fromUtc: timeOf(firstSlot, period),
    toUtc: timeOf(endSlot, period),
    stepSeconds: Number((stepSlots * period) / TICKS_PER_SECOND),
    view: 'preferred',
    points: values.map((value, step) => ({ time: timeOf(stepStart(BigInt(step)), period), value, final: finalOf(BigInt(step)) })),
  };
}

/** A value's text form (StatisticValue.ToString: `123e-2`, `-450`, `missing`, `+inf`, `-inf`, `nan`). */
export function valueText(value) {
  if (value.kind !== 'number') return value.kind;
  return value.scale === 0 ? value.mantissa.toString() : `${value.mantissa}e${value.scale}`;
}

/** A value as a double (StatisticValue.ToDouble), or null for missing. */
export function valueNumber(value) {
  switch (value.kind) {
    case 'number': return value.mantissa === 0n ? 0 : Number(`${value.mantissa}e${value.scale}`);
    case '+inf': return Infinity;
    case '-inf': return -Infinity;
    case 'nan': return NaN;
    default: return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------- the time series routes' forms (2026-11-19)

/** The JSON spelling of a number value (StatisticValue.ToJsonNumber): the mantissa, then `E` and the scale when it is not zero. */
const WIRE_NUMBER = /^(-)?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * A value as the time series routes carry it (WIRE_CONTRACT.md section 8, StatisticValueJsonConverter): null for missing; the strings 'Infinity',
 * '-Infinity' and 'NaN'; a number as its exact JSON spelling, `{mantissa}E{scale}` (a STRING at the engine API, since a JS number loses digits; an
 * HTTP engine keeps the body's own spelling).
 */
export function wireValueOf(value) {
  switch (value.kind) {
    case 'number': return value.scale === 0 ? value.mantissa.toString() : `${value.mantissa}E${value.scale}`;
    case '+inf': return 'Infinity';
    case '-inf': return '-Infinity';
    case 'nan': return 'NaN';
    default: return null;
  }
}

/**
 * The value a route's spelling names, read EXACTLY as StatisticValue.TryParseJsonNumber reads it: every digit the mantissa, the decimal point and the
 * exponent the scale (`1.50` is 150 at −2). A JS number (an engine that parsed the body as numbers) is read from its shortest spelling. Throws a
 * RangeError for anything that is not a value.
 */
export function valueOfWire(wire) {
  if (wire === null || wire === undefined) return MISSING;
  if (wire === 'Infinity') return { kind: '+inf' };
  if (wire === '-Infinity') return { kind: '-inf' };
  if (wire === 'NaN') return NAN;
  const text = typeof wire === 'number' && Number.isFinite(wire) ? String(wire) : wire;
  const match = typeof text === 'string' ? WIRE_NUMBER.exec(text) : null;
  if (!match) throw new RangeError(`'${String(wire)}' is not a statistic value as the routes spell one`);
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const mantissa = BigInt(`${sign ?? ''}${whole}${fraction}`);
  return mantissa === 0n ? ZERO : { kind: 'number', mantissa, scale: Number(exponent) - fraction.length };
}

/** Whole seconds as an ISO 8601 duration, as the engine spells one (ImmutableTypeDeclaration.Canonical: `P30D`, `P1DT12H`, `PT15S`, `PT0S`). */
export function isoDuration(seconds) {
  const days = Math.floor(seconds / 86400), hours = Math.floor((seconds % 86400) / 3600), minutes = Math.floor((seconds % 3600) / 60), rest = seconds % 60;
  const time = `${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${rest ? `${rest}S` : ''}`;
  const text = `P${days ? `${days}D` : ''}${time ? `T${time}` : ''}`;
  return text === 'P' ? 'PT0S' : text;
}

/** A statistic's view as the routes name it (`{ name, temporal, spatial, order }`): its profile's preferred one, the only one this reader reads. */
export function preferredViewOf(statistic) {
  // AS readStatistic CHOOSES IT: the profile stored, else its type's default
  const profile = PREFERRED_VIEWS[statistic.profile] ? statistic.profile : DEFAULT_PROFILES[statistic.type] ?? 'mean';
  return { name: 'preferred', ...PREFERRED_VIEWS[profile] };
}

// ---------------------------------------------------------------------------------------------------------------- stored views (2026-11-19)

/** The table the model keeps its saved statistic views in (StatisticViews.TableName). */
export const VIEWS_TABLE = 'ExplorerViews';
/** The most views read from a store: views are a handful, and a list past this is not one a screen shows (the model's bound). */
export const MAX_VIEWS = 10_000;
/** The colours given in line order to the lines naming none (StatisticViews.Palette, in its order). */
export const PALETTE = Object.freeze(['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#4b5563']);
/** The most units groups a view's lines form: one an axis (StatisticViews.MaxUnitsGroups). */
export const MAX_UNITS_GROUPS = 2;

const COLOR = /^#[0-9a-f]{6}$/;
const VIEW_DURATION = /^P(?:(\d{1,9})W)?(?:(\d{1,9})D)?(?:T(?:(\d{1,9})H)?(?:(\d{1,9})M)?(?:(\d{1,9})S)?)?$/;

/** An ISO 8601 duration of weeks, days, hours, minutes and whole seconds as seconds, or null (StatisticViews.Duration). */
export function viewDurationSeconds(text) {
  if (typeof text !== 'string') return null;
  const m = VIEW_DURATION.exec(text);
  if (!m || text === 'P' || text === 'PT' || text.endsWith('T')) return null;
  const part = (k) => (m[k] === undefined ? 0 : Number(m[k]));
  return part(1) * 7 * 86400 + part(2) * 86400 + part(3) * 3600 + part(4) * 60 + part(5);
}

// A member of a stored record by its name, matched exactly first and then ignoring case (the model's StatisticViews.Parse reads leniently).
function member(record, name) {
  if (Object.hasOwn(record, name)) return record[name];
  const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : record[key];
}

const text = (record, name) => { const value = member(record, name); return typeof value === 'string' ? value : null; };

/**
 * A stored view's record as a view (StatisticViews.Parse): `{ name, title, description, range: { lastSeconds } | { from, to }, lines: [{ series,
 * statistic, kind, color }] }`, or null for a record with no name or no readable range. Unknown members are ignored, an unknown kind is a line, a
 * malformed colour is none.
 */
export function parseStatisticView(record) {
  if (!record || typeof record !== 'object') return null;
  const name = text(record, 'name');
  if (!name) return null;
  let range = null;
  const last = text(record, 'last');
  if (last !== null) {
    const seconds = viewDurationSeconds(last);
    range = seconds !== null && seconds > 0 ? { lastSeconds: seconds } : null;
  } else {
    const from = Date.parse(text(record, 'fromUtc') ?? ''), to = Date.parse(text(record, 'toUtc') ?? '');
    if (Number.isFinite(from) && Number.isFinite(to)) range = { from, to };
  }
  if (!range) return null;
  const lines = [];
  const stored = member(record, 'lines');
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (!entry || typeof entry !== 'object') continue;
    const series = text(entry, 'series'), statistic = text(entry, 'statistic');
    if (series === null || statistic === null) continue;
    const color = text(entry, 'color');
    lines.push({ series, statistic, kind: text(entry, 'kind') === 'bars' ? 'bars' : 'line', color: color !== null && COLOR.test(color) ? color : null });
  }
  return { name, title: text(record, 'title'), description: text(record, 'description'), range, lines };
}

/**
 * A view resolved against the store's time series at `now` (epoch ms), as StatisticViews.Resolve and ResolveRange give it: `{ from, to, lines }`, a `last`
 * range `(now - last, now)`, each line `{ line, statistic, missing, units, axis, color }`: its statistic (null when the store holds no such series or
 * statistic), its units ('' when none or missing), its axis (the first units group in line order 0, the second 1, a later one 1 too; -1 when missing),
 * and its colour (the one stored, else the palette's next in line order among the lines naming none).
 */
export function resolveStatisticView(view, timeSeries, now) {
  const from = view.range.lastSeconds !== undefined ? now - view.range.lastSeconds * 1000 : view.range.from;
  const to = view.range.lastSeconds !== undefined ? now : view.range.to;
  const groups = [];
  let nextColor = 0;
  const lines = view.lines.map((line) => {
    const statistic = timeSeries.find((s) => s.name === line.series)?.statistics.find((s) => s.name === line.statistic) ?? null;
    const color = line.color ?? PALETTE[nextColor++ % PALETTE.length];
    if (!statistic) return { line, statistic: null, missing: true, units: '', axis: -1, color };
    const units = (statistic.units ?? '').trim();
    let group = groups.indexOf(units);
    if (group < 0) { groups.push(units); group = groups.length - 1; }
    return { line, statistic, missing: false, units, axis: Math.min(group, MAX_UNITS_GROUPS - 1), color };
  });
  return { from, to, lines };
}

/** Ordinal order of two strings by UTF-16 code units (the model's string.CompareOrdinal). */
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The store's saved views by name (the model's GetStatisticViewsAsync): every record of `tables`' `ExplorerViews` table that reads as a view (none when
 * the store has no such table), at most MAX_VIEWS.
 * @param {object|null} tables  store/tables.js StoreTables
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function readStatisticViews(tables, options = {}) {
  const table = tables?.table(VIEWS_TABLE) ?? null;
  if (!table) return [];
  const views = [];
  let read = 0;
  for await (const { record } of table.records({ signal: options.signal })) {
    throwIfAborted(options.signal);
    const view = parseStatisticView(record);
    if (view) views.push(view);
    if (++read >= MAX_VIEWS) break;
  }
  return views.sort((a, b) => ordinal(a.name, b.name));
}
