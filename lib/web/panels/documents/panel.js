/**
 * <pitch>
 * The Documents panel: the reading view (view.js) registered into the shell's first tab. This file is only the seam.
 * </pitch>
 * <pledge>
 * The panel seam of src/web/shell/README.md. Its facade (`explorer.documents`): `openAt(id, { query })` opens the reading view at a place — with
 * `query` ({ text, scope }: the search a hit was opened from) in query mode (docs/BEHAVIOR.Documents.md §3.10; the option was added 2026-10-31 and
 * may be left out, as every earlier caller does); `state()`, `contents()` and `restore(state)` as below. README.md here holds every web decision
 * the view makes.
 * </pledge>
 */

import { registerPanel } from '../../shell/explorer.js';
import { DocumentsView } from './view.js';
import { addStylesheet } from '../../shell/stylesheet.js';

const STYLESHEET = new URL('./documents.css', import.meta.url).href;

// Linked once, or found inline in the single-file build (shell/stylesheet.js).
function ensureStylesheet() {
  return addStylesheet(globalThis.document, STYLESHEET);
}

registerPanel('documents', async (ctx) => {
  // The first measurement (a Middle placement) must see the panel's own layout, not the browser's defaults.
  await ensureStylesheet();
  const view = new DocumentsView(ctx);
  return {
    element: view.root,
    activate: () => view.activate(),
    deactivate: () => view.deactivate(),
    onKey: (e) => view.onKey(e),
    focus: () => view.focus(),
    // No goBack/goForward: every jump, collapse, layer and note is an entry of the browser's history (the shell's), so Back needs nothing
    // private here (Common §5.2 rule 7). snapshot/restore are that entry's state (README.md, URL and history).
    snapshot: () => view.snapshot(),
    restore: (state, info) => view.restore(state, info),
    enterFromOutside: () => view.enterFromOutside(),
    // The reading view has no search scope: F2 from here is an unscoped search (Documents §12).
    searchScope: null,
    api: {
      /** A place, caret on it, in the middle (§3.6); `options.query` puts the view in query mode (§3.10). */
      openAt: (id, options) => view.openAt(id, options),
      /** Diagnostics for tests and tools: where the caret is, the window's extent, the outline level (README.md). */
      state: () => view.state(),
      /** Diagnostics: the Contents pane as shown — its rows (id, label, depth, expanded, bold, selected), whether it shows or floats, its width. */
      contents: () => view.contentsState(),
      /** Puts a remembered screen back, as Back does ({ place: { topId, caretId, outlineLevel } }, or a snapshot); no history entry. */
      restore: (state) => view.restore(state),
    },
    dispose: () => view.dispose(),
  };
});
