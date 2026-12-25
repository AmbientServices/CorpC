/**
 * <pitch>
 * Evaluates a parsed query tree against a SESSION'S ENGINE (port of QueryEvaluator), bottom-up, into a PARALLEL tree in which every clause — leaf or
 * interior — carries its own hitCount, which the query-tree pane draws without re-evaluating anything, and opens its own STREAM of matching ids,
 * which a page of hits and a ranking read. Data access: it runs below the session, in the engine's own ids, and the display gets only the counts
 * and the ordered hits (src/session/query/query.js, `session.query`; 2026-10-30).
 * </pitch>
 * <pledge>
 * `evaluate(root, session, { scope, signal })` answers `{ node, hitCount, children, open() }` for every clause: `open()` a fresh stream of the
 * clause's ids (streams.js: ascending, a page at a time), `hitCount` how many there are. NO SET IS HELD WHOLE (2026-11-03; SPEC "In bounded
 * memory"): a count is a pass over a stream, and a result is read only as far as its caller pages it. The rules are the header comment's below:
 * each clause type's answer, the scope's type and the NOT universe, how a phrase, a proximity and a wildcard are decided. An aborted signal rejects
 * with an AbortError.
 * The engine answers the reads: `termStream(field, term, { data })`, `anyTermStream(field, terms)`, `likeStream(field, pattern)`,
 * `universeStream(typeScope)`, `universeCount(typeScope)` and `countIds` (src/store/session.js), and decides a candidate by `phraseInRecord`,
 * `nearInRecord`, `findNearSlots` and `fieldValues`.
 * (2026-11-02, stemming) With `options.stemming` naming a language, a BARE word (a `term` without `quoted`) on a word field, or on the default
 * fields, stands for the OR of its FORMS in each word field searched (`expandStem`; the word itself always among them): ONE leaf, whose evaluated
 * clause carries `stems` (each field's expansion) and `stemmed` (true when some field held another form), and which ranking.js then scores once, as a
 * wildcard. A bare slot of a proximity, or of a phrase that carries `bare`, becomes an ANY-OF slot of its forms (filled by any of them, a position
 * of its own). A quoted word, a wildcard, a value field and the unknown-field literal stay exact. An expansion the session refuses (a language
 * that needs the wildcard index, on a session without it) searches the word exactly and says why in its `refused`; one cut short says `complete:
 * false`. The caller never asks a stored query with stemming.
 * (2026-11-03) `options.stemming` 'auto' (src/shared/detect.js AUTO) stems each word field in the language(s) its words are written in (the session's
 * `detectStemmingLanguages`, once per field, kept in `options.languages`): a word's forms are those of every one of them, together, and the
 * expansion's `language` names them (`english+german`). A language the session refuses (it needs the wildcard index) is left out (`leftOut`, with
 * why in `leftOutBecause`) while another expanded; when every one is refused the word is searched exactly and `refused` says why, as for a
 * language chosen by hand. A session that cannot tell a field's language searches its words exactly and says so.
 * </pledge>
 * <plan>
 * Children evaluated concurrently; streams merged a page at a time (streams.js); a NOT the scope's universe less its child, and an AND or an OR
 * holding NOTs rewritten so that a complement is read only through a difference (A ∧ ¬B = A \ B, ¬A ∧ ¬B = ¬(A ∨ B), A ∨ ¬B = ¬(B \ A)). A leaf's
 * count comes from its postings' runs where the engine has them (`countIds`); any other clause's is a pass over its stream. Candidates are decided a
 * page at a time.
 * MEMORY: a page per open stream, PHRASE_PAGE candidate records at a time; the tree itself holds counts and nodes only.
 * A stemmed word's forms come from the session's `expandStem` (src/session/query/stems.js in the browser), once per (field, word) per evaluation:
 * the cache is `options.stems`, which the caller may share between the evaluations of one query (query.js shares it with the scored terms). Its
 * forms are read as one stream (`anyTermStream`: a merge of a few, a window's bitmap of many).
 * </plan>
 */

