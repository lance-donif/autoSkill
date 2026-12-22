// Precomputed flat-slab TAAT BM25F corpus index builder and bilingual query expansion for STAIR.
import type { DocumentLeaf } from './knowledge-stair-parsers.mts';
import {
  addTermToPostings,
  BM25_K1,
  BM25_K1_PLUS_1,
  buildTermFreq,
  CJK_PHRASES_BY_FIRST,
  CONCEPT_GROUP_WEIGHT,
  HAS_CJK_RE,
  isAsciiVocabTerm,
  isCjkCode,
  isWithinEditOne,
  JSON_FOLD_NOISE_TOKENS,
  normalizePhraseText,
  SCHEMA_NOISE_TOKENS,
  SYNONYM_MAP,
  TF_ANC_MUL,
  TF_PATH_MUL,
  TF_TITLE_MUL,
  tokenizeDirectlyIntoPostings,
  tokenizeText,
  type CjkPhraseEntry,
  type TokenizeCounters,
} from './knowledge-stair-tokenize.mts';

export const STRICT_CODE_RE = /[A-Z0-9]{2,}_[A-Z0-9_]+|\/[a-z0-9_/-]{4,}/i;
const CODE_OR_NUM_RE = /[0-9_/:=-]|^[a-z][a-z0-9]+$/;

export interface CorpusDocInput {
  path: string;
  title: string;
  leaves: DocumentLeaf[];
}

export interface IndexEntry {
  path: string;
  docTitle: string;
  docId: number;
  leaf: DocumentLeaf;
  lowerText: string;
  normPrimaryText: string;
  hasCjk: boolean;
  compactText: string | undefined;
  compactLower: string | undefined;
}

export interface PostingEntry {
  idf: number;
  docCombined: number;
  start: number;
  end: number;
}

export interface ConceptItem {
  id: string;
  terms: string[];
  isBridged: boolean;
  groupWeight: number;
}

export interface PrimaryTerm {
  orig: string;
  term: string;
  isExact: boolean;
  isCodeOrNum: boolean;
}

export interface ExpandedQuery {
  weighted: Map<string, number>;
  primaryTerms: PrimaryTerm[];
  concepts: ConceptItem[] | null;
  inVocabPrimaryCount: number;
  bridgedGroupsCount: number;
  isCrossLingual: boolean;
}

export interface CorpusIndex {
  entries: IndexEntry[];
  postings: Map<string, PostingEntry>;
  postingIds: Int32Array;
  postingWeights: Float32Array;
  docTerms: Map<string, Set<string>>;
  docTermsArr: Set<string>[];
  docDf: Map<string, number>;
  totalDocs: number;
  cjkLeafCount: number;
  cjkTokenRatio: number;
  docIsAsciiDominant: Uint8Array;
  hasAsciiDominantDoc: boolean;
  asciiVocabByLen: Map<number, string[]>;
  avgTitle: number;
  avgAnc: number;
  avgBody: number;
  avgPath: number;
  totalLeaves: number;
  _scores: Float64Array;
  _matchedIdf: Float64Array;
  _matchedPrimary: Uint16Array;
  _stamp: Int32Array;
  _touched: Int32Array;
  _gen: number;
  _heap: Float64Array;
  _candIndices: number[];
  _weighted: Map<string, number>;
  _seenBase: Set<string>;
  _selectedIds: Set<string>;
  _selected: number[];
  _cmpCand: (a: number, b: number) => number;
  _docScores: Float64Array;
  _docSat: Int32Array;
  _docStamp: Int32Array;
  _docGen: number;
}

interface MatchedCjkGroup {
  phrase: string;
  peers: string[];
  weight: number;
}

