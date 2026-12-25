// What a value LOOKS LIKE in a column (port of Data/TableValueFormat.cs), and which columns the corpus table has and how each one is read
// from a row (a session ENTRY — src/session/session.js). One place for both, so the grid, the header measuring and the columns report
// cannot disagree about what a column is.
//
// THE DECLARED KIND DECIDES, and the value decides when there is none: a list is drawn as a list whatever the column calls it, a date-time
// is SHORTENED TO ITS DATE («a column is one line and the time is in the record»), an integer is ungrouped digits («a column holds ids as
// often as counts, and 1,024 is wrong for an id»), and an absent value is `—` («a blank cell would be indistinguishable from a column that
// is not there»).

import * as core from '../../core/index.js';

/** The widest a column is ever measured (TablesView.MaxColumnChars): one long text field cannot push every other column off the pane. */
export const MAX_COLUMN_CHARS = 28;
/** How many characters an array's contents get inside the brackets (TableValueFormat.ArrayContentChars). */
export const ARRAY_CONTENT_CHARS = 15;
/** What an absent or null value shows as. */
export const ABSENT = '—';
/** The identity column (IdField) — NOT "id", which a table is perfectly entitled to declare as a field of its own. */
export const ID_COLUMN = '#';

export const KIND = Object.freeze({
  Unknown: 'Unknown', Text: 'Text', Integer: 'Integer', Number: 'Number', Boolean: 'Boolean',
  Date: 'Date', DateTime: 'DateTime', Time: 'Time', Duration: 'Duration', Array: 'Array', Object: 'Object', Binary: 'Binary', BlobId: 'BlobId',
});

// String.ReplaceLineEndings(" "): CR LF, CR, LF, NEL, LS, PS and FF each become one space.
const flat = (s) => String(s).replace(/\r\n|[\r\n\u0085\u2028\u2029\f]/g, ' ');

// ---- a SELECTED value (TableValueFormat.TextCell): what a customer-defined table's row holds, each value's text as the record JSON writes it (src/store/tables.js selectedText)

/**
 * One selected value as a column shows it, unclipped (TableValueFormat.TextCell less its clip): absent `—`; bytes DESCRIBED (`‹bytes 1.2 KB›`); a value
 * written as JSON (`[` or `{`) read back as JSON, so a list still draws as a list; anything else drawn by the column's kind from its text.
 */
export function textCell(text, kind = KIND.Unknown) {
  if (text === null || text === undefined) return ABSENT;
  text = String(text);
  if (kind === KIND.Binary) return binarySummary(text);
  if (text.length > 0 && (text[0] === '[' || text[0] === '{')) {
    // Not every bracketed value is JSON -- a text field may simply start with one -- so a parse failure falls through to the scalar path.
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return renderJsonArray(parsed);
      if (parsed !== null && typeof parsed === 'object') return flat(text);   // GetRawText: the JSON as it was written
    } catch { /* a text value */ }
  }
  switch (kind) {
    case KIND.Date: case KIND.DateTime: return projectedDate(text) ?? flat(text);
    case KIND.Time: return projectedTime(text) ?? flat(text);
    case KIND.Duration: return projectedDuration(text) ?? flat(text);
    case KIND.Integer: return /^[+-]?\d+$/.test(text.trim()) && BigInt(text.trim()) >= -(2n ** 63n) && BigInt(text.trim()) < 2n ** 63n ? String(BigInt(text.trim())) : flat(text);
    default: return flat(text);   // a string is itself; a Number or Boolean column's text is what it reads, as the model's string element is
  }
}

// TableValueFormat.Array over parsed JSON: [a, b, c] clipped inside the brackets.
function renderJsonArray(items) {
  let inside = '';
  for (const item of items) {
    if (inside.length >= ARRAY_CONTENT_CHARS) { inside += '…'; break; }
    if (inside.length > 0) inside += ', ';
    inside += typeof item === 'string' ? item : JSON.stringify(item);
  }
  inside = flat(inside);
  if (inside.length > ARRAY_CONTENT_CHARS + 1) inside = inside.slice(0, ARRAY_CONTENT_CHARS) + '…';
  return `[${inside}]`;
}

