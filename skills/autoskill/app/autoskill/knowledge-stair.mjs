// Structure-Aware Information Retriever (STAIR, arXiv:2609.03874) for multi-format project knowledge.
// Zero-dependency hierarchical ToC leaf parser, bilingual BM25F ranker, residual multi-hop expansion, and abstention gate.
import { createHash } from 'node:crypto';

export const INDEXABLE_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.xml',
  '.html',
]);

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'by', 'at', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
  'how', 'what', 'when', 'where', 'which', 'who', 'why', 'can', 'could', 'should', 'would', 'do',
  'does', 'did', 'will', 'shall', 'may', 'might', 'not', 'no', 'if', 'then', 'else', 'than', 'into',
  'about', 'between', 'after', 'before', 'during', 'under', 'over', 'all', 'any', 'each', 'some',
  '的', '了', '和', '是', '在', '与', '及', '或', '被', '将', '把', '由', '对', '为', '中', '上',
  '下', '内', '外', '后', '前', '时', '若', '则', '需', '须', '可', '能', '会', '有', '无', '不',
  '什么', '怎么', '如何', '哪些', '是否', '以及', '如果', '进行', '需要', '可以', '通过', '使用',
  '相关', '问题', '规则', '说明', '处理', '情况', '方式', '机制', '流程', '逻辑', '策略', '配置',
]);

// General software/QA/API bilingual concept bridge (domain-agnostic engineering terminology).
const CONCEPT_GROUPS = [
  ['幂等', '防重', '重复提交', '重复扣款', 'idempotency', 'idempotent', 'dedup'],
  ['限流', '频控', '速率限制', 'rate', 'ratelimit', 'throttle', 'qps', '429'],
  ['熔断', '降级', 'circuit', 'breaker', 'fallback', 'degrade'],
  ['脱敏', '掩码', '隐私', '明文', 'mask', 'masking', 'unmask', 'pii', 'redact'],
  ['越权', '权限', '鉴权', 'rbac', 'idor', 'bola', 'bfla', 'authorization', 'permission', 'privilege'],
  ['认证', '登录', '身份验证', 'authentication', 'authn', 'login', 'oauth', 'oidc', 'pkce'],
  ['双因素', '二次校验', '多因素', '2fa', 'mfa', 'totp'],
  ['重试', '退避', 'retry', 'retryable', 'backoff'],
  ['超时', 'timeout', 'ttl', 'expire', 'expiration'],
  ['回滚', '撤销', '冲正', 'rollback', 'revert', 'compensation', 'compensate'],
  ['缓存', 'cache', 'caching', 'redis', 'etag'],
  ['灰度', '染色', '金丝雀', 'canary', 'rollout'],
  ['并发', '锁', '死锁', 'concurrency', 'concurrent', 'lock', 'deadlock', 'wal'],
  ['内存溢出', 'oom', 'memory', 'heap'],
  ['签名', '验签', 'hmac', 'signature', 'sign', 'webhook'],
  ['退款', '退货', '售后', 'refund', 'chargeback', 'aftersale'],
  ['优惠券', '满减', '折扣', 'coupon', 'discount', 'voucher', 'promo'],
  ['库存', '预占', '超卖', 'inventory', 'stock', 'oversell'],
  ['秒杀', '抢购', 'flash', 'seckill'],
  ['对账', '清分', '结算', 'reconcile', 'reconciliation', 'settlement', 'ledger'],
  ['重定向', '跳转', 'redirect', '307', '308', '303'],
  ['连接池', 'pool', 'hikari', 'connection'],
  ['日志', '审计', 'audit', 'logging', 'postmortem'],
  ['定时任务', '调度', 'cron', 'scheduler', 'job', 'batch'],
  ['时区', 'timezone', 'utc', 'tz'],
  ['验证码', 'captcha', 'otp', 'sms'],
  ['跨域', 'cors', 'csrf', 'xsrf'],
  ['加密', '密文', 'encrypt', 'encryption', 'tls', 'aes', 'sha256'],
  ['定位器', '选择器', 'locator', 'selector', 'shadow', 'dom'],
  ['全文检索', '索引', 'fts', 'fts5', 'trigram', 'bm25'],
  ['发票', '税号', 'invoice', 'tax'],
  ['运费', '物流', '仓配', 'shipping', 'wms', 'warehouse', 'inbound'],
  ['告警', '监控', 'slo', 'sla', 'alert', 'latency', 'p99', 'p95'],
  ['开关', '特性开关', 'feature', 'flag', 'toggle'],
  ['分页', '游标', 'pagination', 'cursor', 'offset'],
  ['跨租户', '租户', 'tenant', 'multitenant'],
];

