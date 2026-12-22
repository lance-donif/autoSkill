// STAIR search scoring, proximity boost, dual-mode abstention gate, and residual multi-hop expansion.
import { textOrEmpty } from './core/text.mts';
import {
  expandQueryTerms,
  STRICT_CODE_RE,
  type ConceptItem,
  type CorpusIndex,
  type IndexEntry,
} from './knowledge-stair-index.mts';
import { normalizePhraseText, postingHasEntry } from './knowledge-stair-tokenize.mts';

export interface SearchMatch {
  path: string;
  title: string;
  excerpt: string;
  section_id: string;
  leaf_title: string;
  section_title: string;
  toc_path: string;
  is_leaf: boolean;
  offset: number;
  length: number;
  score: number;
}

export interface SearchOptions {
  limit?: number;
}

// Per-concept-group max-pooling with precomputed document-level concept-IDF & generic-attribute dampening.
function scoreDocumentConceptsInto(
  docId: number,
  concepts: readonly ConceptItem[] | null,
  index: CorpusIndex,
  docScores: Float64Array,
  docSat: Int32Array,
): void {
  const dTerms = index.docTermsArr[docId];
  if (!dTerms || !concepts?.length) {
    docScores[docId] = 0;
    docSat[docId] = 0;
    return;
  }

  const postings = index.postings;
  let idfSum = 0;
  let satisfiedConcepts = 0;
  let primarySatisfied = 0;
  for (let i = 0; i < concepts.length; i += 1) {
    const concept = concepts[i];
    if (!concept) continue;
    const gw = concept.groupWeight ?? 1.0;
    let bestTermIdf = 0;
    const terms = concept.terms;
    for (let j = 0; j < terms.length; j += 1) {
      const term = terms[j];
      if (term === undefined || !dTerms.has(term)) continue;
      const p = postings.get(term);
      if (p && p.docCombined > bestTermIdf) bestTermIdf = p.docCombined;
    }
    if (bestTermIdf > 0) {
      idfSum += bestTermIdf * gw;
      satisfiedConcepts += 1;
      if (gw >= 0.5) primarySatisfied += 1;
    }
  }

  const coverageMultiplier = primarySatisfied > 1 ? 1 + 0.3 * (primarySatisfied - 1) : 1;
  const specificityNorm = 1 / (1 + 0.0015 * Math.min(dTerms.size, 200));
  docScores[docId] = idfSum * coverageMultiplier * specificityNorm;
  docSat[docId] = satisfiedConcepts;
}

// Check primary-field contiguous coverage, lead-position prominence, and ordered tight-window segment match.
function computeProximityBoost(
  entry: IndexEntry,
  exactQueryLower: string,
  normQuery: string,
  rawSegments: readonly string[],
  totalSegChars: number,
  checkBody = true,
): number {
  const normLen = normQuery.length;
  const normPrimary = entry.normPrimaryText;
  if (normLen >= 2 && normPrimary.length >= normLen) {
    const pPos = normPrimary.indexOf(normQuery);
    if (pPos !== -1) {
      const cov = Math.min(1, normLen / Math.max(1, normPrimary.length));
      const lead = 1 - pPos / Math.max(1, normPrimary.length);
      return 1.38 + 0.78 * cov + 0.22 * lead;
    }
  }

  if (!checkBody) return 1.0;
  const lowerText = entry.lowerText;
  if (exactQueryLower.length >= 2) {
    const pos = lowerText.indexOf(exactQueryLower);
    if (pos !== -1) {
      return pos < 260 ? 1.52 : 1.45;
    }
  }

  const segCount = rawSegments.length;
  if (segCount > 1) {
    let segHits = 0;
    let orderedHits = 0;
    let tightOrdered = true;
    let cursor = 0;
    let primarySegChars = 0;
    for (let i = 0; i < segCount; i += 1) {
      const seg = rawSegments[i];
      if (seg === undefined) continue;
      if (normPrimary.includes(seg)) primarySegChars += seg.length;
      const pos = lowerText.indexOf(seg, cursor);
      if (pos !== -1) {
        segHits += 1;
        orderedHits += 1;
        if (i > 0 && pos - cursor > 16) {
          tightOrdered = false;
        }
        cursor = pos + seg.length;
      } else {
        tightOrdered = false;
        if (lowerText.includes(seg)) segHits += 1;
      }
    }
    if (orderedHits === segCount && tightOrdered) {
      const primaryRatio = totalSegChars > 0 ? primarySegChars / totalSegChars : 0;
      return 1.45 + 0.18 * primaryRatio;
    }
    if (orderedHits > 1) {
      const primaryRatio = totalSegChars > 0 ? primarySegChars / totalSegChars : 0;
      return 1 + 0.18 * (orderedHits / segCount) + 0.12 * primaryRatio;
    }
    if (segHits > 0) {
      const primaryRatio = totalSegChars > 0 ? primarySegChars / totalSegChars : 0;
      return 1 + 0.12 * (segHits / segCount) + 0.1 * primaryRatio;
    }
  }
  return 1.0;
}

