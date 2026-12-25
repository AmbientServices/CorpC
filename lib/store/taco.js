// The READ side of Taco (AtomicFileDatabase/Taco.cs): one B+-tree-like family of pages under a family folder, each page an independent object named
// by its level and its key bounds. Ports what a reader needs and nothing a writer does:
//   - page naming (Taco.NodeName / NodeFilePath / GetLevelIndicator): `<family>/<level char>/@<low>/@<high><ext>`, the level char counting DOWN
//     from '~' (leaf) as the level rises ('}' is level 1), each bound the key's PATH-SEGMENT encoding (Taco.EncodePathSegment: a string key via
//     S3PathSegmentString, an integral key via S3PathSegmentInt), an unbounded side spelled as nothing after its '@';
//   - the codec PROBE (Taco.TryGetCursorNode + CodecSet.ProbeOrder): a page is looked for under each extension the family's codecs serve, in
//     order, and a 404 is a probe miss — never a listing;
//   - root location (Taco.TryGetHighestReadableRootCursorNode, without the listing): the root is the ONE full-range page `@/@`; its level is
//     probed upward from 1 (then 0, then 2..MAX_LEVELS) and cached per tree, as the C# caches the level that last resolved;
//   - descent (TacoCursor.MoveToNodeOrLeaf): a node's child map is its separator keys, children being [low, k0) … [k_last, high) with the ends
//     implied when the node's own bound is open (TacoCursorNode.EnumerateChildKeyPairs); a page's KIND comes from its header, not its level,
//     and a TEMPORARY node's children are in its own level folder (TacoCursorNode.ChildLevel), so a descent keeps going at one level through
//     every temporary tier until it reaches a leaf (DESIGN.TemporaryNodes.md: a cut node's pieces, or a finished bundle's new leaf pages, stand
//     in a small tree at the old page's address until the engine's parent update absorbs them);
//   - point read and a range read walking leaves in key order FORWARD and BACKWARD from a seek bound, a bounded number of pages per call;
//   - a whole-tree walk (`leaves`) over node pages to every leaf in key order, comparing no keys (how the schema catalog `y/s` is read);
//   - reads AS DEEP AS THE QUERY NEEDS (TacoReadDepth, Taco.ReadChunkAsync): every read names a depth (READ_DEPTH: body by default, frequency for a
//     ranking, phrase for a phrase), a family whose codec can cut a page (`readEnd`: an index leaf) reads its leaves only that far over HTTP, and
//     the page cache records how deep each page was read, so a deeper read is never served from a shallower page.
// Pages are immutable for the life of a reader's snapshot (see files.js), so nothing here re-reads a parent: a child a node names that is ABSENT
// reads as an empty page (the C# "genuinely gone after the parent re-read" state), and a node that will not decode is corruption, thrown.
//
// Keys compare the way TacoKeyComparer does: strings ORDINAL (UTF-16 code units — what JS `<` compares), integers numerically (a key may be a
// Number or a BigInt; JS compares the two correctly with each other).

import { signalOf, throwIfAborted, PageCache } from './files.js';
import { READ_DEPTH } from './frame.js';

export { READ_DEPTH };

/** Level folders run from '~' (leaves) downward; Taco refuses a level above 125. */
export const MAX_LEVELS = 16;
/**
 * The most pages one descent visits from the root to a leaf: the levels, plus the temporary tiers any level may hold while a parent update is
 * pending (a few: one temporary node names as many pieces as a page of separators holds). Past it the tree is a loop or garbage, and the read stops.
 */
export const MAX_DESCENT_PAGES = MAX_LEVELS * 4;
/** Where the root is looked for, in order: the common shape (one node over leaves), a one-page tree, then deeper. */
export const ROOT_PROBE_LEVELS = Object.freeze([1, 0, 2, 3]);
const LEAF_LEVEL_CHAR = '~';
/** How many decoded pages a tree keeps when its files have no shared page cache (StoreFiles always has one: files.js `pages`). */
export const DEFAULT_DECODED_PAGES = 48;
/** A range read examines at most this many leaf pages per call unless told otherwise. */
export const DEFAULT_MAX_PAGES = 64;