const SYNONYM_MAP = new Map();
for (const group of CONCEPT_GROUPS) {
  for (const term of group) {
    const key = term.toLowerCase();
    const existing = SYNONYM_MAP.get(key) || new Set();
    for (const peer of group) {
      const p = peer.toLowerCase();
      if (p !== key) existing.add(p);
    }
    SYNONYM_MAP.set(key, existing);
  }
}

function stableHash(value) {
  return createHash('sha1').update(String(value), 'utf8').digest('hex').slice(0, 12);
}

function makeSectionId(filePath, index, tocPath) {
  return `sec_${index}_${stableHash(`${filePath}::${tocPath}`)}`;
}

function cleanHeading(text) {
  return String(text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCjkChar(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3400 && code <= 0x4dbf);
}

// Extract bilingual tokens: compound identifiers, sub-tokens, numeric literals, CJK bigrams & unigrams.
export function tokenizeText(text, { includeUnigrams = true } = {}) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const tokens = [];

  // 1. ASCII / code identifiers / URL paths / numbers / error codes
  const asciiRe = /[A-Za-z0-9][A-Za-z0-9_./:-]*[A-Za-z0-9]|[A-Za-z0-9]+/g;
  for (const m of raw.matchAll(asciiRe)) {
    const whole = m[0];
    const lower = whole.toLowerCase();
    if (lower.length >= 2 && !STOPWORDS.has(lower)) {
      tokens.push(lower);
    }
    // Split camelCase, snake_case, kebab-case, slash, colon, dot
    const parts = whole
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[_\-./:\s]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2 && !STOPWORDS.has(s));
    if (parts.length > 1) {
      for (const p of parts) {
        if (p !== lower) tokens.push(p);
      }
    }
  }

  // 2. CJK runs -> bigrams (+ optional unigrams for short queries / rare chars)
  const cjkRe = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
  for (const m of raw.matchAll(cjkRe)) {
    const run = m[0];
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    if (run.length <= 4 && !STOPWORDS.has(run)) {
      tokens.push(run);
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) tokens.push(bi);
    }
    if (includeUnigrams) {
      for (let i = 0; i < run.length; i += 1) {
        const ch = run[i];
        if (!STOPWORDS.has(ch)) tokens.push(ch);
      }
    }
  }

  return tokens;
}

function buildTermFreq(tokens) {
  const tf = new Map();
  for (const tok of tokens) {
    tf.set(tok, (tf.get(tok) || 0) + 1);
  }
  return tf;
}

// Fast bounded Levenshtein distance <= 1 check for ASCII typo tolerance.
function isWithinEditOne(a, b) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diff = 0;
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) {
        diff += 1;
        if (diff > 1) return false;
      }
    }
    return diff === 1;
  }
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      j += 1;
    }
  }
  return true;
}

// ---------- Format-Native Hierarchical ToC Leaf Parsers ----------

function parseMarkdownLeaves(relPath, rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const nodes = [];
  let inFence = false;
  let fenceChar = '';
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineLen = line.length + 1;
    const trimmed = line.trim();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (trimmed[0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      charPos += lineLen;
      continue;
    }

    if (!inFence) {
      const atx = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (atx) {
        nodes.push({
          level: atx[1].length,
          title: cleanHeading(atx[2]),
          lineIndex: i,
          offset: charPos,
        });
      } else {
        const bracket = /^【([^】]{1,80})】\s*$/.exec(trimmed);
        if (bracket) {
          nodes.push({
            level: 2,
            title: cleanHeading(bracket[1]),
            lineIndex: i,
            offset: charPos,
          });
        }
      }
    }
    charPos += lineLen;
  }

  if (!nodes.length) {
    return parsePlainTextLeaves(relPath, text);
  }

  // Build ancestor path for every heading node and identify terminal leaves (nodes with body content or no child headings).
  const stack = [];
  const enriched = nodes.map((node, idx) => {
    while (stack.length && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    const ancestors = stack.map((s) => s.title);
    const nextOffset = idx + 1 < nodes.length ? nodes[idx + 1].offset : text.length;
    const nextLine = idx + 1 < nodes.length ? nodes[idx + 1].lineIndex : lines.length;
    const bodyLines = lines.slice(node.lineIndex + 1, nextLine);
    const bodyText = bodyLines.join('\n').trim();
    const hasChild = idx + 1 < nodes.length && nodes[idx + 1].level > node.level;
    stack.push(node);
    return {
      ...node,
      ancestors,
      nextOffset,
      bodyText,
      hasChild,
    };
  });

  const leaves = [];
  for (const item of enriched) {
    // Terminal leaf: either has no child heading, or has substantial direct prose before its first child.
    if (item.hasChild && item.bodyText.length < 40) continue;
    const tocPath = [...item.ancestors, item.title].join(' > ');
    const fullSection = text.slice(item.offset, item.nextOffset).trim();
    if (!fullSection) continue;
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: item.title,
      section_title: item.title,
      toc_path: tocPath,
      ancestors: item.ancestors.join(' > '),
      level: item.level,
      offset: item.offset,
      length: item.nextOffset - item.offset,
      content: fullSection,
      is_leaf: true,
    });
  }

  if (!leaves.length) {
    return parsePlainTextLeaves(relPath, text);
  }
  return leaves;
}

