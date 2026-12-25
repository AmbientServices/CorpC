/**
 * <pitch>
 * THE ONE KEY TABLE: every keystroke the explorer answers, grouped by page, which the keys page (F1, `?`) shows. One place to change, so the page
 * and the code cannot drift apart unnoticed (BEHAVIOR.Common §6.1, §9.3; agreed 2026-10-31).
 * </pitch>
 * <pledge>
 * `KEY_TABLE` is a frozen list of pages in the order the keys page shows them — `All pages`, `Documents`, `Search`, `Tables`, `Statistics` (2026-11-23), `Database info` (2026-12-23) — each
 * `{ page, keys: [{ keys, does }] }`: `keys` the keystroke as a reader types it (`Ctrl+→`, `F1, ?`), `does` what it does there, in the words of the
 * BEHAVIOR documents. A key a panel or the shell starts (or stops) answering is added to (or taken from) this table in the same change; the unit test
 * (test/unit/web.keytable.test.js) holds the table to its shape and to the keys the BEHAVIOR documents name.
 * </pledge>
 */

const page = (name, rows) => Object.freeze({ page: name, keys: Object.freeze(rows.map(([keys, does]) => Object.freeze({ keys, does }))) });

/** @type {readonly { page: string, keys: readonly { keys: string, does: string }[] }[]} */
export const KEY_TABLE = Object.freeze([
  page('All pages', [
    ['F1, ?', 'This keys page (? only outside a field); Esc closes it'],
    ['Alt+1, Alt+2, Alt+3, Alt+4, Alt+5', 'Documents, Tables, Search, Statistics, Database info'],
    ['F2, Ctrl+S', 'A new search, scoped by the page you are on'],
    ['Backspace, Alt+←', 'Back (Backspace only outside a field)'],
    ['Alt+→', 'Forward'],
    ['Esc', 'Close what is open, one step at a time; then Back'],
    ['Tab, Shift+Tab', "Move between the page's panes"],
    ['↑ ↓ PageUp PageDown Home End', 'In a record panel or file viewer: scroll it'],
    ['w', 'In a record panel or file viewer: word wrap on or off'],
    ['t / o', 'In a record panel: its contents / its file viewer'],
  ]),
  page('Documents', [
    ['↓ / ↑', 'The caret to the next / previous piece'],
    ['PageDown, Space / PageUp, Shift+Space', 'A page down / up'],
    ['→ / ←', 'Slide wide tables and code sideways'],
    ['Home / End', 'Un-slide; the caret piece\'s first / last line'],
    ['Shift+arrows, Shift+Home / End', 'Extend the selection'],
    ['g, Ctrl+Home / G, Ctrl+End', 'The start / end of the corpus'],
    ['Alt+↑ / Alt+↓', 'Level out / level in'],
    ['Enter', 'A heading: collapse to its level (again: open it); body text: its record panel'],
    ['F6, Shift+F6', 'The next / previous link on the screen'],
    ['f', "Follow the caret line's only link"],
    ['t', 'Show or hide the Contents pane'],
    ['T', "The caret document's contents"],
    ['[ / ]', 'Narrow / widen the Contents pane (pane focused)'],
    ['Ctrl+→ / Ctrl+←', 'Query mode (a search hit opened): the next / previous match, then the next / previous hit'],
    ['Ctrl+C', 'Copy the selection, or the caret line'],
    ['Esc', 'Close the note; else the Contents overlay; else open a collapsed outline; else end query mode; else Back'],
  ]),
  page('Search', [
    ['F4', 'Choose what is searched: the documents or a table (a table is searched as a log)'],
    ['typing, ← → Home End, Ctrl+← / Ctrl+→', 'Edit the query (a word left / right)'],
    ['↑ ↓ PageUp PageDown', 'Move the hit selection (the tree\'s when it has focus)'],
    ['Ctrl+Home / Ctrl+End', 'The first / last hit'],
    ['Enter', 'Open the selected hit (or accept a suggestion)'],
    ['Esc', 'Close the suggestions; else Back'],
    ['Ctrl+R', 'Show or hide the ranking scores'],
    ['Ctrl+M', 'Stemming on or off (the language last chosen)'],
    ['Tab, Shift+Tab', 'Query line, tree, hits'],
    ['Ctrl+→ / Ctrl+←', 'In the drill view: the next / previous match, then the next / previous hit'],
    ['w', "In the drill view: wrap the file's lines"],
    ['Esc, Backspace', 'In the drill view: back to the hits'],
  ]),
  page('Tables', [
    ['↑ ↓ PageUp PageDown Home End', 'Move the selection (the table list, or the records)'],
    ['Enter', 'The table list: to its records; a term: its records; a row: its record panel'],
    ['typing', 'Seek a term (on a term list)'],
    ['← / →, Ctrl+← / Ctrl+→', 'Scroll one column / to the edge'],
    ['s', 'A search scoped to the selected table or index'],
    ['c', "The selected table's record count"],
    ['o', 'The columns report'],
    ['Esc', 'Unwind one step: the record, the term, the seek, then the table list'],
  ]),
  page('Statistics', [
    ['↑ / ↓', 'The previous / next view, series or statistic, read as it is reached'],
    ['Enter', 'Read the selected one again'],
    ['+ / -, the wheel over the chart', 'Zoom in / out: half / twice the range, a preset still ending now'],
    ['← / →, the wheel sideways or with Shift', 'Move the range half its length earlier / later'],
  ]),
  page('Database info', [
    ['s', 'Read every record: files, documents, the source size and the compression ratio (leaving the page stops it)'],
    ['c', 'Count the terms in every index (leaving the page stops it)'],
    ['r', 'Read everything again'],
    ['e', 'Where the title and description are edited (the console explorer: this page only reads them)'],
  ]),
]);
