// A LOCAL FOLDER as the store's files: what a page opened straight from disk (`file://`, no server of any kind) reads instead of HTTP. Each
// maker below returns a LocalSource (files.js): `read(segments)` → bytes | null, `file(segments)` → the File itself | null (a picture, handed
// to URL.createObjectURL and never read into memory here), `list(segments)` → physical entries, where `segments` are
// the PHYSICAL names StoreFiles computed (the local-disk backing's spelling: percent-encoded, `^` case shift, then each object's version
// entries `{stem}ꔯ{N}{ext}`, a file or a version directory — src/store/ldlayout.js). StoreFiles finds an object's current version by LISTING its
// folder through `list` and then reads the entry it names, so a source only ever lists and reads names that are on disk; nothing here
// re-encodes anything. Hand one to `openSession(null, { source })`. (2026-12-23) `list(segments, signal, { stat: true })` gives each file's size and
// time as well (its File's `size` and `lastModified`): the store census asks for it, every other listing does not, since it costs a lookup per file.
//
// THREE WAYS IN, by what the browser has (localSourceSupport says which):
//   directoryHandleSource   a FileSystemDirectoryHandle: `showDirectoryPicker()` (Chromium) or a folder dropped on a Chromium page
//                           (`DataTransferItem.getAsFileSystemHandle()`). LAZY: one getDirectoryHandle per folder segment (cached,
//                           bounded), one listing of the object's folder (a store's folders hold a few dozen entries) and one
//                           getFileHandle + getFile per object read. Opening a 100k-file store costs the objects read.
//   directoryEntrySource    a FileSystemDirectoryEntry: a folder dropped where there is no handle (`webkitGetAsEntry()`: Firefox, Safari).
//                           LAZY in the same way, through the old callback API (getDirectory / getFile / file()).
//   fileListSource          a FileList from `<input type="file" webkitdirectory>` (every evergreen browser). The browser has already
//                           ENUMERATED the folder (that is the input's cost: a 100k-file store is 100k File objects, no bytes); the source
//                           is a Map from relative path to File, each File read with `.arrayBuffer()` only when a page is wanted. A listing
//                           is a lookup in a folder index built from the map on the first one.
// A missing object is null, never an error: over HTTP a 404 is a probe miss, and here NotFoundError (and TypeMismatchError, a file where a
// folder was expected, or the reverse) is the same answer. Anything else (a permission the browser withdrew) is thrown.
//
// NOTHING IS REMEMBERED across reloads. A `file://` page has an opaque origin, and a handle stored in IndexedDB there would need its
// permission re-granted by a click anyway (see README.md "No server at all").
//
// No DOM beyond the File System APIs it is handed, no Node imports: the makers take the handle / entry / files as arguments, so node:test
// drives them with fakes.

import { LruCache, throwIfAborted } from './files.js';
import { versionOf } from './ldlayout.js';

const MAX_CACHED_FOLDERS = 4096;       // folder handles kept (a store's folders: layers × families × levels — thousands at most)
const MAX_LIST_ENTRIES = 100_000;      // one listing is bounded (a store's folders hold a few dozen entries; `l/r/` a handful)
const MAX_DEPTH = 64;                  // a store's paths are a few levels deep; a longer one is not a store path
const MAX_ENTRY_BATCHES = 10_000;      // readEntries() hands back ~100 entries per call
const MANIFEST = 'database.json.gz';

/** The folder a relative path's database.json.gz version entry is in (`…/database.json.gzꔯ1.gz`, or `…/database.json.gzꔯ1.gz/cꔯ…`), or null. */
function manifestFolderOf(p) {
  const segments = p.split('/');
  for (const k of [segments.length - 1, segments.length - 2]) {
    if (k >= 0 && versionOf(segments[k], MANIFEST) !== null) return segments.slice(0, k).map((s) => s + '/').join('');
  }
  return null;
}

const isMissing = (e) => e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError' || e?.name === 'NotFoundErr' || e?.code === 8;

/** The name a local source is shown under, as a URL-like label (`local:<folder>/`); a store's own name comes from its root record. */
function labelUrl(name) { return `local:${encodeURIComponent(name || 'folder')}/`; }

