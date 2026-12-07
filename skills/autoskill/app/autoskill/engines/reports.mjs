// Normalize native reports without treating a successful launcher exit as a business assertion.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

function makeAssertion(name, passed, actual = '') {
  return { name, passed, actual, source: 'native' };
}

function unescapeXml(text) {
  return String(text)
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrText.matchAll(re)) {
    attrs[match[1]] = unescapeXml(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function parseXmlTree(xml) {
  const cleaned = xml
    .replace(/^\uFEFF/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) => inner.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^>]*?)?)\s*(\/?)>/g;
  let lastIndex = 0;
  for (const match of cleaned.matchAll(tokenRe)) {
    if (match.index > lastIndex) {
      stack[stack.length - 1].text += unescapeXml(cleaned.slice(lastIndex, match.index));
    }
    lastIndex = match.index + match[0].length;
    const isClose = match[1] === '/';
    const tag = match[2];
    const attrs = parseAttributes(match[3] || '');
    const isSelfClose = match[4] === '/';
    if (isClose) {
      if (stack.length > 1) stack.pop();
    } else {
      const node = { tag, attrs, children: [], text: '' };
      stack[stack.length - 1].children.push(node);
      if (!isSelfClose) stack.push(node);
    }
  }
  return root.children[0] ?? root;
}

function iterByTag(node, tag, out = []) {
  if (!node) return out;
  if (node.tag === tag) out.push(node);
  for (const child of node.children ?? []) {
    iterByTag(child, tag, out);
  }
  return out;
}

function findChild(node, tag) {
  return (node.children ?? []).find((c) => c.tag === tag) ?? null;
}

export function junit(file) {
  const root = parseXmlTree(readFileSync(file, 'utf-8'));
  const cases = [];
  const testcases = iterByTag(root, 'testcase');
  testcases.forEach((test, idx) => {
    const number = idx + 1;
    const failure = findChild(test, 'failure');
    const error = findChild(test, 'error');
    const skipped = findChild(test, 'skipped');
    const result = failure ?? error ?? skipped;
    const status = failure ? 'Fail' : (error || skipped) ? 'Blocked' : 'Pass';
    const reason = !result
      ? ''
      : `${result.attrs.message ?? ''}\n${result.text ?? ''}`.trim();
    const nativeId = `${test.attrs.classname ?? ''}::${test.attrs.name ?? String(number)}`;
    const setupError = Boolean(error && (error.attrs.message ?? '').startsWith('failed on setup with '));
    cases.push({
      target_started: !skipped && !setupError,
      id: nativeId,
      title: test.attrs.name ?? nativeId,
      status,
      reason,
      duration_ms: Math.round(Number(test.attrs.time ?? '0') * 1000),
      assertions: status === 'Blocked' ? [] : [makeAssertion('原生测试结果', status === 'Pass', reason)],
      verdict_scope: 'native_test',
      native_status: status,
    });
  });

  const suites = iterByTag(root, 'testsuite');
  suites.forEach((suite, idx) => {
    const number = idx + 1;
    const describedErrors = (suite.children ?? []).filter((c) => c.tag === 'testcase' && findChild(c, 'error')).length;
    if (Number.parseInt(suite.attrs.errors ?? '0', 10) > describedErrors) {
      const sysErr = findChild(suite, 'system-err');
      cases.push({
        target_started: false,
        id: `suite-error-${number}`,
        title: suite.attrs.name ?? '原生测试组',
        status: 'Blocked',
        reason: sysErr?.text || '原生报告记录了未归属测试用例的执行错误',
        assertions: [],
        duration_ms: 0,
      });
    }
  });
  return cases;
}

function partialUnittest(journal, reason) {
  const records = [];
  let active = null;
  if (!existsSync(journal)) return records;
  const raw = readFileSync(journal, 'utf-8');
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      break;
    }
    if (entry.event === 'start') {
      active = entry;
    } else if (entry.event === 'stop') {
      active = null;
    } else if (entry.event === 'result') {
      records.push(entry.row);
      if (active && entry.row.id === active.id) active = null;
    }
  }
  if (active) {
    records.push({
      id: active.id,
      title: active.title,
      status: 'Blocked',
      reason: reason || '测试执行中断',
      target_started: true,
      duration_ms: 0,
    });
  }
  return records;
}

export function unittestReport(file, reason = '') {
  const strFile = String(file);
  const jsonlFile = strFile.replace(/\.[^.]+$/, '.jsonl');
  const records = existsSync(strFile)
    ? JSON.parse(readFileSync(strFile, 'utf-8')).cases
    : partialUnittest(jsonlFile, reason);
  return records.map((item) => ({
    ...item,
    assertions: item.status === 'Blocked'
      ? []
      : [makeAssertion('原生 unittest 测试结果', item.status === 'Pass', item.reason ?? '')],
    verdict_scope: 'native_test',
  }));
}

