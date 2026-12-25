/**
 * <pitch>
 * THE LOCAL-DISK VERSION LAYOUT (AmbientServer/MockFileSystem/LocalDiskVersionLayout.cs) and its STATIC MANIFEST (LocalDiskStaticManifest.cs):
 * how a store written by the local-disk backing spells an object on disk, shared by the reader (files.js, over a local folder or a plain static
 * server) and the dev server (src/server/index.js, which serves the same store by LOGICAL path). No DOM, no Node imports.
 * </pitch>
 * <pledge>
 * Every segment of a logical path is spelled by AtomicFileUtility.PercentEncode (percentEncodeSegment), exactly: no two segments name one entry on
 * any file system (not by case in any script, by canonical equivalence, by an 8.3 alias, nor as a device), with case, marks and NFC from the
 * engine's pinned table (nameunicode.js), never the browser's. Only that spelling is read, as the local-disk mount reads only it (AmbientServer
 * 0.2.30; an entry spelled the pre-2026-10-31 way is not found). A name read from a listing is NFC-normalized by the table before it is decoded.
 * An object whose encoded leaf is `{stem}{ext}` has ONE directory entry per version N, named `{stem} ꔯ N {ext}` ({ext}: the leaf's last extension
 * as .NET Path.GetExtension computes it, once; {stem}: the rest; so every writer of version N claims the same name). The entry is
 *   * a FILE holding the content, when the object's MIME type is the one its extension implies (`databaseꔯ1.json`, `%40ꔯ2.drx`); or
 *   * a DIRECTORY holding the content `c ꔯ {PercentEncode(mime)} {ext}` (`tꔯ3/cꔯapplication%2Fjson`), or the tombstone marker `ꔯdeleted` (the
 *     object is DELETED as of that version), or neither (a tombstone being swept, a dead writer's leftover: not a version, passed over).
 * The CURRENT state is the highest entry that is a live version or a tombstone. Superseded versions are pruned about a second after a newer
 * one lands, so an object normally has one entry. `AtomicSet.Tmp-…` names are writes in flight (a write's PENDING entry, `AtomicSet.Tmp-{hash}-{N}-{id}`,
 * among them); a name carrying `ꔯ` is never a folder. A FLOOR MARKER `{stem} ꔯ floor {ext}` (AmbientServer 0.2.24, 2026-11-11), an empty file beside
 * an object's versions, says version 1's name has been freed: it is no version, so it is never read, listed or served (parseFloorMarker).
 *
 * THE MANIFEST, for a reader that can GET a file but not list a folder: `ꔯmanifest.json` at the store root names a generation; its shards
 * `ꔯmanifest/{generation}/{shard:x2}.json` map a KEY (the object's physical path: encoded segments, '/'-joined) to the physical path of its
 * current content file, the shard being FNV-1a 32 of the key's UTF-8 mod `shards`. Only objects past version 1 are listed: anything else is
 * read at version 1 (`{stem}ꔯ1{ext}`, or `{stem}ꔯ1{ext}/cꔯ{mime}{ext}`). It is a snapshot, so a listed path may have been pruned since: re-read the
 * index once (a generation is kept at least ten minutes after it is replaced).
 * </pledge>
 * <plan>
 * The encoder is a walk by code point, as the C#'s. A path resolves without listing anything to find its spelling.
 * </plan>
 * <pin>AmbientServer's AtomicFileUtility.PercentEncode and LocalDiskVersionLayout Pins (docs/PROPOSAL.LocalDiskNameAliasing.md there).</pin>
 */

import { isCombiningMark, caseOf, changesUnderNfc, isNfc, toNfc } from './nameunicode.js';

