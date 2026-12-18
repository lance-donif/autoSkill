// Structure-Aware Information Retriever (STAIR, arXiv:2609.03874) for multi-format project knowledge.
// Zero-dependency hierarchical ToC leaf parser, precomputed TAAT BM25F ranker, cross-lingual concept-IDF fusion,
// ordered proximity scoring, residual multi-hop expansion, and calibrated dual-mode abstention gate.
import { createHash } from 'node:crypto';
import { stripBom } from './files.mjs';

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

const NO_SINGULARIZE = new Set([
  'status', 'class', 'pass', 'less', 'ness', 'alias', 'basis', 'axis',
  'redis', 'cors', 'https', 'tls', 'aes', 'sms', 'wms', 'fts', 'qps',
  'bus', 'gas', 'plus', 'lens', 'bias', 'news', 'series', 'species',
  'process', 'access', 'address', 'success', 'progress', 'express',
  'business', 'analysis', 'diagnosis', 'this', 'does', 'was', 'has',
]);


// Boilerplate SQL DDL, JSON Schema, and tabular metadata tokens pruned from schema entity leaves.
const SCHEMA_NOISE_TOKENS = new Set([
  'type', 'nullable', 'primary', 'primary_key', 'foreign_key', 'unique', 'default', 'autoincrement',
  'varchar', 'nvarchar', 'char', 'text', 'int', 'integer', 'bigint', 'smallint', 'tinyint',
  'decimal', 'numeric', 'float', 'double', 'real', 'boolean', 'bool', 'date', 'datetime',
  'timestamp', 'json', 'jsonb', 'blob', 'clob', 'uuid', 'enum', 'null', 'true', 'false',
  'csv', 'tsv', 'xlsx', 'parquet', 'sql', 'ddl', 'worksheet', 'columns', 'rows', 'files', 'tables',
  'format', 'source', 'schema', 'properties', 'required', 'additionalproperties', 'items',
  'string', 'number', 'object', 'array', 'nullcells', 'nullsemantics', 'originalddlavailable',
]);

const JSON_FOLD_NOISE_TOKENS = new Set(['null', 'true', 'false']);

// Domain-agnostic primary text field names prioritized in structured JSON records.
const PRIMARY_RECORD_KEYS = [
  'title', 'name', 'question', 'summary', 'description', 'subject', 'heading', 'prompt', 'label',
];

// Generic cross-domain attribute anchors receive dampened concept weight so they break ties
// without overriding primary domain entity concepts.
const GENERIC_ATTRIBUTE_ANCHORS = new Set(['city', 'rating', 'stat', 'account']);

// General software, QA, API, business, finance, commerce, mobility, sports, and enterprise bilingual concept graph.
const CONCEPT_GROUPS = [
  // Software engineering, API & QA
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
  ['退款', '退货', '退货率', '售后', 'refund', 'chargeback', 'aftersale'],
  ['优惠券', '满减', '折扣', '促销码', '优惠码', '折扣码', 'coupon', 'discount', 'voucher', 'promo'],
  ['库存', '库存量', '预占', '超卖', '缺货', 'inventory', 'stock', 'oversell'],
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
  ['运费', '运价', '物流', '配送', '配送时效', '快递', '仓配', '体积重量', 'shipping', 'freight', 'logistics', 'wms', 'warehouse', 'inbound', 'ecommerce', 'order_item'],
  ['告警', '监控', 'slo', 'sla', 'alert', 'latency', 'p99', 'p95'],
  ['开关', '特性开关', 'feature', 'flag', 'toggle'],
  ['分页', '游标', 'pagination', 'cursor', 'offset'],
  ['跨租户', '租户', 'tenant', 'multitenant'],

  // Finance, banking & card payments
  ['信用卡', '贷记卡', '发卡', '持卡人', '持卡', '卡号', '卡种', '卡族', '信用额度', '信用限额', '授信', '白金卡', '金卡', '普卡', '银卡', 'credit', 'card', 'creditcard'],
  ['欺诈', '盗刷', '诈骗', '风控', '异常交易', '可疑交易', '高风险', '黑产', '涉诈', '欺诈交易', 'fraud', 'fraudulent'],
  ['交易', '交易记录', '交易分段', '交易次数', '刷卡', '消费记录', '账单', '流水', '交易额', '交易金额', '交易量', 'transaction', 'txn'],
  ['支付', '付款', '收款', '分期', '分期付款', '分期次数', '支付方式', '付款方式', '支付金额', '总支付金额', '单笔支付', '信用支付', '网银', '缴费', 'payment', 'pay', 'payout'],
  ['银行', '账户', '余额', '存款', '贷款', '利率', '手续费', '金融', 'bank', 'account', 'balance', 'loan', 'finance'],

  // E-commerce, retail & CRM
  ['电商', '电子商务', '网购', '商城', '店铺', '商家', '卖家', '零售', '销售额', '销量', '总利润', 'ecommerce', 'commerce', 'retail', 'merchant', 'store', 'shop'],
  ['客户分组', '客户群体', '客户群', '客群', '客户基群', 'customer_base', 'segment', 'cohort', 'customer', 'base'],
  ['客户', '顾客', '用户', '买家', '会员', '消费者', '注册年份', '注册时间', 'customer', 'client', 'user', 'buyer', 'member'],
  ['订单', '下单', '订购', '订单金额', '订单总金额', '总销售额', '订单数量', '订单状态', '客单价', '复购率', '采购单', '销售单', 'order', 'sales', 'revenue'],
  ['订单明细', '明细', '订单项', '商品项', '单品', 'order_item', 'item'],
  ['商品', '产品', '货品', '品类', '类目', '产品类别', '商品类别', '电子产品', '品牌', '单价', 'product', 'goods', 'sku', 'category', 'brand'],
  ['购物车', '加购', 'cart', 'checkout'],
  ['评价', '评论', '评分', '好评', '差评', 'review', 'rating', 'feedback'],

  // Mobility, ride-hailing & transport
  ['网约车', '打车', '叫车', '乘车', '出行', '行程', '行程时长', '车程', '顺风车', '快车', '专车', '出租车', '派单', '接单', '完单', 'ride', 'trip', 'taxi', 'cab'],
  ['司机', '驾驶员', '车主', '师傅', '驾龄', '经验年限', '经验年数', '活跃司机', '单均收入', 'driver'],
  ['乘客', '乘车人', '打车人', 'passenger', 'rider'],
  ['城市', '市区', '同城', '城区', '城际', '全市', 'city', 'urban'],
  ['车辆', '汽车', '车型', '车牌', 'vehicle', 'car', 'fleet'],
  ['车费', '打车费', '行程费', '里程费', '总费用', '起步价', '里程', '服务里程', '高里程', '上车', '下车', 'fare', 'mileage', 'distance', 'pickup', 'dropoff', 'ride', 'trip'],

  // Sports & football analytics
  ['足球', '足坛', '绿茵', 'football', 'soccer'],
  ['球员', '队员', '选手', '运动员', '前锋', '中场', '后卫', '门将', '守门员', '射手', 'player', 'athlete', 'striker', 'forward', 'midfielder', 'defender', 'goalkeeper'],
  ['球队', '俱乐部', '战队', '主队', '客队', '对手', '队伍', 'team', 'club', 'squad'],
  ['比赛', '赛事', '场次', '对阵', '主场', '客场', '主场比赛', '客场比赛', '赛程', '胜负', '平局', '赢球', '输球', 'game', 'match', 'fixture'],
  ['联赛', '赛季', '英超', '西甲', '德甲', '意甲', '法甲', '欧冠', '杯赛', '积分榜', 'league', 'season', 'championship'],
  ['射门', '射门次数', '射正次数', '进球', '进球数', '预期进球', '得分', '射正', '点球', '乌龙球', '助攻', '助攻次数', '关键传球', '失球', '净胜球', '射门转化率', 'shot', 'goal', 'assist', 'penalty'],
  ['出场', '上场', '首发', '替补', '出场时间', '出场次数', 'appearance', 'lineup', 'starter', 'substitute'],
  ['球队统计', '战绩', '控球率', '角球', '犯规', '黄牌', '红牌', '越位', '传球', '抢断', '扑救', 'teamstats', 'stat', 'football'],

  // General enterprise domains (HR, healthcare, education, travel, IoT)
  ['员工', '职员', '雇员', '部门', '薪资', '工资', '绩效', '考勤', 'employee', 'staff', 'department', 'salary', 'payroll'],
  ['医院', '医生', '患者', '病人', '门诊', '处方', '诊断', 'hospital', 'doctor', 'patient', 'clinic', 'diagnosis'],
  ['学校', '学生', '教师', '老师', '课程', '成绩', '班级', 'school', 'student', 'teacher', 'course', 'grade'],
  ['航班', '机场', '机票', '航线', '酒店', '客房', '预订', 'flight', 'airport', 'airline', 'hotel', 'booking', 'reservation'],
  ['设备', '传感器', '物联网', '故障', 'device', 'sensor', 'iot', 'telemetry', 'fault'],
  ['文章', '博客', '帖子', '话题', '作者', 'article', 'post', 'blog', 'topic', 'author'],
];