export function levelFolder(level) {
  if (!(level >= 0 && level <= 125)) throw new RangeError(`Taco level ${level} out of range`);
  return String.fromCharCode(LEAF_LEVEL_CHAR.charCodeAt(0) - level);
}

export function compareKeys(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return a < b ? -1 : a > b ? 1 : 0;
  return compareUtf8(a, b);
}

/**
 * Utf8Order.Compare: strings in UTF-8 byte order (code-point order), the order a store's string keys are in since format 18. JavaScript's own `<` compares
 * UTF-16 code units, which puts a character above U+FFFF below one in U+E000-U+FFFF; the first differing unit decides after every surrogate is moved above
 * that range.
 * @param {string} a
 * @param {string} b
 */
export function compareUtf8(a, b) {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; ++i) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return utf8Rank(x) - utf8Rank(y) < 0 ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function utf8Rank(unit) { return unit < 0xd800 ? unit : unit >= 0xe000 ? unit - 0x800 : unit + 0x2000; }

// ------------------------------------------------------------------------------------------------ the bound-key → path-segment rule

/**
 * S3PathSegmentString.EncodeString: the string key as a path segment, the characters a path cannot hold (and the escape characters themselves)
 * spelled as two. Order matters exactly as the C# chain of Replace calls: \x01 first, so the escapes it introduces are not re-escaped.
 */
export function segmentOfString(key) {
  return String(key)
    .replaceAll('\u0001', '\u0001\u0010')
    .replaceAll('\u0000', '\u0001\u000f')
    .replaceAll('.', '.\u0001')
    .replaceAll('/', '.\u0002')
    .replaceAll('~', '~\u000f')
    .replaceAll('\u007f', '~\u0010');
}

/** S3PathSegmentString.DecodeString, the inverse (for a person reading a page name). */
export function stringOfSegment(segment) {
  return String(segment)
    .replaceAll('~\u0010', '\u007f')
    .replaceAll('~\u000f', '~')
    .replaceAll('.\u0002', '/')
    .replaceAll('.\u0001', '.')
    .replaceAll('\u0001\u000f', '\u0000')
    .replaceAll('\u0001\u0010', '\u0001');
}

// S3PathSegmentInt's 125 single-byte digit characters: 0x01..0x7e without '/'.
const SEGMENT_DIGITS = (() => { const out = []; for (let c = 1; c <= 0x7e; ++c) if (c !== 0x2f) out.push(String.fromCharCode(c)); return out; })();
const SEGMENT_POSITIVE_SINGLE = 48;   // 0x30..0x5f spell 0..47 directly
const SEGMENT_POSITIVE_PREFIX = 0x60; // then 0x60 + (digits - 1) leads a base-125 number of `digits` digits

/**
 * S3PathSegmentInt.EncodeInt64 for a NON-NEGATIVE key (every record id, and every integral key a reader meets): 0..47 as one character
 * (0x30 + v), else a length prefix and base-125 digits of v − 48. A negative key is refused rather than guessed at.
 * @param {number|bigint|string} value
 */
export function segmentOfInteger(value) {
  let v = BigInt(value);
  if (v < 0n) throw new RangeError(`negative integral Taco keys are not supported by this reader (${value})`);
  if (v < BigInt(SEGMENT_POSITIVE_SINGLE)) return String.fromCharCode(0x30 + Number(v));
  v -= BigInt(SEGMENT_POSITIVE_SINGLE);
  let digits = 0;
  for (let p = 125n; v >= p && digits < 16; p *= 125n) ++digits;
  let out = String.fromCharCode(SEGMENT_POSITIVE_PREFIX + digits);
  const chars = [];
  for (let i = 0; i <= digits; ++i) { chars.push(SEGMENT_DIGITS[Number(v % 125n)]); v /= 125n; }
  out += chars.reverse().join('');
  return out;
}

