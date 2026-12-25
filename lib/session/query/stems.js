/**
 * <pitch>
 * STEM EXPANSION in the browser (port of RecordCollection.ExpandStemAsync): the words a field holds that share a stem with a given word, found by
 * reading the few term ranges the language's read plan names, so a search for "running" can also find "run" and "runs" without the index storing
 * a stem (DESIGN.TextSearch.md, "Stemming").
 * </pitch>
 * <pledge>
 * `expandStemIn(engine, field, word, language, { signal })` answers what the server's `GET corpus/stems` answers: `{ stem, words, complete }`.
 * - `word` is split by the indexer's tokenizer and must be ONE word: none gives `{ stem: '', words: [], complete: true }`; several are a RangeError
 *   (each word of a phrase is expanded on its own). A `language` that names no stemmer is a RangeError.
 * - Every word returned is a term `field` holds, has the word's stem, and is in stored form; ascending (UTF-16 code units, as the engine's ordinal
 *   order). A field the engine does not hold, or one that does not hold words, expands to nothing.
 * - A language whose plan reads FRAGMENTS needs the wildcard index; on an engine without one (`keptTextIndexes().wildcard` false) the expansion is REFUSED with a `StemRefusedError` (`code` STEM_NEEDS_WILDCARD_INDEX), as the engine refuses with
 *   NotSupportedException and the route with 409.
 * - A read stops after MAX_STEM_TERMS_READ terms and the answer says `complete: false`: what it holds is still right, but there may be more.
 * - An aborted signal rejects with an AbortError.
 * (2026-11-03) `detectStemmingLanguagesIn(session, field)` answers what the server's `GET corpus/languages` answers, `{ languages, guessed, reads }`:
 * the language(s) `field`'s words are written in, for the Stemming setting `auto` (src/shared/detect.js; RecordCollection.DetectStemmingLanguagesAsync),
 * worked out ONCE per session and field and kept. A field the session does not hold has no words: a guess of the Latin script's language.
 * (2026-11-04) What an optimize SAVED for the field comes first (the session's `savedStemmingLanguages`, src/store/stemming.js), answered with its
 * `savedUtc`; only a field with nothing saved (or a session that reads no saved languages) is detected, and not saved.
 * </pledge>
 * <plan>
 * The word itself and the plan's exceptions for its stem are looked up as exact terms (`countIds`); each piece of the plan is read as a wildcard
 * (`piece*` for a prefix plan, `*piece*` for a fragment plan) through the engine's `termsLike`, which yields the matching TERMS (a term stored
 * truncated only possibly matches and is skipped: too long to be a word). Every term read is stemmed and kept when its stem is the word's. The
 * stemmer and plan load on first use (src/shared/stemming.js). MEMORY: the terms read are held to count and dedupe them, at most
 * MAX_STEM_TERMS_READ.
 * A DETECTION reads through `evidenceSource(session, field)`, over the session's own members: a script's or a letter's words by `enumerateTerms`
 * from just before the range's first code point (stopping at the range's end or the limit), a letter's words through the wildcard index by
 * `termsLike` (`*x*`), a sample of record ids by `allIds(null).page` at windows spread over the record count, and a marker word's holders among the
 * sample by the session's `countIdsWithin` where it has one (the store: the term's posting runs, never its ids expanded) or else `findIds`; (2026-11-04) the
 * sample's windows are read at once, as every round of the detection's reads is (src/shared/detect.js). The
 * detection is run without the caller's signal, so one caller's abort never spoils the kept answer; it is bounded by its own read budget.
 * </plan>
 */

import { isStemmingLanguage, stemmingLanguages, stemmerFor, planFor, readPieces, exceptionsOf } from '../../shared/stemming.js';
import { WildcardPattern, stripForS3 } from '../../shared/wildcard.js';
import { parseWords } from '../../shared/words.js';
import { signalOf, throwIfAborted } from '../loader.js';
import { yieldIfDue } from '../../shared/yielding.js';
import { detectStemmingLanguages } from '../../shared/detect.js';