const MAX_JSON_LEAF_CHARS = 2200;
const MAX_PARSE_DEPTH = 32;
const MAX_FOLDED_RECORD_CHARS = 2600;
const BM25_K1 = 1.4;

function isAllLowerAlpha(tok) {
  for (let i = 0; i < tok.length; i += 1) {
    const c = tok.charCodeAt(i);
    if (c < 97 || c > 122) return false;
  }
  return true;
}

function stemEnglishToken(tok, knownAlpha = false) {
  const len = tok.length;
  if (len < 4) return tok;
  if (tok.charCodeAt(len - 1) !== 115) return tok; // must end with 's'
  if (!knownAlpha && !isAllLowerAlpha(tok)) return tok;
  if (NO_SINGULARIZE.has(tok)) return tok;
  const c2 = tok.charCodeAt(len - 2);
  if (len >= 5 && c2 === 101) { // ends with 'es'
    const c3 = tok.charCodeAt(len - 3);
    if (c3 === 105) return `${tok.slice(0, -3)}y`; // ies
    if (c3 === 120 || c3 === 122) return tok.slice(0, -2); // xes, zes
    if (c3 === 104 && len >= 6) {
      const c4 = tok.charCodeAt(len - 4);
      if (c4 === 99 || c4 === 115) return tok.slice(0, -2); // ches, shes
    }
    if (c3 === 115 && len >= 6 && tok.charCodeAt(len - 4) === 115) {
      return tok.slice(0, -2); // sses
    }
  }
  if (c2 !== 115 && c2 !== 117 && c2 !== 105) { // not ss, us, is
    return tok.slice(0, -1);
  }
  return tok;
}

// Build token synonym map, per-group weight table, and first-character indexed CJK phrase table for O(Q) scanning.
const SYNONYM_MAP = new Map();
const CJK_PHRASES_BY_FIRST = new Map();
const CONCEPT_GROUP_WEIGHT = [];

for (let groupId = 0; groupId < CONCEPT_GROUPS.length; groupId += 1) {
  const group = CONCEPT_GROUPS[groupId];
  const expandedPeers = new Set();
  let isGenericGroup = false;

  for (const term of group) {
    const lower = term.toLowerCase();
    expandedPeers.add(lower);
    const stem = stemEnglishToken(lower);
    if (stem !== lower) expandedPeers.add(stem);
    if (GENERIC_ATTRIBUTE_ANCHORS.has(lower) || GENERIC_ATTRIBUTE_ANCHORS.has(stem)) {
      isGenericGroup = true;
    }
    if (lower.includes('_')) {
      for (const part of lower.split('_')) {
        if (part.length >= 2) {
          expandedPeers.add(part);
          expandedPeers.add(stemEnglishToken(part));
        }
      }
    }
  }
  // Keep football stats group at full weight since it anchors 'football'/'teamstats'
  if (expandedPeers.has('football') || expandedPeers.has('teamstats')) {
    isGenericGroup = false;
  }
  CONCEPT_GROUP_WEIGHT.push(isGenericGroup ? 0.2 : 1.0);

  for (const term of group) {
    const key = term.toLowerCase();
    const existing = SYNONYM_MAP.get(key) || new Set();
    for (const peer of expandedPeers) {
      if (peer !== key) existing.add(peer);
    }
    SYNONYM_MAP.set(key, existing);

    const stem = stemEnglishToken(key);
    if (stem !== key) {
      const stemExisting = SYNONYM_MAP.get(stem) || new Set();
      for (const peer of expandedPeers) {
        if (peer !== stem) stemExisting.add(peer);
      }
      SYNONYM_MAP.set(stem, stemExisting);
    }

    if (/^[\u3400-\u4dbf\u4e00-\u9fff]{2,}$/.test(term)) {
      const first = term[0];
      const list = CJK_PHRASES_BY_FIRST.get(first) || [];
      list.push({ phrase: term, groupId, peers: expandedPeers });
      CJK_PHRASES_BY_FIRST.set(first, list);
    }
  }
}