export function buildCorpusIndex(docs: readonly CorpusDocInput[]): CorpusIndex {
  const entries: IndexEntry[] = [];
  const rawPostings = new Map<string, number[]>(); // term -> [entryIdx, packedSmiTf, ...]
  const docTerms = new Map<string, Set<string>>();
  const docTermsArr: Set<string>[] = [];
  const docPathToId = new Map<string, number>();
  const docDf = new Map<string, number>();
  const asciiVocab = new Set<string>();

  let approxLeaves = 0;
  for (let d = 0; d < docs.length; d += 1) {
    const doc = docs[d];
    if (!doc) continue;
    approxLeaves += doc.leaves.length;
    const dp = doc.path;
    if (!docPathToId.has(dp)) {
      const docId = docTermsArr.length;
      docPathToId.set(dp, docId);
      const dTerms = new Set<string>();
      docTerms.set(dp, dTerms);
      docTermsArr.push(dTerms);
    }
  }
  const totalDocs = docTermsArr.length;
  const trackDocTerms = totalDocs >= 2;

  const titleLens = new Int32Array(approxLeaves);
  const ancLens = new Int32Array(approxLeaves);
  const bodyLens = new Int32Array(approxLeaves);
  const pathLens = new Int32Array(approxLeaves);

  let sumTitle = 0;
  let sumAnc = 0;
  let sumBody = 0;
  let sumPath = 0;
  let cjkLeafCount = 0;
  const counters: TokenizeCounters = { cjkTokenCount: 0, asciiTokenCount: 0, totalPostings: 0 };

  for (let d = 0; d < docs.length; d += 1) {
    const doc = docs[d];
    if (!doc) continue;
    const docId = docPathToId.get(doc.path) ?? 0;
    const dTerms = trackDocTerms ? (docTermsArr[docId] ?? null) : null;

    const pathTokens = tokenizeText(doc.path, { includeUnigrams: false });
    const pathTf = buildTermFreq(pathTokens);
    const pathEntries = [...pathTf.entries()];
    const pathLen = pathTokens.length || 1;
    const leaves = doc.leaves;

    for (let li = 0; li < leaves.length; li += 1) {
      const leaf = leaves[li];
      if (!leaf) continue;
      const entryIdx = entries.length;

      const noiseSet = leaf.is_schema_leaf
        ? SCHEMA_NOISE_TOKENS
        : leaf.is_folded_json
          ? JSON_FOLD_NOISE_TOKENS
          : null;
      const titleSource = leaf.primary_text ? `${leaf.leaf_title} ${leaf.primary_text}` : leaf.leaf_title;
      const tLen = tokenizeDirectlyIntoPostings(titleSource, false, rawPostings, entryIdx, TF_TITLE_MUL, dTerms, asciiVocab, counters, noiseSet) || 1;
      const aLen = tokenizeDirectlyIntoPostings(leaf.ancestors || '', false, rawPostings, entryIdx, TF_ANC_MUL, dTerms, asciiVocab, counters, noiseSet) || 1;
      const bLen = tokenizeDirectlyIntoPostings(leaf.content, false, rawPostings, entryIdx, 1, dTerms, asciiVocab, counters, noiseSet) || 1;
      for (let pe = 0; pe < pathEntries.length; pe += 1) {
        const pair = pathEntries[pe];
        if (!pair) continue;
        const pTerm = pair[0];
        if (noiseSet?.has(pTerm)) continue;
        addTermToPostings(rawPostings, pTerm, entryIdx, pair[1] * TF_PATH_MUL, dTerms, asciiVocab, counters);
      }

      titleLens[entryIdx] = tLen;
      ancLens[entryIdx] = aLen;
      bodyLens[entryIdx] = bLen;
      pathLens[entryIdx] = pathLen;

      sumTitle += tLen;
      sumAnc += aLen;
      sumBody += bLen;
      sumPath += pathLen;

      const lowerText = `${leaf.toc_path}\n${leaf.content}`.toLowerCase();
      const hasCjk = HAS_CJK_RE.test(lowerText);
      if (hasCjk) cjkLeafCount += 1;

      const normPrimaryText = normalizePhraseText(leaf.primary_text || leaf.leaf_title);
      entries.push({
        path: doc.path,
        docTitle: doc.title,
        docId,
        leaf,
        lowerText,
        normPrimaryText,
        hasCjk,
        compactText: undefined,
        compactLower: undefined,
      });
    }
  }
  const { cjkTokenCount, asciiTokenCount, totalPostings } = counters;

  const docIsAsciiDominant = new Uint8Array(totalDocs);
  let hasAsciiDominantDoc = false;
  if (trackDocTerms) {
    for (let d = 0; d < totalDocs; d += 1) {
      let dCjk = 0;
      let dAscii = 0;
      const dTerms = docTermsArr[d];
      if (!dTerms) continue;
      for (const term of dTerms) {
        docDf.set(term, (docDf.get(term) ?? 0) + 1);
        if (isCjkCode(term.charCodeAt(0))) dCjk += 1;
        else {
          dAscii += 1;
        }
      }
      if (dAscii > 0 && dCjk / (dCjk + dAscii) < 0.25) {
        docIsAsciiDominant[d] = 1;
        hasAsciiDominantDoc = true;
      }
    }
  } else if (totalDocs === 1) {
    if (asciiTokenCount > 0 && cjkTokenCount / (cjkTokenCount + asciiTokenCount) < 0.25) {
      docIsAsciiDominant[0] = 1;
      hasAsciiDominantDoc = true;
    }
  }

  const asciiVocabByLen = new Map<number, string[]>();
  for (const term of asciiVocab) {
    const tLen = term.length;
    let bucket = asciiVocabByLen.get(tLen);
    if (!bucket) {
      bucket = [];
      asciiVocabByLen.set(tLen, bucket);
    }
    bucket.push(term);
  }

  const totalLeaves = entries.length;
  const n = Math.max(1, totalLeaves);
  const avgTitle = sumTitle / n || 1;
  const avgAnc = sumAnc / n || 1;
  const avgBody = sumBody / n || 1;
  const avgPath = sumPath / n || 1;

  const titleFactors = new Float64Array(totalLeaves);
  const ancFactors = new Float64Array(totalLeaves);
  const bodyFactors = new Float64Array(totalLeaves);
  const pathFactors = new Float64Array(totalLeaves);

  for (let i = 0; i < totalLeaves; i += 1) {
    titleFactors[i] = 3.4 / (0.45 + 0.55 * ((titleLens[i] ?? 0) / avgTitle));
    ancFactors[i] = 2.2 / (0.55 + 0.45 * ((ancLens[i] ?? 0) / avgAnc));
    bodyFactors[i] = 1.1 / (0.35 + 0.65 * ((bodyLens[i] ?? 0) / avgBody));
    pathFactors[i] = 0.9 / (0.65 + 0.35 * ((pathLens[i] ?? 0) / avgPath));
  }

  // Precompute query-independent BM25F weights into a SINGLE flat slab arena (1 Int32Array + 1 Float32Array).
  const postingIds = new Int32Array(totalPostings);
  const postingWeights = new Float32Array(totalPostings);
  const postings = new Map<string, PostingEntry>();
  let slabCursor = 0;

  for (const [term, rawList] of rawPostings.entries()) {
    const freq = rawList.length >> 1;
    const idf = Math.log(1 + (totalLeaves - freq + 0.5) / (freq + 0.5));
    const dFreq = trackDocTerms ? (docDf.get(term) ?? 0) : 0;
    const docIdf = dFreq > 0 ? Math.log(1 + (totalDocs - dFreq + 0.5) / (dFreq + 0.5)) : 0;
    const docCombined = trackDocTerms ? (docIdf ** 1.2) * 1.45 + idf * 0.22 : 0;
    const start = slabCursor;

    for (let k = 0; k < freq; k += 1) {
      const base = k << 1;
      const idx = rawList[base] ?? 0;
      const packed = rawList[base + 1] ?? 0;
      const tfBody = packed & 4095;
      const tfTitle = (packed >>> 12) & 63;
      const tfAnc = (packed >>> 18) & 63;
      const tfPath = (packed >>> 24) & 63;

      const normTf = (
        tfTitle * (titleFactors[idx] ?? 0)
        + tfAnc * (ancFactors[idx] ?? 0)
        + tfBody * (bodyFactors[idx] ?? 0)
        + tfPath * (pathFactors[idx] ?? 0)
      );
      postingIds[slabCursor] = idx;
      postingWeights[slabCursor] = idf * ((normTf * BM25_K1_PLUS_1) / (normTf + BM25_K1));
      slabCursor += 1;
    }

    postings.set(term, { idf, docCombined, start, end: slabCursor });
  }

  const _scores = new Float64Array(totalLeaves);
  const _matchedIdf = new Float64Array(totalLeaves);
  const _cmpCand = (a: number, b: number): number => {
    const diffScore = (_scores[b] ?? 0) - (_scores[a] ?? 0);
    if (diffScore !== 0) return diffScore;
    const diffIdf = (_matchedIdf[b] ?? 0) - (_matchedIdf[a] ?? 0);
    if (diffIdf !== 0) return diffIdf;
    const pathA = entries[a]?.path ?? '';
    const pathB = entries[b]?.path ?? '';
    return pathA < pathB ? -1 : pathA > pathB ? 1 : 0;
  };

  return {
    entries,
    postings,
    postingIds,
    postingWeights,
    docTerms,
    docTermsArr,
    docDf,
    totalDocs,
    cjkLeafCount,
    cjkTokenRatio: cjkTokenCount / Math.max(1, cjkTokenCount + asciiTokenCount),
    docIsAsciiDominant,
    hasAsciiDominantDoc,
    asciiVocabByLen,
    avgTitle,
    avgAnc,
    avgBody,
    avgPath,
    totalLeaves,
    _scores,
    _matchedIdf,
    _matchedPrimary: new Uint16Array(totalLeaves),
    _stamp: new Int32Array(totalLeaves),
    _touched: new Int32Array(totalLeaves),
    _gen: 0,
    _heap: new Float64Array(64),
    _candIndices: [],
    _weighted: new Map<string, number>(),
    _seenBase: new Set<string>(),
    _selectedIds: new Set<string>(),
    _selected: [],
    _cmpCand,
    _docScores: new Float64Array(totalDocs),
    _docSat: new Int32Array(totalDocs),
    _docStamp: new Int32Array(totalDocs),
    _docGen: 0,
  };
}

