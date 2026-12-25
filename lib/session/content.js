/**
 * <pitch>
 * A FILE'S CONTENTS, for the viewers that show them (the search drill's right pane, the Documents `o` file viewer, a file hit's KWIC): one
 * byte-bounded SEQUENTIAL reader whatever the bytes come from. What a session's `openContent` is made of.
 * </pitch>
 * <pledge>
 * A reader is `read(n)` → the next up to n bytes (Uint8Array) or null at the end; `done`; `close()`; one read in flight at a time. Where the
 * bytes come from, in order (SPEC "Pictures and file contents (blobs)", BEHAVIOR.Common §9.2):
 *   1. the file's COPY — its own bytes, copied into the database's file system at sync (FsEntry.Blob, the copy's path; session.blobReader: each
 *      read reads only the chunks its bytes are in, src/store/filesystem.js);
 *   2. for a split document (Markdown, HTML), its RECOMPOSITION — the pieces in reading order, each
 *      heading re-emitted at its level with as many `#` as its nesting depth, a blank line between pieces (DocumentToc.RecomposeAsync:
 *      logical, not byte for byte — markup and front matter are gone), labelled "recomposed from the store";
 *   3. the corpus (`?corpus=` / the exe's and the dev server's `/corpus/`, the session's `corpusUrl`), for a store without files' copies;
 *   4. otherwise a NotFound error saying why.
 * No reader holds more than it was asked for.
 * </pledge>
 * <plan>
 * The corpus over HTTP is asked a range: a 206 answers it, a 200 is streamed and cancelled once enough bytes arrived. A recomposition walks reading
 * order from the document's first place with `window`, reading RECOMPOSE_BATCH records at a time, at most MAX_RECOMPOSED_PIECES.
 * </plan>
 */

import * as entries from './entries.js';

export const KWIC_SOURCE_BYTES = 256 * 1024;
export const VIEW_FIRST_BYTES = 2 * 1024 * 1024;
export const VIEW_MORE_BYTES = 512 * 1024;
/** What a recomposed document's view says it is. */
export const RECOMPOSED_LABEL = 'recomposed from the store';
/** Pieces read per step of a recomposition (one window read, then one records() batch). */
const RECOMPOSE_BATCH = 256;
/** The most pieces a recomposition reads (DocumentSplitter's cap on one document). */
const MAX_RECOMPOSED_PIECES = 100_000;
/** The most `#` a recomposed heading carries (DocumentToc.MaxHashes). */
const MAX_HASHES = 32;

/** The URL a document's source file is served at under the corpus. Each segment encoded, so a name with `#` or `?` is still a path. */
export function sourceUrl(corpusUrl, path) {
  return String(corpusUrl ?? 'corpus/').replace(/\/?$/, '/') + String(path ?? '').split('/').map(encodeURIComponent).join('/');
}

/**
 * A byte-bounded reader over one file under the corpus URL. `read(n)` returns the next up-to-n bytes (Uint8Array) or null at the end.
 * One read in flight at a time is the caller's rule; `close()` releases the stream.
 */
export class SourceReader {
  constructor(url, signal) {
    this.url = url;
    this.signal = signal;
    this.offset = 0;          // bytes handed out so far
    this.done = false;
    this.stream = null;       // the reader of a 200 response we are streaming through
    this.pending = null;      // bytes read from the stream past what was asked
    this.ranged = null;       // null until the first answer; then whether the server honours Range
    this.origin = 'corpus';
  }

  async read(n) {
    if (this.done) return null;
    if (this.stream) return this.#fromStream(n);
    const headers = { Range: `bytes=${this.offset}-${this.offset + n - 1}` };
    const response = await fetch(this.url, { headers, signal: this.signal });
    if (response.status === 416) { this.done = true; return null; }
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
      err.name = response.status === 404 ? 'NotFound' : 'HttpError';
      throw err;
    }
    if (response.status === 206) {
      this.ranged = true;
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.offset += bytes.length;
      const total = /\/(\d+)\s*$/.exec(response.headers.get('Content-Range') ?? '')?.[1];
      if (bytes.length < n || (total !== undefined && this.offset >= Number(total))) this.done = true;
      return bytes;
    }
    // The whole file came back: stream it, taking only what was asked (the next read continues from the same stream).
    this.ranged = false;
    this.stream = response.body?.getReader() ?? null;
    if (!this.stream) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.done = true;
      this.offset = bytes.length;
      return bytes;
    }
    return this.#fromStream(n);
  }

  async #fromStream(n) {
    const parts = [];
    let have = 0;
    if (this.pending) { parts.push(this.pending); have = this.pending.length; this.pending = null; }
    // Bounded by bytes: each iteration adds a non-empty chunk or ends the stream.
    while (have < n) {
      const { value, done } = await this.stream.read();
      if (done) { this.done = true; this.stream = null; break; }
      if (value?.length) { parts.push(value); have += value.length; }
    }
    const all = concat(parts, have);
    const out = all.length > n ? all.subarray(0, n) : all;
    if (all.length > n) this.pending = all.slice(n);
    this.offset += out.length;
    if (this.done && this.pending) this.done = false;
    if (!this.stream && !this.pending) this.done = true;
    return out;
  }

  close() {
    try { this.stream?.cancel(); } catch { /* already closed */ }
    this.stream = null;
    this.pending = null;
    this.done = true;
  }
}

/**
 * A split document read back from its pieces, as UTF-8 bytes in bounded steps: the reading-order walk from the document's first place
 * (`seek({documentId})`, then `window` forward) while the places are this document's, their records read a batch at a time.
 */