// Nodes are parser.js's: term, phrase, wildcard, near, and, or, not.
// A term resolves through its own field, or the scope's field, or — with neither — the default fields (the file-name field ∪ SearchText).
// A field the session does not index is the session's unknown-field rule: `field:term` is looked up as ONE literal term over the default
// fields (so a parsed-but-bogus `http://x` still searches). A scope's schemaType restricts every leaf and is the NOT universe — the model's
// rule (FindIdsAsync ∩ the type, NOT within AllIdsAsync(type)) over the session's `universeStream({ schemaType })`, which is the type's files AND
// their pieces (SchemaType is a FILE property; SPEC "Query surface", Common OQ-C1), so a search scoped to a type still answers with pieces.
// Sets are ascending id streams combined by merges (streams.js; 2026-11-03, in place of arrays held whole). NOT does not enumerate "all minus
// child" until it is read: it is the scope's universe less the child, and AND / OR merge NOTs algebraically (A ∧ ¬B = A \ B, ¬A ∨ ¬B = ¬(A ∩ B),
// A ∨ ¬B = ¬(B \ A)), so only a result the caller actually pages through is ever enumerated. Every result is ascending (id order, not reading order).
// Children are evaluated concurrently (each leaf is a fetch) and cancellation is honoured throughout: an aborted signal rejects with an
// AbortError, and the latest query wins because the caller aborts the previous one.
// A PHRASE (docs/QUERY_LANGUAGE.md §5) is decided by POSITIONS, in its field (SearchText for the default fields, or for a field the session does
// not index), as the engine's RecordCollection.FindPhraseAsync decides it: by the PHRASE INDEX where the store keeps one (the words' postings read
// together with their positions, the words at consecutive term positions), else on the CANDIDATES — the records holding every word, by the field's
// postings — each one's positions worked out from the record by its indexer's own numbering and matched by PhraseMatcher.Holds
// (session.phraseInRecord; shared/positions.js), a page of records at a time. A posting stored without positions is decided the second way. The
// code that decides is the code that indexed (DESIGN.IndexAppendices.md, "Without the phrase index"), so a phrase never depends on which indexes a
// store keeps.
// A WILDCARD (§5) is the records holding a term of its field that matches it (the session's likeStream: the store's rotation range read where
// it keeps the wildcard index, else the field's terms), with no field the default WORD field alone
// (SearchText). Exact either way: a term the store kept truncated is a POSSIBLE match, checked against the record's words (checkLike), a page of
// candidates at a time as a phrase's are read.
// A PROXIMITY (near, §3 and §5, 2026-10-22) is decided by POSITIONS too, by the same rule as a phrase, only its match the window test (NearWindow,
// shared/proximity.js: the words within its range, in order for `/n`): by the stored positions where the store keeps the phrase index, else on the
// candidates, each one's positions worked out by its indexer's numbering (session.nearInRecord). Nothing here decides a phrase or a proximity by a
// text test of its own. (2026-10-23) A proximity with WILDCARD slots (`like`, OPROX/UPROX) is decided as RecordCollection.FindNearAsync over
// NearTerm slots decides it: its candidates are the records holding its plain words AND, for each wildcard, a word it matches (likeStream); where
// the session keeps positions they are DECIDED BY THE POSTINGS (session.findNearSlots, NearSlotMatcher: a wildcard slot's positions the union of its
// matching terms'), and only a record the postings cannot decide (a matching term stored truncated, a posting without positions), or every
// candidate where no positions are kept, is decided on its own positions (session.nearInRecord with `like`); every slot takes a position of its own
// either way.
// STEMMING (2026-11-02; docs/QUERY_LANGUAGE.md §3 "Stemming"): see the Pledge. The forms are what the session's `expandStem` answers (the C#'s
// RecordCollection.ExpandStemAsync), so the evaluated tree means exactly the words it found, as an OR of HasWords means them in C#.
// The evaluator answers SETS (ascending). The order a ranked query's hits are SHOWN in is a separate step (ranking.js); the SCORED TERMS that step
// needs (the ranking terms, which the set need not hold, or with none the boolean query's positive terms) are `scoredTerms`.

import { AndStream, OrStream, DiffStream, CheckStream, EmptyStream, countStream } from './streams.js';
import { signalOf, throwIfAborted } from '../loader.js';
import { engineOf } from '../mapping.js';
import { AUTO } from '../../shared/detect.js';
import { parse } from '../../shared/query/parser.js';
import { parseWords } from '../../shared/words.js';
import * as entries from '../entries.js';
import { WildcardPattern, STAR, PATTERN_ESCAPE, stripForS3 } from '../../shared/wildcard.js';
import { withinRange } from '../../shared/proximity.js';
import { yieldIfDue } from '../../shared/yielding.js';
import { union } from '../rids.js';
import { isStemRefused } from './stems.js';

/** Candidate records a phrase's (or a possible wildcard match's) check reads per records() call (RecordCollection's PhraseCandidatePage). */
export const PHRASE_PAGE = 256;
/** The deepest a tree is evaluated (the parser refuses nesting past 12). */
const MAX_TREE_DEPTH = 512;

/** The default search fields for a bare term: the file-name field and `SearchText`. */
export const DEFAULT_FIELDS = Object.freeze(['FileName', 'SearchText']);

/**
 * The default fields of THIS session (`DEFAULT_FIELDS`); a caller that searches them leaves out one the session does not index.
 * @param {import('../session.js').Session} session
 */
export function defaultFields(session) {
  return [...DEFAULT_FIELDS];
}

/**
 * @typedef {{ node: object, hitCount: number, children: Evaluated[], open: () => Promise<import('./streams.js').Stream> }} Evaluated
 * @param {object} root  a parse tree (parser.js)
 * @param {import('../session.js').Session} session
 * @param {{ scope?: { field?: string|null, fieldScope?: string|null, schemaType?: string|null } | null, signal?: AbortSignal,
 *           stemming?: string|null, stems?: Map }} [options]  stemming and stems: the Pledge and the Plan
 * @returns {Promise<Evaluated>}
 */
export async function evaluate(root, session, options = {}) {
  session = engineOf(session);   // the engine's own ids, whatever the caller was handed
  const signal = signalOf(options);
  const scope = options.scope ?? null;
  const schemaType = scope?.schemaType ?? null;
  const typeScope = schemaType ? { schemaType } : null;
  let universeCount = null;
  const context = {
    session,
    signal,
    fieldScope: scope?.fieldScope ?? scope?.field ?? null,
    schemaType,
    defaults: defaultFields(session),
    // The NOT universe, and under a type scope the restriction every leaf passes through. Opened only by a clause that reads it.
    universe: {
      open: () => session.universeStream(typeScope, { signal }),
      count: () => (universeCount ??= session.universeCount(typeScope, { signal })),
    },
    stemming: options.stemming ?? null,
    stems: options.stems ?? new Map(),   // [language, field, word] -> a promise of its expansion, for this evaluation (or the caller's whole query)
    languages: options.languages ?? new Map(),   // (2026-11-03, auto) field -> a promise of its detected languages, or null when the session cannot tell
  };
  return evaluateNode(root, context, 0);
}