/** RecordCollection.MaxStemTermsRead: the most indexed words one expansion reads; past it the expansion stops and says it is incomplete. */
export const MAX_STEM_TERMS_READ = 50_000;

/** The refusal's code: the language's plan reads fragments, which needs the wildcard index this engine does not keep. */
export const STEM_NEEDS_WILDCARD_INDEX = 'STEM_NEEDS_WILDCARD_INDEX';

/** An expansion the engine cannot make (the server's 409; the engine's NotSupportedException). Not worth retrying on the same engine. */
export class StemRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StemRefusedError';
    this.code = STEM_NEEDS_WILDCARD_INDEX;
  }
}

/** Whether `e` is an expansion's refusal (an engine over HTTP may hand back a plain error carrying the code). */
export const isStemRefused = (e) => e?.code === STEM_NEEDS_WILDCARD_INDEX;

/**
 * The words `field` holds whose stem in `language` is `word`'s (the Pledge above).
 * @param {{ hasField(f: string): boolean, isWordField(f: string): boolean, keptTextIndexes(): { wildcard: boolean },
 *           countIds(f: string, t: string, o?: object): Promise<number>,
 *           termsLike(f: string, p: WildcardPattern, o?: object): AsyncIterable<{ term: string, possible: boolean }> }} engine
 * @param {string} field @param {string} word @param {string} language @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ stem: string, words: string[], complete: boolean }>}
 */
export async function expandStemIn(engine, field, word, language, options = {}) {
  const signal = signalOf(options);
  if (!isStemmingLanguage(language)) throw new RangeError(`'${language}' is not a stemming language (one of: ${stemmingLanguages().join(', ')}).`);
  const tokens = parseWords(word ?? '');
  if (tokens.length === 0) return { stem: '', words: [], complete: true };
  if (tokens.length > 1) throw new RangeError(`'${word}' is ${tokens.length} words; expand each word of a phrase on its own.`);
  const [stemmer, plan] = await Promise.all([stemmerFor(language), planFor(language)]);
  throwIfAborted(signal);
  const stored = stripForS3(tokens[0]);
  const stemText = stemmer.stem(stored);
  if (plan.read === 'fragment' && !engine.keptTextIndexes?.()?.wildcard) {
    throw new StemRefusedError(`Stemming in '${language}' finds a word's forms through the wildcard index, which this database does not keep.`);
  }
  if (!engine.hasField(field) || !engine.isWordField(field)) return { stem: stemText, words: [], complete: true };
  const read = new Set();
  const found = new Set();
  let complete = true;
  const consider = (value) => { if (!read.has(value)) { read.add(value); if (stemmer.stem(value) === stemText) found.add(value); } };
  for (const exact of [stored, ...exceptionsOf(plan, stemText)]) {
    if ((await engine.countIds(field, exact, { signal })) > 0) consider(exact);
    throwIfAborted(signal);
  }
  for (const piece of readPieces(plan, stemText)) {
    if (!complete) break;
    const pattern = plan.read === 'fragment' ? WildcardPattern.fromPieces(['', piece, '']) : WildcardPattern.fromPieces([piece, '']);
    for await (const { term, possible } of engine.termsLike(field, pattern, { signal })) {
      if (possible) continue;   // a truncated term: too long to be a word
      if (read.size >= MAX_STEM_TERMS_READ) { complete = false; break; }
      consider(term);
      if ((read.size & 1023) === 0) await yieldIfDue();
    }
    throwIfAborted(signal);
  }
  return { stem: stemText, words: [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), complete };
}

// ---- auto: the field's language (2026-11-03) ----------------------------------------------------------------------------------------------

/** The most terms one range count passes over before its range (those starting with the code point just before it); a bound, as every loop has one. */
const MAX_SKIPPED_TERMS = 10_000;

/** Each session's detections, by field: a promise of `{ languages, guessed, reads }`. Weak, so a closed session takes its own with it. */
const _detections = new WeakMap();