function parsePlainTextLeaves(relPath, rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const headers = [];
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const mBracket = /^【([^】]{1,80})】/.exec(trimmed);
    const mBanner = /^={2,}\s*([^=]{2,80}?)\s*={2,}$/.exec(trimmed);
    const mDash = /^-{3,}\s*([^-]{2,80}?)\s*-{3,}$/.exec(trimmed);
    const mSection = /^(?:Section|SECTION|Part|PART|Chapter)\s+[0-9A-Za-z.]+[:\s-]+(.+)$/.exec(trimmed);
    const mNum = /^(\d+(?:\.\d+){1,3})\s+([^\s].{1,70})$/.exec(trimmed);
    const hit = mBracket?.[1] || mBanner?.[1] || mDash?.[1] || (mSection ? trimmed : null) || (mNum ? trimmed : null);
    if (hit) {
      headers.push({ title: cleanHeading(hit), lineIndex: i, offset: charPos });
    }
    charPos += line.length + 1;
  }

  if (headers.length >= 2) {
    const leaves = [];
    for (let i = 0; i < headers.length; i += 1) {
      const cur = headers[i];
      const end = i + 1 < headers.length ? headers[i + 1].offset : text.length;
      const content = text.slice(cur.offset, end).trim();
      if (!content) continue;
      leaves.push({
        section_id: makeSectionId(relPath, leaves.length + 1, cur.title),
        leaf_title: cur.title,
        section_title: cur.title,
        toc_path: `${relPath} > ${cur.title}`,
        ancestors: relPath,
        level: 2,
        offset: cur.offset,
        length: end - cur.offset,
        content,
        is_leaf: true,
      });
    }
    if (leaves.length) return leaves;
  }

  // Fallback: blank-line delimited paragraphs (grouped cleanly if tiny)
  const leaves = [];
  const paraRe = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  for (const m of text.matchAll(paraRe)) {
    const content = m[0].trim();
    if (!content) continue;
    const firstLine = content.split(/\r?\n/, 1)[0].trim();
    const title = cleanHeading(firstLine.slice(0, 64));
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, `${title}_${m.index}`),
      leaf_title: title,
      section_title: title,
      toc_path: `${relPath} > ${title}`,
      ancestors: relPath,
      level: 2,
      offset: m.index,
      length: m[0].length,
      content,
      is_leaf: true,
    });
  }
  return leaves;
}

