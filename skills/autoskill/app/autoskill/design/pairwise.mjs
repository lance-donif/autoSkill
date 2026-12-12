// Deterministic IPO (In-Parameter-Order) all-pairs (2-way) combinatorial generator.
// Keeps multi-parameter form/filter matrices compact, bounded, and 100% deterministic.

import { normalizeFeatureId } from './boundary.mjs';

const DEFAULT_MAX_ROWS = 100;
const WILD = Symbol('WILD');

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function pairKey(i, vi, j, vj) {
  return `${i}=${vi}|${j}=${vj}`;
}

function normalizeParameters(rawParams) {
  if (!Array.isArray(rawParams)) return [];
  const out = [];
  for (const param of rawParams) {
    if (!isRecord(param)) continue;
    const name = cleanText(param.name || param.field || param.id);
    const values = Array.isArray(param.values) ? param.values : (Array.isArray(param.options) ? param.options : []);
    if (!name || values.length === 0) continue;
    out.push({ name, values });
  }
  return out;
}

function buildUncoveredPairsForParam(params, colIndex) {
  const uncovered = new Set();
  for (let i = 0; i < colIndex; i += 1) {
    for (let vi = 0; vi < params[i].values.length; vi += 1) {
      for (let vk = 0; vk < params[colIndex].values.length; vk += 1) {
        uncovered.add(pairKey(i, vi, colIndex, vk));
      }
    }
  }
  return uncovered;
}

function countGain(row, colIndex, valIndex, uncovered) {
  let gain = 0;
  for (let i = 0; i < colIndex; i += 1) {
    if (row[i] !== WILD && uncovered.has(pairKey(i, row[i], colIndex, valIndex))) {
      gain += 1;
    }
  }
  return gain;
}

function markCovered(row, colIndex, uncovered) {
  const vk = row[colIndex];
  if (vk === WILD) return;
  for (let i = 0; i < colIndex; i += 1) {
    if (row[i] !== WILD) {
      uncovered.delete(pairKey(i, row[i], colIndex, vk));
    }
  }
}

function horizontalExtend(rows, params, colIndex, uncovered) {
  const valueCount = params[colIndex].values.length;
  for (const row of rows) {
    let bestVal = 0;
    let bestGain = -1;
    for (let vk = 0; vk < valueCount; vk += 1) {
      const gain = countGain(row, colIndex, vk, uncovered);
      if (gain > bestGain) {
        bestGain = gain;
        bestVal = vk;
      }
    }
    row.push(bestVal);
    markCovered(row, colIndex, uncovered);
  }
}

function verticalExtend(rows, params, colIndex, uncovered, maxRows) {
  for (const key of uncovered) {
    if (!uncovered.has(key)) continue;
    const [left, right] = key.split('|');
    const [iStr, viStr] = left.split('=');
    const [, vkStr] = right.split('=');
    const i = Number(iStr);
    const vi = Number(viStr);
    const vk = Number(vkStr);

    let placed = false;
    for (const row of rows) {
      if ((row[i] === WILD || row[i] === vi) && row[colIndex] === vk) {
        row[i] = vi;
        markCovered(row, colIndex, uncovered);
        placed = true;
        break;
      }
    }
    if (placed) continue;
    if (rows.length >= maxRows) break;

    const newRow = Array.from({ length: colIndex + 1 }, () => WILD);
    newRow[i] = vi;
    newRow[colIndex] = vk;
    rows.push(newRow);
    markCovered(newRow, colIndex, uncovered);
  }
}

function fillWildcards(rows, params) {
  for (const row of rows) {
    for (let col = 0; col < params.length; col += 1) {
      if (row[col] === WILD) row[col] = 0;
    }
  }
}

function countTotalPairs(params) {
  let total = 0;
  for (let i = 0; i < params.length; i += 1) {
    for (let j = i + 1; j < params.length; j += 1) {
      total += params[i].values.length * params[j].values.length;
    }
  }
  return total;
}

function countCoveredPairs(rows, params) {
  const covered = new Set();
  for (const row of rows) {
    for (let i = 0; i < params.length; i += 1) {
      for (let j = i + 1; j < params.length; j += 1) {
        covered.add(pairKey(i, row[i], j, row[j]));
      }
    }
  }
  return covered.size;
}

export function generatePairwiseCombinations(rawParams, options = {}) {
  const params = normalizeParameters(rawParams);
  if (params.length === 0) {
    return { combinations: [], covered_pairs: 0, total_pairs: 0 };
  }
  if (params.length === 1) {
    const combinations = params[0].values.map((val) => ({ [params[0].name]: val }));
    return { combinations, covered_pairs: 0, total_pairs: 0 };
  }

  const maxRows = Number(options.maxRows ?? DEFAULT_MAX_ROWS);
  const rows = [];

  for (let v0 = 0; v0 < params[0].values.length; v0 += 1) {
    for (let v1 = 0; v1 < params[1].values.length; v1 += 1) {
      if (rows.length >= maxRows) break;
      rows.push([v0, v1]);
    }
  }

  for (let col = 2; col < params.length; col += 1) {
    const uncovered = buildUncoveredPairsForParam(params, col);
    horizontalExtend(rows, params, col, uncovered);
    verticalExtend(rows, params, col, uncovered, maxRows);
  }

  fillWildcards(rows, params);

  const combinations = rows.map((row) => {
    const obj = {};
    for (let col = 0; col < params.length; col += 1) {
      obj[params[col].name] = params[col].values[row[col]];
    }
    return obj;
  });

  return {
    combinations,
    covered_pairs: countCoveredPairs(rows, params),
    total_pairs: countTotalPairs(params),
  };
}

export function generatePairwiseScenarios(spec = {}, options = {}) {
  if (!isRecord(spec)) {
    return { scenarios: [], combinations: [], covered_pairs: 0, total_pairs: 0 };
  }

  const featureId = normalizeFeatureId(spec);
  const source = cleanText(spec.constraint_source) || 'inventory';
  const result = generatePairwiseCombinations(spec.parameters, options);

  const scenarios = result.combinations.map((combo, idx) => {
    const partitionKey = Object.entries(combo)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join('&');
    return {
      scenario_id: `${featureId}.PAIRWISE.COMBO_${idx + 1}`,
      feature_id: featureId,
      method: 'pairwise',
      partition_key: partitionKey,
      title: `${cleanText(spec.name) || featureId} pairwise combo #${idx + 1}`,
      input: combo,
      expected: `Accept valid parameter combination (${partitionKey})`,
      expect_outcome: 'accept',
      priority: 'P2',
      deterministic: true,
      constraint_source: source,
    };
  });

  return {
    scenarios,
    combinations: result.combinations,
    covered_pairs: result.covered_pairs,
    total_pairs: result.total_pairs,
  };
}
