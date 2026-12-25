/**
 * <pitch>Draws the pictures of the reading view whose glyphs come near the screen, whole and once, without moving the reader's place.</pitch>
 * <pledge>
 * A picture far from the screen is never fetched; at most MAX_DECODING load at once; a failure is remembered for the view and the first is named; an
 * object URL lives exactly as long as a glyph of its picture (plus a bounded idle set). Where the bytes come from is the shell's (`pictures`): a URL the
 * `<img>` loads itself, or a Blob made into an object URL.
 * </pledge>
 * <plan>The comments below.</plan>
 */
// PICTURES IN THE READING FLOW (DocumentsView.DrawPicturesAsync / DecodeAsync / PictureOf, for a browser). render.js puts every picture's
// glyph at its place in the text, marked with where the picture is; this module draws the pictures whose glyphs come near the screen.
//
// DISCOVERY IS THE OBSERVER'S and the decode is not the page's thread: an IntersectionObserver over the pane (the viewport plus the window's
// overscan) says which glyphs are close, a small GATE lets at most MAX_DECODING of them load and decode at once (`HTMLImageElement.decode()`
// runs off the main thread), and only a picture that is fully decoded is put into the flow — so a picture appears whole, once, and the view
// re-anchors on the caret in the same task. A picture far from the screen is never fetched; a row that leaves the window takes its picture
// (and any object URL) with it.
// A FAILURE IS REMEMBERED for the view's life (`failed`, keyed by the picture's URL or local path), never retried per frame, and the FIRST
// failure a view meets is named in the status line (the model: `could not draw <file>: <reason>`); a format the browser cannot draw (WMF…)
// is a failure found by its extension, before anything is fetched.
// SIZES ARE REMEMBERED (bounded) per picture, so a piece that comes back into the window is drawn with a box of the right size before its
// picture arrives, and nothing below it moves.
//
// Where the bytes are (explorer.js `pictures`): IN THE STORE — the glyph names the picture's path, `pictures.locate` finds its record (the
// reverse FsPath walk) and the record's copy in the database's file system, and the session says where that is shown from
// (session.blobSource): a URL the `<img>` loads itself (the server's file route, or the media service worker's for a picture too long to hold),
// or a Blob (put together from the file's chunks: slices of a local folder's own files, or the bytes read over HTTP), which becomes an object
// URL. Only a store without copies (a record with none) falls back to the corpus URL, or to the LOCAL folder the reader chose (a page from
// file://). An object URL is shared by every glyph of that picture and revoked when the last of them leaves the DOM (a few idle ones are kept for
// scrolling back, bounded). The session keeps no picture byte past its bounded chunk cache.

/** Pictures loading and decoding at once (Web decision: enough to fill a screen quickly, few enough not to starve the store's page reads). */
export const MAX_DECODING = 4;
/** Picture sizes remembered per view (a few numbers each). */
export const MAX_SIZES = 4096;
/** Object URLs kept alive with no glyph on screen, for scrolling back (each is a File reference, not its bytes). */
export const MAX_IDLE_URLS = 32;
/** A picture no taller than this is drawn IN the line, in place of its glyph — a footnote marker, an icon, a word set as a picture (CorpusL prints
 * words in other scripts as 13-pixel-high bitmaps) — not below it. */
export const INLINE_MAX_PX = 32;
/** Whether a picture of this natural size reads as part of its line. */
export const isInlineSize = (size) => size.h <= INLINE_MAX_PX && size.w <= 640;
/** How long an object URL handed to a new tab (click = the original) lives. */
const OPENED_URL_LIFETIME_MS = 60_000;