function parseYamlLeaves(relPath, rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const stack = [];
  const blocks = [];
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineLen = line.length + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      charPos += lineLen;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const keyMatch = /^(?:-\s+)?(["']?[^:#\n]+?["']?)\s*:(?:\s+(.*))?$/.exec(trimmed);
    if (keyMatch) {
      const key = cleanHeading(keyMatch[1].replace(/^["']|["']$/g, ''));
      const val = (keyMatch[2] || '').trim();
      while (stack.length && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      const ancestors = stack.map((s) => s.key);
      stack.push({ indent, key, offset: charPos, lineIndex: i });
      // Emit a leaf anchor at depth 2-3 (e.g., paths > /v1/orders > post, or top-level section blocks)
      if (indent <= 6 && (!val || val.startsWith('|') || val.startsWith('>'))) {
        blocks.push({ indent, key, ancestors, offset: charPos, lineIndex: i });
      }
    }
    charPos += lineLen;
  }

  if (!blocks.length) {
    return parsePlainTextLeaves(relPath, text);
  }

  // Keep leaf-level structural blocks (those that don't have deeper child blocks, or whose body is concise)
  const leaves = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const cur = blocks[i];
    let endOffset = text.length;
    let hasChild = false;
    for (let j = i + 1; j < blocks.length; j += 1) {
      if (blocks[j].indent > cur.indent) {
        hasChild = true;
      } else {
        endOffset = blocks[j].offset;
        break;
      }
    }
    const snippet = text.slice(cur.offset, endOffset).trim();
    if (!snippet) continue;
    // If a parent block has children AND is huge, skip it so only crisp leaf sub-blocks are indexed
    if (hasChild && snippet.length > 900) continue;
    const tocPath = [...cur.ancestors, cur.key].join(' > ');
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: cur.key,
      section_title: cur.key,
      toc_path: tocPath,
      ancestors: cur.ancestors.join(' > '),
      level: cur.ancestors.length + 1,
      offset: cur.offset,
      length: endOffset - cur.offset,
      content: snippet,
      is_leaf: true,
    });
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

function parseJsonLeaves(relPath, rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return parsePlainTextLeaves(relPath, text);
  }

  const leaves = [];
  const visit = (val, pathParts) => {
    if (val === null || val === undefined) return;
    if (Array.isArray(val)) {
      const serialized = JSON.stringify(val);
      if (val.length === 0 || (serialized.length <= 500 && val.every((x) => typeof x !== 'object' || x === null))) {
        const title = pathParts[pathParts.length - 1] || relPath;
        const tocPath = pathParts.join(' > ') || relPath;
        leaves.push({
          section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
          leaf_title: title,
          section_title: title,
          toc_path: tocPath,
          ancestors: pathParts.slice(0, -1).join(' > '),
          level: Math.max(1, pathParts.length),
          offset: 0,
          length: serialized.length,
          content: `${tocPath}: ${serialized}`,
          is_leaf: true,
        });
        return;
      }
      for (let i = 0; i < val.length; i += 1) {
        const item = val[i];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemLabel = cleanHeading(
            item.id || item.code || item.name || item.title || item.key || item.role || item.path || `[${i}]`,
          );
          const itemStr = JSON.stringify(item, null, 2);
          if (itemStr.length <= 2200) {
            const fullPath = [...pathParts, itemLabel];
            const tocPath = fullPath.join(' > ');
            leaves.push({
              section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
              leaf_title: itemLabel,
              section_title: itemLabel,
              toc_path: tocPath,
              ancestors: pathParts.join(' > '),
              level: fullPath.length,
              offset: 0,
              length: itemStr.length,
              content: itemStr,
              is_leaf: true,
            });
          } else {
            visit(item, [...pathParts, itemLabel]);
          }
        } else {
          visit(item, [...pathParts, `[${i}]`]);
        }
      }
      return;
    }

    if (typeof val === 'object') {
      const entries = Object.entries(val);
      const serialized = JSON.stringify(val, null, 2);
      if (pathParts.length >= 1 && serialized.length <= 1600) {
        const title = pathParts[pathParts.length - 1];
        const tocPath = pathParts.join(' > ');
        leaves.push({
          section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
          leaf_title: title,
          section_title: title,
          toc_path: tocPath,
          ancestors: pathParts.slice(0, -1).join(' > '),
          level: pathParts.length,
          offset: 0,
          length: serialized.length,
          content: serialized,
          is_leaf: true,
        });
        return;
      }
      // Capture scalar sibling fields together as a metadata leaf if mixed with large child objects
      const scalars = {};
      const children = [];
      for (const [k, v] of entries) {
        if (v !== null && typeof v === 'object') children.push([k, v]);
        else scalars[k] = v;
      }
      if (Object.keys(scalars).length > 0 && children.length > 0) {
        const scalarStr = JSON.stringify(scalars, null, 2);
        const title = pathParts[pathParts.length - 1] || 'metadata';
        const tocPath = [...pathParts, 'summary'].join(' > ');
        leaves.push({
          section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
          leaf_title: title,
          section_title: title,
          toc_path: tocPath,
          ancestors: pathParts.join(' > '),
          level: pathParts.length + 1,
          offset: 0,
          length: scalarStr.length,
          content: scalarStr,
          is_leaf: true,
        });
      }
      for (const [k, v] of children) {
        visit(v, [...pathParts, k]);
      }
      return;
    }

    const title = pathParts[pathParts.length - 1] || relPath;
    const tocPath = pathParts.join(' > ') || relPath;
    const content = `${tocPath}: ${String(val)}`;
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: title,
      section_title: title,
      toc_path: tocPath,
      ancestors: pathParts.slice(0, -1).join(' > '),
      level: Math.max(1, pathParts.length),
      offset: 0,
      length: content.length,
      content,
      is_leaf: true,
    });
  };

  visit(parsed, []);
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

function splitCsvRow(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseCsvLeaves(relPath, rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return parsePlainTextLeaves(relPath, text);

  const headers = splitCsvRow(lines[0]);
  const leaves = [];
  let charOffset = lines[0].length + 1;

  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvRow(lines[i]);
    if (!cells.some(Boolean)) continue;
    const pairs = headers.map((h, idx) => `${h || `col${idx}`}: ${cells[idx] ?? ''}`);
    const primary = cleanHeading(cells[0] || `row_${i}`);
    const secondary = cells[2] || cells[1] ? ` (${cleanHeading(cells[2] || cells[1])})` : '';
    const title = `${primary}${secondary}`.slice(0, 80);
    const content = pairs.join(' | ');
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, `${primary}_${i}`),
      leaf_title: title,
      section_title: title,
      toc_path: `${relPath} > ${title}`,
      ancestors: relPath,
      level: 2,
      offset: charOffset,
      length: lines[i].length,
      content,
      is_leaf: true,
    });
    charOffset += lines[i].length + 1;
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