/** U+A52F, the engine's separator between a leaf and its version (AtomicFileUtility.AtomicSeparator); never in an encoded name. */
export const ATOMIC_SEPARATOR = 'ꔯ';
/** The marker a tombstone version directory holds (LocalDiskVersionLayout.TombstoneMarkerName). */
export const TOMBSTONE_NAME = ATOMIC_SEPARATOR + 'deleted';
/** The prefix of the content file in a version directory (`c` + separator). */
export const CONTENT_PREFIX = 'c' + ATOMIC_SEPARATOR;
/** What follows the separator in a floor marker's name (LocalDiskVersionLayout.FloorMarkerName). */
export const FLOOR_MARKER = 'floor';
/** The prefix of the local-disk backing's in-flight entries (LocalDiskAtomicFilesMount.TempBlobPrefix); every `AtomicSet.` name is its own. */
export const TEMP_PREFIX = 'AtomicSet.Tmp-';
/** The manifest's index at the store root, and the folder of its generations beside it (LocalDiskStaticManifest.IndexName, FolderName). */
export const MANIFEST_INDEX = ATOMIC_SEPARATOR + 'manifest.json';
export const MANIFEST_FOLDER = ATOMIC_SEPARATOR + 'manifest';
/** The manifest format this reader understands, and its key hash's name. */
export const MANIFEST_FORMAT = 1;
export const MANIFEST_HASH = 'fnv1a32-utf8';
/** The spellings of one path tried at most where nothing can be listed (physicalSpellings). */
export const MAX_SPELLINGS = 8;
/** A leaf's version entries resolved at most (normally one or two: superseded versions are pruned within a second). */
export const MAX_VERSIONS_TRIED = 1_000;
/** One folder's entries looked at, at most (a listing is bounded wherever it comes from). */
export const MAX_FOLDER_ENTRIES = 1_000_000;

// The ASCII characters AtomicFileUtility.PercentEncode always escapes (FileSystemUtility's set): C0 controls and space, / \ < > : " | ? * % and the
// versioned-marker characters { # @ }. The atomic separator is escaped too, by its UTF-8 bytes (the walk's non-ASCII branch).
const RESERVED = new Set(['/', '\\', '<', '>', ':', '"', '|', '?', '*', '%', '{', '#', '@', '}']);
// The Windows device names (FileSystemUtility's set), compared ignoring ASCII case: a name whose stem before its first '.' is one reaches the device.
const DEVICE_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'CLOCK$', 'COM0', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7',
  'COM8', 'COM9', 'LPT0', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9', 'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³']);
// The longest name an 8.3 alias can be: eight characters, a period and three more.
const MAX_SHORT_NAME_LENGTH = 12;

const hex2 = (b) => '%' + b.toString(16).toUpperCase().padStart(2, '0');
const isConjoiningJamo = (cp) => (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0xa960 && cp <= 0xa97f) || (cp >= 0xd7b0 && cp <= 0xd7ff);
const utf8Escapes = (text) => Array.from(new TextEncoder().encode(text), hex2).join('');
const asciiUpper = (s) => s.replace(/[a-z]+/g, (run) => run.toUpperCase());

function isDeviceName(encoded) {
  const dot = encoded.indexOf('.');
  return DEVICE_NAMES.has(asciiUpper(dot < 0 ? encoded : encoded.slice(0, dot)));
}

function hasTildeAndDigit(encoded) {
  for (let at = encoded.indexOf('~'); at >= 0 && at + 1 < encoded.length; at = encoded.indexOf('~', at + 1)) {
    const next = encoded.charCodeAt(at + 1);
    if (next >= 0x30 && next <= 0x39) return true;
  }
  return false;
}

/**
 * AtomicFileUtility.PercentEncode, exactly (caseSensitive = true, which is how every store is written: the local-disk backing emulates S3's
 * case sensitivity on NTFS). See the Pledge above, and docs/PROPOSAL.LocalDiskNameAliasing.md in AmbientServer for the rule step by step.
 * @param {string} segment
 * @param {boolean} [caseSensitive]
 */
