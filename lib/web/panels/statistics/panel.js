/**
 * <pitch>
 * The Statistics panel (port of the model's StatisticsView): the store's saved views and its time series with their statistics, and the view or statistic
 * selected graphed over a time range, as a line or bars, with the picture downloadable as an SVG file for a viewer. What a store recording its own
 * statistics (`sync --record stats`) looks like in the browser. The range zooms and moves from the keyboard or the wheel, as the model's does.
 * </pitch>
 * <pledge>
 * The top line is the RANGE (the past 15 minutes to 30 days, measured back from when the statistic is read, or a from-to pair of UTC times; until
 * one is chosen (2026-12-01, the model's), "the last hour of the samples": the statistic's samples' last hour, or all of them when they span less
 * (`session.statisticExtent`, window.js `samplesWindowOf`), asked again at each read and named in the list as the window found, and the past hour when
 * the statistic holds none; "the view's range" while a view is on show, which leaving the view returns to the samples' window), the STYLE (line or bars) and "download SVG". Choosing "from … to …" fills the pair
 * with the window on show (2026-11-23), so a pair near it is an edit. The list holds the store's saved views
 * (`◆ title`, `session.statisticViews()`, 2026-11-19), then each time series (its name and sample period, by name), then its statistics by
 * title with their units, alphabetically (case ignored; a series declares them in the order its writer did, 2026-11-23); a click or ENTER on one, or the arrow keys moving to it, reads it (debounced 150 ms; the latest read wins, each aborting the
 * one before) through the session (`readStatistic`: every source in one series under its preferred view, the model's answer) at about one point per
 * two pixels of the chart (per six as bars), and draws it (chart.js) above the model's one-line summary. A view is read over its own range (resolved
 * at the moment it is read, src/session/statistics.js `resolveStatisticView`) until another range is chosen, each line it resolves at its own kind's
 * resolution, and drawn whole (chart.js `drawViewChart`: an axis a units group, bars under lines, each line in its colour) above a legend line a
 * statistic, a missing one saying so. A resize past a quarter of the width read for
 * reads again. "download SVG" reads the statistic at about a point a pixel and saves the picture with its title, range and summary. A store holding no
 * time series says so. ZOOM AND MOVE (2026-11-23, the model's keys; window.js): with the list or the chart focused, "+" and "-" (or the wheel over
 * the chart, a step per tenth of a second at most) halve and double the range, a preset still ending now (as "past 30 minutes", an entry the range
 * list gains while it is chosen) and a pair about its middle; "←" and "→" (or the wheel sideways, or with Shift) move it half its length, a pair
 * reaching now becoming the length back from now again; each reads again after the debounce. Nothing is written to the store: views are listed and drawn, never saved. A provisional point (an hour that has not settled, whose value may still change) is drawn dashed or fainter, as the model draws it.
 * </pledge>
 * <plan>
 * The list is the DOM's own (a store's series hold hundreds of statistics at most, and its views a handful); the chart is redrawn whole from the reading
 * held. One AbortController per read (a view's lines are read one after another under it); a ResizeObserver watches the chart's box.
 * </plan>
 */

import { registerPanel } from '../../shell/explorer.js';
import { addStylesheet } from '../../shell/stylesheet.js';
import { drawChart, drawViewChart, describe, legendText, stepText } from './chart.js';
import { resolveStatisticView } from '../../../session/statistics.js';
import { zoomed, slid, backLabel, samplesWindowOf, SAMPLES_SPAN_MS } from './window.js';

