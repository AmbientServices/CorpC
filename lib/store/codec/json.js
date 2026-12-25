// The `.json` chunk codec (JsonTacoLeafCodec / JsonTacoNodeCodec in AtomicFileDatabase/AtomicFileDatabase/JsonTacoChunkCodec.cs), and under gzip the `.json.gz`
// one (GzipJsonTacoChunkCodec.cs; layers.js inflates first): a page is the Taco
// node serialized as JSON — `{ childMap: { keys: [...], temporary?: true } }` for a node (`temporary` present only when set: default values are
// omitted), `{ leafData: { records: [ { key, value } ] } }` for a leaf, plus any lock fields — read case-insensitively (TacoSerialization.Default).
// A page of two bytes or fewer is the legitimate empty page.
//
// Where it is used: the schema catalog tree (`y/s`) is JSON, so `schema.js` reads it through here. NO family folder of any store under test holds a
// `.json` page (every family is `.dix`/`.drx`), so a family's JSON leaf values — Modification<T> in its own polymorphic JSON — are returned exactly
// as parsed, NOT interpreted: `decodeJsonFamilyValue` throws rather than guess at a modification's JSON shape.
// No Node imports: this module runs unchanged in the browser.

import { parseJson, memberIgnoringCase } from '../schema.js';

export const JSON_EXTENSION = '.json';

const utf8 = new TextDecoder('utf-8');

/**
 * Decodes a JSON Taco page (either role).
 * @param {Uint8Array|string} bytes
 * @returns {{ role: 'node', keys: unknown[], temporary: boolean } | { role: 'leaf', records: Array<{ key: unknown, value: unknown }> } | { role: 'empty' }}
 */
export function decodeJsonPage(bytes) {
  const text = typeof bytes === 'string' ? bytes : utf8.decode(bytes);
  if (text.length <= 2) return { role: 'empty' };
  const node = parseJson(text);
  const childMap = memberIgnoringCase(node, 'childMap');
  if (childMap) return { role: 'node', keys: memberIgnoringCase(childMap, 'keys') ?? [], temporary: memberIgnoringCase(childMap, 'temporary') === true };
  const leaf = memberIgnoringCase(node, 'leafData');
  const records = (memberIgnoringCase(leaf, 'records') ?? []).map((r) => ({ key: memberIgnoringCase(r, 'key'), value: memberIgnoringCase(r, 'value') }));
  return { role: 'leaf', records };
}

/**
 * Whether a JSON page is a node, without decoding its records: the top-level `childMap` member, as JsonTacoNodeCodec.IsNodeChunk scans for it. A
 * page that is not JSON at all answers false (a probe, not a decode: the decode itself reports the corruption).
 */
export function isJsonNodeChunk(bytes) {
  try {
    const text = typeof bytes === 'string' ? bytes : utf8.decode(bytes);
    if (text.length <= 2) return false;
    return memberIgnoringCase(parseJson(text), 'childMap') !== undefined;
  } catch {
    return false;
  }
}

/**
 * A JSON FAMILY page's modification value. Not ported (no store under test has one): the engine's Modification<T> JSON is polymorphic
 * (ModificationConverter), and a guess would decode a tombstone as a value.
 */
export function decodeJsonFamilyValue() {
  throw new Error('.json family pages are not supported by this reader: no store under test contains one, so the Modification<T> JSON form (ModificationConverter) was not ported. Rebuild the store with the delta codecs.');
}
