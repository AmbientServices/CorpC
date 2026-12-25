// The host page's start-up (src/web/index.html, and the single-file build dist/explorer.html): open the page's own content, else the data the
// query string names, else offer "Open database…" (opener.js) for a local folder (SPEC.md "Where code and data come from").
//
//   over http(s)                  the page's OWN content first (data-index: content/ beside a built page). When it opens it is the page's
//                                 only data: ?store= ?corpus= ?bucket= are ignored and no opener is offered
//   ?store=<url>                  otherwise, that store over HTTP (an error is shown in the tabs): in the page when it is on the page's own
//                                 origin, else in the SANDBOXED FRAME
//   no ?store=                    the opener, in the sandboxed frame (a local folder is data the page does not trust either)
//   from file://                  no content is probed (a file:// page can fetch nothing) and no frame is made (the page's origin is already
//                                 opaque): ?store= if named, else the opener at once
//
// THE FRAME is this same page, loaded into <iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"> with the same query and
// hash: its origin is opaque, so nothing in it reaches this page. A page knows it is the frame by its ORIGIN, never by its address (a crafted
// link cannot make a top-level page take the frame's part): an opaque origin over http(s), or the frame origin its markup names
// (data-frame-origin, `npm run build -- --frame-origin`; the frame is then loaded from there, sandboxed but with its own origin). The frame
// tells this page its context's hash by postMessage, and this page mirrors it into its own address, so a reload or a copied link comes back.
// THE HASH names the context (#tab=documents&id=12&record=40 — src/web/shell/urlstate.js): the Explorer lands there, or on history.state after a
// reload; on file:// the folder cannot be named, so the opener comes first and the context is applied once a store is chosen (README "Links and history").
// ?corpus= ?theme= ?tab= ?listing= ?layout= are read as README "Serving a store" lists them; ?cache= sets a store's decoded-page budget (README "Large stores"); ?bucket=<url> is where `listing=s3` sends its ListObjectsV2 when the
// store is served through a CDN (the store URL's path, less the bucket URL's when it starts with it, is the key prefix: src/store/files.js). `window.explorer` is the Explorer once one has opened, and
// <html data-ready="true"> says so; while the opener is up it is data-ready="opener".

import { Explorer } from './explorer.js';
import { StoreOpener } from './opener.js';
import { localSourceSupport } from '../../store/localfiles.js';

/** What the frame may do: run its scripts, and open links and pictures in new tabs as their own sites. Never this page's origin, never this page's address. */
export const FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
/** The most a hash the frame reports may hold (urlstate's contexts are far shorter); a longer one is not mirrored. */
const MAX_MIRRORED_HASH = 4096;

/**
 * @param {HTMLElement} app   the page's #app (data-index: the page's own content; data-corpus: where the corpus's own files are served;
 *                            data-frame-origin: where the frame is loaded from, when not this page's own URL)
 * @returns {Promise<Explorer|HTMLIFrameElement>}  the Explorer, or (data this page does not trust) the frame that runs it
 */
export async function startHost(app) {
  const doc = app.ownerDocument;
  const win = doc.defaultView ?? globalThis;
  const params = new URLSearchParams(win.location.search);
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') doc.documentElement.dataset.theme = theme;
  const fromDisk = win.location.protocol === 'file:';
  const framed = !fromDisk && isTheFrame(win, app);
  const common = {
    corpusUrl: params.get('corpus') ?? app.dataset.corpus,
    root: app,
    initial: params.get('tab') ?? undefined,
    listing: params.get('listing') ?? undefined,
    layout: params.get('layout') ?? undefined,
    s3: bucketOf(params),
    cacheBytes: cacheOf(params),
    ...(framed ? { onAddress: (hash) => tellPage(win, { wfdbx: 'address', hash, title: doc.title }) } : {}),
  };
  if (framed) {
    // Back and Forward in the frame move its address without a write of the Explorer's: the page is told those too.
    const tell = () => tellPage(win, { wfdbx: 'address', hash: win.location.hash, title: doc.title });
    win.addEventListener('popstate', tell);
    win.addEventListener('hashchange', tell);
  }
  const named = params.get('store');
  let why = '';
  if (!fromDisk && !framed && app.dataset.index) {
    // The page's own content, as its markup names it: nothing in the address chooses another source or corpus while it opens.
    const own = await Explorer.create({ ...common, corpusUrl: app.dataset.corpus, s3: undefined, dataUrl: app.dataset.index });
    if (own.session) return ready(win, own);
    if (!named) why = `No store was named in the address, and the page's own content (${app.dataset.index}) did not open: ${own.error?.message ?? own.error}`;
    own.destroy();
    app.classList.remove('cf-app');
  }
  // A URL the person named is theirs to fix: its error stays in the tabs. Only data on this page's own origin is read in the page: a store,
  // a corpus or a bucket anywhere else sends the whole reading to the frame.
  const foreign = [named, params.get('corpus'), params.get('bucket')].some((url) => url && !onThisOrigin(url, win));
  if (named && (framed || fromDisk || !foreign)) return ready(win, await Explorer.create({ ...common, dataUrl: named }));
  if (!fromDisk && !framed) return frameFor(app, win);
  // The frame cannot show the folder picker (a sandboxed document may not) or take a dropped folder's handle: its folder input reads the folder.
  const support = framed ? { ...localSourceSupport(win), directoryPicker: false, dropHandle: false } : undefined;
  const opener = new StoreOpener(app, { message: why, support });
  doc.documentElement.dataset.ready = 'opener';
  // Bounded by the person: each try is one choice of theirs.
  for (;;) {
    const source = await opener.next();
    // Built in #app itself: the panels measure their layout as they mount, which a hidden holder would not have.
    // A local folder holds the store, not the corpus: without ?corpus= no corpus file is fetched, and once the store is open the shell asks
    // for the folder its pictures are in (session.sourceRoot names it: shell/pictures.js).
    const attempt = await Explorer.create({ ...common, corpusUrl: params.get('corpus') ?? null, source, root: app });
    if (attempt.session) {
      opener.destroy();
      return ready(win, attempt);
    }
    attempt.destroy();
    app.classList.remove('cf-app');
    opener.show();
    opener.showError(`Could not open the folder "${source.name}": ${attempt.error?.message ?? attempt.error}`);
  }
}

