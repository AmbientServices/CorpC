/**
 * <pitch>
 * WHAT ONE STORE IS (a port of the console explorer's StoreFacts and StoreAbout, `../AtomicFileDatabaseExplorer/Data/`): its title and description, where it
 * is, what it holds and how big it is, so a reader who opens a store someone handed them learns what it is before reading any of it. What the Database info
 * page (src/web/panels/info) shows; it reads through the session alone, so every session answers alike.
 * </pitch>
 * <pledge>
 * THE TITLE AND DESCRIPTION a person stored are the setting `explorer/about.json` (`session.sideObject(ABOUT_OBJECT)`): a UTF-8 JSON object whose `title`
 * and `description` are each a string, or absent. Absent, null, not a string, empty and all-white-space all mean NOT SET, and a set one is trimmed
 * (`normalize`). An object that is not JSON, not a JSON object, not UTF-8 or larger than MAX_ABOUT_BYTES reads as nothing set, never as an error
 * (`parseAbout`). The explorer never writes it: the web explorer writes nothing to a store (SPEC "Non-goals"); the console explorer's Database ▸ Properties
 * does, keeping every other property the object holds.
 * FOUR STEPS, each a separate call, so a caller decides what it pays for, as the model's are:
 *   `gatherFacts`   the stored title and description, the location and its folder name, the source roots' names, the tables (the corpus `document` first
 *                   when it has records) with their record counts where cheap, their indexes and kept text indexes, and the corpus's schema types with
 *                   record counts. Index reads only.
 *   `takeCensus`    one listing of the store (`session.census`, src/store/census.js): stored size by area and by kind, oldest and newest write; null where
 *                   the session cannot list.
 *   `scanSources`   reads EVERY corpus record: files, folders, documents and pieces, the source files' own total size (what the compression ratio is
 *                   measured against), the extensions, and the words most used in the top-level headings.
 *   `countTerms`    walks every index of every table: distinct terms and postings.
 * The last two read the whole store and run only when asked. Every step takes `signal` and rejects with an AbortError once it aborts; a scan reports
 * `onProgress` every SCAN_PROGRESS_EVERY records (or terms) and when it changes index.
 * THE DEFAULTS (`defaultTitle`, `defaultDescription`) stand in for a title and description nobody stored and are built ONLY from names the store already shows
 * (a source root's LAST path segment, `leafName`; a table's name; the store's folder name) and counts: never a full path, a machine name or a user name.
 * `infoModel` lays the page out (the model's StoreFacts.Lines, as sections of rows rather than text lines), saying for each step not yet run what `pending`
 * says.
 * </pledge>
 * <plan>
 * The scans stream: `scanSources` reads the corpus's ids a page of SCAN_PAGE at a time (`allIds(null).page`) and their records (`records`), holding the
 * tallies, a bounded extension table (MAX_EXTENSIONS) and a bounded heading-word table (MAX_HEADING_WORDS), never the records; `countTerms` streams each
 * index's terms (`enumerateTerms`, a table's `terms`). The corpus's record count is the sum of its `Level` terms' counts (every file and piece holds exactly
 * one level) and its `Folder` schema type's (a folder holds none), a handful of terms; a customer-defined table's is not counted (the model counts none), a sphere's is its listing's.
 * </plan>
 * <priority>
 * 1. Saying nothing personal over saying more (public): a default names a source by its last path segment alone, even where the whole path would say more.
 * 2. The model's figures over the web's own convenience (private): where the two could differ the model's rule is followed, and a difference the web cannot
 *    avoid is named in the panel's README.
 * </priority>
 */

import { DOCUMENT_LEVEL } from './session.js';
import { throwIfAborted } from './loader.js';

