// The modules the library and the store reader share (`import { parseWords, anchorOf } from 'web-atomic-file-database-explorer/shared'`): the inline
// renderer, the tokenizer, the tumbler, the part-file grammar, the proximity match and link metadata. Each is also a namespace here (`inline`, …)
// for a name two of them could one day both want.

export * from './inline.js';
export * from './links.js';
export * from './partgrammar.js';
export * from './proximity.js';
export * from './tokenizer.js';
export * from './tumbler.js';
export * as inline from './inline.js';
export * as links from './links.js';
export * as partgrammar from './partgrammar.js';
export * as proximity from './proximity.js';
export * as tokenizer from './tokenizer.js';
export * as tumbler from './tumbler.js';