/** A caption from the alt text — only when the alt is words a reader would want under a picture, not a file name or a converter's label. */
export function captionOf(alt, fileName = '') {
  const text = String(alt ?? '').replace(/\s+/g, ' ').trim();
  if (text.length < 3 || text.length > 300) return '';
  if (/[\\/]/.test(text) || /\.[a-z0-9]{2,4}$/i.test(text)) return '';               // D:\TEMP\F1.OLE, U:\BOM312.TIF, a path
  if (/^(bitmap|picture|image|graphic|figure|img|pic)\b[\s\d\-_.:#]*$/i.test(text)) return '';   // Bitmap - 1133 - 2
  if (!/\p{L}{2,}/u.test(text)) return '';                                             // 12, *, a
  if (fileName && text.toLowerCase() === String(fileName).toLowerCase()) return '';     // the alt is only the file's name
  return text;
}

export class PictureLoader {
  /**
   * @param {{
   *   pane: HTMLElement,                       // the scrolling reading pane: the observer's root
   *   pictures: object|null,                   // explorer.pictures (explorer.js): resolve / file / kind
   *   failed: Map<string, string>,             // key → reason: the view's memory of pictures it could not draw
   *   onArrive: () => void,                    // a picture entered the flow (or left it): re-anchor on the caret
   *   onFailure: (name: string, reason: string) => void,   // the FIRST failure of the view (the caller names it once)
   * }} options
   */
  constructor({ pane, pictures, failed, onArrive, onFailure }) {
    this.pane = pane;
    this.pictures = pictures;
    this.failed = failed;
    this.onArrive = onArrive;
    this.onFailure = onFailure;
    this.sizes = new Map();          // key → { w, h } (insertion-ordered: the oldest goes first)
    this.queue = [];                 // glyphs waiting for the gate, nearest-first as the observer reports them
    this.queued = new Set();
    this.decoding = 0;
    this.urls = new Map();           // object key (a local path, or a store picture's key) → { url, refs }
    this.idle = new Map();           // object key → url, refs 0, oldest first
    this.named = false;
    this.disposed = false;
    // The window's own overscan: a picture is fetched when its glyph is within about a screen of the viewport, never further.
    this.observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => this.#seen(entries), { root: pane, rootMargin: '100% 0px' })
      : null;
  }

  /** The remembered natural size of a picture, or null. */
  sizeOf(key) { return this.sizes.get(key) ?? null; }

  /** Starts watching the pictures of a piece element just put into the window. */
  attach(el) {
    if (this.disposed) return;
    for (const glyph of el.querySelectorAll('.documents-glyph[data-picture="wait"]')) {
      if (this.observer) this.observer.observe(glyph);
      else this.#enqueue(glyph);
    }
  }

  /** A piece element left the window: stop watching its pictures and let their object URLs go. */
  detach(el) {
    for (const glyph of el.querySelectorAll('.documents-glyph[data-picture]')) {
      this.observer?.unobserve(glyph);
      if (this.queued.delete(glyph)) this.queue.splice(this.queue.indexOf(glyph), 1);
      if (glyph.dataset.objectUrl) { this.#release(glyph.dataset.objectKey); delete glyph.dataset.objectUrl; }
    }
  }

  /** Every object URL revoked, nothing watched (the view is going, or the picture source changed and every row is redrawn). */
  dispose() {
    this.disposed = true;
    this.observer?.disconnect();
    this.queue = [];
    this.queued.clear();
    for (const { url } of this.urls.values()) URL.revokeObjectURL(url);
    for (const url of this.idle.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.idle.clear();
  }

  /** Diagnostics: object URLs held by glyphs in the window / kept idle, decodes in flight, glyphs waiting for the gate, sizes remembered. */
  stats() { return { inUse: this.urls.size, idle: this.idle.size, decoding: this.decoding, queued: this.queue.length, sizes: this.sizes.size }; }

  #seen(entries) {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      this.observer.unobserve(e.target);
      this.#enqueue(e.target);
    }
  }

  #enqueue(glyph) {
    if (this.queued.has(glyph) || glyph.dataset.picture !== 'wait') return;
    this.queued.add(glyph);
    this.queue.push(glyph);
    this.#pump();
  }

  #pump() {
    // Bounded by the gate: at most MAX_DECODING in flight; the rest wait in the queue, which only holds glyphs that are in the window.
    while (!this.disposed && this.decoding < MAX_DECODING && this.queue.length) {
      const glyph = this.queue.shift();
      this.queued.delete(glyph);
      if (!glyph.isConnected || glyph.dataset.picture !== 'wait') continue;
      glyph.dataset.picture = 'loading';
      ++this.decoding;
      this.#load(glyph).finally(() => { --this.decoding; this.#pump(); });
    }
  }

  async #load(glyph) {
    const key = glyph.dataset.key;
    const name = glyph.dataset.name || 'the picture';
    // Found by the extension, or refused by the path rule: said without fetching anything.
    if (glyph.dataset.reason) { this.#fail(glyph, key, name, glyph.dataset.reason); return; }
    const image = new Image();
    image.decoding = 'async';
    image.alt = glyph.dataset.alt ?? '';
    image.draggable = false;
    let local = null;
    let where = null;
    const letGo = () => { if (local && glyph.dataset.objectUrl) { this.#release(local); delete glyph.dataset.objectUrl; } };
    try {
      if (glyph.dataset.storePath && !glyph.dataset.src) {
        // The picture's record and its copy: a URL the <img> fetches itself, or the copy as a Blob for an object URL.
        where = await this.pictures.locate(glyph.dataset.storePath);
        if (!glyph.isConnected || this.disposed) return;
        if (where.kind === 'none') { this.#fail(glyph, key, name, where.reason); return; }
        if (where.kind === 'url') {
          glyph.dataset.src = where.url;
          image.referrerPolicy = 'no-referrer';
          image.src = where.url;
        } else {
          local = key;
          glyph.dataset.objectKey = key;
          const url = await this.#acquire(key, () => where.file);
          if (!url) { this.#fail(glyph, key, name, 'the store has no bytes for it'); return; }
          glyph.dataset.objectUrl = url;
          image.src = url;
        }
      } else if (glyph.dataset.src) {
        image.referrerPolicy = 'no-referrer';
        image.src = glyph.dataset.src;
      } else if (glyph.dataset.localPath) {
        local = glyph.dataset.localPath;
        glyph.dataset.objectKey = local;
        const url = await this.#acquire(local, (signal) => this.pictures?.file(local, signal));
        if (!url) { this.#fail(glyph, key, name, 'the chosen folder has no such file'); return; }
        glyph.dataset.objectUrl = url;
        image.src = url;
      } else {
        return;
      }
      await image.decode();
    } catch (e) {
      if (!glyph.isConnected || this.disposed) return;
      letGo();
      const src = glyph.dataset.src;
      this.#fail(glyph, key, name, src && !local ? await reasonOf(src, !!where) : `it could not be decoded (${e?.message ?? e})`);
      return;
    }
    if (!glyph.isConnected || this.disposed) { letGo(); return; }
    const size = { w: image.naturalWidth, h: image.naturalHeight };
    this.sizes.delete(key);
    this.sizes.set(key, size);
    if (this.sizes.size > MAX_SIZES) this.sizes.delete(this.sizes.keys().next().value);
    place(glyph, image, size);
    glyph.dataset.picture = 'drawn';
    this.onArrive();
  }

  #fail(glyph, key, name, reason) {
    glyph.dataset.picture = 'failed';
    markMissing(glyph, reason);
    // A box drawn from a remembered size has nothing to hold now.
    const box = glyph.nextElementSibling?.classList.contains('documents-picture') ? glyph.nextElementSibling : null;
    if (box) { box.remove(); this.onArrive(); }
    const first = !this.failed.has(key);
    this.failed.set(key, reason);
    if (first && !this.named) { this.named = true; this.onFailure(name, reason); }
  }

  // ---- object URLs for a local folder: one per picture, shared by every glyph of it, revoked when none is left (bounded idle set) ----------

  async #acquire(path, fileOf) {
    const live = this.urls.get(path);
    if (live) { ++live.refs; return live.url; }
    const idle = this.idle.get(path);
    if (idle) { this.idle.delete(path); this.urls.set(path, { url: idle, refs: 1 }); return idle; }
    const file = await fileOf();
    if (!file || this.disposed) return null;
    const again = this.urls.get(path);   // another glyph of the same picture got there while the file was being found
    if (again) { ++again.refs; return again.url; }
    const url = URL.createObjectURL(file);
    this.urls.set(path, { url, refs: 1 });
    return url;
  }

  #release(path) {
    const live = this.urls.get(path);
    if (!live) return;
    if (--live.refs > 0) return;
    this.urls.delete(path);
    this.idle.set(path, live.url);
    while (this.idle.size > MAX_IDLE_URLS) {
      const [oldest, url] = this.idle.entries().next().value;
      this.idle.delete(oldest);
      URL.revokeObjectURL(url);
    }
  }
}

/** Marks a glyph whose picture cannot be drawn: muted, the reason on hover (it is still named and followed). */
export function markMissing(glyph, reason) {
  glyph.classList.add('is-missing');
  glyph.dataset.reason = reason;
  glyph.dataset.describe = `${glyph.dataset.alt || glyph.dataset.name || 'a picture'} — ${reason}`;
}

/**
 * Puts a decoded picture into the flow at its glyph: a small one (an icon, a footnote marker) IN the line, in place of the glyph's character;
 * any other as a block right after the glyph — the line that carries it, then the picture, then the reading goes on — with a caption from
 * its alt text when that is words.
 */
export function place(glyph, image, size) {
  image.loading = 'lazy';   // already decoded: the attribute only says what kind of picture this is to anything that inspects it
  image.width = size.w;
  image.height = size.h;
  image.dataset.path = glyph.dataset.path ?? '';
  if (glyph.dataset.src) image.dataset.src = glyph.dataset.src;
  if (isInlineSize(size)) {
    image.className = 'documents-inline-picture';
    glyph.classList.add('has-picture', 'is-inline-picture');
    glyph.replaceChildren(image);
    const box = glyph.nextElementSibling?.classList.contains('documents-picture') ? glyph.nextElementSibling : null;
    box?.remove();
    return;
  }
  glyph.classList.add('has-picture');
  let figure = glyph.nextElementSibling?.classList.contains('documents-picture') ? glyph.nextElementSibling : null;
  if (!figure) { figure = pictureBox(glyph, size); glyph.after(figure); }
  figure.classList.remove('is-pending');
  sizeVars(image, size);
  figure.querySelector('.documents-picture-box')?.replaceWith(image);
}

/**
 * The block a picture is drawn in, built before it arrives when its size is known (so its arrival moves nothing), else when it arrives.
 * `<span>`s with display: block, because it sits inside the piece's paragraph, at its glyph.
 */
export function pictureBox(glyph, size) {
  const doc = glyph.ownerDocument;
  const figure = doc.createElement('span');
  figure.className = 'documents-picture is-pending';
  figure.setAttribute('role', 'figure');
  const box = doc.createElement('span');
  box.className = 'documents-picture-box';
  sizeVars(box, size);
  figure.append(box);
  const caption = captionOf(glyph.dataset.alt, glyph.dataset.name);
  if (caption) {
    const c = doc.createElement('span');
    c.className = 'documents-caption';
    c.textContent = caption;   // text, never markup: the alt is corpus data
    figure.setAttribute('aria-label', caption);
    figure.append(c);
  }
  return figure;
}

function sizeVars(el, size) {
  el.style.setProperty('--pw', String(size.w));
  el.style.setProperty('--ph', String(size.h));
}

/** Why a picture URL did not draw, for the status line: a 404 is the corpus (or the store) lacking the file; a reachable one that did not draw is undecodable. */
async function reasonOf(src, fromStore = false) {
  try {
    const response = await fetch(src, { method: 'HEAD', referrerPolicy: 'no-referrer' });
    if (response.status === 404) return fromStore ? 'the store has no bytes for it' : 'the corpus has no such file';
    if (!response.ok) return `HTTP ${response.status}`;
    return 'it could not be decoded';
  } catch {
    // A host that does not answer a script (no CORS on a bucket) still served the <img> or not; the browser will not say which.
    return 'it could not be loaded';
  }
}

/** Opens a local picture in a new tab from a fresh object URL, revoked a while later (the tab has loaded it by then). */
export async function openLocalPicture(pictures, path, open) {
  const file = await pictures?.file(path);
  if (!file) return false;
  const url = URL.createObjectURL(file);
  open(url);
  setTimeout(() => URL.revokeObjectURL(url), OPENED_URL_LIFETIME_MS);
  return true;
}
