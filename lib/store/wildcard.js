// THE WILDCARD READ of a store (ports of AtomicFileDatabase/AtomicFileDatabase/WildcardTermIndex.cs, WildcardLookup.cs and
// IndexTermLimits.TryGetTruncatedLead; DESIGN.TextSearch.md "The wildcard index" → "As built (2026-10-21)"): which stored terms a pattern reads,
// and how each is judged.
//
// THE FAMILY is kind `w` (RootKind.Wildcard), one per type, written only by a store whose manifest says `textIndexes.wildcard` and that was stamped
// at format 1 or later (`hasWildcardIndex`). A ROTATION KEY is `portion + SOH + suffix + DEL + prefix`, one per split of a term's value into a
// non-empty suffix and a prefix (the whole value, with an empty prefix, first), never splitting a surrogate pair; its value is the set {0} — the
// family records which rotations exist, not which records hold them, so a matching term's postings are read from the index family `x`. Its keys
// are NOT posting segments (no NUL, no bucket), so its leaf pages always carry their keys whole (the frame's family bit set); the `.dix` codec reads them.
//
// THE READ (WildcardLookup.LowerAsync) is whichever has the longest known prefix: the rotations ending in the pattern's anchored end and starting
// with its anchored start (`end + DEL + start`, when the end is non-empty and the store has the family), the index's own terms starting with the
// anchored start (`run*`; with no anchored start that is the property's whole term range — the read without the family), or the rotations starting
// with the longest inner piece, keeping each term only at the rotation of the piece's FIRST occurrence. A rotation read also reads the TRUNCATED
// terms' rotations at their markers (`~`), which no piece of a pattern finds. Every term read is judged against the whole pattern before its
// postings are read: a match, a POSSIBLE match (a term stored truncated whose kept text the pattern could extend: the caller checks the record),
// or nothing. Patterns are in STORED form here (WildcardPattern.stored()).
// No Node imports: this module runs unchanged in the browser.

/** WildcardTermIndex.RotationSeparator: DEL, which no stored value can hold (StripForS3 removes it). */
export const ROTATION_SEPARATOR = '\u007f';
/** RecordIndexProjector.TermSeparator. */
const TERM_SEPARATOR = '\u0001';
/** IndexTermLimits' truncation marker and hash width. */
const TRUNCATION_MARKER = '~';
const HASH_HEX_DIGITS = 12;

/** How a term is judged against a pattern (TermJudgment). */
export const MATCH = 'match';
export const POSSIBLE = 'possible';

/**
 * WildcardTermIndex.RotationKeys: every rotation of a stored term key (`portion + SOH + value`), the whole value first.
 * @param {string} termKey
 * @returns {Generator<string>}
 */
export function* rotationKeys(termKey) {
  const separator = termKey.indexOf(TERM_SEPARATOR);
  if (separator < 0) return;
  const head = termKey.slice(0, separator + 1);
  const value = termKey.slice(separator + 1);
  for (let i = 0; i < value.length; ++i) {
    // The middle of a surrogate pair is not a character boundary.
    if (i > 0 && isLow(value.charCodeAt(i)) && isHigh(value.charCodeAt(i - 1))) continue;
    yield head + value.slice(i) + ROTATION_SEPARATOR + value.slice(0, i);
  }
}

const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

/**
 * WildcardTermIndex.TryUnrotate: the term key a rotation rotates, and where its suffix began in the value (the prefix's length); null when the key
 * is not a rotation.
 * @param {string} rotationKey
 * @returns {{ termKey: string, suffixStart: number } | null}
 */
export function tryUnrotate(rotationKey) {
  const separator = rotationKey.indexOf(TERM_SEPARATOR);
  if (separator < 0) return null;
  const split = rotationKey.indexOf(ROTATION_SEPARATOR, separator + 1);
  if (split < 0) return null;
  const suffix = rotationKey.slice(separator + 1, split);
  const prefix = rotationKey.slice(split + 1);
  return { termKey: rotationKey.slice(0, separator + 1) + prefix + suffix, suffixStart: prefix.length };
}

/**
 * IndexTermLimits.TryGetTruncatedLead: the leading text a term key stored TRUNCATED kept (everything before `~` and twelve lowercase hex digits),
 * or null when it is not truncated. A value that happens to end that way reads as truncated too, which errs the safe way ("may match").
 * @param {string} termKey
 * @returns {string|null}
 */
