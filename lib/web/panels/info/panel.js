/**
 * <pitch>
 * The Database info panel (port of the model's StoreInfoView): one page that answers "what is this store?" -- what someone called it, what it holds,
 * how big it is and how well it packs, how old it is -- so a reader who opens a store they were handed learns what it is before reading any of it.
 * </pitch>
 * <pledge>
 * On activation it shows the cheap facts as soon as they are read (src/session/storefacts.js `gatherFacts`: the stored title and description or the
 * defaults, where the store is, its source roots, tables, indexes and kept text indexes) and starts the census in the background (`takeCensus`: the
 * size by area and kind, and the dates, where the session can list its store; "not available here" where it cannot). The two scans that read the whole
 * store run ONLY when asked, by their buttons or the keys `s` (read every record: files, documents, pieces, the source size and with it the compression
 * ratio, and the words the top-level headings use most) and `c` (count the terms and postings in every index); each says how far it has got while it
 * runs. LEAVING THE PAGE CANCELS every step still running -- another tab, Back, Alt+digit, a facade call that shows another panel -- so a scan of a
 * large store never outlives the page that asked for it; the status line says "database info: scan stopped", and the scan's line says how to run it
 * again. A later activation reads the cheap facts and the census again; a cancelled scan runs again only when asked. Asking for a scan that is running
 * restarts it (the latest request wins). `r` (and its button) reads everything again. A step that fails says so on its own line and leaves the others
 * standing. `e` says where the title and description are edited: the web explorer writes nothing to a store. Everything shown from the store (a
 * title, a description, a table or path name) is text, never markup.
 * </pledge>
 * <plan>
 * One AbortController for the page, made on activation and aborted on leaving; each scan has its own, aborted with the page's (an abort listener) or by
 * a restart. Results arriving for an aborted controller are dropped. The page is redrawn whole from `infoModel` whenever a step finishes or reports, at
 * most every PROGRESS_MS for progress; it is a few dozen rows, so the DOM stays small.
 * </plan>
 */

import { registerPanel } from '../../shell/explorer.js';
import { addStylesheet } from '../../shell/stylesheet.js';
import { gatherFacts, takeCensus, scanSources, countTerms, infoModel, countText } from '../../../session/storefacts.js';

/** The least time between two redraws for progress (StoreInfoView.ProgressInterval). */
export const PROGRESS_MS = 250;
const cssHref = new URL('./info.css', import.meta.url).href;

const SOURCES_ASK = 'press s (or "read every record") for files, documents, the source size and the compression ratio';
const TERMS_ASK = 'press c (or "count terms") to count the terms in every index';

