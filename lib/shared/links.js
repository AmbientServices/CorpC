// Link target classification and the fdb metadata keys: a port of Data/PieceLinks.cs (Read, IsQuiet, IsPopupAnchor, Describe)
// and Data/DocumentMetadata.cs (the keys, Anchor, the contents label, the "only an explicit truth counts" rule).
// Classification never consults the index: it says what KIND of destination a target names, never whether it exists.
// No Node imports: this module runs unchanged in the browser.

import { netTrim, isWhiteSpace } from './tokenizer.js';

/** What a link's target names (LinkTargetKind), as the strings the index and the HTML carry. */
export const LINK_KIND = Object.freeze({
  UNKNOWN: 'unknown',        // nothing usable
  ANCHOR: 'anchor',          // #slug — a piece by its Anchor
  CROSS_SET: 'cross-set',    // fdb-set:NAME#anchor or fdb-set:NAME?query — another document set, named, not resolved
  NATIVE_QUERY: 'native-query', // fdb-query-native:… — the source system's syntax, stored, never run
  PROGRAM: 'program',        // fdb-program:/fdb-command: — named, never launched
  QUERY: 'query',            // fdb-query:… — an end note: a query this index CAN run
  FILE: 'file',              // a path beside the document (a picture, most often)
  URL: 'url',                // anything with a scheme, mailto: included
});

export const CROSS_SET_SCHEME = 'fdb-set:';
export const NATIVE_QUERY_SCHEME = 'fdb-query-native:';
export const PROGRAM_SCHEME = 'fdb-program:';
export const COMMAND_SCHEME = 'fdb-command:';
export const QUERY_SCHEME = 'fdb-query:';

/** The fdb fence keys the reader interprets (DocumentMetadata). */
export const HIDDEN_KEY = 'hidden';
export const REFERENCE_KEY = 'ref';
export const POPUP_KEY = 'popup';
export const CONTENTS_LABEL_KEY = 'toc';
/** The front-matter key naming the document set a document came from — an end note's search scope (as the C# explorer's `DocumentMetadata.SetKey`). */
export const SET_KEY = 'datastore';
/** What a popup body's generated reference starts with: a hint for drawing, not the authority (the destination's `popup` is). */
export const POPUP_ANCHOR_PREFIX = 'popup-';
export const MAX_ANCHOR_CHARS = 256;
export const MAX_CONTENTS_LABEL_CHARS = 256;

function startsWithIgnoreCase(value, prefix) {
  return value.length >= prefix.length && value.slice(0, prefix.length).toLowerCase() === prefix;
}

function isAsciiLetter(c) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isAsciiLetterOrDigit(c) { return isAsciiLetter(c) || (c >= 48 && c <= 57); }

function isScheme(candidate) {
  if (candidate.length === 0 || !isAsciiLetter(candidate.charCodeAt(0))) return false;
  for (let i = 0; i < candidate.length; ++i) {
    const c = candidate.charCodeAt(i);
    if (!isAsciiLetterOrDigit(c) && c !== 43 && c !== 45 && c !== 46) return false;
  }
  return true;
}

// .NET Trim / IsNullOrWhiteSpace, with the .NET whitespace set.
function trimTarget(s) { return netTrim(s); }

/**
 * PieceLinks.Read: what kind of destination a target names, and the part that names it. Checked in the model's order —
 * fdb-query-native: BEFORE fdb-query: (it starts with it and must never be run), both before the generic scheme test, which would
 * otherwise call a query a URL.
 * @param {string|null|undefined} target
 * @returns {{kind: string, value: string}}
 */
export function readTarget(target) {
  if (target == null || trimTarget(target) === '') return { kind: LINK_KIND.UNKNOWN, value: '' };
  const value = trimTarget(target);
  if (startsWithIgnoreCase(value, CROSS_SET_SCHEME)) return { kind: LINK_KIND.CROSS_SET, value };
  if (startsWithIgnoreCase(value, NATIVE_QUERY_SCHEME)) {
    const native = trimTarget(value.slice(NATIVE_QUERY_SCHEME.length));
    return native.length === 0 ? { kind: LINK_KIND.UNKNOWN, value: '' } : { kind: LINK_KIND.NATIVE_QUERY, value: native };
  }
  if (startsWithIgnoreCase(value, QUERY_SCHEME)) {
    const query = trimTarget(value.slice(QUERY_SCHEME.length));
    return query.length === 0 ? { kind: LINK_KIND.UNKNOWN, value: '' } : { kind: LINK_KIND.QUERY, value: query };
  }
  if (startsWithIgnoreCase(value, PROGRAM_SCHEME) || startsWithIgnoreCase(value, COMMAND_SCHEME)) return { kind: LINK_KIND.PROGRAM, value };
  if (value[0] === '#') {
    const anchor = trimTarget(value.slice(1));
    return anchor.length === 0 ? { kind: LINK_KIND.UNKNOWN, value: '' } : { kind: LINK_KIND.ANCHOR, value: anchor };
  }
  // A scheme separates "hand this to the system" from "a file beside the document"; a Windows drive letter (colon at 1) is not one.
  const colon = value.indexOf(':');
  if (colon > 1 && isScheme(value.slice(0, colon))) return { kind: LINK_KIND.URL, value };
  return { kind: LINK_KIND.FILE, value };
}

