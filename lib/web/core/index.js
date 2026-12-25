// Everything the panels need from the browser core, in one import: `import * as core from '../../core/index.js'`.
// The panels read the corpus through a SESSION (session.js) and nothing else.
export { Session, DOCUMENT_LEVEL, BODY_LEVEL, openSession } from '../../session/session.js';
export { LruCache, signalOf, abortError, isAbortError, throwIfAborted } from '../../session/loader.js';
export { RidList, RidComplement, StreamComplement, ridSet, intersect, union, difference, intersectStream, lowerBound } from '../../session/rids.js';
export * as entries from '../../session/entries.js';
export { documentsOf, documentNamesOf, fileLabelOf, pieceLabelOf, walk } from '../../session/records.js';
export { BreadcrumbCache, ancestors, compose, breadcrumbOf, SEPARATOR as BREADCRUMB_SEPARATOR } from './breadcrumb.js';
export { Reel, scanVisible, settle, isWithin } from './cursor.js';
export { ReadingHistory, MAX_PLACES } from './history.js';
export { parse, parseBooleanOnly, nodeText, queryText, setExpression, isFieldPath, defaultIsWordField } from '../../shared/query/parser.js';
export { encode, quote, tryDecode, queryForTerm, buildPrefixText, isOperatorWord, isKeyword, KEYWORDS } from '../../shared/query/text.js';
export { evaluate, search, scoredTerms, termKey, holdsWordLike, DEFAULT_FIELDS, DEFAULT_WILDCARD_FIELD, defaultFields } from '../../session/query/evaluator.js';
export { termWeight, positiveLeaves, prepareRanking, rankPage, boostValue } from '../../session/query/ranking.js';
export { requestOf } from '../../shared/query/request.js';
export { formatScore } from './score.js';
export { asId, isId, MAX_ID_DIGITS } from './ids.js';
export { suggest, tokenAtCaret, applySuggestion, MAX_SUGGESTIONS } from './query/suggestions.js';
export { kwic, kwicOfText, capture, fit, positiveTerms, wildcardTerm, isWildcardTerm, matchSpans } from './kwic.js';
export { termKindOf, formatTerm, toStoredPrefix } from './termdisplay.js';
export { parseWords, toLowerInvariant } from '../../shared/words.js';
export { resolveAsset, assetHref, pictureFormat, DRAWABLE_PICTURES } from './assets.js';
export { openContent, readHeadOf, SourceReader, RecompositionReader, isSplitDocument, sourceUrl, RECOMPOSED_LABEL, KWIC_SOURCE_BYTES, VIEW_FIRST_BYTES, VIEW_MORE_BYTES } from '../../session/content.js';
export { WildcardPattern, patternQueryText } from '../../shared/wildcard.js';
export { highlightTerms, queryTermsOf, plainQuery, sameQuery, compareIds, HitSteps, MAX_HIT_SCAN } from './querymarks.js';