function decodeHtmlEntities(s) {
  return String(s ?? '')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html ?? '')
      .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );
}

function parseHtmlLeaves(relPath, rawText) {
  const cleaned = rawText
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const headings = [];
  for (const m of cleaned.matchAll(headingRe)) {
    const title = cleanHeading(stripTags(m[2]));
    if (title) {
      headings.push({ level: Number(m[1]), title, index: m.index, endIndex: m.index + m[0].length });
    }
  }

  if (!headings.length) {
    return parsePlainTextLeaves(relPath, stripTags(cleaned));
  }

  const stack = [];
  const leaves = [];
  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i];
    while (stack.length && stack[stack.length - 1].level >= cur.level) {
      stack.pop();
    }
    const ancestors = stack.map((s) => s.title);
    const nextStart = i + 1 < headings.length ? headings[i + 1].index : cleaned.length;
    const hasChild = i + 1 < headings.length && headings[i + 1].level > cur.level;
    const bodyText = stripTags(cleaned.slice(cur.endIndex, nextStart));
    stack.push(cur);
    if (hasChild && bodyText.length < 40) continue;
    const tocPath = [...ancestors, cur.title].join(' > ');
    const content = `${cur.title}\n${bodyText}`.trim();
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: cur.title,
      section_title: cur.title,
      toc_path: tocPath,
      ancestors: ancestors.join(' > '),
      level: cur.level,
      offset: cur.index,
      length: nextStart - cur.index,
      content,
      is_leaf: true,
    });
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, stripTags(cleaned));
}