/**
 * What this browser offers for reading a local folder.
 * @param {object} [g] the global object (tests pass a fake)
 * @returns {{directoryPicker: boolean, directoryInput: boolean, dropHandle: boolean, dropEntry: boolean}}
 */
export function localSourceSupport(g = globalThis) {
  const itemProto = g.DataTransferItem?.prototype;
  return {
    directoryPicker: typeof g.showDirectoryPicker === 'function',
    directoryInput: !!g.HTMLInputElement && 'webkitdirectory' in g.HTMLInputElement.prototype,
    dropHandle: !!itemProto && typeof itemProto.getAsFileSystemHandle === 'function',
    dropEntry: !!itemProto && typeof itemProto.webkitGetAsEntry === 'function',
  };
}

/**
 * Asks for a folder with the File System Access picker (Chromium). Rejects with an AbortError when the person cancels.
 * @param {object} [g]
 * @param {{id?: string}} [options]  the picker's memory slot: the store folder and the pictures folder each start where they were last chosen
 */
export async function pickDirectory(g = globalThis, options = {}) {
  if (typeof g.showDirectoryPicker !== 'function') throw new Error('this browser has no folder picker (showDirectoryPicker)');
  const handle = await g.showDirectoryPicker({ id: options.id ?? 'wfdbx-store', mode: 'read' });
  return directoryHandleSource(handle);
}

// ---------------------------------------------------------------------------------------------------------- a directory handle

/**
 * A FileSystemDirectoryHandle as a LocalSource.
 * @param {FileSystemDirectoryHandle} root
 * @param {{maxCachedFolders?: number}} [options]
 */
export function directoryHandleSource(root, options = {}) {
  if (!root || root.kind !== 'directory') throw new TypeError('directoryHandleSource needs a directory handle');
  // Folder path ('' = the root) → Promise<handle | null>. A promise, so concurrent probes of one folder share one lookup.
  const folders = new LruCache(options.maxCachedFolders ?? MAX_CACHED_FOLDERS);
  folders.set('', Promise.resolve(root));

  function folder(segments) {
    if (segments.length > MAX_DEPTH) return Promise.resolve(null);
    const key = segments.join('/');
    const cached = folders.get(key);
    if (cached) return cached;
    const parent = folder(segments.slice(0, -1));
    const found = parent.then((dir) => dir ? dir.getDirectoryHandle(segments[segments.length - 1]).catch((e) => { if (isMissing(e)) return null; throw e; }) : null);
    // A failure other than "absent" is not cached: the next read asks again.
    found.catch(() => { if (folders.peek(key) === found) folders.delete(key); });
    folders.set(key, found);
    return found;
  }

  return {
    kind: 'directory-handle',
    name: root.name,
    url: labelUrl(root.name),
    async read(segments, signal) {
      const file = await this.file(segments, signal);
      if (!file) return null;
      throwIfAborted(signal);
      return new Uint8Array(await file.arrayBuffer());
    },
    async file(segments, signal) {
      throwIfAborted(signal);
      const dir = await folder(segments.slice(0, -1));
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(segments[segments.length - 1]);
        return await handle.getFile();
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    },
    async list(segments, signal, options) {
      const dir = await folder(segments);
      if (!dir) return [];
      const out = [];
      for await (const [name, handle] of dir.entries()) {
        throwIfAborted(signal);
        // `stat` (the census): the File each handle names, for its size and time; a lookup per entry, so only when asked
        if (options?.stat && handle.kind !== 'directory') out.push(statOf(name, await handle.getFile().catch(() => null)));
        else out.push({ name, size: null, dir: handle.kind === 'directory' });
        if (out.length >= MAX_LIST_ENTRIES) break;
      }
      return out;
    },
  };
}

/** A file's listing entry with its size and time (`stat`): what a File says, or no size and no time when it could not be read. */
function statOf(name, file) {
  const modified = Number(file?.lastModified);
  return { name, size: Number.isFinite(file?.size) ? file.size : null, dir: false, ...(Number.isFinite(modified) && modified > 0 ? { modified } : {}) };
}