async function evaluateNode(node, ctx, depth) {
  throwIfAborted(ctx.signal);
  if (depth > MAX_TREE_DEPTH) throw new RangeError('a query nested deeper than any parse');
  switch (node?.type) {
    case 'term': {
      const field = node.field ?? ctx.fieldScope;
      const stemFields = stemFieldsOf(ctx, node);
      if (stemFields) return stemmedTerm(node, ctx, stemFields);
      return leaf(node, ctx, () => termStream(ctx, field, node.term), () => termCount(ctx, field, node.term));
    }
    case 'phrase': {
      const field = node.field ?? ctx.fieldScope;
      const slots = await stemSlots(ctx, node, field);
      // A phrase with a stemmed slot is the ordered proximity whose range is its word count, over any-of slots (DESIGN.TextSearch.md, "Stemming").
      const open = slots?.like ? () => nearStream(ctx, field, node.words, node.words.length, true, slots.like) : () => phraseStream(ctx, field, node.words);
      return withStems(await leaf(node, ctx, open), slots?.stems);
    }
    case 'near': {
      const field = node.field ?? ctx.fieldScope;
      const slots = await stemSlots(ctx, node, field);
      const like = slots?.like ?? node.like ?? null;
      return withStems(await leaf(node, ctx, () => nearStream(ctx, field, node.words, node.range, node.ordered, like)), slots?.stems);
    }
    case 'wildcard':
      return leaf(node, ctx, () => wildcardStream(ctx, node.field ?? ctx.fieldScope, node.pattern));
    case 'not': {
      const child = await evaluateNode(node.child, ctx, depth + 1);
      const hitCount = Math.max(0, (await ctx.universe.count()) - child.hitCount);
      return made(node, hitCount, [child], () => complementOf(child, ctx));
    }
    case 'and': {
      const children = await evaluateChildren(node.children, ctx, depth);
      const open = () => andOf(children, ctx);
      // An empty input empties an AND, whatever the others hold.
      const hitCount = children.some((c) => c.hitCount === 0) ? 0 : await countStream(await open(), ctx.signal);
      return made(node, hitCount, children, open);
    }
    case 'or': {
      const children = await evaluateChildren(node.children, ctx, depth);
      const open = () => orOf(children, ctx);
      const hitCount = children.every((c) => c.hitCount === 0) ? 0 : await countStream(await open(), ctx.signal);
      return made(node, hitCount, children, open);
    }
    default:
      // Unreachable for parser output; an unknown node matches nothing rather than throwing.
      return made(node, 0, [], async () => new EmptyStream());
  }
}

// A clause: its count, and a stream that never claims to be bigger than it.
function made(node, hitCount, children, opener) {
  return {
    node,
    hitCount,
    children,
    async open() {
      const stream = await opener();
      if (!Number.isFinite(stream.estimate) || stream.estimate > hitCount) stream.estimate = hitCount;
      return stream;
    },
  };
}

async function leaf(node, ctx, open, count = null) {
  let hitCount = count ? await count() : null;
  if (!Number.isInteger(hitCount)) hitCount = await countStream(await open(), ctx.signal);
  return made(node, hitCount, [], open);
}

async function evaluateChildren(children, ctx, depth) {
  const results = await Promise.all(children.map((c) => evaluateNode(c, ctx, depth + 1)));
  throwIfAborted(ctx.signal);
  return results;
}

const isNot = (e) => e.node?.type === 'not';

// NOT within the universe (the scope's type, else every record of the corpus type).
async function complementOf(child, ctx) {
  if (isNot(child)) return child.children[0].open();   // NOT NOT x is x (x was found inside the universe)
  return new DiffStream(await ctx.universe.open(), await child.open(), ctx.signal);
}

async function unionOf(clauses, ctx) {
  if (clauses.length === 1) return clauses[0].open();
  return new OrStream(await Promise.all(clauses.map((c) => c.open())), ctx.signal);
}

async function andOf(children, ctx) {
  const positive = children.filter((c) => !isNot(c));
  const negated = children.filter(isNot).map((c) => c.children[0]);
  // ¬A ∧ ¬B = ¬(A ∨ B)
  if (positive.length === 0) return new DiffStream(await ctx.universe.open(), await unionOf(negated, ctx), ctx.signal);
  const base = positive.length === 1 ? await positive[0].open() : new AndStream(await Promise.all(positive.map((c) => c.open())), { signal: ctx.signal });
  return negated.length === 0 ? base : new DiffStream(base, await unionOf(negated, ctx), ctx.signal);
}

async function orOf(children, ctx) {
  const positive = children.filter((c) => !isNot(c));
  const negated = children.filter(isNot).map((c) => c.children[0]);
  if (negated.length === 0) return unionOf(positive, ctx);
  // A ∨ ¬B ∨ ¬C = ¬((B ∩ C) \ A)
  const common = negated.length === 1 ? await negated[0].open() : new AndStream(await Promise.all(negated.map((c) => c.open())), { signal: ctx.signal });
  const inner = positive.length === 0 ? common : new DiffStream(common, await unionOf(positive, ctx), ctx.signal);
  return new DiffStream(await ctx.universe.open(), inner, ctx.signal);
}

// A leaf's stream within the scope's type.
async function scoped(ctx, stream) {
  return ctx.schemaType ? new AndStream([stream, await ctx.universe.open()], { signal: ctx.signal }) : stream;
}

// ---- stemming (2026-11-02) ---------------------------------------------------------------------------------------------------------

// An evaluated leaf with the expansions its bare words were searched by: `stems`, and `stemmed` when one of them found a form beyond the word.
function withStems(e, stems) {
  if (!stems?.length) return e;
  e.stems = stems;
  e.stemmed = stems.some((x) => x.words.length > 1);
  return e;
}

