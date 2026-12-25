// The delta chunk FRAME (DeltaChunkFormat in AtomicFileDatabase/AtomicFileDatabase/DeltaIndexChunkCodec.cs), shared by all four delta chunk roles:
//
//   bytes 0-3  magic: AIX1 index leaf, AIN1 index node, ARX1 record leaf, ARN1 record node, ATX1 table leaf (its body always stored: its groups compress)
//   byte  4    version-and-flags: the role's format version in the high six bits; bit 0 = body deflated (clear = the payload stored as-is);
//              bit 1 = the family's flag (index leaf: SET = keys carry their bucket suffixes, CLEAR = every bucket was zero and was elided;
//              node: SET = a TEMPORARY node, whose children are in its OWN level folder)
//   then       varint lock-region length, then that many bytes of locks (split, merge, rewrite: each 0, or 1 + system + start time (StoredTime) + machine +
//              context; then, when bytes remain, the settled-through LSN; anything after the stamp is a later build's annotation and is not read)
//   then       varint body STORED length -- the body is exactly that long, and what follows it is the runs of parts (DESIGN.IndexAppendices.md), the
//              first of them the engine's PENDING-DELETES list: dead pages a parent update made, or the pieces a cut is about to write, for the next
//              WRITER to delete; on a format-2 index leaf the frequency and phrase runs follow it (codec/appendix.js, read by codec/index.js only
//              when a ranking or phrase read asks). Nothing here reads past the body.
//   then       deflated: varint INFLATED length, then a raw deflate stream; stored: the payload itself
//
// `readFrame` parses the frame synchronously (no inflate); `readChunk` also materializes the payload. Every check the C# ReadFrame makes is made
// here in the same order: magic, version, lock region inside the chunk, and the inflated length against both the allocation ceiling and the
// 1024x ratio cap. Errors are FormatError.
// No Node imports: this module runs unchanged in the browser.

import { decodeUnsigned, ScalarReader, toSafe, unZigZag } from './varint.js';
import { unixTimeText as unixText } from './sortable.js';
import { inflateRaw } from './inflate.js';

/** How many low bits of the version byte are flags (DeltaChunkFormat.FlagBits). */
export const FLAG_BITS = 2;
/** Version-byte bit 0: the body is deflated. */
export const DEFLATED_FLAG = 0b01;
/** Version-byte bit 1: the family's own flag (index leaf: explicit bucket suffixes; node: temporary). */
export const FAMILY_FLAG = 0b10;
/** The largest inflated chunk the C# will allocate for (Array.MaxLength). */
export const MAXIMUM_INFLATED_CHUNK_BYTES = 0x7fffffc7;
/** How much larger than its stored body an inflated chunk may claim to be. */
export const MAXIMUM_INFLATE_RATIO = 1024;

/**
 * Every delta chunk role this reader knows: magic -> the one format version the engine writes and reads (DeltaChunkFormat's role table, all reset to 0
 * with the store format, 2026-10-20), and what it is.
 */
export const CHUNK_ROLES = Object.freeze({
  AIX1: { version: 0, family: 'index', role: 'leaf', extension: '.dix' },
  AIN1: { version: 0, family: 'index', role: 'node', extension: '.dix' },
  ARX1: { version: 0, family: 'record', role: 'leaf', extension: '.drx' },
  ARN1: { version: 0, family: 'record', role: 'node', extension: '.drx' },
  ATX1: { version: 0, family: 'table', role: 'leaf', extension: '.dtx' },
});

/** A chunk whose bytes are not what its codec and role require. */
export class FormatError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'FormatError';
  }
}

const utf8 = new TextDecoder('utf-8');

/** The four magic bytes of a chunk as text, or null when it is too short to have them. */
export function magicOf(bytes) {
  if (bytes.length < 4) return null;
  return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
}

/**
 * Parses the frame of a delta chunk without inflating it.
 * @param {Uint8Array} bytes the chunk exactly as stored
 * @param {string} [expectedMagic] when given, the chunk must carry it (the codec-and-role check ReadFrame makes)
 * @returns {{ magic: string, version: number, versionAndFlags: number, deflated: boolean, familyFlag: boolean,
 *   locks: { split: object|null, merge: object|null, rewrite: object|null, settledThroughLsn: number|string },
 *   bodyOffset: number, bodyLength: number, inflatedLength: number }}
 *   `inflatedLength` is the payload's length (the declared one when deflated, the body's own when stored).
 */
