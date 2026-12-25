/**
 * <pitch>
 * `AUTO` STEMMING's language (port of StemmingLanguageDetector.cs): which language(s) a word field's words are written in, from a small, fixed number
 * of index reads, so a reader who never chose a language still gets stemming in the right one. The optional indexes sharpen the choice where they
 * exist; none is needed.
 * </pitch>
 * <pledge>
 * `chooseStemmingLanguages(evidence)` is the rule over what a detection read, a pure function, the same as the engine's
 * `StemmingLanguageDetector.Choose`: conformance/stemming/detect-cases.json pins both. `evidence` is `{ sample, scripts, markers, letters }`:
 * `sample` how many records the marker words were counted among, `scripts` per script how many of the field's words are written in it (capped),
 * `markers` / `letters` per language each marker word's holders among the sample / each letter's word count, in the data's order (a language not
 * read absent). It answers `{ languages, guessed, reads: 0 }`: one or two languages of src/shared/stemming.js, the likeliest first, never empty,
 * never Snowball's second algorithm for a language (`porter`, `dutch_porter`, `earlymodernenglish`); `guessed` when the evidence was too thin.
 * `detectStemmingLanguages(source, { now, budget })` makes at most the tuning's `maxReads` reads of `source`, and starts none once its time budget
 * (`budget` ms, the tuning's `budgetMilliseconds` by default, by `now()`, Date.now by default; null for none) has passed; then it decides on what
 * it has, in the engine's order; it never fails for want of evidence. Without a time budget the reads made depend on the store alone.
 * `reads` is how many it made. `source` mirrors IStemmingEvidenceSource: `keepsWildcardIndex`, `sample(windows, perWindow)` (a Set of ids),
 * `countWords(low, high, limit)` (the field's words in [low, high)), `countWordsContaining(fragment, limit)` (through the wildcard index) and
 * `countHolders(word, sample)`. The data is conformance/stemming/detect.json, as the generated module src/shared/snowball/detect.js.
 * </pledge>
 * <plan>
 * The reads and the rule are StemmingLanguageDetector's Plan, step for step (2026-11-04: in three rounds, each round's reads at once, at most
 * MAX_READS_IN_FLIGHT in flight): (1) one count per script range, to `scriptCap`; then, when a main script (at least `mainScriptShare` of the
 * largest's words) has more than one language, (2) a sample of record ids together with each candidate's letters' words (holding it where the
 * wildcard index is kept, else starting with it), and (3) each marker word's holders among the sample. Which reads are made is chosen first:
 * language by language, most common first (weight, then name), its markers then its letters while the planned count is under `maxReads`. A
 * language the time budget left any read of unmade counts as unread. The rule: a language's EVIDENCE is the larger of its markers' mean capped share of the sample and `letterWeight` times its
 * letters' mean capped share; its SCORE evidence times weight; per main script, largest first, the best score (ties: weight, then name), or the
 * script's fallback as a guess when its evidence is under `weakEvidence`, then any other with strong evidence and a close score; at most
 * `maxLanguages`. Every loop runs over the data's fixed lists.
 * </plan>
 */

import DATA from './snowball/detect.js';

/** The Stemming setting that stems each field in the language(s) its words are written in (QueryStemming.Auto). */
export const AUTO = 'auto';

/** The detection data (conformance/stemming/detect.json). */
export const DETECT_DATA = DATA;

const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const LANGUAGE_NAMES = Object.keys(DATA.languages);
const BY_SCRIPT = new Map(DATA.scripts.map((s) => [s.name, LANGUAGE_NAMES.filter((l) => DATA.languages[l].script === s.name).sort(ordinal)]));

/** The languages written in `script`, ascending. */
export function languagesOfScript(script) { return BY_SCRIPT.get(script) ?? []; }

const weightOf = (language) => DATA.languages[language]?.weight ?? 1;

/** The scripts holding at least the tuning's share of the largest script's words, largest first (ties in the data's order). */
function mainScripts(scripts) {
  const counts = DATA.scripts.map((script, at) => ({ script, at, count: Number(scripts?.[script.name] ?? 0) || 0 }));
  const top = Math.max(0, ...Object.values(scripts ?? {}).map((c) => Number(c) || 0));
  if (top === 0) return [];
  return counts.filter((e) => e.count > 0 && e.count >= DATA.tuning.mainScriptShare * top)
    .sort((a, b) => b.count - a.count || a.at - b.at).map((e) => e.script);
}

