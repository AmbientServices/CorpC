// "Pictures are in C:\…\CorpusL — choose that folder to show them": the offer a page opened from disk (file://, no corpus URL) makes once its
// store is open and knows where its corpus was synced from (`session.sourceRoot`). Only a store without blobs makes it: such a store holds
// no copy of its corpus's pictures, so a local page needs the SECOND folder the model reads them from; the reader gives it the way they gave the store
// folder — the folder picker, the folder input, or a drop — and it becomes a LocalSource used for pictures and nothing else.
// Unobtrusive by design: a bar above the panels (and one status message), never a modal; the text reads perfectly well without its pictures,
// and × puts the bar away. Nothing is remembered across reloads, like the store folder (shell/opener.js).

import { localSourceSupport, pickDirectory, fileListSource, sourceFromDrop } from '../../store/localfiles.js';

export class PicturesOffer {
  #teardown = new AbortController();

  /**
   * @param {HTMLElement} slot   where the bar goes (the shell's slot between its top bar and the panels)
   * @param {{sourceRoot: string, onChoose: (source: object) => void, onDismiss?: () => void, support?: object}} options
   */
  constructor(slot, { sourceRoot, onChoose, onDismiss, support }) {
    this.slot = slot;
    this.doc = slot.ownerDocument;
    this.onChoose = onChoose;
    this.onDismiss = onDismiss;
    this.support = support ?? localSourceSupport(this.doc.defaultView ?? globalThis);
    this.#build(sourceRoot);
  }

  destroy() {
    this.#teardown.abort();
    this.element?.remove();
    this.element = null;
  }

  #choose(source) {
    if (!source) return;
    this.onChoose(source);
  }

  #build(sourceRoot) {
    const d = this.doc;
    const el = (tag, className, text) => {
      const e = d.createElement(tag);
      if (className) e.className = className;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const signal = this.#teardown.signal;
    const bar = el('div', 'cf-picturesbar');
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Pictures');
    const text = el('span', 'cf-picturesbar-text');
    const where = el('code', 'cf-picturesbar-path', sourceRoot);
    where.title = sourceRoot;
    text.append('Pictures are in ', where, ' — choose that folder to show them');
    bar.append(text);
    const { directoryPicker, directoryInput, dropHandle, dropEntry } = this.support;
    if (directoryPicker) {
      const pick = el('button', 'cf-picturesbar-pick', 'Choose folder…');
      pick.type = 'button';
      pick.addEventListener('click', async () => {
        try { this.#choose(await pickDirectory(d.defaultView ?? globalThis, { id: 'wfdbx-pictures' })); } catch (e) {
          if (e?.name !== 'AbortError') this.#say(`The folder could not be opened: ${e?.message ?? e}`);
        }
      }, { signal });
      bar.append(pick);
    }
    if (directoryInput) {
      const label = el('label', 'cf-picturesbar-choose');
      const input = el('input', 'cf-picturesbar-input');
      input.type = 'file';
      input.webkitdirectory = true;
      input.multiple = true;
      input.setAttribute('aria-label', 'Choose the pictures folder');
      label.append(el('span', null, directoryPicker ? 'Use the file input…' : 'Choose folder…'), input);
      label.title = "The browser's folder input: its dialog says 'upload', but nothing is uploaded or copied. The pictures are read where they are.";
      input.addEventListener('change', () => {
        if (input.files?.length) this.#choose(fileListSource(input.files, { folder: true }));
        input.value = '';
      }, { signal });
      bar.append(label);
    }
    if (dropHandle || dropEntry) {
      bar.append(el('span', 'cf-picturesbar-drop', 'or drop it here'));
      const over = (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; bar.dataset.over = 'true'; } };
      d.addEventListener('dragover', over, { signal });
      d.addEventListener('dragleave', (e) => { if (!e.relatedTarget || !d.documentElement.contains(e.relatedTarget)) delete bar.dataset.over; }, { signal });
      d.addEventListener('drop', (e) => {
        if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
        e.preventDefault();
        delete bar.dataset.over;
        // Read NOW, inside the event (a DataTransfer's items die with it).
        sourceFromDrop(e.dataTransfer).then(
          (source) => (source ? this.#choose(source) : this.#say('That was not a folder. Drop the corpus folder itself.')),
          (err) => this.#say(`The dropped folder could not be read: ${err?.message ?? err}`));
      }, { signal });
    }
    this.errorEl = el('span', 'cf-picturesbar-error');
    this.errorEl.hidden = true;
    bar.append(this.errorEl);
    const close = el('button', 'cf-picturesbar-close', '×');
    close.type = 'button';
    close.title = 'Read without pictures';
    close.setAttribute('aria-label', 'Read without pictures');
    close.addEventListener('click', () => { this.destroy(); this.onDismiss?.(); }, { signal });
    bar.append(close);
    this.element = bar;
    this.slot.replaceChildren(bar);
  }

  #say(text) {
    this.errorEl.textContent = text;
    this.errorEl.hidden = !text;
  }
}
