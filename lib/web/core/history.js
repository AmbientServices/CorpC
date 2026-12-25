// Where a reader has been (port of ReadingHistory): the places a JUMP left behind, so Back returns to them and Forward retraces the
// return. The browser model exactly: remember() records the place being LEFT before a jump and forgets the forward path (a new jump is a
// new branch); back()/forward() hand out the most recent place in that direction and file the place being left on the other side; both
// return null — and change nothing — when there is nowhere to go, so the caller can DECLINE the key and let the next layer take it.
// Scrolling is NOT history; only a jump is. Bounded at MAX_PLACES per direction, oldest forgotten first.
//
// A place is opaque here: a reading-view place would be `{ topId, caretId, outlineLevel }` (the model's Place: the piece at the top of the
// screen, the level it was collapsed to, and the caret's row, so Back restores the shape of the screen as well as its position). Neither the
// reading view nor the shell uses this class: the page's history is the BROWSER's (src/web/shell/explorer.js, Common §5.2 rule 7), one
// entry per context. This is a core export — the model's semantics in one small class, for a page that keeps a history of its own.

export const MAX_PLACES = 200;

export class ReadingHistory {
  #back = [];
  #forward = [];

  constructor(maxPlaces = MAX_PLACES) { this.maxPlaces = Math.max(1, maxPlaces | 0); }

  get canGoBack() { return this.#back.length > 0; }
  get canGoForward() { return this.#forward.length > 0; }
  get backCount() { return this.#back.length; }
  get forwardCount() { return this.#forward.length; }

  /** Records the place being LEFT by a jump, and forgets the forward path. */
  remember(leaving) {
    this.#back.push(leaving);
    if (this.#back.length > this.maxPlaces) this.#back.shift();
    this.#forward.length = 0;
  }

  /** The most recent remembered place, filing `leaving` for forward(); null (nothing changed) when there is none. */
  back(leaving) { return this.#move(this.#back, this.#forward, leaving); }

  /** The place back() most recently left, filing `leaving` for back(); null (nothing changed) when there is none. */
  forward(leaving) { return this.#move(this.#forward, this.#back, leaving); }

  /** Forgets the forward path only (going somewhere new that is not itself a remembered place ends the branch Forward could retrace). */
  clearForward() { this.#forward.length = 0; }

  /** Forgets everything (a reading surface opened afresh has no history, as a new view in the model has none). */
  clear() { this.#back.length = 0; this.#forward.length = 0; }

  #move(from, to, leaving) {
    if (from.length === 0) return null;
    const destination = from.pop();
    // Leaving "nowhere" (null/undefined: the reader was not anywhere yet) files nothing.
    if (leaving !== null && leaving !== undefined) {
      to.push(leaving);
      if (to.length > this.maxPlaces) to.shift();
    }
    return destination;
  }
}
