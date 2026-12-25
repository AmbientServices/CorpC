// The ESCAPING layer of the query language (port of QueryText): turns any indexed term into query text that parses back to exactly that
// term (encode), and reads one escape back out (readEscape, tryDecode). THE ESCAPE IS BACKSLASH AND NOTHING ELSE, in exactly three
// forms: `\\` a backslash, `\"` a double quote, `\uXXXX` the one UTF-16 code unit named by four hex digits (case-insensitive; a character
// outside the BMP is two escapes). Anything else after a backslash, fewer than four hex digits, a non-hex digit, or a trailing lone
// backslash is an ERROR, never a silently dropped character. Anything that builds query text from a term encodes it here, and the
// parser reads with readEscape, so all of them agree by construction.

export const ESCAPE = '\\';
const UNICODE_ESCAPE_DIGITS = 4;

// .NET's char.IsWhiteSpace (Zs/Zl/Zp plus \t \n \v \f \r \x85 \xA0) — not JS's \s, which differs at U+0085 and U+FEFF.
export function isWhiteSpace(c) {
  const code = c.charCodeAt(0);
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85 || code === 0xa0) return true;
  if (code < 0x1680) return false;
  return code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f
    || code === 0x205f || code === 0x3000;
}

// .NET's char.IsControl: the Cc category.
export function isControl(c) {
  const code = c.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** The keywords of the query language (docs/QUERY_LANGUAGE.md §2); `WITH` is an alias for `RANK`; `WEIGHT` and `TOP` take a number after them. */
export const KEYWORDS = Object.freeze(['AND', 'OR', 'NOT', 'RANK', 'WITH', 'WEIGHT', 'TOP', 'OPROX', 'UPROX']);

/**
 * Whether `value` is a keyword as written: EXACTLY one of KEYWORDS, all capitals (`and`, `Not` and `AND-gate` are terms). The parser also
 * requires the token to be a whole bare run, unquoted, unescaped and not field-scoped; this is the spelling test alone.
 */
export function isKeyword(value) {
  return KEYWORDS.includes(String(value));
}

/** Whether `value` spells a reserved keyword, which a term has to be quoted to carry. The same test as isKeyword (kept for its callers). */
export function isOperatorWord(value) {
  return isKeyword(value);
}

/**
 * The query text that finds `value` as ONE term, escaped and quoted as much as (and no more than) the grammar needs. Quoting is exact for a
 * VALUE field (`field:"a b"` is that whole value); with no field, or on a word field, a quoted value is a phrase of its words, which is what an
 * indexed word (no spaces) never needs. A star is always written `*`: bare, it would be a wildcard, and an encoded term stays literal (a tumbler's
 * alphabet holds `*`).
 */
export function encode(value) {
  value = String(value);
  let escaped = '';
  let needsQuotes = value.length === 0;   // the empty term has no bare spelling at all
  for (let i = 0; i < value.length; ++i) {
    const c = value[i];
    if (c === ESCAPE) escaped += ESCAPE + ESCAPE;
    else if (c === '"') escaped += ESCAPE + '"';
    else if (isControl(c)) escaped += ESCAPE + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0');
    else if (c === '*') escaped += ESCAPE + 'u002a';   // a bare star is a WILDCARD (docs/QUERY_LANGUAGE.md); escaped, it is the character itself
    else if (c === '?') escaped += ESCAPE + 'u003f';   // so is a bare question mark (2026-10-23), unless it ends the word
    else {
      escaped += c;
      // Quoting (rather than escaping) carries these: they stay legible as themselves inside quotes.
      if (isWhiteSpace(c) || c === '(' || c === ')' || c === ':') needsQuotes = true;
    }
  }
  if (isOperatorWord(value)) needsQuotes = true;
  return needsQuotes ? `"${escaped}"` : escaped;
}

/**
 * `value` as a QUOTED string, always: a backslash, a quote and a control character escaped, everything else as itself — what a quoted field path
 * (`"Murder Weapons":gun`, docs/QUERY_LANGUAGE.md §1) is written with, since a bare spelling could never carry it.
 */
export function quote(value) {
  value = String(value);
  let escaped = '';
  for (let i = 0; i < value.length; ++i) {
    const c = value[i];
    if (c === ESCAPE) escaped += ESCAPE + ESCAPE;
    else if (c === '"') escaped += ESCAPE + '"';
    else if (isControl(c)) escaped += ESCAPE + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0');
    else escaped += c;
  }
  return `"${escaped}"`;
}

/** The model's QueryContext.QueryForTerm: the query text that finds `term` as itself. */
export const queryForTerm = encode;

/**
 * Reads the escape sequence at `source[index]` (a backslash). On success appends the decoded character to `out.value` and returns
 * `{ index: <past the sequence> }`; on failure returns `{ error, position }` and leaves everything as it was.
 * @param {string} source
 * @param {number} index
 * @param {{ value: string }} out
 */
export function readEscape(source, index, out) {
  if (index >= source.length || source[index] !== ESCAPE) return { error: 'expected an escape sequence', position: index };
  if (index + 1 >= source.length) return { error: "a trailing '\\' escapes nothing (use \\\\ for a backslash)", position: index };
  const lead = source[index + 1];
  if (lead === ESCAPE || lead === '"') {
    out.value += lead;
    return { index: index + 2 };
  }
  if (lead !== 'u' && lead !== 'U') {
    return { error: `'\\${lead}' is not an escape sequence (only \\\\, \\" and \\uXXXX are)`, position: index + 1 };
  }
  if (index + 2 + UNICODE_ESCAPE_DIGITS > source.length) return { error: 'a \\u escape needs four hex digits', position: index + 2 };
  let code = 0;
  for (let digit = 0; digit < UNICODE_ESCAPE_DIGITS; ++digit) {
    const position = index + 2 + digit;
    const nibble = hexValue(source[position]);
    if (nibble < 0) return { error: `'${source[position]}' is not a hex digit in a \\u escape`, position };
    code = (code << 4) | nibble;
  }
  // One UTF-16 CODE UNIT, deliberately: a surrogate pair is two escapes, so any string can be written.
  out.value += String.fromCharCode(code);
  return { index: index + 2 + UNICODE_ESCAPE_DIGITS };
}

/**
 * Decodes one whole encoded term (what encode produced) back to its value: `{ ok: true, value }` or `{ ok: false, error, position }`.
 * Strict in both directions: an unescaped quote in a bare term, or text after a closing quote, is not something encode produces.
 */
export function tryDecode(encoded) {
  encoded = String(encoded);
  const quoted = encoded.length > 0 && encoded[0] === '"';
  let index = quoted ? 1 : 0;
  let closed = false;
  const out = { value: '' };
  while (index < encoded.length) {
    const c = encoded[index];
    if (c === ESCAPE) {
      const r = readEscape(encoded, index, out);
      if (r.error) return { ok: false, error: r.error, position: r.position };
      index = r.index;
      continue;
    }
    if (c === '"') {
      if (!quoted) return { ok: false, error: 'a double quote in a bare term must be escaped', position: index };
      ++index;
      closed = true;
      break;
    }
    out.value += c;
    ++index;
  }
  if (quoted && !closed) return { ok: false, error: 'unterminated quoted string', position: 0 };
  if (index < encoded.length) return { ok: false, error: 'unexpected text after the closing quote', position: index };
  return { ok: true, value: out.value };
}

function hexValue(c) {
  if (c >= '0' && c <= '9') return c.charCodeAt(0) - 48;
  if (c >= 'a' && c <= 'f') return c.charCodeAt(0) - 87;
  if (c >= 'A' && c <= 'F') return c.charCodeAt(0) - 55;
  return -1;
}

/**
 * The non-editable prefix a scoped search shows before its query line (QueryContext.BuildPrefixText): `type:Markdown in:Headings.2 │ `,
 * or '' for an unscoped search.
 * @param {{ schemaType?: string|null, field?: string|null, fieldScope?: string|null } | null} scope
 */
export function buildPrefixText(scope) {
  if (!scope) return '';
  const field = scope.fieldScope ?? scope.field ?? null;
  const type = scope.schemaType ? `type:${scope.schemaType} ` : '';
  const inField = field ? `in:${field} ` : '';
  const prefix = type + inField;
  return prefix.length === 0 ? '' : prefix + '│ ';
}
