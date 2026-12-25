// The store's CUSTOMER-DEFINED TABLES and its two derived ones, read as the model's Tables view reads them (AtomicFileDatabaseExplorer/Data/ExplorerSession.cs:
// GetTableSummariesAsync, GetTableColumnsAsync, EnumerateTableRowsAsync, GetIndexSummariesAsync, EnumerateTableTermsAsync, EnumerateTermRowsAsync,
// GetTableRecordAsync, CountTableRecordsAsync, the `(schemas)` and `(trees)` tables), over the store's own files.
//
// A CUSTOMER-DEFINED TABLE IS A TYPE WHOSE STORED SCHEMA REBUILDS (StoredTableSchema.TryRebuildAsync): its tree's row type `row<tree:{segment}>`, whose
// properties, less the members of the engine classes it declares (format 12, DESIGN.FlatRecords.md), are the table's fields. Its records are its own record family; its index is its own
// index family, or -- for a member of a SPHERE (DESIGN.IdSpacesAndIndexSets.md) -- the sphere's, every key of which begins with the member type's number,
// the owner prefix (PropertyShortcuts.EncodePortion). A field the member posts ONLY to a sphere-wide path has no key of its own and lists nothing here, as
// the model's listing does.
//
// What a value LOOKS like is not decided here: a row is its fields' SELECTED TEXT (each value's text as the record JSON writes it, as the model's rows carry
// a selected value: RecordSelection.Properties, TableValueFormat.SelectedText), which the Tables panel draws by its column's kind (src/web/panels/tables/cells.js, TableValueFormat); a term is its STORED text with the kind that decodes it
// (src/web/core/termdisplay.js, TermDisplay). So this module and the engine agree on data, and the panel and the model agree on looks.
// No DOM, no static Node import: it runs unchanged in Node and the browser.

import * as compact from './compactnumber.js';
import { familySegment, parseFamilySegment, ROOT_KINDS } from './family.js';
import { IndexSortable } from './sortable.js';
import { countRuns, expandIds } from './codec/indexset.js';
import { appendRuns, probedExtensions, mergedRange, mergedGet } from './layers.js';
import { READ_DEPTH, Tree, segmentOfString } from './taco.js';
import { tryUnrotate } from './wildcard.js';
import { signalOf, throwIfAborted } from './files.js';
import { decodeTypeIdSegment, memberIgnoringCase, timeSpanText } from './schema.js';
import { ENGINE_CLASSES } from './codec/record.js';
import { toStoredIgnoreCaseKey } from '../shared/storedcase.js';
import { lengthLowerBound, DOCUMENT_LENGTH_PROPERTY_PATH, DOCUMENT_LENGTH_SEPARATOR } from './doclength.js';
import { ENTRY_TYPE } from '../session/fields.js';

/** The name the store's schemas appear under in the table list (ExplorerSession.SchemasTableName). */
export const SCHEMAS_TABLE = '(schemas)';
/** The name the store's trees appear under (ExplorerSession.TreesTableName). */
export const TREES_TABLE = '(trees)';
/** The corpus's own collection (FileCorpusLayout.EntryTypeName): the corpus row, never a customer-defined table. */
export const CORPUS_COLLECTION = 'f';
/** The prefix of a sphere's entry in the type register (SphereMembership.RegisteredNamePrefix): a sphere is not a collection. */
export const SPHERE_PREFIX = '~sphere.';
/** The prefix of a time series' entry in the type register (TimeSeries.RegisteredNamePrefix): a time series is not a collection either. */
export const TIME_SERIES_PREFIX = '~timeSeries.';
/** The most indexes one listing reports (TablesView.IndexSummaryLimit). */
export const MAX_LISTED_INDEXES = 500;
/** What an index is called when nothing declared otherwise (ExplorerSession.OrderedIndexKind), and the two declared kinds. */
export const INDEX_KIND = Object.freeze({ ordered: 'ordered', words: 'words', values: 'values' });

const TERM_SEPARATOR = '\u0001';
const PAST_SEPARATOR = '\u0002';
const POSTING_SEPARATOR = '\u0000';
const ENVELOPE_PREFIX = 'row<tree:';
const DATA_PROPERTY = 'data';
const MAX_SCHEMA_DEPTH = 8;                 // TypeManager.MaxSchemaDepth: a deeper description was stored opaquely
const MAX_PATHS = 1 << 16;                  // distinct paths one index walk visits at most
const MAX_TERM_KEYS = 4_000_000;            // index keys one term walk examines at most; past it the walk FAILS rather than answer from part of a field
const MAX_EXPAND_IDS = 5_000_000;
const MAX_ROTATION_FIELDS = 1 << 16;        // RecordCollection.MaxWildcardFields
const MAX_TREE_PROBES = 1 << 16;            // (trees): roots probed at most

// TextIndexOptions (AtomicFileDatabaseModel/IndexModel.cs): flags.
const TEXT_WHOLE = 1;
const TEXT_WORDS = 2;
// FieldImportance by stored number (IndexModel.cs).
const IMPORTANCE = Object.freeze({ '-2': 'Hidden', '-1': 'Low', 0: 'Normal', 1: 'High', 2: 'Defining' });

/** A table the store holds but this reader could not rebuild (the model's "unreadable"), with the reason. */
export class TableUnreadableError extends Error {
  constructor(message) { super(message); this.name = 'TableUnreadableError'; }
}

// ---------------------------------------------------------------------------------------------------------------- what a stored value type IS

// SimpleDescriptor by stored number (TypeManager's map; schema.js SIMPLE is the same list).
const SIMPLE_NAMES = Object.freeze(['Bool', 'String', 'Byte', 'I8', 'UI8', 'I16', 'UI16', 'I32', 'UI32', 'I64', 'UI64', 'I128', 'UI128', 'R32', 'R64', 'R128', 'Decimal', 'TimeSpan', 'Date', 'Time', 'DateTime', 'DateTimeOffset', 'Guid', 'Blob', 'Json']);
function simpleName(simple) { return typeof simple === 'number' ? SIMPLE_NAMES[simple] : String(simple); }

// The CLR type StoredTableSchema.SimpleClrType rebuilds, as RecordFieldType.GetSimpleType names it (RecordScalarKind), null where it names none.
const SCALAR_OF_SIMPLE = Object.freeze({
  Bool: 'Boolean', String: 'String', Byte: 'Byte', I8: 'SignedByte', UI8: 'Byte', I16: 'Short', UI16: 'UnsignedShort', I32: 'Integer', UI32: 'UnsignedInteger',
  I64: 'Long', UI64: 'UnsignedLong', R32: 'Single', R64: 'Double', R128: 'Double', Decimal: 'Decimal', TimeSpan: 'TimeSpan', Date: 'DateOnly', Time: 'TimeOnly',
  DateTime: 'DateTime', DateTimeOffset: 'DateTimeOffset', Guid: 'Guid',
});

// ExplorerSession.KindOf over the rebuilt CLR type (TableValueFormat.Kind names).
const KIND_OF_SIMPLE = Object.freeze({
  String: 'Text', Bool: 'Boolean', Date: 'Date', DateTime: 'DateTime', DateTimeOffset: 'DateTime', Time: 'Time', TimeSpan: 'Duration',
  Byte: 'Integer', I8: 'Integer', UI8: 'Integer', I16: 'Integer', UI16: 'Integer', I32: 'Integer', UI32: 'Integer', I64: 'Integer', UI64: 'Integer',
  R32: 'Number', R64: 'Number', R128: 'Number', Decimal: 'Number', Blob: 'Binary',
});

// The database's own converter types an opaque object description may name (TypeManager._OptionConverterTypes), and whether each is a class.
const CONVERTER_TYPES = Object.freeze({ 'geo-coordinate': false, embedding: true, 'sparse-embedding': true, 'full-text-value': true, 'name-text-value': true, 'blob-reference': true });

/** The engine's own blob sphere's entry in the type register (BlobSphereRoute.RegisteredName, format 17): kept by the engine for its chunk cleaner, never a table. */
export const BLOB_SPHERE = '~sphere.~blobs';

/**
 * One stored value descriptor, classified: `{ shape, simple?, kind, scalarKind, nullable, enumNames?, element?, fields? }` -- `shape` one of simple / enum /
 * map / array / object / converter; `kind` the column kind (ExplorerSession.KindOf); `scalarKind` the RecordScalarKind of it or its element
 * (ExplorerSession.ScalarKindOf), null where there is none. Throws TableUnreadableError where the model's rebuild throws NotSupportedException.
 */
