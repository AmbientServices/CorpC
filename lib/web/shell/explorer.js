/**
 * <pitch>
 * The host shell and the `Explorer` facade (SPEC "The browser library"; the model's ExplorerApp + ViewHost). One page, three tabs, one
 * status line, one shell-level history, one keys page.
 * </pitch>
 * <pledge>
 * The panel seam, the facade and the history are README.md in this directory; the keys and the overlays it owns are docs/BEHAVIOR.Common.md
 * §5, §6 and §9. Panels are not imported here: each registers itself with registerPanel(name, factory), and the shell mounts it into its tab.
 * </pledge>
 * <plan>
 * KEYS. The shell claims F1 (the keys page, shell/help.js; agreed 2026-10-31) in a capture-phase listener added before any panel's, which also
 * keeps every key from the panels while that page is open; then Alt+1/2/3/4/5 (Documents, Tables, Search, Statistics, Database info), and F2 / Ctrl+S (a NEW search, scoped by
 * the active panel's searchScope, as the model's New Search) before the active panel's onKey sees them. Every other key goes to the ACTIVE
 * panel's onKey(e) first; only a key the panel declines (returns false) reaches the shell's own: Backspace (when the key is not landing in
 * something editable) and Alt+← are Back, Alt+→ is Forward, `?` (outside a field) is the keys page, and ESC POPS — silent when there is nowhere
 * to go. FILES' COPIES (pictures, a file's media): the shell asks the session where one is shown from (`fileSource`); a file too long to hold
 * from a store over HTTP is served to its element by the media service worker (core/media.js, media-sw.js), started on the first such file.
 * The rest of the plan is the comments below.
 * </plan>
 */
// ONE HISTORY, THE BROWSER'S (Common §5.2 rule 7). Every context — a tab, a hit opened, a followed link, a collapse, a layer opened — is an
// ENTRY of window.history, pushed when it is entered, rewritten in place (replaceState) while the reader moves within it, and named by the
// page hash (urlstate.js), so the browser's own Back button, Alt+←, the mouse's back button, BACKSPACE and ESC are one gesture: pop one
// context. A popstate hands the entry's state to its panel's restore(). A panel that has a step of its own to unwind on ESC (a layer, a
// collapse, a term's records) unwinds it through ctx.history.unwind(), which pops when the entry behind IS that step and rewrites this entry
// when it is not. With nowhere to go Back SAYS so; ESC says nothing. Scrolling and typing are not jumps. So hit → document → Back returns to
// the hits, with the same selection, and Forward retraces.

import { openSession } from '../../session/session.js';
import { StatusLine } from './status.js';
import * as urlstate from './urlstate.js';
import { TabStrip } from './tabs.js';
import { TypeAndPickKeys } from './keys.js';
import { resolveAsset, assetHref } from '../core/assets.js';
import { MediaBridge } from '../core/media.js';
import { PicturesOffer } from './pictures.js';
import { KeysPage } from './help.js';

/** How long the shell waits to rewrite the current entry after the context moved in place (a caret step, a keystroke). */
export const UPDATE_MS = 200;
/** Entries the page keeps in memory (each is also the browser's, with its own state): the nearest to the current one. */
export const MAX_REMEMBERED_ENTRIES = 512;

/** The panels the host page has, in tab order. A panel registered under another name gets a tab after these. */
export const PANELS = Object.freeze([
  Object.freeze({ name: 'documents', title: 'Documents', shortcut: 'Alt+1' }),
  Object.freeze({ name: 'tables', title: 'Tables', shortcut: 'Alt+2' }),
  // (2026-11-20) the documents' search, or a table's entries searched as a log (docs/LOG_QUERY_LANGUAGE.md; panels/logs), chosen in its "search in"
  // drop-down: the Logs tab (2026-11-11) folded into it, as the console explorer's one Search screen
  Object.freeze({ name: 'search', title: 'Search', shortcut: 'Alt+3' }),
  // (2026-11-18) the store's time series graphed (panels/statistics)
  Object.freeze({ name: 'statistics', title: 'Statistics', shortcut: 'Alt+4' }),
  // (2026-12-23) what the store is: its title and description, size, contents and dates (panels/info; the model's Database Info page)
  Object.freeze({ name: 'info', title: 'Database info', shortcut: 'Alt+5' }),
]);

// ---- the registry: panels register here whether or not an Explorer exists yet ---------------------------------------------------

const registry = new Map();       // name → factory
const registryListeners = new Set();

/**
 * Registers a panel. A panel module calls this at its top level; every Explorer (existing or created later) mounts it into its tab.
 * Registering the same name again replaces the panel (handy while developing a panel).
 * @param {string} name     'documents' | 'tables' | 'search' (or a new name, which gets its own tab)
 * @param {(ctx: PanelContext) => Panel | Promise<Panel>} factory   see README.md
 */
export function registerPanel(name, factory) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`registerPanel: bad panel name ${JSON.stringify(name)}`);
  if (typeof factory !== 'function') throw new Error(`registerPanel(${name}): factory must be a function`);
  registry.set(name, factory);
  for (const listener of registryListeners) listener(name, factory);
}

/** The names registered so far (for tests and diagnostics). */
export function registeredPanels() { return [...registry.keys()]; }

const titleOf = (name) => PANELS.find((p) => p.name === name)?.title ?? name.charAt(0).toUpperCase() + name.slice(1);

const isEditable = (el) => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA'
  || (el.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|range|color|file|image)$/i.test(el.type ?? '')) || el.tagName === 'SELECT');

export class Explorer {
  /**
   * Builds the shell into `root`, opens the SESSION (a AtomicFileDatabase store, src/session/session.js), loads the panel modules, and resolves once every panel that exists has mounted. A store that cannot be opened is reported
   * in the status line and the tab bodies; the Explorer is still returned (session === null).
   * @param {{
   *   dataUrl?: string,                 // the store folder (`?store=` on the host page); may be relative
   *   storeUrl?: string,                // the same (dataUrl wins when both are given)
   *   corpusUrl?: string|null,          // where the corpus's own files (its pictures) are served: the exe's and the dev server's /corpus/, an
   *                                     // S3 or CloudFront URL (absolute, or relative to the page); null: none (a page from file://)
   *   pictureSource?: object,           // a LOCAL folder holding the corpus (src/store/localfiles.js), read for pictures and nothing else
   *   root: HTMLElement,
   *   fetch?: typeof fetch, cacheChunks?: number,
   *   panels?: boolean | string[],      // load panel modules by convention: <panelBase><name>/panel.js (default: the three)
   *   panelBase?: string | URL,         // default: ../panels/ next to this file
   *   initial?: string,                 // the tab shown first (default 'documents')
   *   listing?: 'dev'|'s3'|'autoindex'|'none',  // how a trunk band is listed (src/store/files.js; default 'dev' = web-atomic-file-database-explorer serve)
   *   layout?: 'ldafs'|'s3',            // how a store's objects are addressed (default: detected — 'ldafs' a local store's files, 's3' logical paths)
   *   s3?: {bucketUrl: string, prefix: string},  // where listing: 's3' sends ListObjectsV2 when the store URL is a CDN's (src/store/files.js)
   *   source?: object,                  // a LOCAL store folder instead of dataUrl (src/store/localfiles.js; the page opened from disk)
   *   cacheBytes?: number,              // a store's decoded-page budget (src/store/files.js PageCache; default 128 MB) — `?cache=` on the host page
   *   onAddress?: (hash: string) => void,  // told each context's hash as it is written (the sandboxed frame tells the page around it: shell/host.js)
   * }} options
   */
  static async create(options = {}) {
    const explorer = new Explorer(options);
    await explorer.#start(options);
    return explorer;
  }