// TryMoment over a string: an ISO date or instant, as its yyyy-MM-dd (the clock reading the text spells, which is the instant's own date for a UTC one).
function projectedDate(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,7})?)?(Z|[+-]\d\d:\d\d)?)?$/.exec(text.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// TimeOnly.TryParse, then HH:mm:ss.
function projectedTime(text) {
  const m = /^(\d{1,2}):(\d\d)(?::(\d\d)(?:\.\d{1,7})?)?$/.exec(text.trim());
  return m && Number(m[1]) < 24 ? `${m[1].padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}` : null;
}

// TimeSpan.TryParse (c form) or the ISO-8601 form (XmlConvert.ToTimeSpan), then short form: the two most significant units that carry it.
function projectedDuration(text) {
  const ticks = durationTicksOf(text.trim());
  if (ticks === null) return null;
  const sign = ticks < 0n ? '-' : '';
  const size = ticks < 0n ? -ticks : ticks;
  const ms = size / 10_000n;
  if (ms < 1000n) return `${sign}${ms}ms`;
  const seconds = Number((size / 10_000_000n) % 60n), minutes = Number((size / 600_000_000n) % 60n), hours = Number((size / 36_000_000_000n) % 24n);
  const days = size / 864_000_000_000n;
  const two = (big, bigUnit, small, smallUnit) => (small === 0 ? `${sign}${big}${bigUnit}` : `${sign}${big}${bigUnit}${small}${smallUnit}`);
  if (size < 600_000_000n) return `${sign}${seconds}s`;
  if (size < 36_000_000_000n) return two(minutes, 'm', seconds, 's');
  if (size < 864_000_000_000n) return two(hours, 'h', minutes, 'm');
  return two(days, 'd', hours, 'h');
}

function durationTicksOf(text) {
  const c = /^(-)?(?:(\d+)\.)?(\d{1,2}):(\d\d)(?::(\d\d)(?:\.(\d{1,7}))?)?$/.exec(text) ?? /^(-)?(\d+)$/.exec(text);
  if (c && c.length === 3) return (c[1] ? -1n : 1n) * BigInt(c[2]) * 864_000_000_000n;   // a bare whole number is days, as TimeSpan.Parse reads one
  if (c) {
    const [, minus, d, h, m, s, f] = c;
    const ticks = (((BigInt(d ?? 0) * 24n + BigInt(h)) * 60n + BigInt(m)) * 60n + BigInt(s ?? 0)) * 10_000_000n + BigInt((f ?? '').padEnd(7, '0') || 0);
    return minus ? -ticks : ticks;
  }
  const iso = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,7}))?S)?)?$/.exec(text);
  if (!iso || text === 'P' || text.endsWith('T')) return null;
  const [, minus, d, h, m, s, f] = iso;
  const ticks = (((BigInt(d ?? 0) * 24n + BigInt(h ?? 0)) * 60n + BigInt(m ?? 0)) * 60n + BigInt(s ?? 0)) * 10_000_000n + BigInt((f ?? '').padEnd(7, '0') || 0);
  return minus ? -ticks : ticks;
}

/**
 * Bytes described rather than drawn (BlobSniff.Summary): their length from the base64 without decoding it, and whether the head reads as text. WEB
 * DECISION (Tables README): the model also names a recognized file kind (`‹PNG 12.4 KB›`); the web says text or bytes.
 */
export function binarySummary(projected) {
  const body = projected.length >= 2 && projected[0] === '"' && projected.at(-1) === '"' ? projected.slice(1, -1) : projected;
  const escapes = body.split('\\u').length - 1;
  const characters = body.length - escapes * 5;
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  const length = Math.max(0, Math.floor(characters / 4) * 3 - padding);
  let what = 'bytes';
  try {
    const raw = body.slice(0, 512).replace(/\\u002B/gi, '+').replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    const head = atob(raw.slice(0, Math.floor(raw.length / 4) * 4));
    if (head.length > 0 && !/[\u0000-\u0008\u000e-\u001f]/.test(head)) what = 'text';
  } catch {
    return `‹${formatSize(length)}›`;
  }
  return `‹${what} ${formatSize(length)}›`;
}

/** A size as a reader reads one (BlobSniff.FormatSize): bytes below a kilobyte, then one decimal place of the largest unit that fits. */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes, unit = -1;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; ++unit; }
  return `${Number(size.toFixed(1))} ${units[unit]}`;
}

