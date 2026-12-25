// Raw deflate (RFC 1951, no zlib or gzip wrapper: `wbits = -15`), the one compression the chunk frame uses (DeltaChunkFormat.ReadBody inflates
// through System.IO.Compression.DeflateStream). ONE async function, the backend chosen by feature detection:
//   * the browser (and Node 18+): `DecompressionStream('deflate-raw')`;
//   * Node without it: `node:zlib` `inflateRawSync`, loaded by a DYNAMIC import guarded by `typeof process`, so a browser never sees a Node import.
// The declared inflated length is enforced as the C# does: a short body is a truncated or corrupt chunk, never a half page.
// No static Node imports: this module runs unchanged in the browser.

let zlibPromise = null;

function hasDecompressionStream() {
  return typeof DecompressionStream === 'function';
}

async function nodeZlib() {
  if (typeof process === 'undefined' || !process.versions || !process.versions.node) return null;
  zlibPromise ??= import('node:zlib').catch(() => null);
  return zlibPromise;
}

async function viaStream(body) {
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Inflates a raw-deflate body.
 * @param {Uint8Array} body the deflated bytes
 * @param {number} [expectedLength] the frame's declared inflated length; when given, a different result length is an InflateError
 * @param {{ backend?: 'zlib'|'stream' }} [options] forces a backend (tests use it to run both in Node)
 * @returns {Promise<Uint8Array>}
 */
export async function inflateRaw(body, expectedLength, options = {}) {
  let out;
  try {
    const zlib = options.backend === 'stream' ? null : await nodeZlib();
    if (zlib) {
      const buffer = zlib.inflateRawSync(body);
      out = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (hasDecompressionStream()) {
      out = await viaStream(body);
    } else {
      throw new Error('No raw-deflate implementation is available: neither node:zlib nor DecompressionStream.');
    }
  } catch (error) {
    throw new InflateError(`A deflated chunk body did not inflate: ${error?.message ?? error}`, { cause: error });
  }
  if (expectedLength === undefined) return out;
  if (out.length < expectedLength) {
    throw new InflateError(`A deflated chunk body declared ${expectedLength} inflated bytes and produced fewer; the chunk is truncated or corrupt.`);
  }
  // The C# fills a buffer of exactly the declared length and stops there, so anything past it is ignored rather than refused.
  return out.length === expectedLength ? out : out.subarray(0, expectedLength);
}

/** Which backend `inflateRaw` uses here by default: 'zlib' under Node, else 'stream' (for diagnostics and tests). */
export function inflateBackend() {
  return typeof process !== 'undefined' && process.versions?.node ? 'zlib' : 'stream';
}

/** A body that would not inflate, or inflated to the wrong length. */
export class InflateError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'InflateError';
  }
}

/** Whether `bytes` are gzip (RFC 1952), by the two bytes every gzip member starts with and no JSON text can. */
export function isGzip(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Inflates gzip (RFC 1952): every control object the engine stores (`*.json.gz`, see the engine's StoredJson). The same backend choice as inflateRaw.
 * @param {Uint8Array} bytes the gzipped bytes
 * @returns {Promise<Uint8Array>}
 */
export async function gunzip(bytes) {
  const zlib = await nodeZlib();
  if (zlib) {
    const buffer = zlib.gunzipSync(bytes);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  if (!hasDecompressionStream()) throw new Error('this browser cannot inflate gzip (no DecompressionStream)');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