/** PieceLinks.IsPopupAnchor: an anchor whose generated name says it is a popup's body. */
export function isPopupAnchor(target) {
  return target.kind === LINK_KIND.ANCHOR && target.value.startsWith(POPUP_ANCHOR_PREFIX);
}

/**
 * PieceLinks.IsQuiet: a link this reader can only NAME the destination of — drawn as the prose it hangs on, still described on
 * hover, still reached by Tab, still answered by a click.
 */
export function isQuiet(target) {
  return target.kind === LINK_KIND.NATIVE_QUERY || target.kind === LINK_KIND.CROSS_SET || target.kind === LINK_KIND.PROGRAM || target.kind === LINK_KIND.UNKNOWN;
}

/**
 * PieceLinks.Describe: one line saying what a span points at, for a person (a tooltip).
 * @param {{kind: 'link'|'image', target: string, label?: string}} link
 */
export function describeLink(link) {
  const label = link.label ?? '';
  if (link.kind === 'image') {
    if (label.length > 0) return label;
    const t = link.target ?? '';
    const file = t.length === 0 ? '' : t.slice(Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\')) + 1);
    return file.length > 0 ? file : 'a picture, unnamed';
  }
  const target = readTarget(link.target);
  if (isPopupAnchor(target)) return 'a note';
  if (target.kind === LINK_KIND.QUERY) return label.length > 0 ? label : 'search: ' + target.value;
  switch (target.kind) {
    case LINK_KIND.ANCHOR: return '→ ' + target.value;
    case LINK_KIND.CROSS_SET: return '→ ' + target.value.slice(CROSS_SET_SCHEME.length) + '  (another set)';
    case LINK_KIND.NATIVE_QUERY: return 'search (source syntax, not runnable here): ' + target.value;
    case LINK_KIND.PROGRAM: return 'runs a program — not launched: ' + target.value;
    case LINK_KIND.UNKNOWN: return 'a link to nowhere';
    default: return '→ ' + target.value;
  }
}

/**
 * DocumentMetadata.Anchor — THE SLUG RULE, a PIN shared with the converter: lower-case; every run of characters that is not an
 * ASCII letter or digit becomes ONE hyphen, and only between two kept characters (none at either end); at most 256 chars.
 * `DOLOR 1:1` -> `dolor-1-1`, `A&B 17` -> `a-b-17`. Null when nothing is sluggable.
 * @param {string|null|undefined} reference
 * @returns {string|null}
 */
export function anchorOf(reference) {
  if (reference == null || trimTarget(reference) === '') return null;
  let slug = '';
  let pendingHyphen = false;
  for (let i = 0; i < reference.length; ++i) {
    if (slug.length >= MAX_ANCHOR_CHARS) break;
    const c = reference.charCodeAt(i);
    if (isAsciiLetterOrDigit(c)) {
      if (pendingHyphen && slug.length > 0) slug += '-';
      pendingHyphen = false;
      slug += reference[i].toLowerCase();
      continue;
    }
    pendingHyphen = true;
  }
  return slug.length === 0 ? null : slug;
}

/** DocumentMetadata.Flatten: a label as one single-spaced line of at most 256 chars, or null. */
export function flattenLabel(value) {
  if (value == null) return null;
  let flat = '';
  let pendingSpace = false;
  for (const ch of value) {
    if (ch.length === 1 && isWhiteSpace(ch.charCodeAt(0))) { pendingSpace = flat.length > 0; continue; }
    if (flat.length >= MAX_CONTENTS_LABEL_CHARS) break;
    if (pendingSpace) flat += ' ';
    pendingSpace = false;
    flat += ch;
  }
  return flat.length === 0 ? null : flat;
}

/**
 * Reads a flattened fence bag (an array of [path, value] pairs in source order, repeats kept) into what the reader interprets:
 * hidden (hidden OR popup explicitly "true", case-insensitive — nothing else counts), popup, ref (the FIRST `ref`, key matched
 * case-insensitively as the sync does), toc (the FIRST exact `toc`, flattened to one line), and the bag as path -> values.
 * @param {Array<[string, string]>|null} pairs
 */
export function readMetadata(pairs) {
  const bag = new Map();
  let hidden = false, popup = false, ref = null, toc = null, tocSeen = false;
  for (const [key, value] of pairs ?? []) {
    if (!bag.has(key)) bag.set(key, []);
    bag.get(key).push(value);
    if (ref === null && key.toLowerCase() === REFERENCE_KEY) ref = value;
    if (key === HIDDEN_KEY && value.toLowerCase() === 'true') hidden = true;
    if (key === POPUP_KEY && value.toLowerCase() === 'true') popup = true;
    if (key === CONTENTS_LABEL_KEY && !tocSeen) { tocSeen = true; toc = flattenLabel(value); }
  }
  return { hidden: hidden || popup, popup, ref, anchor: anchorOf(ref), toc, bag };
}
