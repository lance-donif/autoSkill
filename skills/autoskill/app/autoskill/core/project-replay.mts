// Run the standalone JSON project adapter and retain its original evidence.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { request as undiciRequest } from 'undici';
import { isRecord, stableJson } from '../files.mts';
import { configureHttpEnvironment } from '../paths.mts';
import {
  archiveChannel, caseFingerprint, now, pointer, read, requestUrl, requireValid, resolved, validateWithSchema, write,
} from './store.mts';

export interface ApiAssertionCheck {
  name: string;
  passed: boolean;
}

export interface ApiReplayResult {
  case_id: string;
  case_revision: number;
  case_content_sha256: string;
  run_id: string;
  started_at: string;
  status: 'Pass' | 'Fail' | 'Blocked';
  actual: string;
  assertions: ApiAssertionCheck[];
  evidence: string[];
  reason: string;
}

interface ApiCaseAssertions {
  status: number;
  header_contains?: Record<string, unknown>;
  body_contains?: unknown[];
  max_ms?: number;
  json_equals?: Record<string, unknown>;
  schema?: unknown;
}

interface ApiExtraAssertions {
  required_paths?: string[];
  no_nested_paths?: boolean;
}

interface ApiReplayCase {
  id: string;
  revision: number;
  lifecycle: string;
  api_source?: string;
  risk: string;
  method: string;
  path: string;
  params?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  json?: unknown;
  assertions: ApiCaseAssertions;
  extensions?: {
    extra_assertions?: ApiExtraAssertions;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ApiReplayConfig {
  mode?: string;
  execution_authorized?: boolean;
  approvals?: string[];
  timeout_seconds?: number;
  base_url: string;
  [key: string]: unknown;
}

interface ReplayHttpResponse {
  statusCode: number;
  headers?: Record<string, string | string[] | undefined>;
  text: string;
}

type NetworkError = Error & { isNetwork?: boolean };

function apiBasicChecks(
  assertions: ApiCaseAssertions,
  response: ReplayHttpResponse,
  elapsedMs: number,
): ApiAssertionCheck[] {
  const checks: ApiAssertionCheck[] = [
    { name: 'HTTP 状态码', passed: response.statusCode === assertions.status },
  ];
  for (const [name, wanted] of Object.entries(assertions.header_contains ?? {})) {
    const actualHeader = String(response.headers?.[name.toLowerCase()] ?? '');
    checks.push({
      name: `响应头包含预期值 ${name}`,
      passed: actualHeader.toLowerCase().includes(String(resolved(wanted)).toLowerCase()),
    });
  }
  (assertions.body_contains ?? []).forEach((wanted, index) => {
    checks.push({
      name: `响应内容包含预期文本 ${index + 1}`,
      passed: response.text.includes(String(resolved(wanted))),
    });
  });
  if (Object.hasOwn(assertions, 'max_ms') && typeof assertions.max_ms === 'number') {
    checks.push({
      name: '响应时间不超过预期毫秒数',
      passed: elapsedMs <= assertions.max_ms,
    });
  }
  return checks;
}

function apiResponseChecks(
  c: ApiReplayCase,
  response: ReplayHttpResponse,
  elapsedMs: number,
): [ApiAssertionCheck[], string | null] {
  const checks = apiBasicChecks(c.assertions, response, elapsedMs);
  const a = c.assertions;
  const extras = c.extensions?.extra_assertions ?? {};
  let blockedReason: string | null = null;
  if ((a.json_equals && Object.keys(a.json_equals).length) || Object.hasOwn(a, 'schema') || Object.keys(extras).length) {
    let body: unknown;
    try {
      body = JSON.parse(response.text);
    } catch {
      checks.push({ name: '响应是有效 JSON', passed: false });
      return [checks, blockedReason];
    }
    for (const [ptr, want] of Object.entries(a.json_equals ?? {})) {
      let passed = false;
      try {
        const got = pointer(body, ptr);
        passed = stableJson(got) === stableJson(resolved(want));
      } catch {
        passed = false;
      }
      checks.push({ name: `JSON 字段断言 ${ptr}`, passed });
    }
    if (Object.hasOwn(a, 'schema')) {
      checks.push({
        name: 'JSON Schema',
        passed: validateWithSchema(a.schema as string | boolean | Record<string, unknown>, body).length === 0,
      });
    }
    if (Object.keys(extras).length) {
      const bodyRecord = isRecord(body) ? (body as Record<string, unknown>) : null;
      const paths = bodyRecord && Array.isArray(bodyRecord.tree)
        ? new Set(bodyRecord.tree.filter((item): item is Record<string, unknown> => isRecord(item)).map((item) => item.path))
        : new Set<unknown>();
      for (const wanted of extras.required_paths ?? []) {
        if (!paths.has(wanted) && bodyRecord?.truncated === true) {
          blockedReason = '目录响应截断，不能确认完整路径';
        }
        checks.push({ name: `目录包含 ${wanted}`, passed: paths.has(wanted) });
      }
      if (extras.no_nested_paths) {
        checks.push({
          name: '非递归目录没有嵌套路径',
          passed: !Array.from(paths).some((x) => typeof x === 'string' && x.includes('/')),
        });
      }
    }
  }
  return [checks, blockedReason];
}

export async function runApi(projectDir: string | URL): Promise<ApiReplayResult[]> {
  configureHttpEnvironment();
  const p = String(projectDir);
  requireValid(p, { checkResults: false });
  const cfg = read(join(p, 'qa-config.json')) as ApiReplayConfig;
  const runId = `RUN-${randomUUID().replaceAll('-', '')}`;
  archiveChannel(p, 'api');
  const results: ApiReplayResult[] = [];
  write(join(p, 'execution/api-results.json'), []);
  const timeoutMs = Number(cfg.timeout_seconds ?? 20) * 1000;

  for (const c of read(join(p, 'testcases/api-cases.json')) as ApiReplayCase[]) {
    if (c.lifecycle !== 'active') continue;
    const r: ApiReplayResult = {
      case_id: c.id,
      case_revision: c.revision,
      case_content_sha256: caseFingerprint(c),
      run_id: runId,
      started_at: now(),
      status: 'Blocked',
      actual: '',
      assertions: [],
      evidence: [],
      reason: '',
    };
    try {
      if (!['review', 'auto'].includes(cfg.mode ?? '') || cfg.execution_authorized !== true) {
        throw new Error('未获得执行授权');
      }
      if (c.api_source === 'inferred') throw new Error('推导接口尚未确认');
      let risk = c.risk;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(c.method) && risk === 'read') risk = 'write';
      if (risk !== 'read' && !(cfg.approvals ?? []).includes(risk)) {
        throw new Error(`缺少专门风险授权: ${risk}`);
      }
      const targetUrl = new URL(requestUrl(cfg, c));
      if (c.params) {
        const resolvedParams = resolved(c.params) as Record<string, unknown>;
        for (const [k, v] of Object.entries(resolvedParams)) {
          targetUrl.searchParams.append(k, String(v));
        }
      }
      const headers: Record<string, string> = c.headers
        ? { ...(resolved(c.headers) as Record<string, string>) }
        : {};
      let body: string | undefined;
      if (Object.hasOwn(c, 'json')) {
        body = JSON.stringify(resolved(c.json));
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
      const started = performance.now();
      let res: Awaited<ReturnType<typeof undiciRequest>>;
      let text: string;
      try {
        const requestOptions = {
          method: c.method,
          headers,
          body,
          maxRedirections: 0,
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        } as unknown as Parameters<typeof undiciRequest>[1];
        res = await undiciRequest(targetUrl, requestOptions);
        text = await res.body.text();
      } catch (err) {
        const errName = err instanceof Error ? err.name : 'Error';
        const wrapped: NetworkError = new Error(`网络执行受阻: ${errName}`);
        wrapped.isNetwork = true;
        throw wrapped;
      }
      const elapsedMs = performance.now() - started;
      const elapsedSec = elapsedMs / 1000;
      const [checks, blockedReason] = apiResponseChecks(c, { statusCode: res.statusCode, headers: res.headers, text }, elapsedMs);
      if (blockedReason) throw new Error(blockedReason);
      const passed = checks.every((x) => x.passed);
      r.status = passed ? 'Pass' : 'Fail';
      r.actual = `HTTP ${res.statusCode}; ${elapsedSec.toFixed(3)}s; 响应正文未持久化`;
      r.assertions = checks;
      r.reason = passed ? '' : '实际响应不符合预期断言';
      const rel = `execution/logs/${runId}-${randomUUID().replaceAll('-', '').slice(0, 12)}.json`;
      write(join(p, rel), {
        case_id: c.id,
        case_revision: c.revision,
        case_content_sha256: caseFingerprint(c),
        run_id: runId,
        http_status: res.statusCode,
        elapsed_seconds: elapsedSec,
        assertions: checks,
        timestamp: now(),
      });
      r.evidence = [rel];
    } catch (error) {
      r.status = 'Blocked';
      r.actual = '';
      r.reason = error instanceof Error
        ? (error.message || `执行器错误: ${error.name || 'Error'}`)
        : String(error);
      r.assertions = [];
      r.evidence = [];
    }
    results.push(r);
    write(join(p, 'execution/api-results.json'), results);
  }
  write(join(p, 'execution/api-results.json'), results);
  requireValid(p);
  return results;
}