  #panels = new Map();       // name → mounted panel object
  #bodies = new Map();       // name → tab body element
  #active = null;
  #latest = new Map();
  #destroyed = new AbortController();
  #onRegister = (name, factory) => { this.#mount(name, factory); };
  #keyListener = (e) => this.#onKeyDown(e);
  #keyCapture = (e) => this.#onKeyCapture(e);
  #popListener = (e) => this.#onPopState(e);
  #hashListener = () => this.#onHashChange();
  #facades = new Map();
  // ---- the browser history (see "history" below) ----
  #nav = null;              // window.history, or null where there is none (then Back and Forward have nowhere to go)
  #index = 0;               // this entry's place in this page's run of entries (0: the first; the ones before it are other pages')
  #max = 0;                 // the last entry Forward can reach
  #maxKnown = true;         // false after a reload: entries past this one may exist, and only the browser knows
  #entries = new Map();     // index → the entry as last written (this page's life); after a reload only the current one and its `prev`
  #live = false;            // entries are written only once the landing context has been applied
  #landing = null;          // { tab, state } a panel not yet mounted is handed as soon as it mounts
  #restoring = 0;           // > 0 while a panel's restore() runs: nothing it does is a new entry
  #updateTimer = 0;
  #silentPops = 0;          // pops whose context the panel has already put on screen (a note closed by a click)
  #silentTimer = 0;
  #gesture = null;          // what the next popstate is answering: 'escape' | 'back' | 'forward' (null: the browser's own buttons)
  #forwardTimer = 0;
  #pictureListeners = new Set();
  #picturesOffer = null;
  #onAddress = null;        // options.onAddress: told each hash #write writes

