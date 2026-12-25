/**
 * <pitch>
 * The keys page (F1, `?`, the top bar's `?` button): every keystroke the explorer answers, grouped by page, with the store's about lines under
 * them — the model's Help ▸ Keys and Help ▸ About as one page (BEHAVIOR.Common §9.3; agreed 2026-10-31).
 * </pitch>
 * <pledge>
 * `new KeysPage(doc, { about })`; `open()` shows it as a modal `<dialog>` (`showModal`) titled `Keys`, focus on its `Close` button; `close()` and
 * ESC close it and give the focus back to where it was; `isOpen`. Built from `KEY_TABLE` (keytable.js) and nothing else, every string as text
 * (`textContent`). It is never a history entry. `about()` is asked each time it opens, for the lines under the tables.
 * </pledge>
 */

import { KEY_TABLE } from './keytable.js';

export class KeysPage {
  /** @param {Document} doc @param {{ about?: () => string }} [options] */
  constructor(doc, { about = () => '' } = {}) {
    this.doc = doc;
    this.about = about;
    this.dialog = null;
    this.returnTo = null;
  }

  get isOpen() { return !!this.dialog?.open; }

  open() {
    if (this.isOpen) return;
    const d = this.doc;
    this.returnTo = d.activeElement;
    const dialog = d.createElement('dialog');
    dialog.className = 'cf-help';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'cf-help-title');
    const inner = d.createElement('div');
    inner.className = 'cf-help-inner';
    const title = d.createElement('h2');
    title.className = 'cf-help-title';
    title.id = 'cf-help-title';
    title.textContent = 'Keys';
    const body = d.createElement('div');
    body.className = 'cf-help-body';
    for (const section of KEY_TABLE) {
      const h = d.createElement('h3');
      h.textContent = section.page;
      const table = d.createElement('table');
      table.className = 'cf-help-table';
      table.dataset.page = section.page;
      for (const row of section.keys) {
        const tr = d.createElement('tr');
        const th = d.createElement('th');
        th.scope = 'row';
        th.textContent = row.keys;
        const td = d.createElement('td');
        td.textContent = row.does;
        tr.append(th, td);
        table.append(tr);
      }
      body.append(h, table);
    }
    let aboutText = '';
    try { aboutText = String(this.about() ?? ''); } catch { aboutText = ''; }
    if (aboutText) {
      const about = d.createElement('p');
      about.className = 'cf-help-about';
      about.textContent = aboutText;
      body.append(about);
    }
    const foot = d.createElement('div');
    foot.className = 'cf-help-foot';
    const close = d.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.addEventListener('click', () => this.close());
    foot.append(close);
    inner.append(title, body, foot);
    dialog.append(inner);
    // ESC is the dialog's own cancel; whichever way it closes, it is removed and the focus goes back.
    dialog.addEventListener('close', () => this.#closed(dialog));
    d.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
    close.focus();
  }

  close() { if (this.isOpen) this.dialog.close(); }

  toggle() { if (this.isOpen) this.close(); else this.open(); }

  #closed(dialog) {
    dialog.remove();
    if (this.dialog === dialog) this.dialog = null;
    const back = this.returnTo;
    this.returnTo = null;
    try { if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true }); } catch { /* nowhere to go back to */ }
  }

  dispose() { if (this.dialog) { this.dialog.close(); this.dialog?.remove(); this.dialog = null; } }
}
