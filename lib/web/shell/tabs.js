// The tab strip: one button per panel (WAI-ARIA tabs pattern — ←/→ move between tabs while the strip has focus, Enter/click selects).
// The shell owns Alt+1/2/3 and F2 globally; this is only the strip's own mouse and focus behaviour.

export class TabStrip {
  /**
   * @param {Document} doc
   * @param {(name: string) => void} onSelect
   */
  constructor(doc, onSelect) {
    this.doc = doc;
    this.onSelect = onSelect;
    this.element = doc.createElement('nav');
    this.element.className = 'cf-tabs';
    this.element.setAttribute('role', 'tablist');
    this.element.setAttribute('aria-label', 'Views');
    this.tabs = new Map();
    this.element.addEventListener('keydown', (e) => this.#onKey(e));
  }

  add(name, title, shortcut, controls) {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = 'cf-tab';
    b.id = `cf-tab-${name}`;
    b.dataset.panel = name;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', 'false');
    b.setAttribute('aria-controls', controls);
    b.tabIndex = -1;
    const label = this.doc.createElement('span');
    label.textContent = title;
    b.append(label);
    if (shortcut) {
      const k = this.doc.createElement('kbd');
      k.textContent = shortcut;
      b.append(k);
      b.title = `${title} (${shortcut})`;
    }
    b.addEventListener('click', () => this.onSelect(name));
    this.element.append(b);
    this.tabs.set(name, b);
    return b;
  }

  select(name) {
    for (const [n, b] of this.tabs) {
      const on = n === name;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      b.classList.toggle('is-active', on);
    }
  }

  #onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    const buttons = [...this.tabs.values()];
    const at = buttons.indexOf(this.doc.activeElement);
    if (at < 0) return;
    let next = at;
    if (e.key === 'ArrowLeft') next = (at - 1 + buttons.length) % buttons.length;
    if (e.key === 'ArrowRight') next = (at + 1) % buttons.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = buttons.length - 1;
    e.preventDefault();
    buttons[next].focus();
    this.onSelect(buttons[next].dataset.panel);
  }
}
