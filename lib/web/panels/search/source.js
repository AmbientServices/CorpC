// Reading a file's contents in bounded pieces: the file hit's KWIC (the first 256 KB) and the drill viewer (2 MB first, then 512 KB at a
// time as the reader nears the end — BEHAVIOR.Common §9.2). The session opens a file's contents (session.openContent, src/session/content.js),
// because the Documents `o` file viewer reads the same way: the file's BLOB first, a split document's recomposition on the store, the corpus last.
export {
  KWIC_SOURCE_BYTES, VIEW_FIRST_BYTES, VIEW_MORE_BYTES, RECOMPOSED_LABEL, sourceUrl, SourceReader, RecompositionReader, openContent,
  readHead, readHeadOf, isSplitDocument,
} from '../../../session/content.js';
