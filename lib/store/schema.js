// The record schema catalog and the SHAPED value layout: ports of RecordSchemaCatalog (AtomicFileDatabase/AtomicFileDatabase/RecordSchemaCatalog.cs), the
// stored TypeSchemaRecord / ObjectPropertyDescriptor model (TypeManager.cs, AtomicFileDatabaseModel/TypeDescriptor.cs), TypeId's path-segment spelling
// (AbstractFileSystem/S3PathSegmentInt.cs) and ShapedRecordValues.Read (AtomicFileDatabase/ShapedRecordValues.cs).
//
// The catalog is a Taco tree of its own on the shared backing, `y/s`, whose pages are LEGACY JSON (layers.js `loadSchemaCatalog` walks it: one leaf
// `y/s/~/@/@.json.gz` from a Release build, a node over many leaves from a Debug one), each leaf
// `{ leafData: { records: [ { key: { typeId, version }, value: TypeSchemaRecord } ] } }`. `new SchemaCatalog(records)` (or `fromLeafPages`, from the
// pages parsed or as text) answers `describe(typeId, version)` with the EXPANDED shape the record codec decodes against: deleted properties dropped, every nested
// (typeId, version) reference replaced by that version's own expanded properties, bounded at depth 8 (TypeManager.MaxSchemaDepth), cached per
// referenced (typeId, version) exactly as the C# caches (the first expansion of a referenced type expands ALL its versions one level deeper).
//
// A shaped record value (record-leaf kind 6) is: a presence bitmap (one bit per shape property, LSB-first within each byte), an exception-bitmap
// flag scalar (1 = a second bitmap follows), then each PRESENT property's value in shape order — its own JSON (length + UTF-8) when its exception
// bit is set, else natively: nullable = a 0/1 scalar first; bool = scalar; string = length + UTF-8; unsigned = scalar; signed = zigzag scalar;
// 128-bit = two scalars (high, low); single/double = 4/8 BIG-endian IEEE 754 bytes; decimal = scalar (scale * 2 + sign), scalar (high 32 bits of
// the unscaled magnitude), scalar (low 64 bits); Guid = 16 bytes in RFC 4122 (big-endian) order; DateTime = zigzag seconds since 1970 + nanoseconds
// (StoredTime, always UTC); DateTimeOffset = that instant + zigzag offset minutes; TimeSpan = zigzag seconds + zigzag nanoseconds of the same sign;
// DateOnly = zigzag days since 1970; TimeOnly = nanoseconds since midnight; blob = length + bytes; a described object = a nested shaped body; a
// one-dimensional array = count + elements;
// anything else (maps, enums, free-form JSON, undescribed objects) = its own JSON.
// Decoded into plain JS values with the SCHEMA's property names, the way System.Text.Json would render the rebuilt JSON: dates as ISO text, GUIDs
// as "D" text, blobs as base64, longs by the long rule (varint.js `toSafe`), decimals and 128-bit integers by `jsonNumber`.
// No Node imports: this module runs unchanged in the browser.

import { ScalarReader, unZigZag, toSafe } from './varint.js';
import { ticksToParts, withoutTrailingZeros } from './sortable.js';

/** How deep expansion follows nested references (RecordSchemaCatalog.MaxExpansionDepth = TypeManager.MaxSchemaDepth). */
export const MAX_EXPANSION_DEPTH = 8;
/** How deep a shaped body may nest (ShapedRecordValues.MaxDepth). */
export const MAX_SHAPED_DEPTH = 24;
/** The name of last resort for a type that cannot name itself (RecordSchemaCatalog.FallbackNamePrefix). */
export const FALLBACK_NAME_PREFIX = 'tree:';
/**
 * The stored name of a record tree's ROW type (Row<T>'s [RecordTypeName]); a tree's row is `row<tree:{treeId}>` (RecordSchemaCatalog.EnvelopeNameForTree).
 * Since format 11 (DESIGN.FlatRecords.md) its properties are the record's own, flat; since format 12 the engine's members among them are only those of
 * the engine classes the record's type declares (ENGINE_CLASSES in codec/record.js).
 */
