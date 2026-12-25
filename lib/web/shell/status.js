// The bottom status line (the model's StatusLine, reduced to what a browser needs). Segments, left to right:
//   spinner      shown while ANYTHING is pending — a busy() promise, or a chunk fetch the index reported
//   message      set()/clear(): what just happened, or why a key did nothing. The model's rule is that a key which cannot act is NAMED
//                ("nothing to go back to", "moving by level applies to the documents view"), never silently ignored. With { href } the
//                message itself is a link the reader may choose to open (a new tab; http:, https: and mailto: only).
//   activity     the label of the most recent pending busy() — shown only while no message owns the row (the model's lowest tier)
//   destination  destination(text): where the link under the pointer / caret goes, named before the reader follows it
//   corpus       the corpus name and size, from the session's stats
// Everything is text content (never HTML), so a corpus string cannot inject markup here.

const SAFE_HREF = /^(https?:|mailto:)/i;

export class StatusLine {
  #pending = new Map();   // token → label, in start order
  #nextToken = 1;
  #message = '';
  #href = null;
  #tone = 'info';
  #timer = 0;

  /** @param {Document} doc */
  constructor(doc = globalThis.document) {
    const el = (tag, cls) => { const e = doc.createElement(tag); if (cls) e.className = cls; return e; };
    this.element = el('footer', 'cf-status');
    this.element.setAttribute('role', 'status');
    this.spinner = el('span', 'cf-status-spinner');
    this.spinner.setAttribute('aria-hidden', 'true');
    this.spinner.hidden = true;
    this.messageEl = el('span', 'cf-status-message');
    this.messageEl.setAttribute('aria-live', 'polite');
    this.activityEl = el('span', 'cf-status-activity');
    this.destinationEl = el('span', 'cf-status-destination');
    this.corpusEl = el('span', 'cf-status-corpus');
    this.element.append(this.spinner, this.messageEl, this.activityEl, this.destinationEl, this.corpusEl);
  }

  /**
   * Shows `text` as the message. `tone`: 'info' | 'error' | 'warn'. `timeout` (ms) clears it again unless something replaced it first.
   * @param {string} text
   * `href` makes the message a link that opens in a new tab — only an absolute http:, https: or mailto: URL; anything else (a corpus
   * may say `javascript:`) leaves the message plain text.
   * @param {{ tone?: 'info'|'error'|'warn', timeout?: number, href?: string }} [options]
   */
  set(text, options = {}) {
    this.#message = String(text ?? '');
    this.#href = typeof options.href === 'string' && SAFE_HREF.test(options.href.trim()) ? options.href.trim() : null;
    this.#tone = options.tone ?? 'info';
    clearTimeout(this.#timer);
    if (options.timeout > 0) {
      const shown = this.#message;
      this.#timer = setTimeout(() => { if (this.#message === shown) this.clear(); }, options.timeout);
    }
    this.#render();
  }

  /** Shorthand for set(text, { tone: 'error' }). */
  error(text) { this.set(text, { tone: 'error' }); }

  clear() {
    clearTimeout(this.#timer);
    this.#message = '';
    this.#href = null;
    this.#tone = 'info';
    this.#render();
  }

  get message() { return this.#message; }
  /** The link the message carries (set(text, { href })), or null. */
  get href() { return this.#href; }
  get pending() { return this.#pending.size; }

  /**
   * Shows the spinner (and `label`, while no message owns the row) until `promise` settles; returns the same promise, so
   * `await status.busy(load(), 'loading pieces')` reads naturally. A rejection other than an abort is named in the message.
   * @template T
   * @param {Promise<T>} promise
   * @param {string} [label]
   * @returns {Promise<T>}
   */
  busy(promise, label = '') {
    const token = this.#nextToken++;
    this.#pending.set(token, String(label ?? ''));
    this.#render();
    const done = () => { this.#pending.delete(token); this.#render(); };
    Promise.resolve(promise).then(done, (e) => {
      done();
      if (e?.name !== 'AbortError' && label) this.set(`${label}: ${e?.message ?? e}`, { tone: 'error' });
    });
    return promise;
  }

  /** Like busy() but silent: the spinner only, for background work such as chunk fetches. */
  track(promise) {
    const token = this.#nextToken++;
    this.#pending.set(token, '');
    this.#render();
    const done = () => { this.#pending.delete(token); this.#render(); };
    Promise.resolve(promise).then(done, done);
    return promise;
  }

  /** Names where a link goes (null / '' clears). */
  destination(text) {
    this.destinationEl.textContent = text ? `→ ${text}` : '';
    this.destinationEl.hidden = !text;
  }

  /** The right-hand corpus segment. */
  setCorpus(text) { this.corpusEl.textContent = text ?? ''; }

  #render() {
    this.spinner.hidden = this.#pending.size === 0;
    this.element.classList.toggle('is-busy', this.#pending.size > 0);
    if (this.#href && this.#message) {
      const a = this.messageEl.ownerDocument.createElement('a');
      a.className = 'cf-status-link';
      a.href = this.#href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = this.#message;
      this.messageEl.replaceChildren(a);
    } else {
      this.messageEl.textContent = this.#message;
    }
    this.messageEl.dataset.tone = this.#tone;
    let activity = '';
    if (!this.#message) for (const label of this.#pending.values()) if (label) activity = label;
    this.activityEl.textContent = activity ? `${activity}…` : '';
    this.activityEl.hidden = !activity;
  }
}
