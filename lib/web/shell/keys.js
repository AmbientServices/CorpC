// The key-routing table for a screen made of a TEXT FIELD over a LIST that work as one control (port of TypeAndPickKeys): letters are for
// the field, the arrows are for the list, and neither half has to be "the focused one" — no TAB between them.
//
//   LIST keys  go to the list whichever half has focus: ↑ ↓ PageUp PageDown, and with Ctrl the list's top and bottom (Ctrl+Home, Ctrl+End,
//              Ctrl+PageUp, Ctrl+PageDown). Plain Home/End are NOT the list's: a field has a caret and those move it.
//   FIELD keys go to the field whichever half has focus: ← → Home End Backspace Delete, Ctrl+← Ctrl+→, and every PRINTABLE character typed
//              with neither Alt nor Ctrl (nor ⌘). Typing while the list has focus GIVES the field focus, so the caret is where the
//              characters land; moving the list does not take focus from the field.
//   EVERYTHING ELSE belongs to neither: Tab, Enter, Escape, the function keys, and every other chord (Ctrl+S, Alt+1…) — those are the
//              panel's or the shell's, and a field that typed the letter would shadow them for the whole screen.
// Shift is ignored for the sets (Shift+↑ is still ↑; a capital letter is still typing).
//
// Use from a panel's onKey(e):  `return ctx.keys.route(e, { field: inputElement, list: { element: listElement, onKey: (e) => … } })`.
// route() returns true when it consumed the key (it has then called preventDefault), false when the key is neither half's or is already
// where it belongs (a caret key in the focused field is left to the browser, a list key inside the list to the list's own handler).

/** @typedef {{ key: string, ctrl?: boolean }} Shortcut */

/** @type {readonly Shortcut[]} */
export const LIST_KEYS = Object.freeze([
  { key: 'ArrowUp' }, { key: 'ArrowDown' }, { key: 'PageUp' }, { key: 'PageDown' },
  { key: 'Home', ctrl: true }, { key: 'End', ctrl: true }, { key: 'PageUp', ctrl: true }, { key: 'PageDown', ctrl: true },
]);

/** @type {readonly Shortcut[]} */
export const FIELD_KEYS = Object.freeze([
  { key: 'ArrowLeft' }, { key: 'ArrowRight' }, { key: 'Home' }, { key: 'End' },
  { key: 'ArrowLeft', ctrl: true }, { key: 'ArrowRight', ctrl: true },
  { key: 'Backspace' }, { key: 'Delete' },
]);

// ⌘ is Ctrl's job on a Mac keyboard, so it counts as the chord modifier too.
const chordOf = (e) => ({ alt: !!e.altKey, ctrl: !!(e.ctrlKey || e.metaKey) });
const inSet = (set, e) => {
  const { alt, ctrl } = chordOf(e);
  return !alt && set.some((s) => s.key === e.key && !!s.ctrl === ctrl);
};

/** Which half a key belongs to: 'list' | 'field' | null. Pure: works on anything shaped like a KeyboardEvent. */
export function classify(e) {
  if (!e || e.isComposing) return null;
  if (inSet(LIST_KEYS, e)) return 'list';
  if (inSet(FIELD_KEYS, e)) return 'field';
  const { alt, ctrl } = chordOf(e);
  // Typing: one printable character (space and above, not DEL) with no chord on it. Any OTHER chord is system-level, by design.
  if (!alt && !ctrl && typeof e.key === 'string' && [...e.key].length === 1 && e.key >= ' ' && e.key !== '\u007f') return 'field';
  return null;
}

/**
 * Delivers `e` to the half it belongs to, whichever holds focus.
 * @param {KeyboardEvent} e
 * @param {{ field: HTMLInputElement|HTMLTextAreaElement, list: { element?: Element, onKey: (e: KeyboardEvent) => boolean } }} halves
 * @returns {boolean} true when consumed (preventDefault has been called)
 */
export function route(e, { field, list }) {
  if (!field || !list) throw new Error('TypeAndPickKeys.route needs both halves');
  const owner = classify(e);
  if (owner === 'list') {
    const active = e.target ?? field.ownerDocument?.activeElement;
    // Inside the list its own handler already had the key; offering it again would move twice.
    if (list.element && active && typeof active.nodeType === 'number' && list.element.contains(active)) return false;
    if (list.onKey(e)) { e.preventDefault(); return true; }
    return false;
  }
  if (owner === 'field') {
    const doc = field.ownerDocument;
    if (doc?.activeElement === field) return false;   // the field's own caret handling is the browser's
    // The caret follows the typing: a character landing in a field the reader cannot see the caret in is one they will look for.
    field.focus();
    applyFieldKey(field, e);
    e.preventDefault();
    return true;
  }
  return false;
}

/** Performs a field key on an input as the browser would had it been focused (the event's default action went elsewhere). */
export function applyFieldKey(field, e) {
  const value = field.value ?? '';
  let start = field.selectionStart ?? value.length;
  let end = field.selectionEnd ?? value.length;
  const ctrl = !!(e.ctrlKey || e.metaKey);
  const edit = (text, from, to) => {
    field.setRangeText(text, from, to, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  switch (e.key) {
    case 'Backspace': if (start !== end) edit('', start, end); else if (start > 0) edit('', start - 1, start); return;
    case 'Delete': if (start !== end) edit('', start, end); else if (end < value.length) edit('', end, end + 1); return;
    case 'Home': field.setSelectionRange(0, 0); return;
    case 'End': field.setSelectionRange(value.length, value.length); return;
    case 'ArrowLeft': { const at = ctrl ? wordLeft(value, start) : Math.max(0, start - (start === end ? 1 : 0)); field.setSelectionRange(at, at); return; }
    case 'ArrowRight': { const at = ctrl ? wordRight(value, end) : Math.min(value.length, end + (start === end ? 1 : 0)); field.setSelectionRange(at, at); return; }
    default:
      if (classify(e) === 'field') edit(e.key, start, end);
  }
}

function wordLeft(s, i) {
  while (i > 0 && /\s/.test(s[i - 1])) --i;
  while (i > 0 && !/\s/.test(s[i - 1])) --i;
  return i;
}
function wordRight(s, i) {
  while (i < s.length && /\s/.test(s[i])) ++i;
  while (i < s.length && !/\s/.test(s[i])) ++i;
  return i;
}

/** The helper as one object, which is what `ctx.keys` is. */
export const TypeAndPickKeys = Object.freeze({ LIST_KEYS, FIELD_KEYS, classify, route, applyFieldKey });