function classify(catalog, descriptor, where, depth) {
  if (depth > MAX_SCHEMA_DEPTH) throw new TableUnreadableError(`'${where}' nests deeper than ${MAX_SCHEMA_DEPTH} levels and cannot be rebuilt.`);
  const nullable = memberIgnoringCase(descriptor, 'nullable') === true;
  const simple = memberIgnoringCase(descriptor, 'simple');
  if (simple !== undefined && simple !== null) {
    const name = simpleName(simple);
    if (!SIMPLE_NAMES.includes(name)) throw new TableUnreadableError(`'${where}' has stored scalar kind ${simple}, which has no customer-defined table mapping.`);
    return { shape: 'simple', simple: name, kind: KIND_OF_SIMPLE[name] ?? 'Unknown', scalarKind: SCALAR_OF_SIMPLE[name] ?? null, nullable };
  }
  const enumType = memberIgnoringCase(descriptor, 'enum');
  if (enumType) {
    const map = memberIgnoringCase(enumType, 'enumValueMap') ?? [];
    const enumNames = new Map(map.map((v, i) => [Number(memberIgnoringCase(v, 'integerValue') ?? i), String(memberIgnoringCase(v, 'stringValue') ?? memberIgnoringCase(v, 'enumValueName'))]));
    return { shape: 'enum', kind: 'Unknown', scalarKind: null, nullable, enumNames };
  }
  const map = memberIgnoringCase(descriptor, 'map');
  if (map) return { shape: 'map', kind: 'Object', scalarKind: null, nullable, element: classify(catalog, memberIgnoringCase(map, 'mapValueType') ?? {}, `${where}{value}`, depth + 1) };
  const array = memberIgnoringCase(descriptor, 'array');
  if (array) {
    const element = classify(catalog, memberIgnoringCase(array, 'arrayValueType') ?? {}, `${where}[]`, depth + 1);
    // A list answers for its elements (ScalarKindOf): each element is indexed the way a lone value is.
    return { shape: 'array', kind: 'Array', scalarKind: element.scalarKind, nullable, element };
  }
  const object = memberIgnoringCase(descriptor, 'object');
  if (object) {
    const typeId = memberIgnoringCase(object, 'objectTypeId');
    const version = memberIgnoringCase(object, 'objectTypeVersion');
    const typeName = String(memberIgnoringCase(object, 'objectTypeName') ?? '');
    if ((typeId === undefined || typeId === null) && Object.prototype.hasOwnProperty.call(CONVERTER_TYPES, typeName)) {
      return { shape: 'converter', kind: CONVERTER_TYPES[typeName] ? 'Object' : 'Unknown', scalarKind: null, nullable };
    }
    if (typeId === undefined || typeId === null || version === undefined || version === null) {
      throw new TableUnreadableError(`'${where}' is stored as an OPAQUE object (no registered shape), so the table cannot be rebuilt from its stored schema alone.`);
    }
    const nested = catalog.storedRecord(String(decodeTypeIdSegment(typeId)), Number(version));
    if (!nested) throw new TableUnreadableError(`'${where}' references schema version ${version} of a type the store does not hold.`);
    return { shape: 'object', kind: 'Object', scalarKind: null, nullable, fields: fieldsOf(catalog, nested, depth + 1) };
  }
  throw new TableUnreadableError(`'${where}' has no describable stored type, so the table cannot be rebuilt from its stored schema alone.`);
}

/**
 * A stored schema version's live fields (StoredTableSchema.DescriptorFromSchemaAsync): `{ name, value, indexed, unique, textOptions, importance, sphereWide,
 * alsoOwn, flattenedFrom, any, autodetect }`, `name` the stored (wire) name, in declared order.
 */
function fieldsOf(catalog, schema, depth, engine = false) {
  const persistentName = String(memberIgnoringCase(schema, 'persistentName') ?? '');
  const fields = [];
  for (const property of memberIgnoringCase(schema, 'properties') ?? []) {
    if (memberIgnoringCase(property, 'isDeleted')) continue;   // a rebuilt table declares the CURRENT shape
    const name = String(memberIgnoringCase(property, 'propertyName'));
    // A member of an ENGINE CLASS the table declares is not one of its fields (StoredTableSchema, format 12).
    if (depth === 0 && isEngineClassMember(property) !== engine) continue;
    fields.push({
      name,
      value: classify(catalog, memberIgnoringCase(property, 'propertyValueType') ?? {}, `${persistentName}.${name}`, depth),
      indexed: memberIgnoringCase(property, 'indexed') ?? true,
      unique: memberIgnoringCase(property, 'unique') ?? false,
      textOptions: Number(memberIgnoringCase(property, 'textOptions') ?? 0),
      importance: IMPORTANCE[Number(memberIgnoringCase(property, 'importance') ?? 0)] ?? 'Normal',
      sphereWide: memberIgnoringCase(property, 'sphereWide') ?? null,
      alsoOwn: memberIgnoringCase(property, 'alsoOwn') === true,
      flattenedFrom: memberIgnoringCase(property, 'flattenedFrom') ?? null,
      // (2026-11-11) whether its values are posted in the ANY index, and its text's typed values indexed (DESIGN.OpenRecords.md): what a log search reads
      any: memberIgnoringCase(property, 'any') === true,
      autodetect: memberIgnoringCase(property, 'autodetect') === true,
    });
  }
  return fields;
}

/** Whether a stored property came from one of the engine's classes the record flattens (EngineMembers.EngineClassFlattenedAs). */
function isEngineClassMember(property) {
  return ENGINE_CLASSES.includes(String(memberIgnoringCase(property, 'flattenedFrom') ?? ''));
}

/** The latest stored version of `typeId`, or null. */
function latestSchema(catalog, typeId) {
  const type = catalog.types().find((t) => String(t.typeId) === String(typeId));
  return type && type.versions.length ? catalog.storedRecord(typeId, type.versions[type.versions.length - 1]) : null;
}

/**
 * The table type `typeNumber`'s tree rebuilds to (StoredTableSchema.TryRebuildAsync): `{ fields, sphere, space }`, or null when the store holds no envelope
 * for its tree (not a table). Throws TableUnreadableError when the schema exists but cannot be rebuilt.
 */
export function rebuildTable(catalog, typeNumber) {
  const envelopeId = catalog.typeIdOf(`${ENVELOPE_PREFIX}${familySegment('record', typeNumber)}>`);
  if (envelopeId === null) return null;
  const envelope = latestSchema(catalog, envelopeId);
  if (!envelope) return null;
  const live = (memberIgnoringCase(envelope, 'properties') ?? []).filter((p) => !memberIgnoringCase(p, 'isDeleted'));
  // A record that is not an object is stored as `data`: not a table (StoredTableSchema.IsFlatRow).
  if (live.some((p) => memberIgnoringCase(p, 'flattenedFrom') == null && String(memberIgnoringCase(p, 'propertyName')) === DATA_PROPERTY)) return null;
  const own = live.filter((p) => !isEngineClassMember(p));
  // The members of the ENGINE CLASSES the table declares are the record's too: not fields, but written after them in a record's JSON, as the model's are.
  return { fields: fieldsOf(catalog, { ...envelope, properties: own }, 0), engine: fieldsOf(catalog, { ...envelope, properties: live }, 0, true), sphere: memberIgnoringCase(envelope, 'sphere') ?? null, space: memberIgnoringCase(envelope, 'identifierSpace') ?? null,
    // whether the table keeps the top-level properties it does not declare (DESIGN.OpenRecords.md): its stored `open`, absent when closed
    open: memberIgnoringCase(envelope, 'open') ?? null,
    // whether its records may be null (NullableRecordsAttribute, 2026-12-18): its stored `nullable`, true or absent
    nullable: memberIgnoringCase(envelope, 'nullable') === true };
}

/** The sphere type `typeNumber`'s tree is a member of (its envelope's `sphere`), or null for a type whose indexes are its own. */
export function sphereOfTree(catalog, typeNumber) {
  const envelopeId = catalog.typeIdOf(`${ENVELOPE_PREFIX}${familySegment('record', typeNumber)}>`);
  return envelopeId === null ? null : memberIgnoringCase(latestSchema(catalog, envelopeId), 'sphere') ?? null;
}

/** ExplorerSession.IndexKindOf: the declared text option, exactly; anything else (none, or both) is the ordered whole-value index. */
function indexKindOf(field) {
  if (field?.textOptions === TEXT_WORDS) return INDEX_KIND.words;
  if (field?.textOptions === TEXT_WHOLE) return INDEX_KIND.values;
  return INDEX_KIND.ordered;
}

/** TableColumnOrder.Sort: Hidden dropped; most important first, keys before the rest at equal importance, declared order within (stable). */
export function sortColumns(columns) {
  const rank = { Defining: 2, High: 1, Normal: 0, Low: -1 };
  return columns.filter((c) => c.importance !== 'Hidden')
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (rank[b.c.importance] ?? 0) - (rank[a.c.importance] ?? 0) || Number(b.c.key) - Number(a.c.key) || a.i - b.i)
    .map(({ c }) => c);
}

// ---------------------------------------------------------------------------------------------------------------- selected text (TableValueFormat.SelectedText)

/** A rebuilt field's value as the record object holds it: what a non-nullable value the writer omitted at its default reads back as. */
function withDefault(value, type) {
  if (value !== undefined) return value;
  if (type.nullable || type.shape !== 'simple' && type.shape !== 'enum') return null;
  switch (type.simple) {
    case 'Bool': return false;
    case 'Byte': case 'I8': case 'UI8': case 'I16': case 'UI16': case 'I32': case 'UI32': case 'I64': case 'UI64': case 'I128': case 'UI128': case 'R32': case 'R64': case 'R128': case 'Decimal': return 0;
    case 'TimeSpan': return 'PT0S';
    case 'Date': return '0001-01-01';
    case 'Time': return '00:00:00';
    case 'DateTime': return '0001-01-01T00:00:00Z';
    case 'DateTimeOffset': return '0001-01-01T00:00:00+00:00';
    case 'Guid': return '00000000-0000-0000-0000-000000000000';
    default: return type.shape === 'enum' ? 0 : null;
  }
}

/**
 * (2026-11-20) One decoded field's value as a row carries it: the text of the value as the record JSON writes it (`recordJsonValue`), as the model's rows
 * carry a selected value (RecordSelection.Properties, then TableValueFormat.SelectedText). Before, the engine's own text form per type (a GUID unhyphenated,
 * a duration in hours), which the engine no longer has: a selected value is typed, and a display formats from it.
 */
export function selectedText(value, type) {
  return textOfRecordJson(recordJsonValue(value, type));
}

/**
 * (2026-11-20) A value of a record's JSON -- as the routes send a record, or as `recordJsonValue` gives it -- as a row carries it (TableValueFormat.SelectedText):
 * null for JSON null or absent, a string's own characters (an ISO time, a GUID, a duration, an enum's name, as the record JSON spells each), a number's
 * digits (a fractional one round-trippable), `true` or `false`, and JSON for anything compound.
 */
export function textOfRecordJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : roundTrip(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? Number(v) : v));
}

function enumName(value, type) {
  if (typeof value === 'string') return value;
  return type.enumNames?.get(Number(value)) ?? String(value);
}

