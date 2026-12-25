// STEMMING A LOG QUERY in the browser (docs/LOG_QUERY_LANGUAGE.md, section 3, *Stemming*; the model's QueryStemming.StemFieldsAsync with its
// TableStemSource): each BARE word on a field that holds words, or with no field in the table's ANY index, becomes any of the forms that field holds
// with its stem, read from the table's own word index where the engine searches that field's words.
//
// Pitch: a log reader who types "lanterns" means the lantern; the model finds both under the Stemming setting, and the browser must answer the same.
// Pledge: `stemLogQuery(parsed, language, table, shape)` → `{ parsed, stems }`: the parse with each bare word on words replaced by
// `{ type: 'stem', field, word, forms }` (the word itself among its forms, ascending) where the field holds another form, and `stems` each expansion
// (`{ word, field, forms, complete }`, or `refused` with why). A quoted word, a phrase, a proximity, a wildcard and a comparison are unchanged; a word with
// no field on a table with no ANY index (several fields at once) is searched as written, as the model leaves it. The expansion is
// src/session/query/stems.js `expandStemIn`, over an engine made of the table: its word index's terms (`terms`, a prefix seek) and their ids.
// Plan: one walk of the tree, bounded by the parser's nesting depth; each distinct (path, word) expanded once.

import { expandStemIn, isStemRefused } from './query/stems.js';
import { ANY_FIELD } from '../shared/query/logquery.js';
import { AUTO, detectStemmingLanguages } from '../shared/detect.js';
import { WildcardPattern, stripForS3 } from '../shared/wildcard.js';
import { parseWords } from '../shared/words.js';

/**
 * (2026-11-11) The reads a language DETECTION makes of one word path of a table (the engine's StemmingEvidenceSource over this table's index): a sample of
 * ids from windows spread over the indexed count (each window the present ids from its start), the words in a range of the path's terms, the words holding
 * a fragment (through the wildcard index), and a marker word's holders among the sample.
 */
export function tableEvidenceSource(table, path) {
  return {
    keepsWildcardIndex: !!table.kept?.wildcard,
    async sample(windows, perWindow) {
      const sample = new Set();
      const count = await table.countIndexed({});
      if (!(count > 0)) return sample;
      const taken = await Promise.all(Array.from({ length: windows }, async (_, window) => {
        const start = Math.floor((count * window) / windows);
        const ids = [];
        for await (const { id } of table.records({ after: start === 0 ? null : start - 1 })) {
          if (ids.length >= perWindow) break;
          ids.push(id);
        }
        return ids;
      }));
      for (const ids of taken) for (const id of ids) sample.add(id);
      return sample;
    },
    async countWords(low, high, limit) {
      if (!(limit > 0)) return 0;
      let prefix = '';
      while (prefix.length < low.length && prefix.length < high.length && low[prefix.length] === high[prefix.length]) prefix += low[prefix.length];
      let count = 0;
      for await (const [term] of table.terms(path, prefix, {})) {
        if (term < low) continue;
        if (term >= high || ++count >= limit) break;
      }
      return count;
    },
    async countWordsContaining(fragment, limit) {
      if (!(limit > 0) || !this.keepsWildcardIndex) return 0;
      const seen = new Set();
      for await (const rotation of table.rotations(fragment, {})) {
        if (rotation.field !== path || seen.has(rotation.term)) continue;
        seen.add(rotation.term);
        if (seen.size >= limit) break;
      }
      return seen.size;
    },
    async countHolders(word, sample) {
      if (!sample?.size) return 0;
      const tokens = parseWords(word);
      if (tokens.length !== 1) return 0;   // a marker the tokenizer splits is never a stored word
      let count = 0;
      for (const id of await table.termIds(path, stripForS3(tokens[0]), {})) if (sample.has(id)) ++count;
      return count;
    },
  };
}

/** Each table's detections, by word path: a promise of `{ languages, guessed, reads }`, worked out once (the model keeps them for its session). */
const _detections = new WeakMap();
function languagesOf(table, path) {
  let kept = _detections.get(table);
  if (!kept) { kept = new Map(); _detections.set(table, kept); }
  if (!kept.has(path)) {
    const found = detectStemmingLanguages(tableEvidenceSource(table, path), {});
    found.catch(() => kept.delete(path));
    kept.set(path, found);
  }
  return kept.get(path);
}

const MAX_DEPTH = 300;