export function newman(file) {
  const data = JSON.parse(readFileSync(file, 'utf-8'));
  const cases = [];
  const nativeResult = data.run ?? data.result ?? {};
  const executions = nativeResult.executions ?? [];
  executions.forEach((execution, idx) => {
    const index = idx + 1;
    const item = execution.item ?? {};
    const assertions = (execution.assertions ?? [])
      .filter((check) => !check.skipped)
      .map((check) => makeAssertion(
        check.assertion ?? '断言',
        !check.error,
        check.error?.message ?? '',
      ));
    const response = execution.response ?? {};
    let error = execution.requestError ?? response.error ?? execution.scriptErrors;
    const failed = assertions.filter((c) => !c.passed);
    const started = Boolean(Object.keys(response).length || execution.requestError || assertions.length);
    if (!started && !error) error = '原生请求缺少执行回执';
    const status = failed.length ? 'Fail' : error ? 'Blocked' : 'Pass';
    cases.push({
      id: `${item.id ?? index}:${execution.cursor?.iteration ?? 0}`,
      title: item.name ?? String(index),
      status,
      target_started: started,
      execution_only_pass: status === 'Pass' && Boolean(Object.keys(response).length) && !assertions.length,
      reason: error ? String(error) : failed.map((c) => c.actual).join('；'),
      duration_ms: response.responseTime ?? 0,
      assertions,
      verdict_scope: assertions.length ? 'native_assertions' : 'execution',
    });
  });

  const failures = nativeResult.failures ?? [];
  failures.forEach((failure, idx) => {
    const index = idx + 1;
    const error = failure.error ?? {};
    if (error.name === 'AssertionError' && cases.some((item) => item.status === 'Fail')) return;
    const isAssertion = error.name === 'AssertionError';
    const reason = error.message ?? String(error);
    cases.push({
      id: `native-failure-${index}`,
      title: error.test ?? failure.at ?? '原生执行错误',
      status: isAssertion ? 'Fail' : 'Blocked',
      target_started: Boolean(isAssertion || failure.at === 'request'),
      reason,
      duration_ms: 0,
      assertions: isAssertion ? [makeAssertion('原生断言', false, reason)] : [],
      verdict_scope: isAssertion ? 'native_assertions' : 'execution',
    });
  });
  return cases;
}

function collectEvidenceFiles(evidenceDir) {
  const results = [];
  if (!existsSync(evidenceDir)) return results;
  function walk(dir) {
    const entries = readdirSync(dir).sort();
    for (const name of entries) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(evidenceDir, full).replaceAll('\\', '/');
        const parts = rel.split('/');
        if (!parts.includes('input') && name !== 'process-spec.json') {
          results.push(rel);
        }
      }
    }
  }
  walk(evidenceDir);
  return results;
}

export function summarize(cases, raw, evidence) {
  const failures = cases.some((item) => item.status === 'Fail');
  const blocked = cases.some((item) => item.status === 'Blocked');
  const assertions = cases.flatMap((item) => item.assertions ?? []);
  const state = raw.state ?? 'blocked';
  let reason = raw.reason ?? '';
  let status;
  if (state === 'cancelled') {
    status = 'Cancelled';
  } else if (failures) {
    status = 'Fail';
  } else if (state !== 'completed' || blocked || !cases.length || raw.exit_code !== 0) {
    status = 'Blocked';
    reason = reason || (!cases.length
      ? '原生报告没有可核查的测试结果'
      : '原生运行未完整完成，请查看日志和逐用例结果');
  } else {
    status = 'Pass';
  }
  const businessCases = cases.filter((item) => !['performance', 'execution'].includes(item.verdict_scope));
  const businessAssertions = businessCases.flatMap((item) => item.assertions ?? []);
  const businessFailed = businessAssertions.some((check) => !check.passed);
  const verified = status === 'Pass'
    && Boolean(businessAssertions.length)
    && cases.every((item) => Boolean(item.assertions?.length))
    && !businessFailed;
  return {
    status,
    reason,
    cases,
    metrics: {},
    process: raw,
    execution_status: state,
    business_status: businessFailed ? 'Fail' : verified ? 'Pass' : 'Unverified',
    verification: verified ? 'verified' : businessFailed ? 'failed' : 'unverified',
    verdict_scope: businessAssertions.length ? 'native_assertions' : assertions.length ? 'performance' : 'execution',
    evidence: collectEvidenceFiles(String(evidence)),
  };
}

export const unittest_report = unittestReport;