/** A stored key as text a person can read and copy: control characters escaped as `\uXXXX`. Absent stays absent. */
export function printableKey(key) {
  if (key === null || key === undefined) return undefined;
  return String(key).replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** One value as a column shows it, unclipped (TableValueFormat.Render). Never throws, never multi-line. */
export function render(value, kind = KIND.Unknown) {
  try {
    if (value === undefined || value === null) return ABSENT;
    // THE SHAPE OF THE VALUE OVERRULES THE DECLARED SCALAR KIND for the two that cannot be scalars.
    if (Array.isArray(value)) return renderArray(value);
    if (typeof value === 'object') return flat(JSON.stringify(value));
    switch (kind) {
      case KIND.Date: case KIND.DateTime: return renderDate(value);
      case KIND.Integer: return renderInteger(value);
      case KIND.Number: return typeof value === 'number' && Number.isFinite(value) ? String(Number(value.toFixed(10))) : scalar(value);
      case KIND.Boolean: return value === true ? 'true' : value === false ? 'false' : scalar(value);
      default: return scalar(value);
    }
  } catch {
    return scalar(value);   // a value that will not render as its kind is shown as what it IS
  }
}

function scalar(value) { return flat(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)); }

function renderInteger(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return String(BigInt(value.trim()));
  return scalar(value);
}

function renderDate(value) {
  let when = null;
  if (typeof value === 'string') when = new Date(value);
  // A moment stored as epoch SECONDS is the model's reading of a bare number.
  else if (typeof value === 'number' && Number.isFinite(value)) when = new Date(value * 1000);
  if (!when || Number.isNaN(when.getTime())) return scalar(value);
  return when.toISOString().slice(0, 10);
}

// Clipped INSIDE the brackets, so a column always shows that the value is a list even when it can show nothing of what is in it.
function renderArray(items) {
  let inside = '';
  for (const item of items) {
    if (inside.length >= ARRAY_CONTENT_CHARS) { inside += '…'; break; }
    if (inside.length > 0) inside += ', ';
    inside += typeof item === 'string' ? item : JSON.stringify(item);
  }
  inside = flat(inside);
  if (inside.length > ARRAY_CONTENT_CHARS + 1) inside = inside.slice(0, ARRAY_CONTENT_CHARS) + '…';
  return `[${inside}]`;
}

/** Text no longer than `limit`, ending in `…` when it had to be cut (TableValueFormat.Clip). */
export function clip(text, limit) {
  if (!(limit > 0)) return '';
  const s = flat(text);
  return s.length <= limit ? s : s.slice(0, Math.max(1, limit - 1)) + '…';
}