/** The index path a field's words are read at (the engine's planner's WordTermOf): a declared field's name, an open name as written, `~any` for `*`. */
function wordPathOf(field, shape) {
  const target = shape.resolve(field);
  switch (target.kind) {
    case 'declared': return target.field.name + (field && field.includes('.') ? field.slice(field.indexOf('.')) : '');
    case 'open': return field;
    case 'any': return '~any';
    default: return null;
  }
}

// An engine of one table, for expandStemIn: its terms under a path read by a prefix seek, a term's holders counted from its ids.
function tableEngine(table) {
  return {
    hasField: () => true,
    isWordField: () => true,
    keptTextIndexes: () => table.kept ?? { wildcard: false },
    countIds: async (path, term, options) => (await table.termIds(path, term, options)).length,
    async *termsLike(path, pattern, options) {
      const prefix = pattern.pieces[0] ?? '';
      for await (const [term] of table.terms(path, prefix, options)) if (pattern.isMatch(term)) yield { term, possible: false };
    },
  };
}

/** The parse with its bare words stemmed in `language` (see the header; `auto`: each word path's own language(s), detected); null leaves it as it is. */
export async function stemLogQuery(parsed, language, table, shape, options = {}) {
  if (!language || !parsed?.ok || parsed.root === null) return { parsed, stems: [] };
  const engine = tableEngine(table);
  const cache = new Map();
  const stems = [];
  async function formsOf(field, word) {
    const path = wordPathOf(field, shape);
    if (path === null) return null;
    const key = `${path}\u0000${word}`;
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        try {
          // (2026-11-11) under `auto`, the forms of every language the path's words are detected in, together; one that cannot expand here is left out
          const languages = language === AUTO ? (await languagesOf(table, path)).languages : [language];
          const all = new Set([word]);
          let complete = true;
          let expanded = false;
          let refusal = null;
          for (const each of languages) {
            try {
              const { words, complete: whole } = await expandStemIn(engine, path, word, each, options);
              for (const w of words) all.add(w);
              complete &&= whole;
              expanded = true;
            } catch (e) {
              if (e?.name === 'AbortError' || language !== AUTO) throw e;
              refusal ??= e;
            }
          }
          if (!expanded && refusal) throw refusal;
          const forms = [...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          stems.push({ word, field: field ?? ANY_FIELD, forms, complete, ...(language === AUTO ? { languages } : {}) });
          return forms;
        } catch (e) {
          if (e?.name === 'AbortError') throw e;
          stems.push({ word, field: field ?? ANY_FIELD, forms: [word], refused: isStemRefused(e) ? e.message : String(e?.message ?? e) });
          return null;
        }
      })());
    }
    return cache.get(key);
  }
  async function walk(node, depth) {
    if (!node || depth > MAX_DEPTH) return node;
    switch (node.type) {
      case 'and': case 'or': {
        const children = [];
        for (const c of node.children) children.push(await walk(c, depth + 1));
        return Object.freeze({ ...node, children: Object.freeze(children) });
      }
      case 'not': return Object.freeze({ ...node, child: await walk(node.child, depth + 1) });
      case 'term': {
        if (node.quoted || !shape.isWordField(node.field)) return node;
        const forms = await formsOf(node.field, node.term);
        if (!forms || (forms.length === 1 && forms[0] === node.term)) return node;
        return Object.freeze({ type: 'stem', field: node.field, word: node.term, forms: Object.freeze(forms) });
      }
      case 'phrase': case 'near': {
        // A prefix proximity's (or its phrase's) BARE words stand for their forms, each an any-of slot (QueryStemming's SlotsAsync); a phrase so
        // stemmed is the ordered proximity whose range is its word count, which is how a phrase of any-of slots is asked for.
        if (!node.bare?.some(Boolean) || !shape.isWordField(node.field)) return node;
        const anyOf = [];
        let any = false;
        for (let k = 0; k < node.words.length; ++k) {
          const forms = node.bare[k] && !node.like?.[k] ? await formsOf(node.field, node.words[k]) : null;
          anyOf.push(forms ? Object.freeze(forms) : null);
          any ||= forms !== null;
        }
        if (!any) return node;
        return node.type === 'phrase'
          ? Object.freeze({ type: 'near', field: node.field, words: node.words, range: node.words.length, ordered: true, bare: node.bare, anyOf: Object.freeze(anyOf) })
          : Object.freeze({ ...node, anyOf: Object.freeze(anyOf) });
      }
      default: return node;
    }
  }
  const rank = [];
  for (const t of parsed.rank) rank.push(await walk(t, 0));
  const query = parsed.query === null ? null : await walk(parsed.query, 0);
  const root = await walk(parsed.root, 0);
  return { parsed: { ...parsed, root, rank: Object.freeze(rank), query }, stems };
}