function extractCjkConceptPhrases(query: string, postings: Map<string, PostingEntry>): Map<number, MatchedCjkGroup> {
  const matchedGroups = new Map<number, MatchedCjkGroup>();
  const qLen = query.length;
  let pos = 0;
  while (pos < qLen) {
    if (!isCjkCode(query.charCodeAt(pos))) {
      pos += 1;
      continue;
    }
    const runStart = pos;
    pos += 1;
    while (pos < qLen && isCjkCode(query.charCodeAt(pos))) {
      pos += 1;
    }
    if (pos - runStart < 2) continue;
    let i = runStart;
    while (i < pos) {
      const ch = query[i];
      const candidates = ch !== undefined ? CJK_PHRASES_BY_FIRST.get(ch) : undefined;
      let bestCand: CjkPhraseEntry | null = null;
      let bestPeers: string[] | null = null;
      if (candidates) {
        for (let c = 0; c < candidates.length; c += 1) {
          const cand = candidates[c];
          if (!cand) continue;
          const pLen = cand.phrase.length;
          if (i + pLen > pos) continue;
          if (!query.startsWith(cand.phrase, i)) continue;
          let inVocabPeers: string[] | null = null;
          for (const peer of cand.peers) {
            if (postings.has(peer)) {
              if (!inVocabPeers) inVocabPeers = [];
              inVocabPeers.push(peer);
            }
          }
          if (inVocabPeers && inVocabPeers.length > 0) {
            bestCand = cand;
            bestPeers = inVocabPeers;
            break; // Candidates are sorted longest-first -> greedy longest match
          }
        }
      }
      if (bestCand && bestPeers) {
        const existing = matchedGroups.get(bestCand.groupId);
        if (!existing || bestCand.phrase.length > existing.phrase.length) {
          matchedGroups.set(bestCand.groupId, {
            phrase: bestCand.phrase,
            peers: bestPeers,
            weight: CONCEPT_GROUP_WEIGHT[bestCand.groupId] ?? 1.0,
          });
        }
        i += bestCand.phrase.length;
      } else {
        i += 1;
      }
    }
  }
  return matchedGroups;
}

