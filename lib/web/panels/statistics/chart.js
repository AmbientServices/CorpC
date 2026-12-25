/**
 * <pitch>
 * A statistic drawn as SVG, in the page (the Statistics panel's chart) and as a file a viewer opens (its "download SVG"): the browser's counterpart of
 * the model's StatisticChartArt and StatisticSvg.
 * </pitch>
 * <pledge>
 * `drawChart(doc, reading, { width, height, style, title })` returns an `<svg>` element `width` × `height` px: value gridlines with labels (five, from zero
 * unless a value is negative, up to the highest value), six time ticks with UTC labels, and the reading's points as a LINE (broken at every empty step,
 * solid where final and dashed where provisional, a dot a point when the points are few) or as BARS (one a step, from the axis' floor, a provisional one
 * fainter); every point's tooltip names its time and value, and says so when it is provisional. With `title`,
 * the series and statistic head the picture, with the range and `describe(reading)` under them, as the model's file does. A reading with no value draws
 * the axes and says so. Every text from the store reaches the SVG as a text node, never as markup. `describe(reading)` is the model's one-line summary:
 * the last value with units, low, high, mean, the step, the view, and how many steps are empty and how many provisional. `label(value)` is three
 * significant digits, SI-scaled. (2026-11-19) `drawViewChart(doc, resolved, readings, options)` draws a saved view (the model's StatisticSvg.RenderView):
 * an axis a units group, bars under lines, each line in its colour; `legendText` is the model's legend line.
 * </pledge>
 * <plan>
 * Colours are presentation attributes, so a downloaded file draws alike anywhere; the panel's stylesheet overrides them in the page (its theme).
 * One pass over the points for the range and the line's runs; the elements are made with createElementNS. Nothing is retained between draws.
 * </plan>
 */

import { valueNumber } from '../../../session/statistics.js';

const SVG = 'http://www.w3.org/2000/svg';
const SI = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n']];

/** A value as three significant digits, SI-scaled, exact for a small whole number (the model's StatisticChartArt.Label). */
export function label(value) {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1000) return String(value);
  const magnitude = Math.abs(value);
  const [unit, suffix] = SI.find(([u]) => magnitude >= u) ?? SI[SI.length - 1];
  return `${Number((value / unit).toPrecision(3))}${suffix}`;
}