function findKthLargestScore(
  touched: Int32Array,
  count: number,
  scores: Float64Array,
  k: number,
  heap: Float64Array,
): number {
  let size = 0;
  for (let i = 0; i < count; i += 1) {
    const idx = touched[i] ?? 0;
    const s = scores[idx] ?? 0;
    if (size < k) {
      heap[size] = s;
      let cur = size;
      size += 1;
      while (cur > 0) {
        const parent = (cur - 1) >> 1;
        const pVal = heap[parent] ?? 0;
        const cVal = heap[cur] ?? 0;
        if (pVal <= cVal) break;
        heap[parent] = cVal;
        heap[cur] = pVal;
        cur = parent;
      }
    } else if (s > (heap[0] ?? 0)) {
      heap[0] = s;
      let cur = 0;
      while (true) {
        const left = (cur << 1) + 1;
        if (left >= k) break;
        const right = left + 1;
        const lVal = heap[left] ?? 0;
        const rVal = heap[right] ?? 0;
        const smallest = right < k && rVal < lVal ? right : left;
        const cVal = heap[cur] ?? 0;
        const sVal = heap[smallest] ?? 0;
        if (cVal <= sVal) break;
        heap[cur] = sVal;
        heap[smallest] = cVal;
        cur = smallest;
      }
    }
  }
  return heap[0] ?? 0;
}