/** The inverse of segmentOfInteger (non-negative encodings only); { value: number|string, consumed } or null. */
export function integerOfSegment(text, at = 0) {
  const lead = text.charCodeAt(at);
  if (lead >= 0x30 && lead < 0x30 + SEGMENT_POSITIVE_SINGLE) return { value: lead - 0x30, consumed: 1 };
  if (!(lead >= SEGMENT_POSITIVE_PREFIX && lead <= 0x6f)) return null;
  const digits = lead - SEGMENT_POSITIVE_PREFIX;
  let v = 0n;
  for (let i = 1; i <= digits + 1; ++i) {
    const d = SEGMENT_DIGITS.indexOf(text[at + i]);
    if (d < 0) return null;
    v = v * 125n + BigInt(d);
  }
  v += BigInt(SEGMENT_POSITIVE_SINGLE);
  const n = Number(v);
  return { value: Number.isSafeInteger(n) ? n : v.toString(), consumed: digits + 2 };
}

/**
 * @typedef {object} DecodedPage
 * @property {'node'|'leaf'} kind
 * @property {Array<string|number|bigint>} [keys]   node: separator keys, ascending
 * @property {boolean} [temporary]                  node: a TEMPORARY node, whose children are in its own level folder rather than one down
 * @property {number} [count]                       leaf: entry count
 * @property {(i: number) => (string|number|bigint)} [keyAt]  leaf: the i-th key, ascending
 * @property {(i: number) => any} [valueAt]         leaf: the i-th value (a codec-defined stored value — see layers.js for what a merge reads)
 * @property {(key: any) => number} [indexOf]       leaf (optional): position of `key`, or -1 (a codec may answer without decoding every key)
 * @property {(i: number) => string} [kindAt]       leaf (optional): the i-th entry's modification kind without decoding its value
 * @property {number} [bytes]                       what holding the decoded page costs (the page cache's charge; default: the stored bytes)
 */

/**
 * One family's tree in one layer.
 */
export class Tree {
  /**
   * @param {import('./files.js').StoreFiles} files
   * @param {string} folder  logical folder of the family, e.g. `0/1` (layer 0, family code 1) or `l/<token>/1`
   * @param {{extensions: string[], decode: (bytes: Uint8Array, ext: string, level: number, ctx: object) => DecodedPage|Promise<DecodedPage>,
   *          segment: (key: any) => string, weigh?: (bytes: Uint8Array) => number, decodedPages?: number, name?: string,
   *          readEnd?: (prefix: Uint8Array, depth: number) => number}} options
   *   extensions: the probe order; decode: bytes → page (throws on corruption); segment: a bound key → its path segment (without the '@');
   *   weigh: the bytes decoding a page will produce (its inflated length), which the page cache admits a bounded amount of at once;
   *   readEnd: how many bytes of a page a read at a depth needs (codec/index.js indexLeafReadEnd); absent, every page is read whole;
   *   known: what a frozen copy's directory says of this family (FrozenCopyDirectory, layers.js `directoryTree`), or null for a family the directory does
   *   not name (no page at all); then nothing is probed: the root is read at its level and every page under the one extension its level carries
   */
  constructor(files, folder, options) {
    this.files = files;
    this.folder = folder.replace(/\/$/, '');
    this.extensions = options.extensions;
    this.decode = options.decode;
    this.segment = options.segment;
    this.name = options.name ?? this.folder;
    this.weigh = options.weigh ?? ((bytes) => bytes.length);
    this.readEnd = options.readEnd ?? null;
    // Decoded pages live in the store's ONE page cache, charged what they hold (files.js PageCache), shared with every other tree.
    this.pages = files.pages ?? new PageCache({ maxPages: options.decodedPages ?? DEFAULT_DECODED_PAGES });
    this.rootLevel = undefined;   // undefined = not yet resolved; null = the tree has no page (empty / never written)
    this.rootExtension = undefined;
    // A FROZEN COPY'S DIRECTORY NAMES THE TREE (or, null, says it has none): its root level is given, and each page's one extension is known.
    this.known = options.known === undefined ? undefined : options.known;
    if (this.known === null) this.rootLevel = null;
    else if (this.known) this.rootLevel = this.known.rootLevel;
    this.stats = { pages: 0, probes: 0, misses: 0 };
    /** The extension a leaf ([0]) and a node ([1]) was last found under, tried first next time. */
    this.preferredExtensions = [undefined, undefined];
  }