/**
 * The language(s) `field`'s words are written in (the Pledge): detected once per session and field, then kept.
 * @param {object} session  a session that reads in the browser (StoreSession)
 * @param {string} field @param {{ signal?: AbortSignal, now?: () => number }} [options]
 * @returns {Promise<{ languages: string[], guessed: boolean, reads: number, savedUtc?: string|null }>}
 */
export async function detectStemmingLanguagesIn(session, field, options = {}) {
  const signal = signalOf(options);
  throwIfAborted(signal);
  const path = typeof session.canonicalPath === 'function' ? session.canonicalPath(field) : field;
  let kept = _detections.get(session);
  if (!kept) { kept = new Map(); _detections.set(session, kept); }
  let found = kept.get(path);
  if (!found) {
    found = savedOrDetected(session, path, options.now);
    found.catch(() => kept.delete(path));   // a failed read (a dropped connection) is tried again next time
    kept.set(path, found);
  }
  const answer = await found;
  throwIfAborted(signal);
  return answer;
}

/** What the store saved for the field, else a detection (the Pledge): a saved read that fails falls back to detecting. */
async function savedOrDetected(session, path, now) {
  if (typeof session.savedStemmingLanguages === 'function') {
    try {
      const saved = await session.savedStemmingLanguages(path, {});
      if (saved) return saved;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
    }
  }
  return detectStemmingLanguages(evidenceSource(session, path), { now });
}

/** The reads a detection makes of one field of `session` (the Plan above; IStemmingEvidenceSource). */
export function evidenceSource(session, field) {
  const holds = () => session.hasField(field) && session.isWordField(field);
  return {
    keepsWildcardIndex: !!session.keptTextIndexes?.()?.wildcard,
    async sample(windows, perWindow) {
      const sample = new Set();
      if (!holds()) return sample;
      const stream = session.allIds(null, {});
      let count = stream.size ?? null;
      if (count === null && typeof stream.count === 'function') count = await stream.count({});
      if (typeof count !== 'number' || !(count > 0)) {
        for (const id of await stream.page(null, windows * perWindow, {})) sample.add(Number(id));
        return sample;
      }
      // windows spread over the ids, so one document's run of records is not the whole sample; ids are dense, so the count bounds them roughly.
      // (2026-11-04) Read at once: each window is its own read, and one after another they cost a round trip each.
      const pages = await Promise.all(Array.from({ length: windows }, (_, window) => {
        const start = Math.floor((count * window) / windows);
        return stream.page(start === 0 ? null : start - 1, perWindow, {});
      }));
      for (const page of pages) for (const id of page) sample.add(Number(id));
      return sample;
    },
    async countWords(low, high, limit) {
      if (!holds() || !(limit > 0) || typeof session.enumerateTerms !== 'function') return 0;
      // from just before the range: `after` is exclusive, and the code point before a range's first starts few words in any language
      const before = String.fromCodePoint(Math.max(0, low.codePointAt(0) - 1));
      let count = 0;
      let skipped = 0;
      for await (const [term] of session.enumerateTerms(field, '', { after: before })) {
        if (term < low) { if (++skipped > MAX_SKIPPED_TERMS) break; continue; }
        if (term >= high || ++count >= limit) break;
      }
      return count;
    },
    async countWordsContaining(fragment, limit) {
      if (!holds() || !(limit > 0) || !this.keepsWildcardIndex) return 0;
      let count = 0;
      for await (const { possible } of session.termsLike(field, WildcardPattern.fromPieces(['', fragment, '']), {})) {
        if (!possible && ++count >= limit) break;
      }
      return count;
    },
    async countHolders(word, sample) {
      if (!holds() || !sample?.size) return 0;
      const tokens = parseWords(word);
      if (tokens.length !== 1) return 0;   // a marker the tokenizer splits is never a stored word
      const stored = stripForS3(tokens[0]);
      if (typeof session.countIdsWithin === 'function') return session.countIdsWithin(field, stored, sample, {});
      const found = await session.findIds(field, stored, {});
      const ids = Array.isArray(found) ? found : found?.ids ?? [];
      let count = 0;
      for (const id of ids) if (sample.has(Number(id))) ++count;
      return count;
    },
  };
}