registerPanel('info', (ctx) => {
  const doc = ctx.element.ownerDocument;
  addStylesheet(doc, cssHref);
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  const root = el('div', 'info');
  root.tabIndex = 0;
  root.setAttribute('aria-label', 'database info: s reads every record, c counts terms, r reloads');
  const bar = el('div', 'info-bar');
  const button = (cls, label, title) => { const b = el('button', `cf-button ${cls}`, label); b.type = 'button'; b.title = title; return b; };
  const scanButton = button('info-scan-sources', 'read every record', 'files, documents, the source size and the compression ratio (s); leaving the page stops it');
  const termsButton = button('info-count-terms', 'count terms', 'the terms and postings in every index (c); leaving the page stops it');
  const reloadButton = button('info-reload', 'reload', 'read everything again (r)');
  bar.append(scanButton, termsButton, reloadButton);
  const body = el('div', 'info-body');
  root.append(bar, body);
  ctx.element.append(root);

  /** The page's controller: aborted on leaving, which aborts every step. */
  let page = null;
  let sourceScan = null;
  let termScan = null;
  let facts = null;
  let census = null;
  let storedBytes = null;
  let censusDone = false;
  let sources = null;
  let terms = null;
  let failure = null;
  const pending = {};
  let lastProgress = 0;
  let progressTimer = null;
  /** What the last leaving did, for tests: 'stopped' when it cancelled a scan. */
  let lastLeave = null;

  const session = () => ctx.session ?? null;

  function render() {
    clearTimeout(progressTimer);
    progressTimer = null;
    const nodes = [];
    if (!facts) nodes.push(el('p', 'info-loading', failure ?? 'reading the store…'));
    else {
      if (failure) nodes.push(el('p', 'info-failure', failure));
      const model = infoModel(facts, { census, storedBytes, sources, terms, pending });
      const title = el('h2', 'info-title', model.title);
      if (model.titleIsDefault) title.append(el('span', 'info-default', 'default title'));
      const description = el('p', 'info-description', model.description);
      if (model.descriptionIsDefault) description.append(el('span', 'info-default', 'default description'));
      nodes.push(title, description);
      for (const section of model.sections) {
        const s = el('section', 'info-section');
        s.dataset.section = section.name.toLowerCase().replace(/[^a-z]+/g, '-');
        s.append(el('h3', 'info-heading', section.name));
        const table = el('table', 'info-rows cf-mono');
        for (const row of section.rows) {
          const tr = el('tr');
          tr.append(el('th', 'info-label', row.label), el('td', 'info-value', row.value), el('td', 'info-note', row.note));
          table.append(tr);
        }
        s.append(table);
        nodes.push(s);
      }
    }
    body.replaceChildren(...nodes);
    scanButton.textContent = sourceScan ? 'stop reading records' : 'read every record';
    termsButton.textContent = termScan ? 'stop counting terms' : 'count terms';
    scanButton.disabled = termsButton.disabled = !facts;
    root.dataset.busy = String(!!(page && (!censusDone || sourceScan || termScan)));
    markScans();
  }

  /** Each scan's state on the element (`data-sources`, `data-terms`: running, done, stopped or idle), readable while the page is hidden: a facade
   * call would show the page again. */
  function markScans() {
    const of = (running, result, text) => (running ? 'running' : result ? 'done' : String(text ?? '').startsWith('stopped') ? 'stopped' : 'idle');
    root.dataset.sources = of(sourceScan, sources, pending.sources);
    root.dataset.terms = of(termScan, terms, pending.terms);
  }

  /** Redraws for progress, at most every PROGRESS_MS (the latest progress is drawn when the interval is up). */
  function progress() {
    const now = Date.now();
    if (now - lastProgress >= PROGRESS_MS) { lastProgress = now; render(); return; }
    progressTimer ??= setTimeout(() => { lastProgress = Date.now(); render(); }, PROGRESS_MS - (now - lastProgress));
  }

  const live = (controller) => controller && !controller.signal.aborted;

  /** Cancels every step still running (the Pledge: leaving the page). */
  function cancelAll() {
    const scanning = !!(sourceScan || termScan);
    sourceScan?.abort();
    termScan?.abort();
    page?.abort();
    sourceScan = termScan = page = null;
    clearTimeout(progressTimer);
    progressTimer = null;
    if (scanning) {
      if (!sources) pending.sources = 'stopped when the page was left; press s to read every record again';
      if (!terms) pending.terms = 'stopped when the page was left; press c to count the terms again';
      ctx.status?.set?.('database info: scan stopped');
      lastLeave = 'stopped';
    }
    root.dataset.busy = 'false';
    markScans();
  }

  /** Cancels everything and reads the cheap facts and the census again; the scans' results go with them. `keepStopped`: a scan stopped by leaving
   * still says so (an activation), rather than the plain invitation. */
  function reload(keepStopped = false) {
    cancelAll();
    const stopped = (text) => keepStopped && typeof text === 'string' && text.startsWith('stopped when the page was left');
    const controller = new AbortController();
    page = controller;
    facts = census = storedBytes = sources = terms = failure = null;
    censusDone = false;
    pending.census = 'listing the store…';
    if (!stopped(pending.sources)) pending.sources = SOURCES_ASK;
    if (!stopped(pending.terms)) pending.terms = TERMS_ASK;
    render();
    load(controller);
  }

  /** The address the page opened, absolute; null (the session's own) for a local folder or anything that is not a URL. */
  function locationOf(dataUrl) {
    if (!dataUrl) return null;
    try { return new URL(dataUrl, doc.baseURI).href; } catch { return null; }
  }

  async function load(controller) {
    const signal = controller.signal;
    const s = session();
    if (!s) { failure = 'no database is open'; render(); return; }
    try {
      const gathered = await gatherFacts(s, { signal, location: locationOf(ctx.dataUrl) });
      if (!live(controller)) return;
      facts = gathered;
      render();
      const counted = await takeCensus(s, { signal, onProgress: (objects) => { if (live(controller)) { pending.census = `listing the store… ${countText(objects)} objects`; progress(); } } });
      if (!live(controller)) return;
      census = counted.census;
      storedBytes = counted.storedBytes;
      censusDone = true;
      if (!census) pending.census = 'not available here: this store is read from a host that does not list its objects';
      render();
    } catch (e) {
      if (e?.name === 'AbortError' || !live(controller)) return;   // the page was left or reloaded; the newer load owns the page
      censusDone = true;
      if (!facts) failure = `could not read the store: ${e?.message ?? e}`;
      pending.census = `could not list the store: ${e?.message ?? e}`;
      render();
    }
  }

  /** A scan's controller, aborted with the page's: LINKED, so leaving the page stops the scan whatever else happens. */
  function linkedToPage(previous) {
    previous?.abort();
    const controller = new AbortController();
    if (!page || page.signal.aborted) controller.abort();
    else page.signal.addEventListener('abort', () => controller.abort(), { once: true, signal: controller.signal });
    return controller;
  }

  function startSourceScan() {
    if (!facts || !page) { ctx.status?.set?.("the store's facts are still loading"); return; }
    const controller = sourceScan = linkedToPage(sourceScan);
    pending.sources = 'reading every record… (leave the page to stop)';
    render();
    (async () => {
      try {
        const tally = await scanSources(session(), { signal: controller.signal, onProgress: (records) => {
          if (live(controller)) { pending.sources = `reading every record… ${countText(records)} so far (leave the page to stop)`; progress(); }
        } });
        if (!live(controller)) return;
        sources = tally;
      } catch (e) {
        if (e?.name === 'AbortError' || !live(controller)) return;
        pending.sources = `the record scan failed: ${e?.message ?? e}`;
      }
      if (sourceScan === controller) sourceScan = null;
      render();
    })();
  }

  function startTermCount() {
    if (!facts || !page) { ctx.status?.set?.("the store's facts are still loading"); return; }
    const controller = termScan = linkedToPage(termScan);
    pending.terms = 'counting terms… (leave the page to stop)';
    render();
    (async () => {
      try {
        const tally = await countTerms(session(), facts, { signal: controller.signal, onProgress: (count, index) => {
          if (live(controller)) { pending.terms = `counting terms… ${countText(count)} so far, in ${index} (leave the page to stop)`; progress(); }
        } });
        if (!live(controller)) return;
        terms = tally;
      } catch (e) {
        if (e?.name === 'AbortError' || !live(controller)) return;
        pending.terms = `the term count failed: ${e?.message ?? e}`;
      }
      if (termScan === controller) termScan = null;
      render();
    })();
  }

  /** A running scan's button stops it (the page stays); an idle one starts it. */
  function toggle(which) {
    const running = which === 'sources' ? sourceScan : termScan;
    if (!running) { (which === 'sources' ? startSourceScan : startTermCount)(); return; }
    running.abort();
    if (which === 'sources') { sourceScan = null; pending.sources = `stopped; ${SOURCES_ASK}`; } else { termScan = null; pending.terms = `stopped; ${TERMS_ASK}`; }
    render();
  }

  function onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey) return false;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ''))) return false;
    switch (e.key) {
      case 's': case 'S': startSourceScan(); return true;
      case 'c': case 'C': startTermCount(); return true;
      case 'r': case 'R': lastLeave = null; reload(); return true;
      case 'e': case 'E': ctx.status?.set?.('the web explorer writes nothing to a store: the title and description are edited in the console explorer (Database ▸ Properties…)'); return true;
      default: return false;
    }
  }

  scanButton.addEventListener('click', () => toggle('sources'));
  termsButton.addEventListener('click', () => toggle('terms'));
  reloadButton.addEventListener('click', () => { lastLeave = null; reload(); });
  render();

  return {
    element: root,
    activate() { reload(true); root.focus({ preventScroll: true }); },
    deactivate() { cancelAll(); },
    dispose() { cancelAll(); },
    focus() { root.focus({ preventScroll: true }); },
    onKey,
    snapshot() { return {}; },
    restore() {},
    api: {
      /** For tests and other panels: what is on screen and what is running. */
      state() {
        return {
          loaded: !!facts,
          censusDone,
          title: body.querySelector('.info-title')?.firstChild?.textContent ?? null,
          description: body.querySelector('.info-description')?.firstChild?.textContent ?? null,
          text: body.innerText ?? body.textContent,
          scanning: { sources: !!sourceScan, terms: !!termScan },
          done: { sources: !!sources, terms: !!terms },
          pending: { ...pending },
          lastLeave,
        };
      },
      scanSources() { startSourceScan(); },
      countTerms() { startTermCount(); },
      reload() { lastLeave = null; reload(); },
    },
  };
});