/** A double as .NET's "R" (shortest round-trip) spells it: plain digits, exponent form from 1E+15 up and from 1E-05 down. */
export function roundTrip(d) {
  if (!Number.isFinite(d)) return Number.isNaN(d) ? 'NaN' : d > 0 ? '∞' : '-∞';
  if (d === 0) return Object.is(d, -0) ? '-0' : '0';
  const abs = Math.abs(d);
  if (abs >= 1e15 || abs < 1e-4) {
    const [mantissa, exponent] = d.toExponential().split('e');
    const e = Number(exponent);
    return `${mantissa.toUpperCase()}E${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  }
  return String(d);
}

// A duration's ticks from the shaped decoder's ISO text (schema.js timeSpanText: days the largest unit) or a .NET "c" text.
function durationTicks(value) {
  const text = String(value);
  const iso = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,7}))?S)?)?$/.exec(text);
  if (iso) {
    const [, minus, d, h, m, s, f] = iso;
    const ticks = ((BigInt(d ?? 0) * 24n + BigInt(h ?? 0)) * 60n + BigInt(m ?? 0)) * 60n * 10_000_000n + BigInt(s ?? 0) * 10_000_000n + BigInt((f ?? '').padEnd(7, '0') || 0);
    return minus ? -ticks : ticks;
  }
  const c = /^(-)?(?:(\d+)\.)?(\d+):(\d+):(\d+)(?:\.(\d{1,7}))?$/.exec(text);
  if (c) {
    const [, minus, d, h, m, s, f] = c;
    const ticks = (((BigInt(d ?? 0) * 24n + BigInt(h)) * 60n + BigInt(m)) * 60n + BigInt(s)) * 10_000_000n + BigInt((f ?? '').padEnd(7, '0') || 0);
    return minus ? -ticks : ticks;
  }
  return 0n;
}

// .NET's "c" form of a TimeSpan: [-][d.]hh:mm:ss[.fffffff], as an index term's duration is displayed (TermDisplay).
function durationC(ticks) {
  const negative = ticks < 0n;
  const t = negative ? -ticks : ticks;
  const days = t / 864_000_000_000n;
  const hh = String((t / 36_000_000_000n) % 24n).padStart(2, '0');
  const mm = String((t / 600_000_000n) % 60n).padStart(2, '0');
  const ss = String((t / 10_000_000n) % 60n).padStart(2, '0');
  const fraction = t % 10_000_000n;
  return `${negative ? '-' : ''}${days ? `${days}.` : ''}${hh}:${mm}:${ss}${fraction ? `.${String(fraction).padStart(7, '0')}` : ''}`;
}

// A DateTime as StoredTime.ToText writes it: the fraction trimmed of trailing zeros (2026-11-20; before, "O"'s seven digits always); a UTC instant ends in Z.
function dateTimeRoundTrip(value) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?$/.exec(String(value));
  if (!m) return String(value);
  const fraction = (m[2] ?? '').replace(/0+$/, '');
  return `${m[1]}${fraction ? `.${fraction}` : ''}${m[3] ?? ''}`;
}

// ISO 8601's time of day, as System.Text.Json's TimeOnly writes it: HH:mm:ss, then the fraction trimmed when there is one.
function timeOnlyJson(value) {
  const m = /^(\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?$/.exec(String(value));
  if (!m) return String(value);
  const fraction = (m[2] ?? '').replace(/0+$/, '');
  return fraction ? `${m[1]}.${fraction}` : m[1];
}

// System.Text.Json's DateTime / DateTimeOffset, and the projection's: the fraction trimmed of trailing zeros.
function trimmedInstant(value) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(.*)$/.exec(String(value));
  if (!m) return String(value);
  const fraction = (m[2] ?? '').replace(/0+$/, '');
  return `${m[1]}${fraction ? `.${fraction}` : ''}${m[3]}`;
}

/**
 * A decoded value as the engine's record JSON (the customer-defined table's RecordJson) writes it: what the record box shows and what a compound cell projects.
 * Every field of an object is written, in declared order, a non-nullable one the writer omitted at its default as that default.
 */
export function recordJsonValue(value, type) {
  value = withDefault(value, type);
  if (value === null || value === undefined) return null;
  switch (type.shape) {
    case 'simple':
      switch (type.simple) {
        case 'TimeSpan': return timeSpanText(durationTicks(value));   // ISO 8601, as the record JSON writes a duration (2026-11-20; before, .NET's "c")
        case 'Time': return timeOnlyJson(value);
        case 'DateTime': return dateTimeRoundTrip(value);
        case 'DateTimeOffset': return trimmedInstant(value);
        default: return value;
      }
    case 'enum': return enumName(value, type);
    case 'array': return Array.isArray(value) ? value.map((item) => recordJsonValue(item, type.element)) : value;
    case 'map': {
      if (!value || typeof value !== 'object') return value;
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = recordJsonValue(v, type.element);
      return out;
    }
    case 'object': return value && typeof value === 'object' && !Array.isArray(value) ? recordJsonObject(value, type.fields) : value;
    default: return value;
  }
}

/** A record (or nested object) as the record JSON writes it: its fields in declared order. */
export function recordJsonObject(record, fields) {
  const out = {};
  for (const field of fields) out[field.name] = recordJsonValue(record?.[field.name], field.value);
  return out;
}

/**
 * TableRecordView.Indent's output: the record JSON, indented by two spaces (System.Text.Json's WriteIndented). With `open`, an OPEN table's record
 * (DESIGN.OpenRecords.md): its undeclared properties follow every declared one, as written and in the order written, as the engine's record type writes
 * its kept properties last. A name differing from a declared one only in case is never kept as a second property (the engine refuses it), so the
 * test is case-insensitive.
 */
export function indentedRecordJson(record, fields, open = false) {
  return indentedJson(recordJsonWithOpen(record, fields, open));
}

/**
 * (2026-11-19) A decoded record as the routes send it (GetTableRecordAsync's JSON, `/find`'s `record`): its declared fields in order, then, for an OPEN
 * table, its undeclared properties as written.
 */
export function recordJsonWithOpen(record, fields, open = false) {
  const out = recordJsonObject(record, fields);
  if (open && record && typeof record === 'object') {
    const declared = new Set(fields.map((f) => f.name.toLowerCase()));
    for (const [name, value] of Object.entries(record)) if (!declared.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/** (2026-11-19) A record's JSON (as the routes send it) as TableRecordView.Indent writes it: System.Text.Json's indented layout. */
export function indentedJson(value) { return dotnetJson(value, ''); }

// System.Text.Json's indented layout: two spaces, `"name": value`, an empty array or object written `[]` / `{}`; strings escaped as it escapes them.
function dotnetJson(value, indent) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const inner = indent + '  ';
    return `[\n${value.map((v) => inner + dotnetJson(v, inner)).join(',\n')}\n${indent}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const inner = indent + '  ';
    return `{\n${entries.map(([k, v]) => `${inner}${jsonString(k)}: ${dotnetJson(v, inner)}`).join(',\n')}\n${indent}}`;
  }
  if (typeof value === 'string') return jsonString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? roundTrip(value).replace('E+', 'E+') : 'null';
  return String(value);
}

// JavaScriptEncoder.Default (what WriteIndented uses with no encoder named): ASCII printable passes except the HTML-sensitive characters, which are \uXXXX.
function jsonString(s) {
  let out = '"';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\u0022';
    else if (ch === '\\') out += '\\\\';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x0c) out += '\\f';
    else if (c < 0x20 || c > 0x7e || ch === '<' || ch === '>' || ch === '&' || ch === "'" || ch === '+' || ch === '`') {
      for (const unit of ch.length === 2 ? [ch.charCodeAt(0), ch.charCodeAt(1)] : [c]) out += `\\u${unit.toString(16).toUpperCase().padStart(4, '0')}`;
    } else out += ch;
  }
  return out + '"';
}

// ---------------------------------------------------------------------------------------------------------------- one customer-defined table

/**
 * One owner's view of a shortcut register in an index family (PropertyShortcuts over an OwnedPropertyShortcutRegister): its names, and the prefix every
 * portion it spells begins with (empty for a type whose indexes are its own; its type's number, or the sphere's, in a sphere's family).
 */
class RegisterView {
  constructor(store, registerName, ownerPrefix) {
    this.store = store;
    this.registerName = registerName;
    this.ownerPrefix = ownerPrefix;
    this.names = null;
  }

  async #load(signal) {
    this.names ??= await this.store.shortcuts(this.registerName, signal);
    return this.names;
  }

  // PropertyShortcuts.TryDecodePortionAsync: the path a stored portion names, or null (another owner's portion is none of this register's).
  async decode(portion, signal) {
    if (!portion.startsWith(this.ownerPrefix)) return null;
    const lead = compact.tryDecode(portion, this.ownerPrefix.length);
    if (!lead) return null;
    const names = await this.#load(signal);
    const name = names[lead.value];
    return typeof name === 'string' ? name + portion.slice(this.ownerPrefix.length + lead.consumed) : null;
  }

  // PropertyShortcuts.TryEncodePathAsync: the longest registered prefix of `path`, encoded with the owner prefix, plus its data tail; null when none.
  async encode(path, signal) {
    const names = await this.#load(signal);
    let cut = path.length;
    for (let depth = 0; depth < 16 && cut > 0; ++depth) {
      const candidate = path.slice(0, cut);
      const number = names.indexOf(candidate);
      if (number >= 0) return this.ownerPrefix + compact.encode(number) + path.slice(cut);
      cut = candidate.lastIndexOf('.');
    }
    return null;
  }
}

/** The reads every listing of one index family makes: the next portion at or past a key, a portion's terms with their runs, and one term's runs. */
class IndexFamily {
  constructor(store, indexNumber, label) {
    this.store = store;
    this.indexNumber = indexNumber;
    this.label = label;
  }