const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A word's expansion in one field, once per evaluation: `{ field, word, language, stem, words, complete, refused }` — `words` its forms with the
 * word itself among them (ascending), `refused` null or why the session would not expand it (the word is then searched exactly).
 */
function expansionOf(ctx, field, word) {
  const key = JSON.stringify([ctx.stemming, field, word]);
  let found = ctx.stems.get(key);
  if (found) return found;
  found = (async () => {
    const own = stripForS3(parseWords(word)[0] ?? word);
    const result = { field, word: own, language: ctx.stemming, stem: null, words: [own], complete: true, refused: null };
    if (typeof ctx.session.expandStem !== 'function') return { ...result, refused: 'this database cannot find the forms of a word' };
    const detected = ctx.stemming === AUTO ? await languagesOf(ctx, field) : null;
    if (ctx.stemming === AUTO && !detected) return { ...result, refused: "this database cannot tell a field's language" };
    const languages = detected?.languages ?? [ctx.stemming];
    const words = new Set([own]);
    const leftOut = [];
    let because = null;
    let stem = null;
    let complete = true;
    for (const language of languages) {
      let e;
      try {
        e = await ctx.session.expandStem(field, word, language, { signal: ctx.signal });
      } catch (error) {
        if (ctx.signal?.aborted || !isStemRefused(error)) throw error;
        leftOut.push(language);
        because ??= error?.message ?? String(error);
        continue;
      }
      stem ??= e?.stem ?? null;
      for (const w of e?.words ?? []) words.add(w);
      if (e?.complete === false) complete = false;
    }
    const named = detected ? languages.join('+') : ctx.stemming;
    if (leftOut.length === languages.length) return { ...result, language: named, refused: because };
    const expansion = { ...result, language: named, stem, words: [...words].sort(ordinal), complete };
    return leftOut.length > 0 ? { ...expansion, leftOut, leftOutBecause: because } : expansion;
  })();
  ctx.stems.set(key, found);
  return found;
}

// (2026-11-03, auto) A field's detected languages, once per query: `{ field, languages, guessed }`, or null when the session cannot tell.
function languagesOf(ctx, field) {
  let found = ctx.languages.get(field);
  if (found) return found;
  found = (async () => {
    if (typeof ctx.session.detectStemmingLanguages !== 'function') return null;
    const detected = await ctx.session.detectStemmingLanguages(field, { signal: ctx.signal });
    return detected?.languages?.length ? { field, languages: detected.languages, guessed: !!detected.guessed } : null;
  })();
  ctx.languages.set(field, found);
  return found;
}

// The fields a bare word is stemmed in, or null when stemming does not apply to the term (off, quoted, not one word, the unknown-field literal,
// or no word field among the fields it searches).
function stemFieldsOf(ctx, node) {
  if (!ctx.stemming || node.quoted || parseWords(node.term).length !== 1) return null;
  const field = node.field ?? ctx.fieldScope;
  if (field !== null && field !== undefined && !ctx.session.hasField(field)) return null;
  const fields = field === null || field === undefined ? ctx.defaults : [field];
  return fields.some((f) => ctx.session.hasField(f) && ctx.session.isWordField(f)) ? fields : null;
}

const isWordFieldOf = (ctx, f) => ctx.session.hasField(f) && ctx.session.isWordField(f);

// The ids holding any of `words` in `field`, as one stream (the engine's `anyTermStream` where it has one: a window's bitmap past a few words).
async function anyTerm(ctx, field, words) {
  const distinct = [...new Set(words)];
  if (distinct.length === 1) return rawTerm(ctx, field, distinct[0]);
  if (typeof ctx.session.anyTermStream === 'function') return ctx.session.anyTermStream(field, distinct, { signal: ctx.signal });
  return new OrStream(await Promise.all(distinct.map((w) => rawTerm(ctx, field, w))), ctx.signal);
}

// A bare word, stemmed: in each word field searched the records holding any of its forms (any other field read as a term is), the fields joined
// and restricted to the scope's type. One leaf, carrying its expansions.
async function stemmedTerm(node, ctx, fields) {
  const stems = await Promise.all(fields.filter((f) => isWordFieldOf(ctx, f)).map((f) => expansionOf(ctx, f, node.term)));
  throwIfAborted(ctx.signal);
  const open = async () => {
    const streams = await Promise.all(fields.map(async (f) => (isWordFieldOf(ctx, f) ? anyTerm(ctx, f, (await expansionOf(ctx, f, node.term)).words) : fieldTerm(ctx, f, node.term))));
    return scoped(ctx, streams.length === 1 ? streams[0] : new OrStream(streams, ctx.signal));
  };
  return withStems(await leaf(node, ctx, open), stems);
}

// A phrase's or proximity's bare slots, stemmed: `{ like, stems }` — `like` the slots to search by (a wildcard slot true, an any-of slot its forms,
// a plain word false), or null when no slot found a form beyond its word (the node is then searched as written). Null when stemming does not
// apply (off, no bare slot, or a field that holds no words).
async function stemSlots(ctx, node, field) {
  if (!ctx.stemming || !node.bare?.some(Boolean)) return null;
  const target = phraseField(ctx.session, field);
  if (!ctx.session.isWordField(target)) return null;
  const like = node.words.map((_, k) => !!node.like?.[k]);
  const expansions = await Promise.all(node.words.map(async (w, k) => {
    if (!node.bare[k] || node.like?.[k] || parseWords(w).length !== 1) return null;
    const expansion = await expansionOf(ctx, target, w);
    if (expansion.words.length > 1) like[k] = expansion.words;
    return expansion;
  }));
  throwIfAborted(ctx.signal);
  return { like: like.some(Array.isArray) ? like : null, stems: expansions.filter(Boolean) };
}