export const DEBOUNCE_MS = 150;
/** Points the downloaded picture asks for: about one a pixel of its plot. */
export const SVG_POINTS = 1080;
const PRESETS = Object.freeze([['past 15 minutes', 15 * 60_000], ['past hour', 3_600_000], ['past 24 hours', 86_400_000], ['past 7 days', 7 * 86_400_000], ['past 30 days', 30 * 86_400_000]]);
const DEFAULT_PRESET = 1;
const VIEW_RANGE = 'view';
/** The range list's value for the samples' window (2026-12-01), the range until another is chosen: the last hour of the statistic's samples, or all of them. */
const SAMPLES_RANGE = 'samples';
const SAMPLES_LABEL = 'the last hour of the samples';
/** A range list value naming a length back from now that no preset is: `back:` and the milliseconds. */
const BACK_PREFIX = 'back:';
/** How many times as long one zoom out makes the range (a zoom in, as short): the model's `StatisticsView.ZoomFactor`. */
export const ZOOM_FACTOR = 2;
/** How far one move takes the range, in lengths of it: the model's `StatisticsView.SlideFraction`. */
export const SLIDE_FRACTION = 0.5;
/** The least time between two wheel steps, so a trackpad's stream of small turns is not a zoom to the minute in one gesture. */
const WHEEL_GAP_MS = 100;
const cssHref = new URL('./statistics.css', import.meta.url).href;

