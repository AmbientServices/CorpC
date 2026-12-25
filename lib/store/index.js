/**
 * <pitch>The store reader's package entry: what a program outside the explorer imports to read a store.</pitch>
 * <pledge>Re-exports the reader's public members; nothing else. The old blob store's members went with it (2026-11-07): the file system's are here.</pledge>
 * <pin>An export removed breaks its importers: removing one is announced in SPEC.md, as the blob store's were.</pin>
 */
// The store reader's package entry (`import { openSession } from 'web-atomic-file-database-explorer/store'`): opens a AtomicFileDatabase store's own files over HTTP
// (or a local folder source), in Node or a browser, with no DOM and no static Node import.
//
// openSession here is openBackend: it opens the store whose `<url>database.json.gz` exists. It is the same call src/session/session.js makes,
// minus the injection of the page's own RidList: without `options.core` the reader imports it from src/session/ itself (session.js coreOf),
// which in Node or a bundle is the very module `web-atomic-file-database-explorer` exports — one instance.
// (On the UNBUILT served tree, /store/ and /wfdbx/ are separate mounts and a page must go through src/session/session.js instead.)

export { openBackend, openBackend as openSession, StoreSession, StoreRefusedError, DOCUMENT_LEVEL, BODY_LEVEL, fsEntryOf } from './session.js';
export { StoreFiles, LruCache, percentEncodeSegment, percentDecodeSegment, splitPath, ATOMIC_SEPARATOR } from './files.js';
export { locateCurrent, logicalEntries, parseVersionEntry, versionName, fnv1a32, MANIFEST_INDEX } from './ldlayout.js';
export { Store, checkManifest, IMPLEMENTED_FORMAT_VERSION, OLDEST_READABLE_FORMAT_VERSION, LAYOUT } from './layers.js';
export { localSourceSupport, pickDirectory, directoryHandleSource, directoryEntrySource, fileListSource, sourceFromDrop } from './localfiles.js';
export { guidN } from './session.js';
// The old blob store's exports (`~blob` descriptors, `b/` paths) went with it (DESIGN.BlobChunks.md, *Replacing the old blob store*): a file's copy is
// read through the database's file system.
export { FileSystemReader, FileContentReader, ChunkNotFoundError, fileEntryOf, chunkLocationOf, parsePack, decodeChunk, soloPath, packPath, safeMediaType } from './filesystem.js';