/**
 * The expansions a query's positive bare words are searched by, made (or read from `options.stems`) without evaluating anything: what the
 * display marks a query's matches by where part of it was not evaluated (the ranking terms of an unranked read). Each as `stems` holds them.
 * @param {object[]} nodes @param {import('../session.js').Session} session
 * @param {{ scope?: object|null, signal?: AbortSignal, stemming?: string|null, stems?: Map }} [options]
 */
export async function expandPositive(nodes, session, options = {}) {
  session = engineOf(session);
  const scope = options.scope ?? null;
  const ctx = {
    session, signal: signalOf(options), fieldScope: scope?.fieldScope ?? scope?.field ?? null, defaults: defaultFields(session),
    stemming: options.stemming ?? null, stems: options.stems ?? new Map(), languages: options.languages ?? new Map(),
  };
  if (!ctx.stemming) return [];
  const out = [];
  const walk = async (node, depth) => {
    if (!node || depth > MAX_TREE_DEPTH) return;
    switch (node.type) {
      case 'term':
        for (const f of stemFieldsOf(ctx, node) ?? []) if (isWordFieldOf(ctx, f)) out.push(await expansionOf(ctx, f, node.term));
        break;
      case 'phrase': case 'near': out.push(...((await stemSlots(ctx, node, node.field ?? ctx.fieldScope))?.stems ?? [])); break;
      case 'and': case 'or': for (const c of node.children ?? []) await walk(c, depth + 1); break;
      default: break;   // a NOT's words are not marked, and a wildcard is never stemmed
    }
  };
  for (const node of nodes ?? []) await walk(node, 0);
  return out;
}

// ---- terms -----------------------------------------------------------------------------------------------------------------------

// The unknown-field rule: a field the session does not index makes `field:term` one literal term over the default fields.
function resolved(ctx, field, term) {
  if (field !== null && field !== undefined && !ctx.session.hasField(field)) return { field: null, term: `${field}:${term}`, literal: true };
  return { field: field ?? null, term, literal: false };
}

const rawTerm = (ctx, field, term, data = 'none') => ctx.session.termStream(field, term, { data, signal: ctx.signal });

// The SPEC's field-kind rule: a term aimed at a WORD field is tokenized and every word must match there. The parser already splits every term
// aimed at a word field (a quoted one is a phrase node), so a term reaches here as one word; a term built by hand with several words still
// finds the records holding all of them (no adjacency). A value field matches exactly; a term that tokenizes to nothing is kept as-is (it
// matches nothing).
async function fieldTerm(ctx, field, term, data = 'none') {
  if (!ctx.session.isWordField?.(field)) return rawTerm(ctx, field, term, data);
  const words = [...new Set(parseWords(term))];
  if (words.length <= 1) return rawTerm(ctx, field, words[0] ?? term, data);
  return new AndStream(await Promise.all(words.map((w) => rawTerm(ctx, field, w, data))), { signal: ctx.signal });
}

/** The session's FindIdsAsync as a stream: one term, with the unknown-field and default-field rules, within the scope's type. */
async function termStream(ctx, field, term) {
  const r = resolved(ctx, field, term);
  const one = (f) => (r.literal ? rawTerm(ctx, f, r.term) : fieldTerm(ctx, f, r.term));
  const stream = r.field === null ? new OrStream(await Promise.all(ctx.defaults.map(one)), ctx.signal) : await one(r.field);
  return scoped(ctx, stream);
}

// A term's count from its postings' runs, where that is the answer: one field, one word or value, no type scope. Null otherwise (counted by a pass).
async function termCount(ctx, field, term) {
  if (ctx.schemaType || typeof ctx.session.countIds !== 'function') return null;
  const r = resolved(ctx, field, term);
  if (r.field === null) return null;
  let t = r.term;
  if (ctx.session.isWordField?.(r.field)) {
    const words = [...new Set(parseWords(t))];
    if (words.length > 1) return null;
    t = words[0] ?? t;
  }
  const n = await ctx.session.countIds(r.field, t, { signal: ctx.signal });
  return Number.isSafeInteger(n) ? n : null;
}

// ---- wildcards -------------------------------------------------------------------------------------------------------------------

/** The field a wildcard with no field and no scope searches (the explorer's FindLikeIdsAsync): the default WORD field alone. */
export const DEFAULT_WILDCARD_FIELD = 'SearchText';

// The records holding a term of `field` that matches `patternText` (ExplorerSession.FindLikeIdsAsync, exactly): the pattern lowered on a word
// field, kept as it is on a whole-value one; an unknown field is the unknown-field rule's literal, `field:pattern` over the default word field.
// The session answers the matches and, apart, the POSSIBLE ones (a term stored truncated); each possible one is checked against the record.
async function wildcardStream(ctx, field, patternText) {
  const { session, signal } = ctx;
  let effectiveField = field ?? DEFAULT_WILDCARD_FIELD;
  let text = patternText;
  if (field !== null && field !== undefined && !session.hasField(field)) {
    text = `${field.replaceAll(PATTERN_ESCAPE, PATTERN_ESCAPE + PATTERN_ESCAPE).replaceAll(STAR, PATTERN_ESCAPE + STAR)}:${patternText}`;
    effectiveField = DEFAULT_WILDCARD_FIELD;
  }
  if (typeof session.likeStream !== 'function') throw new Error('this backend cannot search by wildcard');
  const words = !!session.isWordField?.(effectiveField);
  const pattern = words ? WildcardPattern.parse(text).lowered() : WildcardPattern.parse(text);
  const { exact, possible } = await session.likeStream(effectiveField, pattern, { signal });
  throwIfAborted(signal);
  const checked = new CheckStream(possible, (page) => checkLike(ctx, effectiveField, pattern, words, page.ids), { pageIds: PHRASE_PAGE, signal });
  return scoped(ctx, new OrStream([exact, checked], signal));
}

