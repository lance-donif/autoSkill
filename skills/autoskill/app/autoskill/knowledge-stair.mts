// Structure-Aware Information Retriever (STAIR, arXiv:2609.03874) for multi-format project knowledge.
// Backwards-compatible barrel re-exporting 100% of the public API from cohesive, acyclic submodules:
//   knowledge-stair-tokenize.mts -> knowledge-stair-parsers.mts
//   knowledge-stair-tokenize.mts -> knowledge-stair-index.mts -> knowledge-stair-search.mts
export {
  INDEXABLE_EXTENSIONS,
  isCjk,
  tokenizeText,
  type TokenizeOptions,
} from './knowledge-stair-tokenize.mts';

export {
  extractDocumentLeaves,
  type DocumentLeaf,
} from './knowledge-stair-parsers.mts';

export {
  buildCorpusIndex,
  type CorpusDocInput,
  type CorpusIndex,
  type IndexEntry,
  type PostingEntry,
} from './knowledge-stair-index.mts';

export {
  searchCorpus,
  type SearchMatch,
  type SearchOptions,
} from './knowledge-stair-search.mts';