export function expandQueryTerms(query: string, index: CorpusIndex): ExpandedQuery {
  const postings = index.postings;
  const needConcepts = index.totalDocs >= 2;
  const rawTokens = tokenizeText(query, { includeUnigrams: false });
  const baseTokens = rawTokens.length > 0 ? rawTokens : tokenizeText(query, { includeUnigrams: true });

  const weighted = index._weighted;
  weighted.clear();
  const seenBase = index._seenBase;
  seenBase.clear();
  const primaryTerms: PrimaryTerm[] = [];
  const concepts: ConceptItem[] | null = needConcepts ? [] : null;
  const seenConceptKeys: Set<string> | null = needConcepts ? new Set<string>() : null;

  let inVocabPrimaryCount = 0;
  let cjkPrimaryCount = 0;
  let inVocabCjkPrimaryCount = 0;

  for (let u = 0; u < baseTokens.length; u += 1) {
    const tok = baseTokens[u];
    if (tok === undefined || seenBase.has(tok)) continue;
    seenBase.add(tok);
    const isCodeOrNum = CODE_OR_NUM_RE.test(tok);
    const boost = isCodeOrNum ? 1.25 : 1.0;
    let resolved = tok;
    let weight = boost;
    let inVocab = postings.has(tok);

    // 1-edit typo tolerance for ASCII tokens >= 5 chars not found in corpus (bucketed by length)
    if (!inVocab && isAsciiVocabTerm(tok)) {
      let found: string | null = null;
      for (let len = tok.length - 1; len <= tok.length + 1 && !found; len += 1) {
        const bucket = index.asciiVocabByLen.get(len);
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b += 1) {
          const candidate = bucket[b];
          if (candidate !== undefined && isWithinEditOne(tok, candidate)) {
            found = candidate;
            break;
          }
        }
      }
      if (found) {
        resolved = found;
        weight = boost * 0.85;
        inVocab = true;
      }
    }

    if ((weighted.get(resolved) ?? 0) < weight) {
      weighted.set(resolved, weight);
    }
    const tokIsCjk = isCjkCode(tok.charCodeAt(0));
    if (tokIsCjk) cjkPrimaryCount += 1;
    if (inVocab) {
      inVocabPrimaryCount += 1;
      if (tokIsCjk) inVocabCjkPrimaryCount += 1;
      if (concepts && seenConceptKeys) {
        const cKey = `p:${resolved}`;
        if (!seenConceptKeys.has(cKey)) {
          seenConceptKeys.add(cKey);
          concepts.push({ id: cKey, terms: [resolved], isBridged: false, groupWeight: 1.0 });
        }
      }
    }
    primaryTerms.push({ orig: tok, term: resolved, isExact: resolved === tok, isCodeOrNum });

    // Token-level bilingual concept bridge
    const peers = SYNONYM_MAP.get(resolved) ?? SYNONYM_MAP.get(tok);
    if (peers) {
      const matchedPeers: string[] | null = concepts ? [] : null;
      for (const peer of peers) {
        if (postings.has(peer)) {
          if (matchedPeers) matchedPeers.push(peer);
          if (!weighted.has(peer)) weighted.set(peer, 0.55);
        }
      }
      if (matchedPeers && matchedPeers.length > 0 && !inVocab && concepts && seenConceptKeys) {
        const cKey = `t:${tok}`;
        if (!seenConceptKeys.has(cKey)) {
          seenConceptKeys.add(cKey);
          concepts.push({ id: cKey, terms: matchedPeers, isBridged: true, groupWeight: 0.85 });
        }
      }
    }
  }

  // Phrase-level longest-match CJK concept bridge (extracts 2-5 char concepts inside continuous Chinese sentences)
  const cjkGroups = extractCjkConceptPhrases(query, postings);
  const bridgedGroupsCount = cjkGroups.size;
  let queryHasCjk = false;
  for (let i = 0; i < query.length; i += 1) {
    if (isCjkCode(query.charCodeAt(i))) {
      queryHasCjk = true;
      break;
    }
  }
  const inVocabRatio = inVocabPrimaryCount / Math.max(1, primaryTerms.length);
  const inVocabCjkRatio = cjkPrimaryCount > 0 ? inVocabCjkPrimaryCount / cjkPrimaryCount : 0;
  const hasLowSameScriptOverlap = inVocabPrimaryCount === 0
    || (inVocabRatio < 0.18 && inVocabCjkRatio < 0.18)
    || (index.hasAsciiDominantDoc && inVocabCjkPrimaryCount <= 1 && inVocabRatio < 0.22);
  const isCrossLingual = queryHasCjk
    && (index.cjkTokenRatio < 0.25 || index.hasAsciiDominantDoc)
    && bridgedGroupsCount > 0
    && hasLowSameScriptOverlap;

  // In cross-lingual mode, rely on clean per-group longest-match concepts instead of noisy 2-char token bridges
  const effectiveConcepts: ConceptItem[] | null = concepts
    ? (isCrossLingual ? concepts.filter((c) => !c.isBridged) : concepts)
    : null;

  if (isCrossLingual) {
    for (const [term, w] of weighted.entries()) {
      if (w < 0.8 && !postings.has(term)) continue;
      if (w <= 0.6) weighted.delete(term);
    }
  }

  for (const [groupId, info] of cjkGroups.entries()) {
    const peerList = info.peers;
    const gw = info.weight;
    if (effectiveConcepts && seenConceptKeys) {
      const cKey = `g:${groupId}`;
      if (!seenConceptKeys.has(cKey)) {
        seenConceptKeys.add(cKey);
        effectiveConcepts.push({ id: cKey, terms: peerList, isBridged: true, groupWeight: gw });
      }
    }
    const bridgeWeight = (isCrossLingual ? 1.0 : 0.62) * gw;
    for (let p = 0; p < peerList.length; p += 1) {
      const peer = peerList[p];
      if (peer !== undefined && (weighted.get(peer) ?? 0) < bridgeWeight) {
        weighted.set(peer, bridgeWeight);
      }
    }
  }

  return {
    weighted,
    primaryTerms,
    concepts: effectiveConcepts,
    inVocabPrimaryCount,
    bridgedGroupsCount,
    isCrossLingual,
  };
}
