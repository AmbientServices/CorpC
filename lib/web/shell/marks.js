/**
 * <pitch>
 * A search's matches marked in text a panel has drawn: the reading view's query mode and the drill view's file pane (BEHAVIOR.Documents §3.10,
 * BEHAVIOR.Search §7; agreed 2026-10-31).
 * </pitch>
 * <pledge>
 * - `markElement(root, terms, { skip, max })`: every match of `terms` in the text nodes under `root` (`core.matchSpans`, the KWIC's matcher) wrapped
 *   in `<mark class="cf-kw" data-match="k">`, in text order; a match split by an inline element is several marks with one `data-match`; a match
 *   never runs across a block element; subtrees matching the `skip` selector, and marks already there, are not text. At most `max` matches.
 *   Returns the matches, each the array of its marks. Only text nodes are split and wrapped: no markup is parsed, so nothing here can turn text
 *   into HTML.
 * - `unmarkElement(root)`: undoes it (the text nodes are merged back).
 * </pledge>
 * <plan>
 * One walk of the text nodes joins them (a block boundary joined by a line break, so two cells never make one word), the joined text is matched
 * once, and the marks are made from the last match back, and inside one from its last node back: a split only ever shortens the node it splits,
 * so every earlier offset stays valid.
 * </plan>
 */

import { matchSpans } from '../core/kwic.js';

/** The deepest element a text node's block is looked for under (the drawn markup is a few levels deep). */
const MAX_BLOCK_DEPTH = 64;
/** Elements that end a run of text: a match never runs across one. */
const BLOCKS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'TD', 'TH', 'TR', 'TABLE', 'THEAD', 'TBODY', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR', 'HR', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'SECTION']);

/**
 * Marks every match of `terms` in the text under `root`.
 * @param {Element} root
 * @param {(string|object)[]} terms
 * @param {{ skip?: string, max?: number }} [options]  skip: a selector whose subtrees are not text; max: the most matches marked
 * @returns {HTMLElement[][]} the matches in text order, each the marks it is drawn as
 */
export function markElement(root, terms, { skip = '', max = 2048 } = {}) {
  if (!root || !terms || terms.length === 0 || max <= 0) return [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 0x1 | 0x4, {   // SHOW_ELEMENT | SHOW_TEXT
    acceptNode: (node) => {
      if (node.nodeType === 3) return 1;   // FILTER_ACCEPT
      // A skipped element and a mark already there are not text (FILTER_REJECT drops the subtree); any other element is walked through.
      if ((skip && node.matches(skip)) || (node.tagName === 'MARK' && node.classList.contains('cf-kw'))) return 2;
      return 3;   // FILTER_SKIP
    },
  });
  const nodes = [];
  let text = '';
  let lastBlock;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const block = blockOf(node, root);
    if (nodes.length > 0 && block !== lastBlock) text += '\n';
    lastBlock = block;
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  if (nodes.length === 0) return [];
  const spans = matchSpans(text, terms).slice(0, max);
  const groups = [];
  // From the last match back, and inside one from its last node back: a split only ever shortens the node it splits, so every earlier offset holds.
  let n = nodes.length - 1;
  for (let k = spans.length - 1; k >= 0; --k) {
    const [s, e] = spans[k];
    const marks = [];
    while (n > 0 && nodes[n].start >= e) --n;
    for (let i = n; i >= 0; --i) {
      const { node, start } = nodes[i];
      const end = start + node.data.length;
      if (end <= s) break;
      if (start >= e) continue;
      const a = Math.max(s, start) - start;
      const b = Math.min(e, end) - start;
      if (b <= a) continue;
      let part = node;
      if (a > 0) part = node.splitText(a);
      if (b - a < part.data.length) part.splitText(b - a);
      const mark = doc.createElement('mark');
      mark.className = 'cf-kw';
      mark.dataset.match = String(k);
      part.replaceWith(mark);
      mark.append(part);
      marks.unshift(mark);
    }
    groups.unshift(marks);
  }
  return groups.filter((g) => g.length > 0);
}

/** Removes the marks markElement made under `root`, the text merged back. */
export function unmarkElement(root) {
  if (!root) return;
  const marks = root.querySelectorAll('mark.cf-kw');
  if (marks.length === 0) return;
  for (const mark of marks) mark.replaceWith(...mark.childNodes);
  root.normalize();
}

// The nearest block element holding `node`, up to `root` (root itself when there is none between).
function blockOf(node, root) {
  let el = node.parentElement;
  for (let d = 0; el && el !== root && d < MAX_BLOCK_DEPTH; ++d, el = el.parentElement) if (BLOCKS.has(el.tagName)) return el;
  return root;
}

