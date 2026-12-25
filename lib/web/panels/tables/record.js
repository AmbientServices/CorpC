// The overlays the Tables panel opens: the RECORD panel (Common §9.1, the model's RecordView — «A CORPUS ROW IS AN ENTRY, and an entry has
// a view of its own») and the REPORT box (Common §9.3, Dialogs.ShowReport) the columns report is shown in. Both are modal layers over the
// panel: ESC or Back closes the top one, and focus returns to the element that opened it. The record panel is a context of its own (an
// entry of the browser's history, `record=<id>`: its `onDismiss` unwinds that entry); the report is not.
// Everything drawn from the corpus is TEXT (textContent), never markup.

import * as core from '../../core/index.js';

const LABEL = 10;   // «label padded to 10 characters then ": "»

/** `3.6 MB` — B / KB / MB / GB / TB in 1024 steps; bytes whole, otherwise one decimal (the model's size format). */
export function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0, u = 0;
  while (n >= 1024 && u < units.length - 1) { n /= 1024; ++u; }
  return u === 0 ? `${Math.round(n)} B` : `${n.toFixed(1)} ${units[u]}`;
}

function formatModified(iso) {
  const when = new Date(iso);
  if (!iso || Number.isNaN(when.getTime())) return '';
  return when.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

// The fence bag, flattened with dot paths; an array is one line per element (Common §9.1 "Fields").
function flattenInto(out, prefix, value, depth = 0) {
  if (depth > 16) { out.push([prefix, JSON.stringify(value)]); return; }
  if (Array.isArray(value)) { for (const v of value.slice(0, 500)) flattenInto(out, prefix, v, depth + 1); return; }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value).slice(0, 500)) flattenInto(out, prefix ? `${prefix}.${k}` : k, v, depth + 1);
    return;
  }
  out.push([prefix, String(value)]);
}

/**
 * The record panel's lines for a session entry, with its FILE's entry (`file`; the entry itself for a file) and the breadcrumb filled in
 * once `section` resolves.
 */
