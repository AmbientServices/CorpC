// The host page's one script (src/web/index.html, and the single-file build's entry). It is a file, not an inline script, so the page's CSP can
// hold every script to the page's own origin (SPEC.md "Where code and data come from").
//
// The page's own content (#app data-index) opens first and is then its only data; otherwise ?store=<url> names the store;
// ?corpus=<url> where its files are; ?theme=dark|light overrides the system preference; ?tab=search opens on that
// tab. A store served by something other than `web-atomic-file-database-explorer serve`: ?listing=s3|autoindex|none says how its settling band
// is listed, ?layout=ldafs|s3 overrides how its objects are addressed (detected otherwise: a local store's files, or logical paths). With no
// data named, "Open database…" reads a local folder instead (shell/host.js). window.explorer is the Explorer.
import { startHost } from './host.js';

await startHost(document.getElementById('app'));