registerPanel('statistics', (ctx) => {
  const doc = ctx.element.ownerDocument;
  addStylesheet(doc, cssHref);
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  const root = el('div', 'stats');
  const line = el('div', 'stats-line-bar');
  const rangeSelect = el('select', 'stats-range cf-field');
  rangeSelect.setAttribute('aria-label', 'time range');
  const samplesOption = Object.assign(el('option', null, SAMPLES_LABEL), { value: SAMPLES_RANGE });
  rangeSelect.append(samplesOption);
  PRESETS.forEach(([label], k) => rangeSelect.append(Object.assign(el('option', null, label), { value: String(k) })));
  rangeSelect.append(Object.assign(el('option', null, 'from … to …'), { value: 'custom' }));
  const viewRangeOption = Object.assign(el('option', null, 'the view\'s range'), { value: VIEW_RANGE, hidden: true });
  rangeSelect.append(viewRangeOption);
  const backOption = Object.assign(el('option', null, ''), { value: `${BACK_PREFIX}0`, hidden: true });
  rangeSelect.append(backOption);
  rangeSelect.value = SAMPLES_RANGE;
  const fromInput = Object.assign(el('input', 'stats-from cf-field cf-mono'), { type: 'text', placeholder: 'from (UTC)', hidden: true });
  const toInput = Object.assign(el('input', 'stats-to cf-field cf-mono'), { type: 'text', placeholder: 'to (UTC)', hidden: true });
  fromInput.setAttribute('aria-label', 'from');
  toInput.setAttribute('aria-label', 'to');
  const styleSelect = el('select', 'stats-style cf-field');
  styleSelect.setAttribute('aria-label', 'style');
  styleSelect.append(Object.assign(el('option', null, 'line'), { value: 'line' }), Object.assign(el('option', null, 'bars'), { value: 'bars' }));
  const download = el('button', 'stats-download cf-button', 'download SVG');
  download.type = 'button';
  line.append(rangeSelect, fromInput, toInput, styleSelect, download);
  const body = el('div', 'stats-body');
  const list = el('ul', 'stats-list cf-mono');
  list.tabIndex = 0;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'statistics');
  const frame = el('div', 'stats-frame-box');
  const chartTitle = el('div', 'stats-title', 'chart');
  const chartBox = el('div', 'stats-chart');
  chartBox.tabIndex = 0;   // focusable, so its keys (zoom and move) answer with the chart focused too
  chartBox.setAttribute('aria-label', 'chart: + and - zoom, ← and → move');
  const summary = el('div', 'stats-summary cf-mono');
  frame.append(chartTitle, chartBox, summary);
  body.append(list, frame);
  root.append(line, body);
  ctx.element.append(root);

  /** Each list row: a saved view (`view`), a series' own row (statistic null) or one of its statistics. */
  let rows = [];
  let selected = -1;
  let reading = null;
  /** The view on show: `{ view, resolved, readings }`, or null. */
  let viewReading = null;
  let note = '';
  let readFor = 0;
  let controller = null;
  let debounce = null;
  let listing = null;
  /** The range on show when the last read began (window.js's shape), which "from … to …" is filled from. */
  let shown = null;
  /** The samples' window last read (`{ from, to, whole }`), or null when the statistic held no sample (the past hour was read instead). */
  let samplesWindow = null;
  let lastWheel = 0;

  const session = () => ctx.session ?? null;

  function rangeNow() {
    if (rangeSelect.value === VIEW_RANGE) return { view: true };
    if (rangeSelect.value === SAMPLES_RANGE) return { samples: true };
    if (rangeSelect.value.startsWith(BACK_PREFIX)) {
      const now = Date.now();
      return { from: now - Number(rangeSelect.value.slice(BACK_PREFIX.length)), to: now + 1 };
    }
    if (rangeSelect.value !== 'custom') {
      const now = Date.now();
      return { from: now - PRESETS[Number(rangeSelect.value)][1], to: now + 1 };
    }
    const from = Date.parse(fromInput.value.trim());
    const to = toInput.value.trim() ? Date.parse(toInput.value.trim()) : Date.now() + 1;
    if (!Number.isFinite(from) || !Number.isFinite(to)) return { error: 'write each time as 2026-11-18 or 2026-11-18T08:00:00Z' };
    if (to <= from) return { error: 'the range ends before it starts' };
    return { from, to };
  }

  const isoText = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

  /** The samples' window as read now: the last one found, or the past hour when the statistic held none. */
  function samplesRange() {
    if (samplesWindow) return { from: samplesWindow.from, to: samplesWindow.to };
    const now = Date.now();
    return { from: now - SAMPLES_SPAN_MS, to: now + 1 };
  }

  /** Remembers the samples' window found by a read (null: none held), and names it in the range list as the model's top row does. */
  function showSamples(found) {
    samplesWindow = found;
    samplesOption.textContent = !found ? `${SAMPLES_LABEL} (none: the past hour)`
      : found.whole ? `all the samples, ${isoText(found.from)} – ${isoText(found.to)}` : `${SAMPLES_LABEL}, to ${isoText(found.to)}`;
  }

  /** The samples' window of statistic `statistic` of `series`, through the session (null when it holds none, or the session reads no extent). */
  async function samplesWindowFor(series, statistic, signal) {
    const extent = (await session()?.statisticExtent?.(series, statistic, { signal })) ?? null;
    return extent ? samplesWindowOf(extent) : null;
  }

  /** Makes `ms` back from now the range list's choice: its preset when one is that long, else the list's extra entry, named as the model names it. */
  function chooseBack(ms) {
    const preset = PRESETS.findIndex(([, length]) => length === ms);
    backOption.hidden = preset >= 0;
    if (preset >= 0) { rangeSelect.value = String(preset); return; }
    backOption.value = `${BACK_PREFIX}${ms}`;
    backOption.textContent = backLabel(ms);
    rangeSelect.value = backOption.value;
  }

  /** The range chosen, in window.js's shape (a view's own as the pair it resolves to now), or null while what is typed is not one. */
  function rangeChosen() {
    if (rangeSelect.value === VIEW_RANGE) {
      const row = rows[selected];
      if (!row?.view) return null;
      const resolved = resolveStatisticView(row.view, session()?.timeSeries ?? [], Date.now());
      return { from: resolved.from, to: resolved.to };
    }
    if (rangeSelect.value === SAMPLES_RANGE) return samplesWindow ? { from: samplesWindow.from, to: samplesWindow.to } : { back: SAMPLES_SPAN_MS };
    if (rangeSelect.value.startsWith(BACK_PREFIX)) return { back: Number(rangeSelect.value.slice(BACK_PREFIX.length)) };
    if (rangeSelect.value !== 'custom') return { back: PRESETS[Number(rangeSelect.value)][1] };
    const range = rangeNow();
    return range.error ? null : { from: range.from, to: toInput.value.trim() ? range.to : null };
  }

  /** Makes `range` (window.js's shape) the range chosen, and reads it after the debounce, so a run of keys or wheel steps reads once. */
  function useRange(range) {
    if (range.back !== undefined) chooseBack(range.back);
    else { fromInput.value = isoText(range.from); toInput.value = isoText(range.to); rangeSelect.value = 'custom'; }
    fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom';
    clearTimeout(debounce);
    debounce = setTimeout(read, DEBOUNCE_MS);
    ctx.history?.update?.();
  }

  /** Halves (`factor` under 1) or doubles the range: a length back still ends now, a pair keeps its middle. */
  function zoom(factor) { const range = rangeChosen(); if (range) useRange(zoomed(range, factor, Date.now())); }

  /** Moves the range by `fraction` of its length, negative earlier. */
  function slide(fraction) { const range = rangeChosen(); if (range) useRange(slid(range, fraction, Date.now())); }

  /** Shows "the view's range" in the range list while a view is on show, and leaves it for the samples' window when a statistic is. */
  function rangeFor(row) {
    viewRangeOption.hidden = !row?.view;
    samplesOption.hidden = !!row?.view;   // a view keeps its own range or one chosen; the samples' window is a statistic's
    if (row?.view && rangeSelect.value !== VIEW_RANGE && rows[selected]?.view !== row.view) rangeSelect.value = VIEW_RANGE;
    if (!row?.view && rangeSelect.value === VIEW_RANGE) rangeSelect.value = SAMPLES_RANGE;
    fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom';
  }

  const rowText = (row) => (row.view
    ? `◆ ${row.view.title || row.view.name}`
    : row.statistic ? `${row.statistic.title || row.statistic.name}${row.statistic.units ? ` (${row.statistic.units})` : ''}` : `${row.series.name} (every ${stepText(row.series.samplePeriod)})`);

  async function list_() {
    const series = session()?.timeSeries ?? [];
    let views = [];
    try { views = (await session()?.statisticViews?.()) ?? []; } catch (error) { ctx.status?.message?.(`could not read the saved views: ${error.message}`); }
    rows = views.map((view) => ({ view }));
    // ALPHABETICAL, by what the row shows (case ignored, then exactly): a series holds its statistics in the order its writer declared them
    const byText = (a, b) => { const x = a.toUpperCase(); const y = b.toUpperCase(); return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0; };
    for (const s of [...series].sort((a, b) => byText(a.name, b.name))) {
      rows.push({ series: s, statistic: null });
      for (const statistic of [...s.statistics].sort((a, b) => byText(a.title || a.name, b.title || b.name) || byText(a.name, b.name))) rows.push({ series: s, statistic });
    }
    list.replaceChildren(...rows.map((row, index) => {
      const item = el('li', row.view ? 'stats-view' : row.statistic ? 'stats-item' : 'stats-series', rowText(row));
      item.setAttribute('role', 'option');
      item.addEventListener('click', () => select(index, true));
      return item;
    }));
    if (rows.length === 0) { note = 'this store holds no time series (a sync records its statistics into one with --record stats)'; render(); return; }
    select(rows.findIndex((row) => row.statistic), true);
  }

  function select(index, now) {
    if (index < 0 || index >= rows.length) return;
    rangeFor(rows[index]);
    selected = index;
    [...list.children].forEach((item, k) => item.setAttribute('aria-selected', String(k === index)));
    list.children[index]?.scrollIntoView?.({ block: 'nearest' });
    clearTimeout(debounce);
    ctx.history?.update?.();   // the selection is the context, so the address names it (the view's name, or the statistic)
    if (now) read(); else debounce = setTimeout(read, DEBOUNCE_MS);
  }

  const plotWidth = () => Math.max(120, chartBox.clientWidth || 640);
  const pointsFor = (width, kind = styleSelect.value) => Math.max(8, Math.floor((width - 80) / (kind === 'bars' ? 6 : 2)));

  async function read() {
    controller?.abort();
    controller = null;
    shown = rangeChosen() ?? shown;
    const row = rows[selected];
    if (row?.view) { readView(row.view); return; }
    viewReading = null;
    if (!row?.statistic) { reading = null; note = rows.length ? 'select a statistic to graph it' : note; render(); return; }
    let range = rangeNow();
    if (range.error) { note = range.error; reading = null; render(); return; }
    const mine = new AbortController();
    controller = mine;
    readFor = plotWidth();
    note = `reading ${row.statistic.title || row.statistic.name}…`;
    render();
    try {
      // UNTIL A RANGE IS CHOSEN, the samples' window: where this statistic's samples are, rather than the past hour, which may hold none (2026-12-01)
      if (range.samples) {
        const found = await samplesWindowFor(row.series.name, row.statistic.name, mine.signal);
        if (mine.signal.aborted) return;
        showSamples(found);
        range = samplesRange();
        shown = { from: range.from, to: range.to };
      }
      const got = await session()?.readStatistic(row.series.name, row.statistic.name, range.from, range.to, pointsFor(readFor), { signal: mine.signal });
      if (mine.signal.aborted) return;
      reading = got ?? null;
      note = got ? '' : `${row.series.name} holds no statistic ${row.statistic.name}`;
    } catch (error) {
      if (mine.signal.aborted) return;
      reading = null;
      note = `could not read ${row.statistic.title || row.statistic.name}: ${error.message}`;
    }
    render();
  }

  /** The view's lines resolved over its own range, or over the range chosen instead. */
  function resolveNow(view) {
    const resolved = resolveStatisticView(view, session()?.timeSeries ?? [], Date.now());
    const range = rangeNow();
    if (range.error) return { error: range.error };
    return range.view || range.samples ? resolved : { ...resolved, from: range.from, to: range.to };
  }

  async function readView(view) {
    reading = null;
    const resolved = resolveNow(view);
    if (resolved.error) { note = resolved.error; viewReading = null; render(); return; }
    const mine = new AbortController();
    controller = mine;
    readFor = plotWidth();
    note = view.lines.length ? `reading ${view.title || view.name}…` : 'this view has no statistics';
    viewReading = null;
    render();
    if (!view.lines.length) return;
    try {
      const readings = [];
      for (const resolvedLine of resolved.lines) {
        readings.push(resolvedLine.missing ? null : (await session()?.readStatistic(resolvedLine.line.series, resolvedLine.line.statistic, resolved.from, resolved.to, pointsFor(readFor, resolvedLine.line.kind), { signal: mine.signal })) ?? null);
        if (mine.signal.aborted) return;
      }
      viewReading = { view, resolved, readings };
      note = '';
    } catch (error) {
      if (mine.signal.aborted) return;
      viewReading = null;
      note = `could not read ${view.title || view.name}: ${error.message}`;
    }
    render();
  }

  function render() {
    const row = rows[selected];
    if (row?.view) {
      chartTitle.textContent = row.view.title || row.view.name;
      if (!viewReading || note) { chartBox.replaceChildren(el('div', 'stats-note', note)); summary.replaceChildren(); return; }
      chartBox.replaceChildren(drawViewChart(doc, viewReading.resolved, viewReading.readings, { width: plotWidth(), height: Math.max(160, chartBox.clientHeight || 320) }));
      summary.replaceChildren(...viewReading.resolved.lines.map((resolvedLine, index) => {
        // THE LEGEND'S TEXT IS THE MODEL'S, its swatch (the ■) drawn in the line's colour
        const text = legendText(index, resolvedLine, viewReading.readings[index]);
        const at = text.indexOf('■');
        const swatch = el('span', 'stats-swatch', '■');
        if (!resolvedLine.missing) swatch.style.color = resolvedLine.color;
        const entry = el('div', resolvedLine.missing ? 'stats-legend missing' : 'stats-legend');
        entry.append(text.slice(0, at), swatch, text.slice(at + 1));
        return entry;
      }));
      return;
    }
    chartTitle.textContent = row?.statistic ? `${row.statistic.title || row.statistic.name}${row.statistic.units ? ` (${row.statistic.units})` : ''}` : 'chart';
    if (!reading || note) { chartBox.replaceChildren(el('div', 'stats-note', note)); summary.textContent = ''; return; }
    chartBox.replaceChildren(drawChart(doc, reading, { width: plotWidth(), height: Math.max(160, chartBox.clientHeight || 320), style: styleSelect.value }));
    summary.textContent = describe(reading);
  }

  function saveFile(svg, name) {
    const text = new XMLSerializer().serializeToString(svg);
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    const anchor = Object.assign(el('a'), { href: url, download: name.replace(/[^A-Za-z0-9]+/g, '-') + '.svg' });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function saveSvg() {
    const row = rows[selected];
    if (row?.view) {
      const resolved = resolveNow(row.view);
      if (resolved.error) { ctx.status?.message?.(resolved.error); return; }
      const readings = [];
      for (const resolvedLine of resolved.lines) readings.push(resolvedLine.missing ? null : (await session()?.readStatistic(resolvedLine.line.series, resolvedLine.line.statistic, resolved.from, resolved.to, SVG_POINTS)) ?? null);
      saveFile(drawViewChart(doc, resolved, readings, { width: 1200, height: 520, title: row.view.title || row.view.name, description: row.view.description }), `view-${row.view.name}`);
      return;
    }
    if (!row?.statistic) { ctx.status?.message?.('select a statistic first'); return; }
    const range = rangeNow().samples ? samplesRange() : rangeNow();
    if (range.error) { ctx.status?.message?.(range.error); return; }
    const got = await session()?.readStatistic(row.series.name, row.statistic.name, range.from, range.to, SVG_POINTS);
    if (!got) return;
    saveFile(drawChart(doc, got, { width: 1200, height: 520, style: styleSelect.value, title: true }), `${row.series.name}-${row.statistic.name}`);
  }

  function onKey(e) {
    if (doc.activeElement !== list && doc.activeElement !== chartBox) return false;
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === '+' || e.key === '=') { zoom(1 / ZOOM_FACTOR); return true; }
      if (e.key === '-' || e.key === '_') { zoom(ZOOM_FACTOR); return true; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { slide((e.key === 'ArrowLeft' ? -1 : 1) * SLIDE_FRACTION); return true; }
    }
    if (doc.activeElement !== list) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      select(Math.min(rows.length - 1, Math.max(0, selected + (e.key === 'ArrowDown' ? 1 : -1))), false);
      return true;
    }
    if (e.key === 'Enter') { select(selected, true); return true; }
    return false;
  }

  list.addEventListener('keydown', (e) => { if (onKey(e)) e.preventDefault(); });
  // THE WHEEL OVER THE CHART ZOOMS (up in, down out) and, sideways or with Shift, moves; the page does not scroll under it
  chartBox.addEventListener('wheel', (e) => {
    if (!rows.length) return;
    e.preventDefault();
    const now = Date.now();
    if (now - lastWheel < WHEEL_GAP_MS) return;
    lastWheel = now;
    const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (sideways) slide(Math.sign(e.deltaX || e.deltaY) * SLIDE_FRACTION);
    else if (e.deltaY) zoom(e.deltaY < 0 ? 1 / ZOOM_FACTOR : ZOOM_FACTOR);
  }, { passive: false });
  rangeSelect.addEventListener('change', () => {
    // "from … to …" STARTS FROM THE WINDOW ON SHOW, so the first edit changes a time rather than typing today's date
    if (rangeSelect.value === 'custom' && shown) {
      const now = Date.now();
      fromInput.value = isoText(shown.back !== undefined ? now - shown.back : shown.from);
      toInput.value = isoText(shown.back !== undefined ? now : shown.to ?? now);
    }
    if (!rangeSelect.value.startsWith(BACK_PREFIX)) backOption.hidden = true;
    fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom';
    read();
  });
  fromInput.addEventListener('change', read);
  toInput.addEventListener('change', read);
  styleSelect.addEventListener('change', read);
  download.addEventListener('click', () => { saveSvg(); });
  // A RESIZE PAST A QUARTER of the width read for reads again at the new width; a smaller one only redraws
  if (globalThis.ResizeObserver) {
    new globalThis.ResizeObserver(() => {
      if ((reading || viewReading) && Math.abs(plotWidth() - readFor) > readFor / 4) read();
      else render();
    }).observe(chartBox);
  }
  listing = list_();

  return {
    element: root,
    activate() { list.focus(); render(); },
    deactivate() {},
    focus() { list.focus(); },
    onKey,
    snapshot() {
      const row = rows[selected];
      return { view: row?.view?.name ?? null, series: row?.series?.name ?? null, statistic: row?.statistic?.name ?? null, range: rangeSelect.value, from: fromInput.value, to: toInput.value, style: styleSelect.value };
    },
    async restore(state) {
      if (!state) return;
      await listing;
      if (state.style === 'bars' || state.style === 'line') styleSelect.value = state.style;
      if (typeof state.from === 'string') fromInput.value = state.from;
      if (typeof state.to === 'string') toInput.value = state.to;
      const index = state.view
        ? rows.findIndex((row) => row.view?.name === state.view)
        : rows.findIndex((row) => row.series && row.series.name === state.series && (row.statistic?.name ?? null) === (state.statistic ?? null));
      if (index >= 0) {
        rangeFor(rows[index]);
        selected = -1;
        if (state.range?.startsWith(BACK_PREFIX)) chooseBack(Number(state.range.slice(BACK_PREFIX.length)) || PRESETS[DEFAULT_PRESET][1]);
        else if (state.range && (state.range !== VIEW_RANGE || rows[index].view)) rangeSelect.value = state.range;
        fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom';
        select(index, true);
      } else {
        if (state.range?.startsWith(BACK_PREFIX)) chooseBack(Number(state.range.slice(BACK_PREFIX.length)) || PRESETS[DEFAULT_PRESET][1]);
        if (state.range && state.range !== VIEW_RANGE && !state.range.startsWith(BACK_PREFIX)) { rangeSelect.value = state.range; fromInput.hidden = toInput.hidden = rangeSelect.value !== 'custom'; }
        read();
      }
    },
    api: {
      /** For tests and other panels: what is on screen. */
      state() {
        return {
          rows: rows.map((row) => (row.view ? rowText(row) : row.statistic ? `  ${row.statistic.title || row.statistic.name}` : row.series.name)),
          selected,
          note,
          reading,
          view: viewReading ? { name: viewReading.view.name, legend: [...summary.children].map((entry) => entry.textContent), range: rangeSelect.value } : null,
          summary: summary.textContent,
          style: styleSelect.value,
          range: { value: rangeSelect.value, label: rangeSelect.selectedOptions?.[0]?.textContent ?? '', from: fromInput.value, to: toInput.value },
        };
      },
      /** Selects the row of `statistic` in `series` and reads it. */
      open(series, statistic) {
        const index = rows.findIndex((row) => row.series?.name === series && row.statistic?.name === statistic);
        if (index >= 0) select(index, true);
      },
      /** Selects the saved view named `name` and reads it. */
      async openView(name) {
        await listing;
        const index = rows.findIndex((row) => row.view?.name === name);
        if (index >= 0) select(index, true);
      },
    },
  };
});