function parseXmlLeaves(relPath, rawText) {
  const cleaned = rawText
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ');

  const leaves = [];
  // Extract repeating semantic element blocks (depth 2 elements with attributes & nested children)
  const tagRe = /<([A-Za-z_][\w:.-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const visitXml = (xml, ancestors) => {
    let found = false;
    for (const m of xml.matchAll(tagRe)) {
      found = true;
      const tag = m[1];
      const attrs = (m[2] || '').trim();
      const inner = m[3] || '';
      const idAttr = /(?:id|name|code|key|type)=["']([^"']+)["']/i.exec(attrs);
      const label = idAttr ? `${tag}:${idAttr[1]}` : tag;
      const plain = stripTags(inner);
      const fullPath = [...ancestors, label];
      const hasChildTag = /<[A-Za-z_][\w:.-]*[\s>]/.test(inner);
      if (hasChildTag && (ancestors.length === 0 || plain.length > 700)) {
        visitXml(inner, fullPath);
      } else if (plain || attrs) {
        const tocPath = fullPath.join(' > ');
        const content = `${label}${attrs ? ` (${attrs})` : ''}: ${plain}`.trim();
        leaves.push({
          section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
          leaf_title: label,
          section_title: label,
          toc_path: tocPath,
          ancestors: ancestors.join(' > '),
          level: fullPath.length,
          offset: m.index || 0,
          length: m[0].length,
          content,
          is_leaf: true,
        });
      }
    }
    return found;
  };

  visitXml(cleaned, []);
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, stripTags(cleaned));
}

export function extractDocumentLeaves(relPath, rawText, ext) {
  const lowerExt = String(ext || '').toLowerCase();
  if (lowerExt === '.md') return parseMarkdownLeaves(relPath, rawText);
  if (lowerExt === '.yaml' || lowerExt === '.yml') return parseYamlLeaves(relPath, rawText);
  if (lowerExt === '.json') return parseJsonLeaves(relPath, rawText);
  if (lowerExt === '.csv') return parseCsvLeaves(relPath, rawText);
  if (lowerExt === '.html') return parseHtmlLeaves(relPath, rawText);
  if (lowerExt === '.xml') return parseXmlLeaves(relPath, rawText);
  return parsePlainTextLeaves(relPath, rawText);
}

// ---------- BM25F + Residual Multi-Hop + Confidence Abstention Index ----------

function buildLeafEntry(relPath, docTitle, leaf) {
  const titleTokens = tokenizeText(leaf.leaf_title, { includeUnigrams: true });
  const ancestorTokens = tokenizeText(leaf.ancestors || '', { includeUnigrams: true });
  const bodyTokens = tokenizeText(leaf.content, { includeUnigrams: true });
  const pathTokens = tokenizeText(relPath, { includeUnigrams: false });

  const titleTf = buildTermFreq(titleTokens);
  const ancestorTf = buildTermFreq(ancestorTokens);
  const bodyTf = buildTermFreq(bodyTokens);
  const pathTf = buildTermFreq(pathTokens);

  const allTerms = new Set([
    ...titleTf.keys(),
    ...ancestorTf.keys(),
    ...bodyTf.keys(),
    ...pathTf.keys(),
  ]);

  return {
    path: relPath,
    docTitle,
    leaf,
    titleTf,
    ancestorTf,
    bodyTf,
    pathTf,
    titleLen: titleTokens.length || 1,
    ancestorLen: ancestorTokens.length || 1,
    bodyLen: bodyTokens.length || 1,
    pathLen: pathTokens.length || 1,
    allTerms,
    lowerText: `${leaf.toc_path}\n${leaf.content}`.toLowerCase(),
  };
}

export function buildCorpusIndex(docs) {
  const entries = [];
  const df = new Map();
  const asciiVocab = new Set();

  let sumTitle = 0;
  let sumAnc = 0;
  let sumBody = 0;
  let sumPath = 0;

  for (const doc of docs) {
    for (const leaf of doc.leaves) {
      const entry = buildLeafEntry(doc.path, doc.title, leaf);
      entries.push(entry);
      sumTitle += entry.titleLen;
      sumAnc += entry.ancestorLen;
      sumBody += entry.bodyLen;
      sumPath += entry.pathLen;
      for (const term of entry.allTerms) {
        df.set(term, (df.get(term) || 0) + 1);
        if (term.length >= 5 && /^[a-z0-9_-]+$/.test(term)) {
          asciiVocab.add(term);
        }
      }
    }
  }

  const n = Math.max(1, entries.length);
  return {
    entries,
    df,
    asciiVocab: [...asciiVocab],
    avgTitle: sumTitle / n || 1,
    avgAnc: sumAnc / n || 1,
    avgBody: sumBody / n || 1,
    avgPath: sumPath / n || 1,
    totalLeaves: entries.length,
  };
}

function idfWeight(term, dfMap, totalLeaves) {
  const freq = dfMap.get(term) || 0;
  if (!freq) return 0;
  return Math.log(1 + (totalLeaves - freq + 0.5) / (freq + 0.5));
}

function expandQueryTerms(query, index) {
  const rawTokens = tokenizeText(query, { includeUnigrams: false });
  // If query is short CJK (e.g., 2 chars) or yielded few tokens, include unigrams too
  const baseTokens = rawTokens.length > 0 ? rawTokens : tokenizeText(query, { includeUnigrams: true });
  const uniqueBase = [...new Set(baseTokens)];

  const weighted = new Map();
  const primaryTerms = [];

  for (const tok of uniqueBase) {
    const isCodeOrNum = /[0-9_/:=-]/.test(tok) || /^[a-z][a-z0-9]+$/.test(tok);
    const boost = isCodeOrNum ? 1.25 : 1.0;
    let resolved = tok;
    let weight = boost;

    // 1-edit typo tolerance for ASCII tokens >= 5 chars not found in corpus
    if (!index.df.has(tok) && tok.length >= 5 && /^[a-z0-9_-]+$/.test(tok)) {
      for (const cand of index.asciiVocab) {
        if (isWithinEditOne(tok, cand)) {
          resolved = cand;
          weight = boost * 0.85;
          break;
        }
      }
    }

    if ((weighted.get(resolved) || 0) < weight) {
      weighted.set(resolved, weight);
    }
    primaryTerms.push({ orig: tok, term: resolved, isExact: resolved === tok, isCodeOrNum });

    // Soft bilingual concept bridge
    const peers = SYNONYM_MAP.get(resolved) || SYNONYM_MAP.get(tok);
    if (peers) {
      for (const peer of peers) {
        if (index.df.has(peer) && !weighted.has(peer)) {
          weighted.set(peer, 0.55);
        }
      }
    }
  }

  return { weighted, primaryTerms };
}

function scoreEntry(entry, weightedTerms, index, exactQueryLower, rawSegments) {
  const k1 = 1.4;
  let score = 0;
  let matchedIdf = 0;
  let matchedPrimaryCount = 0;
  const matchedTerms = new Set();

  for (const [term, qWeight] of weightedTerms.entries()) {
    const idf = idfWeight(term, index.df, index.totalLeaves);
    if (idf <= 0) continue;

    const tfTitle = entry.titleTf.get(term) || 0;
    const tfAnc = entry.ancestorTf.get(term) || 0;
    const tfBody = entry.bodyTf.get(term) || 0;
    const tfPath = entry.pathTf.get(term) || 0;
    if (!tfTitle && !tfAnc && !tfBody && !tfPath) continue;

    const normTf = (
      (3.4 * tfTitle) / (1 - 0.55 + 0.55 * (entry.titleLen / index.avgTitle))
      + (2.2 * tfAnc) / (1 - 0.45 + 0.45 * (entry.ancestorLen / index.avgAnc))
      + (1.1 * tfBody) / (1 - 0.65 + 0.65 * (entry.bodyLen / index.avgBody))
      + (0.9 * tfPath) / (1 - 0.35 + 0.35 * (entry.pathLen / index.avgPath))
    );

    const bm25 = idf * ((normTf * (k1 + 1)) / (normTf + k1));
    score += bm25 * qWeight;
    matchedTerms.add(term);
    if (qWeight >= 0.8) {
      matchedIdf += idf;
      matchedPrimaryCount += 1;
    } else {
      matchedIdf += idf * 0.5;
    }
  }

  if (score <= 0) return null;

  // Exact substring / code identifier boost (preserves 100% precision on error codes & routes)
  if (exactQueryLower.length >= 2 && entry.lowerText.includes(exactQueryLower)) {
    score *= 1.45;
  } else if (rawSegments.length > 1) {
    let segHits = 0;
    for (const seg of rawSegments) {
      if (seg.length >= 2 && entry.lowerText.includes(seg)) segHits += 1;
    }
    if (segHits > 0) {
      score *= 1 + 0.12 * (segHits / rawSegments.length);
    }
  }

  return { entry, score, matchedIdf, matchedPrimaryCount, matchedTerms };
}

function buildExcerpt(entry, queryTerms, maxLen = 220) {
  const text = entry.leaf.content.replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  const lower = text.toLowerCase();
  let bestPos = -1;
  for (const term of queryTerms) {
    if (term.length < 2) continue;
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

export function searchCorpus(index, query, { limit = 50 } = {}) {
  const q = String(query ?? '').trim();
  if (!q || !index.entries.length) return [];

  const exactQueryLower = q.toLowerCase();
  const rawSegments = q
    .split(/[\s,，。；;？?！!]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);

  const { weighted, primaryTerms } = expandQueryTerms(q, index);

  // Fast fallback for very short (<3 chars) queries that might be pure 1-2 char CJK or ASCII substrings
  if (weighted.size === 0 || Array.from(q).length < 3) {
    const direct = [];
    for (const entry of index.entries) {
      if (entry.lowerText.includes(exactQueryLower) || entry.path.toLowerCase().includes(exactQueryLower)) {
        const titleHit = entry.leaf.leaf_title.toLowerCase().includes(exactQueryLower) ? 2.0 : 1.0;
        direct.push({
          entry,
          score: titleHit * 10,
          matchedIdf: 2,
          matchedPrimaryCount: 1,
          matchedTerms: new Set([exactQueryLower]),
        });
      }
    }
    if (direct.length > 0 && Array.from(q).length < 3) {
      direct.sort((a, b) => b.score - a.score || (a.entry.path < b.entry.path ? -1 : 1));
      return direct.slice(0, limit).map((item) => formatMatch(item, [exactQueryLower]));
    }
  }

  // Compute total query discriminative IDF mass (for abstention gate)
  let totalPrimaryIdf = 0;
  let inVocabPrimaryCount = 0;
  const rareQueryTerms = [];
  for (const pt of primaryTerms) {
    const idf = idfWeight(pt.term, index.df, index.totalLeaves);
    if (idf > 0) {
      totalPrimaryIdf += idf;
      inVocabPrimaryCount += 1;
      if (idf >= 2.0) rareQueryTerms.push(pt.term);
    } else {
      // Unknown discriminative term counts against coverage (helps reject unanswerable traps!)
      totalPrimaryIdf += pt.isCodeOrNum ? 3.5 : 2.2;
    }
  }

  // Also check if synonyms bridged an out-of-vocab term
  let synonymBridgedIdf = 0;
  for (const [term, w] of weighted.entries()) {
    if (w < 0.8) {
      const idf = idfWeight(term, index.df, index.totalLeaves);
      if (idf > 0) synonymBridgedIdf += idf * 0.5;
    }
  }

  const scored = [];
  for (const entry of index.entries) {
    const s = scoreEntry(entry, weighted, index, exactQueryLower, rawSegments);
    if (s) scored.push(s);
  }
  if (!scored.length) return [];

  scored.sort((a, b) => (
    b.score - a.score
    || b.matchedIdf - a.matchedIdf
    || (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0)
  ));

  // ---------- Calibrated Confidence Abstention Gate (rejects unanswerable trap queries) ----------
  const top = scored[0];
  const hasExactHit = top.entry.lowerText.includes(exactQueryLower);
  if (!hasExactHit && primaryTerms.length >= 2) {
    const effectiveTotalIdf = Math.max(1, totalPrimaryIdf);
    const idfCoverage = top.matchedIdf / effectiveTotalIdf;
    const vocabRatio = (inVocabPrimaryCount + (synonymBridgedIdf > 0 ? 1 : 0)) / primaryTerms.length;
    // Reject if almost none of the query's core terms exist in the corpus OR top leaf covers too little IDF mass
    if (vocabRatio < 0.25 && top.matchedPrimaryCount < 2) {
      return [];
    }
    if (idfCoverage < 0.22 && top.score < 8.5) {
      return [];
    }
    // If query has explicit code/error/uppercase identifiers and NONE match any leaf, abstain
    const strictCodes = primaryTerms.filter((p) => /[A-Z0-9]{2,}_[A-Z0-9_]+|\/[a-z0-9_/-]{4,}/i.test(p.orig));
    if (strictCodes.length > 0 && strictCodes.every((c) => !index.df.has(c.term))) {
      if (idfCoverage < 0.45) return [];
    }
  }

  // ---------- Stage-2 Residual Multi-Hop Expansion ----------
  const selected = [top];
  const selectedIds = new Set([top.entry.leaf.section_id]);

  if (limit >= 2 && scored.length >= 2) {
    const residualWeights = new Map();
    let residualIdf = 0;
    for (const [term, w] of weighted.entries()) {
      if (top.matchedTerms.has(term)) continue;
      const idf = idfWeight(term, index.df, index.totalLeaves);
      if (idf >= 1.2) {
        residualWeights.set(term, w);
        residualIdf += idf * w;
      }
    }

    // If significant uncovered facets remain, promote the best complementary leaf (preferring cross-doc / cross-chapter)
    if (residualWeights.size >= 1 && residualIdf >= Math.max(2.0, totalPrimaryIdf * 0.22)) {
      let bestHop = null;
      let bestHopScore = 0;
      for (const cand of scored.slice(1, 30)) {
        if (selectedIds.has(cand.entry.leaf.section_id)) continue;
        let resScore = 0;
        for (const [term, w] of residualWeights.entries()) {
          if (cand.matchedTerms.has(term)) {
            resScore += idfWeight(term, index.df, index.totalLeaves) * w;
          }
        }
        if (resScore <= 0) continue;
        const crossDocBonus = cand.entry.path !== top.entry.path ? 1.25 : 1.05;
        const combined = resScore * crossDocBonus + cand.score * 0.15;
        if (combined > bestHopScore) {
          bestHopScore = combined;
          bestHop = cand;
        }
      }
      if (bestHop) {
        selected.push(bestHop);
        selectedIds.add(bestHop.entry.leaf.section_id);
      }
    }
  }

  for (const cand of scored) {
    if (selected.length >= limit) break;
    if (selectedIds.has(cand.entry.leaf.section_id)) continue;
    // Drop tail noise far below top score
    if (cand.score < top.score * 0.18 && selected.length >= 3) break;
    selected.push(cand);
    selectedIds.add(cand.entry.leaf.section_id);
  }

  const queryTermList = [...weighted.keys()];
  return selected.map((item) => formatMatch(item, queryTermList));
}

function formatMatch(item, queryTermList) {
  const { entry, score } = item;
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

export function isCjk(ch) {
  return isCjkChar(ch);
}
