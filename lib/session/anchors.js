// Finds the piece an anchor link points at: a port of AnchorLookup (AtomicFileDatabaseExplorer/Data/AnchorLookup.cs).
//
// A piece in the link's OWN document wins over one anywhere else, because separate documents reuse the same names: every book in a library has a
// `chapter-1` and a `note-1`. Among equals the lowest id wins, which is the first one written. A piece answers to its Anchor and, when it was given
// several references, to each of them (`Json.ref`, matched as written); an Anchor is preferred.

/** The lowest of `ids` (ascending) that is also in `within` (null for no limit), or null. */
function lowest(ids, within) {
  for (let k = 0; k < ids.size; ++k) if (within === null || within.has(ids.at(k))) return ids.at(k);
  return null;
}

/**
 * The id of the piece `anchor` names, as seen from a link in the file `documentId`, or null when nothing answers.
 * @param {import('./session.js').CorpusSession} session
 * @param {string} anchor             without its `#`
 * @param {*} documentId              the FILE record the link was found in, or null when that is not known
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function findAnchor(session, anchor, documentId, options = {}) {
  const first = await session.findIds('Anchor', anchor, options);
  const pieces = documentId === null || documentId === undefined ? null : await session.findIds('ParentFolderId', String(documentId), options);
  const here = pieces === null ? null : lowest(first, pieces);
  if (here !== null) return here;
  const any = await session.findIds('Json.ref', anchor, options);
  return (pieces === null ? null : lowest(any, pieces)) ?? lowest(first, null) ?? lowest(any, null);
}