  // The defaults are RELATIVE to the page (a page served from any prefix finds `store/` and `corpus/` beside itself; at `/` they are the
  // dev server's and the explorer exe's `/store/` and `/corpus/`). `storeUrl` is `dataUrl` by the name a site's own page would reach for.
  constructor({ dataUrl, storeUrl, corpusUrl = 'corpus/', root, source, pictureSource, onAddress } = {}) {
    if (!root) throw new Error('Explorer.create needs a root element');
    this.#onAddress = typeof onAddress === 'function' ? onAddress : null;
    this.root = root;
    this.doc = root.ownerDocument;
    this.source = source ?? null;
    this.dataUrl = source ? source.url : dataUrl ?? storeUrl ?? 'store/';
    this.corpusUrl = corpusUrl || null;
    /** A LOCAL folder the pictures are read from (the reader chose it: a page from file://), used for nothing but pictures; null: none. */
    this.pictureSource = pictureSource ?? null;
    /** The media service worker's page half: started on the first file too long to hold (core/media.js). */
    this.media = new MediaBridge(this.doc.defaultView ?? globalThis);
    this.session = null;
    this.error = null;
    this.status = new StatusLine(this.doc);
    this.#build();
    const self = this;
    /**
     * Where the corpus's pictures are, for the panels: `resolve(documentPath, target)` says where one picture is (it never fetches),
     * `file(path)` reads one from the local folder (a File, for an object URL), `onChange(fn)` says the source changed (a folder was chosen).
     */
    this.pictures = Object.freeze({
      resolve: (documentPath, target) => self.resolvePicture(documentPath, target),
      locate: (path, signal) => self.locatePicture(path, signal),
      file: (path, signal) => self.pictureFile(path, signal),
      blobFile: (blobPath, signal) => self.session?.blobFile?.(blobPath, { signal }) ?? null,
      /** Where the copy at `blobPath` (an entry's `blob`) is shown from: a URL (ranges answered: media seek), a Blob, or none with why. */
      fileSource: (blobPath, signal) => self.fileSource(blobPath, signal),
      get kind() { return self.session?.hasBlobs ? 'store' : self.corpusUrl ? 'url' : self.pictureSource ? 'local' : 'none'; },
      get sourceRoot() { return self.session?.sourceRoot ?? null; },
      onChange: (fn) => { self.#pictureListeners.add(fn); return () => self.#pictureListeners.delete(fn); },
    });
    /** Back / Forward over the browser's history (one entry per context). */
    this.history = Object.freeze({
      back: () => self.back(),
      forward: () => self.forward(),
      get canGoBack() { return self.#index > 0 && !!self.#nav; },
      get canGoForward() { return !!self.#nav && (self.#index < self.#max || !self.#maxKnown); },
      /** Where this entry is in the page's run of entries (0: the first), and the furthest Forward reaches. */
      get index() { return self.#index; },
      get length() { return self.#max + 1; },
      /** A no-op that callers may still invoke: a pushed entry ends the Forward branch by itself (Common §5.2 rule 1). */
      clearForward: () => {},
    });
  }

  // ---- DOM ------------------------------------------------------------------------------------------------------------------------

  #build() {
    const d = this.doc;
    this.root.classList.add('cf-app');
    const top = d.createElement('header');
    top.className = 'cf-top';
    const product = d.createElement('span');
    product.className = 'cf-product';
    product.textContent = 'WebAtomicFileDatabaseExplorer';
    this.corpusNameEl = d.createElement('span');
    this.corpusNameEl.className = 'cf-corpus-name';
    this.tabStrip = new TabStrip(d, (name) => this.show(name));
    // The keys page (F1, `?`): every keystroke by page, from the one key table (keytable.js), the about lines under it.
    this.keysPage = new KeysPage(d, { about: () => this.#about() });
    this.helpButton = d.createElement('button');
    this.helpButton.type = 'button';
    this.helpButton.className = 'cf-help-button';
    this.helpButton.textContent = '?';
    this.helpButton.title = 'Keys (F1, ?)';
    this.helpButton.setAttribute('aria-label', 'Keys (F1)');
    this.helpButton.addEventListener('click', () => this.showKeys());
    top.append(product, this.corpusNameEl, this.tabStrip.element, this.helpButton);
    this.bodiesEl = d.createElement('main');
    this.bodiesEl.className = 'cf-bodies';
    // The bar that asks for the pictures folder (shell/pictures.js) sits between the top bar and the panels, empty until it is needed.
    this.barEl = d.createElement('div');
    this.barEl.className = 'cf-bar-slot';
    this.root.replaceChildren(top, this.barEl, this.bodiesEl, this.status.element);
    for (const p of PANELS) this.#addTab(p.name);
  }

  #addTab(name) {
    if (this.#bodies.has(name)) return this.#bodies.get(name);
    const panel = PANELS.find((p) => p.name === name);
    const body = this.doc.createElement('section');
    body.className = 'cf-panel';
    body.id = `cf-panel-${name}`;
    body.dataset.panel = name;
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', `cf-tab-${name}`);
    body.hidden = true;
    body.append(this.#placeholder(`The ${titleOf(name)} panel is not built yet.`));
    this.bodiesEl.append(body);
    this.#bodies.set(name, body);
    this.tabStrip.add(name, titleOf(name), panel?.shortcut, body.id);
    return body;
  }

  #placeholder(text) {
    const p = this.doc.createElement('p');
    p.className = 'cf-placeholder';
    p.textContent = text;
    return p;
  }

  // ---- start-up -------------------------------------------------------------------------------------------------------------------

  async #start(options) {
    const win = this.doc.defaultView ?? null;
    this.#nav = win?.history ?? null;
    // Each panel keeps its own scroll; the browser putting the page's back where it was would fight them.
    try { if (this.#nav && 'scrollRestoration' in this.#nav) this.#nav.scrollRestoration = 'manual'; } catch { /* not ours to insist on */ }
    // WHERE TO LAND: a reload (or a return to this page) has the entry's own state; else the hash names a context (a pasted link, a page from
    // file:// reopened); else ?tab= or the default.
    const saved = isEntry(this.#nav?.state) ? this.#nav.state : null;
    const named = saved ? null : urlstate.parse(win?.location?.hash ?? '');
    const landing = saved ? { tab: saved.tab, state: saved.state } : named;
    let initial = options.initial && this.#bodies.has(options.initial) ? options.initial : 'documents';
    if (landing && this.#bodies.has(landing.tab)) {
      initial = landing.tab;
      this.#landing = landing;
    }
    if (saved) {
      this.#index = this.#max = Number.isSafeInteger(saved.i) && saved.i >= 0 ? saved.i : 0;
      this.#maxKnown = false;
      this.#entries.set(this.#index, saved);
    }
    this.#activate(initial);
    // Before any panel's own capture listener (the panels mount later), so F1 and an open keys page come first.
    this.doc.addEventListener('keydown', this.#keyCapture, true);
    this.doc.addEventListener('keydown', this.#keyListener);
    win?.addEventListener('popstate', this.#popListener);
    win?.addEventListener('hashchange', this.#hashListener);
    try {
      this.session = await this.status.busy(Explorer.openData(this.dataUrl, {
        fetch: options.fetch,
        cacheChunks: options.cacheChunks,
        signal: this.#destroyed.signal,
        onFetch: (path, promise) => this.status.track(promise),
        ...(options.listing ? { listing: options.listing } : {}),
        ...(options.layout ? { layout: options.layout } : {}),
        ...(options.s3 ? { s3: options.s3 } : {}),
        ...(options.cacheBytes > 0 ? { cacheBytes: options.cacheBytes } : {}),
        ...(this.source ? { source: this.source } : {}),
        corpusUrl: this.corpusUrl,
      }), 'opening the store');
    } catch (e) {
      this.error = e;
      const where = this.source ? `the folder "${this.source.name}"` : `the store at ${this.dataUrl}`;
      this.status.set(`could not open ${where}: ${e?.message ?? e}`, { tone: 'error' });
      for (const body of this.#bodies.values()) body.replaceChildren(this.#placeholder(`No store: ${e?.message ?? e}`));
      return;
    }
    const session = this.session;
    const stats = session.stats ?? {};
    this.corpusNameEl.textContent = session.name;
    this.doc.title = `${session.name} — WebAtomicFileDatabaseExplorer`;
    const counts = [session.name];
    if (Number.isFinite(stats.documents)) counts.push(count(stats.documents, 'document'));
    if (Number.isFinite(stats.pieces)) counts.push(count(stats.pieces, 'piece'));
    this.status.setCorpus(counts.join(' · '));
    // Panels registered before the index opened mount now; later ones mount as they register.
    for (const [name, factory] of registry) await this.#mount(name, factory);
    registryListeners.add(this.#onRegister);
    const wanted = options.panels === false ? [] : Array.isArray(options.panels) ? options.panels : PANELS.map((p) => p.name);
    const base = options.panelBase ?? new URL('../panels/', import.meta.url);
    // A panel module that does not exist yet (a 404) leaves its placeholder; the others still load.
    const loads = await Promise.allSettled(wanted.filter((n) => !registry.has(n)).map((n) => import(new URL(`${n}/panel.js`, base).href)));
    await Promise.allSettled([...this.#mounting.values()]);
    for (const r of loads) if (r.status === 'rejected') console.info('WebAtomicFileDatabaseExplorer: a panel module did not load:', r.reason?.message ?? r.reason);
    if (!this.#destroyed.signal.aborted) this.#land(saved, named);
    this.#offerPictures();
  }

  // The first entries. A reload keeps the browser's own (refreshed once the panel has settled). A context named by the address alone is given
  // the contexts it is reached through as entries under it (urlstate.ancestors), so its first Back is its first ESC — the record panel
  // closes, the outline expands — rather than leaving the page.
  #land(saved, named) {
    this.#live = true;
    if (saved) { this.#scheduleUpdate(); return; }
    const tab = this.#active;
    if (named && named.tab === tab && named.state !== undefined) {
      const steps = [...urlstate.ancestors(tab, named.state), named.state];
      steps.forEach((state, k) => this.#write(k === 0 ? 'replace' : 'push',
        { i: k, tab, state, via: null, run: k, prev: k > 0 ? { tab, state: steps[k - 1] } : null }));
      this.#index = this.#max = steps.length - 1;
    } else {
      this.#write('replace', { i: 0, tab, state: this.#snapshotOf(tab), via: null, run: 0, prev: null });
    }
    this.#scheduleUpdate();
  }

  // A page with no corpus URL (opened from file://) whose store knows where its corpus was synced from asks for THAT folder, quietly: a bar
  // above the panels and the status line, never a modal — the text reads perfectly well without its pictures.
  // A store that holds its pictures (blobs) never asks: only a store without blobs does.
  #offerPictures() {
    if (this.session?.hasBlobs || this.corpusUrl || this.pictureSource || !this.session?.sourceRoot || this.#destroyed.signal.aborted) return;
    const where = folderName(this.session.sourceRoot);
    this.#picturesOffer = new PicturesOffer(this.barEl, {
      sourceRoot: where,
      onChoose: (source) => this.usePictureFolder(source),
      onDismiss: () => { this.#picturesOffer = null; },
    });
    this.status.set(`Pictures are in ${where} — choose that folder to show them`, { timeout: 12_000 });
  }

  /**
   * Reads pictures from a LOCAL folder from now on (a LocalSource: src/store/localfiles.js) and tells the panels to draw them. A folder not
   * named like the source root's leaf is accepted with a word: a corpus may have been moved or copied.
   * @param {object} source
   */
  usePictureFolder(source) {
    if (!source) return;
    this.pictureSource = source;
    this.#picturesOffer?.destroy();
    this.#picturesOffer = null;
    const root = folderName(this.session?.sourceRoot ?? '');
    const expected = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
    const note = expected && String(source.name).toLowerCase() !== expected.toLowerCase()
      ? `pictures from the folder "${source.name}", which is not named like the corpus's folder "${expected}" (${root}): using it all the same`
      : `pictures from the folder "${source.name}"`;
    this.status.set(note, { timeout: 8000 });
    for (const fn of this.#pictureListeners) { try { fn(); } catch (e) { console.error(e); } }
  }

  #mounting = new Map();

  /** Opens the store `url` names (src/session/session.js `openSession`: its database.json.gz). */
  static async openData(url, options = {}) { return openSession(url, options); }

  #mount(name, factory) {
    if (!this.session || this.#destroyed.signal.aborted) return Promise.resolve();
    const run = (async () => {
      const body = this.#addTab(name);
      const previous = this.#panels.get(name);
      if (previous) { try { previous.deactivate?.(); previous.dispose?.(); } catch { /* the old panel's cleanup must not block its replacement */ } }
      this.#panels.delete(name);
      let panel;
      try {
        // Never call a factory inside registerPanel's own call: a module that registers at its top level may still be evaluating, and a
        // factory that reaches a class or const declared further down would hit its temporal dead zone ("Cannot access … before
        // initialization"). One task later the registering module has finished evaluating, whatever the load order.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.#destroyed.signal.aborted) return;
        panel = await factory(this.#contextFor(name, body));
      } catch (e) {
        body.replaceChildren(this.#placeholder(`The ${titleOf(name)} panel failed to start: ${e?.message ?? e}`));
        this.status.set(`the ${titleOf(name)} panel failed to start: ${e?.message ?? e}`, { tone: 'error' });
        return;
      }
      if (!panel || typeof panel !== 'object') {
        body.replaceChildren(this.#placeholder(`The ${titleOf(name)} panel returned nothing.`));
        return;
      }
      if (panel.element && panel.element.parentNode !== body) body.replaceChildren(panel.element);
      body.querySelector(':scope > .cf-placeholder')?.remove();
      this.#panels.set(name, panel);
      // The context the page landed in (or a Back to a tab whose panel was still loading) is handed over BEFORE the first activate, so a
      // reading view opens at its place instead of reading the start first.
      if (this.#landing?.tab === name) {
        const { state } = this.#landing;
        this.#landing = null;
        this.#restoreInto(panel, state, { from: null, direction: null, gesture: 'landing' });
      }
      if (this.#active === name) panel.activate?.();
    })();
    this.#mounting.set(name, run);
    run.finally(() => { if (this.#mounting.get(name) === run) this.#mounting.delete(name); });
    return run;
  }

  /** @returns {PanelContext} */
  #contextFor(name, body) {
    const explorer = this;
    return Object.freeze({
      name,
      title: titleOf(name),
      session: this.session,
      explorer: this,
      status: this.status,
      keys: TypeAndPickKeys,
      corpusUrl: this.corpusUrl,
      dataUrl: this.dataUrl,
      element: body,
      signal: this.#destroyed.signal,
      isActive: () => explorer.#active === name,
      show: () => explorer.show(name),
      latest: (key = 'default') => explorer.#latestSignal(`${name}:${key}`),
      busy: (promise, label) => explorer.status.busy(promise, label),
      assetUrl: (documentPath, target) => explorer.assetUrl(documentPath, target),
      pictures: this.pictures,
      history: Object.freeze({
        /** A NEW context starts here (a jump): call BEFORE changing anything, so the entry being left keeps the place being left. */
        push: (options) => explorer.#panelPush(name, options),
        /** The context changed in place (a caret step, a selection, typing): this entry is rewritten, debounced. */
        update: () => explorer.#panelUpdate(name),
        /** ESC's one step: `apply()` puts `target` on screen unless the entry behind IS `target`'s context, which is popped to instead. */
        unwind: (target, options) => explorer.#unwind(name, target, options),
        back: () => explorer.back(),
        forward: () => explorer.forward(),
        get canGoBack() { return explorer.history.canGoBack; },
        /** How many entries behind this one are this panel's, unbroken (a document opened from a hit: 0). */
        get depth() { return explorer.#depth(name, -1); },
        get forwardDepth() { return explorer.#depth(name, +1); },
        /** True while this panel's restore() runs. */
        get restoring() { return explorer.#restoring > 0; },
      }),
    });
  }

  // "Latest request wins": each call aborts the previous signal handed out under the same key.
  #latestSignal(key) {
    this.#latest.get(key)?.abort();
    const controller = new AbortController();
    this.#latest.set(key, controller);
    this.#destroyed.signal.addEventListener('abort', () => controller.abort(), { once: true });
    return controller.signal;
  }

  // ---- showing panels ---------------------------------------------------------------------------------------------------------------

  /** The name of the active panel. */
  get active() { return this.#active; }

  /** Shows a panel's tab. A change of tab is a JUMP: a new entry, the place being left kept in the one before it. */
  show(name) {
    if (!this.#bodies.has(name)) { this.status.set(`there is no ${name} view`); return false; }
    if (name === this.#active) return true;
    this.#jump(name, null);
    this.#settleFocus();
    return true;
  }

  #jumping = false;

  // A jump into `name`: the entry being left is rewritten with the place being left, the panel shown, `run` done (a facade call's own
  // synchronous part), and a new entry pushed with where the panel now is. While a restore runs nothing is pushed (Back is not a jump).
  #jump(name, run) {
    const recording = this.#live && this.#restoring === 0 && !this.#jumping;
    if (recording) this.#commit();
    this.#activate(name);
    if (!recording) return run?.();
    this.#jumping = true;
    try { return run?.(); } finally {
      this.#jumping = false;
      this.#pushEntry(name, null);
    }
  }

  #activate(name) {
    const leaving = this.#active;
    if (leaving && leaving !== name) {
      try { this.#panels.get(leaving)?.deactivate?.(); } catch (e) { console.error(e); }
      const body = this.#bodies.get(leaving);
      if (body) body.hidden = true;
    }
    this.#active = name;
    const body = this.#bodies.get(name);
    if (body) body.hidden = false;
    this.tabStrip.select(name);
    this.root.dataset.active = name;
    if (leaving !== name) {
      try { this.#panels.get(name)?.activate?.(); } catch (e) { console.error(e); }
    }
  }

  /** The facade of one panel: every method call is forwarded to the mounted panel's `api` (see README.md). */
  panel(name) {
    if (!this.#facades.has(name)) {
      const explorer = this;
      this.#facades.set(name, new Proxy(Object.create(null), {
        get(_, method) {
          if (typeof method !== 'string' || method === 'then') return undefined;   // never look like a thenable
          return (...args) => explorer.#invoke(name, method, args);
        },
      }));
    }
    return this.#facades.get(name);
  }

  get documents() { return this.panel('documents'); }
  get tables() { return this.panel('tables'); }
  get search() { return this.panel('search'); }
  /**
   * (2026-11-11) The log search's facade: since 2026-11-20 the Search panel's search of a table (`open` a table's search, `state`, `setStemming`), kept for
   * the callers the Logs tab had.
   */
  get logs() {
    const search = this.search;
    return Object.freeze({
      open: (args) => search.openLog(args),
      state: () => search.logState(),
      setStemming: (language) => search.setLogStemming(language),
    });
  }
  /** (2026-11-18) The Statistics panel's facade (panels/statistics). */
  get statistics() { return this.panel('statistics'); }
  /** (2026-12-23) The Database info panel's facade (panels/info). */
  get info() { return this.panel('info'); }

  // A facade call that lands in ANOTHER panel is a jump: the place being left is remembered, the target is shown, and the target is told
  // the call came from outside (enterFromOutside) before the method runs — the model opens a hit in a FRESH reading view whose own history
  // is empty, which is what makes Back from there return to the hits.
  #invoke(name, method, args) {
    const panel = this.#panels.get(name);
    if (!panel) { this.status.set(`the ${titleOf(name)} panel is not built yet`); return undefined; }
    const fn = panel.api?.[method];
    if (typeof fn !== 'function') { this.status.set(`the ${titleOf(name)} panel has no “${method}”`); return undefined; }
    if (this.#active !== name) {
      try {
        return this.#jump(name, () => {
          try { panel.enterFromOutside?.(method, args); } catch (e) { console.error(e); }
          return fn.apply(panel.api, args);
        });
      } finally { this.#settleFocus(); }
    }
    return fn.apply(panel.api, args);
  }

  // After a jump the keyboard must be in the panel now showing. Focus left on an element of a body that was just hidden (the search field
  // whose ENTER opened a hit) is not moved by the browser until its next rendering update, so a key pressed before then would still land
  // there — a BACKSPACE would rub out a character of a query nobody can see instead of going Back. Focus on the tab strip, or already
  // inside the visible panel, stays where it is.
  #settleFocus() {
    const active = this.doc.activeElement;
    const body = this.#bodies.get(this.#active);
    if (!body) return;
    if (active && active !== this.doc.body && active !== this.doc.documentElement && !this.bodiesEl.contains(active)) return;
    if (active && body.contains(active)) return;
    this.#focusActive();
  }

  // ---- history ------------------------------------------------------------------------------------------------------------------------

  /**
   * Back: the previous entry of the browser's history (the popstate that follows restores it). A panel with a private history of its own
   * (the optional `goBack()` seam, returning true when it handled the key) is asked first. False, and the status line says why, when there is nowhere to go —
   * the keys never leave the page; the browser's own Back button does, as it always does.
   */
  back() {
    const panel = this.#panels.get(this.#active);
    try { if (panel?.goBack?.()) return true; } catch (e) { console.error(e); }
    if (this.#pop('back')) return true;
    this.status.set('nothing to go back to', { timeout: 4000 });
    return false;
  }

  forward() {
    const panel = this.#panels.get(this.#active);
    try { if (panel?.goForward?.()) return true; } catch (e) { console.error(e); }
    if (this.#nav && this.#live && (this.#index < this.#max || !this.#maxKnown)) {
      this.#flush();
      this.#gesture = 'forward';
      const at = this.#index;
      this.#nav.forward();
      // After a reload the entries past this one are the browser's to know: when Forward goes nowhere, say so, and know it from then on.
      if (at >= this.#max) {
        clearTimeout(this.#forwardTimer);
        this.#forwardTimer = setTimeout(() => {
          if (this.#index !== at || this.#destroyed.signal.aborted) return;
          this.#maxKnown = true;
          this.#gesture = null;
          this.status.set('nothing to go forward to', { timeout: 4000 });
        }, 400);
      }
      return true;
    }
    this.status.set('nothing to go forward to', { timeout: 4000 });
    return false;
  }

  // One entry back, if there is one of this page's; the popstate does the rest. `gesture` tells the panel what the reader pressed.
  #pop(gesture) {
    if (!this.#nav || !this.#live || this.#index <= 0) return false;
    this.#flush();
    this.#gesture = gesture;
    this.#nav.back();
    return true;
  }

  // ---- the entries ----------------------------------------------------------------------------------------------------------------------
  //
  // An entry is { wfdbx: 1, i, tab, state, via, run, prev }: its index in this page's run of entries, the panel it belongs to and that
  // panel's snapshot (plain data), what pushed it (`via`: a run of pushes with the same `via` is one entry — a left-list walk in Tables),
  // how many entries of the same panel lie unbroken behind it (`run`), and the entry behind it as { tab, state } (what ESC compares with
  // after a reload, when this page no longer holds the entries it wrote). Its URL is the page's own, with the hash urlstate.toHash names.

  #snapshotOf(name) {
    let state;
    try { state = this.#panels.get(name)?.snapshot?.(); } catch (e) { console.error(e); state = undefined; }
    return plain(state);
  }

  #write(mode, entry) {
    const full = { wfdbx: 1, ...entry };
    if (mode === 'push') for (const k of [...this.#entries.keys()]) if (k > full.i) this.#entries.delete(k);
    this.#entries.set(full.i, full);
    // Bounded: the page remembers the entries nearest this one; older ones are still the browser's (and carry their own state).
    if (this.#entries.size > MAX_REMEMBERED_ENTRIES) {
      for (const k of [...this.#entries.keys()].sort((a, b) => Math.abs(b - full.i) - Math.abs(a - full.i))) {
        if (this.#entries.size <= MAX_REMEMBERED_ENTRIES) break;
        this.#entries.delete(k);
      }
    }
    if (!this.#nav) return;
    const loc = this.doc.defaultView?.location;
    const hash = urlstate.toHash(full.tab, full.state);
    const url = loc ? `${loc.pathname}${loc.search}${hash}` : undefined;
    try {
      if (mode === 'push') this.#nav.pushState(full, '', url); else this.#nav.replaceState(full, '', url);
    } catch (e) {
      // A page that may not write its address (a sandboxed frame) still keeps its entries, without a URL.
      try { if (mode === 'push') this.#nav.pushState(full, ''); else this.#nav.replaceState(full, ''); } catch { /* nothing more to do */ }
    }
    try { this.#onAddress?.(hash); } catch (e) { console.error(e); }
  }

  #pushEntry(name, via) {
    const prev = this.#entries.get(this.#index) ?? null;
    const i = this.#index + 1;
    this.#write('push', {
      i, tab: name, state: this.#snapshotOf(name), via: via ?? null,
      run: prev && prev.tab === name ? (prev.run ?? 0) + 1 : 0,
      prev: prev ? { tab: prev.tab, state: prev.state } : null,
    });
    this.#index = this.#max = i;
    this.#maxKnown = true;
    this.#scheduleUpdate();
  }

  // The current entry, rewritten NOW with where the active panel is (the place a jump is leaving; the place Back is leaving).
  #commit() { this.#flush(); }

  // At most one rewrite per UPDATE_MS however fast the caret moves (browsers refuse a page that rewrites its entry hundreds of times a second).
  #scheduleUpdate() {
    if (this.#updateTimer || !this.#live) return;
    this.#updateTimer = setTimeout(() => { this.#updateTimer = 0; this.#flush(); }, UPDATE_MS);
  }

  #flush() {
    clearTimeout(this.#updateTimer);
    this.#updateTimer = 0;
    if (!this.#live || this.#silentPops > 0 || !this.#active || this.#destroyed.signal.aborted) return;
    const current = this.#entries.get(this.#index);
    // A jump in progress (the new panel shown, its entry not yet pushed) must not write the new panel into the old panel's entry.
    if (current && current.tab !== this.#active) return;
    const state = this.#snapshotOf(this.#active);
    if (current && JSON.stringify(current.state) === JSON.stringify(state)) return;
    this.#write('replace', { ...(current ?? { i: this.#index, via: null, run: 0, prev: null }), tab: this.#active, state });
  }

  #panelPush(name, { via = null } = {}) {
    if (!this.#live || this.#restoring > 0 || this.#jumping || name !== this.#active) return false;
    const current = this.#entries.get(this.#index);
    if (via && current?.via === via && current.tab === name) { this.#scheduleUpdate(); return false; }
    this.#commit();
    this.#pushEntry(name, via);
    return true;
  }

  #panelUpdate(name) {
    if (name === this.#active) this.#scheduleUpdate();
  }

  #previousEntry() {
    return this.#entries.get(this.#index - 1) ?? this.#entries.get(this.#index)?.prev ?? null;
  }

  #depth(name, dir) {
    let n = 0;
    if (dir < 0) {
      const here = this.#entries.get(this.#index);
      if (here && here.tab === name && Number.isInteger(here.run)) return here.run;
      for (let k = this.#index - 1; k >= 0 && this.#entries.get(k)?.tab === name; --k) ++n;
      return n;
    }
    for (let k = this.#index + 1; k <= this.#max && this.#entries.get(k)?.tab === name; ++k) ++n;
    return n;
  }

  // ESC's one step for a panel (Common §5.3 step 2). When the entry behind this one is the context `target` names (the collapse was a pushed
  // entry, the layer was), ESC IS Back: pop, and the popstate restores it — so the arrow and the key do the same thing. When it is not (a
  // page opened cold on a collapsed view, a scope type carried to another index), `apply()` puts target on screen and this entry is
  // rewritten. `silent`: apply() has already run (the note a click closed): pop without restoring, then rewrite the entry popped to.
  #unwind(name, target, { apply = null, silent = false } = {}) {
    const prev = this.#previousEntry();
    const matches = this.#live && !!this.#nav && name === this.#active && this.#index > 0 && prev && prev.tab === name
      && urlstate.contextKey(name, plain(prev.state)) === urlstate.contextKey(name, plain(target));
    if (!matches) {
      apply?.();
      this.#panelUpdate(name);
      return false;
    }
    if (silent) {
      apply?.();
      clearTimeout(this.#updateTimer);
      this.#updateTimer = 0;
      ++this.#silentPops;
      clearTimeout(this.#silentTimer);
      this.#silentTimer = setTimeout(() => { this.#silentPops = 0; }, 1000);   // a popstate that never came does not stop every later write
      this.#nav.back();
      return true;
    }
    this.#flush();
    this.#gesture = 'escape';
    this.#nav.back();
    return true;
  }

  #onPopState(e) {
    if (!this.#live || this.#destroyed.signal.aborted) return;
    clearTimeout(this.#updateTimer);   // a rewrite still pending belongs to the entry just left, which can no longer be written
    this.#updateTimer = 0;
    clearTimeout(this.#forwardTimer);
    const gesture = this.#gesture;
    this.#gesture = null;
    const entry = isEntry(e.state) ? e.state : null;
    if (!entry) { this.#fromAddress(); return; }
    if (this.#silentPops > 0) {
      --this.#silentPops;
      this.#index = entry.i;
      this.#entries.set(entry.i, entry);
      this.#flush();
      return;
    }
    const leavingTab = this.#active;
    const leaving = this.#snapshotOf(leavingTab);
    // The browser's own Back (its button, the mouse) comes with no warning, so the entry being left may not have had its last rewrite (a caret
    // step 100 ms ago). What it was is kept here, and a return to it puts THAT back and writes it into the entry then.
    const left = this.#entries.get(this.#index);
    if (left && left.tab === leavingTab && JSON.stringify(left.state) !== JSON.stringify(leaving)) {
      this.#entries.set(this.#index, { ...left, state: leaving, unwritten: true });
    }
    const known = this.#entries.get(entry.i);
    const arrived = known?.unwritten && known.tab === entry.tab ? known : entry;
    const direction = entry.i < this.#index ? 'back' : 'forward';
    this.#index = entry.i;
    if (entry.i > this.#max) this.#max = entry.i;
    if (arrived !== entry) {
      const { unwritten, ...full } = arrived;
      this.#write('replace', full);
    } else this.#entries.set(entry.i, entry);
    this.#restoreEntry(arrived.tab, arrived.state, { from: leavingTab === arrived.tab ? leaving : null, direction, gesture: gesture ?? direction });
  }

  // The address changed under the page (the reader edited the hash, an in-page link set it): the browser made a new entry with no state of
  // ours. What its hash names is put on screen and the entry becomes one of ours.
  #fromAddress() {
    const named = urlstate.parse(this.doc.defaultView?.location?.hash ?? '');
    const prev = this.#entries.get(this.#index) ?? null;
    this.#index += 1;
    this.#max = this.#index;
    this.#maxKnown = true;
    if (named && this.#bodies.has(named.tab)) this.#restoreEntry(named.tab, named.state, { from: null, direction: 'forward', gesture: 'address' });
    const tab = this.#active;
    this.#write('replace', {
      i: this.#index, tab, state: named?.tab === tab && named.state !== undefined ? plain(named.state) : this.#snapshotOf(tab), via: null,
      run: prev?.tab === tab ? (prev.run ?? 0) + 1 : 0, prev: prev ? { tab: prev.tab, state: prev.state } : null,
    });
    this.#scheduleUpdate();
  }

  #onHashChange() {
    // A popstate for the same change has already made the entry ours; a browser that sends only hashchange is handled here.
    if (this.#live && !this.#destroyed.signal.aborted && !isEntry(this.#nav?.state)) this.#fromAddress();
  }

  #restoreEntry(tab, state, info) {
    if (!this.#bodies.has(tab)) return;
    ++this.#restoring;
    try { this.#activate(tab); } catch (e) { console.error(e); } finally { --this.#restoring; }
    const panel = this.#panels.get(tab);
    if (!panel) this.#landing = { tab, state };   // still loading: handed over when it mounts
    else this.#restoreInto(panel, state, info);
    this.#settleFocus();
  }

  #restoreInto(panel, state, info) {
    if (state === undefined) return;
    ++this.#restoring;
    try { panel.restore?.(state, info); } catch (e) { console.error(e); } finally { --this.#restoring; }
  }

  /**
   * F2 / Ctrl+S: a NEW search, scoped by the active panel (Common §6.1; the model's New Search, «SCOPED BY WHATEVER IS ON TOP»). The panel
   * says where it stands through its `searchScope` member — a function returning `{ scope, query }`, or null for an unscoped search. The
   * Search panel answers these keys itself while it is showing (it keeps its own list of earlier searches), so this runs from elsewhere.
   */
  newSearch() {
    // (2026-11-11) A STORE WITH NO DOCUMENTS has nothing for the corpus's search to find: its records are in tables, searched as logs (the model's
    // ExplorerApp.NewSearch; docs/LOG_QUERY_LANGUAGE.md).
    if (this.session && Array.isArray(this.session.types) && this.session.types.length === 0 && this.session.tables && this.#panels.has('search')) { this.show('search'); this.#focusActive(); return undefined; }
    const panel = this.#panels.get(this.#active);
    let scope = null;
    let query = '';
    try {
      const where = typeof panel?.searchScope === 'function' ? panel.searchScope() : null;
      if (where && typeof where === 'object') { scope = where.scope ?? null; query = typeof where.query === 'string' ? where.query : ''; }
    } catch (e) { console.error(e); }
    return this.search.open({ scope, query });
  }

  // ---- keys -------------------------------------------------------------------------------------------------------------------------

  /** Opens the keys page (F1, `?`, the top bar's `?`): a modal dialog, not a history entry (Common §9.3). */
  showKeys() { this.keysPage.open(); }

  // The store's about lines, under the keys (the model's Help ▸ About).
  #about() {
    const s = this.session;
    if (!s) return this.error ? `WebAtomicFileDatabaseExplorer — no store is open: ${this.error?.message ?? this.error}` : 'WebAtomicFileDatabaseExplorer';
    const stats = s.stats ?? {};
    const lines = [`WebAtomicFileDatabaseExplorer — ${s.name}`, 'a AtomicFileDatabase store'];
    const counts = [];
    if (Number.isFinite(stats.documents)) counts.push(count(stats.documents, 'document'));
    if (Number.isFinite(stats.pieces)) counts.push(count(stats.pieces, 'piece'));
    if (counts.length) lines.push(counts.join(' · '));
    return lines.join('\n');
  }

  // F1 is the shell's before anything else's: the keys page, and never the browser's own help. While the page is open it is modal for the
  // keyboard too — no key reaches a panel or the shell's own listener (an ESC that closes it must not also pop); its own keys are the browser's.
  #onKeyCapture(e) {
    if (e.key === 'F1' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) this.keysPage.toggle();
      return;
    }
    if (this.keysPage.isOpen) e.stopImmediatePropagation();
  }

  #onKeyDown(e) {
    if (e.defaultPrevented || e.isComposing) return;
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    // Tab switching belongs to the shell whichever panel has focus. e.code as well as e.key: on some layouts Alt changes the character.
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const digit = /^Digit([1-9])$/.exec(e.code ?? '')?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
      if (digit) {
        const target = [...this.#bodies.keys()][Number(digit) - 1];
        if (target) { e.preventDefault(); this.show(target); this.#focusActive(); return; }
      }
    }
    // F2 / Ctrl+S: a new search (Ctrl+S also keeps the browser's save dialog shut). A panel that answers them itself (Tables, to pass its
    // own scope; Search, which keeps its earlier searches) takes them first and preventDefault()s, so this never runs twice for one key.
    const ctrlS = (e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && !e.altKey;
    if ((e.key === 'F2' && plain) || ctrlS) {
      e.preventDefault();
      if (this.#active === 'search' && this.#panels.has('search')) this.#focusActive();
      else this.newSearch();
      return;
    }
    const panel = this.#panels.get(this.#active);
    let handled = false;
    try { handled = !!panel?.onKey?.(e); } catch (err) { console.error(err); }
    if (handled) { e.preventDefault(); return; }
    if (e.defaultPrevented) return;
    // ESC the panel declined POPS (Common §5.3 step 3): one entry back — the same as the browser's Back — and with no previous entry nothing
    // happens and nothing is said (a page has nothing to quit).
    if (e.key === 'Escape' && plain) { if (this.#pop('escape')) e.preventDefault(); return; }
    // `?` a panel declined, outside a field: the keys page (in a field it is a character of what is typed).
    if (e.key === '?' && !e.altKey && !e.ctrlKey && !e.metaKey && !isEditable(e.target)) { e.preventDefault(); this.showKeys(); return; }
    const back = (e.key === 'Backspace' && plain && !isEditable(e.target)) || (e.key === 'ArrowLeft' && e.altKey && !e.ctrlKey && !e.metaKey);
    const forward = e.key === 'ArrowRight' && e.altKey && !e.ctrlKey && !e.metaKey;
    if (back || forward) { e.preventDefault(); if (back) this.back(); else this.forward(); }
  }
  // The mouse's back and forward buttons are the browser's own Back and Forward: nothing to map (a popstate comes either way).

  #focusActive() {
    const panel = this.#panels.get(this.#active);
    try { if (panel?.focus) { panel.focus(); return; } } catch (e) { console.error(e); }
    this.tabStrip.tabs.get(this.#active)?.focus();
  }

  // ---- helpers panels share ------------------------------------------------------------------------------------------------------

  /**
   * The URL of an asset a document refers to (a picture), resolved as the model resolves it (src/web/core/assets.js: the target against the
   * document's FOLDER, `..` only while it stays inside the corpus root) under `corpusUrl`. An http(s) target is itself. Null for anything
   * else — a target that leaves the corpus, a page with no corpus URL, `javascript:` / `data:` / `file:` — which is never followed.
   * @param {string|null} documentPath  the document's path relative to the corpus root (`session.documentPath`, an Entry's `path`)
   * @param {string} target             the target as written
   * @returns {string|null}
   */
  assetUrl(documentPath, target) {
    if (typeof target !== 'string' || target.trim().length === 0) return null;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(target.trim());
    // A drive letter (`C:`) is a path, not a scheme (PieceLinks.Read).
    if (scheme && scheme[1].length > 1) return /^https?$/i.test(scheme[1]) ? safeUrl(target.trim()) : null;
    const where = this.resolvePicture(documentPath, target);
    return where.kind === 'url' ? where.url : null;
  }

  /**
   * Where one picture is, without fetching anything: `{kind: 'url', path, name, url}` under the corpus URL, `{kind: 'local', path, name}` in
   * the folder the reader chose, `{kind: 'none', path, name, reason}` when this page has neither, or `{kind: 'refused', shown, reason}` for a
   * target outside the corpus (named, never fetched).
   * @param {string|null} documentPath @param {string} target
   */
  resolvePicture(documentPath, target) {
    const sourceRoot = this.session?.sourceRoot ?? null;
    const r = resolveAsset(documentPath, target, { sourceRoot });
    if (!r.ok) return { kind: 'refused', shown: r.shown, reason: r.reason };
    // A store that holds blobs is where the picture is: its record is found (and its blob fetched) only when the glyph nears the screen.
    if (this.session?.hasBlobs) return { kind: 'store', path: r.path, name: r.name };
    if (this.corpusUrl) {
      try { return { kind: 'url', path: r.path, name: r.name, url: assetHref(new URL(this.corpusUrl, this.doc.baseURI), r.path) }; } catch { /* not a URL: as if none */ }
    }
    if (this.pictureSource) return { kind: 'local', path: r.path, name: r.name };
    return {
      kind: 'none', path: r.path, name: r.name,
      reason: sourceRoot ? `the pictures are in ${folderName(sourceRoot)}, which this page has not been given` : "the corpus's own files are not served to this page",
    };
  }

  /**
   * Where a picture's BYTES are, for a store that holds files' copies (resolvePicture said `store`): the picture's record at its corpus path
   * (session.entryAtPath: the reverse FsPath walk), then where its copy is shown from (fileSource: session.blobSource, and the media service
   * worker for one too long to hold) — `{kind: 'url', url, blob}` (a URL an <img> fetches directly) or `{kind: 'file', file, blob}` (the bytes, for
   * an object URL), `blob` being the copy's path. A record with NO copy (its sync kept none) falls back to the corpus URL, then the chosen pictures
   * folder; else `{kind: 'none', reason}`.
   * @param {string} path  corpus-relative, '/'-separated
   */
  async locatePicture(path, signal) {
    const session = this.session;
    let entry = null;
    try { entry = await session?.entryAtPath?.(path, { signal }) ?? null; } catch (e) { if (e?.name === 'AbortError') throw e; }
    let held = null;
    if (entry?.blob) {
      held = await this.fileSource(entry.blob, signal);
      if (held.kind !== 'none') return held;
    }
    if (this.corpusUrl) {
      try { return { kind: 'url', url: assetHref(new URL(this.corpusUrl, this.doc.baseURI), path), blob: null }; } catch { /* not a URL: as if none */ }
    }
    if (this.pictureSource) {
      const file = await this.pictureFile(path, signal);
      return file ? { kind: 'file', file, blob: null } : { kind: 'none', reason: 'the chosen folder has no such file' };
    }
    if (!entry) return { kind: 'none', reason: 'the store has no such file' };
    if (held) return { kind: 'none', reason: held.reason };
    return { kind: 'none', reason: 'the store holds no copy of it (synced before pictures were stored in the database: re-sync to include them)' };
  }

  /**
   * Where the bytes of the file the store holds at `blobPath` (an entry's `blob`) are shown from, as session.blobSource says: `{kind: 'url', url}` (a
   * URL the element loads itself, ranges and all: the server's file route, or this page's media service worker for a file too long to hold),
   * `{kind: 'file', file}` (a Blob, for an object URL the caller owns), or `{kind: 'none', reason}`.
   * @param {string} blobPath
   */
  async fileSource(blobPath, signal) {
    const session = this.session;
    let where = null;
    try { where = await session?.blobSource?.(blobPath, { signal }) ?? null; } catch (e) { if (e?.name === 'AbortError') throw e; return { kind: 'none', reason: e?.message ?? String(e), blob: blobPath }; }
    if (!where) return { kind: 'none', reason: 'the store holds no such file', blob: blobPath };
    if (where.file) return { kind: 'file', file: where.file, blob: blobPath, retryAsFile: false };
    if (where.url) return { kind: 'url', url: new URL(where.url, this.doc.baseURI).href, blob: blobPath, retryAsFile: false };
    // Too long to hold: the media service worker answers the element's range requests from the chunks (src/web/core/media.js), where one can run.
    const info = where.stream;
    if (await this.media.start()) {
      const url = this.media.urlFor(session, blobPath, { length: info.length, type: info.type ?? info.mediaType });
      if (url) return { kind: 'url', url, blob: blobPath, retryAsFile: false, streamed: true };
    }
    return { kind: 'none', reason: `it is ${info.length} bytes, more than this page holds at once, and this page cannot stream it (no service worker here: a page from file:// or in the sandboxed frame)`, blob: blobPath };
  }

  /** One picture from the local pictures folder, as a File (a reference, not its bytes), or null when it is not there. */
  async pictureFile(path, signal) {
    const source = this.pictureSource;
    if (!source || typeof path !== 'string' || !path) return null;
    const segments = path.split('/');
    if (typeof source.file === 'function') return source.file(segments, signal);
    const bytes = await source.read(segments, signal);
    return bytes ? new Blob([bytes]) : null;
  }

  /** Tears the shell down: panels disposed, listeners removed, every outstanding signal aborted. */
  destroy() {
    this.#destroyed.abort();
    this.media.dispose();
    registryListeners.delete(this.#onRegister);
    this.doc.removeEventListener('keydown', this.#keyListener);
    this.doc.removeEventListener('keydown', this.#keyCapture, true);
    this.keysPage.dispose();
    this.doc.defaultView?.removeEventListener('popstate', this.#popListener);
    this.doc.defaultView?.removeEventListener('hashchange', this.#hashListener);
    clearTimeout(this.#updateTimer);
    clearTimeout(this.#forwardTimer);
    clearTimeout(this.#silentTimer);
    this.#live = false;
    for (const panel of this.#panels.values()) { try { panel.deactivate?.(); panel.dispose?.(); } catch (e) { console.error(e); } }
    this.#panels.clear();
    this.#picturesOffer?.destroy();
    this.#pictureListeners.clear();
  }
}

/** A folder path as a person reads it: no trailing separator (the exe records C:\…\CorpusL\ as synced). */
function folderName(p) { return String(p ?? '').replace(/(?<=[^:\\/])[\\/]+$/, ''); }

function safeUrl(s) { try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; } }

function count(n, noun) { return `${Number(n).toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`; }

/** An entry this shell wrote (history.state). */
function isEntry(s) { return !!s && typeof s === 'object' && s.wfdbx === 1 && typeof s.tab === 'string'; }

// A snapshot as history.state keeps it: plain data (structured-clone safe), undefined when there is none.
function plain(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
}

/**
 * @typedef {object} PanelContext   what a panel factory receives (frozen)
 * @property {string} name                       the panel's registered name
 * @property {string} title                      its tab title
 * @property {import('../../session/session.js').Session} session   the open session (src/session/session.js) — the ONLY way to the data
 * @property {Explorer} explorer                 the facade: explorer.documents.openAt(id), explorer.search.open(...), explorer.show(name)
 * @property {StatusLine} status                 set(text, {tone, timeout}) / clear() / busy(promise, label) / destination(text)
 * @property {typeof TypeAndPickKeys} keys       the field-over-a-list key routing helper
 * @property {string} corpusUrl                  where the corpus's own files (images) are served
 * @property {string} dataUrl                  the store folder the session was opened from
 * @property {HTMLElement} element               the tab body the panel lives in (the shell puts panel.element here)
 * @property {AbortSignal} signal                aborted when the Explorer is destroyed
 * @property {() => boolean} isActive
 * @property {() => boolean} show                shows this panel (a jump)
 * @property {(key?: string) => AbortSignal} latest   a fresh signal that aborts the previous one handed out under the same key
 * @property {(promise: Promise<any>, label?: string) => Promise<any>} busy
 * @property {(documentPath: string, target: string) => string|null} assetUrl
 * @property {object} pictures                   where the corpus's pictures are (Explorer#pictures): resolve / file / kind / onChange
 * @property {object} history                    this panel's side of the browser history: push({via}) BEFORE a jump changes anything,
 *                                               update() when the context moved in place, unwind(target, {apply, silent}) for an ESC step,
 *                                               back(), forward(), canGoBack, depth, forwardDepth, restoring (README.md, History)
 *
 * @typedef {object} Panel          what a factory returns
 * @property {HTMLElement} [element]             mounted into ctx.element (omit when the panel built into ctx.element itself)
 * @property {() => void} [activate]             the tab became visible
 * @property {() => void} [deactivate]           the tab was hidden
 * @property {(e: KeyboardEvent) => boolean} [onKey]   every key while active, except the shell's Alt+1/2/3 and F2; true = consumed
 * @property {() => boolean} [goBack]            a PRIVATE history kept beside the browser's (legacy); true if it moved. The three panels have none
 * @property {() => boolean} [goForward]
 * @property {() => any} [snapshot]              this panel's context as plain data: its history entry's state (and, via urlstate.js, its hash)
 * @property {(state: any, info?: {from: any, direction: string|null, gesture: string}) => void} [restore]   an entry put back (Back, Forward, a reload, a link)
 * @property {(method: string, args: any[]) => void} [enterFromOutside]   a facade call from elsewhere is about to run
 * @property {() => void} [focus]                put focus where typing should go (after Alt+N / F2)
 * @property {object} [api]                      the methods explorer.<name>.<method>(...) forwards to
 * @property {() => void} [dispose]
 */