for (const list of CJK_PHRASES_BY_FIRST.values()) {
  list.sort((a, b) => b.phrase.length - a.phrase.length);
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

const PHRASE_NORM_RE = /[\s,，。；;？?！!：:（）()【】[\]{}"'“”‘’、]+/g;

function normalizePhraseText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(PHRASE_NORM_RE, ' ')
    .trim();
}

function isCjkChar(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3400 && code <= 0x4dbf);
}

const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_./:-]*[A-Za-z0-9]|[A-Za-z0-9]+/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const SIMPLE_LOWER_RE = /^[a-z0-9]+$/;
const HEX_DIGEST_RE = /^[0-9a-f]+$/;
const HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function isAsciiSep(c) {
  return c === 95 || c === 46 || c === 47 || c === 58 || c === 45; // _ . / : -
}

function isCjkCode(c) {
  return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf);
}

function isAsciiVocabTerm(term) {
  if (term.length < 5) return false;
  for (let i = 0; i < term.length; i += 1) {
    const c = term.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45)) return false;
  }
  return true;
}

function emitCompoundSubpartsToArray(whole, lower, tokens, noiseSet = null) {
  const end = whole.length;
  const parts = [];
  let pStart = -1;
  for (let j = 0; j < end; j += 1) {
    const ch = whole.charCodeAt(j);
    if (isAsciiSep(ch)) {
      if (pStart !== -1) {
        if (j - pStart >= 2) {
          const sub = whole.slice(pStart, j).toLowerCase();
          if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
        }
        pStart = -1;
      }
    } else if (pStart === -1) {
      pStart = j;
    } else if (ch >= 65 && ch <= 90) {
      const prev = whole.charCodeAt(j - 1);
      const splitCamel = (prev >= 97 && prev <= 122)
        || (prev >= 65 && prev <= 90 && j + 1 < end && whole.charCodeAt(j + 1) >= 97 && whole.charCodeAt(j + 1) <= 122);
      if (splitCamel) {
        if (j - pStart >= 2) {
          const sub = whole.slice(pStart, j).toLowerCase();
          if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
        }
        pStart = j;
      }
    }
  }
  if (pStart !== -1 && end - pStart >= 2) {
    const sub = whole.slice(pStart, end).toLowerCase();
    if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
  }
  if (parts.length > 1) {
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const p = parts[pIdx];
      if (p !== lower) tokens.push(p);
      const stem = stemEnglishToken(p);
      if (stem !== p && stem !== lower && !STOPWORDS.has(stem)) {
        tokens.push(stem);
      }
    }
  }
}

function addTermToPostings(rawPostings, term, entryIdx, fieldMul, dTerms, asciiVocab, counters) {
  const list = rawPostings.get(term);
  if (list === undefined) {
    rawPostings.set(term, [entryIdx, fieldMul]);
    counters.totalPostings += 1;
    if (isCjkCode(term.charCodeAt(0))) counters.cjkTokenCount += 1;
    else {
      counters.asciiTokenCount += 1;
      if (isAsciiVocabTerm(term)) asciiVocab.add(term);
    }
    if (dTerms) dTerms.add(term);
  } else {
    const lastIdxPos = list.length - 2;
    if (list[lastIdxPos] === entryIdx) {
      list[lastIdxPos + 1] += fieldMul;
    } else {
      list.push(entryIdx, fieldMul);
      counters.totalPostings += 1;
      if (isCjkCode(term.charCodeAt(0))) counters.cjkTokenCount += 1;
      else counters.asciiTokenCount += 1;
      if (dTerms) dTerms.add(term);
    }
  }
}

function emitCompoundSubpartsDirect(whole, lower, rawPostings, entryIdx, fieldMul, dTerms, asciiVocab, counters, noiseSet = null) {
  const end = whole.length;
  const parts = [];
  let pStart = -1;
  for (let j = 0; j < end; j += 1) {
    const ch = whole.charCodeAt(j);
    if (isAsciiSep(ch)) {
      if (pStart !== -1) {
        if (j - pStart >= 2) {
          const sub = whole.slice(pStart, j).toLowerCase();
          if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
        }
        pStart = -1;
      }
    } else if (pStart === -1) {
      pStart = j;
    } else if (ch >= 65 && ch <= 90) {
      const prev = whole.charCodeAt(j - 1);
      const splitCamel = (prev >= 97 && prev <= 122)
        || (prev >= 65 && prev <= 90 && j + 1 < end && whole.charCodeAt(j + 1) >= 97 && whole.charCodeAt(j + 1) <= 122);
      if (splitCamel) {
        if (j - pStart >= 2) {
          const sub = whole.slice(pStart, j).toLowerCase();
          if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
        }
        pStart = j;
      }
    }
  }
  if (pStart !== -1 && end - pStart >= 2) {
    const sub = whole.slice(pStart, end).toLowerCase();
    if (!STOPWORDS.has(sub) && !noiseSet?.has(sub)) parts.push(sub);
  }
  let added = 0;
  if (parts.length > 1) {
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const p = parts[pIdx];
      if (p !== lower) {
        addTermToPostings(rawPostings, p, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        added += 1;
      }
      const stem = stemEnglishToken(p);
      if (stem !== p && stem !== lower && !STOPWORDS.has(stem) && !noiseSet?.has(stem)) {
        addTermToPostings(rawPostings, stem, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        added += 1;
      }
    }
  }
  return added;
}

// Fast Irregexp-accelerated bilingual tokenizer with zero-regex stemming and compound splitting.
export function tokenizeText(text, { includeUnigrams = true } = {}) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  if (!raw) return [];
  const tokens = [];

  ASCII_TOKEN_RE.lastIndex = 0;
  let m = ASCII_TOKEN_RE.exec(raw);
  while (m !== null) {
    const whole = m[0];
    if (SIMPLE_LOWER_RE.test(whole)) {
      if (whole.length >= 2 && !(whole.length >= 24 && HEX_DIGEST_RE.test(whole)) && !STOPWORDS.has(whole)) {
        tokens.push(whole);
        const stem = stemEnglishToken(whole);
        if (stem !== whole && !STOPWORDS.has(stem)) {
          tokens.push(stem);
        }
      }
      m = ASCII_TOKEN_RE.exec(raw);
      continue;
    }
    const lower = whole.toLowerCase();
    if (lower.length >= 24 && HEX_DIGEST_RE.test(lower)) {
      m = ASCII_TOKEN_RE.exec(raw);
      continue;
    }
    if (lower.length >= 2 && !STOPWORDS.has(lower)) {
      tokens.push(lower);
      const stem = stemEnglishToken(lower);
      if (stem !== lower && !STOPWORDS.has(stem)) {
        tokens.push(stem);
      }
    }
    emitCompoundSubpartsToArray(whole, lower, tokens);
    m = ASCII_TOKEN_RE.exec(raw);
  }

  CJK_RUN_RE.lastIndex = 0;
  m = CJK_RUN_RE.exec(raw);
  while (m !== null) {
    const run = m[0];
    const rlen = run.length;
    if (rlen === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run);
      m = CJK_RUN_RE.exec(raw);
      continue;
    }
    if (rlen <= 4 && !STOPWORDS.has(run)) {
      tokens.push(run);
    }
    for (let i = 0; i < rlen - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) tokens.push(bi);
    }
    if (includeUnigrams) {
      for (let i = 0; i < rlen; i += 1) {
        const ch = run[i];
        if (!STOPWORDS.has(ch)) tokens.push(ch);
      }
    }
    m = CJK_RUN_RE.exec(raw);
  }

  return tokens;
}