/**
 * The records holding a term of `field` that `pattern` matches, EXACTLY (RecordCollection.FindLikeExactAsync, the server's corpus/ids `pattern`): the
 * pattern lowered on a word field, the possible matches (a term stored truncated) checked against each record. What the engine API's `ids` answers
 * for a pattern (src/store/engine.js), over an engine whose ids are numbers.
 * @param {object} session  the engine (`StoreSession`) @param {string} field
 * @param {WildcardPattern|string} pattern @param {{signal?: AbortSignal}} [options] @returns {Promise<number[]>} ascending
 */
export async function findLikeExact(session, field, pattern, options) {
  const signal = signalOf(options);
  const words = !!session.isWordField?.(field);
  const parsed = typeof pattern === 'string' ? WildcardPattern.parse(pattern) : pattern;
  const aimed = words ? parsed.lowered() : parsed;
  const found = await session.findLike(field, aimed, { signal });
  throwIfAborted(signal);
  const matched = idsOf(found.ids);
  const possible = idsOf(found.possible);
  if (possible.length === 0) return matched;
  const ctx = { session, signal };
  const kept = [];
  for (let at = 0; at < possible.length; at += PHRASE_PAGE) {
    const page = possible.slice(at, at + PHRASE_PAGE);
    for (const i of await checkLike(ctx, field, aimed, words, page)) kept.push(page[i]);
  }
  return union(matched, kept);
}

const idsOf = (x) => (Array.isArray(x) ? x : Array.isArray(x?.ids) ? x.ids : typeof x?.toArray === 'function' ? x.toArray() : []);

// The rows of `candidates` (at most a page) confirmed against each record: a word field's texts for a word the pattern matches, a value field's
// values (in stored form) for one it matches whole. A record that is gone is no match. Answers the kept rows' indexes, ascending.
async function checkLike(ctx, field, pattern, words, candidates) {
  const { session, signal } = ctx;
  const stored = pattern.stored();
  await yieldIfDue();   // a page of cached records is read without a turn for the keystroke that would abort this
  throwIfAborted(signal);
  const records = await session.records(candidates, { signal });
  throwIfAborted(signal);
  const verdicts = new Array(candidates.length).fill(false);
  for (let i = 0; i < candidates.length; ++i) {
    const entry = records[i];
    if (!entry) continue;   // gone since its postings were written
    if (words) {
      verdicts[i] = ownTexts(field, entry).some((t) => holdsWordLike(t, pattern));
    } else {
      const values = typeof session.fieldValues === 'function' ? await session.fieldValues(entry, field, { signal }) : [];
      verdicts[i] = values.some((v) => stored.isMatch(stripForS3(v)));
    }
  }
  return keptRows(verdicts);
}

const keptRows = (verdicts) => verdicts.flatMap((v, i) => (v ? [i] : []));

// ---- phrases and proximities -----------------------------------------------------------------------------------------------------

/** The field a phrase with no field (or an unknown one) is decided in by the phrase index (ExplorerSession.FindPhraseIdsAsync): SearchText. */
export const DEFAULT_PHRASE_FIELD = 'SearchText';

// The field a phrase or a proximity is decided in (ExplorerSession.FindPhraseIdsAsync): its own, or SearchText for none or for one the session does
// not index.
function phraseField(session, field) {
  return field !== null && field !== undefined && session.hasField(field) ? field : DEFAULT_PHRASE_FIELD;
}

// The records holding every one of `words` in `target`, within the scope's type: a phrase's or a proximity's candidates.
async function allWords(ctx, target, words) {
  const distinct = [...new Set(words)];
  if (distinct.length === 0) return new EmptyStream();
  const streams = await Promise.all(distinct.map((w) => fieldTerm(ctx, target, w)));
  return scoped(ctx, streams.length === 1 ? streams[0] : new AndStream(streams, { signal: ctx.signal }));
}

// Where the store keeps positions, the words' postings are read together with them (an aligned AND); a row is decided by `test(lists)` over each
// word's positions, and a row some word's posting carries no positions for is decided on the record (`decide`).
async function byPositions(ctx, target, words, test, what, method, decide) {
  const streams = await Promise.all(words.map((w) => rawTerm(ctx, target, w, 'positions')));
  const and = new AndStream(streams, { aligned: true, signal: ctx.signal });
  const checked = new CheckStream(and, async (page) => {
    const keep = [], undecided = [];
    for (let i = 0; i < page.ids.length; ++i) {
      const lists = page.columns.map((c) => c.positions?.[i] ?? null);
      if (lists.some((l) => l === null)) undecided.push(i);
      else if (test(lists)) keep.push(i);
    }
    if (undecided.length > 0) {
      const verdicts = await inCandidates(ctx, undecided.map((i) => page.ids[i]), what, method, decide);
      undecided.forEach((i, k) => { if (verdicts[k]) keep.push(i); });
      keep.sort((a, b) => a - b);
    }
    return keep;
  }, { signal: ctx.signal });
  return scoped(ctx, checked);
}

