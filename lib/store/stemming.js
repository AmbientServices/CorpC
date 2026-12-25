/**
 * <pitch>
 * SAVED STEMMING LANGUAGES (2026-11-04; port of StemmingLanguageStore.cs): an optimize detects each word field's language(s) once and saves them in
 * the store, so `auto` stemming in the browser reads one small record instead of a few hundred index entries — on S3 the difference between an
 * instant search and a second's wait at the start of every session.
 * </pitch>
 * <pledge>
 * The records are the engine-reserved collection `~stemming` (resolved through the type register `t` like any type), record type
 * StoredStemmingLanguages { type, field, languages, guessed, reads, detectedUtc } inside the row; `field` is the field's STORED spelling (each
 * segment's first character lower-cased: `searchText`) and a whole-value index term, `type` the collection's type name (the file corpus's `f`).
 * `storedLanguagesOf(stored)` decodes one record (null when it is not one); `newestFor(records, type, field)` picks the field's answer among the
 * records a lookup found: those whose type and field are exactly these (an index narrows and never decides), the newest by `detectedUtc`, then by
 * record id, as the engine reads it when two writers raced. The answer is `{ languages, guessed, reads, savedUtc }`. The lookup itself lives in
 * session.js (`savedStemmingLanguages`), beside the blob lookup it mirrors.
 * </pledge>
 * <pin>The collection name, the member names and their meaning are the engine's (StoredStemmingLanguages' <pin>); this reader follows them.</pin>
 */

import { isStemmingLanguage } from '../shared/stemming.js';

/** The reserved collection's name (StemmingLanguageStore.TypeName). */
export const STEMMING_LANGUAGES_TYPE = '~stemming';

/** A property path in the store's spelling (PropertyShortcutRegister.ToStoredSpelling): each segment's first character lower-cased. Exact for document's fields. */
export function storedSpelling(path) {
  return String(path).split('.').map((segment) => (segment.length === 0 ? segment : segment[0].toLowerCase() + segment.slice(1))).join('.');
}

// The record a merged Record-family value holds: its `data`, or the value itself when it is the record.
function dataOf(stored) {
  if (!stored || typeof stored !== 'object') return null;
  const data = stored.data ?? null;
  if (data && typeof data === 'object') return data;
  return member(stored, 'field') !== undefined ? stored : null;
}

function member(obj, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(obj)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

/**
 * A stored `~stemming` record as `{ type, field, languages, guessed, reads, detectedUtc }`, or null when it is not one (no field, or no language this
 * build stems in). Names are matched case-insensitively: the JSON path spells them camelCase, the shaped path PascalCase.
 */
export function storedLanguagesOf(stored) {
  const d = dataOf(stored);
  if (!d) return null;
  const field = member(d, 'field');
  const type = member(d, 'type');
  const list = member(d, 'languages');
  if (typeof field !== 'string' || typeof type !== 'string' || !Array.isArray(list)) return null;
  const languages = list.filter((l) => typeof l === 'string' && isStemmingLanguage(l));
  if (languages.length === 0) return null;
  const reads = Number(member(d, 'reads') ?? 0);
  const detected = member(d, 'detectedUtc');
  return { type, field, languages, guessed: member(d, 'guessed') === true, reads: Number.isFinite(reads) ? reads : 0, detectedUtc: detected == null ? null : String(detected) };
}

/** Milliseconds since the epoch of a stored UTC time (a zone-less one is UTC), or -Infinity when it does not parse. */
function timeOf(text) {
  if (!text) return -Infinity;
  const s = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? -Infinity : t;
}

/**
 * The field's saved answer among `records` (`[recordId, decoded]` pairs, decoded by `storedLanguagesOf`): see the Pledge. Null when none is this
 * type's and field's.
 * @returns {{ languages: string[], guessed: boolean, reads: number, savedUtc: string|null }|null}
 */
export function newestFor(records, type, field) {
  let best = null;
  for (const [id, r] of records) {
    if (!r || r.type !== type || r.field !== field) continue;
    const at = timeOf(r.detectedUtc);
    if (!best || at > best.at || (at === best.at && id > best.id)) best = { id, at, r };
  }
  return best ? { languages: best.r.languages, guessed: best.r.guessed, reads: best.r.reads, savedUtc: best.r.detectedUtc } : null;
}