function buildTermFreq(tokens) {
  const tf = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    tf.set(tok, (tf.get(tok) || 0) + 1);
  }
  return tf;
}

// Bit-pack 4 field term frequencies into a 30-bit V8 SMI (zero HeapNumber allocations):
// body: bits 0..11 (max 4095), title: bits 12..17 (max 63), anc: bits 18..23 (max 63), path: bits 24..29 (max 63).
const TF_TITLE_MUL = 1 << 12;
const TF_ANC_MUL = 1 << 18;
const TF_PATH_MUL = 1 << 24;

function tokenizeDirectlyIntoPostings(text, includeUnigrams, rawPostings, entryIdx, fieldMul, dTerms, asciiVocab, counters, noiseSet = null) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  if (!raw) return 0;
  let count = 0;

  ASCII_TOKEN_RE.lastIndex = 0;
  let m = ASCII_TOKEN_RE.exec(raw);
  while (m !== null) {
    const whole = m[0];
    if (SIMPLE_LOWER_RE.test(whole)) {
      if (whole.length >= 2 && !(whole.length >= 24 && HEX_DIGEST_RE.test(whole)) && !STOPWORDS.has(whole) && !noiseSet?.has(whole)) {
        addTermToPostings(rawPostings, whole, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        count += 1;
        const stem = stemEnglishToken(whole);
        if (stem !== whole && !STOPWORDS.has(stem) && !noiseSet?.has(stem)) {
          addTermToPostings(rawPostings, stem, entryIdx, fieldMul, dTerms, asciiVocab, counters);
          count += 1;
        }
      }
      m = ASCII_TOKEN_RE.exec(raw);
      continue;
    }
    const lower = whole.toLowerCase();
    if (lower.length >= 24 && HEX_DIGEST_RE.test(lower)) {
      m = ASCII_TOKEN_RE.exec(raw);
      continue;
    }
    if (lower.length >= 2 && !STOPWORDS.has(lower) && !noiseSet?.has(lower)) {
      addTermToPostings(rawPostings, lower, entryIdx, fieldMul, dTerms, asciiVocab, counters);
      count += 1;
      const stem = stemEnglishToken(lower);
      if (stem !== lower && !STOPWORDS.has(stem) && !noiseSet?.has(stem)) {
        addTermToPostings(rawPostings, stem, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        count += 1;
      }
    }
    count += emitCompoundSubpartsDirect(whole, lower, rawPostings, entryIdx, fieldMul, dTerms, asciiVocab, counters, noiseSet);
    m = ASCII_TOKEN_RE.exec(raw);
  }

  CJK_RUN_RE.lastIndex = 0;
  m = CJK_RUN_RE.exec(raw);
  while (m !== null) {
    const run = m[0];
    const rlen = run.length;
    if (rlen === 1) {
      if (!STOPWORDS.has(run)) {
        addTermToPostings(rawPostings, run, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        count += 1;
      }
      m = CJK_RUN_RE.exec(raw);
      continue;
    }
    if (rlen <= 4 && !STOPWORDS.has(run)) {
      addTermToPostings(rawPostings, run, entryIdx, fieldMul, dTerms, asciiVocab, counters);
      count += 1;
    }
    for (let i = 0; i < rlen - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) {
        addTermToPostings(rawPostings, bi, entryIdx, fieldMul, dTerms, asciiVocab, counters);
        count += 1;
      }
    }
    if (includeUnigrams) {
      for (let i = 0; i < rlen; i += 1) {
        const ch = run[i];
        if (!STOPWORDS.has(ch)) {
          addTermToPostings(rawPostings, ch, entryIdx, fieldMul, dTerms, asciiVocab, counters);
          count += 1;
        }
      }
    }
    m = CJK_RUN_RE.exec(raw);
  }

  return count;
}

function postingHasEntry(allIds, start, end, targetIdx) {
  let lo = start;
  let hi = end - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = allIds[mid];
    if (v === targetIdx) return true;
    if (v < targetIdx) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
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
  const text = stripBom(rawText);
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
  const text = stripBom(rawText);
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
  const text = stripBom(rawText);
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
      if (indent <= 6 && (!val || val.startsWith('|') || val.startsWith('>'))) {
        blocks.push({ indent, key, ancestors, offset: charPos, lineIndex: i });
      }
    }
    charPos += lineLen;
  }

  if (!blocks.length) {
    return parsePlainTextLeaves(relPath, text);
  }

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

// Fast bounded JSON size estimator to avoid full JSON.stringify() on huge nested payloads.
function estimateJsonSize(val, limit, acc = 0, depth = 0) {
  if (acc > limit) return acc;
  if (depth > MAX_PARSE_DEPTH) return limit + 1;
  if (val === null || val === undefined) return acc + 4;
  const t = typeof val;
  if (t === 'string') return acc + val.length + 2;
  if (t !== 'object') return acc + 8;
  let total = acc + 2;
  if (Array.isArray(val)) {
    if (val.length > 32) return limit + 1;
    for (let i = 0; i < val.length; i += 1) {
      total = estimateJsonSize(val[i], limit, total + 2, depth + 1);
      if (total > limit) return total;
    }
    return total;
  }
  const keys = Object.keys(val);
  if (keys.length > 48) return limit + 1;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    total = estimateJsonSize(val[k], limit, total + k.length + 4, depth + 1);
    if (total > limit) return total;
  }
  return total;
}

