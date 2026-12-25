/**
 * <pitch>
 * WHAT A FIELD PATH IS, worked out by the explorer from documented rules rather than asked of an engine: whether its terms are words or whole
 * values, how a term of it is written, the casing its property segment is keyed under, and the list of fields the session shows. An engine (in
 * the browser or a server) answers only which paths it indexes (SPEC "Who does what").
 * </pitch>
 * <pledge>
 * The rules are the store's record type's (`STORE_FIELDS`: FsEntry's `[Indexed]` declarations, CorpusFields). `canonicalPath` folds a path's
 * PROPERTY segment (up to the first dot) to the casing it is keyed under, ASCII letters only, and keeps the rest exactly (it is data):
 * CorpusFields.CanonicalPath. A `FieldCatalog` holds the paths an engine listed and answers the session's `fields()`, `field(path)`,
 * `isWordField(path)` and `hasField(path)` from them and the rules: the discovered `Headings.*` paths are left out and `Headings.1..N` listed
 * by stored level, up to the largest the engine reports.
 * </pledge>
 * <plan>
 * A table of the store's fields; the catalog keeps the listed paths in a set and builds the list on demand, sorted by the record type's
 * declaration order then code-point order (`Headings.N` by N).
 * </plan>
 */

/** The record type the corpus's records are (FsEntry's RecordTypeName). */
export const ENTRY_TYPE = 'document';

/**
 * The document fields the engine indexes, from FsEntry.cs's [Indexed] declarations (a property with no attribute is indexed whole-value; a
 * map indexes each entry under `<path>.<key>`). `valueType` says how a term is written (IndexableValue.SortableStringValue).
 */
export const STORE_FIELDS = Object.freeze([
  { path: 'ParentFolderId', kind: 'value', valueType: 'integer' },
  { path: 'FileName', kind: 'value', valueType: 'string' },
  { path: 'Extension', kind: 'value', valueType: 'string' },
  { path: 'SchemaType', kind: 'value', valueType: 'string' },
  { path: 'Size', kind: 'value', valueType: 'integer' },
  { path: 'LastModifiedUtc', kind: 'value', valueType: 'date' },
  { path: 'SearchText', kind: 'word', valueType: 'string' },
  { path: 'Json', kind: 'value', valueType: 'string', map: true },
  { path: 'Integers', kind: 'value', valueType: 'integer' },
  { path: 'Dates', kind: 'value', valueType: 'date' },
  { path: 'Tumbler', kind: 'value', valueType: 'string' },
  { path: 'Level', kind: 'value', valueType: 'integer' },
  { path: 'Headings', kind: 'value', valueType: 'string', map: true },
  { path: 'SectionId', kind: 'value', valueType: 'integer' },
  { path: 'Reference', kind: 'value', valueType: 'string' },
  { path: 'Anchor', kind: 'value', valueType: 'string' },
  // The PATH of the file's copy in the database's file system (FsEntry.Blob, a string since the old blob store's GUID went), indexed whole.
  { path: 'Blob', kind: 'value', valueType: 'string' },
]);

/** The property names a store's field path's first segment resolves to in any case: FsEntry's indexed properties, maps included. */
export const STORE_PROPERTIES = Object.freeze(STORE_FIELDS.map((f) => f.path));

/** The store's fields that are not maps, in declaration order: what a store's field listing starts with. */
export const STORE_FIXED_PATHS = Object.freeze(STORE_FIELDS.filter((f) => !f.map).map((f) => f.path));

const HEADINGS = 'Headings';
const HEADING_LEVEL = /^Headings\.(\d+)$/;
/** The deepest heading level listed (a document's ladder is bounded far below this). */
const MAX_LISTED_LEVEL = 255;

const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/**
 * `path` with its PROPERTY segment (up to the first dot) in the casing `properties` declare it in (`json.fields.Book` is `Json.fields.Book` on a store),
 * the rest kept exactly as written; unchanged when the first segment names none of them (CorpusFields.CanonicalPath). A converted document set's stored
 * queries spell the bag `json.groups` and `json.fields.…` whatever the reader keys it as, and the model's command line has always read a property name
 * in any case. Only the property segment folds (ASCII letters, as OrdinalIgnoreCase does for the ASCII property names): what follows is DATA (a group
 * or field name the source wrote), matched exactly, so `json.fields.chapter` still finds nothing where the source wrote `Chapter`.
 * @param {string} path @param {readonly string[]} properties @returns {string}
 */
