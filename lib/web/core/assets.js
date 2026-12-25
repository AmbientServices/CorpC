// WHERE A PICTURE IS. A picture's target is relative to its SOURCE document, which the store remembers as a path; the picture is a file of its
// own (its record's blob in a store with blobs, else only in the corpus folder) (DocumentsView.PictureOf). The model finds one with
//     Path.GetFullPath(Path.Combine(Path.GetDirectoryName(documentFullPath), target.Replace('/', '\\')))
// where documentFullPath is FsPath's answer: the source-root folder's FileName (absolute) + the document's leaves. This module is that rule
// over the web's corpus-relative paths, with one bound the model does not need: the result must stay INSIDE the corpus root, because the web
// can only reach the corpus through a base URL (or a folder the reader chose) that holds that root and nothing above it. Anything that would
// leave it is refused and NAMED, never fetched. Pure: no DOM, no fetch — the shell (explorer.js assetUrl) and the tests use it alike.

/** What the browser draws with `<img>` (SVG only ever through `<img>`, which runs no script: a corpus is untrusted). */
export const DRAWABLE_PICTURES = /\.(bmp|png|jpe?g|gif|webp|svg)$/i;

/** Picture formats the browser cannot draw, named by what they are — detected by extension, so nothing that cannot be drawn is fetched. */
const UNDRAWABLE_FORMATS = Object.freeze({
  wmf: 'WMF', emf: 'EMF', pcx: 'PCX', tif: 'TIFF', tiff: 'TIFF', pict: 'PICT', pct: 'PICT', dib: 'DIB', ole: 'OLE', eps: 'EPS', cgm: 'CGM',
});

/** The most segments a resolved path may have (a directory tree is never this deep; a longer target is made up). */
export const MAX_ASSET_SEGMENTS = 256;

/**
 * Whether the browser can draw the file at `path`, by its extension.
 * @param {string} path
 * @returns {{drawable: true, format: string} | {drawable: false, format: string, reason: string}}
 */
export function pictureFormat(path) {
  const name = String(path ?? '').split('/').pop();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (DRAWABLE_PICTURES.test(name)) return { drawable: true, format: ext.toUpperCase() };
  const known = UNDRAWABLE_FORMATS[ext];
  if (known) return { drawable: false, format: known, reason: `the browser cannot draw ${known}` };
  return { drawable: false, format: ext.toUpperCase(), reason: ext ? `the browser does not draw .${ext} files` : 'it has no picture extension' };
}

// Windows' own path normalisation (Path.GetFullPath): '.' dropped, '..' up one, and a segment's trailing dots and spaces trimmed.
function normalise(segments) {
  const out = [];
  for (const raw of segments) {
    if (raw === '' || raw === '.') continue;
    if (raw === '..') { if (out.length === 0) return null; out.pop(); continue; }
    const seg = raw.replace(/[. ]+$/, '');
    if (seg === '') continue;
    out.push(seg);
    if (out.length > MAX_ASSET_SEGMENTS) return null;
  }
  return out;
}

const slashes = (s) => String(s ?? '').replace(/\\/g, '/');

/**
 * Resolves a picture (or file) target against its document, the model's way, kept inside the corpus root.
 * @param {string|null} documentPath   the document's path relative to the corpus root ('/'-separated; `session.documentPath`)
 * @param {string} target              the target as the document wrote it (a FILE target: no scheme, not an anchor)
 * @param {{sourceRoot?: string|null}} [options]  the absolute folder the corpus was synced from (`session.sourceRoot`): an ABSOLUTE target
 *   inside it is read as the corpus path it names; without it, an absolute target is outside what the web can reach
 * @returns {{ok: true, path: string, name: string} | {ok: false, reason: string, shown: string}}
 *   path: corpus-relative, '/'-separated, NOT encoded (assetHref encodes it); shown: what the status line names for a refusal
 */
export function resolveAsset(documentPath, target, options = {}) {
  const written = String(target ?? '').trim();
  const shown = written;
  if (written === '') return { ok: false, reason: 'the link names no file', shown };
  // .NET's GetFullPath refuses a NUL; control characters are never a file name a document meant.
  if (/[\u0000-\u001f]/.test(written)) return { ok: false, reason: 'the name holds characters no path may hold', shown };
  const value = slashes(written);
  const root = options.sourceRoot ? slashes(options.sourceRoot).replace(/\/+$/, '') : null;
  const drive = /^[a-z]:\//i.test(value);
  const unc = value.startsWith('//');
  if (drive || unc || value.startsWith('/') || /^[a-z]:/i.test(value)) {
    // Path.Combine keeps a ROOTED target as it is; '/x' is the root of the base's drive. Inside the source root it is that corpus path.
    if (!root) return { ok: false, reason: 'an absolute path, outside the corpus', shown };
    let absolute = value;
    if (!drive && !unc) {
      if (/^[a-z]:/i.test(value)) return { ok: false, reason: 'a drive-relative path, outside the corpus', shown };
      const rootDrive = /^([a-z]:)\//i.exec(root)?.[1] ?? '';
      absolute = rootDrive + value;
    }
    const head = unc ? '//' : absolute.slice(0, 3);
    const segments = normalise(absolute.slice(head.length).split('/'));
    const rootSegments = normalise(root.slice(unc ? 2 : /^[a-z]:\//i.test(root) ? 3 : root.startsWith('/') ? 1 : 0).split('/')) ?? [];
    const sameHead = head.toLowerCase() === (unc ? '//' : root.slice(0, 3).toLowerCase());
    // Windows compares paths without case.
    if (!segments || !sameHead || segments.length <= rootSegments.length
      || rootSegments.some((s, k) => s.toLowerCase() !== segments[k].toLowerCase())) {
      return { ok: false, reason: `outside the corpus (${root.replace(/\//g, '\\')})`, shown };
    }
    const inside = segments.slice(rootSegments.length);
    return { ok: true, path: inside.join('/'), name: inside[inside.length - 1] };
  }
  const dir = slashes(documentPath).split('/').filter(Boolean);
  dir.pop();   // Path.GetDirectoryName: the document's folder
  const segments = normalise([...dir, ...value.split('/')]);
  if (!segments) return { ok: false, reason: 'outside the corpus', shown };
  if (segments.length === 0) return { ok: false, reason: 'it names the corpus folder itself', shown };
  return { ok: true, path: segments.join('/'), name: segments[segments.length - 1] };
}

/**
 * The URL of a corpus path under a base URL: each segment percent-encoded (a name is literal — `#`, `?`, `%` and spaces are part of it, as
 * they are on disk), the base's own query kept (a signed CloudFront or S3 URL carries its signature there).
 * @param {string|URL} base   an ABSOLUTE base URL ending in '/' (resolve a relative one against the page first)
 * @param {string} path       corpus-relative, '/'-separated, not encoded
 * @returns {string}
 */
export function assetHref(base, path) {
  const url = new URL(String(base));
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  const encoded = String(path).split('/').map((s) => encodeURIComponent(s)).join('/');
  url.pathname += encoded;
  url.hash = '';
  return url.href;
}
