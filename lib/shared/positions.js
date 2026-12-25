/**
 * <pitch>
 * Term positions worked out from a record by the engine's own numbering, and the phrase and proximity matches over them: how a phrase or a
 * proximity is decided where no stored positions decide it (the header comment below).
 * </pitch>
 * <pledge>
 * `wordPositions` gives each slot's positions as the engine's walk numbered them when it indexed the record; `phraseTest`
 * and `nearTest` decide over them as PhraseMatcher.Holds and NearWindow.Holds do. A slot is a word, a wildcard (`like[k]` true) or, since
 * 2026-11-02, an ANY-OF slot (`like[k]` an array of words: a stemmed word's forms), whose positions are every one of its words'; a wildcard or
 * any-of slot takes a position of its own. No Node imports: it runs unchanged in the browser.
 * </pledge>
 * <plan>
 * Every loop is over the given text or position lists.
 * </plan>
 */
// TERM POSITIONS and the phrase match: what decides a quoted phrase where a store keeps no phrase index (DESIGN.IndexAppendices.md, "Without the
// phrase index: index the candidates"). The principle is the engine's: THE CODE THAT DECIDES IS THE CODE THAT INDEXED. A phrase is decided on the
// positions the indexer would have stored, worked out from the candidate itself by the indexer's own numbering, and matched by the indexed match's
// per-record step — never by a text test of its own, which would be a second tokenizer and matcher free to drift from the indexer's.
//
// The numbering and the match:
//   - `propertyPositions` / `recordPositions` port the engine's positioned walk, RecordTermParser.TokenizeRecordPositioned
//     (TokenizeValue, TokenizeScalar, StreamWords, WriteText, TextTermWriter, TermSink), for the kinds of text a record field can be. Its words are
//     tokenizer.js `parseWords` (the port of FullTextValue.ParseWords, which the engine's FullTextWordSplitter agrees with), with no cap.
//   - `phraseHolds` ports PhraseMatcher.Holds (PostingSet.cs).
// A PROXIMITY (`"…"/n`, `"…"@n`) is decided by the same rule on the same positions: only the match differs, the window test NearWindow.Holds
// (Condition.cs; shared/proximity.js `withinRange`). A POSITIONED TEST (`phraseTest`, `nearTest`) names the words whose positions are wanted, the
// match over them, and how far back a match ending later could still reach.
// (2026-10-23) A proximity's word may be a WILDCARD SLOT (`like`): its positions are those of every word the pattern matches, and each slot takes a
// position of its own (shared/proximity.js `listsWithinRange`, NearWindow's DistinctHolds), as the engine's RecordCollection.FindNearAsync decides.
// (2026-11-02, stemming) A `like` entry may instead be an ARRAY of words, an ANY-OF slot (NearTerm.OneOf; a stemmed word's forms): its positions
// are those of every one of its words, and it too takes a position of its own.
// No Node imports: this module runs unchanged in the browser.

import { parseWords } from './tokenizer.js';
import { withinRange, listsWithinRange } from './proximity.js';
import { WildcardPattern } from './wildcard.js';

/**
 * Whether a proximity's words hold a wildcard slot (`like`, one flag per word), and if so each slot's test of a term: a wildcard, lowercased as words
 * are (a pattern with no literal text fills nothing, NearSlot.IsFilledBy), or the word itself. Null when no slot is a wildcard.
 * An array in place of a flag is an any-of slot: the term is one of its words.
 * @param {string[]} words @param {(boolean|string[])[]|null|undefined} like @returns {((term: string) => boolean)[]|null}
 */
export function slotMatchers(words, like) {
  if (!like?.some(Boolean)) return null;
  return words.map((w, k) => {
    if (!like[k]) return (t) => t === w;
    if (Array.isArray(like[k])) { const forms = new Set(like[k]); return (t) => forms.has(t); }
    const pattern = WildcardPattern.parse(w).lowered();
    return (t) => !pattern.isEmpty && pattern.isMatch(t);
  });
}

// Each slot's positions out of a property's `Map(value → ascending positions)`: the union of the positions of every value the slot accepts (null for
// none). A plain word's slot is its own list, so a word written twice stays the same list twice, as NearWindow counts it.
function slotLists(found, words, matchers) {
  return words.map((w, k) => {
    if (matchers[k] === null) return found.get(w) ?? null;
    const merged = new Set();
    for (const [value, positions] of found) if (matchers[k](value)) for (const p of positions) merged.add(p);
    return merged.size === 0 ? null : [...merged].sort((a, b) => a - b);
  });
}