/** The setting the title and description live in (StoreAbout.ObjectName), beside `explorer/schema.json`. */
export const ABOUT_OBJECT = 'about.json';
/** The longest title, in UTF-16 code units (StoreAbout.MaxTitleChars). */
export const MAX_TITLE_CHARS = 200;
/** The longest description, in UTF-16 code units (StoreAbout.MaxDescriptionChars). */
export const MAX_DESCRIPTION_CHARS = 4000;
/** The largest stored object read; a larger one reads as nothing set (StoreAbout.MaxStoredBytes). */
export const MAX_ABOUT_BYTES = 1024 * 1024;
/** The most distinct extensions the source scan tallies; the rest are counted as `(other)` (StoreFacts.MaxExtensions). */
export const MAX_EXTENSIONS = 1000;
/** The most distinct heading words the source scan tallies; words first seen after that are not counted (StoreFacts.MaxHeadingWords). */
export const MAX_HEADING_WORDS = 50_000;
/** How many records (or terms) pass between two progress reports of a scan (StoreFacts.ScanProgressEvery). */
export const SCAN_PROGRESS_EVERY = 1000;
/** How many records the source scan reads at a time. */
export const SCAN_PAGE = 500;
/** The corpus's table name (the corpus record type's persistent name, ExplorerSession.CorpusTypeName). */
export const CORPUS_TABLE = 'document';
/** A folder record's schema type (FsEntry.FolderSchemaType). */
export const FOLDER_SCHEMA_TYPE = 'Folder';
/** The most records the source scan reads, and the most terms one index walk counts: far past any store this reads, so only a broken stream meets it. */
const MAX_SCANNED = Number.MAX_SAFE_INTEGER;
/** How many heading words a description names; how many source roots a title names before "and N more". */
const DESCRIBED_HEADING_WORDS = 8;
const TITLED_ROOTS = 2;
/** The most source roots read for their names. */
const MAX_ROOTS = 64;
/** The most `Level` terms read for the corpus's record count (a store's levels are a handful). */
const MAX_LEVEL_TERMS = 256;

/** Words too common to say anything about a heading (StoreFacts._StopWords). */
const STOP_WORDS = new Set([
  'about', 'after', 'also', 'and', 'are', 'before', 'but', 'for', 'from', 'have', 'how', 'into', 'its', 'not', 'of', 'on', 'or', 'the', 'their',
  'this', 'that', 'these', 'those', 'to', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'with', 'your', 'you', 'our',
]);

/** Nothing set. */
export const EMPTY_ABOUT = Object.freeze({ title: null, description: null });