  /** The portion of the first key in [low, high), or null: one key is read, and the caller seeks past the portion for the next. */
  async firstPortion(low, high, signal) {
    for await (const [key] of mergedRange(this.store, 'index', this.indexNumber, low, high, { signal, maxPages: 4 })) {
      const separator = key.indexOf(TERM_SEPARATOR);
      return separator > 0 ? key.slice(0, separator) : key;
    }
    return null;
  }

  /** Whether any term lies under `portion`. */
  async holds(portion, signal) {
    return (await this.firstPortion(portion + TERM_SEPARATOR, portion + PAST_SEPARATOR, signal)) !== null;
  }

  // Every term of `portion` in key order, its posting segments coalesced: { stored, runs }, filtered by `prefix` as PortableCase.StartsWithIgnoreCase
  // filters (EnumeratePortionTermRangesAsync scans the whole portion: a case-insensitive prefix names no key range). Bounded; fails past it.
  async *termRuns(portion, prefix, signal) {
    const head = portion + TERM_SEPARATOR;
    const filter = toStoredIgnoreCaseKey(prefix ?? '');
    let current = null, runs = [], scanned = 0;
    const done = () => {
      if (current === null || countRuns(runs) === 0) return null;
      const stored = current.slice(head.length);
      return toStoredIgnoreCaseKey(stored).startsWith(filter) ? { stored, runs } : null;
    };
    for await (const [key, value] of mergedRange(this.store, 'index', this.indexNumber, head, portion + PAST_SEPARATOR, { signal, maxPages: Infinity })) {
      if (++scanned > MAX_TERM_KEYS) throw new RangeError(`${this.label} holds more than ${MAX_TERM_KEYS} index keys under one path; this listing reads no further`);
      const nul = key.indexOf(POSTING_SEPARATOR);
      const term = nul < 0 ? key : key.slice(0, nul);
      if (term !== current) {
        const finished = done();
        if (finished) yield finished;
        current = term; runs = [];
      }
      runs = appendRuns(runs, value);
    }
    const finished = done();
    if (finished) yield finished;
  }

  /** The runs of one exact stored term key, every posting segment coalesced. */
  async termKeyRuns(termKey, signal) {
    let runs = [];
    for await (const [key, value] of mergedRange(this.store, 'index', this.indexNumber, termKey, termKey + TERM_SEPARATOR, { signal, maxPages: Infinity })) {
      if (key !== termKey && !key.startsWith(termKey + POSTING_SEPARATOR)) continue;
      runs = appendRuns(runs, value);
    }
    return runs;
  }

  /** The postings of one stored term key with their data (EnumerateTermPostingsAsync's read of one term): `{ id, frequency, positions }`, in id order. */
  async *postingsOf(termKey, kept, signal) {
    const depth = kept.phrase ? READ_DEPTH.phrase : READ_DEPTH.frequency;
    for await (const [segment, value] of mergedRange(this.store, 'index', this.indexNumber, termKey + POSTING_SEPARATOR, termKey + TERM_SEPARATOR, { signal, postings: true, depth })) {
      if (segment !== termKey && !segment.startsWith(termKey + POSTING_SEPARATOR)) continue;
      const data = kept.frequency && value.load ? await value.load() : null;
      const ids = data ? data.ids : expandIds(value.runs, MAX_EXPAND_IDS);
      const frequencies = data ? data.freq ?? (data.pos ? data.pos.map((list) => list.length) : null) : null;
      for (let i = 0; i < ids.length; ++i) {
        yield { id: ids[i], frequency: kept.frequency ? frequencies?.[i] ?? null : null, positions: kept.phrase ? data?.pos?.[i] ?? null : null };
      }
    }
  }
}

/** The `typeId` term key of member `typeNumber` in sphere `sphereNumber` (SphereMembership.TypeIdTermOf): the sphere's register's first name, then the number. */
function typeIdTermKey(sphereNumber, typeNumber) {
  return typeIdPortion(sphereNumber) + TERM_SEPARATOR + IndexSortable.encode(BigInt(typeNumber));
}

/** The portion every `typeId` key of sphere `sphereNumber` begins with (SphereMembership.TypeIdPortion): the sphere's number, then path number 0. */
function typeIdPortion(sphereNumber) { return compact.encode(BigInt(sphereNumber)) + compact.encode(0n); }

/** The path a sphere's register always names first (SphereMembership.TypeIdPath). */
export const TYPE_ID_PATH = 'typeId';

// Two ascending run lists' intersection.
function intersectRuns(a, b) {
  const out = [];
  let i = 0, j = 0;
  for (let guard = 0; i < a.length && j < b.length && guard < a.length + b.length + 2; ++guard) {
    const s = Math.max(a[i][0], b[j][0]), e = Math.min(a[i][1], b[j][1]);
    if (s <= e) out.push([s, e]);
    if (a[i][1] < b[j][1]) ++i; else ++j;
  }
  return out;
}