// Detect whether a JSON object is a structural container holding a child array of identifiable record objects.
function isRecordContainerObject(obj, depth) {
  if (depth > 2 || !obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  for (const val of Object.values(obj)) {
    if (!Array.isArray(val) || val.length < 3) continue;
    const sample = Math.min(val.length, 5);
    let identifiable = 0;
    for (let i = 0; i < sample; i += 1) {
      const el = val[i];
      if (el && typeof el === 'object' && !Array.isArray(el)) {
        const hasId = Boolean(el.id || el.code || el.name || el.title || el.key || el.role || el.path || el.file);
        if (hasId && Object.keys(el).length >= 2) identifiable += 1;
      }
    }
    if (identifiable >= Math.ceil(sample * 0.6)) return true;
  }
  return false;
}

// Fold oversized nested JSON payloads inside a single record into a compact, bounded representation.
function foldJsonValue(val, depth) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return val.length > 800 ? `${val.slice(0, 800)}…` : val;
  }
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    if (depth >= 2 && val.length > 4) return `[Array(${val.length})]`;
    if (val.length <= 6 && estimateJsonSize(val, 280) <= 280) return val;
    if (depth >= 2) return `[Array(${val.length})]`;
    const preview = val.slice(0, 2).map((el) => foldJsonValue(el, depth + 1));
    if (val.length > 2) preview.push(`... (${val.length} items)`);
    return preview;
  }
  if (estimateJsonSize(val, 320) <= 320) return val;
  if (depth >= 2) {
    const keys = Object.keys(val);
    return `{Object(${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', ...' : ''})}`;
  }
  const folded = {};
  for (const [k, v] of Object.entries(val)) {
    folded[k] = foldJsonValue(v, depth + 1);
  }
  return folded;
}

function foldJsonRecord(record, maxChars = MAX_FOLDED_RECORD_CHARS) {
  const folded = {};
  // Keep scalar fields first so primary identifiers, questions, titles, and queries are never truncated.
  for (const [k, v] of Object.entries(record)) {
    if (v === null || typeof v !== 'object') {
      folded[k] = typeof v === 'string' && v.length > 900 ? `${v.slice(0, 900)}…` : v;
    }
  }
  for (const [k, v] of Object.entries(record)) {
    if (v !== null && typeof v === 'object') {
      folded[k] = foldJsonValue(v, 1);
    }
  }
  const out = JSON.stringify(folded, null, 2);
  return out.length <= maxChars ? out : `${out.slice(0, maxChars)}…`;
}