/** A field as stored: trimmed, and null when nothing is left (StoreAbout.Normalize). */
export function normalize(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The title and description `bytes` hold (the Pledge above): `{ title, description }`, each null when not set; EMPTY_ABOUT for anything that is not a JSON
 * object of at most MAX_ABOUT_BYTES in UTF-8.
 * @param {Uint8Array|ArrayBuffer|string|null|undefined} bytes
 */
export function parseAbout(bytes) {
  if (bytes === null || bytes === undefined) return EMPTY_ABOUT;
  let text;
  if (typeof bytes === 'string') {
    if (bytes.length > MAX_ABOUT_BYTES) return EMPTY_ABOUT;
    text = bytes;
  } else {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (view.length > MAX_ABOUT_BYTES) return EMPTY_ABOUT;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(view); } catch { return EMPTY_ABOUT; }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let json;
  try { json = JSON.parse(text); } catch { return EMPTY_ABOUT; }   // a setting nobody can parse reads as unset, as the model reads it
  if (!json || typeof json !== 'object' || Array.isArray(json)) return EMPTY_ABOUT;
  const stringOf = (name) => (Object.hasOwn(json, name) && typeof json[name] === 'string' ? json[name] : null);
  return Object.freeze({ title: normalize(stringOf('title')), description: normalize(stringOf('description')) });
}

/** The stored title and description through `session`, or EMPTY_ABOUT when it keeps none or it cannot be read. */
export async function readAbout(session, options = {}) {
  let bytes = null;
  try {
    bytes = await session.sideObject?.(ABOUT_OBJECT, { signal: options.signal, maxBytes: MAX_ABOUT_BYTES });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    return EMPTY_ABOUT;   // an unreadable setting is no setting: the defaults stand in
  }
  return parseAbout(bytes);
}

/**
 * The last non-empty segment of a path, a URL or a specifier, whichever separator it uses: never the rest of it (StoreFacts.LeafName). A bare drive or
 * scheme (`C:`, `s3a:`) names no folder and loses its colon. A URL's query and fragment are not part of its path.
 * @param {string|null|undefined} path
 */
export function leafName(path) {
  if (!path) return '';
  let text = String(path);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = text.replace(/[?#].*$/, '');
  const segments = text.split(/[/\\]/).filter((s) => s.length > 0);
  if (!segments.length) return '';
  const leaf = segments[segments.length - 1];
  if (segments.length === 1 && leaf.endsWith(':')) return leaf.replace(/:+$/, '');
  let decoded = leaf;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) { try { decoded = decodeURIComponent(leaf); } catch { decoded = leaf; } }
  return decoded;
}

/** Whether `name` names the corpus's own table. */
export const isCorpusTable = (name) => name === CORPUS_TABLE;

/** A count as the model writes it (`N0`, invariant: commas between thousands). */
export function countText(value) {
  const n = Math.trunc(Number(value) || 0);
  return n.toLocaleString('en-US');
}

/** A byte size as the model writes it (ByteSizes.Format: four significant digits and an SI decimal prefix, `851.6kB`, `1.007MB`, `0.000B`). */
export function bytesText(bytes) {
  const prefixes = ['', 'k', 'M', 'G', 'T', 'P', 'E'];
  const sign = bytes < 0 ? '-' : '';
  let value = Math.abs(Number(bytes) || 0);
  let p = 0;
  const digits = (v) => (v < 10 ? 3 : v < 100 ? 2 : 1);
  // past a thousand once rounded is the next prefix: 1,006.6 kB is written in MB
  while (p < prefixes.length - 1 && Number(value.toFixed(digits(value))) >= 1000) { value /= 1000; ++p; }
  return `${sign}${value.toFixed(digits(value))}${prefixes[p]}B`;
}

const plural = (count, noun) => (count === 1 ? noun : `${noun}s`);
const percent = (part, whole) => (whole <= 0 ? '0%' : `${(100 * part / whole).toFixed(0)}%`);
/** A UTC time as the model dates it (`yyyy-MM-dd HH:mm UTC`), or `unknown`. */
export function dateText(iso) {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

/** Ordinal comparison of two strings (C#'s StringComparer.Ordinal: UTF-16 code units). */
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The cheap facts (the Pledge's first step): index reads only.
 * @param {import('./session.js').Session} session
 * @param {{ signal?: AbortSignal, location?: string|null }} [options]  location: overrides the session's (a page that knows better)
 * @returns {Promise<StoreFacts>}
 */
export async function gatherFacts(session, options = {}) {
  const signal = options.signal;
  const about = await readAbout(session, { signal });
  const location = String(options.location ?? session.location ?? '') || String(session.name ?? '');
  const sourceRoots = await sourceRootNames(session, signal);
  const tables = [];
  const hasCorpus = Array.isArray(session.types) && session.types.length > 0;
  let types = [];
  if (hasCorpus) {
    await session.loadFields?.({ signal });
    const fields = session.fields?.() ?? [];
    types = await schemaTypes(session, signal);
    const levelled = await corpusRecordCount(session, signal);
    // a folder holds no Level term: its records are the Folder schema type's
    const folders = types.filter((t) => t.name === FOLDER_SCHEMA_TYPE).reduce((sum, t) => sum + t.count, 0);
    const records = levelled === null ? null : levelled + folders;
    if (records !== 0) {
      tables.push({
        name: CORPUS_TABLE, recordCount: records, fieldCount: null,
        indexes: fields.map((f) => ({ path: f.path, kind: corpusIndexKind(f) })),
        kept: session.keptTextIndexes?.() ?? { wildcard: false, frequency: false, phrase: false },
      });
    }
  }
  for (const table of session.tables?.list?.().tables ?? []) {
    throwIfAborted(signal);
    const indexes = await table.indexes({ signal }).catch((e) => { if (e?.name === 'AbortError') throw e; return []; });
    tables.push({
      name: table.name, recordCount: table.kind === 'sphere' ? table.records ?? null : null, fieldCount: table.fieldCount ?? null,
      indexes: indexes.map((i) => ({ path: i.path, kind: i.kind })), kept: table.kept ?? { wildcard: false, frequency: false, phrase: false }, own: table,
    });
  }
  return { location, folderName: leafName(location), about, sourceRoots, tables, types, readOnly: 'the web explorer writes nothing to a store' };
}

/**
 * @typedef {object} StoreFacts
 * @property {string} location  where the store was opened from (a URL, or a local folder's name)
 * @property {string} folderName  its last segment
 * @property {{title: string|null, description: string|null}} about
 * @property {string[]} sourceRoots  each source root's last path segment, in id order
 * @property {{name: string, recordCount: number|null, fieldCount: number|null, indexes: {path: string, kind: string}[], kept: {wildcard: boolean, frequency: boolean, phrase: boolean}}[]} tables
 * @property {{name: string, count: number}[]} types  the corpus's schema types with their record counts, none empty
 * @property {string} readOnly  why the page cannot change the store
 */

/** The source roots' last path segments: the folders whose parent is −1 (FileCorpusLayout.RootParentId), in id order; the session's own root else. */
async function sourceRootNames(session, signal) {
  const names = [];
  try {
    const roots = await session.findIds('ParentFolderId', '-1', { signal });
    const ids = [];
    for (let k = 0; k < Math.min(roots.size, MAX_ROOTS); ++k) ids.push(roots.at(k));
    for (const entry of ids.length ? await session.records(ids, { signal }) : []) {
      if (entry && entry.kind === 'folder' && entry.fileName) names.push(leafName(entry.fileName));
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }
  if (!names.length && session.sourceRoot) names.push(leafName(session.sourceRoot));
  return names.filter((n) => n.length > 0);
}

/** The corpus's files and pieces: each holds one `Level` term, so their counts summed (a handful of terms); null where the session cannot tell. */
async function corpusRecordCount(session, signal) {
  if (!session.hasField?.('Level')) return null;
  let total = 0;
  try {
    for await (const [, count] of session.enumerateTerms('Level', '', { max: MAX_LEVEL_TERMS, signal })) total += Number(count) || 0;
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    return null;
  }
  return total;
}

/** The corpus's schema types with their record counts (the `SchemaType` index's terms), those with records only. */
async function schemaTypes(session, signal) {
  if (!session.hasField?.('SchemaType')) return [];
  const out = [];
  try {
    for await (const [name, count] of session.enumerateTerms('SchemaType', '', { max: 1000, signal })) if (count > 0) out.push({ name, count });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }
  return out;
}

/** A corpus field's index kind, as a table's are named: words, whole values, or ordered (a typed value's). */
function corpusIndexKind(field) {
  if (field.kind === 'word') return 'words';
  return field.valueType === 'string' ? 'values' : 'ordered';
}

/**
 * One listing of the store (the second step): `{ census, storedBytes }`, the census null where the session cannot list (src/store/census.js's answer).
 * @param {import('./session.js').Session} session
 * @param {{ signal?: AbortSignal, onProgress?: (objects: number) => void }} [options]
 */
export async function takeCensus(session, options = {}) {
  const census = (await session.census?.({ signal: options.signal, onProgress: options.onProgress })) ?? null;
  return { census, storedBytes: census ? census.bytes : null };
}

/**
 * Reads every corpus record, tallying what the source tree was (the third step; StoreFacts.ScanSourcesAsync).
 * @param {import('./session.js').Session} session
 * @param {{ signal?: AbortSignal, onProgress?: (records: number) => void }} [options]
 * @returns {Promise<SourceTally>}
 */
export async function scanSources(session, options = {}) {
  const signal = options.signal;
  const t = { records: 0, folders: 0, files: 0, documents: 0, pieces: 0, sourceBytes: 0 };
  const extensions = new Map();   // extension → { files, bytes }
  const headingWords = new Map(); // `${level}\u0000${word}` → count
  if (Array.isArray(session.types) && session.types.length > 0) {
    const ids = session.allIds(null, { signal });
    let after = null;
    // BOUNDED by the id stream (each page strictly after the last) and by MAX_SCANNED
    while (t.records < MAX_SCANNED) {
      throwIfAborted(signal);
      const page = await ids.page(after, SCAN_PAGE, { signal });
      if (!page.length) break;
      after = page[page.length - 1];
      const entries = await session.records(page, { signal });
      throwIfAborted(signal);   // a cache answers without looking at the signal
      for (const entry of entries) {
        if (!entry) continue;
        if (++t.records % SCAN_PROGRESS_EVERY === 0) options.onProgress?.(t.records);
        tallyEntry(entry, t, extensions, headingWords);
      }
      if (page.length < SCAN_PAGE) break;
    }
  }
  options.onProgress?.(t.records);
  const byExtension = [...extensions].map(([extension, v]) => ({ extension, files: v.files, bytes: v.bytes }))
    .sort((a, b) => b.files - a.files || ordinal(a.extension, b.extension));
  let topWords = [];
  if (headingWords.size) {
    let top = -Infinity;
    for (const key of headingWords.keys()) top = Math.max(top, Number(key.slice(0, key.indexOf('\u0000'))));
    // a larger unit numbers higher (levels count up from the bottom), so the outermost headings are the highest level
    topWords = [...headingWords].filter(([key]) => Number(key.slice(0, key.indexOf('\u0000'))) === top)
      .map(([key, count]) => ({ word: key.slice(key.indexOf('\u0000') + 1), count }))
      .sort((a, b) => b.count - a.count || ordinal(a.word, b.word)).slice(0, DESCRIBED_HEADING_WORDS).map((w) => w.word);
  }
  return { ...t, extensions: byExtension, headingWords: topWords };
}

/**
 * @typedef {object} SourceTally
 * @property {number} records  every corpus record read
 * @property {number} folders
 * @property {number} files  not folders, not pieces
 * @property {number} documents  files split into pieces (a file holding a reading-order place: DocumentOrdering.IsDocument)
 * @property {number} pieces
 * @property {number} sourceBytes  the files' own sizes, summed
 * @property {{extension: string, files: number, bytes: number}[]} extensions  most files first
 * @property {string[]} headingWords  the words the top-level headings use most, most used first
 */

/** One record into the tallies (StoreFacts.ScanSourcesAsync's loop body). */
function tallyEntry(entry, t, extensions, headingWords) {
  if (entry.kind === 'folder') { ++t.folders; return; }
  if (entry.kind === 'heading' || entry.kind === 'body') {
    ++t.pieces;
    if (entry.kind === 'heading' && entry.headings && typeof entry.headings === 'object') tallyHeadingWords(headingWords, entry.headings);
    return;
  }
  ++t.files;
  // A DOCUMENT is a file the sync split: it holds a reading-order place (DocumentOrdering.IsDocument, SPEC "Store name and stats"); a picture carries
  // the document level too but no place, and is not one
  if (entry.level === DOCUMENT_LEVEL && entry.tumbler) ++t.documents;
  const size = Math.max(0, Number(entry.size) || 0);
  t.sourceBytes += size;
  let extension = entry.extension ? String(entry.extension).replace(/^\.+/, '').toLowerCase() : '';
  if (!extension) extension = '(none)';
  if (!extensions.has(extension) && extensions.size >= MAX_EXTENSIONS) extension = '(other)';
  const tally = extensions.get(extension) ?? { files: 0, bytes: 0 };
  tally.files += 1;
  tally.bytes += size;
  extensions.set(extension, tally);
}

/** A heading's words by level into the tally (StoreFacts.TallyHeadingWords): words of three letters or more, no stop word, not all digits. */
function tallyHeadingWords(tally, headings) {
  for (const [levelKey, words] of Object.entries(headings)) {
    if (!/^-?\d+$/.test(levelKey) || !Array.isArray(words)) continue;
    const level = Number(levelKey);
    for (const raw of words) {
      const word = String(raw);
      if (word.length < 3 || STOP_WORDS.has(word) || /^\p{Nd}+$/u.test(word)) continue;
      const key = `${level}\u0000${word}`;
      const seen = tally.get(key);
      if (seen !== undefined) tally.set(key, seen + 1);
      else if (tally.size < MAX_HEADING_WORDS) tally.set(key, 1);
    }
  }
}

/**
 * Walks every index of every table, counting its terms and postings (the fourth step; StoreFacts.CountTermsAsync).
 * @param {import('./session.js').Session} session
 * @param {StoreFacts} facts  from gatherFacts
 * @param {{ signal?: AbortSignal, onProgress?: (terms: number, index: string) => void }} [options]
 * @returns {Promise<TermTally>}
 */
export async function countTerms(session, facts, options = {}) {
  const signal = options.signal;
  let terms = 0, postings = 0, indexes = 0;
  const byTable = [];
  for (const table of facts.tables) {
    let tableTerms = 0, tablePostings = 0, tableIndexes = 0;
    for (const { path } of table.indexes) {
      throwIfAborted(signal);
      ++tableIndexes;
      const where = `${table.name}: ${path}`;
      options.onProgress?.(terms + tableTerms, where);
      const stream = isCorpusTable(table.name) ? session.enumerateTerms(path, '', { signal }) : table.own.terms(path, '', { signal });
      let walked = 0;
      // BOUNDED by the index's own terms and by `signal`
      for await (const [, count] of stream) {
        if (++walked > MAX_SCANNED) break;
        ++tableTerms;
        tablePostings += Number(count) || 0;
        if (tableTerms % SCAN_PROGRESS_EVERY === 0) { throwIfAborted(signal); options.onProgress?.(terms + tableTerms, where); }
      }
    }
    terms += tableTerms;
    postings += tablePostings;
    indexes += tableIndexes;
    byTable.push({ table: table.name, terms: tableTerms, postings: tablePostings, indexes: tableIndexes });
  }
  throwIfAborted(signal);
  return { terms, postings, indexes, byTable };
}

/**
 * @typedef {object} TermTally
 * @property {number} terms  distinct terms, summed over the indexes (a word in two indexes counts twice)
 * @property {number} postings  each term's record count, summed
 * @property {number} indexes  indexes walked
 * @property {{table: string, terms: number, postings: number, indexes: number}[]} byTable
 */

/** The title a store with none stored is shown under (StoreFacts.DefaultTitle): its source roots' names, else its one table's name or its table count, else its folder name. */
export function defaultTitle(sourceRoots, tables, folderName) {
  const roots = [...new Set((sourceRoots ?? []).filter((r) => r && r.length > 0))];
  if (roots.length) {
    const named = roots.slice(0, TITLED_ROOTS).join(', ');
    return roots.length > TITLED_ROOTS ? `${named} and ${roots.length - TITLED_ROOTS} more` : named;
  }
  const imported = (tables ?? []).filter((t) => !isCorpusTable(t.name));
  if (imported.length === 1) return imported[0].name;
  if (imported.length > 1) return `${imported.length} tables`;
  return folderName ? folderName : '(untitled store)';
}

/**
 * The description a store with none stored is shown with (StoreFacts.DefaultDescription): what it holds, by count, and once the sources are scanned by
 * file and by the words its top-level headings use most.
 * @param {StoreFacts} facts @param {SourceTally|null} sources
 */
export function defaultDescription(facts, sources) {
  const sentences = [];
  const roots = [...new Set((facts.sourceRoots ?? []).filter((r) => r && r.length > 0))];
  const from = roots.length === 0 ? '' : roots.length === 1 ? ` synced from ${roots[0]}` : ` synced from ${roots.length} sources`;
  if (sources && sources.records > 0) {
    const kinds = sources.extensions.slice(0, 4).map((e) => `${percent(e.files, sources.files)} ${e.extension}`).join(', ');
    const documents = sources.documents > 0 ? `; ${countText(sources.documents)} of them split into ${countText(sources.pieces)} pieces` : '';
    sentences.push(`${countText(sources.files)} ${plural(sources.files, 'file')} in ${countText(sources.folders)} ${plural(sources.folders, 'folder')}${from}`
      + ` (${bytesText(sources.sourceBytes)}${kinds ? `: ${kinds}` : ''})${documents}.`);
    if (sources.headingWords.length) sentences.push(`Its top-level headings most often mention ${sources.headingWords.join(', ')}.`);
  } else if (facts.types.length) {
    const folders = facts.types.filter((t) => t.name === FOLDER_SCHEMA_TYPE).reduce((s, t) => s + t.count, 0);
    const content = facts.types.filter((t) => t.name !== FOLDER_SCHEMA_TYPE).sort((a, b) => b.count - a.count);
    const records = content.reduce((s, t) => s + t.count, 0);
    const kinds = content.slice(0, 4).map((t) => `${percent(t.count, records)} ${t.name}`).join(', ');
    sentences.push(`${countText(records)} ${plural(records, 'record')} in ${countText(folders)} ${plural(folders, 'folder')}${from}${kinds ? `: ${kinds}` : ''}.`);
  }
  const imported = facts.tables.filter((t) => !isCorpusTable(t.name));
  if (imported.length) {
    const names = imported.slice(0, 6).map((t) => (t.recordCount !== null && t.recordCount !== undefined ? `${t.name} (${countText(t.recordCount)})` : t.name)).join(', ');
    sentences.push(`${countText(imported.length)} ${plural(imported.length, 'table')}: ${names}${imported.length > 6 ? ` and ${imported.length - 6} more` : ''}.`);
  }
  return sentences.length ? sentences.join(' ') : 'An empty store.';
}

/** The title to show: the stored one, else the default. */
export const titleOf = (facts) => facts.about.title ?? defaultTitle(facts.sourceRoots, facts.tables, facts.folderName);
/** The description to show, given what has been scanned: the stored one, else the default. */
export const descriptionOf = (facts, sources) => facts.about.description ?? defaultDescription(facts, sources);

/**
 * The page laid out (StoreFacts.Lines, as sections of rows): `{ title, titleIsDefault, description, descriptionIsDefault, sections: [{ name, rows: [{ label,
 * value, note }] }] }`, every fact gathered so far, and for each step not yet run the text `pending` gives it (`census`, `sources`, `terms`).
 * @param {StoreFacts} facts @param {{census: object|null, storedBytes: number|null, sources: SourceTally|null, terms: TermTally|null, pending: Record<string, string>}} state
 */
export function infoModel(facts, state) {
  const { census = null, storedBytes = null, sources = null, terms = null, pending = {} } = state ?? {};
  const row = (label, value, note = '') => ({ label, value: String(value), note });
  const say = (step) => pending[step] ?? '';
  const where = [row('Folder', facts.folderName), row('Location', facts.location), row('Read-only', facts.readOnly)];
  if (facts.sourceRoots.length) where.push(row('Sources', facts.sourceRoots.join(', ')));
  const size = [];
  if (storedBytes !== null) {
    size.push(row('stored', bytesText(storedBytes), census ? `in ${countText(census.objects)} objects${census.unsized ? ` (${countText(census.unsized)} not sized here)` : ''}` : ''));
    if (census) {
      for (const kind of ['records', 'indexes', 'history', 'time series', 'bookkeeping']) {
        const bytes = census.kindBytes?.[kind] ?? 0;
        if (bytes > 0) size.push(row(kind, bytesText(bytes), `${percent(bytes, storedBytes)}  (top foundation layer)`));
      }
      const areas = Object.entries(census.areas ?? {}).filter(([name]) => name !== 'top foundation layer').sort((a, b) => b[1].bytes - a[1].bytes);
      for (const [name, a] of areas) size.push(row(name, bytesText(a.bytes), `${percent(a.bytes, storedBytes)}  (${countText(a.objects)} objects)`));
      if (census.truncated) size.push(row('', 'listing stopped early', 'the store is larger than one census lists'));
      if (census.failed) size.push(row('', 'listing failed part way', census.failed));
    }
    if (sources && sources.sourceBytes > 0 && storedBytes > 0) {
      size.push(row('source', bytesText(sources.sourceBytes), "the synced files' own size"));
      size.push(row('ratio', `${(sources.sourceBytes / storedBytes).toFixed(2)} : 1`, 'source size to stored size, indexes included'));
    } else if (!sources) size.push(row('ratio', say('sources')));
  } else size.push(row('', say('census')));
  const dates = [];
  if (census && census.dated > 0) {
    dates.push(row('created', dateText(census.oldestUtc), 'the earliest write of any object in the store'));
    dates.push(row('modified', dateText(census.newestUtc), 'the latest write of any object in the store'));
  } else dates.push(row('', census ? 'not kept by this kind of store' : say('census')));
  const contents = [];
  if (sources) {
    contents.push(row('records', countText(sources.records)));
    contents.push(row('files', `${countText(sources.files)} in ${countText(sources.folders)} folders`));
    if (sources.documents > 0) contents.push(row('documents', `${countText(sources.documents)} split into ${countText(sources.pieces)} pieces`));
    if (sources.extensions.length) {
      const kinds = sources.extensions.slice(0, 10).map((e) => `${e.extension} ${countText(e.files)} (${bytesText(e.bytes)})`).join(', ');
      contents.push(row('file kinds', `${kinds}${sources.extensions.length > 10 ? `, ${sources.extensions.length - 10} more` : ''}`));
    }
  } else {
    for (const type of facts.types) contents.push(row(type.name, `${countText(type.count)} records`));
    contents.push(row('', say('sources')));
  }
  if (terms) contents.push(row('terms', `${countText(terms.terms)} distinct in ${countText(terms.indexes)} indexes, ${countText(terms.postings)} postings`));
  else contents.push(row('', say('terms')));
  const tables = [];
  if (!facts.tables.length) tables.push(row('', '(none)'));
  for (const table of facts.tables) {
    const kept = ['wildcard', 'frequency', 'phrase'].filter((k) => table.kept?.[k]).join(', ');
    const parts = [table.recordCount !== null && table.recordCount !== undefined ? `${countText(table.recordCount)} records` : 'not counted'];
    if (table.fieldCount !== null && table.fieldCount !== undefined) parts.push(`${table.fieldCount} fields`);
    if (kept) parts.push(`keeps ${kept} indexes`);
    tables.push(row(table.name, parts.join(', ')));
    const counted = terms?.byTable.find((t) => t.table === table.name);
    if (counted) tables.push(row('', `${countText(counted.terms)} terms in ${countText(counted.indexes)} indexes, ${countText(counted.postings)} postings`));
    const byKind = new Map();
    for (const index of table.indexes) { if (!byKind.has(index.kind)) byKind.set(index.kind, []); byKind.get(index.kind).push(index.path); }
    for (const [kind, paths] of byKind) tables.push(row('', `${kind}: ${paths.slice(0, 12).join(', ')}${paths.length > 12 ? ` and ${paths.length - 12} more` : ''}`));
  }
  return {
    title: titleOf(facts), titleIsDefault: facts.about.title === null,
    description: descriptionOf(facts, sources), descriptionIsDefault: facts.about.description === null,
    sections: [
      { name: 'WHERE', rows: where }, { name: 'SIZE', rows: size }, { name: 'DATES', rows: dates },
      { name: 'CONTENTS', rows: contents }, { name: 'TABLES AND INDEXES', rows: tables },
    ],
  };
}