export function percentEncodeSegment(segment, caseSensitive = true) {
  if (!segment) return '%%';
  const normalized = isNfc(segment);
  let out = '';
  let lastWrittenAsAscii = false;   // the previous character was escaped or shifted, so ASCII written for it is what a mark would attach to
  for (let i = 0; i < segment.length;) {
    const code = segment.charCodeAt(i);
    if (code < 0x80) {
      const ch = segment[i++];
      if (code <= 0x20 || RESERVED.has(ch)) { out += hex2(code); lastWrittenAsAscii = true; }
      else if (caseSensitive && ch === '^') { out += '^^'; lastWrittenAsAscii = true; }
      else if (caseSensitive && code >= 0x41 && code <= 0x5a) { out += '^' + ch; lastWrittenAsAscii = true; }
      else { out += ch; lastWrittenAsAscii = false; }
      continue;
    }
    const cp = segment.codePointAt(i);
    const text = segment.slice(i, i + (cp > 0xffff ? 2 : 1));
    i += text.length;
    // A LONE SURROGATE has no UTF-8 form to escape and is written as it always was.
    if (cp >= 0xd800 && cp <= 0xdfff) { out += text; lastWrittenAsAscii = false; continue; }
    const mark = isCombiningMark(cp);
    const kind = caseSensitive ? caseOf(cp) : 'none';
    if (cp === 0xa52f || (mark && (lastWrittenAsAscii || !normalized)) || (!normalized && (isConjoiningJamo(cp) || changesUnderNfc(cp))) || kind === 'odd') {
      out += utf8Escapes(text);
      lastWrittenAsAscii = true;
    } else if (kind === 'shifted') {
      out += '^' + text;
      lastWrittenAsAscii = false;
    } else {
      out += text;
      lastWrittenAsAscii = false;
    }
  }
  if (out.endsWith('.')) out = out.slice(0, -1) + '%2E';
  if (isDeviceName(out)) out = hex2(out.charCodeAt(0)) + out.slice(1);
  if (out.length <= MAX_SHORT_NAME_LENGTH && hasTildeAndDigit(out)) out = out.replaceAll('~', '%7E');
  return out;
}

/** AtomicFileUtility.PercentDecode: the case shift first, then the %XX escapes, a run of them decoded as UTF-8 as .NET's Uri.UnescapeDataString does. */
export function percentDecodeSegment(encoded, caseSensitive = true) {
  if (!encoded || encoded === '%%') return '';
  let s = encoded;
  if (caseSensitive && s.includes('^')) {
    let t = '';
    for (let i = 0; i < s.length; ++i) {
      if (s[i] === '^' && i + 1 < s.length) { ++i; t += s[i]; } else t += s[i];
    }
    s = t;
  }
  return unescapeData(s);
}

/** A name read from a listing, decoded: NFC by the table first (a file system may hand names back decomposed), then percentDecodeSegment. */
export function decodeName(physicalName) { return percentDecodeSegment(toNfc(physicalName)); }

const isHex = (c) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isEscapeAt = (s, i) => s[i] === '%' && i + 2 < s.length && isHex(s.charCodeAt(i + 1)) && isHex(s.charCodeAt(i + 2));

// Uri.UnescapeDataString: each run of %XX escapes is decoded as UTF-8; a byte that does not begin a well-formed sequence is left as written.
function unescapeData(s) {
  if (!s.includes('%')) return s;
  let out = '';
  for (let i = 0; i < s.length;) {
    if (!isEscapeAt(s, i)) { out += s[i++]; continue; }
    const bytes = [];
    const texts = [];
    while (isEscapeAt(s, i)) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      texts.push(s.slice(i, i + 3));
      i += 3;
    }
    for (let j = 0; j < bytes.length;) {
      const decoded = utf8At(bytes, j);
      if (decoded === null) { out += texts[j++]; continue; }
      out += String.fromCodePoint(decoded.value);
      j += decoded.length;
    }
  }
  return out;
}

// The well-formed UTF-8 sequence starting at bytes[j] (Unicode Table 3-7): { value, length }, or null.
function utf8At(bytes, j) {
  const b0 = bytes[j];
  if (b0 < 0x80) return { value: b0, length: 1 };
  let length, value, low = 0x80, high = 0xbf;
  if (b0 >= 0xc2 && b0 <= 0xdf) { length = 2; value = b0 & 0x1f; }
  else if (b0 >= 0xe0 && b0 <= 0xef) { length = 3; value = b0 & 0x0f; if (b0 === 0xe0) low = 0xa0; else if (b0 === 0xed) high = 0x9f; }
  else if (b0 >= 0xf0 && b0 <= 0xf4) { length = 4; value = b0 & 0x07; if (b0 === 0xf0) low = 0x90; else if (b0 === 0xf4) high = 0x8f; }
  else return null;
  if (j + length > bytes.length) return null;
  for (let k = 1; k < length; ++k) {
    const b = bytes[j + k];
    if (b < (k === 1 ? low : 0x80) || b > (k === 1 ? high : 0xbf)) return null;
    value = (value << 6) | (b & 0x3f);
  }
  return { value, length };
}

