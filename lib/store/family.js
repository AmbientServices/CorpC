/**
 * <pitch>
 * Where one family of a type lives in a layer, and which family a stored folder is: the engine's FamilyCode, read side.
 * </pitch>
 * <pledge>
 * `familySegment` spells a known kind's folder exactly as FamilyCode.ToPathSegment does and throws for an unknown kind; `parseFamilySegment` is its
 * inverse and answers null, never throws, for anything that is not such a folder, a kind this port does not know included (a newer engine's).
 * </pledge>
 * <plan>
 * A frozen table of kind names (ROOT_KINDS) and the type folder's SortableCompactNumber spelling (compactnumber.js).
 * </plan>
 * <pin>
 * The kind names are the engine's (FamilyCode's Pin, `../docs/PIN.md`); this module copies them and owns nothing frozen.
 * </pin>
 */

// FamilyCode (AtomicFileDatabase/AtomicFileDatabase/FamilyCode.cs; `w` since format 1): a stored family is a TYPE folder and a KIND folder below the layer folder,
// `{SortableCompactNumber(typeNumber)}/{kind name}` -- `\u0003/x` is type 0's index, `\u0004/r` type 1's records. The kind names are frozen stored facts;
// the store-wide type map is type 0's `t`. A listing or a fetch spells each segment as the backing does (files.js percent-encodes them on local disk).
// No Node imports: this module runs unchanged in the browser.

import { encode, tryDecode } from './compactnumber.js';

/** The separator between a family's type folder and its kind folder (FamilyCode.Separator). */
export const SEPARATOR = '/';

/** RootKind by its frozen folder name (FamilyCode.KindName). 'u' is the retired unique family. */
export const ROOT_KINDS = Object.freeze({
  record: 'r',
  index: 'x',
  bookkeeping: 'b',
  recordVersion: 'v',
  unique: 'u',
  typeMap: 't',
  history: 'h',
  scopedIdIndex: 'ix',
  scopedIdBookkeeping: 'ib',
  // The wildcard index (RootKind.Wildcard, format 1): every rotation of each text term, read through the index codec (src/store/wildcard.js).
  wildcard: 'w',
  // A caller-keyed type's records and a mutable one's redo anchors (RootKind.KeyedRecord, KeyedRecordVersion; format 14, DESIGN.RecordKeys.md):
  // string-keyed on each record's own key. Named here so a listing knows them; their values are not read by this port.
  keyedRecord: 'k',
  keyedRecordVersion: 'kv',
  // A time series' sample chunks, aggregates and summaries (RootKind.Samples, Aggregates, Summaries, SummaryAggregates; format 15, DESIGN.TimeSeries.md): named so a listing
  // knows them. The samples are read (since 2026-11-18, timeseries.js, for the Statistics panel); the derived families, which give what the samples give, are not.
  samples: 'ss',
  aggregates: 'sa',
  summaries: 'sm',
  summaryAggregates: 'sg',
});

const KIND_BY_NAME = Object.fromEntries(Object.entries(ROOT_KINDS).map(([kind, name]) => [name, kind]));

/** The type folder for a dense type number (FamilyCode.TypeFolder). */
export function typeFolder(typeNumber) { return encode(BigInt(typeNumber)); }

/**
 * The family path for a kind and a dense type number (FamilyCode.ToPathSegment).
 * @param {keyof ROOT_KINDS} kind
 * @param {number|bigint} typeNumber
 */
export function familySegment(kind, typeNumber) {
  const name = ROOT_KINDS[kind];
  if (name === undefined) throw new RangeError(`${kind} is not a root kind.`);
  return `${typeFolder(typeNumber)}${SEPARATOR}${name}`;
}

/**
 * Parses a family path back to its kind and type number (FamilyCode.TryParsePathSegment).
 * @returns {{ kind: string, name: string, typeNumber: number|string } | null}
 */
export function parseFamilySegment(segment) {
  const at = segment.indexOf(SEPARATOR);
  if (at <= 0) return null;
  const found = tryDecode(segment.slice(0, at));
  if (!found || found.consumed !== at) return null;
  const name = segment.slice(at + 1);
  const kind = Object.prototype.hasOwnProperty.call(KIND_BY_NAME, name) ? KIND_BY_NAME[name] : undefined;
  if (kind === undefined) return null;
  return { kind, name, typeNumber: found.value };
}
