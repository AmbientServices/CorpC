// The browser library's package entry (`import { Explorer } from 'web-atomic-file-database-explorer'`): the Explorer facade, the host page's start-up, the session
// opener and everything the browser core exports, from ONE module, for a page or a bundler that consumes the package like any other.
//
// THE PANELS are imported here, statically, for their side effect (each registers itself with registerPanel at its top level). The shell
// would otherwise load them by convention with `import(new URL('<name>/panel.js', import.meta.url))` once a session opens — which a plain
// static page does fine, but which a bundler cannot follow (a computed specifier), so a bundled consumer would get "not built yet" tabs. With
// them registered first, Explorer.create mounts them and imports nothing by URL. The unbuilt host page (index.html) does not load this file,
// and nothing about the served tree changes. Their stylesheets are named `new URL('./x.css', import.meta.url)`, the form bundlers copy.

import './panels/documents/panel.js';
import './panels/tables/panel.js';
import './panels/search/panel.js';
import './panels/statistics/panel.js';
import './panels/info/panel.js';

export { Explorer, registerPanel, registeredPanels, PANELS } from './shell/explorer.js';
export { startHost } from './shell/host.js';
export { StoreOpener } from './shell/opener.js';
export * from './core/index.js';
export * as core from './core/index.js';