// Candidates decided on each record's own positions, a page of records at a time.
function byRecords(ctx, candidates, what, method, decide) {
  return new CheckStream(candidates, async (page) => keptRows(await inCandidates(ctx, page.ids, what, method, decide)), { pageIds: PHRASE_PAGE, signal: ctx.signal });
}

// The phrase index decides where the store keeps one (the words at consecutive positions, QueryEvaluator's FindPhraseIdsAsync); otherwise the
// candidates — the AND of the words' postings in the phrase's field, restricted to the scope's type — are decided one by one on their own positions
// (RecordCollection.FindPhraseInCandidatesAsync).
async function phraseStream(ctx, field, words) {
  const target = phraseField(ctx.session, field);
  const decide = (session, entry, options) => session.phraseInRecord(entry, target, words, options);
  if (words.length < 2) return allWords(ctx, target, words);
  if (ctx.session.keepsPositions) return byPositions(ctx, target, words, consecutive, 'a phrase', 'phraseInRecord', decide);
  return byRecords(ctx, await allWords(ctx, target, words), 'a phrase', 'phraseInRecord', decide);
}

// Whether the lists (word k's positions, ascending) hold word k at start + k for some start.
function consecutive(lists) {
  for (const start of lists[0]) if (lists.every((list, k) => holdsSorted(list, start + k))) return true;
  return false;
}

function holdsSorted(list, x) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (list[mid] < x) lo = mid + 1; else hi = mid; }
  return lo < list.length && list[lo] === x;
}

// A PROXIMITY, by the same rule as a phrase: the stored positions where the session keeps them, else the candidates — the AND of its words' postings
// in its field — each decided on its own positions by the window test (session.nearInRecord).
async function nearStream(ctx, field, words, range, ordered, like) {
  const target = phraseField(ctx.session, field);
  if (!(range >= words.length)) return new EmptyStream();
  if (like?.some(Boolean)) return nearWithWildcards(ctx, target, words, range, ordered, like);
  const decide = (session, entry, options) => session.nearInRecord(entry, target, words, range, ordered, options);
  if (words.length < 2) return allWords(ctx, target, words);
  if (ctx.session.keepsPositions) {
    const distinct = [...new Set(words)];
    const test = (lists) => withinRange(words, (w) => lists[distinct.indexOf(w)], range, ordered);
    return byPositions(ctx, target, distinct, test, 'a proximity', 'nearInRecord', decide);
  }
  return byRecords(ctx, await allWords(ctx, target, words), 'a proximity', 'nearInRecord', decide);
}

// A proximity with wildcard slots (RecordCollection.FindNearAsync over NearTerm slots): the candidates are the records holding each plain word AND,
// for each wildcard, a word of the field it matches. The postings decide them where the session keeps positions (session.findNearSlots); what they
// leave undecided, or every candidate without positions, is decided on its own positions (nearInRecord).
async function nearWithWildcards(ctx, target, words, range, ordered, like) {
  const plain = [...new Set(words.filter((_, k) => !like[k]))];
  // An any-of slot (a stemmed word's forms, 2026-11-02) is held by a record holding any of them; a wildcard slot by one holding a word it matches.
  const inputs = await Promise.all([
    ...plain.map((w) => fieldTerm(ctx, target, w)),
    ...words.flatMap((w, k) => (Array.isArray(like[k]) ? [anyTerm(ctx, target, like[k])] : like[k] ? [wildcardStream({ ...ctx, schemaType: null }, target, w)] : [])),
  ]);
  const candidates = await scoped(ctx, inputs.length === 1 ? inputs[0] : new AndStream(inputs, { signal: ctx.signal }));
  const decide = (session, entry, options) => session.nearInRecord(entry, target, words, range, ordered, { ...options, like });
  return new CheckStream(candidates, async (page) => {
    const byPostings = await ctx.session.findNearSlots?.(target, words, range, ordered, like, page.ids, { signal: ctx.signal });
    throwIfAborted(ctx.signal);
    const left = byPostings ? byPostings.undecided : page.ids;
    const decided = left.length === 0 ? [] : await inCandidates(ctx, left, 'a proximity', 'nearInRecord', decide);
    const yes = new Set(byPostings?.matched ?? []);
    left.forEach((id, k) => { if (decided[k]) yes.add(id); });
    return page.ids.flatMap((id, i) => (yes.has(id) ? [i] : []));
  }, { pageIds: PHRASE_PAGE, signal: ctx.signal });
}

// Decides each of `candidates` (at most a page) by `decide(session, entry, options)` on positions worked out from the record by the engine's
// numbering (session.phraseInRecord / nearInRecord, named by `method`): a verdict per candidate. A record the postings name that is gone is not a
// match.
async function inCandidates(ctx, candidates, what, method, decide) {
  const { session, signal } = ctx;
  if (typeof session[method] !== 'function') throw new Error(`this backend cannot decide ${what} without the phrase index`);
  await yieldIfDue();   // a page of cached records is read without a turn for the keystroke that would abort this
  throwIfAborted(signal);
  const records = await session.records(candidates, { signal });
  throwIfAborted(signal);
  const verdicts = new Array(candidates.length).fill(false);
  for (let k = 0; k < candidates.length; ++k) {
    const entry = records[k];
    if (!entry) continue;   // gone since its postings were written: nothing there holds it
    verdicts[k] = await decide(session, entry, { signal });
  }
  throwIfAborted(signal);
  return verdicts;
}