// Whether ascending runs hold `id`.
function runsHold(runs, id) {
  let lo = 0, hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (id < runs[mid][0]) hi = mid - 1;
    else if (id > runs[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * One customer-defined table: its rebuilt fields, its columns, and its records and index read as the model's customer-defined record store reads them -- a sphere
 * member's sphere-wide paths among them, each cut to the member's own records (decision 27).
 */
export class RuntimeTable {
  /**
   * @param {object} store  layers.js Store
   * @param {string} name  the table's registered name
   * @param {number} typeNumber
   * @param {{ fields: object[], sphere: string|null, space: string|null }} rebuilt
   * @param {{ indexNumber: number, ownerPrefix: string, sphereNumber?: number, declared?: object[] }} index  where its index lives: its own family, or
   *   its sphere's under its number; for a member, the sphere's number and its declared paths' fields
   * @param {{ wildcard: boolean, frequency: boolean, phrase: boolean }} kept  the optional text indexes the store keeps
   */
  constructor(store, name, typeNumber, rebuilt, index, kept) {
    this.store = store;
    /** What this table is, for a lister: a customer-defined table. */
    this.kind = 'runtime';
    this.name = name;
    this.typeNumber = typeNumber;
    this.fields = rebuilt.fields;
    /** The members of the engine classes the table declares (format 12): not fields, but part of every record, after its fields. */
    this.engineMembers = rebuilt.engine ?? [];
    this.sphere = rebuilt.sphere;
    this.space = rebuilt.space;
    /** The table's stored `open` (DESIGN.OpenRecords.md), or null when it is closed: an open table's records keep their undeclared properties. */
    this.open = rebuilt.open ?? null;
    /** Whether the table's records may be null (its stored `nullable`): a null record is present and holds null, and is not a delete. */
    this.nullable = rebuilt.nullable === true;
    this.indexNumber = index.indexNumber;
    this.ownerPrefix = index.ownerPrefix;
    this.kept = kept;
    this.fieldCount = this.fields.length;
    this.byName = new Map(this.fields.map((f) => [f.name, f]));
    this.own = new RegisterView(store, name, index.ownerPrefix);
    this.family = new IndexFamily(store, index.indexNumber, name);
    // A member's sphere: its own register (owned by the sphere's number), its declared paths, and the routes this type's fields post to.
    this.sphereNumber = index.sphereNumber ?? null;
    this.declared = new Map((index.declared ?? []).map((f) => [f.name, f]));
    this.sphereRegister = this.sphereNumber === null ? null : new RegisterView(store, SPHERE_PREFIX + this.sphere, compact.encode(BigInt(this.sphereNumber)));
    this.routes = new Map(this.fields.filter((f) => f.sphereWide).map((f) => [f.name, { path: f.sphereWide, alsoOwn: f.alsoOwn }]));
    this.ownRunsMemo = null;
  }

  /**
   * The columns the view draws (GetTableColumnsAsync): `{ name, kind, key, importance, scalarKind }` in TableColumnOrder's order. A field naming one of the
   * store's file system is `BlobId` (ExplorerSession.NamesStoredBlob: the corpus table's `blob`, a synced file's copy).
   */
  columns() {
    return sortColumns(this.fields.map((f) => ({
      name: f.name,
      kind: this.name === ENTRY_TYPE && f.name.toLowerCase() === 'blob' ? 'BlobId' : f.value.kind,
      key: f.unique === true,
      importance: f.importance,
      scalarKind: f.value.scalarKind,
    })));
  }

  /** The selected text of each named field of a decoded record (RecordSelector.Of, then TableValueFormat.SelectedText), in `names` order; null where absent. */
  selectedTexts(record, names) {
    return names.map((name) => {
      const path = name.split('.');
      let field = this.byName.get(path[0]);
      let value = record?.[path[0]];
      for (let i = 1; i < path.length && field; ++i) {
        field = field.value.shape === 'object' ? field.value.fields.find((f) => f.name === path[i]) : undefined;
        value = value?.[path[i]];
      }
      return field ? selectedText(value, field.value) : null;
    });
  }

  /** The record JSON the record box shows (GetTableRecordAsync, then TableRecordView.Indent). */
  recordJson(record) { return indentedRecordJson(record, [...this.fields, ...this.engineMembers], this.open !== null); }

  /**
   * The table's records in id order from `after` (exclusive): `{ id, record }`, the record its decoded payload (stored names). Streamed; the caller pages.
   * @param {{ after?: number|null, signal?: AbortSignal }} [options]
   */
  async *records(options = {}) {
    const signal = signalOf(options);
    const from = options.after === null || options.after === undefined ? undefined : options.after + 1;
    for await (const [id, stored] of mergedRange(this.store, 'record', this.typeNumber, from, undefined, { signal, maxPages: Infinity })) {
      if (typeof id !== 'number') throw new RangeError('a record id past 2^53 cannot be a JS number');
      yield { id, record: payloadOf(stored) };
    }
  }

  /** One record's decoded payload, or null when the table holds none of that id. */
  async record(id, options) {
    if (!Number.isSafeInteger(id)) return null;
    return payloadOf(await mergedGet(this.store, 'record', this.typeNumber, id, signalOf(options)));
  }

  /** How many records the table holds (CountTableRecordsAsync: a match-all count, which reads every record's key). */
  async count(options) {
    const signal = signalOf(options);
    let n = 0;
    for await (const _ of mergedRange(this.store, 'record', this.typeNumber, undefined, undefined, { signal, maxPages: Infinity, kinds: true })) ++n;
    return n;
  }

  // Whether `path`'s field posts ONLY to the sphere-wide path of its own name, which that name therefore reads (RecordCollection.PostsOnlyToItsNamesake).
  #postsOnlyToItsNamesake(path) {
    const dot = path.indexOf('.');
    const root = dot < 0 ? path : path.slice(0, dot);
    const route = this.routes.get(root);
    return !!route && !route.alsoOwn && route.path === root;
  }

  // The sphere-wide portion of `path` when it names one of the sphere's declared paths (RecordCollection.SphereWidePortionAsync), or null.
  async #spherePortion(path, signal) {
    if (!this.sphereRegister) return null;
    const dot = path.indexOf('.');
    if (!this.declared.has(dot < 0 ? path : path.slice(0, dot))) return null;
    return this.sphereRegister.encode(path, signal);
  }

  // RecordCollection.ReadPortionAsync: `{ portion, sphereWide }` -- the namesake path, the type's own, or a sphere-wide one cut to its records -- or null.
  async #portionOf(path, signal) {
    if (this.#postsOnlyToItsNamesake(path)) {
      const namesake = await this.#spherePortion(path, signal);
      if (namesake !== null) return { portion: namesake, sphereWide: true };
    }
    const own = await this.own.encode(path, signal);
    if (own !== null) return { portion: own, sphereWide: false };
    const shared = await this.#spherePortion(path, signal);
    return shared === null ? null : { portion: shared, sphereWide: true };
  }

  // This member's records in its sphere: its `typeId` term's runs, read once per table (RecordCollection.OwnRecordSetAsync).
  #ownRuns(signal) {
    this.ownRunsMemo ??= this.family.termKeyRuns(typeIdTermKey(this.sphereNumber, this.typeNumber), signal);
    this.ownRunsMemo.catch(() => { this.ownRunsMemo = null; });
    return this.ownRunsMemo;
  }

  /**
   * The indexed paths (RecordCollection.EnumeratePropertyPathsAsync, then GetIndexSummariesAsync's kinds): `{ path, kind, scalarKind }` in stored
   * (registration) order, one descent per distinct path, at most MAX_LISTED_INDEXES; then, for a sphere's member, each sphere-wide path its fields post to
   * that holds any term (decision 27), by the path's own name. The kind is the root field's declared text option, a sphere-wide path's the sphere's
   * declaration's, with the scalar kind its terms are spelled by where no field of the table is named so.
   */
  async indexes(options = {}) {
    const signal = signalOf(options);
    const out = [];
    const seen = new Set();
    const high = this.ownerPrefix + '￿';
    let low = this.ownerPrefix;
    const kindOf = (path) => {
      const dot = path.indexOf('.');
      const root = dot > 0 ? path.slice(0, dot) : path;
      const own = this.byName.get(root);
      if (own) return { kind: indexKindOf(own), scalarKind: null };
      const declared = this.declared.get(root);
      return declared ? { kind: indexKindOf(declared), scalarKind: declared.value.scalarKind } : { kind: INDEX_KIND.ordered, scalarKind: null };
    };
    for (let walked = 0; walked < MAX_PATHS && out.length < MAX_LISTED_INDEXES; ++walked) {
      throwIfAborted(signal);
      const portion = await this.family.firstPortion(low, high, signal);
      if (portion === null) break;
      const path = await this.own.decode(portion, signal);
      if (path !== null && !seen.has(path)) {
        seen.add(path);
        out.push({ path, ...kindOf(path) });
      }
      low = portion + PAST_SEPARATOR;   // the seek: past every value this portion can carry
    }
    if (this.sphereRegister) {
      const routed = [...new Set([...this.routes.values()].map((r) => r.path))].sort(compareOrdinal);
      for (const path of routed) {
        if (out.length >= MAX_LISTED_INDEXES || seen.has(path)) continue;
        const portion = await this.sphereRegister.encode(path, signal);
        if (portion === null || !(await this.family.holds(portion, signal))) continue;
        seen.add(path);
        out.push({ path, ...kindOf(path) });
      }
    }
    return out;
  }

  /**
   * The scalar kind that decodes `path`'s terms (TablesView.TermKindOfAsync): its column's, when a column is named so; else, for an undotted path, the
   * sphere's declaration's (a sphere-wide path no field of the table is named); null for the path-name fallback.
   * @returns {string|null} a RecordScalarKind name
   */
  scalarKindOf(path) {
    const column = this.columns().find((c) => c.name === path);
    if (column) return column.scalarKind ?? null;
    if (path.includes('.') || !this.routes.size) return null;
    return [...this.routes.values()].some((r) => r.path === path) ? this.declared.get(path)?.value.scalarKind ?? null : null;
  }

  /** `path`'s stored term as a person reads it (TermDisplay.Format by the path's term kind). */
  formatTerm(path, stored) { return formatTerm(termKindOf(this, path), stored); }

  /** What a reader typed into `path`'s seek line, as a stored prefix (TermDisplay.ToStoredPrefix by the path's term kind). */
  storedPrefix(path, typed) { return toStoredPrefix(termKindOf(this, path), typed); }

  // Every term of `path` with its runs, a sphere-wide path's cut to this member's records and a term none of them holds left out.
  async *#termRuns(path, prefix, signal) {
    const read = await this.#portionOf(path, signal);
    if (read === null) return;
    const own = read.sphereWide ? await this.#ownRuns(signal) : null;
    for await (const found of this.family.termRuns(read.portion, prefix, signal)) {
      if (!own) { yield found; continue; }
      const mine = intersectRuns(found.runs, own);
      if (mine.length) yield { stored: found.stored, runs: mine };
    }
  }

  /**
   * `path`'s terms with their record counts (EnumerateTableTermsAsync): `[storedTerm, count]` in key order, filtered by `prefix` (stored text, compared
   * without case as the engine compares it).
   * @param {{ signal?: AbortSignal, max?: number, after?: string }} [options]  `after`: resume past this stored term
   */
  async *terms(path, prefix = '', options = {}) {
    const signal = signalOf(options);
    const max = options.max ?? Infinity;
    let yielded = 0;
    for await (const { stored, runs } of this.#termRuns(path, prefix, signal)) {
      if (options.after !== undefined && options.after !== null && !(stored > options.after)) continue;
      yield [stored, countRuns(runs)];
      if (++yielded >= max) return;
    }
  }

  /**
   * (2026-11-11) The lengths of `ids` in `path` and the path's mean length (RecordCollection.FieldLengthsAsync over this table's index): what BM25
   * divides a term's frequency by, from the path's `~dl` terms. A length is its bucket's lower bound, absent when the record has none; the mean is over
   * every record holding one, 0 when none does. MEMORY: the map holds only `ids`; one bucket's runs are held at a time.
   * @param {string} path @param {Iterable<number>} ids @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ lengths: Map<number, number>, average: number }>}
   */
  async fieldLengths(path, ids, options = {}) {
    const signal = signalOf(options);
    const lengths = new Map();
    const read = await this.#portionOf(path, signal);
    if (read === null) return { lengths, average: 0 };
    const prefix = read.portion + DOCUMENT_LENGTH_SEPARATOR;
    const wanted = new Set(ids);
    let total = 0, counted = 0;
    for await (const { stored, runs } of this.#termRuns(DOCUMENT_LENGTH_PROPERTY_PATH, prefix, signal)) {
      if (!stored.startsWith(prefix)) continue;
      const bucket = Number(stored.slice(prefix.length));
      if (!Number.isInteger(bucket) || bucket < 0) continue;   // not a length this build spells
      const length = lengthLowerBound(bucket);
      const count = countRuns(runs);
      total += length * count;
      counted += count;
      for (const [s, e] of runs) {
        if (e - s + 1 > wanted.size) { for (const id of wanted) if (id >= s && id <= e) lengths.set(id, length); }
        else for (let id = s; id <= e; ++id) if (wanted.has(id)) lengths.set(id, length);
      }
    }
    return { lengths, average: counted === 0 ? 0 : total / counted };
  }

  /** (2026-11-11) How many records the table's index holds (RecordCollection.CountIndexedAsync): the postings of its `~rev` terms, one a record. */
  async countIndexed(options = {}) {
    const signal = signalOf(options);
    let n = 0;
    for await (const { runs } of this.#termRuns('~rev', '', signal)) n += countRuns(runs);   // each record posts one revision term
    return n;
  }

  /** The ids of one exact stored term (EnumerateTermRecordIdsAsync), ascending. */
  async termIds(path, stored, options) {
    const signal = signalOf(options);
    for await (const found of this.#termRuns(path, stored, signal)) {
      if (found.stored === stored) return expandIds(found.runs, MAX_EXPAND_IDS);
    }
    return [];
  }

  /**
   * The wildcard index as stored (EnumerateWildcardRotationsAsync, over the table's own range): `{ field, term, suffixStart, key }`, field by field in
   * stored order; only rotations starting with `fragment` (stored text) when one is given. Empty when the store keeps no wildcard index.
   */
  async *rotations(fragment = '', options = {}) {
    if (!this.kept.wildcard) return;
    const signal = signalOf(options);
    const high = this.ownerPrefix + '￿';
    const stored = fragment ? IndexSortable.stripForS3(fragment) : '';
    let low = this.ownerPrefix;
    for (let fields = 0; fields < MAX_ROTATION_FIELDS; ++fields) {
      throwIfAborted(signal);
      let first = null;
      for await (const [key] of mergedRange(this.store, 'wildcard', this.indexNumber, low, high, { signal, maxPages: 4 })) { first = key; break; }
      if (first === null) return;
      const separator = first.indexOf(TERM_SEPARATOR);
      if (separator <= 0) return;
      const portion = first.slice(0, separator);
      low = portion + PAST_SEPARATOR;
      const path = await this.own.decode(portion, signal);
      if (path === null) continue;
      const prefix = portion + TERM_SEPARATOR + stored;
      for await (const [key] of mergedRange(this.store, 'wildcard', this.indexNumber, prefix, low, { signal, maxPages: Infinity })) {
        if (!key.startsWith(prefix)) break;
        const rotation = tryUnrotate(key);
        if (!rotation) continue;
        yield { field: path, term: rotation.termKey.slice(separator + 1), suffixStart: rotation.suffixStart, key };
      }
    }
  }

  /**
   * Every posting of `path`'s terms (EnumerateTermPostingsAsync): `{ term, id, frequency, positions }` term by term, each term's postings in id order, the
   * frequency where the store keeps frequencies and the positions where it keeps positions; a sphere-wide path's the member's own. Streamed.
   */
  async *postings(path, prefix = '', options = {}) {
    const signal = signalOf(options);
    const read = await this.#portionOf(path, signal);
    if (read === null) return;
    for await (const { stored, runs } of this.#termRuns(path, prefix, signal)) {
      for await (const posting of this.family.postingsOf(read.portion + TERM_SEPARATOR + stored, this.kept, signal)) {
        if (read.sphereWide && !runsHold(runs, posting.id)) continue;
        yield { term: stored, ...posting };
      }
    }
  }
}