  /** The logical path of the page at `level` with bounds (low, high) (undefined = open) and extension `ext`. */
  pagePath(level, low, high, ext) {
    const lo = low === undefined || low === null ? '' : this.segment(low);
    const hi = high === undefined || high === null ? '' : this.segment(high);
    return `${this.folder}/${levelFolder(level)}/@${lo}/@${hi}${ext}`;
  }

  /**
   * One page by level and bounds, probing each extension in order; null when no extension has it. Decoded pages are kept in the shared page
   * cache; concurrent readers of one page share one read and one decode.
   * @param {number} [depth] how deep into a leaf the read goes (READ_DEPTH); body by default — a ranking or phrase read asks for more
   * @returns {Promise<{page: DecodedPage, level: number, low: any, high: any, path: string, ext: string, depth: number}|null>}
   */
  async readPage(level, low, high, signal, depth = READ_DEPTH.body) {
    for (const ext of this.#probeOrder(level, low, high)) {
      const path = this.pagePath(level, low, high, ext);
      const cached = this.pages.get(path, depth);
      if (cached) return cached;
      ++this.stats.probes;
      const entry = await this.pages.load(path, (sig) => this.#load(path, level, low, high, ext, sig, depth), signal, depth);
      if (!entry) continue;
      // Having found a page under an extension, try that one first next time: a family is written with one codec almost always — per ROLE, since a
      // table's nodes and leaves are two codecs (`.dix` over `.dtx`), and one remembered extension would make every descent probe the wrong one first.
      this.preferredExtensions[level > 0 ? 1 : 0] = ext;
      return entry;
    }
    ++this.stats.misses;
    return null;
  }

  // Read, admit, decode. The object's bytes are not retained (the decoded page holds what it needs of them); the inflate is admitted by weight,
  // so a burst of reads over many large pages inflates a bounded amount at a time. Read only as deep as `depth` where the codec can cut the page
  // (`readEnd`) and the files are served; the page is recorded at that depth when the read stopped short of the object's end, else at WHOLE.
  async #load(path, level, low, high, ext, signal, depth) {
    const cut = this.readEnd && depth < READ_DEPTH.whole ? (prefix) => this.readEnd(prefix, depth) : null;
    const bytes = await this.files.get(path, { signal, mimeCandidates: [], retain: false, ...(cut ? { until: cut, readKey: `depth${depth}` } : {}) });
    if (!bytes || bytes.length <= 2) return null;   // Taco treats a <=2-byte object as no page (an empty JSON "{}" from an older initializing read)
    const readDepth = cut && this.files.isPartial?.(bytes) ? depth : READ_DEPTH.whole;
    const release = await this.pages.inflate(this.weigh(bytes), signal);
    let page;
    try {
      throwIfAborted(signal);
      page = await this.decode(bytes, ext, level, { tree: this, path, low, high, depth: readDepth });
    } finally { release(); }
    ++this.stats.pages;
    return { value: { page, level, low, high, path, ext, depth: readDepth }, bytes: page.bytes ?? bytes.length + 256, depth: readDepth };
  }