export const ENVELOPE_NAME = 'row';

/** SimpleDescriptor, by its persisted ordinal. */
export const SIMPLE = Object.freeze(['Bool', 'String', 'Byte', 'I8', 'UI8', 'I16', 'UI16', 'I32', 'UI32', 'I64', 'UI64', 'I128', 'UI128', 'R32', 'R64', 'R128', 'Decimal', 'TimeSpan', 'Date', 'Time', 'DateTime', 'DateTimeOffset', 'Guid', 'Blob', 'Json']);

const SIMPLE_BY_LOWER = new Map(SIMPLE.map((name) => [name.toLowerCase(), name]));

/**
 * A stored simple-type descriptor as its SimpleDescriptor name: stored by NUMBER (its ordinal in SIMPLE) since format 4, when every enum value moved to
 * its number, and by NAME in the stored camelCase (`i64`, `ui8`, `timeSpan`, StoredNaming) before that; both are read. A name is matched ignoring case,
 * which is exact: no two SimpleDescriptor names differ only in case. `Json` (format 5) is any JSON value, stored as its own JSON.
 * @param {number|string} simple
 * @returns {string|undefined}
 */
export function simpleKind(simple) {
  return typeof simple === 'number' ? SIMPLE[simple] : SIMPLE_BY_LOWER.get(String(simple).toLowerCase());
}

const utf8 = new TextDecoder('utf-8');

// ---------------------------------------------------------------------------------------------------------------- JSON with longs kept exact

/**
 * A JSON number token's value under the long rule: an INTEGER token that is not a safe integer stays its exact text; every other token is a
 * Number (so a decimal's scale is not preserved: 1.50 reads as 1.5).
 */
export function jsonNumber(text) {
  const n = Number(text);
  if (/^-?\d+$/.test(text) && !Number.isSafeInteger(n)) return text.replace(/^(-?)0+(?=\d)/, '$1');
  return n;
}

/** JSON.parse, with integer tokens past 2^53 kept as their exact text (the long rule) where the engine exposes the source text. */
export function parseJson(text) {
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context && typeof context.source === 'string') return jsonNumber(context.source);
    return value;
  });
}

