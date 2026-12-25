// "Open database…": how a page with no store in its URL (opened straight from disk, `file://`, with no server of any kind) is given one. It
// offers what this browser has (src/store/localfiles.js localSourceSupport):
//   the folder picker      showDirectoryPicker() — Chromium; lazy, one read per page wanted
//   a folder input         <input type="file" webkitdirectory> — every evergreen browser; the browser enumerates the folder first
//   a drop zone            a folder dragged onto the page — a handle in Chromium, an entry elsewhere; lazy either way
// and resolves `next()` with the LocalSource chosen. It remembers nothing across reloads: a `file://` page's origin is opaque, and a stored
// handle would need its permission granted again by a click anyway (README.md "No server at all").

import { localSourceSupport, pickDirectory, fileListSource, sourceFromDrop } from '../../store/localfiles.js';

export class StoreOpener {
  #waiters = [];
  #teardown = new AbortController();

  /**
   * @param {HTMLElement} root   emptied and filled with the opener
   * @param {{support?: ReturnType<typeof localSourceSupport>, message?: string}} [options]
   *   message: why the opener is shown (e.g. the page's default data could not be opened)
   */
  constructor(root, options = {}) {
    this.root = root;
    this.doc = root.ownerDocument;
    this.support = options.support ?? localSourceSupport(this.doc.defaultView ?? globalThis);
    this.#build(options.message);
  }

  /** Resolves with the next folder chosen, picked or dropped. */
  next() { return new Promise((resolve) => this.#waiters.push(resolve)); }

  /** Says why the last folder did not open; the opener stays up for another try. */
  showError(text) {
    this.errorEl.textContent = text;
    this.errorEl.hidden = !text;
    this.busy(false);
  }

  /** While a folder is being opened the controls are disabled (a second choice would race the first). */
  busy(on) {
    this.element.dataset.busy = on ? 'true' : 'false';
    for (const c of this.element.querySelectorAll('button, input')) c.disabled = !!on;
  }

  /** Puts the opener back in its root (after a try that replaced it failed). */
  show() { this.root.replaceChildren(this.element); }

  destroy() {
    this.#teardown.abort();
    this.element.remove();
  }

  #deliver(source) {
    if (!source) return;
    this.showError('');
    this.busy(true);
    const waiters = this.#waiters.splice(0);
    for (const w of waiters) w(source);
  }

  #build(message) {
    const d = this.doc;
    const el = (tag, className, text) => {
      const e = d.createElement(tag);
      if (className) e.className = className;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const signal = this.#teardown.signal;
    const box = el('section', 'cf-opener');
    box.setAttribute('aria-labelledby', 'cf-opener-title');
    box.dataset.busy = 'false';
    const title = el('h1', 'cf-opener-title', 'Open a AtomicFileDatabase store');
    title.id = 'cf-opener-title';
    const intro = el('p', 'cf-opener-intro',
      'Choose the store folder: the one that holds database.json.gz. The page reads the files where they are. Nothing is uploaded or copied, and nothing is remembered after you close the page.');
    box.append(title);
    if (message) box.append(el('p', 'cf-opener-why', message));
    box.append(intro);

    const actions = el('div', 'cf-opener-actions');
    const { directoryPicker, directoryInput, dropHandle, dropEntry } = this.support;
    if (directoryPicker) {
      const pick = el('button', 'cf-opener-pick', 'Open database…');
      pick.type = 'button';
      pick.addEventListener('click', async () => {
        try { this.#deliver(await pickDirectory(d.defaultView ?? globalThis)); } catch (e) {
          if (e?.name !== 'AbortError') this.showError(`The folder could not be opened: ${e?.message ?? e}`);
        }
      }, { signal });
      actions.append(pick);
    }
    if (directoryInput) {
      // A label wrapping the input: the button look, the input's own keyboard and click behaviour.
      const label = el('label', directoryPicker ? 'cf-opener-choose' : 'cf-opener-choose cf-opener-primary');
      const input = el('input', 'cf-opener-input');
      input.type = 'file';
      input.webkitdirectory = true;
      input.multiple = true;
      label.append(el('span', null, directoryPicker ? 'Choose folder…' : 'Open database…'), input);
      // The browser's own dialog for this input says "upload" (Chrome: "Select Folder to Upload", then "Upload N files to this site?"). It
      // never uploads anything — the files stay where they are and are read on demand — but a reader who has not been told will refuse it.
      label.title = "Uses the browser's folder input. Its dialog is titled 'upload', but nothing is uploaded or copied: the files are read in place.";
      input.addEventListener('change', () => {
        if (input.files?.length) this.#deliver(fileListSource(input.files));
        input.value = '';
      }, { signal });
      actions.append(label);
    }
    box.append(actions);
    if (!directoryPicker && directoryInput) {
      box.append(el('p', 'cf-opener-note',
        "This browser has no folder picker (showDirectoryPicker), so the folder is chosen through its file input. That dialog is titled 'upload', but nothing is uploaded or copied: the files are read where they are. The browser lists the whole folder first, so a large store takes a moment to open. Chrome or Edge open a store in place with no listing."));
    } else if (directoryPicker && directoryInput) {
      box.append(el('p', 'cf-opener-note', "'Choose folder…' is the browser's file input, whose dialog is titled 'upload'; nothing is uploaded either way."));
    }

    const canDrop = dropHandle || dropEntry;
    if (canDrop) {
      const zone = el('div', 'cf-opener-drop', 'or drop the store folder here');
      box.append(zone);
      // The whole page takes the drop while the opener is up; the zone lights while something is dragged over it.
      const over = (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; zone.dataset.over = 'true'; } };
      const leave = (e) => { if (!e.relatedTarget || !d.documentElement.contains(e.relatedTarget)) delete zone.dataset.over; };
      d.addEventListener('dragover', over, { signal });
      d.addEventListener('dragleave', leave, { signal });
      d.addEventListener('drop', (e) => {
        e.preventDefault();
        delete zone.dataset.over;
        if (box.dataset.busy === 'true') return;
        // sourceFromDrop reads the items NOW, inside the event; only then does anything await.
        sourceFromDrop(e.dataTransfer).then(
          (source) => (source ? this.#deliver(source) : this.showError('That was not a folder. Drop the store folder itself.')),
          (err) => this.showError(`The dropped folder could not be read: ${err?.message ?? err}`));
      }, { signal });
    }

    this.errorEl = el('p', 'cf-opener-error');
    this.errorEl.setAttribute('role', 'alert');
    this.errorEl.hidden = true;
    box.append(this.errorEl);

    if (!directoryPicker && !directoryInput && !canDrop) {
      box.append(el('p', 'cf-opener-error', 'This browser offers no way to read a local folder. Serve the store over HTTP and open this page with ?store=<url>.'));
    } else {
      const ways = [directoryPicker && 'the folder picker', directoryInput && 'a folder input', canDrop && 'drag and drop'].filter(Boolean);
      box.append(el('p', 'cf-opener-note', `This browser offers ${ways.join(', ')}. A store holds no pictures: once it is open, the page asks for the corpus folder they are in.`));
    }
    this.element = box;
    this.root.replaceChildren(box);
  }
}