const mean = (values) => { let sum = 0; for (const v of values) sum += v; return sum / values.length; };

/** A language's evidence: the larger of its markers' mean capped share of the sample and its letters' weighted mean capped share; 0 when unread. */
function evidenceOf(evidence, language) {
  const t = DATA.tuning;
  let markers = 0;
  const markerCounts = evidence.markers?.[language];
  if (evidence.sample > 0 && Array.isArray(markerCounts) && markerCounts.length > 0) {
    const cap = Math.max(1, Math.ceil(evidence.sample * t.markerCapShare));
    markers = mean(markerCounts.map((c) => Math.min(c, cap) / cap));
  }
  let letters = 0;
  const letterCounts = evidence.letters?.[language];
  if (Array.isArray(letterCounts) && letterCounts.length > 0) letters = t.letterWeight * mean(letterCounts.map((c) => Math.min(c, t.letterCap) / t.letterCap));
  return Math.max(markers, letters);
}

/**
 * The rule over what a detection read (the Pledge): a pure function of `evidence` and the data.
 * @param {{ sample: number, scripts: Record<string, number>, markers: Record<string, number[]>, letters: Record<string, number[]> }} evidence
 * @returns {{ languages: string[], guessed: boolean, reads: number }}
 */
export function chooseStemmingLanguages(evidence) {
  const t = DATA.tuning;
  const main = mainScripts(evidence.scripts);
  if (main.length === 0) return { languages: [DATA.scripts[0].fallback], guessed: true, reads: 0 };
  const picked = [];
  let guessed = false;
  for (const script of main) {
    const languages = languagesOfScript(script.name);
    if (languages.length === 1) { picked.push(languages[0]); continue; }
    const scored = languages.map((language) => {
      const found = evidenceOf(evidence, language);
      return { language, found, score: found * weightOf(language) };
    }).sort((a, b) => b.score - a.score || weightOf(b.language) - weightOf(a.language) || ordinal(a.language, b.language));
    const best = scored[0];
    if (best.found < t.weakEvidence) { picked.push(script.fallback); guessed = true; continue; }
    picked.push(best.language);
    for (const other of scored.slice(1)) if (other.found >= t.strongEvidence && other.score >= t.mixRatio * best.score) picked.push(other.language);
  }
  return { languages: [...new Set(picked)].slice(0, t.maxLanguages), guessed, reads: 0 };
}

/** How many of a detection's reads are in flight at once (StemmingLanguageDetector.MaxReadsInFlight): a few round trips on S3, without crowding other reads. */
export const MAX_READS_IN_FLIGHT = 32;

/**
 * Reads `source` within the read cap and the time budget and picks the field's language(s) (the Pledge and the Plan).
 * @param {{ keepsWildcardIndex: boolean, sample(windows: number, perWindow: number): Promise<Set<number>>,
 *           countWords(low: string, high: string, limit: number): Promise<number>, countWordsContaining(fragment: string, limit: number): Promise<number>,
 *           countHolders(word: string, sample: Set<number>): Promise<number> }} source
 * @param {{ now?: () => number, budget?: number|null }} [options]  `budget` in milliseconds (the tuning's by default); null for none, only the read cap
 * @returns {Promise<{ languages: string[], guessed: boolean, reads: number }>}
 */