// The texts of `entry` that `field` (null: the default fields) was indexed from. A record's texts are already in memory, so they are checked
// whole. Only a possible wildcard match (a term the store kept truncated) reads them.
function ownTexts(field, entry) {
  const texts = [];
  const add = (value) => { if (typeof value === 'string' && value.length > 0) texts.push(value); };
  const file = entries.isFile(entry);
  const wantsName = field === null || field === 'FileName';
  const wantsText = field === null || field !== 'FileName';
  if (wantsName && file) add(entries.fileNameOf(entry));
  if (wantsText) {
    if (!file) add(entries.plainText(entry));
    add(entry.raw?.SearchText);
  }
  return texts;
}

/** Whether `text`, split by the indexer's tokenizer, holds a word `pattern` matches. */
export function holdsWordLike(text, pattern) {
  for (const word of parseWords(text)) if (pattern.isMatch(word)) return true;
  return false;
}

/**
 * Parses AND evaluates `text` under `options.scope` with the session's own word fields: `{ ok: false, error, position }` or
 * `{ ok: true, root, rank, query, ranked, top, result, scored }` — the parse (parser.js), the evaluated set expression and, for a ranked query, its
 * scored terms (scoredTerms). The order to SHOW the result in, and TOP's cut, is ranking.js `rankPage`.
 */
export async function search(text, session, options = {}) {
  session = engineOf(session);
  const parsed = parse(text, { fieldScope: options.scope?.fieldScope ?? options.scope?.field ?? null, isWordField: (p) => session.isWordField(p) });
  if (!parsed.ok) return parsed;
  const { root, rank, query, ranked, top } = parsed;
  const result = root === null ? null : await evaluate(root, session, options);
  const scored = ranked && result ? await scoredTerms(parsed, result, session, options) : [];
  return { ok: true, root, rank, query, ranked, top, result, scored };
}

/** What a leaf term searches for, as one string: two leaves with the same key find the same records (a weight is not part of it). */
export function termKey(node) {
  switch (node?.type) {
    case 'term': return JSON.stringify(['term', node.field ?? null, node.term]);
    case 'phrase': return JSON.stringify(['phrase', node.field ?? null, node.words]);
    case 'wildcard': return JSON.stringify(['wildcard', node.field ?? null, node.pattern]);
    case 'near': return JSON.stringify(['near', node.field ?? null, node.words, node.range, node.ordered, node.like ?? null]);   // a wildcard word is not that word
    default: return null;
  }
}

/** termKey, told apart by how the words were written where stemming applied: a bare word stems, the same word quoted does not. */
export function leafKey(node, stemming) {
  const key = termKey(node);
  return stemming && key !== null ? key + JSON.stringify([!!node.quoted, node.bare ?? null]) : key;
}

/**
 * The positive leaves of an evaluated tree (not under a NOT), distinct by termKey, in first-seen order: `[{ node, evaluated, stemmed }]`
 * (`stemmed`: a bare word that stood for several forms, scored as a wildcard is).
 * @param {Evaluated} evaluated
 */
export function positiveLeaves(evaluated) {
  const out = [];
  const seen = new Set();
  const walk = (e, depth) => {
    if (!e || depth > MAX_TREE_DEPTH) return;
    const node = e.node;
    switch (node?.type) {
      case 'term': case 'phrase': case 'wildcard': case 'near': {
        // A wildcard is one term, counted once however many of its terms a record holds (docs/QUERY_LANGUAGE.md §3).
        // A word written bare and stemmed is not the same term as the word written quoted (2026-11-02).
        const key = leafKey(node, !!e.stems);
        if (!seen.has(key)) { seen.add(key); out.push({ node, evaluated: e, stemmed: !!e.stemmed }); }
        break;
      }
      case 'not': break;   // excluded terms never score
      case 'and': case 'or': for (const c of e.children ?? []) walk(c, depth + 1); break;
      default: break;
    }
  };
  walk(evaluated, 0);
  return out;
}

/**
 * The SCORED TERMS of a parse (docs/QUERY_LANGUAGE.md §5, 2026-10-22), each with its evaluated clause and weight: `[{ node, weight, evaluated }]`. The
 * ranking terms when there are any, and only them, a term written more than once counted once at its largest weight; with none, the boolean query's
 * positive terms (the evaluated tree's leaves not under a NOT), weight 1. A ranking term the set expression does not hold (the boolean query has a
 * positive part, so the ranking terms only order it) is evaluated on its own, under the same scope; one it holds is read off `evaluated`.
 * @param {{ rank?: object[] }} parsed  parser.js's parse, or a request's `{ rank }`
 * @param {Evaluated} evaluated  the set expression, evaluated
 * @param {import('../session.js').Session} session
 * @param {{ scope?: object|null, signal?: AbortSignal, stemming?: string|null, stems?: Map }} [options]  as `evaluate` was given
 */
export async function scoredTerms(parsed, evaluated, session, options = {}) {
  session = engineOf(session);
  const leaves = positiveLeaves(evaluated);
  const rank = parsed?.rank ?? [];
  if (rank.length === 0) return leaves.map(({ node, evaluated: e, stemmed }) => ({ node, weight: 1, evaluated: e, stemmed }));
  const stemming = !!options.stemming;
  const known = new Map(leaves.map((l) => [leafKey(l.node, stemming), l.evaluated]));
  const wanted = new Map();
  for (const node of rank) {
    const key = leafKey(node, stemming);
    const weight = node.weight ?? 1;
    const had = wanted.get(key);
    if (!had) wanted.set(key, { node, weight });
    else if (weight > had.weight) had.weight = weight;
  }
  const out = await Promise.all([...wanted].map(async ([key, { node, weight }]) => {
    const e = known.get(key) ?? await evaluate(node, session, options);
    return { node, weight, evaluated: e, stemmed: !!e.stemmed };
  }));
  throwIfAborted(signalOf(options));
  return out;
}