export function truncatedLead(termKey) {
  const marker = termKey.length - HASH_HEX_DIGITS - 1;
  if (marker < 0 || termKey[marker] !== TRUNCATION_MARKER) return null;
  for (let i = marker + 1; i < termKey.length; ++i) {
    const c = termKey.charCodeAt(i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return null;
  }
  return termKey.slice(0, marker);
}

/**
 * WildcardLookup.Judge: how the stored-form pattern judges the stored term key of the property whose key prefix is `head` (portion + SOH).
 * @param {string} head
 * @param {import('../shared/wildcard.js').WildcardPattern} stored
 * @param {string} termKey
 * @returns {'match'|'possible'|null}
 */
export function judge(head, stored, termKey) {
  if (!termKey.startsWith(head)) return null;
  const lead = truncatedLead(termKey);
  if (lead !== null) return lead.length >= head.length && stored.couldMatchExtensionOf(lead.slice(head.length)) ? POSSIBLE : null;
  return stored.isMatch(termKey.slice(head.length)) ? MATCH : null;
}

/** The exclusive end of a property's key range: its portion with the separator's successor. */
export function propertyEnd(head) { return head.slice(0, -1) + String.fromCharCode(head.charCodeAt(head.length - 1) + 1); }

/**
 * Which read a pattern takes (the plan WildcardLookup.LowerAsync chooses), for a caller or a test that wants to see it:
 * `{ kind: 'terms', prefix }` | `{ kind: 'end', prefix }` | `{ kind: 'inner', prefix, inner }`.
 * @param {string} head
 * @param {import('../shared/wildcard.js').WildcardPattern} stored
 * @param {boolean} rotations  whether the store keeps the wildcard index
 */
export function planRead(head, stored, rotations) {
  const start = stored.start;
  const end = stored.end;
  const inner = stored.longestInner;
  const byEnd = rotations && end.length > 0 ? end.length + start.length + 1 : -1;
  const byInner = rotations && inner !== null ? inner.length : -1;
  const byStart = start.length;   // zero when the pattern starts with a star: then this is the whole property's range
  if (byStart >= byEnd && byStart >= byInner) return { kind: 'terms', prefix: head + start };
  if (byEnd >= byInner) return { kind: 'end', prefix: head + end + ROTATION_SEPARATOR + start };
  return { kind: 'inner', prefix: head + inner, inner };
}

/**
 * The stored terms a pattern reads, each judged, with its postings (WildcardLookup.LowerAsync). `index` is the reads it is made of:
 *   hasWildcardIndex                       whether the store keeps the `w` family
 *   termRanges(low, high, signal)          async [termKey, runs] of the index family in [low, high), ascending, each term's segments coalesced
 *   rotations(low, high, signal)           async rotation keys of the `w` family in [low, high), ascending (present ones only)
 *   termRuns(termKey, signal)              one term's postings, as runs
 * Every range is read from its prefix until the first key past it, since keys sharing a prefix are contiguous.
 * @param {object} index
 * @param {string} head  the property's portion and the term separator
 * @param {import('../shared/wildcard.js').WildcardPattern} stored  with at least one star and some literal text
 * @param {AbortSignal} [signal]
 * @returns {AsyncGenerator<{ judgment: 'match'|'possible', termKey: string, runs: number[][] }>}
 */
export async function* lowerTerms(index, head, stored, signal) {
  const plan = planRead(head, stored, !!index.hasWildcardIndex);
  const last = propertyEnd(head);
  if (plan.kind === 'terms') {
    // The index's own terms starting with the anchored start: truncated terms whose kept text starts so are in this range too.
    for await (const [termKey, runs] of index.termRanges(plan.prefix, last, signal)) {
      if (!termKey.startsWith(plan.prefix)) break;
      const judgment = judge(head, stored, termKey);
      if (judgment !== null) yield { judgment, termKey, runs };
    }
    return;
  }
  for await (const rotation of rotationsFrom(index, plan.prefix, last, signal)) {
    // An inner piece's rotations hold a term once per occurrence; keep the first.
    if (plan.kind === 'inner' && rotation.termKey.indexOf(plan.inner, head.length) - head.length !== rotation.suffixStart) continue;
    const judgment = judge(head, stored, rotation.termKey);
    if (judgment !== null) yield { judgment, termKey: rotation.termKey, runs: await index.termRuns(rotation.termKey, signal) };
  }
  // TRUNCATED TERMS are judged by their kept text, which a rotation range on the pattern's pieces cannot find; each has one rotation at its marker.
  for await (const rotation of rotationsFrom(index, head + TRUNCATION_MARKER, last, signal)) {
    const lead = truncatedLead(rotation.termKey);
    if (lead === null || rotation.suffixStart !== lead.length - head.length) continue;
    const judgment = judge(head, stored, rotation.termKey);
    if (judgment !== null) yield { judgment, termKey: rotation.termKey, runs: await index.termRuns(rotation.termKey, signal) };
  }
}

// Every stored rotation starting `prefix`, unrotated, ending at the first one past the prefix.
async function* rotationsFrom(index, prefix, last, signal) {
  for await (const key of index.rotations(prefix, last, signal)) {
    if (!key.startsWith(prefix)) break;
    const back = tryUnrotate(key);
    if (back !== null) yield back;
  }
}

/**
 * A union of many ascending inclusive-run lists in bounded working memory: lists are gathered and compacted (sorted and coalesced) whenever what is
 * pending outgrows twice what is held, so memory stays proportional to the result's runs, never to the sum of every matching term's.
 */
export class RunsAccumulator {
  constructor() { this.held = []; this.pending = []; this.pendingLength = 0; }
  add(runs) {
    if (!runs || runs.length === 0) return;
    this.pending.push(runs);
    this.pendingLength += runs.length;
    if (this.pendingLength > Math.max(65_536, 2 * this.held.length)) this.#compact();
  }
  #compact() {
    if (this.pending.length === 0) return;
    const all = this.held.slice();
    for (const runs of this.pending) for (const run of runs) all.push(run);   // a loop, not a spread: there may be tens of thousands of lists
    all.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [s, e] of all) {
      const tail = out[out.length - 1];
      if (tail && s <= tail[1] + 1) { if (e > tail[1]) tail[1] = e; } else out.push([s, e]);
    }
    this.held = out;
    this.pending = [];
    this.pendingLength = 0;
  }
  /** The union, ascending, coalesced. */
  result() { this.#compact(); return this.held; }
}