// ?cache=<bytes> (or 64MB / 256M / 1G): a store's decoded-page budget; anything else (or nothing) is the default.
function cacheOf(params) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmg]?)b?\s*$/i.exec(params.get('cache') ?? '');
  if (!m) return undefined;
  const bytes = Math.floor(Number(m[1]) * ({ '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 })[m[2].toLowerCase()]);
  return bytes > 0 ? bytes : undefined;
}

// ?bucket=https://bucket.s3.region.amazonaws.com/ with ?store=https://cdn.example.com/stores/a/ → list bucket keys under `stores/a/`.
function bucketOf(params) {
  const bucket = params.get('bucket');
  if (!bucket) return undefined;
  const base = globalThis.location?.href;
  const bucketUrl = new URL(bucket.endsWith('/') ? bucket : bucket + '/', base);
  const storeUrl = new URL(params.get('store') ?? '', base);
  let prefix = decodeURIComponent(storeUrl.pathname).replace(/^\//, '');
  const bucketPath = decodeURIComponent(bucketUrl.pathname).replace(/^\//, '');
  if (storeUrl.origin === bucketUrl.origin && prefix.startsWith(bucketPath)) prefix = prefix.slice(bucketPath.length);
  return { bucketUrl: bucketUrl.href, prefix };
}

function ready(win, explorer) {
  win.explorer = explorer;
  win.document.documentElement.dataset.ready = 'true';
  if (isTheFrame(win, win.document.getElementById('app') ?? {})) tellPage(win, { wfdbx: 'address', hash: win.location.hash, title: win.document.title });
  return explorer;
}

/**
 * Whether this page is the frame: told by its ORIGIN, which an address cannot fake. A sandboxed frame's origin is opaque ("null") over
 * http(s); a frame loaded from the frame origin the markup names is on that origin and inside another page.
 */
export function isTheFrame(win, app) {
  if (win.location.protocol !== 'http:' && win.location.protocol !== 'https:') return false;
  if (win.origin === 'null') return true;
  const frameOrigin = app?.dataset?.frameOrigin;
  return !!frameOrigin && win.location.origin === originOf(frameOrigin) && win.parent !== win;
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

/** Whether a data URL the address names is on this page's own origin (and so trusted as the page is). */
export function onThisOrigin(url, win) {
  try { return new URL(url, win.location.href).origin === win.location.origin; } catch { return false; }
}

// The frame's report to the page around it. Not a secret (a hash and a title), so any parent may hear it.
function tellPage(win, message) {
  if (win.parent === win) return;
  try { win.parent.postMessage(message, '*'); } catch { /* a page gone away hears nothing */ }
}

/**
 * Hands the page over to the frame: the same page, same query and hash, sandboxed (and loaded from data-frame-origin when the markup names
 * one). Its reports of where it is are mirrored into this page's address and title; nothing else it sends is read.
 * @returns {HTMLIFrameElement}
 */
function frameFor(app, win) {
  const doc = win.document;
  const here = win.location;
  const frame = doc.createElement('iframe');
  frame.className = 'cf-frame';
  frame.title = 'WebAtomicFileDatabaseExplorer';
  const frameOrigin = originOf(app.dataset.frameOrigin ?? '');
  // With a frame origin of its own the frame keeps that origin (its storage works); it is still another origin than this page's.
  frame.setAttribute('sandbox', frameOrigin ? `${FRAME_SANDBOX} allow-same-origin` : FRAME_SANDBOX);
  frame.src = new URL(`${here.pathname}${here.search}${here.hash}`, frameOrigin ?? here.href).href;
  win.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.wfdbx !== 'address' || typeof m.hash !== 'string' || m.hash.length > MAX_MIRRORED_HASH || !/^(#[^\s]*)?$/.test(m.hash)) return;
    try { win.history.replaceState(win.history.state, '', m.hash || `${here.pathname}${here.search}`); } catch { /* an address that cannot be written stays as it is */ }
    if (typeof m.title === 'string' && m.title) doc.title = m.title.slice(0, 200);
  });
  app.classList.remove('cf-app');
  app.replaceChildren(frame);
  doc.documentElement.dataset.ready = 'frame';
  frame.focus();
  return frame;
}