/**
 * A SPHERE as a table (decision 28; the model's sphere row): its rows its members' records with their types, its indexes its own paths (its declared
 * paths, `typeId` and `~dl`) with their terms counted across every member, and each record read from its member's table.
 */
export class SphereTable {
  /**
   * @param {object} store  layers.js Store
   * @param {string} sphere  the sphere's name
   * @param {number} sphereNumber  its number in the type register
   * @param {object[]} declared  its declared paths' fields (its stored declaration, `~sphere.{name}`)
   * @param {(typeNumber: number) => RuntimeTable|null} tableOf  the customer-defined table of a member type, null when the member is no table here
   */
  constructor(store, sphere, sphereNumber, declared, tableOf) {
    this.store = store;
    /** What this table is, for a lister: a sphere's own row. */
    this.kind = 'sphere';
    this.sphere = sphere;
    this.name = SPHERE_PREFIX + sphere;
    this.sphereNumber = sphereNumber;
    this.declared = new Map(declared.map((f) => [f.name, f]));
    this.fieldCount = declared.length;
    this.tableOf = tableOf;
    this.kept = { wildcard: false, frequency: false, phrase: false };   // a sphere's rotations and postings are its members' to list
    this.register = new RegisterView(store, this.name, compact.encode(BigInt(sphereNumber)));
    this.family = new IndexFamily(store, sphereNumber, this.name);
    this.membersMemo = null;
  }

  /** The columns a sphere's row has: the record's type (the view puts the record's own id before it). */
  columns() { return [{ name: 'type', kind: 'Text', key: true, importance: 'Normal', scalarKind: null }]; }

  /** Each member type with its records (`{ typeNumber, type, runs }`), from the sphere's `typeId` terms. Cached. */
  members(options) {
    const signal = signalOf(options);
    this.membersMemo ??= (async () => {
      const out = [];
      for await (const { stored, runs } of this.family.termRuns(typeIdPortion(this.sphereNumber), '', signal)) {
        let typeNumber;
        try { typeNumber = Number(IndexSortable.decodeSigned(stored)); } catch { continue; }
        out.push({ typeNumber, type: this.store.typeNames?.[typeNumber] ?? `#${typeNumber}`, runs });
      }
      return out;
    })();
    this.membersMemo.catch(() => { this.membersMemo = null; });
    return this.membersMemo;
  }

  /** How many records the sphere's members hold: the sum of its `typeId` terms' counts. */
  async count(options) {
    return (await this.members(options)).reduce((sum, m) => sum + countRuns(m.runs), 0);
  }

  /** Every member's records as `{ id, type }`, in id order (Sphere.EnumerateHitsAsync), from `after` (exclusive). */
  async *hits(options = {}) {
    const members = (await this.members(options)).map((m) => ({ type: m.type, ids: expandIds(m.runs, MAX_EXPAND_IDS), at: 0 }));
    const after = options.after;
    if (after !== undefined && after !== null) for (const m of members) m.at = lowerBoundOf(m.ids, after + 1);
    for (let guard = 0; guard < MAX_EXPAND_IDS * Math.max(1, members.length); ++guard) {
      let next = null;
      for (const m of members) if (m.at < m.ids.length && (next === null || m.ids[m.at] < next.ids[next.at])) next = m;
      if (next === null) return;
      yield { id: next.ids[next.at++], type: next.type };
    }
  }

  /** The member type of record `id`, or null. */
  async typeOf(id, options) {
    return (await this.members(options)).find((m) => runsHold(m.runs, id))?.type ?? null;
  }

  /** A record's JSON, as its member's table shows it; null when no member holds it or the member is no table here. */
  async recordJson(id, options) {
    const member = (await this.members(options)).find((m) => runsHold(m.runs, id));
    const table = member ? this.tableOf(member.typeNumber) : null;
    const record = table ? await table.record(id, options) : null;
    return record ? table.recordJson(record) : null;
  }

  /** The sphere's own paths (Sphere.EnumeratePropertyPathsAsync): `{ path, kind, scalarKind }` in stored order, kinds and scalar kinds its declaration's. */
  async indexes(options = {}) {
    const signal = signalOf(options);
    const out = [];
    const seen = new Set();
    const high = this.register.ownerPrefix + '￿';
    let low = this.register.ownerPrefix;
    for (let walked = 0; walked < MAX_PATHS && out.length < MAX_LISTED_INDEXES; ++walked) {
      throwIfAborted(signal);
      const portion = await this.family.firstPortion(low, high, signal);
      if (portion === null) break;
      const path = await this.register.decode(portion, signal);
      if (path !== null && !seen.has(path)) {
        seen.add(path);
        const dot = path.indexOf('.');
        const declared = this.declared.get(dot > 0 ? path.slice(0, dot) : path);
        out.push({ path, kind: indexKindOf(declared), scalarKind: declared?.value.scalarKind ?? null });
      }
      low = portion + PAST_SEPARATOR;
    }
    return out;
  }

  /** The scalar kind that decodes `path`'s terms: the declaration's for an undotted declared path (no column names one), else null. */
  scalarKindOf(path) {
    if (path === 'type' || path.includes('.')) return null;
    return this.declared.get(path)?.value.scalarKind ?? null;
  }

  formatTerm(path, stored) { return formatTerm(termKindOf(this, path), stored); }
  storedPrefix(path, typed) { return toStoredPrefix(termKindOf(this, path), typed); }

  /** `path`'s values counted across every member (Sphere.EnumerateTermRangesAsync): `[storedTerm, count]` in key order. */
  async *terms(path, prefix = '', options = {}) {
    const signal = signalOf(options);
    const max = options.max ?? Infinity;
    const portion = await this.register.encode(path, signal);
    if (portion === null) return;
    let yielded = 0;
    for await (const { stored, runs } of this.family.termRuns(portion, prefix, signal)) {
      if (options.after !== undefined && options.after !== null && !(stored > options.after)) continue;
      yield [stored, countRuns(runs)];
      if (++yielded >= max) return;
    }
  }

  /** The hits of one exact stored term: `{ id, type }` in id order, each told its type by the member whose `typeId` postings hold it. */
  async termHits(path, stored, options) {
    const signal = signalOf(options);
    const portion = await this.register.encode(path, signal);
    if (portion === null) return [];
    const members = await this.members(options);
    for await (const found of this.family.termRuns(portion, stored, signal)) {
      if (found.stored !== stored) continue;
      const out = [];
      for (const id of expandIds(found.runs, MAX_EXPAND_IDS)) {
        const member = members.find((m) => runsHold(m.runs, id));
        if (member) out.push({ id, type: member.type });
      }
      return out;
    }
    return [];
  }

  async *rotations() {}
  async *postings() {}
}

// The first index of ascending `ids` at or above `value`.
function lowerBoundOf(ids, value) {
  let lo = 0, hi = ids.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ids[mid] < value) lo = mid + 1; else hi = mid; }
  return lo;
}

