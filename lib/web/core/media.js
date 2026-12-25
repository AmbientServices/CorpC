/**
 * <pitch>
 * MEDIA FROM A STORE OVER HTTP: a URL of the page's own origin that a <video>, an <audio> or an <img> loads and SEEKS like any media URL, for a file
 * of the database's file system that no one object holds (src/store/filesystem.js). The page's half of src/web/media-sw.js: the worker turns the
 * element's range requests into messages, and this answers them by reading the chunks each range covers through the session.
 * </pitch>
 * <pledge>
 * `MediaBridge.start()` registers the worker where one can run — a page of http or https (localhost included) that is not in the sandboxed frame
 * (an opaque origin has no service workers) — and resolves whether this page is now controlled by it; it never throws. `urlFor(session, path,
 * { length, type })` is a URL for file `path` of `session` while the bridge is active (null otherwise), valid while the page holds it among its
 * MAX_TOKENS most recent ones. A request for it is answered with exactly the bytes asked for (`parseRange`), typed `type`, read a piece of at most
 * PIECE_BYTES at a time as the element pulls, and stopped when the element cancels. Nothing here holds more than one piece per request in flight.
 * </pledge>
 * <plan>
 * The message shapes are media-sw.js's (its Pin). A token is random (crypto.randomUUID), so a URL names nothing outside this page's memory. The
 * session reads (`blobRead`) go through the session's own chunk cache, so a seek back to a place just played costs no request.
 * </plan>
 */

/** The worker's file, beside the page (its scope is the folder it is served from, and the page must be inside it). */
export const MEDIA_WORKER = 'media-sw.js';
/** The path segment below the worker's scope its URLs are under (media-sw.js MEDIA_SEGMENT). */
export const MEDIA_SEGMENT = 'wfdbx-media';
/** The most bytes one pull reads. */
export const PIECE_BYTES = 256 * 1024;
/** Tokens (URLs) kept; an older one stops being served. */
export const MAX_TOKENS = 256;
/** How long start() waits for the worker to take control of the page. */
const CONTROL_TIMEOUT_MS = 10_000;

/**
 * `bytes=a-b` / `bytes=a-` / `bytes=-n` against a length: `{ start, end }` (inclusive), 'unsatisfiable', or null for no (usable) range — what a media
 * element asks (one range; anything else is answered whole).
 */
export function parseRange(header, size) {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(String(header ?? ''));
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (start >= size || end < start) return 'unsatisfiable';
  }
  return { start, end };
}

/** The head of the answer to `range` over a file of `length` bytes typed `type`: `{ status, headers, start, end }`. */
export function headFor(range, length, type) {
  const r = range ? parseRange(range, length) : null;
  const base = { 'Content-Type': type || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  if (r === 'unsatisfiable') return { status: 416, headers: { ...base, 'Content-Range': `bytes */${length}` }, start: 0, end: -1 };
  if (!r) return { status: 200, headers: { ...base, 'Content-Length': String(length) }, start: 0, end: length - 1 };
  return { status: 206, headers: { ...base, 'Content-Length': String(r.end - r.start + 1), 'Content-Range': `bytes ${r.start}-${r.end}/${length}` }, start: r.start, end: r.end };
}

/**
 * Serves one request on `port` from `read(offset, length, signal)` (a file `length` bytes long typed `type`): the head, then a piece per pull. Bounded
 * by the window: each pull advances it by at least one byte or ends it. Exported for the tests (a MessageChannel works in Node).
 */
export function serveOnPort(port, range, { length, type, read }) {
  const head = headFor(range, length, type);
  const controller = new AbortController();
  let at = head.start;
  port.postMessage({ head: { status: head.status, headers: head.headers } });
  if (head.status !== 200 && head.status !== 206) { port.close(); return; }
  port.onmessage = async (e) => {
    if (e.data?.type === 'cancel') { controller.abort(); port.close(); return; }
    if (e.data?.type !== 'pull') return;
    if (at > head.end) { port.postMessage({ done: true }); return; }
    try {
      const n = Math.min(PIECE_BYTES, head.end - at + 1);
      const bytes = await read(at, n, controller.signal);
      if (!bytes || bytes.length === 0) { port.postMessage({ error: 'the file ended early' }); return; }
      at += bytes.length;
      const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      port.postMessage({ bytes: buffer }, [buffer]);
    } catch (err) {
      if (!controller.signal.aborted) port.postMessage({ error: String(err?.message ?? err) });
    }
  };
}

/** The page's half of the media service worker (the Pledge above). */
export class MediaBridge {
  constructor(win = globalThis) {
    this.win = win;
    this.tokens = new Map();   // token → { session, path, length, type }, oldest first
    this.active = false;
    this.scope = null;
    this.starting = null;
    this.onMessage = (e) => this.#answer(e);
  }

  /** Registers the worker (once) and resolves whether it controls this page. Never throws: a page without one shows media another way. */
  start() {
    this.starting ??= this.#start().catch(() => false);
    return this.starting;
  }

  async #start() {
    const win = this.win;
    const sw = win.navigator?.serviceWorker;
    const protocol = win.location?.protocol;
    if (!sw || !(protocol === 'http:' || protocol === 'https:') || win.isSecureContext === false) return false;
    const url = new URL(MEDIA_WORKER, win.location.href);
    const registration = await sw.register(url.href, { scope: new URL('./', url).href });
    sw.addEventListener('message', this.onMessage);
    sw.startMessages?.();
    if (!sw.controller) {
      // Claimed on activation (media-sw.js): the page is controlled without a reload, once the worker is active.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, CONTROL_TIMEOUT_MS);
        sw.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    this.scope = registration.scope;
    this.active = !!sw.controller;
    return this.active;
  }

  /**
   * A URL for file `path` of `session`, or null when the bridge is not active.
   * @param {object} session  the display's session (src/session/session.js): its `blobRead` reads the bytes
   * @param {string} path  the file's path in the database's file system (an entry's `blob`)
   * @param {{length: number, type: string, name?: string}} info
   */
  urlFor(session, path, info) {
    if (!this.active || !this.scope) return null;
    const token = this.win.crypto.randomUUID();
    this.tokens.set(token, { session, path, length: info.length, type: info.type });
    for (const k of this.tokens.keys()) { if (this.tokens.size <= MAX_TOKENS) break; this.tokens.delete(k); }
    const name = info.name ?? String(path).split('/').pop() ?? 'file';
    return `${this.scope}${MEDIA_SEGMENT}/${token}/${encodeURIComponent(name)}`;
  }

  #answer(e) {
    const data = e.data;
    if (data?.type !== 'wfdbx-media') return;
    const port = e.ports?.[0];
    if (!port) return;
    const held = this.tokens.get(data.token);
    if (!held) { port.postMessage({ unknown: true }); port.close(); return; }
    serveOnPort(port, data.range, {
      length: held.length, type: held.type,
      read: (offset, length, signal) => held.session.blobRead(held.path, { offset, length, signal }),
    });
  }

  /** Stops answering (the shell is torn down). */
  dispose() {
    this.win.navigator?.serviceWorker?.removeEventListener?.('message', this.onMessage);
    this.tokens.clear();
    this.active = false;
  }
}