/**
 * The kinds of text a record property can be, as the engine's walk numbers them (conformance/pages/vectors.json `phrasePositions.kinds`); a kind ending
 * `[]` is a list of that kind, whose elements continue ONE run of positions.
 *   text        a FullTextValue (RecordScalarKind.Text): its words, one position each
 *   words       a string [Indexed(TextIndexOptions.Words)]: the same
 *   whole       a string indexed whole (no attribute, or TextIndexOptions.Whole): the value, one position
 *   wholeWords  a string [Indexed(Whole | Words)]: the value AND its words, two readings of one span (a fan-out)
 *   shortText   a NameTextValue (RecordScalarKind.ShortText): the same fan-out; an empty value takes no position
 */
export const TEXT_KINDS = Object.freeze(['text', 'words', 'whole', 'wholeWords', 'shortText']);

// Appends `position` to `value`'s list unless it is already there: each position once, as RecordIndexProjector keeps them (a fan-out's value and its
// one word can be the same term at the same position).
function addAt(found, wanted, value, position) {
  if (wanted && !wanted.has(value)) return;
  let list = found.get(value);
  if (!list) found.set(value, list = []);
  if (list.length > 0 && list[list.length - 1] >= position) return;
  list.push(position);
}

/**
 * The positions the engine's walk gives the STRING terms of one property's value: `Map(value → ascending positions)`. The typed readings found
 * among the words (`.int`, `.real`, `.date`, `.time`) are under paths of their own and are not here.
 * @param {*} value  the property's JSON value (a string, a list of strings for a `[]` kind, null)
 * @param {string} kind  one of TEXT_KINDS, optionally ending `[]`
 * @param {{ wanted?: Set<string>|null }} [options]  keep only these terms (the others are still numbered)
 * @returns {Map<string, number[]>}
 */
export function propertyPositions(value, kind, options = {}) {
  const wanted = options.wanted ?? null;
  const found = new Map();
  const list = kind.endsWith('[]');
  const base = list ? kind.slice(0, -2) : kind;
  if (!TEXT_KINDS.includes(base)) throw new Error(`not a kind of text the walk numbers: ${kind}`);
  // A null indexes nothing; a value that is not of its declared type fails the property, which the engine logs and skips WHOLE (IndexTermsSkipped).
  if (value === null || value === undefined) return found;
  const values = list ? value : [value];
  if (!Array.isArray(values) || values.some((v) => v !== null && typeof v !== 'string')) return found;
  // The path's next position (TermSink.NextPosition), counted across a list's elements: one run.
  let next = 0;
  const addWords = (text) => { for (const word of parseWords(text)) addAt(found, wanted, word, next++); };   // TextTermWriter.OnWord: AddNext
  // Bounded by the list's length; every element is a string, so no recursion.
  for (const v of values) {
    if (v === null) continue;   // a null element indexes nothing
    switch (base) {
      case 'text':
      case 'words':
        // StreamWords: each word at the next position; an empty value takes none
        addWords(v);
        break;
      case 'whole':
        addAt(found, wanted, v, next);
        next += 1;
        break;
      case 'wholeWords': {
        // The whole string and its words share the span's first position; the next token follows the longer reading (one, when there are no words).
        const start = next;
        addAt(found, wanted, v, start);
        addWords(v);
        if (next === start) next = start + 1;
        break;
      }
      case 'shortText': {
        if (v.length === 0) break;   // NameTextValue.GetIndexWords yields nothing for an empty value
        const start = next;
        addAt(found, wanted, v, start);
        addWords(v);
        if (next === start) next = start + 1;
        break;
      }
    }
  }
  return found;
}

/**
 * The positions of every positioned string term of a record, per top-level property: `Map(property → Map(value → ascending positions))`, for the
 * properties `kinds` names (any other is not text the walk positions). A property the record does not hold is absent.
 * @param {object} record  the record as the engine serializes it
 * @param {Record<string, string>} kinds  property → kind (TEXT_KINDS, optionally `[]`)
 */