// Ordinal string order.
function compareOrdinal(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// A row's record: its `data`, as both the shaped path and the JSON path (TacoSerialization) spell it.
function payloadOf(stored) {
  if (!stored || typeof stored !== 'object') return null;
  const data = stored.data ?? null;
  return data && typeof data === 'object' ? data : null;
}

// ---------------------------------------------------------------------------------------------------------------- the store's tables

/**
 * Every table the model's Tables view lists beside the corpus, read lazily: the customer-defined tables (sorted by name, case-insensitively), `(schemas)` and
 * `(trees)`. Built over a Store, its schema catalog and its type register.
 */
export class StoreTables {
  /**
   * @param {object} store  layers.js Store (its `typeNames` the type register)
   * @param {object} catalog  schema.js SchemaCatalog
   * @param {{ wildcard: boolean, frequency: boolean, phrase: boolean }} kept  the optional text indexes the store keeps
   */
  constructor(store, catalog, kept) {
    this.store = store;
    this.catalog = catalog;
    this.kept = kept;
    this.listing = null;
  }

  /**
   * The customer-defined tables and the spheres (GetTableSummariesAsync, less the corpus and the derived rows): `{ tables: (RuntimeTable|SphereTable)[], note }`,
   * sorted by name ignoring case (a sphere by its register name, `~sphere.{name}`, so after every table), `note` the discovery note when a stored schema
   * would not rebuild (the model's LastTableDiscoveryNote), else null. Cached: a store's published state does not change under a reader.
   */
  list() {
    if (this.listing) return this.listing;
    const tables = [];
    const unreadable = [];
    const names = this.store.typeNames ?? [];
    const byType = new Map();
    for (let typeNumber = 0; typeNumber < names.length; ++typeNumber) {
      const name = names[typeNumber];
      if (typeof name !== 'string' || name === CORPUS_COLLECTION || name === BLOB_SPHERE || name.startsWith(TIME_SERIES_PREFIX)) continue;
      if (name.startsWith(SPHERE_PREFIX)) {
        try { tables.push(new SphereTable(this.store, name.slice(SPHERE_PREFIX.length), typeNumber, this.#declaredPaths(name), (n) => byType.get(n) ?? null)); } catch (e) {
          if (!(e instanceof TableUnreadableError)) throw e;
          unreadable.push(`${name}: ${e.message}`);
        }
        continue;
      }
      let rebuilt;
      try { rebuilt = rebuildTable(this.catalog, typeNumber); } catch (e) {
        if (!(e instanceof TableUnreadableError)) throw e;
        unreadable.push(`${name}: ${e.message}`);
        continue;
      }
      if (!rebuilt) continue;
      const table = new RuntimeTable(this.store, name, typeNumber, rebuilt, this.#indexOf(name, typeNumber, rebuilt.sphere), this.kept);
      byType.set(typeNumber, table);
      tables.push(table);
    }
    tables.sort((a, b) => compareIgnoringCase(a.name, b.name));
    const note = unreadable.length ? `${names.length} registered type(s), ${unreadable.length} unreadable:\n    ${unreadable.join('\n    ')}` : null;
    this.listing = { tables, note };
    return this.listing;
  }

  /** The customer-defined table named `name`, or null. */
  table(name) { return this.list().tables.find((t) => t.name === name) ?? null; }

  // Where a type's index lives: a member of a sphere reads the sphere's family, its keys behind its own number; any other type its own family.
  #indexOf(name, typeNumber, sphere) {
    if (!sphere) return { indexNumber: typeNumber, ownerPrefix: '' };
    const sphereNumber = (this.store.typeNames ?? []).indexOf(SPHERE_PREFIX + sphere);
    if (sphereNumber < 0) throw new TableUnreadableError(`${name} names the sphere '${sphere}', which the type register does not hold.`);
    return { indexNumber: sphereNumber, ownerPrefix: compact.encode(BigInt(typeNumber)), sphereNumber, declared: this.#declaredPaths(SPHERE_PREFIX + sphere) };
  }

  // A sphere's declared paths, as fields: its own stored schema's latest version (`~sphere.{name}`); none when it has no declaration yet.
  #declaredPaths(registered) {
    const id = this.catalog.typeIdOf(registered);
    return id === null ? [] : fieldsOf(this.catalog, latestSchema(this.catalog, id), 0);
  }

  /**
   * `(schemas)`: one row per field of every registered type the store can describe (ExplorerSession.SchemaRowsAsync), in type-register order:
   * `{ type, field, kind, indexed, unique, index }` as text. A type whose description will not rebuild is skipped.
   */
  schemaRows() {
    const rows = [];
    for (const { type, fields } of this.schemaTypes()) {
      for (const f of fields) rows.push([type, f.name, f.value.kind, f.indexed ? 'true' : 'false', f.unique ? 'true' : 'false', indexKindOf(f)]);
    }
    return rows;
  }

  /**
   * (2026-11-19) Every registered type the store can describe, in type-register order, with its fields as the schema rebuild gives them: what `(schemas)`'s
   * rows are made of, and what the server's `GET schemas` answers. A type whose description will not rebuild is skipped.
   * @returns {{ type: string, fields: object[] }[]}
   */
  schemaTypes() {
    const types = [];
    for (const name of this.store.typeNames ?? []) {
      if (typeof name !== 'string') continue;
      const id = this.catalog.typeIdOf(name);
      if (id === null) continue;
      try { types.push({ type: name, fields: fieldsOf(this.catalog, latestSchema(this.catalog, id), 0) }); } catch (e) {
        if (e instanceof TableUnreadableError) continue;
        throw e;
      }
    }
    return types;
  }

  /**
   * `(trees)`: every family tree the store holds (AtomicFileDatabase.ListStoredTreesAsync), by number then kind. A frozen copy names them in its directory;
   * a store served by a server that lists folders (the dev server, the explorer exe's `web` verb, S3) has each layer's type and kind folders LISTED, as
   * the engine lists them; only a host that cannot list has each (registered number, kind) PROBED for a root page in every layer of its stack (BEHAVIOR.Tables
   * §3.6). Bounded and cancellable either way; no page is decoded. Rows `[tree, holds, type, number]` as the model draws them, the type null for the type map.
   */
  async treeRows(options = {}) {
    const signal = signalOf(options);
    const names = this.store.typeNames ?? [];
    // A FROZEN COPY'S DIRECTORY IS THE LIST: every family of every layer it names, with no request at all.
    if (this.store.directory) {
      const held = [];
      for (const { typeNumber, kindName } of this.store.directory.families) {
        const kind = KIND_OF_NAME.get(kindName);
        if (kind) held.push({ n: typeNumber, kind });
      }
      return this.#rowsOf(held);
    }
    // A LIVE STORE IS LISTED where its server lists folders: the families its layers' folders hold, as the engine finds them.
    const listed = await this.#listedFamilies(signal);
    if (listed) return this.#rowsOf(listed);
    const candidates = [];
    for (let n = 0; n < names.length && candidates.length < MAX_TREE_PROBES; ++n) {
      for (const kind of TREE_KIND_ORDER) {
        if (kind === 'unique') continue;               // retired before any store this reader opens
        if (kind === 'typeMap' && n !== 0) continue;   // the store-wide type map is type 0's alone
        candidates.push({ n, kind });
      }
    }
    const found = new Array(candidates.length).fill(false);
    let next = 0;
    const worker = async () => {
      for (let at = next++; at < candidates.length; at = next++) found[at] = await this.#holdsTree(candidates[at].kind, candidates[at].n, signal);
    };
    await Promise.all(Array.from({ length: Math.min(TREE_PROBE_CONCURRENCY, candidates.length) }, worker));
    return candidates.filter((_, i) => found[i]).map(({ n, kind }) => [familySegment(kind, n), TREE_KIND_NAMES[kind], kind === 'typeMap' ? null : names[n] ?? null, String(n)]);
  }

  // The rows of the families found (any order, repeats across layers), as the model lists them: registered numbers only, no retired kind, the type map type 0's.
  #rowsOf(families) {
    const names = this.store.typeNames ?? [];
    const held = new Map();
    for (const { n, kind } of families) if (n < names.length && kind !== 'unique' && (kind !== 'typeMap' || n === 0)) held.set(`${n}/${kind}`, { n, kind });
    return [...held.values()].sort((a, b) => a.n - b.n || TREE_KIND_ORDER.indexOf(a.kind) - TREE_KIND_ORDER.indexOf(b.kind))
      .map(({ n, kind }) => [familySegment(kind, n), TREE_KIND_NAMES[kind], kind === 'typeMap' ? null : names[n] ?? null, String(n)]);
  }

  // Every family each layer of the read stack holds, from listings of its type folders and their kind folders (the engine's
  // ListStoredRootSegmentsAcrossReadStackAsync, immutable layers included); null when the host cannot list, or listed nothing at all (a static server that
  // answers a listing with a 404 lists every folder as empty), so the caller probes. Bounded: MAX_TREE_LISTINGS listings, TREE_PROBE_CONCURRENCY at a time.
  async #listedFamilies(signal) {
    const folders = new Set(this.store.layers.map((layer) => layer.folder));
    for (const layers of this.store.immutableLayers?.values() ?? []) for (const layer of layers) folders.add(layer.folder);
    const families = [];
    let listings = 0;
    const list = async (folder) => {
      if (++listings > MAX_TREE_LISTINGS) throw new RangeError(`(trees) would list more than ${MAX_TREE_LISTINGS} folders`);
      return this.store.files.list(folder, { signal });
    };
    try {
      const typeFolders = [];
      for (const layer of folders) {
        for (const entry of await list(layer)) if (entry.dir) typeFolders.push(`${layer}/${entry.name.replace(/\/$/, '')}`);
      }
      let next = 0;
      const worker = async () => {
        for (let at = next++; at < typeFolders.length; at = next++) {
          const type = typeFolders[at].slice(typeFolders[at].lastIndexOf('/') + 1);
          for (const entry of await list(typeFolders[at])) {
            const family = entry.dir ? parseFamilySegment(`${type}/${entry.name.replace(/\/$/, '')}`) : null;
            if (family) families.push({ n: Number(family.typeNumber), kind: family.kind });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(TREE_PROBE_CONCURRENCY, typeFolders.length) }, worker));
      if (typeFolders.length === 0) return null;
    } catch (e) {
      if (e?.code === 'NO_LISTING') return null;
      throw e;
    }
    return families;
  }

  // Whether any layer the type is read from holds a root page of the family: a probe of the root levels, the page's bytes never decoded.
  async #holdsTree(kind, n, signal) {
    const layers = this.store.layersOf?.(n) ?? this.store.layers ?? [];
    for (const layer of layers) {
      throwIfAborted(signal);
      const tree = new Tree(this.store.files, `${layer.folder}/${familySegment(kind, n)}`, { extensions: probedExtensions(this.store.manifest, PROBED_EXTENSIONS), decode: rawPage, segment: segmentOfString, name: `trees:${kind}:${n}@${layer.folder}` });
      if (await tree.root(signal)) return true;
    }
    return false;
  }
}

// A kind by its frozen folder name (FamilyCode.KindName), as a frozen copy's directory names a family's kind.
const KIND_OF_NAME = new Map(Object.entries(ROOT_KINDS).map(([kind, name]) => [name, kind]));

