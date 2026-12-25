// The one bridge from the browser core to the shared word rules. The engine and the query side must split words identically (SPEC "The
// tokenizer (shared; must be one implementation)"), so nothing in core tokenizes on its own: it comes through here.

import * as tokenizer from './tokenizer.js';

// queryWords is the shared module's rule for a query term aimed at a word field (the same rule the indexer indexes with); the other
// names are fallbacks in case the shared module is reorganised.
const splitWords = tokenizer.queryWords ?? tokenizer.indexWords ?? tokenizer.parseWords;

/** The indexable words of `text`, exactly as the indexer produced them (lowercased, split at case changes, capped). */
export function parseWords(text) {
  if (typeof splitWords !== 'function') throw new Error('shared/tokenizer.js exports no word splitter');
  return [...splitWords(String(text ?? ''))];
}

/** The words of `text` as parseWords splits them, each with where it stands in `text`: `{ word, start, length }` (FullTextValue.ParseTokens). */
export function parseTokens(text) {
  return tokenizer.parseTokens(String(text ?? ''));
}

/** ToLowerInvariant, as the tokenizer lowercases a word (a wildcard is lowercased by the same rule as the words it is matched against). */
export const toLowerInvariant = tokenizer.toLowerInvariant;