export function recordPositions(record, kinds) {
  const out = new Map();
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return out;   // a non-object root yields no terms
  for (const [property, kind] of Object.entries(kinds)) {
    if (!Object.hasOwn(record, property)) continue;
    const found = propertyPositions(record[property], kind);
    if (found.size > 0) out.set(property, found);
  }
  return out;
}

/**
 * Each of `words`' positions in one property of a record, as the engine's walk numbers them (null for a word it does not hold): what
 * `phraseHolds` takes. The property is found by its name, else by the name without case (the engine looks a property up case-normalized).
 * @param {object} record @param {Record<string, string>} kinds @param {string} property @param {string[]} words
 * @returns {(number[]|null)[]}
 */
export function wordPositions(record, kinds, property, words, like) {
  const kind = kinds[property];
  if (!kind || record === null || typeof record !== 'object') return words.map(() => null);
  let value = record[property];
  if (value === undefined) {
    const lower = property.toLowerCase();
    const key = Object.keys(record).find((k) => k.toLowerCase() === lower);
    value = key === undefined ? undefined : record[key];
  }
  const matchers = slotMatchers(words, like);
  if (matchers !== null) return slotLists(propertyPositions(value, kind), words, matchers.map((m, k) => (like[k] ? m : null)));
  const found = propertyPositions(value, kind, { wanted: new Set(words) });
  return words.map((w) => found.get(w) ?? null);
}

// Binary search of an ascending list (PhraseMatcher.Contains).
function contains(ascending, value) {
  let low = 0, high = ascending.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const at = ascending[mid];
    if (at === value) return true;
    if (at < value) low = mid + 1; else high = mid - 1;
  }
  return false;
}

/**
 * PhraseMatcher.Holds: whether ONE record holds the phrase, given each word's positions in it in the phrase's order (null or empty: the record does
 * not hold that word) — some start where word k sits at start + k for every k.
 * @param {(number[]|null|undefined)[]} positionsByWord  each ascending
 */
export function phraseHolds(positionsByWord) {
  if (!positionsByWord || positionsByWord.length === 0) return false;
  const first = positionsByWord[0];
  if (!first) return false;
  for (const start of first) {
    let all = true;
    for (let k = 1; k < positionsByWord.length && all; ++k) all = !!positionsByWord[k] && contains(positionsByWord[k], start + k);
    if (all) return true;
  }
  return false;
}

/**
 * NearWindow.Holds over each word's positions in the words' order (null or empty: the record does not hold that word): whether one position of
 * each falls within `range` consecutive positions, in the written order when `ordered`; a word written twice needs two occurrences.
 * @param {string[]} words @param {(number[]|null|undefined)[]} positionsByWord  each ascending @param {number} range @param {boolean} ordered
 */
export function nearHolds(words, positionsByWord, range, ordered) {
  if (!words?.length || !positionsByWord) return false;
  // A word written twice is ONE word needing two occurrences (NearWindow counts the same list twice): its first list stands for it.
  return withinRange(words, (w) => positionsByWord[words.indexOf(w)] ?? undefined, range, ordered);
}

/**
 * @typedef {{ words: string[], like: boolean[]|null, holds: (positionsByWord: (number[]|null)[]) => boolean, reach: number }} PositionedTest
 * A positioned test: `words` are the terms whose positions it takes, in its order (`like` flags the wildcard slots among them, or is null);
 * `holds` decides over them; `reach` is how many positions before the last one known a match ending later could still use (what a window keeps).
 */

/** The PHRASE test: word k at start + k (phraseHolds). @param {string[]} words @returns {PositionedTest} */
export function phraseTest(words) {
  return Object.freeze({ words, like: null, holds: phraseHolds, reach: Math.max(0, words.length - 1) });
}

/**
 * The PROXIMITY test: the words within `range` positions (nearHolds); with a wildcard slot (`like`), each slot a position of its own over the
 * slots' lists (listsWithinRange). @param {string[]} words @param {number} range @param {boolean} ordered @param {boolean[]} [like]
 * @returns {PositionedTest}
 */
export function nearTest(words, range, ordered, like) {
  if (like?.some(Boolean)) return Object.freeze({ words, like, holds: (lists) => listsWithinRange(lists, range, ordered), reach: Math.max(0, range - 1) });
  return Object.freeze({ words, like: null, holds: (lists) => nearHolds(words, lists, range, ordered), reach: Math.max(0, range - 1) });
}