function buildExcerpt(entry: IndexEntry, queryTerms: readonly string[], maxLen = 220): string {
  if (entry.compactText === undefined) {
    entry.compactText = entry.leaf.content.replace(/\s+/g, ' ').trim();
    entry.compactLower = entry.compactText.toLowerCase();
  }
  const text = entry.compactText;
  if (text.length <= maxLen) return text;
  const lower = entry.compactLower ?? '';
  let bestPos = -1;
  for (let i = 0; i < queryTerms.length; i += 1) {
    const term = queryTerms[i];
    if (term === undefined || term.length < 2) continue;
    const pos = lower.indexOf(term);
    if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
      bestPos = pos;
    }
  }
  if (bestPos <= 20) return `${text.slice(0, maxLen)}…`;
  const start = Math.max(0, bestPos - 48);
  const slice = text.slice(start, start + maxLen);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < text.length ? '…' : ''}`;
}

function formatMatch(entry: IndexEntry, score: number, queryTermList: readonly string[]): SearchMatch {
  const { leaf } = entry;
  return {
    path: entry.path,
    title: entry.docTitle,
    excerpt: buildExcerpt(entry, queryTermList, 220),
    section_id: leaf.section_id,
    leaf_title: leaf.leaf_title,
    section_title: leaf.section_title,
    toc_path: leaf.toc_path,
    is_leaf: true,
    offset: leaf.offset,
    length: leaf.length,
    score: Number(score.toFixed(3)),
  };
}

export function searchCorpus(index: CorpusIndex, query: unknown, { limit = 50 }: SearchOptions = {}): SearchMatch[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const q = textOrEmpty(query).trim();
  const entries = index.entries;
  if (!q || !entries.length) return [];

  const exactQueryLower = q.toLowerCase();
  const normQuery = normalizePhraseText(q);
  const splitParts = normQuery.split(' ');
  const rawSegments: string[] = [];
  let totalSegChars = 0;
  for (let i = 0; i < splitParts.length; i += 1) {
    const seg = splitParts[i];
    if (seg !== undefined && seg.length >= 2) {
      rawSegments.push(seg);
      totalSegChars += seg.length;
    }
  }

  const {
    weighted,
    primaryTerms,
    concepts,
    inVocabPrimaryCount,
    bridgedGroupsCount,
    isCrossLingual,
  } = expandQueryTerms(q, index);

  // Fast fallback for very short (<3 chars) queries that might be pure 1-2 char CJK or ASCII substrings
  const isShortQuery = q.length < 6 && Array.from(q).length < 3;
  if (weighted.size === 0 || isShortQuery) {
    const direct: Array<{ entry: IndexEntry; score: number }> = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      if (entry.lowerText.includes(exactQueryLower) || entry.path.toLowerCase().includes(exactQueryLower)) {
        const titleHit = entry.leaf.leaf_title.toLowerCase().includes(exactQueryLower) ? 2.0 : 1.0;
        direct.push({ entry, score: titleHit * 10 });
      }
    }
    if (direct.length > 0 && isShortQuery) {
      direct.sort((a, b) => b.score - a.score || (a.entry.path < b.entry.path ? -1 : 1));
      return direct.slice(0, limit).map((item) => formatMatch(item.entry, item.score, [exactQueryLower]));
    }
  }

  const postings = index.postings;

  // Compute total query discriminative IDF mass (for abstention gate)
  let totalPrimaryIdf = 0;
  for (let i = 0; i < primaryTerms.length; i += 1) {
    const pt = primaryTerms[i];
    if (!pt) continue;
    const p = postings.get(pt.term);
    if (p && p.idf > 0) {
      totalPrimaryIdf += p.idf;
    } else {
      totalPrimaryIdf += pt.isCodeOrNum ? 3.5 : 2.2;
    }
  }

  // Zero-alloc Term-At-A-Time (TAAT) BM25F accumulation over flat typed-array slab arena
  let gen = index._gen + 1;
  if (gen >= 2000000000) {
    index._stamp.fill(0);
    gen = 1;
  }
  index._gen = gen;

  const allIds = index.postingIds;
  const allWeights = index.postingWeights;
  const scores = index._scores;
  const matchedIdfs = index._matchedIdf;
  const matchedPrimaries = index._matchedPrimary;
  const stamp = index._stamp;
  const touched = index._touched;
  let touchedCount = 0;
  let synonymBridgedIdf = 0;

  for (const [term, qWeight] of weighted.entries()) {
    const posting = postings.get(term);
    if (!posting || posting.idf <= 0) continue;
    const idf = posting.idf;
    const isPrimary = qWeight >= 0.8 ? 1 : 0;
    const idfContrib = isPrimary ? idf : idf * 0.5;
    if (!isPrimary) synonymBridgedIdf += idfContrib;

    const pEnd = posting.end;
    for (let i = posting.start; i < pEnd; i += 1) {
      const idx = allIds[i] ?? 0;
      const wVal = (allWeights[i] ?? 0) * qWeight;
      if (stamp[idx] !== gen) {
        stamp[idx] = gen;
        touched[touchedCount] = idx;
        touchedCount += 1;
        scores[idx] = wVal;
        matchedIdfs[idx] = idfContrib;
        matchedPrimaries[idx] = isPrimary;
      } else {
        scores[idx] = (scores[idx] ?? 0) + wVal;
        matchedIdfs[idx] = (matchedIdfs[idx] ?? 0) + idfContrib;
        matchedPrimaries[idx] = (matchedPrimaries[idx] ?? 0) + isPrimary;
      }
    }
  }

  if (touchedCount === 0) return [];

  // Exact Top-K candidate pruning before expensive substring proximity boost checks (zero candidate object allocs)
  const candIndices = index._candIndices;
  candIndices.length = 0;
  const kNeeded = Math.max(limit * 3, 15);

  let minBodyRaw = 0;
  if (!isCrossLingual && touchedCount > kNeeded) {
    const maxMult = normQuery.length >= 2 ? 2.38 : (rawSegments.length > 1 ? 1.63 : 1.0);
    const heap = kNeeded <= index._heap.length ? index._heap : new Float64Array(kNeeded);
    const kthRaw = findKthLargestScore(touched, touchedCount, scores, kNeeded, heap);
    const minRaw = (kthRaw / maxMult) - 1e-9;
    minBodyRaw = (kthRaw / 1.63) - 1e-9;
    for (let i = 0; i < touchedCount; i += 1) {
      const idx = touched[i] ?? 0;
      if ((scores[idx] ?? 0) >= minRaw) {
        candIndices.push(idx);
      }
    }
  } else {
    for (let i = 0; i < touchedCount; i += 1) {
      candIndices.push(touched[i] ?? 0);
    }
  }
  const candCount = candIndices.length;

  // Apply proximity boost ONLY to surviving candidates
  if (!isCrossLingual && (exactQueryLower.length >= 2 || normQuery.length >= 2 || rawSegments.length > 1)) {
    for (let i = 0; i < candCount; i += 1) {
      const idx = candIndices[i] ?? 0;
      const entry = entries[idx];
      if (entry && (matchedPrimaries[idx] ?? 0) > 0) {
        const curScore = scores[idx] ?? 0;
        scores[idx] = curScore * computeProximityBoost(
          entry,
          exactQueryLower,
          normQuery,
          rawSegments,
          totalSegChars,
          curScore >= minBodyRaw,
        );
      }
    }
  }

  // Coarse-to-fine document-level evidence fusion (zero-alloc flat doc cache)
  const useDocFusion = index.totalDocs >= 2 && Boolean(concepts && concepts.length > 0);
  let docSatArr: Int32Array | null = null;
  if (useDocFusion) {
    let dGen = index._docGen + 1;
    if (dGen >= 2000000000) {
      index._docStamp.fill(0);
      dGen = 1;
    }
    index._docGen = dGen;
    const docScores = index._docScores;
    const docSat = index._docSat;
    const docStamp = index._docStamp;
    docSatArr = docSat;

    for (let i = 0; i < candCount; i += 1) {
      const idx = candIndices[i] ?? 0;
      const entry = entries[idx];
      if (!entry) continue;
      const docId = entry.docId;
      if (docStamp[docId] !== dGen) {
        docStamp[docId] = dGen;
        scoreDocumentConceptsInto(docId, concepts, index, docScores, docSat);
      }
      if (isCrossLingual) {
        if (index.hasAsciiDominantDoc && !index.docIsAsciiDominant[docId]) {
          scores[idx] = (scores[idx] ?? 0) * 0.25;
        } else {
          scores[idx] = (scores[idx] ?? 0) * 0.35 + (docScores[docId] ?? 0) * 4.5;
        }
      }
    }
  }

  candIndices.sort(index._cmpCand);

  const topIdx = candIndices[0];
  if (topIdx === undefined) return [];
  const topEntry = entries[topIdx];
  if (!topEntry) return [];
  const topScore = scores[topIdx] ?? 0;
  const topMatchedIdf = matchedIdfs[topIdx] ?? 0;
  const topPrimaryCount = matchedPrimaries[topIdx] ?? 0;
  const topDocSatisfied = docSatArr ? (docSatArr[topEntry.docId] ?? 0) : 0;

  // ---------- Calibrated Dual-Mode Confidence Abstention Gate ----------
  const hasExactHit = topEntry.lowerText.includes(exactQueryLower)
    || (normQuery.length >= 2 && topEntry.normPrimaryText.includes(normQuery));
  if (isCrossLingual) {
    if (bridgedGroupsCount === 0 || (index.totalDocs >= 2 && topDocSatisfied < 1) || topScore < 1.5) {
      return [];
    }
  } else if (!hasExactHit && primaryTerms.length >= 2) {
    const effectiveTotalIdf = Math.max(1, totalPrimaryIdf);
    const idfCoverage = topMatchedIdf / effectiveTotalIdf;
    const vocabRatio = (inVocabPrimaryCount + (synonymBridgedIdf > 0 ? 1 : 0)) / primaryTerms.length;
    if (vocabRatio < 0.25 && topPrimaryCount < 2) {
      return [];
    }
    if (idfCoverage < 0.22 && topScore < 8.5) {
      return [];
    }
    let hasStrictCode = false;
    let allStrictMissing = true;
    for (let i = 0; i < primaryTerms.length; i += 1) {
      const p = primaryTerms[i];
      if (p && STRICT_CODE_RE.test(p.orig)) {
        hasStrictCode = true;
        if (postings.has(p.term)) {
          allStrictMissing = false;
          break;
        }
      }
    }
    if (hasStrictCode && allStrictMissing && idfCoverage < 0.45) {
      return [];
    }
  }

  // ---------- Stage-2 Residual Multi-Hop Expansion & Cross-Lingual Document Diversity ----------
  const selected = index._selected;
  selected.length = 0;
  selected.push(topIdx);
  const selectedIds = index._selectedIds;
  selectedIds.clear();
  selectedIds.add(topEntry.leaf.section_id);

  if (isCrossLingual && index.totalDocs >= 2 && limit >= 2) {
    const seenDocs = new Set([topEntry.path]);
    for (let i = 1; i < candCount && selected.length < limit; i += 1) {
      const idx = candIndices[i];
      if (idx === undefined) continue;
      const entry = entries[idx];
      if (!entry || seenDocs.has(entry.path)) continue;
      if ((scores[idx] ?? 0) < topScore * 0.12 && selected.length >= 3) break;
      seenDocs.add(entry.path);
      selected.push(idx);
      selectedIds.add(entry.leaf.section_id);
    }
  }

  if (limit >= 2 && candCount >= 2 && !isCrossLingual && !hasExactHit) {
    const residualStarts: number[] = [];
    const residualEnds: number[] = [];
    const residualTermScores: number[] = [];
    let residualIdf = 0;
    for (const [term, w] of weighted.entries()) {
      if (w < 0.8) continue;
      const p = postings.get(term);
      if (!p || p.idf < 1.2) continue;
      if (postingHasEntry(allIds, p.start, p.end, topIdx)) continue;
      const contrib = p.idf * w;
      residualStarts.push(p.start);
      residualEnds.push(p.end);
      residualTermScores.push(contrib);
      residualIdf += contrib;
    }

    if (residualStarts.length >= 1 && residualIdf >= Math.max(2.0, totalPrimaryIdf * 0.22)) {
      let bestHopIdx = -1;
      let bestHopScore = 0;
      const hopCap = Math.min(candCount, 30);
      for (let i = 1; i < hopCap; i += 1) {
        const idx = candIndices[i];
        if (idx === undefined) continue;
        const entry = entries[idx];
        if (!entry || selectedIds.has(entry.leaf.section_id)) continue;
        let resScore = 0;
        for (let r = 0; r < residualStarts.length; r += 1) {
          const rs = residualStarts[r] ?? 0;
          const re = residualEnds[r] ?? 0;
          if (postingHasEntry(allIds, rs, re, idx)) {
            resScore += residualTermScores[r] ?? 0;
          }
        }
        if (resScore <= 0) continue;
        const crossDocBonus = entry.path !== topEntry.path ? 1.25 : 1.05;
        const combined = resScore * crossDocBonus + (scores[idx] ?? 0) * 0.15;
        if (combined > bestHopScore) {
          bestHopScore = combined;
          bestHopIdx = idx;
        }
      }
      if (bestHopIdx !== -1) {
        const hopEntry = entries[bestHopIdx];
        if (hopEntry) {
          selected.push(bestHopIdx);
          selectedIds.add(hopEntry.leaf.section_id);
        }
      }
    }
  }

  const seenPrimary = new Set<string>();
  if (topEntry.leaf.primary_text && topEntry.normPrimaryText.length >= 8) {
    seenPrimary.add(topEntry.normPrimaryText);
  }
  const deferredDups: number[] = [];
  for (let i = 1; i < candCount && selected.length < limit; i += 1) {
    const idx = candIndices[i];
    if (idx === undefined) continue;
    const entry = entries[idx];
    if (!entry || selectedIds.has(entry.leaf.section_id)) continue;
    if ((scores[idx] ?? 0) < topScore * 0.18 && selected.length >= 3) break;
    const pKey = entry.leaf.primary_text && entry.normPrimaryText.length >= 8
      ? entry.normPrimaryText
      : '';
    if (pKey && seenPrimary.has(pKey)) {
      deferredDups.push(idx);
      continue;
    }
    if (pKey) seenPrimary.add(pKey);
    selected.push(idx);
    selectedIds.add(entry.leaf.section_id);
  }
  for (let i = 0; i < deferredDups.length && selected.length < limit; i += 1) {
    const idx = deferredDups[i];
    if (idx === undefined) continue;
    const entry = entries[idx];
    if (!entry || selectedIds.has(entry.leaf.section_id)) continue;
    selected.push(idx);
    selectedIds.add(entry.leaf.section_id);
  }

  const queryTermList = [...weighted.keys()];
  const out: SearchMatch[] = [];
  for (let i = 0; i < selected.length; i += 1) {
    const idx = selected[i];
    if (idx === undefined) continue;
    const entry = entries[idx];
    if (!entry) continue;
    out.push(formatMatch(entry, scores[idx] ?? 0, queryTermList));
  }
  return out;
}
