/**
 * <pitch>
 * A BLOB REFERENCE as a record holds it (AtomicFileDatabase/AtomicFileDatabase/BlobReference.cs, BlobLayout.cs, DESIGN.BlobChunks.md): what a
 * `blob-reference` field's base64 string says -- a tiny blob's own bytes, one chunk's hash and length, or a tree's head, height, length, chunk size and
 * tail -- and the size table that decides which shape a length takes. For showing a field, not for reading the chunks it names.
 * </pitch>
 * <pledge>
 * `decodeReference(bytes)` reads exactly one reference, as `BlobReference.Decode` does, and refuses (RangeError) exactly what it refuses: an unknown
 * kind, a cut-short or over-long encoding, a hash naming no kind, a chunk of no bytes, and a tree whose height, head kind or tail does not match its
 * length and chunk size. `decodeField(text)` reads the base64 string a record holds (or the object a logged change carries). The size functions
 * (`tinyThreshold`, `fanOut`, `kindOf`, `heightOf`, `tailKindOf`, `isSolo`) answer as `BlobLayout`'s do. Both are held to the engine's corpus
 * `conformance/blobs/references.json` (its `layout` and `decode` cases; the `hash` cases need XXH3-128, which this reader does not compute).
 * </pledge>
 * <plan>Pure: the engine's unsigned varint (varint.js), the hash's 16 bytes shown as 32 lower-case hex digits, no I/O and no Node imports.</plan>
 * <pin>The stored form and the size table are the engine's Pin (docs/PIN.md, *Blob references*); this module reads them, never another spelling.</pin>
 */

import { decodeUnsigned } from './varint.js';

/** The reference shapes, by their kind byte. */
export const REFERENCE_KINDS = Object.freeze(['tiny', 'chunk', 'tree']);
/** How a tree's tail is held, by its tail byte. */
export const TAIL_KINDS = Object.freeze(['none', 'inline', 'chunk']);
/** What a hash names, by its top four bits. */
export const HASH_KINDS = Object.freeze({ 1: 'data', 2: 'node' });

export const MINIMUM_CHUNK_BYTES = 256;
export const MAXIMUM_CHUNK_BYTES = 1 << 20;
export const MAXIMUM_TINY_THRESHOLD = 256;
export const MAXIMUM_HEIGHT = 8;
const HASH_BYTES = 16;

function validChunkSize(chunkBytes) {
  if (!Number.isInteger(chunkBytes) || chunkBytes < MINIMUM_CHUNK_BYTES || chunkBytes > MAXIMUM_CHUNK_BYTES || (chunkBytes & (chunkBytes - 1)) !== 0) {
    throw new RangeError(`A chunk size is a power of two from ${MINIMUM_CHUNK_BYTES} to ${MAXIMUM_CHUNK_BYTES}.`);
  }
}

/** The length below which a blob is held in its reference: min(256, P/8). */
export function tinyThreshold(chunkBytes) {
  validChunkSize(chunkBytes);
  return Math.min(MAXIMUM_TINY_THRESHOLD, chunkBytes / 8);
}

/** The children one tree node holds: P/16. */
export function fanOut(chunkBytes) {
  validChunkSize(chunkBytes);
  return chunkBytes / HASH_BYTES;
}

/** The shape a blob of `length` bytes takes: 'tiny', 'chunk' or 'tree'. */
export function kindOf(length, chunkBytes) {
  if (!(length >= 0)) throw new RangeError('A length is not negative.');
  if (length < tinyThreshold(chunkBytes)) return 'tiny';
  return length <= chunkBytes ? 'chunk' : 'tree';
}

/** The height of the tree over `fullChunks` chunks: the smallest h with F <= fan-out^h. */
export function heightOf(fullChunks, chunkBytes) {
  if (!(fullChunks >= 1)) throw new RangeError('A tree holds at least one full chunk.');
  const f = BigInt(fanOut(chunkBytes));
  const chunks = BigInt(fullChunks);
  let covered = 1n;
  for (let height = 0; height <= MAXIMUM_HEIGHT; ++height) {
    if (chunks <= covered) return height;
    covered *= f;
  }
  throw new RangeError(`A blob tree is at most ${MAXIMUM_HEIGHT} levels tall.`);
}

/** How a tail of `tailBytes` is held: 'none', 'inline' or 'chunk'. */
export function tailKindOf(tailBytes, chunkBytes) {
  validChunkSize(chunkBytes);
  if (!(tailBytes >= 0 && tailBytes < chunkBytes)) throw new RangeError('A tail is shorter than a chunk.');
  if (tailBytes === 0) return 'none';
  return tailBytes < tinyThreshold(chunkBytes) ? 'inline' : 'chunk';
}

/** Whether a chunk of `chunkLength` bytes is stored on its own rather than packed: at least half the chunk size. */
export function isSolo(chunkLength, chunkBytes) {
  validChunkSize(chunkBytes);
  return chunkLength >= chunkBytes / 2;
}

function hex(bytes) {
  let text = '';
  for (const b of bytes) text += b.toString(16).padStart(2, '0');
  return text;
}

