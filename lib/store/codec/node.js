// NODE pages of both delta families: separator keys only, no values.
//   * AIN1 (DeltaIndexNodeCodec, format version 0): count, then front-coded string keys seeded from the node's LOW bound. Every
//     string-keyed tree's nodes use it (an index family's, and any string-keyed family whose leaves are another codec).
//   * ARN1 (DeltaRecordNodeCodec, format version 0): count, then delta-coded long keys seeded from the low bound (0 when unspecified).
// A node of n keys routes to its children by ADJACENT PAIRS (Taco's EnumerateChildKeyPairs): an unspecified node low adds a leading child
// (unspecified, keys[0]); each (keys[i], keys[i+1]) is a child; an unspecified node high adds a trailing child (keys[n-1], unspecified). A child
// lives one level down, named by its own two bounds — unless the node is TEMPORARY (the frame's family flag): then its children are in the node's OWN level folder, and the node stands at an address a page of that level would have
// (a leaf's, at level 0) until the engine's parent update absorbs it (DESIGN.TemporaryNodes.md). A reader tells a node from a leaf by the PAGE
// HEADER (`isNodeChunk`), never by the level it found the page at.
// No Node imports: this module runs unchanged in the browser.

import { readChunk, magicOf, FormatError } from '../frame.js';
import { ScalarReader } from '../varint.js';
import { expandFrontCodedKeys, expandDeltaKeys, searchKeys } from './keys.js';

export const INDEX_NODE_MAGIC = 'AIN1';
export const RECORD_NODE_MAGIC = 'ARN1';

/** Whether `bytes` open with a node page's header (either family): the test Taco.IsNodeChunk makes before it picks a decoder. */
export function isNodeChunk(bytes) {
  const magic = magicOf(bytes);
  return magic === INDEX_NODE_MAGIC || magic === RECORD_NODE_MAGIC;
}

/**
 * Decodes a node page of either family (chosen by its magic).
 * @param {Uint8Array} bytes the page exactly as stored
 * @param {{ low?: string|number|null, high?: string|number|null }} [context] the node's own bounds (null/undefined = unspecified); `low` seeds
 *   the keys, and both decide the implied first/last children
 * @returns {Promise<NodePage>}
 */
export async function decodeNode(bytes, context = {}) {
  if (bytes.length === 0) return new NodePage(null, 'string', [], context);
  const magic = magicOf(bytes);
  if (magic !== INDEX_NODE_MAGIC && magic !== RECORD_NODE_MAGIC) {
    throw new FormatError(`The chunk does not carry the ${INDEX_NODE_MAGIC}/${RECORD_NODE_MAGIC} magic a node page requires; it was written by a different codec or for a different role.`);
  }
  const { frame, payload } = await readChunk(bytes, magic);
  const reader = new ScalarReader(payload);
  try {
    const count = reader.number();
    const keys = magic === INDEX_NODE_MAGIC
      ? expandFrontCodedKeys(payload, reader.offset, payload.length, count, context.low ?? '')
      : expandDeltaKeys(payload, reader.offset, payload.length, count, context.low);
    return new NodePage(frame, magic === INDEX_NODE_MAGIC ? 'string' : 'long', keys, context);
  } catch (error) {
    throw new FormatError(`A node page's keys are corrupt: ${error.message}`, { cause: error });
  }
}

/** A decoded node: its separator keys, the child ranges they imply, and whether it is temporary. */
export class NodePage {
  constructor(frame, keyType, keys, context) {
    this.role = 'node';
    this.frame = frame;
    this.keyType = keyType;
    this.keys = keys;
    this.low = context.low ?? null;
    this.high = context.high ?? null;
    this.temporary = !!frame?.familyFlag;
  }

  /** The children, in order: `{ low, high }` with null for an unspecified bound (Taco.EnumerateChildKeyPairs). */
  children() {
    const out = [];
    if (this.keys.length === 0) return out;
    if (this.low === null) out.push({ low: null, high: this.keys[0] });
    for (let i = 0; i < this.keys.length - 1; ++i) out.push({ low: this.keys[i], high: this.keys[i + 1] });
    if (this.high === null) out.push({ low: this.keys[this.keys.length - 1], high: null });
    return out;
  }

  /** The child whose range holds `key` (low inclusive, high exclusive), or null when the key is outside this node. */
  childFor(key) {
    const children = this.children();
    const { index, found } = searchKeys(this.keys, key, this.keyType);
    // keys[index] is the first separator >= key: an exact hit starts the child AT it, otherwise the child ends at it.
    const firstPairIndex = this.low === null ? 1 : 0;   // children[firstPairIndex + i] is (keys[i], keys[i+1])
    const childIndex = found ? firstPairIndex + index : firstPairIndex + index - 1;
    return childIndex >= 0 && childIndex < children.length ? children[childIndex] : null;
  }
}