export class RecompositionReader {
  constructor(session, fileId, signal) {
    this.session = session;
    this.fileId = fileId;
    this.signal = signal;
    this.done = false;
    this.origin = 'recomposed';
    this.pending = null;       // encoded bytes past what the last read asked for
    this.cursor = undefined;   // the last place read (undefined: not started)
    this.exhausted = false;
    this.first = true;
    this.pieces = 0;
    this.encoder = new TextEncoder();
  }

  async read(n) {
    if (this.done) return null;
    const parts = [];
    let have = 0;
    if (this.pending) { parts.push(this.pending); have = this.pending.length; this.pending = null; }
    // Bounded: each step reads at most RECOMPOSE_BATCH pieces, and the walk ends at the document's end or MAX_RECOMPOSED_PIECES.
    while (have < n && !this.exhausted) {
      const places = await this.#nextPlaces();
      if (!places.length) { this.exhausted = true; break; }
      const records = await this.session.records(places.map((p) => p.id), { signal: this.signal });
      let text = '';
      for (const r of records) {
        if (!r || !entries.isPiece(r)) continue;
        const body = entries.plainText(r);
        const line = entries.isHeading(r) ? '#'.repeat(Math.max(1, Math.min(MAX_HASHES, entries.depthOf(r)))) + ' ' + body : body;
        text += (this.first ? '' : '\n\n') + line;
        this.first = false;
      }
      if (text) { const bytes = this.encoder.encode(text); parts.push(bytes); have += bytes.length; }
    }
    const all = concat(parts, have);
    const out = all.length > n ? all.subarray(0, n) : all;
    if (all.length > n) this.pending = all.slice(n);
    if (this.exhausted && !this.pending) this.done = true;
    return out;
  }

  async #nextPlaces() {
    if (this.pieces >= MAX_RECOMPOSED_PIECES) return [];
    const mine = (p) => p && p.documentId === this.fileId;
    let places;
    if (this.cursor === undefined) {
      const start = await this.session.seek({ documentId: this.fileId }, { signal: this.signal });
      if (!mine(start)) return [];
      const w = await this.session.window(start.id, { after: RECOMPOSE_BATCH - 1, signal: this.signal });
      places = w.places.slice(Math.max(0, w.index));
    } else {
      const w = await this.session.window(this.cursor, { after: RECOMPOSE_BATCH, signal: this.signal });
      places = w.places.slice(w.index + 1);
    }
    const out = [];
    for (const p of places) { if (!mine(p)) { this.exhausted = true; break; } out.push(p); }
    if (out.length) this.cursor = out[out.length - 1].id;
    else this.exhausted = true;
    this.pieces += out.length;
    return out;
  }

  close() { this.done = true; this.pending = null; }
}

function concat(parts, length) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Whether a file entry is a SPLIT document on this session: it has a first place in reading order. */
export async function isSplitDocument(session, entry, signal) {
  if (!entry || !entries.isFile(entry) || entry.tumbler === null || entry.tumbler === undefined) return false;
  const start = await session.seek({ documentId: entry.id }, { signal });
  return !!start && start.documentId === entry.id;
}

/**
 * Opens the reader for a FILE entry's contents (see the header for the order): what a session's `openContent` does, the session saying where its
 * corpus is. Rejects with an error named 'NotFound' whose message says why when nothing can be read.
 * @param {import('./session.js').Session} session
 * @param {import('./session.js').Entry} entry
 * @param {{corpusUrl?: string|null, signal?: AbortSignal}} [options]  corpusUrl absolute or page-relative; null: no corpus here
 * @returns {Promise<{reader: {read: (n: number) => Promise<Uint8Array|null>, done: boolean, close: () => void}, origin: 'blob'|'recomposed'|'corpus', label: string|null, path: string}>}
 */
export async function openContent(session, entry, options = {}) {
  const { corpusUrl = null, signal } = options;
  const path = entries.pathOf(entry) ?? '';
  if (entry?.blob) {
    const reader = await session.blobReader(entry.blob, { signal });
    if (reader) return { reader, origin: 'blob', label: null, path };
  }
  if (await isSplitDocument(session, entry, signal)) {
    return { reader: new RecompositionReader(session, entry.id, signal), origin: 'recomposed', label: RECOMPOSED_LABEL, path };
  }
  if (corpusUrl) return { reader: new SourceReader(sourceUrl(corpusUrl, path), signal), origin: 'corpus', label: null, path };
  const why = session.hasBlobs
    ? 'The store holds no copy of this file (it is over the sync\'s size cap, or its type opts out), and no corpus is served to this page.'
    : "The corpus's own files are not served to this page (this store was synced before files were copied into it: re-sync it to include them).";
  throw Object.assign(new Error(why), { name: 'NotFound' });
}

/** The first `bytes` of a file entry's contents as text (UTF-8, a split trailing character dropped), for a file hit's KWIC. */
export async function readHeadOf(session, entry, bytes, options = {}) {
  const { reader } = await session.openContent(entry, options);
  try {
    const data = await reader.read(bytes);
    return new TextDecoder('utf-8').decode(data ?? new Uint8Array(0), { stream: true });
  } finally {
    reader.close();
  }
}

/** The first `bytes` of a corpus URL as text (UTF-8, a split trailing character dropped). */
export async function readHead(url, bytes, signal) {
  const reader = new SourceReader(url, signal);
  try {
    const data = await reader.read(bytes);
    return new TextDecoder('utf-8').decode(data ?? new Uint8Array(0), { stream: true });
  } finally {
    reader.close();
  }
}
