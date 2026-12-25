// The .drx LEAF (DeltaRecordLeafCodec<V> in AtomicFileDatabase/AtomicFileDatabase/DeltaRecordChunkCodec.cs, magic ARX1, format version 0): one page of a
// long-keyed family — records, index bookkeeping, redo anchors, scoped-id bookkeeping — whose values are modifications.
//
// Payload, after the frame: count, key-region length, the delta-coded keys (first = low bound + zigzag, then previous + 1 + scalar; the low bound
// is 0 when unspecified), schema-region length, the schema region (one scalar: the registered schema VERSION the page's shaped values are written
// under; an empty region or 0 means unshaped), length-table length, the per-entry block lengths, then the value blocks.
// A value block is a kind scalar (JsonLayerChangeDeltaValueCodec), then:
//   0 json       the modification's own JSON (a chain, an increment, anything the binary kinds do not cover)
//   3 assign     the assigned value as JSON text (camelCase names: TacoSerialization's policy)
//   4 nothing    no payload
//   5 delete     no payload: the delete TOMBSTONE (LayerChange.Delete): the key is absent
//   6 shaped     an assign whose value is positional against the page's schema version (schema.js `decodeShaped`; the schema's names)
//   7 merge      a MERGE of a present value (a write-once or merged value's copy: an immutable type's record, a caller-keyed write-once one), its JSON
//   8 shaped     a merge whose value is positional, as 6 is
//   9 assignNull no payload: an assign of NULL, a stored null (present), which is not a delete (2026-12-18)
// A record family's value is the FLAT ROW (format 12, DESIGN.FlatRecords.md): the record's own members, the engine classes its type declares among them
// (modifiedBy and modifiedUtc, version, isLatest and deleted, indexSchema and indexParser, scopedIds); a record that is not an object is `{data: …}`.
// `splitEnvelope` separates the inner
// record from the audit fields (matching names case-insensitively, since the shaped and JSON paths spell them differently).
// No Node imports: this module runs unchanged in the browser.

import { readChunk, FormatError } from '../frame.js';
import { ScalarReader } from '../varint.js';
import { expandDeltaKeysTyped, blockOffsetsTyped, LongKeys } from './keys.js';
import { decodeShaped, parseJson, withDefaults } from '../schema.js';

export const RECORD_LEAF_MAGIC = 'ARX1';
export const RECORD_EXTENSION = '.drx';

/** Record modification kinds, as persisted. 0/3/4 mean what they mean in the index family. */
export const RECORD_KIND = Object.freeze({ json: 0, assign: 3, nothing: 4, delete: 5, shapedAssign: 6, merge: 7, shapedMerge: 8, assignNull: 9 });

const utf8 = new TextDecoder('utf-8');

/**
 * Decodes a record-family leaf page.
 * @param {Uint8Array} bytes the page exactly as stored (zero bytes = the empty leaf)
 * @param {{ low?: number|string|null, treeId?: string, catalog?: import('../schema.js').SchemaCatalog, envelope?: boolean }} [context]
 *   `low`: the page's low bound (null/undefined when unspecified); `treeId`: the family folder segment, which is what a schema is looked up by;
 *   `catalog`: the store's schema catalog (required only to read shaped values); `envelope`: whether values are AuditData envelopes to split
 *   (true for a Record family)
 * @returns {Promise<RecordLeaf>}
 */
export async function decodeRecordLeaf(bytes, context = {}) {
  if (bytes.length === 0) return new RecordLeaf(null, new Uint8Array(0), 0, new LongKeys(new Float64Array(0)), 0, new Uint32Array(1), context);
  const { frame, payload } = await readChunk(bytes, RECORD_LEAF_MAGIC);
  const reader = new ScalarReader(payload);
  let count;
  let keys;
  let schemaVersion = 0;
  let offsets;
  try {
    count = reader.number();
    const keysLength = reader.number();
    const keysStart = reader.offset;
    reader.offset = keysStart + keysLength;
    const shapeLength = reader.number();
    const shapeStart = reader.offset;
    reader.offset = shapeStart + shapeLength;
    if (shapeLength > 0) schemaVersion = new ScalarReader(payload, shapeStart, shapeStart + shapeLength).number();
    const lengthsLength = reader.number();
    const lengthsStart = reader.offset;
    const lengthsEnd = lengthsStart + lengthsLength;
    if (keysStart + keysLength > payload.length || lengthsEnd > payload.length) throw new RangeError('a region runs past the payload');
    keys = expandDeltaKeysTyped(payload, keysStart, keysStart + keysLength, count, context.low);
    offsets = blockOffsetsTyped(payload, lengthsStart, lengthsEnd, count);
  } catch (error) {
    throw new FormatError(`A record leaf's header, keys or length table are corrupt: ${error.message}`, { cause: error });
  }
  return new RecordLeaf(frame, payload, count, keys, schemaVersion, offsets, context);
}

/**
 * A decoded record leaf, kept compact because a cached page is charged what it holds (files.js PageCache): the inflated payload, the keys in
 * one typed array (LongKeys), the block offsets in a Uint32Array. A value is decoded when asked for and NOT remembered — the session keeps the
 * records it wants; a page of 23,000 records must not become 23,000 objects because one was read.
 */
export class RecordLeaf {
  constructor(frame, payload, count, keys, schemaVersion, offsets, context) {
    this.role = 'leaf';
    this.family = 'record';
    this.frame = frame;
    this.count = count;
    this.longKeys = keys;
    /** The registered schema version this page's shaped values are written under (0 = none). */
    this.schemaVersion = schemaVersion;
    this.payload = payload;
    this.offsets = offsets;
    this.treeId = context.treeId ?? '';
    this.catalog = context.catalog ?? null;
    this.envelope = context.envelope ?? false;
  }