export function readFrame(bytes, expectedMagic) {
  const magic = magicOf(bytes);
  if (bytes.length < 6 || magic === null || (expectedMagic !== undefined && magic !== expectedMagic) || !(magic in CHUNK_ROLES)) {
    const wanted = expectedMagic ?? Object.keys(CHUNK_ROLES).join('/');
    throw new FormatError(`The chunk does not carry the ${wanted} magic this codec and chunk role require; it was written by a different codec or for a different role.`);
  }
  const versionAndFlags = bytes[4];
  const version = versionAndFlags >> FLAG_BITS;
  const { version: expectedVersion } = CHUNK_ROLES[magic];
  if (version !== expectedVersion) {
    throw new FormatError(`The chunk is ${magic} format version ${version}, which this build does not read (it reads ${expectedVersion}).`);
  }
  const deflated = (versionAndFlags & DEFLATED_FLAG) !== 0;
  const familyFlag = (versionAndFlags & FAMILY_FLAG) !== 0;
  let at = 5;
  const lockLength = scalarAt(bytes, at);
  at += lockLength.length;
  const lockRegionLength = safeNumber(lockLength.value, 'lock region length');
  if (at + lockRegionLength > bytes.length) throw new FormatError("The chunk's lock region runs past the end of the chunk; the frame is corrupt.");
  const locks = readLocks(bytes, at, at + lockRegionLength);
  at += lockRegionLength;
  // THE BODY'S STORED LENGTH: the body is exactly that long, and the runs after it (the pending-deletes list) are never read here.
  const stored = scalarAt(bytes, at);
  at += stored.length;
  const storedLength = safeNumber(stored.value, 'body stored length');
  if (at + storedLength > bytes.length) throw new FormatError("The chunk's body stored length runs past the end of the chunk; the frame is corrupt.");
  if (!deflated) {
    const bodyLength = storedLength;
    return { magic, version, versionAndFlags, deflated, familyFlag, locks, bodyOffset: at, bodyLength, inflatedLength: bodyLength };
  }
  const declared = scalarAt(bytes, at);
  at += declared.length;
  const bodyLength = Math.min(storedLength, bytes.length - at);
  if (declared.value > BigInt(MAXIMUM_INFLATED_CHUNK_BYTES)) {
    throw new FormatError(`The chunk declares an inflated length of ${declared.value} bytes, past the ${MAXIMUM_INFLATED_CHUNK_BYTES} this build will allocate for one chunk; the frame is corrupt or was not written by this store.`);
  }
  if (declared.value > BigInt(bodyLength) * BigInt(MAXIMUM_INFLATE_RATIO)) {
    throw new FormatError(`The chunk declares an inflated length of ${declared.value} bytes from a ${bodyLength}-byte body, past the ${MAXIMUM_INFLATE_RATIO}x expansion this build will accept; the frame is corrupt or was not written by this store.`);
  }
  return { magic, version, versionAndFlags, deflated, familyFlag, locks, bodyOffset: at, bodyLength, inflatedLength: Number(declared.value) };
}

/**
 * How far into a leaf page a read goes (TacoReadDepth; DESIGN.IndexAppendices.md, "Chunks, read as far as the query needs"). Ordered: each depth
 * reads everything the one before it does. A web reader never needs WHOLE for itself (it never rewrites a page); a read that took the whole object
 * is recorded at WHOLE, since it satisfies any depth.
 */
export const READ_DEPTH = Object.freeze({ body: 0, frequency: 1, phrase: 2, whole: 3 });

/**
 * Where a delta chunk's body ends (the frame's `bodyOffset + bodyLength`), from as much of the chunk as has arrived: -1 while the frame's header has
 * not all arrived (or does not parse; the whole read that follows then reports it). Only the header is read, never the body.
 * @param {Uint8Array} prefix the chunk's first bytes
 */
export function bodyEndOf(prefix) {
  try {
    if (prefix.length < 6) return -1;
    const deflated = (prefix[4] & DEFLATED_FLAG) !== 0;
    let at = 5;
    const lockLength = decodeUnsigned(prefix, at);
    at += lockLength.length + Number(lockLength.value);
    if (at >= prefix.length) return -1;
    const stored = decodeUnsigned(prefix, at);
    at += stored.length;
    if (deflated) {
      if (at >= prefix.length) return -1;
      at += decodeUnsigned(prefix, at).length;   // the inflated length's scalar: the body is measured from after it, as readFrame measures it
    }
    const end = at + Number(stored.value);
    return Number.isSafeInteger(end) ? end : -1;
  } catch {
    return -1;
  }
}

/**
 * Parses the frame and materializes the payload (inflating when the frame says to).
 * @param {Uint8Array} bytes the chunk exactly as stored
 * @param {string} [expectedMagic]
 * @returns {Promise<{ frame: ReturnType<typeof readFrame>, payload: Uint8Array }>}
 */
export async function readChunk(bytes, expectedMagic) {
  const frame = readFrame(bytes, expectedMagic);
  const body = bytes.subarray(frame.bodyOffset, frame.bodyOffset + frame.bodyLength);   // by length: the runs after the body are not the body
  const payload = frame.deflated ? await inflateRaw(body, frame.inflatedLength) : body;
  return { frame, payload };
}

function scalarAt(bytes, at) {
  try {
    return decodeUnsigned(bytes, at);
  } catch (error) {
    throw new FormatError('The chunk frame ended in the middle of a scalar.', { cause: error });
  }
}

function safeNumber(value, what) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormatError(`The chunk's ${what} of ${value} is impossible; the frame is corrupt.`);
  return Number(value);
}

// ChunkLocks as DeltaChunkFormat.ReadLocks reads them: three optional locks, then the settle stamp when bytes remain (absent means zero). Exported for
// the page bundle's header (bundle.js), which carries the same region.
export function readLocks(bytes, start, end) {
  const reader = new ScalarReader(bytes, start, end);
  try {
    const split = readLock(reader);
    const merge = readLock(reader);
    const rewrite = readLock(reader);
    const settledThroughLsn = reader.remaining > 0 ? toSafe(BigInt.asIntN(64, reader.big())) : 0;
    return { split, merge, rewrite, settledThroughLsn };
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`The chunk's lock region is corrupt: ${error.message}`, { cause: error });
  }
}

function readLock(reader) {
  if (reader.big() === 0n) return null;
  const systemIdentifier = readString(reader) ?? '';
  // A stored time (StoredTime): zigzag seconds since 1970, then nanoseconds; given as RFC 3339 UTC text (the locks are stamped from AmbientClock.UtcNow).
  const startTime = unixText(unZigZag(reader.big()), reader.big());
  const machineName = readString(reader);
  const contextId = readString(reader);
  return { systemIdentifier, startTime, machineName, contextId };
}

// A null string and an empty one are distinguished: length + 1, with 0 meaning null.
function readString(reader) {
  const lengthPlusOne = reader.number();
  if (lengthPlusOne === 0) return null;
  return utf8.decode(reader.raw(lengthPlusOne - 1));
}