function parseJsonLeaves(relPath, rawText) {
  const text = stripBom(rawText);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return parsePlainTextLeaves(relPath, text);
  }

  const isSchemaDoc = Boolean(
    parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && (Array.isArray(parsed.tables) || parsed.properties || parsed.definitions || parsed.$defs || parsed.ddl || parsed.nullSemantics !== undefined),
  );

  const compactSchemaEntity = (obj) => {
    const clean = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      clean[k] = v;
    }
    if (estimateJsonSize(clean, MAX_JSON_LEAF_CHARS) <= MAX_JSON_LEAF_CHARS) {
      return JSON.stringify(clean, null, 2);
    }
    return foldJsonRecord(clean, MAX_FOLDED_RECORD_CHARS);
  };

  const extractPrimaryRecordText = (obj) => {
    const parts = [];
    for (let i = 0; i < PRIMARY_RECORD_KEYS.length; i += 1) {
      const val = obj[PRIMARY_RECORD_KEYS[i]];
      if (typeof val === 'string' && val.trim()) {
        parts.push(val.trim().slice(0, 320));
      }
    }
    return parts.length ? parts.join(' ') : '';
  };

  const leaves = [];
  const pushLeaf = (title, pathParts, content, meta = {}) => {
    const tocPath = pathParts.join(' > ') || relPath;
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
      ...meta,
    });
  };

  const visit = (val, pathParts, depth = 0) => {
    if (val === null || val === undefined) return;
    if (depth >= MAX_PARSE_DEPTH) {
      const title = pathParts[pathParts.length - 1] || relPath;
      const tocPath = pathParts.join(' > ') || relPath;
      pushLeaf(title, pathParts, `${tocPath}: [Nested JSON depth>${MAX_PARSE_DEPTH}]`);
      return;
    }
    if (Array.isArray(val)) {
      const allSimpleOrMatrix = val.every((x) => x === null || typeof x !== 'object' || Array.isArray(x));
      if (val.length === 0 || allSimpleOrMatrix) {
        const bounded = estimateJsonSize(val, 1200) <= 1200
          ? JSON.stringify(val)
          : `${JSON.stringify(val.slice(0, 5))} ... (${val.length} items)`;
        const title = pathParts[pathParts.length - 1] || relPath;
        const tocPath = pathParts.join(' > ') || relPath;
        pushLeaf(title, pathParts, `${tocPath}: ${bounded}`);
        return;
      }

      for (let i = 0; i < val.length; i += 1) {
        const item = val[i];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemLabel = cleanHeading(
            item.id || item.code || item.name || item.title || item.key || item.role || item.path || item.file || `[${i}]`,
          );
          const fullPath = [...pathParts, itemLabel];
          if (isRecordContainerObject(item, pathParts.length)) {
            visit(item, fullPath, depth + 1);
          } else if (isSchemaDoc) {
            const isFolded = estimateJsonSize(item, MAX_JSON_LEAF_CHARS) > MAX_JSON_LEAF_CHARS;
            pushLeaf(
              itemLabel,
              fullPath,
              compactSchemaEntity(item),
              isFolded ? { is_schema_leaf: true, is_folded_json: true } : { is_schema_leaf: true },
            );
          } else {
            const primaryText = extractPrimaryRecordText(item);
            const meta = primaryText ? { primary_text: primaryText } : {};
            if (estimateJsonSize(item, MAX_JSON_LEAF_CHARS) <= MAX_JSON_LEAF_CHARS) {
              pushLeaf(itemLabel, fullPath, JSON.stringify(item, null, 2), meta);
            } else {
              pushLeaf(itemLabel, fullPath, foldJsonRecord(item, MAX_FOLDED_RECORD_CHARS), { ...meta, is_folded_json: true });
            }
          }
        } else {
          visit(item, [...pathParts, `[${i}]`], depth + 1);
        }
      }
      return;
    }

    if (typeof val === 'object') {
      const entries = Object.entries(val);
      if (pathParts.length >= 1 && estimateJsonSize(val, 1600) <= 1600) {
        const serialized = isSchemaDoc ? compactSchemaEntity(val) : JSON.stringify(val, null, 2);
        if (serialized.length <= 1600) {
          pushLeaf(pathParts[pathParts.length - 1], pathParts, serialized, isSchemaDoc ? { is_schema_leaf: true } : {});
          return;
        }
      }
      const scalars = {};
      const children = [];
      for (const [k, v] of entries) {
        if (v !== null && typeof v === 'object') children.push([k, v]);
        else scalars[k] = v;
      }
      if (Object.keys(scalars).length > 0 && children.length > 0) {
        const scalarStr = isSchemaDoc ? compactSchemaEntity(scalars) : JSON.stringify(scalars, null, 2);
        const title = pathParts[pathParts.length - 1] || 'metadata';
        pushLeaf(title, [...pathParts, 'summary'], scalarStr, isSchemaDoc ? { is_schema_leaf: true } : {});
      }
      for (const [k, v] of children) {
        visit(v, [...pathParts, k], depth + 1);
      }
      return;
    }

    const title = pathParts[pathParts.length - 1] || relPath;
    const tocPath = pathParts.join(' > ') || relPath;
    pushLeaf(title, pathParts, `${tocPath}: ${String(val)}`);
  };

  visit(parsed, [], 0);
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
  const text = stripBom(rawText);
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
  const cleaned = stripBom(rawText)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ');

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
  const cleaned = stripBom(rawText)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ');

  const leaves = [];
  const tagRe = /<([A-Za-z_][\w:.-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const visitXml = (xml, ancestors, depth = 0) => {
    if (depth >= MAX_PARSE_DEPTH) return false;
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
      if (hasChildTag && depth + 1 < MAX_PARSE_DEPTH && (ancestors.length === 0 || plain.length > 700)) {
        visitXml(inner, fullPath, depth + 1);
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

  visitXml(cleaned, [], 0);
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

// ---------- Precomputed Flat Slab TAAT BM25F + Concept-IDF Fusion + Zero-Alloc Hot Loop ----------

const BM25_K1_PLUS_1 = BM25_K1 + 1;
const STRICT_CODE_RE = /[A-Z0-9]{2,}_[A-Z0-9_]+|\/[a-z0-9_/-]{4,}/i;
const CODE_OR_NUM_RE = /[0-9_/:=-]|^[a-z][a-z0-9]+$/;

export function buildCorpusIndex(docs) {
  const entries = [];
  const rawPostings = new Map(); // term -> [entryIdx, packedSmiTf, ...]
  const docTerms = new Map();
  const docTermsArr = [];
  const docPathToId = new Map();
  const docDf = new Map();
  const asciiVocab = new Set();

  let approxLeaves = 0;
  for (let d = 0; d < docs.length; d += 1) {
    approxLeaves += docs[d].leaves.length;
    const dp = docs[d].path;
    if (!docPathToId.has(dp)) {
      const docId = docTermsArr.length;
      docPathToId.set(dp, docId);
      const dTerms = new Set();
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
  const counters = { cjkTokenCount: 0, asciiTokenCount: 0, totalPostings: 0 };

  for (let d = 0; d < docs.length; d += 1) {
    const doc = docs[d];
    const docId = docPathToId.get(doc.path);
    const dTerms = trackDocTerms ? docTermsArr[docId] : null;

    const pathTokens = tokenizeText(doc.path, { includeUnigrams: false });
    const pathTf = buildTermFreq(pathTokens);
    const pathEntries = [...pathTf.entries()];
    const pathLen = pathTokens.length || 1;
    const leaves = doc.leaves;

    for (let li = 0; li < leaves.length; li += 1) {
      const leaf = leaves[li];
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
        const pTerm = pathEntries[pe][0];
        if (noiseSet?.has(pTerm)) continue;
        addTermToPostings(rawPostings, pTerm, entryIdx, pathEntries[pe][1] * TF_PATH_MUL, dTerms, asciiVocab, counters);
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
      for (const term of docTermsArr[d]) {
        docDf.set(term, (docDf.get(term) || 0) + 1);
        if (isCjkCode(term.charCodeAt(0))) dCjk += 1;
        else dAscii += 1;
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

  const asciiVocabByLen = new Map();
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
    titleFactors[i] = 3.4 / (0.45 + 0.55 * (titleLens[i] / avgTitle));
    ancFactors[i] = 2.2 / (0.55 + 0.45 * (ancLens[i] / avgAnc));
    bodyFactors[i] = 1.1 / (0.35 + 0.65 * (bodyLens[i] / avgBody));
    pathFactors[i] = 0.9 / (0.65 + 0.35 * (pathLens[i] / avgPath));
  }

  // Precompute query-independent BM25F weights into a SINGLE flat slab arena (1 Int32Array + 1 Float32Array)
  // Reuse rawPostings Map in-place to avoid a second 6k-entry Map allocation and rehash.
  const postingIds = new Int32Array(totalPostings);
  const postingWeights = new Float32Array(totalPostings);
  const postings = rawPostings;
  let slabCursor = 0;

  for (const [term, rawList] of rawPostings.entries()) {
    const freq = rawList.length >> 1;
    const idf = Math.log(1 + (totalLeaves - freq + 0.5) / (freq + 0.5));
    const dFreq = trackDocTerms ? (docDf.get(term) || 0) : 0;
    const docIdf = dFreq > 0 ? Math.log(1 + (totalDocs - dFreq + 0.5) / (dFreq + 0.5)) : 0;
    const docCombined = trackDocTerms ? (docIdf ** 1.2) * 1.45 + idf * 0.22 : 0;
    const start = slabCursor;

    for (let k = 0; k < freq; k += 1) {
      const base = k << 1;
      const idx = rawList[base];
      const packed = rawList[base + 1];
      const tfBody = packed & 4095;
      const tfTitle = (packed >>> 12) & 63;
      const tfAnc = (packed >>> 18) & 63;
      const tfPath = (packed >>> 24) & 63;

      const normTf = (
        tfTitle * titleFactors[idx]
        + tfAnc * ancFactors[idx]
        + tfBody * bodyFactors[idx]
        + tfPath * pathFactors[idx]
      );
      postingIds[slabCursor] = idx;
      postingWeights[slabCursor] = idf * ((normTf * BM25_K1_PLUS_1) / (normTf + BM25_K1));
      slabCursor += 1;
    }

    postings.set(term, { idf, docCombined, start, end: slabCursor });
  }

  const _scores = new Float64Array(totalLeaves);
  const _matchedIdf = new Float64Array(totalLeaves);
  const _cmpCand = (a, b) => (
    _scores[b] - _scores[a]
    || _matchedIdf[b] - _matchedIdf[a]
    || (entries[a].path < entries[b].path ? -1 : entries[a].path > entries[b].path ? 1 : 0)
  );

  const indexObj = {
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
    // Reusable zero-alloc scratch buffers for searchCorpus hot loop
    _scores,
    _matchedIdf,
    _matchedPrimary: new Uint16Array(totalLeaves),
    _stamp: new Int32Array(totalLeaves),
    _touched: new Int32Array(totalLeaves),
    _gen: 0,
    _heap: new Float64Array(64),
    _candIndices: [],
    _weighted: new Map(),
    _seenBase: new Set(),
    _selectedIds: new Set(),
    _selected: [],
    _cmpCand,
    _docScores: new Float64Array(totalDocs),
    _docSat: new Int32Array(totalDocs),
    _docStamp: new Int32Array(totalDocs),
    _docGen: 0,
  };
  return indexObj;
}

function extractCjkConceptPhrases(query, postings) {
  const matchedGroups = new Map(); // groupId -> { phrase, peers: string[], weight: number }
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
      const candidates = CJK_PHRASES_BY_FIRST.get(query[i]);
      let bestCand = null;
      let bestPeers = null;
      if (candidates) {
        for (let c = 0; c < candidates.length; c += 1) {
          const cand = candidates[c];
          const pLen = cand.phrase.length;
          if (i + pLen > pos) continue;
          if (!query.startsWith(cand.phrase, i)) continue;
          let inVocabPeers = null;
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
      if (bestCand) {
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

function expandQueryTerms(query, index) {
  const postings = index.postings;
  const needConcepts = index.totalDocs >= 2;
  const rawTokens = tokenizeText(query, { includeUnigrams: false });
  const baseTokens = rawTokens.length > 0 ? rawTokens : tokenizeText(query, { includeUnigrams: true });

  const weighted = index._weighted;
  weighted.clear();
  const seenBase = index._seenBase;
  seenBase.clear();
  const primaryTerms = [];
  const concepts = needConcepts ? [] : null;
  const seenConceptKeys = needConcepts ? new Set() : null;

  let inVocabPrimaryCount = 0;
  let cjkPrimaryCount = 0;
  let inVocabCjkPrimaryCount = 0;

  for (let u = 0; u < baseTokens.length; u += 1) {
    const tok = baseTokens[u];
    if (seenBase.has(tok)) continue;
    seenBase.add(tok);
    const isCodeOrNum = CODE_OR_NUM_RE.test(tok);
    const boost = isCodeOrNum ? 1.25 : 1.0;
    let resolved = tok;
    let weight = boost;
    let inVocab = postings.has(tok);

    // 1-edit typo tolerance for ASCII tokens >= 5 chars not found in corpus (bucketed by length)
    if (!inVocab && isAsciiVocabTerm(tok)) {
      let found = null;
      for (let len = tok.length - 1; len <= tok.length + 1 && !found; len += 1) {
        const bucket = index.asciiVocabByLen.get(len);
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b += 1) {
          if (isWithinEditOne(tok, bucket[b])) {
            found = bucket[b];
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

    if ((weighted.get(resolved) || 0) < weight) {
      weighted.set(resolved, weight);
    }
    const tokIsCjk = isCjkCode(tok.charCodeAt(0));
    if (tokIsCjk) cjkPrimaryCount += 1;
    if (inVocab) {
      inVocabPrimaryCount += 1;
      if (tokIsCjk) inVocabCjkPrimaryCount += 1;
      if (needConcepts) {
        const cKey = `p:${resolved}`;
        if (!seenConceptKeys.has(cKey)) {
          seenConceptKeys.add(cKey);
          concepts.push({ id: cKey, terms: [resolved], isBridged: false, groupWeight: 1.0 });
        }
      }
    }
    primaryTerms.push({ orig: tok, term: resolved, isExact: resolved === tok, isCodeOrNum });

    // Token-level bilingual concept bridge
    const peers = SYNONYM_MAP.get(resolved) || SYNONYM_MAP.get(tok);
    if (peers) {
      const matchedPeers = needConcepts ? [] : null;
      for (const peer of peers) {
        if (postings.has(peer)) {
          if (matchedPeers) matchedPeers.push(peer);
          if (!weighted.has(peer)) weighted.set(peer, 0.55);
        }
      }
      if (matchedPeers && matchedPeers.length > 0 && !inVocab) {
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
  const effectiveConcepts = needConcepts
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
    if (needConcepts) {
      const cKey = `g:${groupId}`;
      if (!seenConceptKeys.has(cKey)) {
        seenConceptKeys.add(cKey);
        effectiveConcepts.push({ id: cKey, terms: peerList, isBridged: true, groupWeight: gw });
      }
    }
    const bridgeWeight = (isCrossLingual ? 1.0 : 0.62) * gw;
    for (let p = 0; p < peerList.length; p += 1) {
      const peer = peerList[p];
      if ((weighted.get(peer) || 0) < bridgeWeight) {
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

// Per-concept-group max-pooling with precomputed document-level concept-IDF & generic-attribute dampening.
function scoreDocumentConceptsInto(docId, concepts, index, docScores, docSat) {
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
    const gw = concept.groupWeight ?? 1.0;
    let bestTermIdf = 0;
    const terms = concept.terms;
    for (let j = 0; j < terms.length; j += 1) {
      const term = terms[j];
      if (!dTerms.has(term)) continue;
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
function computeProximityBoost(entry, exactQueryLower, normQuery, rawSegments, totalSegChars, checkBody = true) {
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

function findKthLargestScore(touched, count, scores, k, heap) {
  let size = 0;
  for (let i = 0; i < count; i += 1) {
    const s = scores[touched[i]];
    if (size < k) {
      heap[size] = s;
      let cur = size;
      size += 1;
      while (cur > 0) {
        const parent = (cur - 1) >> 1;
        if (heap[parent] <= heap[cur]) break;
        const tmp = heap[parent];
        heap[parent] = heap[cur];
        heap[cur] = tmp;
        cur = parent;
      }
    } else if (s > heap[0]) {
      heap[0] = s;
      let cur = 0;
      while (true) {
        const left = (cur << 1) + 1;
        if (left >= k) break;
        const right = left + 1;
        const smallest = right < k && heap[right] < heap[left] ? right : left;
        if (heap[cur] <= heap[smallest]) break;
        const tmp = heap[cur];
        heap[cur] = heap[smallest];
        heap[smallest] = tmp;
        cur = smallest;
      }
    }
  }
  return heap[0];
}

function buildExcerpt(entry, queryTerms, maxLen = 220) {
  if (entry.compactText === undefined) {
    entry.compactText = entry.leaf.content.replace(/\s+/g, ' ').trim();
    entry.compactLower = entry.compactText.toLowerCase();
  }
  const text = entry.compactText;
  if (text.length <= maxLen) return text;
  const lower = entry.compactLower;
  let bestPos = -1;
  for (let i = 0; i < queryTerms.length; i += 1) {
    const term = queryTerms[i];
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
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const q = String(query ?? '').trim();
  const entries = index.entries;
  if (!q || !entries.length) return [];

  const exactQueryLower = q.toLowerCase();
  const normQuery = normalizePhraseText(q);
  const splitParts = normQuery.split(' ');
  const rawSegments = [];
  let totalSegChars = 0;
  for (let i = 0; i < splitParts.length; i += 1) {
    const seg = splitParts[i];
    if (seg.length >= 2) {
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
    const direct = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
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
      const idx = allIds[i];
      if (stamp[idx] !== gen) {
        stamp[idx] = gen;
        touched[touchedCount] = idx;
        touchedCount += 1;
        scores[idx] = allWeights[i] * qWeight;
        matchedIdfs[idx] = idfContrib;
        matchedPrimaries[idx] = isPrimary;
      } else {
        scores[idx] += allWeights[i] * qWeight;
        matchedIdfs[idx] += idfContrib;
        matchedPrimaries[idx] += isPrimary;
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
      const idx = touched[i];
      if (scores[idx] >= minRaw) {
        candIndices.push(idx);
      }
    }
  } else {
    for (let i = 0; i < touchedCount; i += 1) {
      candIndices.push(touched[i]);
    }
  }
  const candCount = candIndices.length;

  // Apply proximity boost ONLY to surviving candidates
  if (!isCrossLingual && (exactQueryLower.length >= 2 || normQuery.length >= 2 || rawSegments.length > 1)) {
    for (let i = 0; i < candCount; i += 1) {
      const idx = candIndices[i];
      if (matchedPrimaries[idx] > 0) {
        scores[idx] *= computeProximityBoost(
          entries[idx],
          exactQueryLower,
          normQuery,
          rawSegments,
          totalSegChars,
          scores[idx] >= minBodyRaw,
        );
      }
    }
  }

  // Coarse-to-fine document-level evidence fusion (zero-alloc flat doc cache)
  const useDocFusion = index.totalDocs >= 2 && concepts?.length > 0;
  let docSatArr = null;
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
      const idx = candIndices[i];
      const docId = entries[idx].docId;
      if (docStamp[docId] !== dGen) {
        docStamp[docId] = dGen;
        scoreDocumentConceptsInto(docId, concepts, index, docScores, docSat);
      }
      if (isCrossLingual) {
        if (index.hasAsciiDominantDoc && !index.docIsAsciiDominant[docId]) {
          scores[idx] *= 0.25;
        } else {
          scores[idx] = scores[idx] * 0.35 + docScores[docId] * 4.5;
        }
      }
    }
  }

  candIndices.sort(index._cmpCand);

  const topIdx = candIndices[0];
  const topEntry = entries[topIdx];
  const topScore = scores[topIdx];
  const topMatchedIdf = matchedIdfs[topIdx];
  const topPrimaryCount = matchedPrimaries[topIdx];
  const topDocSatisfied = docSatArr ? docSatArr[topEntry.docId] : 0;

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
      if (STRICT_CODE_RE.test(p.orig)) {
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
      const entry = entries[idx];
      if (seenDocs.has(entry.path)) continue;
      if (scores[idx] < topScore * 0.12 && selected.length >= 3) break;
      seenDocs.add(entry.path);
      selected.push(idx);
      selectedIds.add(entry.leaf.section_id);
    }
  }

  if (limit >= 2 && candCount >= 2 && !isCrossLingual && !hasExactHit) {
    const residualStarts = [];
    const residualEnds = [];
    const residualTermScores = [];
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
        const entry = entries[idx];
        if (selectedIds.has(entry.leaf.section_id)) continue;
        let resScore = 0;
        for (let r = 0; r < residualStarts.length; r += 1) {
          if (postingHasEntry(allIds, residualStarts[r], residualEnds[r], idx)) {
            resScore += residualTermScores[r];
          }
        }
        if (resScore <= 0) continue;
        const crossDocBonus = entry.path !== topEntry.path ? 1.25 : 1.05;
        const combined = resScore * crossDocBonus + scores[idx] * 0.15;
        if (combined > bestHopScore) {
          bestHopScore = combined;
          bestHopIdx = idx;
        }
      }
      if (bestHopIdx !== -1) {
        selected.push(bestHopIdx);
        selectedIds.add(entries[bestHopIdx].leaf.section_id);
      }
    }
  }

  const seenPrimary = new Set();
  if (topEntry.leaf.primary_text && topEntry.normPrimaryText.length >= 8) {
    seenPrimary.add(topEntry.normPrimaryText);
  }
  const deferredDups = [];
  for (let i = 1; i < candCount && selected.length < limit; i += 1) {
    const idx = candIndices[i];
    const entry = entries[idx];
    if (selectedIds.has(entry.leaf.section_id)) continue;
    if (scores[idx] < topScore * 0.18 && selected.length >= 3) break;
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
    const entry = entries[idx];
    if (selectedIds.has(entry.leaf.section_id)) continue;
    selected.push(idx);
    selectedIds.add(entry.leaf.section_id);
  }

  const queryTermList = [...weighted.keys()];
  const out = new Array(selected.length);
  for (let i = 0; i < selected.length; i += 1) {
    const idx = selected[i];
    out[i] = formatMatch(entries[idx], scores[idx], queryTermList);
  }
  return out;
}

function formatMatch(entry, score, queryTermList) {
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
