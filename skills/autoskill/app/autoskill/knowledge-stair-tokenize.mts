// Bilingual tokenizer, stemming, concept synonym graph, and posting helpers for STAIR.
import { textOrEmpty } from './core/text.mts';
import { createHash } from 'node:crypto';

export const INDEXABLE_EXTENSIONS: Set<string> = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.xml',
  '.html',
]);

export const STOPWORDS: ReadonlySet<string> = new Set([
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

const NO_SINGULARIZE: ReadonlySet<string> = new Set([
  'status', 'class', 'pass', 'less', 'ness', 'alias', 'basis', 'axis',
  'redis', 'cors', 'https', 'tls', 'aes', 'sms', 'wms', 'fts', 'qps',
  'bus', 'gas', 'plus', 'lens', 'bias', 'news', 'series', 'species',
  'process', 'access', 'address', 'success', 'progress', 'express',
  'business', 'analysis', 'diagnosis', 'this', 'does', 'was', 'has',
]);

// Boilerplate SQL DDL, JSON Schema, and tabular metadata tokens pruned from schema entity leaves.
export const SCHEMA_NOISE_TOKENS: ReadonlySet<string> = new Set([
  'type', 'nullable', 'primary', 'primary_key', 'foreign_key', 'unique', 'default', 'autoincrement',
  'varchar', 'nvarchar', 'char', 'text', 'int', 'integer', 'bigint', 'smallint', 'tinyint',
  'decimal', 'numeric', 'float', 'double', 'real', 'boolean', 'bool', 'date', 'datetime',
  'timestamp', 'json', 'jsonb', 'blob', 'clob', 'uuid', 'enum', 'null', 'true', 'false',
  'csv', 'tsv', 'xlsx', 'parquet', 'sql', 'ddl', 'worksheet', 'columns', 'rows', 'files', 'tables',
  'format', 'source', 'schema', 'properties', 'required', 'additionalproperties', 'items',
  'string', 'number', 'object', 'array', 'nullcells', 'nullsemantics', 'originalddlavailable',
]);

export const JSON_FOLD_NOISE_TOKENS: ReadonlySet<string> = new Set(['null', 'true', 'false']);

// Domain-agnostic primary text field names prioritized in structured JSON records.
export const PRIMARY_RECORD_KEYS: readonly string[] = [
  'title', 'name', 'question', 'summary', 'description', 'subject', 'heading', 'prompt', 'label',
];

// Generic cross-domain attribute anchors receive dampened concept weight so they break ties
// without overriding primary domain entity concepts.
const GENERIC_ATTRIBUTE_ANCHORS: ReadonlySet<string> = new Set(['city', 'rating', 'stat', 'account']);

// General software, QA, API, business, finance, commerce, mobility, sports, and enterprise bilingual concept graph.
const CONCEPT_GROUPS: ReadonlyArray<readonly string[]> = [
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

export const MAX_JSON_LEAF_CHARS = 2200;
export const MAX_PARSE_DEPTH = 32;
export const MAX_FOLDED_RECORD_CHARS = 2600;
export const BM25_K1 = 1.4;
export const BM25_K1_PLUS_1 = BM25_K1 + 1;

// Bit-pack 4 field term frequencies into a 30-bit V8 SMI (zero HeapNumber allocations):
// body: bits 0..11 (max 4095), title: bits 12..17 (max 63), anc: bits 18..23 (max 63), path: bits 24..29 (max 63).
export const TF_TITLE_MUL = 1 << 12;
export const TF_ANC_MUL = 1 << 18;
export const TF_PATH_MUL = 1 << 24;

export interface CjkPhraseEntry {
  phrase: string;
  groupId: number;
  peers: Set<string>;
}

export interface TokenizeCounters {
  cjkTokenCount: number;
  asciiTokenCount: number;
  totalPostings: number;
}

export interface TokenizeOptions {
  includeUnigrams?: boolean;
}

function isAllLowerAlpha(tok: string): boolean {
  for (let i = 0; i < tok.length; i += 1) {
    const c = tok.charCodeAt(i);
    if (c < 97 || c > 122) return false;
  }
  return true;
}

export function stemEnglishToken(tok: string, knownAlpha = false): string {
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
export const SYNONYM_MAP: Map<string, Set<string>> = new Map();
export const CJK_PHRASES_BY_FIRST: Map<string, CjkPhraseEntry[]> = new Map();
export const CONCEPT_GROUP_WEIGHT: number[] = [];

for (let groupId = 0; groupId < CONCEPT_GROUPS.length; groupId += 1) {
  const group = CONCEPT_GROUPS[groupId] ?? [];
  const expandedPeers = new Set<string>();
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
    const existing = SYNONYM_MAP.get(key) ?? new Set<string>();
    for (const peer of expandedPeers) {
      if (peer !== key) existing.add(peer);
    }
    SYNONYM_MAP.set(key, existing);

    const stem = stemEnglishToken(key);
    if (stem !== key) {
      const stemExisting = SYNONYM_MAP.get(stem) ?? new Set<string>();
      for (const peer of expandedPeers) {
        if (peer !== stem) stemExisting.add(peer);
      }
      SYNONYM_MAP.set(stem, stemExisting);
    }

    if (/^[\u3400-\u4dbf\u4e00-\u9fff]{2,}$/.test(term)) {
      const first = term[0];
      if (first !== undefined) {
        const list = CJK_PHRASES_BY_FIRST.get(first) ?? [];
        list.push({ phrase: term, groupId, peers: expandedPeers });
        CJK_PHRASES_BY_FIRST.set(first, list);
      }
    }
  }
}

for (const list of CJK_PHRASES_BY_FIRST.values()) {
  list.sort((a, b) => b.phrase.length - a.phrase.length);
}

export function stableHash(value: string): string {
  return createHash('sha1').update(String(value), 'utf8').digest('hex').slice(0, 12);
}

export function makeSectionId(filePath: string, index: number, tocPath: string): string {
  return `sec_${index}_${stableHash(`${filePath}::${tocPath}`)}`;
}

export function cleanHeading(text: unknown): string {
  return textOrEmpty(text)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const PHRASE_NORM_RE = /[\s,，。；;？?！!：:（）()【】[\]{}"'“”‘’、]+/g;

export function normalizePhraseText(text: unknown): string {
  return textOrEmpty(text)
    .toLowerCase()
    .replace(PHRASE_NORM_RE, ' ')
    .trim();
}

export function isCjkChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3400 && code <= 0x4dbf);
}

const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_./:-]*[A-Za-z0-9]|[A-Za-z0-9]+/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const SIMPLE_LOWER_RE = /^[a-z0-9]+$/;
const HEX_DIGEST_RE = /^[0-9a-f]+$/;
export const HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function isAsciiSep(c: number): boolean {
  return c === 95 || c === 46 || c === 47 || c === 58 || c === 45; // _ . / : -
}

export function isCjkCode(c: number): boolean {
  return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf);
}

export function isAsciiVocabTerm(term: string): boolean {
  if (term.length < 5) return false;
  for (let i = 0; i < term.length; i += 1) {
    const c = term.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45)) return false;
  }
  return true;
}