/** The physical folder segments of the logical `folder` segments: each one's PercentEncode spelling (the local-disk mount's PhysicalFolderNames). */
export async function physicalFolderSegments(list, folder, signal) {
  return folder.map((segment) => percentEncodeSegment(segment));
}

/** locateCurrent of the object named `name` (a logical leaf) in the physical folder `folderSegments`, by its PercentEncode spelling. */
export async function locateLeaf(list, folderSegments, name, signal) {
  return locateCurrent(list, folderSegments, percentEncodeSegment(name), signal);
}

/** locateCurrent of the object at the LOGICAL path `logical` (segments), every segment spelled as the local-disk mount spells it. */
export async function locateLogical(list, logical, signal) {
  if (!logical.length) return null;
  const folder = await physicalFolderSegments(list, logical.slice(0, -1), signal);
  return locateLeaf(list, folder, logical[logical.length - 1], signal);
}

/** The physical spellings the logical path `logical` has in a store, for a reader that cannot list: one, every segment's PercentEncode spelling. */
export function physicalSpellings(logical) {
  return [logical.map((segment) => percentEncodeSegment(segment))];
}

/**
 * .NET Path.GetExtension of an encoded leaf: from its last '.' (a leading-dot name is all extension: `.json`), empty when there is no '.' or
 * the name ends with one. An encoded leaf holds no directory separator (PercentEncode escapes both), so none is looked for.
 */
export function extensionOf(encodedLeaf) {
  const dot = encodedLeaf.lastIndexOf('.');
  return dot < 0 || dot === encodedLeaf.length - 1 ? '' : encodedLeaf.slice(dot);
}

/** `encodedLeaf` without its last extension (LocalDiskVersionLayout.Stem). */
export function stemOf(encodedLeaf) { return encodedLeaf.slice(0, encodedLeaf.length - extensionOf(encodedLeaf).length); }

/** The entry name of version `version` of `encodedLeaf` (LocalDiskVersionLayout.VersionName): the stem, the separator, the version, the extension once. */
export function versionName(encodedLeaf, version) { return stemOf(encodedLeaf) + ATOMIC_SEPARATOR + String(version) + extensionOf(encodedLeaf); }

/** The content file's name in a version directory of `encodedLeaf` whose object has the explicit MIME type `mime`. */
export function contentFileName(encodedLeaf, mime) { return CONTENT_PREFIX + percentEncodeSegment(mime) + extensionOf(encodedLeaf); }

/**
 * `name` as a version entry of `encodedLeaf`: its version (a Number, or a BigInt past 2^53), or null when it is not one. Exact, as the C# is:
 * the leaf's stem, the separator, decimal digits (above zero), then exactly the leaf's extension — another leaf that merely starts the same,
 * or shares the stem with another extension, is not it.
 */
