// STEMMING (port of AtomicFileDatabase/AtomicFileDatabase/Stemmer.cs and StemReadPlan.cs).
//
// PITCH. A search for "running" that also finds "run", "runs" and "runner" without the index storing stems: a word is reduced to its stem by one of
// Snowball's algorithms, and the field's indexed words with the same stem are found by reading a few term ranges a per-language READ PLAN names.
//
// PLEDGE. `stem(language, word)` is Snowball's algorithm of that name (the release `SNOWBALL_VERSION` names), applied to the word as the index stores
// it; it agrees with the engine's `Stemmer.Stem` on every word (conformance/stemming/samples/ checks both). A language's stemmer and its plan are
// LOADED ON FIRST USE (one module each), never before. `readPieces(plan, stem)` is the read plan's rule: the strings an indexed word with that stem is
// expected to start with (a "prefix" plan, LEADS included) or to contain (a "fragment" plan); it is the same function as the engine's `StemReadPlan.Pieces`
// (conformance/stemming/pieces.json pins it). The plan is a promise about the sample vocabulary it was generated from, not about every word: a word
// outside it that breaks the rule is not read, which an expansion states rather than hides (DESIGN.TextSearch.md, "Stemming").
//
// PLAN. The stemmers are Snowball's generated JavaScript, unchanged (src/shared/snowball/, DevTools/Snowball/import-snowball.mjs), each behind a
// literal import() in languages.js so neither the browser nor the single-file bundle loads a language nobody asked for. A stemmer object keeps
// state between calls, so one is kept per language; JavaScript runs one call at a time, so it is never shared mid-word. `readPieces` works on code
// points: it keeps the stem but its last `back` code points (never fewer than `minimum`, nor more than the stem), skips `front` at its start for a
// fragment plan, then spells each of the plan's VARIANTS (a stem's text that words spell otherwise, `ss` for `ß`), stopping short when the spellings
// would pass `maxRanges`: then it drops the piece's last code point and tries again, which reads more terms but fewer ranges. A prefix plan's LEADS
// (2026-11-03) are the starts its stemmer strips or respells, [stem start, [word starts]]: a pure prefix has an empty stem start (Dutch ["", ["ge"]]),
// a respelt first letter does not (Irish ["b", ["bh", "mb"]]). Each spelling that starts with a lead's stem start is also read with each of its word
// starts in place of it, so the language's forms are still ranges of the boolean index; the spellings are capped so that they and their led forms
// together stay within `maxRanges`.
// No Node imports and no DOM: the indexer, the store reader, the browser and DevTools/Snowball/generate-plans.mjs all run this file.

import { LOADERS, SNOWBALL_VERSION } from './snowball/languages.js';

export { SNOWBALL_VERSION };

/** Most code points a variant's stem text holds (bounds the spelling walk; the generated plans hold one or two). */
const MAX_VARIANT_LENGTH = 8;

/** @type {Map<string, Promise<{ stem(word: string): string }>>} */
const _stemmers = new Map();
/** @type {Map<string, Promise<StemReadPlan>>} */
const _plans = new Map();

/**
 * @typedef {object} StemReadPlan
 * @property {string} language
 * @property {string} snowball
 * @property {'prefix'|'fragment'} read
 * @property {number} front
 * @property {number} back
 * @property {number} minimum
 * @property {number} maxRanges
 * @property {Array<[string, string[]]>} variants
 * @property {Array<[string, string[]]>} exceptions
 * @property {Array<[string, string[]]>} [leads] a prefix plan's starts: [stem start, [word starts]] (absent: none)
 */

/** Every language there is a stemmer for, ascending: Snowball's algorithm names. */
export function stemmingLanguages() {
  return Object.keys(LOADERS).sort();
}

/** Whether `language` names a stemmer. */
export function isStemmingLanguage(language) {
  return typeof language === 'string' && Object.hasOwn(LOADERS, language);
}

function loaderOf(language) {
  if (!isStemmingLanguage(language)) throw new RangeError(`'${language}' is not a stemming language (one of: ${stemmingLanguages().join(', ')}).`);
  return LOADERS[language];
}

/** The stemmer of `language`, loaded on first use. @returns {Promise<{ stem(word: string): string }>} */
export function stemmerFor(language) {
  const loader = loaderOf(language);
  let found = _stemmers.get(language);
  if (!found) {
    found = loader.stemmer().then(module => new module.default());
    found.catch(() => _stemmers.delete(language));   // a failed load (a dropped connection) is tried again next time
    _stemmers.set(language, found);
  }
  return found;
}