/** `clip`, then padded with spaces to exactly `width`, so every row is one line and header and cells align. */
export function fit(text, width) {
  const s = clip(text, width);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

// ---- the columns of the corpus table ---------------------------------------------------------------------------------------------

/**
 * The corpus table's columns, in order, read from the session entry: a store declares a schema this reader shows through the entry, so the list is
 * this reader's (README).
 */
export const ENTRY_COLUMNS = Object.freeze(['#', 'kind', 'doc', 'level', 'tumbler', 'section', 'text', 'ref', 'hidden', 'modified']);

/**
 * A column: `{ name, kind, key, get(row) }`. Rows are what the sources in sources.js produce:
 *   records   `{ id, entry, file }` (or `{ id, missing: true }` when the id no longer resolves)
 *   terms     `{ term, count, shown }`
 *   rotations `{ rotation, term, shown, field, listed, split, key }`   (sources.js rotationRow)
 *   postings  `{ id, term, shown, frequency, positions }`              (sources.js postingRow)
 */
export function entryColumns(names = ENTRY_COLUMNS) {
  const E = core.entries;
  const known = {
    '#': { kind: KIND.Integer, key: true, get: (r) => r.id },
    kind: { kind: KIND.Text, get: (r) => E.kindOf(r.entry) ?? undefined },
    doc: { kind: KIND.Text, get: (r) => (r.file ? E.fileNameOf(r.file) : undefined) },
    level: { kind: KIND.Integer, get: (r) => r.entry?.level ?? undefined },
    // The display address where the piece has one (`1.2.1`); else the STORED key — on the store an opaque ordering
    // string that may hold control characters, which are shown escaped (`\u001a`) rather than drawn as boxes.
    tumbler: { kind: KIND.Text, get: (r) => r.entry?.address ?? printableKey(r.entry?.tumbler) },
    // A part file carries the heading the previous part left open; a piece its own section. None is drawn absent.
    section: { kind: KIND.Integer, get: (r) => E.sectionIdOf(r.entry) ?? undefined },
    text: { kind: KIND.Text, get: (r) => (E.isFile(r.entry) ? (E.titleOf(r.entry) ?? E.pathOf(r.entry)) : E.plainText(r.entry) || undefined) },
    ref: { kind: KIND.Text, get: (r) => r.entry?.reference ?? undefined },
    hidden: { kind: KIND.Boolean, get: (r) => (E.isHidden(r.entry) ? true : undefined) },
    modified: { kind: KIND.DateTime, get: (r) => r.entry?.lastModifiedUtc ?? undefined },
  };
  return columnsFrom(names, known);
}

/** An index's two synthetic columns — SHAPED LIKE A RECORD, so the grid serves an index without a second code path. No `#`: a term has no identity. */
export function termColumns() {
  return [
    { name: 'term', kind: KIND.Text, key: true, get: (r) => r.shown },
    { name: 'records', kind: KIND.Integer, key: false, get: (r) => r.count },
  ];
}

/** How many of a posting's positions its row shows (TablesView.PositionsShown); the rest are counted. */
export const POSITIONS_SHOWN = 12;

/**
 * The WILDCARD index's columns (TablesView._RotationColumns): each rotation drawn `suffix·prefix` (escaped where it is not printable: its separators
 * and a truncated term's marker are index bytes, not text), the term it rotates, the term's field, and where the rotation splits it. Synthetic, as the
 * term columns are; a rotation row carries its stored key and its stored term behind them.
 */
export function rotationColumns() {
  return [
    { name: 'rotation', kind: KIND.Text, key: true, get: (r) => r.rotation },
    { name: 'term', kind: KIND.Text, key: false, get: (r) => r.shown },
    { name: 'field', kind: KIND.Text, key: false, get: (r) => (r.listed ? r.field : `${r.field} (stored)`) },
    { name: 'split', kind: KIND.Integer, key: false, get: (r) => r.split },
  ];
}

/**
 * A word index's POSTINGS columns (TablesView._PostingColumns): the term, the record, its frequency, and its first positions — the last only where
 * the store keeps the phrase index («positions it does not keep are not a column»).
 * @param {boolean} positions
 */
export function postingColumns(positions) {
  const columns = [
    { name: 'term', kind: KIND.Text, key: true, get: (r) => r.shown },
    { name: ID_COLUMN, kind: KIND.Integer, key: true, get: (r) => r.id },
    { name: 'tf', kind: KIND.Integer, key: false, get: (r) => r.frequency ?? undefined },
  ];
  if (positions) columns.push({ name: 'positions', kind: KIND.Text, key: false, get: (r) => positionsCell(r.positions) });
  return columns;
}

/** A posting's positions as a cell (TablesView.PositionsCell): the first POSITIONS_SHOWN, then how many more; absent when none are kept. */
export function positionsCell(positions) {
  if (!Array.isArray(positions)) return undefined;
  const shown = positions.slice(0, POSITIONS_SHOWN).join(' ');
  return positions.length > POSITIONS_SHOWN ? `${shown} …+${positions.length - POSITIONS_SHOWN}` : shown;
}

// A column named but not known is still drawn (absent everywhere) rather than silently dropped.
function columnsFrom(names, known) {
  return (names ?? []).map((name) => ({ name, key: false, ...(known[name] ?? { kind: KIND.Unknown, get: () => undefined }) }));
}

/** The rendered (unclipped) text of every column of `row`, computed once per row. */
export function textsOf(columns, row) {
  return columns.map((c) => {
    let v;
    try { v = row.missing && c.name !== ID_COLUMN ? undefined : c.get(row); } catch { v = undefined; }
    return render(v, c.kind);
  });
}

/** `12,345` — the status line's and the left pane's grouped counts (N0). */
export function n0(n) { return Number(n ?? 0).toLocaleString('en-US'); }