export function recordLines(entry, file, section) {
  const E = core.entries;
  const pad = (label) => label.padEnd(LABEL, ' ') + ': ';
  const lines = [];
  const fields = [];
  if (E.isFile(entry)) {
    const name = E.fileNameOf(entry);
    lines.push(pad('Path') + E.pathOf(entry));
    lines.push(pad('Type') + (entry.schemaType ?? ''));
    lines.push(pad('Name') + name);
    lines.push(pad('Extension') + (entry.extension ?? ''));
    lines.push(pad('Folder') + 'no');
    lines.push(pad('Size') + formatSize(entry.size));
    lines.push(pad('Modified') + formatModified(entry.lastModifiedUtc));
    lines.push(pad('Level') + 'whole document (press t for its contents)');
    const carried = E.sectionIdOf(entry);
    lines.push(pad('Record') + `#${entry.id}${carried !== null ? `  (carries section #${carried})` : ''}`);
    const title = E.titleOf(entry);
    if (title) lines.push('', 'Preview:', title);
    lines.push('', 'Fields:');
    flattenInto(fields, '', entry.json ?? {});
    if (fields.length === 0) lines.push('  (none)');
    for (const [k, v] of fields) lines.push(`  ${k} = ${v}`);
    return lines;
  }
  lines.push(pad('Path') + E.displayPath(file, entry));
  lines.push(pad('Type') + (entry.schemaType ?? file?.schemaType ?? ''));
  lines.push(pad('Name') + E.leafPath(entry));
  lines.push(pad('Extension') + '');
  lines.push(pad('Folder') + 'no');
  lines.push(pad('Size') + formatSize(entry.size ?? new TextEncoder().encode(entry.text ?? '').length));
  lines.push(pad('Modified') + formatModified(entry.lastModifiedUtc ?? file?.lastModifiedUtc));
  if (section === undefined) lines.push(pad('Section') + '(resolving…)');
  else if (section) lines.push(pad('Section') + section);
  lines.push(pad('Level') + (E.isHeading(entry) ? `heading ${entry.level}` : 'body text'));
  const s = E.sectionIdOf(entry);
  lines.push(pad('Record') + `#${entry.id}  (section ${s !== null ? `#${s}` : 'none'}${entry.pre ? ', preformatted' : ''})`);
  const text = E.plainText(entry);
  if (text) lines.push('', 'Preview:', ...text.split('\n'));
  lines.push('', 'Fields:');
  if (entry.reference !== null && entry.reference !== undefined) fields.push(['ref', String(entry.reference)]);
  if (entry.toc !== null && entry.toc !== undefined) fields.push(['toc', String(entry.toc)]);
  // `hidden = true` only when the piece SAYS hidden (Entry.hiddenExplicit); a popup body is hidden by implication, and `popup = true` says so.
  if (entry.hiddenExplicit ?? (entry.hidden && !entry.popup)) fields.push(['hidden', 'true']);
  if (entry.popup) fields.push(['popup', 'true']);
  // The bag may repeat what the lines above already said (the store keeps ref/toc/hidden/popup in it too): said once.
  const said = new Set(fields.map(([k]) => k));
  const bag = [];
  flattenInto(bag, '', entry.json ?? {});
  for (const [k, v] of bag) if (!said.has(k)) fields.push([k, v]);
  if (fields.length === 0) lines.push('  (none)');
  for (const [k, v] of fields) lines.push(`  ${k} = ${v}`);
  return lines;
}

/**
 * A modal layer inside `host`: title, a scrollable monospace pager, and buttons. `onKey` sees keys first; ESC closes — through `onDismiss`
 * when given (the reader closing it: a step of history), else at once.
 * @returns {{ element, pager, close(), dismiss(), onKey(e) }}
 */
export function openLayer(host, { title, wrap = true, className = '', buttons = [], onClose = () => {}, onKey = () => false, onDismiss = null }) {
  const d = host.ownerDocument;
  const opener = d.activeElement;
  const backdrop = d.createElement('div');
  backdrop.className = 'tables-layer';
  const box = d.createElement('div');
  box.className = `tables-dialog cf-overlay ${className}`;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const head = d.createElement('div');
  head.className = 'tables-dialog-title';
  head.textContent = title;
  box.setAttribute('aria-label', title);
  const pager = d.createElement('pre');
  pager.className = 'tables-pager cf-mono';
  pager.tabIndex = 0;
  pager.classList.toggle('is-wrapped', wrap);
  const foot = d.createElement('div');
  foot.className = 'tables-dialog-buttons';
  const layer = {
    element: box, pager, head,
    closed: false,
    close() {
      if (layer.closed) return;
      layer.closed = true;
      backdrop.remove();
      onClose();
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    },
    dismiss() { if (onDismiss) onDismiss(layer); else layer.close(); },
    onKey(e) {
      if (onKey(e)) return true;
      if (e.key === 'Escape' || (e.key === 'Backspace' && !e.altKey && !e.ctrlKey)) { layer.dismiss(); return true; }
      // The pager is the dialog's scroll target: every key the buttons ignore reaches it (Dialogs.ShowReport).
      const step = { ArrowDown: 20, ArrowUp: -20, PageDown: pager.clientHeight - 20, PageUp: -(pager.clientHeight - 20) }[e.key];
      if (step !== undefined && !e.altKey) { pager.scrollTop += step; return true; }
      if (e.key === 'Home' && !e.altKey) { pager.scrollTop = 0; return true; }
      if (e.key === 'End' && !e.altKey) { pager.scrollTop = pager.scrollHeight; return true; }
      if (e.key === 'Tab') {
        // Focus stays inside the layer: cycle its buttons and the pager.
        const stops = [pager, ...foot.querySelectorAll('button')];
        const at = stops.indexOf(d.activeElement);
        stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
        return true;
      }
      return false;
    },
  };
  for (const b of buttons) {
    const button = d.createElement('button');
    button.type = 'button';
    button.className = 'tables-button';
    button.textContent = b.label;
    if (b.title) button.title = b.title;
    button.addEventListener('click', () => b.action(layer));
    foot.append(button);
    if (b.focus) layer.focusButton = button;
  }
  box.append(head, pager, foot);
  backdrop.append(box);
  host.append(backdrop);
  (layer.focusButton ?? pager).focus({ preventScroll: true });
  return layer;
}