// ---------------------------------------------------------------------------------------------------------- a dropped entry

// The entry API is callback-shaped; these make it promise-shaped.
const entryCall = (fn) => new Promise((resolve, reject) => fn(resolve, reject));

/**
 * A FileSystemDirectoryEntry (a dropped folder, `webkitGetAsEntry()`) as a LocalSource.
 * @param {FileSystemDirectoryEntry} root
 * @param {{maxCachedFolders?: number}} [options]
 */
export function directoryEntrySource(root, options = {}) {
  if (!root || !root.isDirectory) throw new TypeError('directoryEntrySource needs a directory entry');
  const folders = new LruCache(options.maxCachedFolders ?? MAX_CACHED_FOLDERS);
  folders.set('', Promise.resolve(root));

  function folder(segments) {
    if (segments.length > MAX_DEPTH) return Promise.resolve(null);
    const key = segments.join('/');
    const cached = folders.get(key);
    if (cached) return cached;
    const found = folder(segments.slice(0, -1)).then((dir) => dir
      ? entryCall((ok, fail) => dir.getDirectory(segments[segments.length - 1], {}, ok, fail)).catch((e) => { if (isMissing(e)) return null; throw e; })
      : null);
    found.catch(() => { if (folders.peek(key) === found) folders.delete(key); });
    folders.set(key, found);
    return found;
  }

  return {
    kind: 'directory-entry',
    name: root.name,
    url: labelUrl(root.name),
    async read(segments, signal) {
      const file = await this.file(segments, signal);
      if (!file) return null;
      throwIfAborted(signal);
      return new Uint8Array(await file.arrayBuffer());
    },
    async file(segments, signal) {
      throwIfAborted(signal);
      const dir = await folder(segments.slice(0, -1));
      if (!dir) return null;
      try {
        const entry = await entryCall((ok, fail) => dir.getFile(segments[segments.length - 1], {}, ok, fail));
        return await entryCall((ok, fail) => entry.file(ok, fail));
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    },
    async list(segments, signal, options) {
      const dir = await folder(segments);
      if (!dir) return [];
      const reader = dir.createReader();
      const out = [];
      // readEntries hands back a batch per call until an empty one: bounded by batches and entries.
      for (let batch = 0; batch < MAX_ENTRY_BATCHES && out.length < MAX_LIST_ENTRIES; ++batch) {
        throwIfAborted(signal);
        const entries = await entryCall((ok, fail) => reader.readEntries(ok, fail));
        if (!entries.length) break;
        for (const e of entries) {
          if (options?.stat && !e.isDirectory) out.push(statOf(e.name, await entryCall((ok, fail) => e.file(ok, fail)).catch(() => null)));
          else out.push({ name: e.name, size: null, dir: !!e.isDirectory });
        }
      }
      return out.slice(0, MAX_LIST_ENTRIES);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------- a FileList

/** A File's path below the folder the person chose, '/'-separated (webkitRelativePath includes the chosen folder's own name first). */
function relativePathOf(file) {
  return String(file.webkitRelativePath || file.relativePath || file.name).replace(/\\/g, '/');
}

/**
 * The files of `<input type="file" webkitdirectory>` (or any File[] carrying webkitRelativePath) as a LocalSource. The store's root is the
 * folder holding the SHALLOWEST database.json.gz (a version of it, as the local-disk backing names one: `database.json.gzꔯ1.gz`), so choosing the
 * store folder or its parent both work; files outside it are ignored.
 * Nothing is read here: a File's bytes are read when a page is wanted.
 * @param {FileList|File[]} files
 * @param {{folder?: boolean}} [options]  folder: the root is the folder CHOSEN, whatever it holds (a corpus folder, read for its pictures)
 * @returns {LocalSource & {files: Map<string, File>}}
 */
export function fileListSource(files, options = {}) {
  const list = Array.from(files ?? []);
  let root = null;
  for (const f of options.folder ? [] : list) {
    const dir = manifestFolderOf(relativePathOf(f));
    if (dir === null) continue;
    if (root === null || dir.split('/').length < root.split('/').length) root = dir;
  }
  // No database.json.gz: the whole choice is the "store", so the open fails as NOT_A_STORE with the folder's name.
  if (root === null) {
    const first = list.length ? relativePathOf(list[0]) : '';
    root = first.includes('/') ? first.slice(0, first.indexOf('/') + 1) : '';
  }
  const map = new Map();
  for (const f of list) {
    const p = relativePathOf(f);
    if (p.startsWith(root) && p.length > root.length) map.set(p.slice(root.length), f);
  }
  const name = root.replace(/\/$/, '').split('/').pop() || 'folder';
  let folded = null;   // lower-cased path → File, built on the first miss of `file()`
  let folders = null;  // folder path → Map(name → entry), built on the first `list()`: every object read lists its folder
  return {
    kind: 'file-list',
    name,
    url: labelUrl(name),
    files: map,
    async read(segments, signal) {
      throwIfAborted(signal);
      const file = map.get(segments.join('/'));
      if (!file) return null;
      const bytes = new Uint8Array(await file.arrayBuffer());
      throwIfAborted(signal);
      return bytes;
    },
    async file(segments, signal) {
      throwIfAborted(signal);
      const key = segments.join('/');
      const exact = map.get(key);
      if (exact) return exact;
      // A corpus written on Windows names its files without regard to case (`assets/Map.JPG` for `map.jpg`); a store's names are exact.
      if (!folded) { folded = new Map(); for (const [p, f] of map) if (!folded.has(p.toLowerCase())) folded.set(p.toLowerCase(), f); }
      return folded.get(key.toLowerCase()) ?? null;
    },
    async list(segments, signal, options) {
      throwIfAborted(signal);
      // The folder index: one pass over the map (no bytes), then each listing is a lookup. It holds an entry per file and folder, the same
      // order of memory as the map of Files the input already handed over.
      if (!folders) {
        folders = new Map();
        for (const [p, f] of map) {
          const parts = p.split('/');
          for (let depth = 0; depth < parts.length && depth < MAX_DEPTH; ++depth) {
            const folder = parts.slice(0, depth).join('/');
            let entries = folders.get(folder);
            if (!entries) folders.set(folder, entries = new Map());
            const leaf = depth === parts.length - 1;
            if (!entries.has(parts[depth]) && entries.size < MAX_LIST_ENTRIES) entries.set(parts[depth], { name: parts[depth], size: leaf ? f.size ?? null : null, dir: !leaf });
          }
        }
      }
      const listed = [...(folders.get(segments.join('/'))?.values() ?? [])];
      if (!options?.stat) return listed;
      // `stat` (the census): each file's own time, which the input's File carries
      const prefix = segments.length ? segments.join('/') + '/' : '';
      return listed.map((e) => (e.dir ? e : statOf(e.name, map.get(prefix + e.name) ?? null)));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------- a drop

/**
 * The source for a folder dropped on the page, or null when the drop holds no folder. MUST be called synchronously inside the `drop`
 * handler: a DataTransfer's items are readable only during the event, so both lookups start before anything awaits.
 * @param {DataTransfer} dataTransfer
 * @returns {Promise<LocalSource|null>}
 */
export function sourceFromDrop(dataTransfer) {
  const items = [...(dataTransfer?.items ?? [])].filter((i) => i.kind === 'file');
  // Both started now, while the event is live: a handle (Chromium, lazy and permissioned) and an entry (everywhere else).
  const handles = items.map((i) => (typeof i.getAsFileSystemHandle === 'function' ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
  const entries = items.map((i) => (typeof i.webkitGetAsEntry === 'function' ? i.webkitGetAsEntry() : null));
  return (async () => {
    for (let k = 0; k < items.length; ++k) {
      const handle = await handles[k];
      if (handle?.kind === 'directory') return directoryHandleSource(handle);
      if (entries[k]?.isDirectory) return directoryEntrySource(entries[k]);
    }
    return null;
  })();
}

/** @typedef {import('./files.js').LocalSource} LocalSource */
