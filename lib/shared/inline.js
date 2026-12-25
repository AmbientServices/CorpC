// Safe HTML for a piece's stored text and spans: the reading view's renderer. A store keeps a piece's plain text with its link and style
// spans beside it (FsEntry.Text / Links / Styles); spansToHtml renders them as ESCAPED HTML: only whitelisted elements are emitted, only a
// colour survives from a style, and no URL is emitted unless its scheme is on the allowlist.
// No Node imports: this module runs unchanged in the browser.

import { readTarget, isQuiet, isPopupAnchor, describeLink, LINK_KIND } from './links.js';

/** What an image becomes in a piece's text: U+1F5BC FRAME WITH PICTURE (MarkdownSplitter.ImageGlyph), no variation selector. */
export const IMAGE_GLYPH = '\u{1F5BC}';

/** Style flags, as DocumentStyleFlags. */
export const STYLE = Object.freeze({ BOLD: 1, ITALIC: 2, UNDERLINE: 4, STRIKE: 8, SUP: 16, SUB: 32, MARK: 64 });

/** The achromatic three the model recognises but does not honour: indistinguishable from one background or the other. */
export const ACHROMATIC = new Set(['black', 'white', 'grey']);

// ---- Safe HTML ----------------------------------------------------------------------------------------------------------------

/** Escapes text for HTML element content and attribute values. */
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
}

const STYLE_TAGS = [[STYLE.BOLD, 'strong'], [STYLE.ITALIC, 'em'], [STYLE.UNDERLINE, 'u'], [STYLE.STRIKE, 's'], [STYLE.SUP, 'sup'], [STYLE.SUB, 'sub'], [STYLE.MARK, 'mark']];
const SAFE_URL = /^(https?:|mailto:)/i;
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|bmp|webp|svg|ico|avif)$/i;

// A corpus-relative file target resolved against the document's directory, or null when it would leave the corpus or is not a path.
function resolveCorpusPath(target, docDir) {
  let value = target.replace(/\\/g, '/');
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  const hash = value.search(/[?#]/);
  if (hash >= 0) value = value.slice(0, hash);
  const segments = [];
  const base = value.startsWith('/') ? [] : (docDir ? docDir.split('/').filter(Boolean) : []);
  for (const part of [...base, ...value.split('/')]) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (segments.length === 0) return null; segments.pop(); continue; }
    segments.push(part);
  }
  return segments.length ? segments.map(encodeURIComponent).join('/') : null;
}

function linkOpenTag(link, opts) {
  const target = readTarget(link.target);
  const classes = ['cf-link', 'cf-link-' + target.kind];
  if (isQuiet(target)) classes.push('cf-quiet');
  if (isPopupAnchor(target)) classes.push('cf-popup-link');
  let href = '';
  if (target.kind === LINK_KIND.URL && SAFE_URL.test(target.value)) href = target.value;
  else if (target.kind === LINK_KIND.ANCHOR) href = '#' + target.value;
  else if (target.kind === LINK_KIND.FILE) {
    const path = resolveCorpusPath(target.value, opts.docDir);
    if (path) href = (opts.corpusUrl ?? '') + path;
  }
  const attrs = [`class="${classes.join(' ')}"`, `data-kind="${target.kind}"`, `data-target="${escapeHtml(link.target)}"`];
  if (target.value) attrs.push(`data-value="${escapeHtml(target.value)}"`);
  if (link.label) attrs.push(`data-label="${escapeHtml(link.label)}"`);
  attrs.push(`title="${escapeHtml(describeLink(link))}"`);
  if (href) attrs.push(`href="${escapeHtml(href)}"`);
  if (href && target.kind === LINK_KIND.URL) attrs.push('rel="noopener noreferrer nofollow"', 'target="_blank"');
  return `<a ${attrs.join(' ')}>`;
}

function imageTag(link, opts) {
  const target = readTarget(link.target);
  const path = target.kind === LINK_KIND.FILE ? resolveCorpusPath(target.value, opts.docDir) : null;
  const alt = escapeHtml(link.label || '');
  // The target as written rides along (escaped): a reader that resolves pictures its own way (the reading view: src/web/core/assets.js) needs it.
  const written = `data-target="${escapeHtml(link.target)}"`;
  if (path && IMAGE_EXTENSION.test(path)) {
    return `<img class="cf-img" src="${escapeHtml((opts.corpusUrl ?? '') + path)}" alt="${alt}" title="${escapeHtml(describeLink(link))}" ${written} loading="lazy">`;
  }
  if (target.kind === LINK_KIND.URL && /^https?:/i.test(target.value)) {
    return `<img class="cf-img" src="${escapeHtml(target.value)}" alt="${alt}" ${written} loading="lazy" referrerpolicy="no-referrer">`;
  }
  return `<span class="cf-img-missing" title="${escapeHtml(describeLink(link))}" data-alt="${alt}" ${written}>${IMAGE_GLYPH}</span>`;
}

function styleOpen(span) {
  if (span.flags) return STYLE_TAGS.filter(([flag]) => span.flags & flag).map(([, tag]) => `<${tag}>`).join('');
  const color = span.color;
  const cls = `cf-color cf-c-${color.name}`;
  // The achromatic three are recognised but not honoured (the model's readability rule): classed, never forced.
  return color.css && !ACHROMATIC.has(color.name) ? `<span class="${cls}" style="color:${color.css}">` : `<span class="${cls}">`;
}

function styleClose(span) {
  if (span.flags) return STYLE_TAGS.filter(([flag]) => span.flags & flag).reverse().map(([, tag]) => `</${tag}>`).join('');
  return '</span>';
}

/**
 * HTML for a run of cleaned text and its spans. Links nest properly (the markup they come from cannot cross); styles may overlap,
 * so each text segment is wrapped in the styles covering it, which keeps the output a tree. Everything is escaped.
 */
export function spansToHtml(text, links, styles, opts = {}) {
  const cuts = new Set([0, text.length]);
  for (const s of links) { cuts.add(s.start); cuts.add(s.start + s.length); }
  for (const s of styles) { cuts.add(s.start); cuts.add(s.start + s.length); }
  const points = [...cuts].filter((p) => p >= 0 && p <= text.length).sort((a, b) => a - b);
  const linkStack = [];
  let html = '';
  for (let i = 0; i < points.length - 1; ++i) {
    const from = points[i], to = points[i + 1];
    while (linkStack.length && linkStack[linkStack.length - 1].start + linkStack[linkStack.length - 1].length <= from) {
      linkStack.pop();
      html += '</a>';
    }
    let image = null;
    for (const link of links) {
      if (link.start !== from || link.length <= 0) continue;
      if (link.kind === 'image') { image = link; continue; }
      if (linkStack.includes(link)) continue;
      linkStack.push(link);
      html += linkOpenTag(link, opts);
    }
    const covering = styles.filter((s) => s.start <= from && s.start + s.length >= to);
    const inner = image && image.start === from && image.start + image.length === to ? imageTag(image, opts) : escapeHtml(text.slice(from, to));
    html += covering.map(styleOpen).join('') + inner + covering.slice().reverse().map(styleClose).join('');
  }
  while (linkStack.length) { linkStack.pop(); html += '</a>'; }
  return html;
}