// Case-insensitive member access: the engine's JSON is read with PropertyNameCaseInsensitive, so a stored name's casing carries no meaning.
function member(object, name) {
  if (object === null || typeof object !== 'object') return undefined;
  if (name in object) return object[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(object)) if (key.toLowerCase() === lower) return object[key];
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------- S3PathSegmentInt (TypeId)

const SINGLE_BYTE_DIGIT_CHARS = (() => {
  const chars = [];
  for (let c = 0x01; c <= 0x7e; ++c) if (c !== 0x2f) chars.push(c);
  return chars;   // 125 digits: every one-byte code point but NUL, '/' and DEL
})();
const DIGIT_VALUE = (() => {
  const values = new Int16Array(128).fill(-1);
  SINGLE_BYTE_DIGIT_CHARS.forEach((c, i) => { values[c] = i; });
  return values;
})();
const POSITIVE_SINGLE = 48;   // 0x30..0x5f spell 0..47
const NEGATIVE_SINGLE = 15;   // 0x20..0x2e spell -15..-1
const POWERS_OF_125 = (() => { const p = [1n]; for (let i = 1; i < 10; ++i) p.push(p[i - 1] * 125n); return p; })();

/**
 * Decodes a TypeId's path-segment spelling (S3PathSegmentInt.DecodeInt64) — how a TypeId is written in JSON.
 * @returns {number|string} the long rule
 */
export function decodeTypeIdSegment(segment) {
  if (segment.length === 0) return -1;   // TypeId.FromS3PathSegment: an empty segment is TypeId.Unknown
  const bytes = new TextEncoder().encode(segment);
  const lead = bytes[0];
  if (lead >= 0x30 && lead <= 0x5f) return lead - 0x30;
  if (lead >= 0x20 && lead <= 0x2f) return lead - 0x2f;
  if (lead < 0x20) {
    const digits = 0x20 - lead;
    if (bytes.length < digits) throw new RangeError('The specified UTF8 string encoded integer is incomplete!');
    let build = 1n;
    for (let c = 1; c <= digits; ++c) {
      build = (build - 1n) * 125n;
      build -= BigInt(124 - DIGIT_VALUE[bytes[c]]);
    }
    return toSafe(BigInt.asIntN(64, build - BigInt(NEGATIVE_SINGLE) - 1n));
  }
  const digits = lead - 0x5f;
  if (bytes.length < digits) throw new RangeError('The specified UTF8 string encoded integer is incomplete!');
  let build = 0n;
  for (let c = 1; c <= digits; ++c) build = build * 125n + BigInt(DIGIT_VALUE[bytes[c]]);
  return toSafe(BigInt.asIntN(64, build + BigInt(POSITIVE_SINGLE)));
}

/**
 * The numeric type id a stored schema record or key names. ABSENT IS 0: the engine's serializer omits a property at its default, and TypeId 0 is the
 * default, so the schema of type number 0 -- the first type a store registered (an imported store's first table, or a sphere) -- carries no `typeId`.
 * @returns {number|string} the long rule
 */
export function typeIdOfSchema(record) {
  const raw = member(record, 'typeId');
  if (raw === undefined || raw === null) return 0;
  return typeof raw === 'string' ? decodeTypeIdSegment(raw) : toSafe(BigInt(raw));
}

/** Encodes a TypeId's numeric value as its path segment (S3PathSegmentInt.EncodeInt64). */
export function encodeTypeIdSegment(value) {
  let v = BigInt(value);
  const nonNegative = v >= 0n;
  if (nonNegative) {
    if (v < BigInt(POSITIVE_SINGLE)) return String.fromCharCode(0x30 + Number(v));
    v -= BigInt(POSITIVE_SINGLE);
  } else {
    if (v >= -BigInt(NEGATIVE_SINGLE)) return String.fromCharCode(0x2f + Number(v));
    v = -v - BigInt(NEGATIVE_SINGLE);
  }
  let digits = POWERS_OF_125.length - 1;
  while (digits > 0 && v < POWERS_OF_125[digits]) --digits;
  const out = [nonNegative ? 0x60 + digits : 0x1f - digits];
  for (let i = digits; i >= 0; --i) {
    const digit = v / POWERS_OF_125[i];
    v -= digit * POWERS_OF_125[i];
    out.push(SINGLE_BYTE_DIGIT_CHARS[nonNegative ? Number(digit) : 125 - Number(digit)]);
  }
  return String.fromCharCode(...out);
}

// ---------------------------------------------------------------------------------------------------------------- the catalog

/**
 * The stored schema versions of every registered type, and the expanded shapes the record codec decodes against.
 */
export class SchemaCatalog {
  /**
   * @param {Iterable<object|string>} pages the catalog tree's LEAF pages (parsed JSON or text), in any order
   */
  static fromLeafPages(pages) {
    const records = [];
    for (const page of pages) {
      const node = typeof page === 'string' ? (page.length > 2 ? parseJson(page) : null) : page;
      const leaf = member(node, 'leafData');
      for (const entry of member(leaf, 'records') ?? []) records.push(member(entry, 'value'));
    }
    return new SchemaCatalog(records);
  }

  /** @param {Iterable<object>} schemaRecords TypeSchemaRecord objects as stored */
  constructor(schemaRecords) {
    this.byType = new Map();   // numeric type id (as a string key) -> { persistentName, versions: Map<version, record> }
    this.byName = new Map();
    for (const record of schemaRecords) {
      if (!record) continue;
      const typeId = String(typeIdOfSchema(record));
      const version = Number(member(record, 'version'));
      const persistentName = member(record, 'persistentName');
      let type = this.byType.get(typeId);
      if (!type) {
        type = { typeId, persistentName, versions: new Map() };
        this.byType.set(typeId, type);
        this.byName.set(persistentName, typeId);
      }
      type.versions.set(version, record);
    }
    this.referenceCache = new Map();   // `${typeId}/${version}` -> expanded properties (RecordSchemaCatalog._byReference)
    this.treeCache = new Map();
  }

  /** Every type: `{ typeId, persistentName, versions: number[] }`, in type-id order. */
  types() {
    return [...this.byType.values()]
      .sort((a, b) => Number(BigInt(a.typeId) - BigInt(b.typeId)))
      .map((t) => ({ typeId: toSafe(BigInt(t.typeId)), persistentName: t.persistentName, versions: [...t.versions.keys()].sort((a, b) => a - b) }));
  }

  /** The numeric type id of a persistent name, or null. */
  typeIdOf(persistentName) {
    const id = this.byName.get(persistentName);
    return id === undefined ? null : toSafe(BigInt(id));
  }

  /** The TypeSchemaRecord as stored (unexpanded), or null. */
  storedRecord(typeId, version) {
    return this.byType.get(String(typeId))?.versions.get(Number(version)) ?? null;
  }

  /**
   * The EXPANDED property list of (typeId, version): what a shaped value of that version is decoded against. Null when the catalog lacks it.
   * @returns {Array<object>|null}
   */
  describe(typeId, version) {
    const record = this.storedRecord(typeId, version);
    if (!record) return null;
    return this.#expand(member(record, 'properties') ?? [], 0);
  }

  /**
   * Which envelope type a RECORD tree's pages are shaped against. The store does not record this — the engine knows it from the CLR type the
   * collection was opened with — so this is WebAtomicFileDatabaseExplorer's rule: the envelope named for the tree outright (`row<tree:{treeId}>`, every row a store of format 12 holds), else the
   * envelope whose unnameable nested members were named from the tree (a property referencing a type named `tree:{treeId}#...`), else the only
   * envelope in the catalog.
   * @param {string} treeId the family folder segment (RootId path segment) of the record tree, e.g. "0"
   * @returns {number|string|null} the envelope's type id
   */
  envelopeForTree(treeId) {
    const direct = `${ENVELOPE_NAME}<${FALLBACK_NAME_PREFIX}${treeId}>`;
    if (this.byName.has(direct)) return this.typeIdOf(direct);
    const nestedPrefix = `${FALLBACK_NAME_PREFIX}${treeId}#`;
    const nestedIds = new Set([...this.byType.values()].filter((t) => t.persistentName.startsWith(nestedPrefix)).map((t) => t.typeId));
    const envelopes = [...this.byType.values()].filter((t) => t.persistentName.startsWith(`${ENVELOPE_NAME}<`));
    for (const envelope of envelopes) {
      for (const record of envelope.versions.values()) {
        if (referencesAny(member(record, 'properties') ?? [], nestedIds, 0)) return toSafe(BigInt(envelope.typeId));
      }
    }
    return envelopes.length === 1 ? toSafe(BigInt(envelopes[0].typeId)) : null;
  }

  /**
   * The expanded shape a record tree's page of schema `version` names (RecordSchemaCatalog.TryGetShape), or null.
   * @param {string} treeId
   * @param {number} version
   */
  shapeForTree(treeId, version) {
    const key = `${treeId}/${version}`;
    if (this.treeCache.has(key)) return this.treeCache.get(key);
    const envelope = this.envelopeForTree(treeId);
    const shape = envelope === null ? null : this.describe(envelope, version);
    this.treeCache.set(key, shape);
    return shape;
  }

  // RecordSchemaCatalog.ExpandAsync: deleted properties dropped here, once, so every reader sees the writer's slots.
  #expand(stored, depth) {
    const out = [];
    for (const property of stored) {
      if (member(property, 'isDeleted')) continue;
      out.push({ ...property, propertyName: member(property, 'propertyName'), propertyValueType: this.#expandValue(member(property, 'propertyValueType') ?? {}, depth) });
    }
    return out;
  }

  // RecordSchemaCatalog.ExpandValueAsync.
  #expandValue(descriptor, depth) {
    if (depth >= MAX_EXPANSION_DEPTH) return descriptor;
    const array = member(descriptor, 'array');
    if (array) return { ...descriptor, array: { ...array, arrayValueType: this.#expandValue(member(array, 'arrayValueType') ?? {}, depth + 1) } };
    const object = member(descriptor, 'object');
    const referenced = object ? member(object, 'objectTypeId') : undefined;
    const version = object ? member(object, 'objectTypeVersion') : undefined;
    if (!object || referenced === undefined || referenced === null || version === undefined || version === null) return descriptor;
    return { ...descriptor, object: { ...object, objectProperties: this.#shapeOf(String(decodeTypeIdSegment(referenced)), Number(version), depth) } };
  }

  // RecordSchemaCatalog.ShapeOfAsync: the first request for a referenced type expands EVERY stored version of it one level deeper and caches them.
  #shapeOf(typeId, version, depth) {
    const key = `${typeId}/${version}`;
    if (this.referenceCache.has(key)) return this.referenceCache.get(key);
    let shape = [];
    const type = this.byType.get(typeId);
    for (const [storedVersion, record] of [...(type?.versions ?? new Map())].sort((a, b) => a[0] - b[0])) {
      const loaded = this.#expand(member(record, 'properties') ?? [], depth + 1);
      const cacheKey = `${typeId}/${storedVersion}`;
      if (!this.referenceCache.has(cacheKey)) this.referenceCache.set(cacheKey, loaded);
      if (storedVersion === version) shape = loaded;
    }
    return shape;
  }
}

// Whether a stored property list references one of `ids` anywhere (bounded by the expansion depth).
function referencesAny(properties, ids, depth) {
  if (depth > MAX_EXPANSION_DEPTH) return false;
  for (const property of properties) {
    if (valueReferences(member(property, 'propertyValueType'), ids, depth)) return true;
  }
  return false;
}

function valueReferences(descriptor, ids, depth) {
  if (!descriptor || depth > MAX_EXPANSION_DEPTH) return false;
  const object = member(descriptor, 'object');
  if (object) {
    const referenced = member(object, 'objectTypeId');
    if (referenced !== undefined && referenced !== null && ids.has(String(decodeTypeIdSegment(referenced)))) return true;
    if (referencesAny(member(object, 'objectProperties') ?? [], ids, depth + 1)) return true;
  }
  const array = member(descriptor, 'array');
  if (array && valueReferences(member(array, 'arrayValueType'), ids, depth + 1)) return true;
  const map = member(descriptor, 'map');
  if (map && valueReferences(member(map, 'mapValueType'), ids, depth + 1)) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------------------------- member defaults

/**
 * `value` with each member it is stored without given the default its schema version records (`default`, since 2026-12-07): a record holding a
 * member's default is stored without it, so it reads back as that version's default (RecordDefaults, finding 228). The same holds at every depth the
 * shape describes: an object a member holds, directly or as a list's elements or a map's values, by its own members' defaults (to a depth of 32). A
 * version that records none for a member means the zero of its type, which a reader shows as the member's absence, as before. Changes `value` in place;
 * anything but an object is returned as it is.
 * @param {unknown} value a decoded record (a record family's row)
 * @param {Array<object>|null|undefined} shape the expanded shape of the version the record was written under
 * @returns {unknown} `value`
 */
export function withDefaults(value, shape) {
  return objectWithDefaults(value, shape, 0);
}

const DEFAULTS_DEPTH = 32;

function objectWithDefaults(value, shape, depth) {
  if (!Array.isArray(shape) || depth >= DEFAULTS_DEPTH || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const byName = new Map(Object.keys(value).map((key) => [key.toLowerCase(), key]));
  for (const property of shape) {
    const name = member(property, 'propertyName');
    if (typeof name !== 'string' || member(property, 'isDeleted')) continue;
    const key = byName.get(name.toLowerCase());
    if (key !== undefined) valueWithDefaults(value[key], member(property, 'propertyValueType'), depth + 1);
    else {
      const initial = member(property, 'default');
      if (initial !== undefined) value[name] = initial;
    }
  }
  return value;
}

function valueWithDefaults(value, descriptor, depth) {
  if (value === null || typeof value !== 'object' || depth >= DEFAULTS_DEPTH) return;
  const object = member(descriptor, 'object');
  const array = member(descriptor, 'array');
  const map = member(descriptor, 'map');
  if (object && !Array.isArray(value)) objectWithDefaults(value, member(object, 'objectProperties'), depth);
  else if (array && Array.isArray(value)) for (const element of value) valueWithDefaults(element, member(array, 'arrayValueType'), depth + 1);
  else if (map && !Array.isArray(value)) for (const entry of Object.values(value)) valueWithDefaults(entry, member(map, 'mapValueType'), depth + 1);
}

// ---------------------------------------------------------------------------------------------------------------- the shaped layout

/**
 * Decodes one shaped record body (ShapedRecordValues.Read) against its expanded shape.
 * @param {Uint8Array} body the value block after its kind scalar
 * @param {Array<object>} shape an expanded property list (`SchemaCatalog.describe` / `shapeForTree`)
 * @returns {object} the record, with the schema's property names
 */
export function decodeShaped(body, shape) {
  const reader = new ScalarReader(body);
  return readObject(reader, shape, 0);
}

function readObject(reader, shape, depth) {
  if (depth >= MAX_SHAPED_DEPTH) throw new RangeError(`A shaped record nests deeper than ${MAX_SHAPED_DEPTH} levels, which this format does not produce.`);
  const bitmapBytes = (shape.length + 7) >> 3;
  const presence = reader.raw(bitmapBytes);
  const exceptions = reader.big() === 1n ? reader.raw(bitmapBytes) : null;
  const out = {};
  for (let i = 0; i < shape.length; ++i) {
    if ((presence[i >> 3] & (1 << (i & 7))) === 0) continue;   // absent when written: the serializer omitted its default
    const name = shape[i].propertyName;
    if (exceptions && (exceptions[i >> 3] & (1 << (i & 7))) !== 0) {
      out[name] = readRawValue(reader);
      continue;
    }
    out[name] = readValue(reader, shape[i].propertyValueType ?? {}, depth);
  }
  return out;
}

function readValue(reader, descriptor, depth) {
  if (member(descriptor, 'nullable') && reader.big() === 0n) return null;
  const simple = member(descriptor, 'simple');
  if (simple !== undefined && simple !== null) return readSimple(reader, simple);
  const object = member(descriptor, 'object');
  const properties = object ? liveProperties(object) : EMPTY;
  if (object && properties.length > 0) return readObject(reader, properties, depth + 1);
  const array = member(descriptor, 'array');
  if (array && Number(member(array, 'arrayDimensions')) === 1) {
    const count = reader.count();
    const out = new Array(count);
    for (let i = 0; i < count; ++i) out[i] = readValue(reader, member(array, 'arrayValueType') ?? {}, depth + 1);
    return out;
  }
  // The writer could only have reached here through the raw path, so the body holds the JSON itself.
  return readRawValue(reader);
}

// A nested object's undeleted properties, worked out once per descriptor (the catalog's objects live as long as the session) instead of once per
// value: a page of 23,000 records must not build a fresh property list for every nested object of every record it decodes.
const EMPTY = Object.freeze([]);
const liveCache = new WeakMap();
function liveProperties(object) {
  let live = liveCache.get(object);
  if (!live) {
    live = (member(object, 'objectProperties') ?? []).filter((p) => !member(p, 'isDeleted'));
    liveCache.set(object, live);
  }
  return live;
}

function readRawValue(reader) {
  return parseJson(utf8.decode(reader.raw(reader.count())));
}

function readSimple(reader, simple) {
  const kind = simpleKind(simple);
  switch (kind) {
    case 'Bool': return reader.big() !== 0n;
    case 'String': return utf8.decode(reader.raw(reader.count()));
    case 'Byte': case 'UI8': case 'UI16': case 'UI32': case 'UI64': return toSafe(reader.big());
    case 'I8': case 'I16': case 'I32': case 'I64': return toSafe(unZigZag(reader.big()));
    case 'I128': case 'UI128': {
      const wide = (reader.big() << 64n) | reader.big();
      return jsonNumber((kind === 'I128' ? BigInt.asIntN(128, wide) : wide).toString());
    }
    case 'R32': return shortestSingle(new DataView(copy(reader.raw(4))).getFloat32(0, false));
    case 'R64': return new DataView(copy(reader.raw(8))).getFloat64(0, false);
    case 'R128': case 'Decimal': {
      const head = reader.big();
      const high = reader.big();
      const low = reader.big();
      return jsonNumber(decimalText(head, high, low));
    }
    case 'Guid': return guidText(reader.raw(16));
    case 'DateTime': return storedTimeText(readInstantTicks(reader));
    case 'DateTimeOffset': {
      const ticks = readInstantTicks(reader);
      const minutes = Number(unZigZag(reader.big()));
      return isoDateTime(ticks + BigInt(minutes) * 600_000_000n) + offsetText(minutes);   // the clock reading at the value's own offset
    }
    case 'TimeSpan': {
      const seconds = unZigZag(reader.big());
      const nanoseconds = unZigZag(reader.big());
      return timeSpanText(seconds * TICKS_PER_SECOND + nanoseconds / NANOSECONDS_PER_TICK);
    }
    case 'Date': {
      const p = ticksToParts((unZigZag(reader.big()) + UNIX_EPOCH_DAY_NUMBER) * 864_000_000_000n);
      return `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}`;
    }
    case 'Time': {
      // ISO 8601's time of day at the stored precision (nanoseconds), the fraction's trailing zeros dropped and no fraction when it is zero: no digits
      // that say nothing, and none of the stored precision lost to another language's unit.
      const nanoseconds = reader.big();
      if (nanoseconds >= NANOSECONDS_PER_DAY) throw new RangeError(`A stored time of day has ${nanoseconds} nanoseconds, past the day's end.`);
      const seconds = nanoseconds / 1_000_000_000n;
      const fraction = String(nanoseconds % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
      return `${pad(seconds / 3600n, 2)}:${pad((seconds / 60n) % 60n, 2)}:${pad(seconds % 60n, 2)}${fraction ? `.${fraction}` : ''}`;
    }
    case 'Blob': return base64(reader.raw(reader.count()));
    case 'Json': return readRawValue(reader);   // any JSON value, kept as its own JSON (format 5)
    default: throw new RangeError(`A shaped record names value kind ${simple}, which this build cannot decode.`);
  }
}

const pad = (n, width) => String(n).padStart(width, '0');

function copy(bytes) { return bytes.slice().buffer; }

// A float as System.Text.Json writes it: the shortest text that round-trips to the same single, read back as a double.
function shortestSingle(f) {
  if (!Number.isFinite(f) || f === 0) return f;
  for (let precision = 1; precision <= 9; ++precision) {
    const candidate = Number(f.toPrecision(precision));
    if (Math.fround(candidate) === f) return candidate;
  }
  return f;
}

// StoredTime's units, and the epochs the date arithmetic below (sortable.js ticksToParts, in 100 ns units from year 1) is anchored to.
const TICKS_PER_SECOND = 10_000_000n;
const NANOSECONDS_PER_TICK = 100n;
const NANOSECONDS_PER_DAY = 86_400_000_000_000n;
const UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const UNIX_EPOCH_DAY_NUMBER = 719_162n;

// A stored instant (StoredTime): zigzag seconds since 1970, then nanoseconds; returned in 100 ns units from year 1 for ticksToParts.
function readInstantTicks(reader) {
  const seconds = unZigZag(reader.big());
  const nanoseconds = reader.big();
  if (nanoseconds >= 1_000_000_000n) throw new RangeError(`A stored time has ${nanoseconds} nanoseconds, outside 0 to 999,999,999.`);
  return UNIX_EPOCH_TICKS + seconds * TICKS_PER_SECOND + nanoseconds / NANOSECONDS_PER_TICK;
}

// StoredTime.ToText: RFC 3339 in UTC, the fraction trimmed of trailing zeros (2026-11-20; before, always seven digits).
function storedTimeText(ticks) {
  const p = ticksToParts(BigInt.asUintN(64, ticks));
  return withoutTrailingZeros(`${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}T${pad(p.hour, 2)}:${pad(p.minute, 2)}:${pad(p.second, 2)}.${pad(p.fraction, 7)}Z`);
}

// A stored decimal: scalar (scale * 2 + sign), then the unscaled magnitude's high 32 bits and low 64 bits.
function decimalText(head, high, low) {
  const magnitude = (high << 64n) | low;
  const scale = Number(head >> 1n);
  const negative = (head & 1n) === 1n;
  let digits = magnitude.toString();
  if (scale > 0) {
    digits = digits.padStart(scale + 1, '0');
    digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  }
  return (negative ? '-' : '') + digits;
}

// RFC 4122 order: the sixteen bytes in the order the "D" form spells them.
function guidText(b) {
  const hex = (i) => b[i].toString(16).padStart(2, '0');
  return `${hex(0)}${hex(1)}${hex(2)}${hex(3)}-${hex(4)}${hex(5)}-${hex(6)}${hex(7)}-${hex(8)}${hex(9)}-${hex(10)}${hex(11)}${hex(12)}${hex(13)}${hex(14)}${hex(15)}`;
}

// "yyyy-MM-ddTHH:mm:ss" plus the fraction with trailing zeros trimmed (System.Text.Json's trimmed round-trip form).
function isoDateTime(ticks) {
  const p = ticksToParts(BigInt.asUintN(64, ticks));
  const fraction = p.fraction === 0 ? '' : `.${pad(p.fraction, 7).replace(/0+$/, '')}`;
  return `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}T${pad(p.hour, 2)}:${pad(p.minute, 2)}:${pad(p.second, 2)}${fraction}`;
}

function offsetText(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const m = Math.abs(minutes);
  return `${sign}${pad(Math.floor(m / 60), 2)}:${pad(m % 60, 2)}`;
}

// StoredTime.ToText(TimeSpan): an ISO 8601 duration, days the largest unit, the fraction trimmed, a leading minus when negative, PT0S for zero.
export function timeSpanText(ticks) {
  if (ticks === 0n) return 'PT0S';
  const negative = ticks < 0n;
  const t = negative ? -ticks : ticks;
  const days = t / 864_000_000_000n;
  const hours = (t / 36_000_000_000n) % 24n;
  const minutes = (t / 600_000_000n) % 60n;
  const seconds = (t / 10_000_000n) % 60n;
  const fraction = t % 10_000_000n;
  let text = `${negative ? '-' : ''}P${days > 0n ? `${days}D` : ''}`;
  if (hours > 0n || minutes > 0n || seconds > 0n || fraction > 0n) {
    text += 'T';
    if (hours > 0n) text += `${hours}H`;
    if (minutes > 0n) text += `${minutes}M`;
    if (seconds > 0n || fraction > 0n) text += `${seconds}${fraction > 0n ? `.${String(fraction).padStart(7, '0').replace(/0+$/, '')}` : ''}S`;
  }
  return text;
}

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Exposed for the record codec's envelope split.
export { member as memberIgnoringCase };