  #probeOrder(level, low, high) {
    if (this.known) {
      // ONE extension, never a probe: a page the directory lists by name keeps its own, the root its own, any other its level's.
      const open = (k) => k === undefined || k === null;
      const relative = `${levelFolder(level)}/@${open(low) ? '' : this.segment(low)}/@${open(high) ? '' : this.segment(high)}`;
      const listed = this.known.otherPages?.get(relative);
      const ext = listed ?? (level === this.known.rootLevel && open(low) && open(high) ? this.known.rootExtension : level > 0 ? this.known.nodeExtension : this.known.leafExtension);
      return ext ? [ext] : [];
    }
    const p = this.preferredExtensions[level > 0 ? 1 : 0];
    return p && this.extensions[0] !== p ? [p, ...this.extensions.filter((e) => e !== p)] : this.extensions;
  }

  /** The root page, or null for a tree with no pages. Level 1 first (the common shape), then 0, then deeper. */
  async root(signal, depth = READ_DEPTH.body) {
    if (this.rootLevel === null) return null;
    // A directory's root is the root: a frozen copy does not change, so a miss is an answer, never a reason to look elsewhere.
    if (this.known) return this.readPage(this.rootLevel, undefined, undefined, signal, depth);
    if (this.rootLevel !== undefined) {
      const hit = await this.readPage(this.rootLevel, undefined, undefined, signal, depth);
      if (hit) return hit;
      this.rootLevel = undefined;   // the root moved (a store rewritten under a long-lived reader): resolve again
    }
    // A node page holds thousands of separator keys, so a root at level 3 already spans billions of entries; probing past it would only make
    // an ABSENT family (common in a settling layer, which carries just the families it changed) cost more misses.
    for (const level of ROOT_PROBE_LEVELS) {
      const hit = await this.readPage(level, undefined, undefined, signal, depth);
      if (hit) { this.rootLevel = level; return hit; }
    }
    this.rootLevel = null;
    return null;
  }

  /** The level a node's children are read from (TacoCursorNode.ChildLevel): one down, or the node's OWN level for a temporary node. */
  static childLevel(node) { return node.page.temporary ? node.level : node.level - 1; }

  /** The page standing in for a child the parent names but the store lacks: an empty leaf at level 0 (the "genuinely gone" state), a childless node above it. */
  static missingChild(level, low, high) {
    return { page: level === 0 ? EMPTY_LEAF : { kind: 'node', keys: [] }, level, low, high, path: null, ext: null };
  }

  /** The child pairs of a node page, as TacoCursorNode.EnumerateChildKeyPairs: [low, high) with open ends implied. */
  static childPairs(node) {
    const keys = node.page.keys ?? [];
    const pairs = [];
    if (keys.length === 0) return pairs;
    const openLow = node.low === undefined || node.low === null;
    const openHigh = node.high === undefined || node.high === null;
    if (openLow) pairs.push([node.low, keys[0]]);
    for (let i = 0; i + 1 < keys.length; ++i) pairs.push([keys[i], keys[i + 1]]);
    if (openHigh) pairs.push([keys[keys.length - 1], node.high]);
    return pairs;
  }

  /**
   * The leaf whose range holds `key` (or, with `before`, the leaf holding the greatest key strictly below `key`), as { page, low, high, path }.
   * An absent child reads as an empty leaf over its range. Null for an empty tree, or (before) when nothing lies below `key`. `depth`: how deep the
   * leaf is read (READ_DEPTH; body by default).
   */
  async leafFor(key, signal, { before = false, depth = READ_DEPTH.body } = {}) {
    let node = await this.root(signal, depth);
    if (!node) return null;
    // Until a LEAF: a temporary node at level 0 is a node, and its children are read at level 0 again.
    for (let steps = 0; node.page.kind === 'node'; ++steps) {
      if (steps > MAX_DESCENT_PAGES) throw new Error(`${this.name}: descent through more than ${MAX_DESCENT_PAGES} pages`);
      throwIfAborted(signal);
      const pairs = Tree.childPairs(node);
      if (pairs.length === 0) throw new Error(`${this.name}: index node ${node.path} has no children`);
      let chosen = -1;
      for (let i = 0; i < pairs.length; ++i) {
        const [lo] = pairs[i];
        const open = lo === undefined || lo === null;
        // forward: the last child whose low <= key; before: the last child whose low < key (its range holds something below key)
        if (open || (before ? compareKeys(lo, key) < 0 : compareKeys(lo, key) <= 0)) chosen = i; else break;
      }
      if (chosen < 0) {
        if (before) return null;
        chosen = 0;   // a key below the first child's low cannot be stored; the first child is where it would go
      }
      const [lo, hi] = pairs[chosen];
      const childLevel = Tree.childLevel(node);
      const child = await this.readPage(childLevel, lo, hi, signal, depth);
      if (!child && childLevel > 0) throw new Error(`${this.name}: index node at level ${childLevel} [${String(lo)}, ${String(hi)}) is missing`);
      node = child ?? Tree.missingChild(childLevel, lo, hi);
    }
    return node;
  }

  /** The stored value for exactly `key`, or undefined. `options.depth`: how deep the leaf is read (READ_DEPTH; body by default). */
  async get(key, options) {
    const signal = signalOf(options);
    const leaf = await this.leafFor(key, signal, { depth: options?.depth ?? READ_DEPTH.body });
    if (!leaf) return undefined;
    const i = indexInLeaf(leaf.page, key);
    return i < 0 ? undefined : leaf.page.valueAt(i);
  }

  /**
   * Walks entries in key order from a seek bound: forward yields keys >= `from` (and < `to` when given); reverse yields keys < `from` (or all,
   * from the end, when `from` is undefined) down to `to` inclusive. Examines at most `maxPages` leaf pages, then stops (the caller resumes
   * from the last key it saw). Yields `[key, value]`.
   * @param {{from?: any, to?: any, reverse?: boolean, maxPages?: number, signal?: AbortSignal, inclusiveFrom?: boolean, kinds?: boolean}} [options]
   *   inclusiveFrom (reverse only): also yield `from` itself; kinds: yield `[key, { kind }]` from the page's `kindAt` instead of decoding each
   *   value (a keys-only walk: the ids of a record family, say); depth: how deep each leaf is read (READ_DEPTH; body by default: a ranking reads to
   *   `frequency`, a phrase read to `phrase`, so the values' `data` loaders find the runs they read)
   */
  async *range(options = {}) {
    const { from, to, reverse = false, signal } = options;
    const depth = options.depth ?? READ_DEPTH.body;
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const valueOf = options.kinds ? (p, i) => (p.kindAt ? { kind: p.kindAt(i) } : p.valueAt(i)) : (p, i) => p.valueAt(i);
    let pages = 0;
    if (!reverse) {
      let seek = from;
      let leaf = await (seek === undefined ? this.firstLeaf(signal, depth) : this.leafFor(seek, signal, { depth }));
      while (leaf && pages++ < maxPages) {
        const p = leaf.page;
        let i = seek === undefined ? 0 : lowerBound(p, seek);
        for (; i < p.count; ++i) {
          const k = p.keyAt(i);
          if (to !== undefined && compareKeys(k, to) >= 0) return;
          throwIfAborted(signal);
          yield [k, valueOf(p, i)];
        }
        if (leaf.high === undefined || leaf.high === null) return;
        if (to !== undefined && compareKeys(leaf.high, to) >= 0) return;
        if (pages >= maxPages) return;   // the budget is spent: the caller resumes from the last key it saw, without this read
        seek = leaf.high;
        leaf = await this.leafFor(seek, signal, { depth });
      }
      return;
    }
    let bound = from;   // exclusive upper bound (or inclusive when inclusiveFrom, first page only)
    let inclusive = !!options.inclusiveFrom;
    let leaf = await (bound === undefined ? this.lastLeaf(signal, depth) : inclusive ? this.leafFor(bound, signal, { depth }) : this.leafFor(bound, signal, { before: true, depth }));
    while (leaf && pages++ < maxPages) {
      const p = leaf.page;
      let i = bound === undefined ? p.count - 1 : (inclusive ? upperBound(p, bound) : lowerBound(p, bound)) - 1;
      for (; i >= 0; --i) {
        const k = p.keyAt(i);
        if (to !== undefined && compareKeys(k, to) < 0) return;
        throwIfAborted(signal);
        yield [k, valueOf(p, i)];
      }
      if (leaf.low === undefined || leaf.low === null) return;
      if (to !== undefined && compareKeys(leaf.low, to) <= 0) return;
      if (pages >= maxPages) return;
      bound = leaf.low; inclusive = false;
      leaf = await this.leafFor(bound, signal, { before: true, depth });
    }
  }

  /**
   * Every leaf of the tree in key order, as { page, level: 0, low, high, path } — the whole-tree read a small tree (the schema catalog) is loaded by.
   * Descends node pages without comparing keys (a node's children ARE its key order), so it serves a tree whose keys JS cannot order with `<`.
   * Each node's children are fetched together (the page cache bounds the loads in flight); an absent child leaf reads as an empty leaf, an absent
   * child node is corruption. Bounded: at most `maxPages` pages below the root (a RangeError past it), depth ≤ MAX_LEVELS. Requests = the pages.
   * @param {{signal?: AbortSignal, maxPages?: number}} [options]
   */
  async *leaves({ signal, maxPages = DEFAULT_MAX_PAGES } = {}) {
    const root = await this.root(signal);
    if (!root) return;
    let budget = maxPages;
    const tree = this;
    async function* walk(node, depth) {
      if (node.page.kind === 'leaf') { yield node; return; }
      if (depth > MAX_DESCENT_PAGES) throw new Error(`${tree.name}: descent through more than ${MAX_DESCENT_PAGES} pages`);
      throwIfAborted(signal);
      const pairs = Tree.childPairs(node);
      if (pairs.length === 0) throw new Error(`${tree.name}: index node ${node.path} has no children`);
      if ((budget -= pairs.length) < 0) throw new RangeError(`${tree.name}: more than ${maxPages} pages below the root`);
      const childLevel = Tree.childLevel(node);
      const children = await Promise.all(pairs.map(([lo, hi]) => tree.readPage(childLevel, lo, hi, signal)));
      for (let i = 0; i < pairs.length; ++i) {
        const [lo, hi] = pairs[i];
        const child = children[i];
        if (!child && childLevel > 0) throw new Error(`${tree.name}: index node at level ${childLevel} [${String(lo)}, ${String(hi)}) is missing`);
        yield* walk(child ?? Tree.missingChild(childLevel, lo, hi), depth + 1);
      }
    }
    yield* walk(root, 0);
  }

  async firstLeaf(signal, depth = READ_DEPTH.body) { return this.#edgeLeaf(signal, false, depth); }
  async lastLeaf(signal, depth = READ_DEPTH.body) { return this.#edgeLeaf(signal, true, depth); }

  async #edgeLeaf(signal, last, depth) {
    let node = await this.root(signal, depth);
    for (let steps = 0; node && node.page.kind === 'node'; ++steps) {
      if (steps > MAX_DESCENT_PAGES) throw new Error(`${this.name}: descent through more than ${MAX_DESCENT_PAGES} pages`);
      const pairs = Tree.childPairs(node);
      if (pairs.length === 0) throw new Error(`${this.name}: index node ${node.path} has no children`);
      const [lo, hi] = pairs[last ? pairs.length - 1 : 0];
      const childLevel = Tree.childLevel(node);
      const child = await this.readPage(childLevel, lo, hi, signal, depth);
      if (!child && childLevel > 0) throw new Error(`${this.name}: index node at level ${childLevel} is missing`);
      node = child ?? Tree.missingChild(childLevel, lo, hi);
    }
    return node;
  }
}

export const EMPTY_LEAF = Object.freeze({ kind: 'leaf', count: 0, keyAt: () => undefined, valueAt: () => undefined });

/** First entry index whose key >= k. */
export function lowerBound(page, k) {
  let lo = 0, hi = page.count;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (compareKeys(page.keyAt(mid), k) < 0) lo = mid + 1; else hi = mid; }
  return lo;
}

/** First entry index whose key > k. */
export function upperBound(page, k) {
  let lo = 0, hi = page.count;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (compareKeys(page.keyAt(mid), k) <= 0) lo = mid + 1; else hi = mid; }
  return lo;
}

export function indexInLeaf(page, key) {
  if (typeof page.indexOf === 'function') return page.indexOf(key);
  const i = lowerBound(page, key);
  return i < page.count && compareKeys(page.keyAt(i), key) === 0 ? i : -1;
}