// The page extensions a family of any kind may be stored under (the engine's two chunk codecs, and the JSON baseline).
const PROBED_EXTENSIONS = Object.freeze(['.dix', '.drx', '.json.gz', '.json']);
// How many folders `(trees)` lists at most: each layer's, then each type folder in it (a store has a few layers and one type folder per registered type each).
const MAX_TREE_LISTINGS = 1 << 16;
// How many (number, kind) candidates `(trees)` probes, or type folders it lists, at once.
const TREE_PROBE_CONCURRENCY = 8;
// A probed page: present, and never read further.
function rawPage(bytes) { return { kind: 'raw', keys: [], bytes: bytes.length }; }

// RootKind's declared order and names (the model sorts by number, then by the kind's enum value, and prints its name).
const TREE_KIND_ORDER = ['record', 'index', 'bookkeeping', 'recordVersion', 'unique', 'typeMap', 'history', 'scopedIdIndex', 'scopedIdBookkeeping', 'wildcard', 'keyedRecord', 'keyedRecordVersion', 'samples', 'aggregates', 'summaries', 'summaryAggregates'];
const TREE_KIND_NAMES = Object.freeze({
  record: 'Record', index: 'Index', bookkeeping: 'Bookkeeping', recordVersion: 'RecordVersion', unique: 'Unique', typeMap: 'TypeMap', history: 'History',
  scopedIdIndex: 'ScopedIdIndex', scopedIdBookkeeping: 'ScopedIdBookkeeping', wildcard: 'Wildcard', keyedRecord: 'KeyedRecord', keyedRecordVersion: 'KeyedRecordVersion', samples: 'Samples', aggregates: 'Aggregates', summaries: 'Summaries', summaryAggregates: 'SummaryAggregates',
});

// string.Compare(..., OrdinalIgnoreCase): ordinal over upper-cased UTF-16 units.
export function compareIgnoringCase(a, b) {
  const x = a.toUpperCase(), y = b.toUpperCase();
  return x < y ? -1 : x > y ? 1 : 0;
}


// ---------------------------------------------------------------------------------------------------------------- a stored term as a person reads it (TermDisplay)

/** TermKind by RecordScalarKind (TermDisplay.KindOfScalar); null when the scalar kind is unknown or not one it decodes. */
export function termKindOfScalar(scalarKind) {
  switch (scalarKind) {
    case 'SignedByte': case 'Short': case 'Integer': case 'Long': return 'Integer';
    case 'Byte': case 'UnsignedShort': case 'UnsignedInteger': case 'UnsignedLong': return 'Unsigned';
    case 'Single': case 'Double': return 'Real';
    case 'Decimal': return 'Decimal';
    case 'DateTime': case 'DateTimeOffset': return 'Date';
    case 'DateOnly': return 'DateOnly';
    case 'TimeOnly': return 'TimeOnly';
    case 'TimeSpan': return 'Duration';
    case 'Guid': return 'Guid';
    case 'Boolean': return 'Boolean';
    case 'Character': case 'String': case 'Text': case 'ShortText': case 'Custom': return 'Text';
    default: return null;
  }
}

// FieldPathCatalog.KindOf's table: FsEntry's properties' term kinds by name (any case); every other name, and any dotted path, is text.
const CORPUS_TERM_KINDS = Object.freeze({
  parentfolderid: 'Integer', isfolder: 'Boolean', size: 'Integer', createdutc: 'Date', lastmodifiedutc: 'Date', attributes: 'Integer', previewisascii: 'Boolean',
  integers: 'Integer', dates: 'Date', level: 'Integer', sectionid: 'Integer', blob: 'Guid', boostnumerator: 'Integer', boostdenominator: 'Integer',
});

/** The term kind of a table's index `path` (TablesView.TermKindOfAsync): its column's scalar kind's, else the corpus field of that name's. */
export function termKindOf(table, path) {
  return termKindOfScalar(table?.scalarKindOf(path)) ?? (!path || path.includes('.') ? 'Text' : CORPUS_TERM_KINDS[path.toLowerCase()] ?? 'Text');
}

const GROUPED = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const grouped = (v) => (typeof v === 'number' ? GROUPED.format(v) : BigInt(v).toLocaleString('en-US'));

/** The stored term as a person would write it (TermDisplay.Format), or the term itself when it is text or does not decode. Never throws. */
export function formatTerm(termKind, term) {
  if (typeof term !== 'string' || term.length === 0) return term;
  try {
    switch (termKind) {
      case 'Integer': return grouped(IndexSortable.decodeSigned(term));
      case 'Unsigned': return grouped(IndexSortable.decodeUnsigned(term));
      case 'Real': return roundTrip(IndexSortable.decodeDouble(term));
      case 'Decimal': return IndexSortable.decodeSignedNumber(term);
      case 'Date': {
        // Packed digits, then the fraction; the fraction is dropped for display.
        const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.|$)/.exec(term);
        return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : term;
      }
      case 'DateOnly': {
        const m = /^(\d{4})(\d\d)(\d\d)$/.exec(term);
        if (!m) return term;
        IndexSortable.decodeDateOnly(term);
        return `${m[1]}-${m[2]}-${m[3]}`;
      }
      case 'TimeOnly': {
        const m = /^(\d\d)(\d\d)(\d\d)\.(\d{7})$/.exec(term);
        if (!m) return term;
        const fraction = m[4].replace(/0+$/, '');
        return `${m[1]}:${m[2]}:${m[3]}${fraction ? `.${fraction}` : ''}`;
      }
      case 'Duration': return durationC(BigInt(IndexSortable.decodeTimeSpan(term)));
      case 'Guid': return IndexSortable.decodeGuid(term);
      case 'Boolean': return term === '1' ? 'true' : term === '0' ? 'false' : term;
      default: return term;
    }
  } catch {
    return term;   // a term that will not decode is still a term the index holds
  }
}

// How many packed digits a typed date's precision is worth (TermDisplay.PackDate): by the typed length.
const DATE_DIGITS = [[4, 4], [7, 6], [10, 8], [13, 10], [16, 12]];

/** What a reader's typing means as a stored prefix (TermDisplay.ToStoredPrefix), or the typing itself when the kind needs no encoding or it does not read. */
export function toStoredPrefix(termKind, typed) {
  if (typeof typed !== 'string' || typed.length === 0) return typed;
  const text = typed.trim();
  try {
    switch (termKind) {
      case 'Integer': {
        const s = text.replace(/,/g, '');
        return /^[+-]?\d+$/.test(s) ? IndexSortable.encode(BigInt(s)) : typed;
      }
      case 'Unsigned': {
        const s = text.replace(/,/g, '');
        return /^\d+$/.test(s) ? IndexSortable.encodeUnsigned(BigInt(s)) : typed;
      }
      case 'Real': case 'Decimal': {
        if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) return typed;
        return IndexSortable.encodeSignedNumber(decimalG29(text));
      }
      case 'Date': case 'DateOnly': {
        const m = /^(\d{4})(?:-(\d\d)(?:-(\d\d)(?:[ T](\d\d)(?::(\d\d)(?::(\d\d))?)?)?)?)?$/.exec(text);
        if (!m || (termKind === 'DateOnly' && text.length > 10)) return typed;
        const packed = `${m[1]}${m[2] ?? '01'}${m[3] ?? '01'}${m[4] ?? '00'}${m[5] ?? '00'}${m[6] ?? '00'}`;
        const digits = DATE_DIGITS.find(([upTo]) => text.length <= upTo)?.[1] ?? 14;
        return packed.slice(0, digits);
      }
      case 'TimeOnly': {
        const m = /^(\d\d)(?::(\d\d)(?::(\d\d))?)?$/.exec(text);
        if (!m) return typed;
        const packed = `${m[1]}${m[2] ?? '00'}${m[3] ?? '00'}`;
        return packed.slice(0, text.length <= 2 ? 2 : text.length <= 5 ? 4 : 6);
      }
      case 'Duration': {
        const m = /^(-)?(?:(\d+)\.)?(\d{1,2}):(\d\d)(?::(\d\d)(?:\.(\d{1,7}))?)?$/.exec(text);
        if (!m) return typed;
        const [, minus, d, h, mi, s, f] = m;
        const ticks = (((BigInt(d ?? 0) * 24n + BigInt(h)) * 60n + BigInt(mi)) * 60n + BigInt(s ?? 0)) * 10_000_000n + BigInt((f ?? '').padEnd(7, '0') || 0);
        return IndexSortable.encode(minus ? -ticks : ticks);
      }
      case 'Guid': {
        const hex = text.replace(/-/g, '').replace(/^\{|\}$/g, '').toLowerCase();
        return /^[0-9a-f]*$/.test(hex) ? hex : typed;
      }
      case 'Boolean': return text.toLowerCase() === 'true' ? '1' : text.toLowerCase() === 'false' ? '0' : typed;
      default: return typed;
    }
  } catch {
    return typed;
  }
}

// decimal.ToString("G29") of a typed number: its digits with trailing fractional zeros dropped, an exponent applied.
function decimalG29(text) {
  const [mantissaText, exponent] = text.toLowerCase().split('e');
  let negative = mantissaText.startsWith('-');
  const mantissa = mantissaText.replace(/^[+-]/, '');
  const [wholeText, fractionText = ''] = mantissa.split('.');
  let digits = (wholeText || '0') + fractionText;
  let point = (wholeText || '0').length + Number(exponent ?? 0);
  if (point <= 0) { digits = '0'.repeat(1 - point) + digits; point = 1; }
  if (point > digits.length) digits = digits.padEnd(point, '0');
  const whole = digits.slice(0, point).replace(/^0+(?=\d)/, '');
  const fraction = digits.slice(point).replace(/0+$/, '');
  if (whole === '0' && fraction === '') negative = false;
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}