export function canonicalPath(path, properties) {
  const s = String(path ?? '');
  const dot = s.indexOf('.');
  const first = dot < 0 ? s : s.slice(0, dot);
  if (properties.includes(first)) return s;
  const folded = asciiLower(first);
  for (const property of properties) if (asciiLower(property) === folded) return property + s.slice(first.length);
  return s;
}

/** Code-point order (compareUtf8, as the engine lists paths). */
export function compareCodePoints(a, b) {
  const x = [...a], y = [...b];
  for (let i = 0; i < x.length && i < y.length; ++i) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** A store field's place in the list: its property's declaration order. */
export function fieldOrder(path) {
  const root = path.split('.')[0];
  const i = STORE_FIELDS.findIndex((f) => f.path === root);
  return i < 0 ? 999 : i;
}

/** Code-point order, except that `Headings.<n>` sort by n (Headings.10 after Headings.9). */
export function compareFieldPaths(a, b) {
  const x = HEADING_LEVEL.exec(a), y = HEADING_LEVEL.exec(b);
  if (x && y) return Number(x[1]) - Number(y[1]);
  return compareCodePoints(a, b);
}

/** A store field's facts by the record type's declarations (a map entry takes its map's), or undefined for a path it does not index. */
function storeRule(path) {
  const exact = STORE_FIELDS.find((f) => f.path === path && !f.map);
  if (exact) return exact;
  const dot = path.indexOf('.');
  return dot > 0 ? STORE_FIELDS.find((f) => f.map && f.path === path.slice(0, dot)) : undefined;
}

/** The fields an engine listed, read by the documented rules (the Pledge above). */
export class FieldCatalog {
  constructor() {
    /** @type {Set<string>} each listed path */
    this.paths = new Set();
    /** Whether every page has been read. */
    this.complete = false;
    this.properties = STORE_PROPERTIES;
  }

  /**
   * Adds a page of the engine's listing (the engine API's `fields`).
   * @param {{ paths: string[] }} page
   */
  add(page) {
    for (const path of page.paths ?? []) {
      if (path.startsWith(HEADINGS + '.')) continue;   // listed from the largest stored level instead, every level up to it
      this.paths.add(path);
    }
  }

  /** `path` with its property segment in the casing the store keys it under. */
  canonical(path) { return canonicalPath(path, this.properties); }

  /**
   * The session's `fields()`: every listed path with its facts, and `Headings.1..maxLevel` by stored level.
   * @param {number|null} maxLevel  the largest stored heading level (the engine's `stats.maxLevel`)
   * @returns {import('./session.js').FieldInfo[]}
   */
  list(maxLevel) {
    const out = [];
    for (const path of this.paths) {
      const rule = storeRule(path);
      if (rule) out.push({ path, kind: rule.kind, valueType: rule.valueType, type: ENTRY_TYPE, terms: null });
    }
    const headings = STORE_FIELDS.find((f) => f.path === HEADINGS);
    for (let n = 1; n <= (maxLevel ?? 0) && n <= MAX_LISTED_LEVEL; ++n) {
      out.push({ path: `${HEADINGS}.${n}`, kind: headings.kind, valueType: headings.valueType, type: ENTRY_TYPE, terms: null });
    }
    return out.sort((a, b) => fieldOrder(a.path) - fieldOrder(b.path) || compareFieldPaths(a.path, b.path));
  }

  /**
   * One field's facts: a listed one, or a map entry (`Json.groups`, `Headings.2`) whether or not it is listed yet.
   * @param {string} path @param {number|null} maxLevel @returns {import('./session.js').FieldInfo|undefined}
   */
  field(path, maxLevel) {
    const p = this.canonical(path);
    const listed = this.list(maxLevel).find((f) => f.path === p);
    if (listed) return listed;
    const rule = storeRule(p);
    return rule?.map ? { path: p, kind: rule.kind, valueType: rule.valueType, type: ENTRY_TYPE, terms: null } : undefined;
  }

  /** Whether `path`'s terms are words (tokens, lower-cased): by the rules alone, so it is known before any page is read. */
  isWordField(path) {
    return storeRule(this.canonical(path))?.kind === 'word';
  }
}