  /** Every entry's key under the long rule, as a fresh array (tests, tools; a reader asks `keyAt`). */
  get keys() { return this.longKeys.toArray(); }

  /** Entry `i`'s key under the long rule. */
  keyAt(i) { return this.longKeys.at(i); }

  /** What holding this page costs: the payload (its whole buffer: a stored page's payload is a view of the object's bytes) and the tables. */
  get retainedBytes() { return this.payload.buffer.byteLength + this.longKeys.byteLength + this.offsets.byteLength + 256; }

  blockAt(i) { return this.payload.subarray(this.offsets[i], this.offsets[i + 1]); }

  /** Entry `i`'s modification kind ('assign' | 'assignNull' | 'delete' | 'nothing' | 'merge' | 'json'), from the block's first scalar alone. */
  kindAt(i) {
    if (i < 0 || i >= this.count) throw new RangeError(`The page holds ${this.count} entries.`);
    const kind = new ScalarReader(this.payload, this.offsets[i], this.offsets[i + 1]).number();
    switch (kind) {
      case RECORD_KIND.delete: return 'delete';
      case RECORD_KIND.assignNull: return 'assignNull';
      case RECORD_KIND.nothing: return 'nothing';
      case RECORD_KIND.json: return 'json';
      case RECORD_KIND.assign: case RECORD_KIND.shapedAssign: return 'assign';
      case RECORD_KIND.merge: case RECORD_KIND.shapedMerge: return 'merge';
      default: throw new FormatError(`A record chunk carries modification kind ${kind}, which this build does not recognize.`);
    }
  }

  /**
   * Entry `i`'s value: `{ kind, shaped, value?, json?, data? }` — `value` is the stored value as decoded (for a record family, the whole row); with
   * `envelope`, `data` is the record. Decoded afresh on every call.
   */
  valueAt(i) {
    if (i < 0 || i >= this.count) throw new RangeError(`The page holds ${this.count} entries.`);
    return this.#decode(this.blockAt(i));
  }

  #decode(block) {
    const reader = new ScalarReader(block);
    const kind = reader.number();
    const rest = block.subarray(reader.offset);
    switch (kind) {
      case RECORD_KIND.delete: return { kind: 'delete', shaped: false };
      case RECORD_KIND.assignNull: return { kind: 'assignNull', shaped: false, value: null };
      case RECORD_KIND.nothing: return { kind: 'nothing', shaped: false };
      case RECORD_KIND.json: return { kind: 'json', shaped: false, json: parseJson(utf8.decode(rest)) };
      case RECORD_KIND.assign: return this.#assigned(this.#underVersion(parseJson(utf8.decode(rest))), false);
      case RECORD_KIND.merge: return this.#assigned(this.#underVersion(parseJson(utf8.decode(rest))), false, 'merge');
      case RECORD_KIND.shapedAssign: case RECORD_KIND.shapedMerge: {
        // The names are not in the payload, so a missing schema version means the values cannot be attributed at all: fail loudly, as the C# does.
        const shape = this.catalog?.shapeForTree(this.treeId, this.schemaVersion);
        if (!shape) throw new FormatError(`A record chunk of '${this.treeId}' names schema version ${this.schemaVersion}, which this database's registered schemas do not contain.`);
        return this.#assigned(withDefaults(decodeShaped(rest, shape), shape), true, kind === RECORD_KIND.shapedMerge ? 'merge' : 'assign');
      }
      default:
        throw new FormatError(`A record chunk carries modification kind ${kind}, which this build does not recognize.`);
    }
  }

  // A record read under the defaults of the schema version its page names (withDefaults); a page of no version, or no catalog, reads as stored.
  #underVersion(value) {
    if (!this.catalog || !(this.schemaVersion > 0)) return value;
    return withDefaults(value, this.catalog.shapeForTree(this.treeId, this.schemaVersion));
  }

  #assigned(value, shaped, kind = 'assign') {
    const out = { kind, shaped, value };
    if (this.envelope) Object.assign(out, splitEnvelope(value));
    return out;
  }

  find(key) { return this.longKeys.search(key); }

  *entries() {
    for (let i = 0; i < this.count; ++i) yield { key: this.keyAt(i), value: this.valueAt(i) };
  }
}

/**
 * The engine's flattenable classes (EngineMembers, format 12), as a stored property's `flattenedFrom` names the record member holding one: a member that
 * came from one of these is the engine's, set by it, and not one of a table's fields. `timestamp` (`timestampUtc`, a record's own time) since format 14.
 */
export const ENGINE_CLASSES = Object.freeze(['audited', 'versioned', 'indexed', 'scopedIdentifiers', 'timestamp']);

/**
 * A stored row's record: the row itself, the members of the engine classes its type declares among its own, or its `data` when that is all it holds (a
 * record that is not an object: RowJsonConverter). Which members are an engine class's is the stored schema's to say (their `flattenedFrom`), never a
 * name's: a type that declares no engine class may name members of its own as the engine's are named (format 12).
 * @returns {{ data: unknown }}
 */
export function splitEnvelope(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return { data: null };
  const own = Object.entries(row);
  const nested = own.length === 1 && own[0][0].toLowerCase() === 'data' && (own[0][1] === null || typeof own[0][1] !== 'object' || Array.isArray(own[0][1]));
  return { data: nested ? own[0][1] : row };
}