/**
 * Reads exactly one reference from its stored form.
 * @param {Uint8Array} bytes
 * @returns {{ kind: string, length: number, hash?: string, hashKind?: string, height?: number, chunkBytes?: number, tailKind?: string, tailHash?: string, inline?: Uint8Array }}
 * @throws {RangeError} when the bytes are not exactly one well-formed reference
 */
export function decodeReference(bytes) {
  let at = 0;
  const byte = () => {
    if (at >= bytes.length) throw new RangeError('A blob reference was cut short.');
    return bytes[at++];
  };
  const scalar = () => {
    const { value, length } = decodeUnsigned(bytes, at);
    at += length;
    return value;
  };
  const take = (count) => {
    if (bytes.length - at < count) throw new RangeError('A blob reference was cut short in its bytes.');
    const slice = bytes.subarray(at, at + count);
    at += count;
    return slice;
  };
  const hash = () => {
    const raw = take(HASH_BYTES);
    const kind = HASH_KINDS[raw[0] >> 4];
    if (!kind) throw new RangeError(`A blob hash names an unknown kind (${raw[0] >> 4}).`);
    return { hash: hex(raw), kind };
  };
  const kind = REFERENCE_KINDS[byte()];
  let reference;
  if (kind === 'tiny') {
    const length = scalar();
    if (length >= BigInt(MAXIMUM_TINY_THRESHOLD)) throw new RangeError(`A tiny blob reference holds ${length} bytes.`);
    reference = { kind, length: Number(length), inline: take(Number(length)) };
  } else if (kind === 'chunk') {
    const head = hash();
    const length = scalar();
    if (head.kind !== 'data') throw new RangeError('A chunk reference names a data chunk.');
    if (length < 1n || length > BigInt(MAXIMUM_CHUNK_BYTES)) throw new RangeError(`A chunk blob reference holds ${length} bytes.`);
    reference = { kind, length: Number(length), hash: head.hash, hashKind: head.kind };
  } else if (kind === 'tree') {
    const head = hash();
    const height = scalar();
    const length = scalar();
    const log2 = scalar();
    if (log2 < 8n || log2 > 20n || length > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('A tree blob reference has an impossible chunk size or length.');
    const chunkBytes = 1 << Number(log2);
    const total = Number(length);
    if (kindOf(total, chunkBytes) !== 'tree') throw new RangeError('A tree blob is longer than one chunk.');
    const expectedHeight = heightOf(Math.floor(total / chunkBytes), chunkBytes);
    if (BigInt(expectedHeight) !== height) throw new RangeError('A tree blob reference\'s height does not match its length.');
    if (head.kind !== (expectedHeight === 0 ? 'data' : 'node')) throw new RangeError('A tree\'s head is the wrong kind for its height.');
    const tailBytes = total % chunkBytes;
    const tailKind = TAIL_KINDS[byte()];
    if (tailKind === undefined) throw new RangeError('A tree blob reference has an unknown tail kind.');
    if (tailKind !== tailKindOf(tailBytes, chunkBytes)) throw new RangeError('A tree blob reference\'s tail does not match its length.');
    reference = { kind, length: total, hash: head.hash, hashKind: head.kind, height: expectedHeight, chunkBytes, tailKind };
    if (tailKind === 'inline') {
      if (scalar() !== BigInt(tailBytes)) throw new RangeError('A tree blob reference\'s inline tail has the wrong length.');
      reference.inline = take(tailBytes);
    } else if (tailKind === 'chunk') {
      const tail = hash();
      if (tail.kind !== 'data' || scalar() !== BigInt(tailBytes)) throw new RangeError('A tree blob reference\'s tail chunk is wrong.');
      reference.tailHash = tail.hash;
    }
  } else {
    throw new RangeError('A blob reference has an unknown kind.');
  }
  if (at !== bytes.length) throw new RangeError(`A blob reference is followed by ${bytes.length - at} more bytes.`);
  return reference;
}

/**
 * Reads a `blob-reference` field as a record holds it: a base64 string, or (in a logged change only) `{ reference, content }`; or the reference's stored
 * bytes themselves, as a `.dtx` table page holds a file entry's content (codec/table.js).
 * @param {string|Uint8Array|{reference: string, content?: string}} value
 */
export function decodeField(value) {
  if (value instanceof Uint8Array) return decodeReference(value);
  const text = typeof value === 'string' ? value : value?.reference;
  if (typeof text !== 'string') throw new RangeError('A blob reference field is a base64 string.');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; ++i) bytes[i] = binary.charCodeAt(i);
  return decodeReference(bytes);
}

/** A short human description of a decoded reference, as an explorer shows the field. */
export function describeReference(reference) {
  if (reference.kind === 'tiny') return `${reference.length} bytes, inline`;
  if (reference.kind === 'chunk') return `${reference.length} bytes, chunk ${reference.hash}`;
  return `${reference.length} bytes, tree ${reference.hash} (height ${reference.height}, ${reference.chunkBytes}-byte chunks, tail ${reference.tailKind})`;
}
