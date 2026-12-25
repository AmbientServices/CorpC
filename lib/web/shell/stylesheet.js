// A panel's own stylesheet, by URL (`new URL('./x.css', import.meta.url)`), added to the page once. In the single-file build
// (scripts/bundle.js → dist/explorer.html) the sheet is already in the page as `<style data-cf-href="<that URL>">`: a page opened from
// `file://` cannot load a stylesheet file beside it in every browser, and the bundle's module URLs name no real file. Either way the promise
// resolves once the rules apply (a failed load resolves too: a panel without its sheet still works, unstyled).

/**
 * @param {Document} doc
 * @param {string} href  the sheet's URL, as the panel computes it
 * @returns {Promise<void>}
 */
export function addStylesheet(doc, href) {
  const existing = [...doc.querySelectorAll('[data-cf-href]')].find((e) => e.dataset.cfHref === href);
  if (existing) return existing.tagName === 'STYLE' ? Promise.resolve() : existing.cfLoaded ?? Promise.resolve();
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.cfHref = href;
  link.cfLoaded = new Promise((resolve) => {
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => resolve(), { once: true });
  });
  doc.head.append(link);
  return link.cfLoaded;
}