/** The read plan of `language`, loaded on first use. @returns {Promise<StemReadPlan>} */
export function planFor(language) {
  const loader = loaderOf(language);
  let found = _plans.get(language);
  if (!found) {
    found = loader.plan().then(module => module.default);
    found.catch(() => _plans.delete(language));
    _plans.set(language, found);
  }
  return found;
}

/** The stem of `word` (a word as the index stores it: lowercased by the tokenizer) in `language`. */
export async function stem(language, word) {
  return (await stemmerFor(language)).stem(String(word));
}

/**
 * The strings an indexed word whose stem is `stemText` is read by: for a "prefix" plan, the words starting with one of them; for a "fragment" plan,
 * the words containing one. Distinct, in a fixed order (the piece as written first, then each variant in the plan's order, then each spelling with
 * each of a prefix plan's leads in the plan's order).
 * @param {StemReadPlan} plan @param {string} stemText @returns {string[]}
 */
export function readPieces(plan, stemText) {
  const points = Array.from(String(stemText));
  if (points.length === 0) return [];
  const keep = Math.min(points.length, Math.max(plan.minimum, points.length - plan.back));
  const front = plan.read === 'fragment' ? Math.min(plan.front, Math.max(0, keep - plan.minimum)) : 0;
  const variants = plan.variants.map(([from, to]) => [Array.from(from), to]).filter(([from]) => from.length > 0 && from.length <= MAX_VARIANT_LENGTH);
  const leads = plan.read === 'prefix' && Array.isArray(plan.leads) ? plan.leads.filter(([from]) => Array.from(from).length <= MAX_VARIANT_LENGTH) : [];
  for (let end = keep; end > front; --end) {
    const piece = points.slice(front, end);
    const led = leads.filter(([from]) => startsWithAt(piece, 0, Array.from(from)));
    const texts = led.reduce((total, [, to]) => total + to.length, 0);
    const spelled = spellings(piece, variants, Math.max(1, Math.floor(plan.maxRanges / (1 + texts))));
    if (spelled) return withLeads(spelled, led);
  }
  return [points[front]];   // not even one code point fits the cap with its variants: the piece as written, alone
}

/** `spelled`, then each spelling that starts with a lead's stem start with each of its word starts in place of it; distinct. */
function withLeads(spelled, led) {
  if (led.length === 0) return spelled;
  const out = [...spelled];
  for (const [from, to] of led) {
    for (const start of to) {
      for (const text of spelled) {
        if (!text.startsWith(from)) continue;
        const read = start + text.slice(from.length);
        if (!out.includes(read)) out.push(read);
      }
    }
  }
  return out;
}

/** Every spelling of `piece` (code points) under `variants`, or null when there would be more than `cap`. */
function spellings(piece, variants, cap) {
  // at[i] holds the distinct spellings of piece[0..i); each step extends them by the code point itself or by a variant whose text starts there
  const at = Array.from({ length: piece.length + 1 }, () => []);
  at[0].push('');
  for (let i = 0; i < piece.length; ++i) {
    if (at[i].length === 0) continue;
    const options = [[1, [piece[i]]]];
    for (const [from, to] of variants) if (startsWithAt(piece, i, from)) options.push([from.length, to]);
    for (const [length, texts] of options) {
      const target = at[i + length];
      for (const head of at[i]) for (const text of texts) {
        const spelled = head + text;
        if (!target.includes(spelled)) target.push(spelled);
        if (target.length > cap) return null;
      }
    }
  }
  return at[piece.length];
}

function startsWithAt(points, i, from) {
  if (i + from.length > points.length) return false;
  for (let k = 0; k < from.length; ++k) if (points[i + k] !== from[k]) return false;
  return true;
}

/** Whether `word` is read by one of `pieces` under `plan` (a prefix plan reads words starting with a piece, a fragment plan words containing one). */
export function isReadBy(plan, pieces, word) {
  return plan.read === 'fragment' ? pieces.some(piece => word.includes(piece)) : pieces.some(piece => word.startsWith(piece));
}

/** The words the plan lists for `stemText` beyond what its pieces read (the sample vocabulary's exceptions), or none. */
export function exceptionsOf(plan, stemText) {
  let low = 0, high = plan.exceptions.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (plan.exceptions[mid][0] < stemText) low = mid + 1; else high = mid;
  }
  return low < plan.exceptions.length && plan.exceptions[low][0] === stemText ? plan.exceptions[low][1] : [];
}
