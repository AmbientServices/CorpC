// Autocomplete for the query line (port of TermSuggestions + SearchView.TokenAtCaret): the full REPLACEMENT tokens for the token under the
// caret, drawn from the session's actual terms so a pick always yields a term that exists.
//
// The token is cleaned first: leading '(' and whitespace, and a leading quote, are stripped; a lone keyword (`AND`, `OR`, `NOT`, `RANK`, `WITH`, `WEIGHT`, `TOP`,
// all capitals) yields nothing (the user is typing a keyword; `and` is a word and is completed). A token `field:prefix` whose field is a field path suggests that field's terms as `field:value` tokens; otherwise the
// scope's field when the search is scoped, else both default fields (the file-name field and SearchText) merged ordinally and de-duplicated, as bare
// tokens. Every value goes through the one encoder (text.js), so an inserted suggestion parses back to exactly the indexed term. At most
// `max` (default 8), and enumeration stops as soon as the cap is met — neither field is drained.

import { encode, isOperatorWord, isWhiteSpace } from '../../../shared/query/text.js';
import { isFieldPath } from '../../../shared/query/parser.js';
import { signalOf, throwIfAborted } from '../../../session/loader.js';
import { defaultFields } from '../../../session/query/evaluator.js';

export const MAX_SUGGESTIONS = 8;

/**
 * @param {import('../../../session/session.js').Session} session
 * @param {{ field?: string|null, fieldScope?: string|null } | null} scope
 * @param {string} currentToken  the raw token under the caret (see tokenAtCaret)
 * @param {{ max?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<string[]>}
 */
export async function suggest(session, scope, currentToken, options = {}) {
  const max = options.max ?? MAX_SUGGESTIONS;
  const signal = signalOf(options);
  if (!(max > 0)) return [];
  let token = String(currentToken ?? '');
  let p = 0;
  while (p < token.length && (token[p] === '(' || isWhiteSpace(token[p]))) ++p;
  token = token.slice(p);
  if (token.startsWith('"')) token = token.slice(1);   // a partial quoted term: the prefix is what follows the quote

  const colon = token.indexOf(':');
  if (colon >= 0 && isFieldPath(token.slice(0, colon))) {
    const field = token.slice(0, colon);
    let prefix = token.slice(colon + 1);
    if (prefix.startsWith('"')) prefix = prefix.slice(1);
    return collect(session, field, prefix, max, signal, (t) => `${field}:${encode(t)}`);
  }
  if (isOperatorWord(token)) return [];
  const fieldScope = scope?.fieldScope ?? scope?.field ?? null;
  if (fieldScope) return collect(session, fieldScope, token, max, signal, encode);
  return mergeDefaultFields(session, token, max, signal);
}

async function collect(session, field, prefix, max, signal, shape) {
  const out = [];
  for await (const [term] of session.enumerateTerms(field, prefix, { max, signal })) {
    out.push(shape(term));
    if (out.length >= max) break;
  }
  return out;
}

// A classic two-way ordinal merge of the two ascending default-field streams, dropping equal heads to dedupe across fields.
async function mergeDefaultFields(session, prefix, max, signal) {
  const [first, second] = defaultFields(session);
  const a = session.enumerateTerms(first, prefix, { max, signal });
  const b = session.enumerateTerms(second, prefix, { max, signal });
  try {
    const out = [];
    let ra = await a.next();
    let rb = await b.next();
    let last = null;
    while (out.length < max && (!ra.done || !rb.done)) {
      throwIfAborted(signal);
      let pick;
      if (!ra.done && (rb.done || ra.value[0] <= rb.value[0])) {
        pick = ra.value[0];
        if (!rb.done && rb.value[0] === ra.value[0]) rb = await b.next();
        ra = await a.next();
      } else {
        pick = rb.value[0];
        rb = await b.next();
      }
      if (last === null || last !== pick) { out.push(encode(pick)); last = pick; }
    }
    return out;
  } finally {
    await a.return?.();
    await b.return?.();
  }
}

// The boundaries the parser tokenizes on.
const isBoundary = (c) => isWhiteSpace(c) || c === '(' || c === ')';

/** The token around the caret: `{ start, end, token }` — the run bounded by whitespace or a parenthesis. */
export function tokenAtCaret(text, caret) {
  text = String(text ?? '');
  caret = Math.min(Math.max(caret | 0, 0), text.length);
  let start = caret;
  while (start > 0 && !isBoundary(text[start - 1])) --start;
  let end = caret;
  while (end < text.length && !isBoundary(text[end])) ++end;
  return { start, end, token: text.slice(start, end) };
}

/** Replaces the token at the caret with `replacement`: `{ text, caret }` with the caret just after the inserted token. */
export function applySuggestion(text, caret, replacement) {
  const { start, end } = tokenAtCaret(text, caret);
  const updated = text.slice(0, start) + replacement + text.slice(end);
  return { text: updated, caret: start + replacement.length };
}