function splitCompoundSubparts(whole: string, noiseSet: ReadonlySet<string> | null): string[] {
  const end = whole.length;
  const parts: string[] = [];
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
  return parts;
}

function emitCompoundSubpartsToArray(
  whole: string,
  lower: string,
  tokens: string[],
  noiseSet: ReadonlySet<string> | null = null,
): void {
  const parts = splitCompoundSubparts(whole, noiseSet);
  if (parts.length > 1) {
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const p = parts[pIdx];
      if (p === undefined) continue;
      if (p !== lower) tokens.push(p);
      const stem = stemEnglishToken(p);
      if (stem !== p && stem !== lower && !STOPWORDS.has(stem)) {
        tokens.push(stem);
      }
    }
  }
}

export function addTermToPostings(
  rawPostings: Map<string, number[]>,
  term: string,
  entryIdx: number,
  fieldMul: number,
  dTerms: Set<string> | null,
  asciiVocab: Set<string>,
  counters: TokenizeCounters,
): void {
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
      list[lastIdxPos + 1] = (list[lastIdxPos + 1] ?? 0) + fieldMul;
    } else {
      list.push(entryIdx, fieldMul);
      counters.totalPostings += 1;
      if (isCjkCode(term.charCodeAt(0))) counters.cjkTokenCount += 1;
      else {
        counters.asciiTokenCount += 1;
      }
      if (dTerms) dTerms.add(term);
    }
  }
}

function emitCompoundSubpartsDirect(
  whole: string,
  lower: string,
  rawPostings: Map<string, number[]>,
  entryIdx: number,
  fieldMul: number,
  dTerms: Set<string> | null,
  asciiVocab: Set<string>,
  counters: TokenizeCounters,
  noiseSet: ReadonlySet<string> | null = null,
): number {
  const parts = splitCompoundSubparts(whole, noiseSet);
  let added = 0;
  if (parts.length > 1) {
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const p = parts[pIdx];
      if (p === undefined) continue;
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
export function tokenizeText(text: unknown, { includeUnigrams = true }: TokenizeOptions = {}): string[] {
  const raw = typeof text === 'string' ? text : textOrEmpty(text);
  if (!raw) return [];
  const tokens: string[] = [];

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
        if (ch !== undefined && !STOPWORDS.has(ch)) tokens.push(ch);
      }
    }
    m = CJK_RUN_RE.exec(raw);
  }

  return tokens;
}

export function buildTermFreq(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok !== undefined) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
  }
  return tf;
}

export function tokenizeDirectlyIntoPostings(
  text: unknown,
  includeUnigrams: boolean,
  rawPostings: Map<string, number[]>,
  entryIdx: number,
  fieldMul: number,
  dTerms: Set<string> | null,
  asciiVocab: Set<string>,
  counters: TokenizeCounters,
  noiseSet: ReadonlySet<string> | null = null,
): number {
  const raw = typeof text === 'string' ? text : textOrEmpty(text);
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
        if (ch !== undefined && !STOPWORDS.has(ch)) {
          addTermToPostings(rawPostings, ch, entryIdx, fieldMul, dTerms, asciiVocab, counters);
          count += 1;
        }
      }
    }
    m = CJK_RUN_RE.exec(raw);
  }

  return count;
}

export function postingHasEntry(allIds: Int32Array, start: number, end: number, targetIdx: number): boolean {
  let lo = start;
  let hi = end - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = allIds[mid] ?? -1;
    if (v === targetIdx) return true;
    if (v < targetIdx) lo = mid + 1;
    else {
      hi = mid - 1;
    }
  }
  return false;
}

// Fast bounded Levenshtein distance <= 1 check for ASCII typo tolerance.
export function isWithinEditOne(a: string, b: string): boolean {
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

export function isCjk(ch: string): boolean {
  return isCjkChar(ch);
}
