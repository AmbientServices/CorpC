// Display tumblers: the address rule of the model's DocumentOrder (Schema/DocumentSplitter.cs), which the store session's addressOf replays.
//
// The address is the human `1.2.1` form, which the model's stored ordering key does not carry (a stored tumbler states order
// only), so this module defines it: a heading's address has as many segments as its absolute level, body is one segment deeper than
// the heading it follows, body before the first heading is a sibling of that heading, and a SKIPPED level is padded with 1 so the
// deeper heading still sorts inside the shallower one. Structural comparison of these addresses is reading order.
// A PART of a set is seeded with its file name's path — the address of its first piece — so a set's addresses are one
// continuous sequence across its files, and a name pasted from `ls` is a `Tumbler:` term.
// No Node imports: this module runs unchanged in the browser.

/** The deepest an address may nest; pathological nesting is flattened at the bound rather than refused. */
export const MAX_TUMBLER_DEPTH = 64;

/** The separator between segments. */
export const TUMBLER_SEPARATOR = '.';