export function versionOf(name, encodedLeaf) {
  const stem = stemOf(encodedLeaf);
  const ext = extensionOf(encodedLeaf);
  if (name.length <= stem.length + 1 + ext.length || !name.startsWith(stem) || name[stem.length] !== ATOMIC_SEPARATOR) return null;
  const start = stem.length + 1;
  const end = name.length - ext.length;
  if (end <= start || !name.endsWith(ext)) return null;
  const digits = name.slice(start, end);
  if (!/^[0-9]+$/.test(digits) || digits.length > 20) return null;
  const big = BigInt(digits);
  if (big === 0n || big > 0xffffffffffffffffn) return null;
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

/** `name` as a version entry of whatever leaf it names (the stem before the separator, the extension after the digits): { encodedLeaf, version }, or null. */
export function parseVersionEntry(name) {
  name = String(name);
  const at = name.indexOf(ATOMIC_SEPARATOR);
  if (at < 0) return null;
  let end = at + 1;
  while (end < name.length && name[end] >= '0' && name[end] <= '9') ++end;
  const encodedLeaf = name.slice(0, at) + name.slice(end);
  if (!encodedLeaf) return null;
  const version = versionOf(name, encodedLeaf);
  return version === null ? null : { encodedLeaf, version };
}

/**
 * `name` as a floor marker (LocalDiskVersionLayout.TryParseFloorMarker): the encoded leaf it belongs to, or null when it is not one. The separator
 * occurs once in an encoded name, so the leaf is the text before it and after `floor` (`%40ꔯfloor.drx` is `%40.drx`'s, `ꔯfloor.json` `.json`'s).
 */
export function parseFloorMarker(name) {
  name = String(name);
  const at = name.indexOf(ATOMIC_SEPARATOR);
  if (at < 0 || !name.startsWith(FLOOR_MARKER, at + 1)) return null;
  const encodedLeaf = name.slice(0, at) + name.slice(at + 1 + FLOOR_MARKER.length);
  if (!encodedLeaf || encodedLeaf.includes(ATOMIC_SEPARATOR)) return null;
  // exact, as versionOf is: the rest is precisely the leaf's own extension
  return name.slice(at + 1 + FLOOR_MARKER.length) === extensionOf(encodedLeaf) ? encodedLeaf : null;
}

/**
 * A content file's name read back: the explicit MIME type it spells, '' when it spells none (the extension's own type), or null when `name` is
 * not a content file at all.
 */
export function contentMimeOf(name, encodedLeaf) {
  if (!String(name).startsWith(CONTENT_PREFIX)) return null;
  let rest = name.slice(CONTENT_PREFIX.length);
  const ext = extensionOf(encodedLeaf);
  if (ext && rest.endsWith(ext)) rest = rest.slice(0, -ext.length);
  return rest ? percentDecodeSegment(rest) : '';
}

/** Whether a physical entry name is never an object nor a folder of objects: in-flight writes, and the separator-led names (the manifest). */
export function isHousekeeping(name) { return name.startsWith('AtomicSet.') || name.startsWith(ATOMIC_SEPARATOR); }

const byVersionDescending = (a, b) => (a.version > b.version ? -1 : a.version < b.version ? 1 : 0);

/**
 * What one version entry holds (LocalDiskVersionLayout.Resolve): { live: true, name, size, mime } (mime '' = the extension's type; `name` the
 * content file's, null for the file form), { tombstone: true }, or null for a version directory holding neither.
 * @param {{name: string, size?: number|null, dir: boolean}} entry
 * @param {string} encodedLeaf
 * @param {(name: string) => Promise<ListEntry[]>} listVersion  the entries of the version directory `name`
 */
export async function resolveVersion(entry, encodedLeaf, listVersion) {
  if (!entry.dir) return { live: true, tombstone: false, name: null, size: entry.size ?? null, mime: '', modified: entry.modified ?? null };
  const held = await listVersion(entry.name);
  for (const f of (held ?? []).slice(0, MAX_FOLDER_ENTRIES)) {
    if (f.dir) continue;
    if (f.name === TOMBSTONE_NAME) return { live: false, tombstone: true };
    const mime = contentMimeOf(f.name, encodedLeaf);
    if (mime !== null) return { live: true, tombstone: false, name: f.name, size: f.size ?? null, mime, modified: f.modified ?? null };
  }
  return null;
}

/**
 * The current state of a leaf from its version entries: the highest live version (with `entry`, the version entry) or null when the highest
 * version is a tombstone or there is none. Bounded by MAX_VERSIONS_TRIED.
 * @param {{entry: ListEntry, version: number|bigint}[]} versions
 */
export async function currentOf(versions, encodedLeaf, listVersion) {
  const sorted = [...versions].sort(byVersionDescending);
  for (const { entry, version } of sorted.slice(0, MAX_VERSIONS_TRIED)) {
    const r = await resolveVersion(entry, encodedLeaf, listVersion);
    if (!r) continue;
    if (r.tombstone) return null;
    return { ...r, version, entry };
  }
  return null;
}

/**
 * Where the CURRENT content of the object `encodedLeaf` in the physical folder `folderSegments` is: { segments, version, mime, size } with
 * `segments` the content file's physical path (the version file, or the version directory and its content file), or null when the object is
 * absent or deleted. `list(segments)` lists a physical folder ([] when absent): one listing of the folder, and one of a version directory
 * when the current version is one.
 * @param {(segments: string[], signal?: AbortSignal) => Promise<ListEntry[]>} list
 * @param {string[]} folderSegments
 * @param {string} encodedLeaf
 * @param {AbortSignal} [signal]
 */
export async function locateCurrent(list, folderSegments, encodedLeaf, signal) {
  const raw = (await list(folderSegments, signal)) ?? [];
  const versions = [];
  for (const entry of raw.slice(0, MAX_FOLDER_ENTRIES)) {
    const version = versionOf(entry.name, encodedLeaf);
    if (version !== null) versions.push({ entry, version });
  }
  if (!versions.length) return null;
  const current = await currentOf(versions, encodedLeaf, (name) => list([...folderSegments, name], signal));
  if (!current) return null;
  const segments = [...folderSegments, current.entry.name, ...(current.name ? [current.name] : [])];
  return { segments, version: current.version, mime: current.mime, size: current.size };
}

/**
 * A physical folder listing as LOGICAL entries: folders decoded, each object once (by its leaf, decoded), housekeeping and stray names dropped,
 * sorted ordinally. With `listVersion` (the entries of a version directory of this folder) an object is listed only when it is live, sized by
 * its content; without, a version directory counts as live (a listing that cannot look inside one).
 * @param {ListEntry[]} raw
 * @param {(name: string) => Promise<ListEntry[]>} [listVersion]
 * @returns {Promise<ListEntry[]>}
 */
export async function logicalEntries(raw, listVersion) {
  const folders = new Map();
  const leaves = new Map();   // encoded leaf → [{ entry, version }]
  for (const e of (raw ?? []).slice(0, MAX_FOLDER_ENTRIES)) {
    if (!e?.name) continue;
    // A version entry first: a leaf that is all extension (`.json`) has a separator-led name (`ꔯ1.json`) and is an object, not housekeeping.
    const v = e.name.startsWith(TEMP_PREFIX) ? null : parseVersionEntry(e.name);
    if (!v && (isHousekeeping(e.name) || parseFloorMarker(e.name) !== null)) continue;
    if (v) {
      let versions = leaves.get(v.encodedLeaf);
      if (!versions) leaves.set(v.encodedLeaf, versions = []);
      versions.push({ entry: e, version: v.version });
    } else if (e.dir && !e.name.includes(ATOMIC_SEPARATOR)) {
      const name = decodeName(e.name);
      folders.set(name, { name, size: null, dir: true });
    }
  }
  const out = new Map(folders);
  const look = listVersion ?? (async () => [{ name: CONTENT_PREFIX, size: null, dir: false }]);
  for (const [encodedLeaf, versions] of leaves) {
    const current = await currentOf(versions, encodedLeaf, look);
    if (!current) continue;
    const name = decodeName(encodedLeaf);
    // a time only where the listing gave one (a local folder listed with `stat`, the census), so an entry's shape is otherwise unchanged
    out.set(name, { name, size: current.size ?? null, dir: false, ...(current.modified === null || current.modified === undefined ? {} : { modified: current.modified }) });
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The manifest's key hash (LocalDiskStaticManifest.ShardOf): 32-bit FNV-1a over the key's UTF-8 bytes. */
export function fnv1a32(key) {
  let hash = 0x811c9dc5;
  for (const b of new TextEncoder().encode(String(key))) hash = Math.imul(hash ^ b, 16777619) >>> 0;
  return hash >>> 0;
}

/** A parsed manifest index when `json` is one this reader understands ({ generation, shards }), else null. */
export function manifestIndexOf(json) {
  if (!json || typeof json !== 'object' || json.format !== MANIFEST_FORMAT || json.hash !== MANIFEST_HASH) return null;
  const shards = json.shards;
  // The generation becomes a path segment: only the shape the writer gives it (a time and a hex suffix) is taken.
  if (!Number.isInteger(shards) || shards < 1 || shards > 65_536 || typeof json.generation !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(json.generation)) return null;
  return { generation: json.generation, shards };
}

/** The physical path of the shard holding `key`. */
export function manifestShardSegments(index, key) {
  return [MANIFEST_FOLDER, index.generation, (fnv1a32(key) % index.shards).toString(16).padStart(2, '0') + '.json'];
}

/** A manifest content path as physical segments, or null when it is not a plain relative path inside the store. */
export function contentPathSegments(contentPath) {
  if (typeof contentPath !== 'string' || !contentPath) return null;
  const segments = contentPath.split('/');
  return segments.every((s) => s && s !== '.' && s !== '..' && !s.includes('\\')) ? segments : null;
}

/**
 * @typedef {{name: string, size: number|null, dir: boolean, modified?: number|string}} ListEntry  `modified` where the listing gave a time
 */