export async function detectStemmingLanguages(source, options = {}) {
  const t = DATA.tuning;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const budget = options.budget === undefined ? t.budgetMilliseconds : options.budget;
  const deadline = budget === null ? null : now() + budget;
  const past = () => deadline !== null && now() >= deadline;

  // ROUND 1: every script range at once, each counted up to the cap.
  const ranges = DATA.scripts.flatMap((script) => script.ranges.map(([low, high]) => ({ script: script.name, low, high })));
  const rangeCounts = await runAll(ranges.map((r) => () => source.countWords(String.fromCodePoint(r.low), String.fromCodePoint(r.high), t.scriptCap)), past);
  let reads = rangeCounts.filter((c) => c >= 0).length;
  const scripts = {};
  ranges.forEach((r, i) => {
    if (rangeCounts[i] < 0) return;   // not read before the deadline
    scripts[r.script] = Math.min(t.scriptCap, (scripts[r.script] ?? 0) + rangeCounts[i]);
  });

  const markers = {};
  const letters = {};
  let sample = new Set();
  const contested = mainScripts(scripts).filter((script) => languagesOfScript(script.name).length > 1);
  if (contested.length > 0 && reads < t.maxReads && !past()) {
    // THE READS ARE CHOSEN BEFORE ANY IS MADE, most common language first, a language's markers and letters together while the cap allows, so the
    // cap cuts the same languages every time; only the time budget can leave a chosen read unmade.
    const candidates = contested.flatMap((script) => languagesOfScript(script.name)).sort((a, b) => weightOf(b) - weightOf(a) || ordinal(a, b));
    let planned = reads + t.sampleWindows;
    const markerReads = [];
    const letterReads = [];
    for (const language of candidates) {
      const info = DATA.languages[language];
      if (info.markers.length > 0 && planned < t.maxReads) { planned += info.markers.length; for (const marker of info.markers) markerReads.push({ language, marker }); }
      if (info.letters.length > 0 && planned < t.maxReads) { planned += info.letters.length; for (const letter of info.letters) letterReads.push({ language, letter }); }
    }
    // ROUND 2: the sample and every letter at once; ROUND 3: every marker among the sample.
    const sampling = Promise.resolve(source.sample(t.sampleWindows, t.sampleWindowSize));
    const letterCounting = runAll(letterReads.map((r) => () => countLetter(source, r.letter, t.letterCap)), past);
    sample = (await sampling) ?? new Set();
    reads += t.sampleWindows;
    const markerCounts = sample.size === 0 ? markerReads.map(() => -1) : await runAll(markerReads.map((r) => () => source.countHolders(r.marker, sample)), past);
    const letterCounts = await letterCounting;
    reads += markerCounts.filter((c) => c >= 0).length + letterCounts.filter((c) => c >= 0).length;
    collect(markerReads, markerCounts, markers);
    collect(letterReads, letterCounts, letters);
  }
  return { ...chooseStemmingLanguages({ sample: sample.size, scripts, markers, letters }), reads };
}

/** Each language's counts, in the data's order, for the languages ALL of whose reads were made; one with any read unmade counts as unread. */
function collect(planned, counts, into) {
  const found = new Map();
  const incomplete = new Set();
  planned.forEach(({ language }, i) => {
    if (counts[i] < 0) { incomplete.add(language); return; }
    if (!found.has(language)) found.set(language, []);
    found.get(language).push(counts[i]);
  });
  for (const [language, list] of found) if (!incomplete.has(language)) into[language] = list;
}

/** Makes `reads` (thunks), at most MAX_READS_IN_FLIGHT at a time, in order; one not yet started once `past()` holds answers -1. */
async function runAll(reads, past) {
  const results = new Array(reads.length).fill(-1);
  let next = 0;
  const work = async () => {
    // bounded: each pass takes a distinct index (JS runs one worker at a time between awaits), and the loop ends past the list's end
    while (next < reads.length) {
      const i = next++;
      if (past()) return;
      results[i] = Math.max(0, Number(await reads[i]()) || 0);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_READS_IN_FLIGHT, reads.length) }, work));
  return results;
}

/** The field's words holding `letter` (through the wildcard index), or else starting with it (a range of the boolean index). */
function countLetter(source, letter, limit) {
  if (source.keepsWildcardIndex) return source.countWordsContaining(letter, limit);
  return source.countWords(letter, String.fromCodePoint(letter.codePointAt(0) + 1), limit);
}

/** What `auto` picked, as the query pane's title says it (QueryStemming's `Chosen`): `auto: english`, `auto: english, german (guessed)`. */
export function describeChosen(found) {
  if (!found?.languages?.length) return null;
  return `${AUTO}: ${found.languages.join(', ')}${found.guessed ? ' (guessed)' : ''}`;
}