const pad = (n) => String(n).padStart(2, '0');
/** A UTC time as `YYYY-MM-DD HH:MM:SSZ`. */
export function timeLabel(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

function shortTime(ms, span) {
  const d = new Date(ms);
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (span > 86_400_000) return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${hm}`;
  return span > 3_600_000 ? hm : `${hm}:${pad(d.getUTCSeconds())}`;
}

/** The step as the engine spells a duration (PT15S, PT2M, PT1H, P1D). */
export function stepText(seconds) {
  if (seconds % 86400 === 0) return `P${seconds / 86400}D`;
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s ? `${s}S` : ''}`;
}

/** The model's one-line summary of a reading (StatisticChartArt.Describe). */
export function describe(reading) {
  const units = reading.statistic.units ? ` ${reading.statistic.units}` : '';
  const values = reading.points.map((p) => valueNumber(p.value)).filter((v) => v !== null);
  const empty = reading.points.length - values.length;
  const provisional = reading.points.filter((p) => !p.final).length;
  const counts = `step ${stepText(reading.stepSeconds)} · ${reading.view} · ${reading.points.length.toLocaleString('en-US')} steps, ${empty.toLocaleString('en-US')} empty, ${provisional.toLocaleString('en-US')} provisional`;
  if (values.length === 0) return `no samples · ${counts}`;
  const last = values[values.length - 1];
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return `last ${label(last)}${units} · low ${label(Math.min(...values))} · high ${label(Math.max(...values))} · mean ${label(mean)} · ${counts}`;
}

/**
 * The reading as an `<svg>` (see the Pledge).
 * @param {Document} doc
 * @param {object} reading  a readStatistic answer
 * @param {{ width: number, height: number, style?: 'line'|'bars', title?: boolean }} options
 * @returns {SVGSVGElement}
 */
export function drawChart(doc, reading, options) {
  const width = Math.max(120, Math.round(options.width));
  const height = Math.max(80, Math.round(options.height));
  const style = options.style === 'bars' ? 'bars' : 'line';
  const make = (tag, attributes = {}, text) => {
    const element = doc.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const svg = make('svg', { xmlns: SVG, width, height, viewBox: `0 0 ${width} ${height}`, class: 'stats-svg', 'font-family': 'system-ui, sans-serif', 'font-size': '12' });
  const values = reading.points.map((p) => valueNumber(p.value));
  const finite = values.filter((v) => v !== null && Number.isFinite(v));
  let low = finite.length && Math.min(...finite) < 0 ? Math.min(...finite) : 0;
  let high = finite.length ? Math.max(...finite) : 1;
  if (high <= low) high = low + (low === 0 ? 1 : Math.abs(low) * 0.1);
  const top = options.title ? 64 : 12;
  const left = 64, right = 16, bottom = 28;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  const span = Math.max(1, reading.toUtc - reading.fromUtc);
  const x = (time) => left + ((time - reading.fromUtc) / span) * plotWidth;
  const y = (value) => top + ((high - value) / (high - low)) * plotHeight;
  const units = reading.statistic.units ? ` (${reading.statistic.units})` : '';
  const name = reading.statistic.title || reading.statistic.name;
  svg.append(make('title', {}, `${reading.series} · ${name}${units}`));
  if (options.title) {
    svg.append(make('rect', { width, height, fill: '#ffffff' }));
    svg.append(make('text', { x: left, y: 26, 'font-size': 18, 'font-weight': 600, fill: '#111827' }, `${reading.series} · ${name}${units}`));
    svg.append(make('text', { x: left, y: 48, fill: '#4b5563' }, `${timeLabel(reading.fromUtc)} – ${timeLabel(reading.toUtc)} · ${describe(reading)}`));
  }
  for (let tick = 0; tick <= 4; ++tick) {
    const value = low + ((high - low) * tick) / 4;
    const at = y(value);
    svg.append(make('line', { x1: left, x2: left + plotWidth, y1: at.toFixed(1), y2: at.toFixed(1), class: 'stats-grid', stroke: '#e5e7eb' }));
    svg.append(make('text', { x: left - 6, y: (at + 4).toFixed(1), 'text-anchor': 'end', class: 'stats-label', fill: '#374151' }, label(value)));
  }
  for (let tick = 0; tick <= 5; ++tick) {
    const time = reading.fromUtc + (span * tick) / 5;
    svg.append(make('text', { x: x(time).toFixed(1), y: top + plotHeight + 18, 'text-anchor': tick === 0 ? 'start' : tick === 5 ? 'end' : 'middle', class: 'stats-label', fill: '#374151' }, `${shortTime(time, span)}Z`));
  }
  svg.append(make('rect', { x: left, y: top, width: plotWidth, height: plotHeight, fill: 'none', class: 'stats-frame', stroke: '#9ca3af' }));
  const stepMs = reading.stepSeconds * 1000;
  const tip = (point, value) => `${timeLabel(point.time)}: ${value === null ? 'no sample' : Number(value.toPrecision(6))}${units}${point.final ? '' : ' (provisional)'}`;
  if (style === 'bars') {
    const barWidth = Math.max(1, (stepMs / span) * plotWidth - 1);
    reading.points.forEach((point, index) => {
      const value = values[index];
      if (value === null || !Number.isFinite(value)) return;
      const yTop = y(Math.max(value, low));
      const bar = make('rect', { x: x(point.time).toFixed(1), y: yTop.toFixed(1), width: barWidth.toFixed(1), height: Math.max(0.5, top + plotHeight - yTop).toFixed(1), class: point.final ? 'stats-bar' : 'stats-bar provisional', fill: '#2563eb', ...(point.final ? {} : { 'fill-opacity': 0.45 }) });
      bar.append(make('title', {}, tip(point, value)));
      svg.append(bar);
    });
  } else {
    // THE LINE IN RUNS, broken at every empty step and where the points turn final or provisional (the two runs share the joining point), as the
    // model's StatisticSvg draws it
    let run = [];
    let runFinal = null;
    const flush = () => {
      if (run.length > 1) svg.append(make('polyline', { points: run.join(' '), fill: 'none', class: runFinal === false ? 'stats-line provisional' : 'stats-line', stroke: '#2563eb', 'stroke-width': 1.5, ...(runFinal === false ? { 'stroke-dasharray': '4 3' } : {}) }));
      run = [];
    };
    reading.points.forEach((point, index) => {
      const value = values[index];
      if (value === null || !Number.isFinite(value)) { flush(); runFinal = null; return; }
      const at = `${x(point.time + stepMs / 2).toFixed(1)},${y(value).toFixed(1)}`;
      if (runFinal !== null && runFinal !== point.final) { const joint = run.length ? run[run.length - 1] : at; flush(); run.push(joint); }
      runFinal = point.final;
      run.push(at);
    });
    flush();
    const dots = reading.points.length <= plotWidth / 4;
    reading.points.forEach((point, index) => {
      const value = values[index];
      if (value === null || !Number.isFinite(value)) return;
      const dot = make('circle', { cx: x(point.time + stepMs / 2).toFixed(1), cy: y(value).toFixed(1), r: dots ? 2.5 : 1, class: 'stats-dot', fill: '#2563eb' });
      dot.append(make('title', {}, tip(point, value)));
      svg.append(dot);
    });
  }
  if (finite.length === 0) svg.append(make('text', { x: left + plotWidth / 2, y: top + plotHeight / 2, 'text-anchor': 'middle', class: 'stats-label', fill: '#374151' }, 'no samples in this range'));
  return svg;
}

/**
 * A legend line of a view's chart (the model's StatisticsView.Legend): the line's number, its label and units, its axis, its kind, and its reading's
 * summary, or that the store holds no such statistic.
 * @param {number} index @param {object} line  a resolveStatisticView line @param {object|null} reading
 */
export function legendText(index, line, reading) {
  const head = `${index + 1} ■ ${line.statistic ? line.statistic.title || line.statistic.name : `${line.line.series}/${line.line.statistic}`}`;
  if (line.missing) return `${head} · the store holds no such statistic`;
  return `${head}${line.units ? ` (${line.units})` : ''} · ${line.axis === 1 ? 'right' : 'left'} · ${line.line.kind} · ${reading ? describe(reading) : 'not read'}`;
}

/**
 * A saved view as an `<svg>` (the model's StatisticSvg.RenderView): a value axis a units group (the first left, the second right, each headed by its
 * units), six time ticks, the bars and then the lines in their colours (a provisional bar fainter, a provisional run dashed, a tooltip a point), and with
 * `title` the view's title, range and description above. The view's colours are presentation attributes the page's stylesheet leaves alone.
 * @param {Document} doc
 * @param {{ from: number, to: number, lines: object[] }} resolved  resolveStatisticView's answer
 * @param {(object|null)[]} readings  each line's reading, null for a missing one
 * @param {{ width: number, height: number, title?: string|null, description?: string|null }} options
 * @returns {SVGSVGElement}
 */
export function drawViewChart(doc, resolved, readings, options) {
  const width = Math.max(160, Math.round(options.width));
  const height = Math.max(80, Math.round(options.height));
  const make = (tag, attributes = {}, text) => {
    const element = doc.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const titled = typeof options.title === 'string';
  const svg = make('svg', { xmlns: SVG, width, height, viewBox: `0 0 ${width} ${height}`, class: 'stats-svg', 'font-family': 'system-ui, sans-serif', 'font-size': '12' });
  const { from, to, lines } = resolved;
  const used = [0, 1].map((axis) => lines.some((line) => line.axis === axis));
  const axes = [0, 1].map((axis) => {
    const values = [];
    lines.forEach((line, index) => {
      if (line.axis !== axis || !readings[index]) return;
      for (const point of readings[index].points) { const v = valueNumber(point.value); if (v !== null && Number.isFinite(v)) values.push(v); }
    });
    let low = values.length && Math.min(...values) < 0 ? Math.min(...values) : 0;
    let high = values.length ? Math.max(...values) : 1;
    if (high <= low) high = low + (low === 0 ? 1 : Math.abs(low) * 0.1);
    return { low, high, units: lines.find((line) => line.axis === axis)?.units ?? '', any: values.length > 0 };
  });
  const top = titled ? 70 : 20;
  const left = 64, right = used[1] ? 64 : 16, bottom = 28;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  const span = Math.max(1, to - from);
  const x = (time) => left + ((time - from) / span) * plotWidth;
  const y = (axis, value) => top + ((axes[axis].high - value) / (axes[axis].high - axes[axis].low)) * plotHeight;
  if (titled) {
    svg.append(make('title', {}, options.title));
    svg.append(make('rect', { width, height, fill: '#ffffff' }));
    svg.append(make('text', { x: left, y: 26, 'font-size': 18, 'font-weight': 600, fill: '#111827' }, options.title));
    svg.append(make('text', { x: left, y: 48, fill: '#4b5563' }, `${timeLabel(from)} – ${timeLabel(to)}${options.description ? ` · ${options.description}` : ''}`));
  }
  for (let tick = 0; tick <= 4; ++tick) {
    const at = top + (plotHeight * (4 - tick)) / 4;
    svg.append(make('line', { x1: left, x2: left + plotWidth, y1: at.toFixed(1), y2: at.toFixed(1), class: 'stats-grid', stroke: '#e5e7eb' }));
    for (const axis of [0, 1]) {
      if (!used[axis]) continue;
      const value = axes[axis].low + ((axes[axis].high - axes[axis].low) * tick) / 4;
      svg.append(make('text', { x: axis === 0 ? left - 6 : left + plotWidth + 6, y: (at + 4).toFixed(1), 'text-anchor': axis === 0 ? 'end' : 'start', class: 'stats-label', fill: '#374151' }, label(value)));
    }
  }
  for (const axis of [0, 1]) {
    if (used[axis] && axes[axis].units) svg.append(make('text', { x: axis === 0 ? left - 6 : left + plotWidth + 6, y: top - 8, 'text-anchor': axis === 0 ? 'end' : 'start', class: 'stats-label stats-units', fill: '#6b7280' }, axes[axis].units));
  }
  for (let tick = 0; tick <= 5; ++tick) {
    const time = from + (span * tick) / 5;
    svg.append(make('text', { x: x(time).toFixed(1), y: top + plotHeight + 18, 'text-anchor': tick === 0 ? 'start' : tick === 5 ? 'end' : 'middle', class: 'stats-label', fill: '#374151' }, `${shortTime(time, span)}Z`));
  }
  svg.append(make('rect', { x: left, y: top, width: plotWidth, height: plotHeight, fill: 'none', class: 'stats-frame', stroke: '#9ca3af' }));
  // BARS FIRST, then the lines over them, as the model draws a view
  for (const bars of [true, false]) {
    lines.forEach((line, index) => {
      const reading = readings[index];
      if (!reading || line.missing || (line.line.kind === 'bars') !== bars) return;
      const axis = line.axis === 1 ? 1 : 0;
      const units = line.units ? ` ${line.units}` : '';
      const name = line.statistic.title || line.statistic.name;
      const stepMs = reading.stepSeconds * 1000;
      const tip = (point, value) => `${name} ${timeLabel(point.time)}: ${Number(value.toPrecision(6))}${units}${point.final ? '' : ' (provisional)'}`;
      if (bars) {
        const floor = y(axis, Math.max(axes[axis].low, 0));
        for (const point of reading.points) {
          const value = valueNumber(point.value);
          if (value === null || !Number.isFinite(value)) continue;
          const x0 = Math.max(left, x(point.time)), x1 = Math.min(left + plotWidth, x(point.time + stepMs));
          if (x1 <= x0) continue;
          const at = y(axis, value);
          const bar = make('rect', { x: x0.toFixed(1), y: Math.min(at, floor).toFixed(1), width: Math.max(0.5, x1 - x0 - 0.5).toFixed(1), height: Math.max(0.5, Math.abs(floor - at)).toFixed(1), class: point.final ? 'stats-view-bar' : 'stats-view-bar provisional', fill: line.color, 'data-line': index, ...(point.final ? {} : { 'fill-opacity': 0.45 }) });
          bar.append(make('title', {}, tip(point, value)));
          svg.append(bar);
        }
        return;
      }
      let run = [];
      let runFinal = null;
      const flush = () => {
        if (run.length > 1) svg.append(make('polyline', { points: run.join(' '), fill: 'none', class: runFinal === false ? 'stats-view-line provisional' : 'stats-view-line', stroke: line.color, 'stroke-width': 1.5, 'data-line': index, ...(runFinal === false ? { 'stroke-dasharray': '4 3' } : {}) }));
        run = [];
      };
      for (const point of reading.points) {
        const value = valueNumber(point.value);
        if (value === null || !Number.isFinite(value)) { flush(); runFinal = null; continue; }
        const at = `${x(point.time + stepMs / 2).toFixed(1)},${y(axis, value).toFixed(1)}`;
        if (runFinal !== null && runFinal !== point.final) { const joint = run.length ? run[run.length - 1] : at; flush(); run.push(joint); }
        runFinal = point.final;
        run.push(at);
        const dot = make('circle', { cx: x(point.time + stepMs / 2).toFixed(1), cy: y(axis, value).toFixed(1), r: 1.5, fill: line.color, class: 'stats-view-dot', 'data-line': index });
        dot.append(make('title', {}, tip(point, value)));
        svg.append(dot);
      }
      flush();
    });
  }
  if (!axes[0].any && !axes[1].any) svg.append(make('text', { x: left + plotWidth / 2, y: top + plotHeight / 2, 'text-anchor': 'middle', class: 'stats-label', fill: '#374151' }, 'no samples in this range'));
  return svg;
}
