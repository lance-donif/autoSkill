import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_BROWSER_COMMANDS,
  COVERAGE_GET_ROUTES,
  COVERAGE_POST_ROUTES,
  MODEL_TASK_OPERATIONS,
  READ_RESOURCES,
  TASK_OPERATIONS,
} from '../../plugin/host-operations.mts';
import { browserMode, chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import { INDEXABLE_EXTENSIONS } from '../../skills/autoskill/app/autoskill/knowledge-stair.mts';
import { ASSERTIONS, CONTRACT_ASSERTIONS } from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import { PHASES } from '../../skills/autoskill/app/autoskill/testing/lifecycle.mts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const readText = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel: string): boolean => fs.existsSync(path.join(ROOT, rel));

const ALL_SKILL_DOCS = [
  'skills/autoskill/SKILL.md',
  'skills/autoskill/references/browser-recording.md',
  'skills/autoskill/references/commands.md',
  'skills/autoskill/references/diagnosis-knowledge.md',
  'skills/autoskill/references/environments-and-accounts.md',
  'skills/autoskill/references/flow.md',
  'skills/autoskill/references/replay-and-assets.md',
  'skills/autoskill/references/state-contract.md',
  'skills/autoskill/references/troubleshooting.md',
  'skills/autoskill/references/test-cases/SKILL.md',
  'skills/autoskill/references/test-cases/ADAPTATION.md',
  'skills/autoskill/references/test-cases/references/workbook-rules.md',
  'skills/autoskill/references/test-cases/references/writing-rules.md',
];

interface CliOptionEntry {
  name: string;
  options?: Array<[string[], ...unknown[]]>;
}
const cliOptions = JSON.parse(readText('skills/autoskill/app/autoskill/cli-options.json')) as CliOptionEntry[];
const cliCommandMap = new Map<string, Set<string>>(
  cliOptions.map((entry) => {
    const flags = new Set<string>();
    for (const [names] of entry.options || []) {
      for (const n of names) {
        if (n.startsWith('-')) flags.add(n);
      }
    }
    return [entry.name, flags];
  }),
);

function mustMatch(line: string | undefined, re: RegExp, groupIdx: number, label: string): string {
  assert.ok(line !== undefined, `Missing expected doc line: ${label}`);
  const match = line.match(re);
  const value = match?.[groupIdx];
  assert.ok(value !== undefined, `Pattern ${re} did not match in ${label}`);
  return value;
}

function collectCodeText(relDir: string, exts = /\.(mts|mjs|js|ts|sh|cmd)$/): string {
  const chunks: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.test(entry.name)) chunks.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(ROOT, relDir));
  return chunks.join('\n');
}

void describe('Blind Skills-vs-Code Parity Audit', () => {
  void it('all SKILL.md and reference docs exist and have no broken relative markdown links', () => {
    const broken: string[] = [];
    for (const rel of ALL_SKILL_DOCS) {
      assert.equal(exists(rel), true, `Missing skill doc: ${rel}`);
      const lines = readText(rel).split('\n');
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
          const target = m[1];
          if (!target || /^https?:\/\//.test(target) || target.startsWith('#')) continue;
          const targetPath = target.split('#')[0] ?? '';
          const resolved = path.resolve(path.dirname(path.join(ROOT, rel)), targetPath);
          if (!fs.existsSync(resolved)) broken.push(`${rel}:${idx + 1} -> ${target}`);
        }
      });
    }
    assert.deepEqual(broken, [], `Broken relative links:\n${broken.join('\n')}`);
  });

  void it('launcher scripts and test-cases validator script exist with documented flags', () => {
    assert.equal(exists('skills/autoskill/autoskill'), true);
    assert.equal(exists('skills/autoskill/autoskill.cmd'), true);
    const validator = 'skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs';
    assert.equal(exists(validator), true);
    const src = readText(validator);
    assert.match(src, /'expected-items'/);
    assert.match(src, /'expected-cases'/);
  });

  void it('all AUTOSKILL_* environment variables mentioned in skills exist in code', () => {
    const code = `${collectCodeText('skills/autoskill/app/autoskill')}\n${collectCodeText('plugin')}`;
    const codeEnvVars = new Set([...code.matchAll(/\bAUTOSKILL_[A-Z0-9_]+\b/g)].map((m) => m[0]));
    const missing: string[] = [];
    for (const rel of ALL_SKILL_DOCS) {
      readText(rel)
        .split('\n')
        .forEach((line, idx) => {
          for (const m of line.matchAll(/\bAUTOSKILL_[A-Z0-9_]+\b/g)) {
            if (!codeEnvVars.has(m[0])) missing.push(`${rel}:${idx + 1}: ${m[0]}`);
          }
        });
    }
    assert.deepEqual(missing, [], `Env vars missing from code:\n${missing.join('\n')}`);
  });

  void it('DSH tool read resources, task operations, and browser commands match host-operations.mjs', () => {
    const lines = readText('skills/autoskill/references/environments-and-accounts.md').split('\n');
    const docReadResources = mustMatch(lines[76], /`[^`]+`.*?`([^`]+)`/, 1, 'environments-and-accounts.md:77').split('|');
    const docTaskOps = mustMatch(lines[77], /`[^`]+`.*?`([^`]+)`/, 1, 'environments-and-accounts.md:78').split('|');
    const docBrowserCmds = [
      ...mustMatch(lines[78], /`([^`]+)`/, 1, 'environments-and-accounts.md:79').split('|'),
      ...mustMatch(lines[79], /`([^`]+)`/, 1, 'environments-and-accounts.md:80').split('|'),
    ];

    assert.deepEqual(new Set(docReadResources), new Set(READ_RESOURCES));
    assert.deepEqual(new Set(docTaskOps), new Set(MODEL_TASK_OPERATIONS));
    assert.deepEqual(new Set(docBrowserCmds), new Set(ALLOWED_BROWSER_COMMANDS));
    assert.equal(TASK_OPERATIONS.includes('plan.write'), true);
    assert.equal(TASK_OPERATIONS.includes('plan.append'), true);
    assert.equal(MODEL_TASK_OPERATIONS.includes('plan.write'), false);
    assert.equal(MODEL_TASK_OPERATIONS.includes('plan.append'), false);
  });

  void it('plugin/host-tools.mts declares autoskill_read, autoskill_task, autoskill_browser and SKILL.md payload keys', () => {
    const src = readText('plugin/host-tools.mts');
    for (const tool of ['autoskill_read', 'autoskill_task', 'autoskill_browser']) {
      assert.match(src, new RegExp(`name:\\s*'${tool}'`));
    }
    const expectedQueryKeys = ['request_id', 'run_id', 'report_id', 'task_id', 'q', 'toc', 'file', 'section_id', 'heading', 'cursor'];
    for (const key of expectedQueryKeys) {
      assert.match(src, new RegExp(`\\b${key}:\\s*\\{`), `Missing autoskill_read query key: ${key}`);
    }
    const expectedPayloadKeys = [
      'environment_id',
      'account_id',
      'inputs',
      'force_login',
      'case_ids',
      'as_login',
      'no_login',
      'bug',
      'item',
      'reason',
      'freeze',
      'feature_ids',
      'priority',
      'cursor',
      'visible_controls',
      'urls',
      'out_of_scope',
    ];
    for (const key of expectedPayloadKeys) {
      assert.match(src, new RegExp(`\\b${key}:\\s*\\{`), `Missing autoskill_task payload key: ${key}`);
    }
  });

  void it('HTTP API routes cited in skills and host-operations.mts exist in server/*.mts', () => {
    const serverDir = path.join(ROOT, 'skills/autoskill/app/autoskill/server');
    const serverCode = fs
      .readdirSync(serverDir)
      .filter((f) => f.endsWith('.mts') || f.endsWith('.mjs'))
      .map((f) => fs.readFileSync(path.join(serverDir, f), 'utf8'))
      .join('\n');

    const skillRoutes: Array<[string, string]> = [
      ['put', '/api/platforms/{platform_id}'],
      ['put', '/api/platform-accounts/{account_id}'],
      ['get', '/api/platform-accounts'],
      ['delete', '/api/platform-accounts/{account_id}'],
    ];
    for (const [method, route] of skillRoutes) {
      const re = new RegExp(`app\\.${method}\\(\\s*'${route.replaceAll('{', '\\{').replaceAll('}', '\\}')}'`);
      assert.match(serverCode, re, `Missing HTTP route: ${method.toUpperCase()} ${route}`);
    }

    for (const suffix of Object.values(COVERAGE_GET_ROUTES)) {
      assert.ok(serverCode.includes(`/api/projects/{project_id}${suffix}`), `Missing GET route suffix: ${suffix}`);
    }
    for (const suffix of Object.values(COVERAGE_POST_ROUTES)) {
      assert.ok(serverCode.includes(`/api/projects/{project_id}${suffix}`), `Missing POST route suffix: ${suffix}`);
    }
  });

  void it('environments-and-accounts.md section 5 CLI subcommands exist in cli-options.json', () => {
    const expectedCommands = [
      'project create',
      'project list',
      'project show',
      'project update',
      'context',
      'cases',
      'case submit',
      'delete case',
      'delete run',
      'plan write',
      'plan append',
      'plan show',
      'plan coverage',
      'plan retest',
      'plan link',
      'plan mark',
      'plan sync',
      'login',
      'record start',
      'record stop',
      'record status',
      'record undo',
      'record cancel',
      'qa start',
      'qa find',
      'qa probe',
      'qa act',
      'qa batch',
      'qa verify',
      'qa finish',
      'browser',
      'captcha',
      'check',
      'run',
      'run-status',
      'failure-context',
      'report',
      'task-report',
      'schedule list',
      'schedule show',
      'schedule create',
      'schedule update',
      'schedule run',
      'schedule pause',
      'schedule resume',
      'schedule delete',
      'export postman',
      'export scripts',
      'pack',
      'import',
      'sync scan',
      'sync status',
      'sync export',
      'sync import',
      'data status',
      'data import',
      'data export',
      'secret set',
      'secret list',
      'secret delete',
      'dashboard',
      'doctor',
      'verify',
      'logs',
      'settings',
      'demo',
      'knowledge list',
      'knowledge toc',
      'knowledge search',
      'knowledge read',
      'knowledge write',
    ];
    const missing = expectedCommands.filter((cmd) => !cliCommandMap.has(cmd));
    assert.deepEqual(missing, [], `Missing CLI commands in cli-options.json: ${missing.join(', ')}`);
  });

  void it('assertion kinds in browser-recording.md and flow.md match replay/ir.mjs', () => {
    const brLines = readText('skills/autoskill/references/browser-recording.md').split('\n');
    const cliChecks = mustMatch(brLines[13], /`[^`]+`.*?`([^`]+)`/, 1, 'browser-recording.md:14').split('|');
    const contractChecks = mustMatch(brLines[14], /`([^`]+)`/, 1, 'browser-recording.md:15').split('|');
    const flowLines = readText('skills/autoskill/references/flow.md').split('\n');
    const replyChecks = mustMatch(flowLines[33], /`([^`]+)`/, 1, 'flow.md:34').split('|');

    for (const k of [...cliChecks, ...replyChecks]) {
      assert.equal(Object.hasOwn(ASSERTIONS, k), true, `Assertion missing in ir.mjs ASSERTIONS: ${k}`);
    }
    for (const k of contractChecks) {
      assert.equal(Object.hasOwn(CONTRACT_ASSERTIONS, k), true, `Assertion missing in ir.mjs CONTRACT_ASSERTIONS: ${k}`);
    }
  });

  void it('STAIR knowledge formats, lifecycle phases, parallel bounds, and AI wait defaults match code', () => {
    const expectedExts = ['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.xml', '.html'];
    assert.deepEqual(new Set(expectedExts), new Set(INDEXABLE_EXTENSIONS));

    const expectedPhases = [
      'INITIALIZED',
      'DISCOVERING',
      'DESIGNING',
      'REVIEWING',
      'READY',
      'EXECUTING',
      'VERIFYING',
      'AUDITING',
      'COMPLETED',
    ];
    for (const p of expectedPhases) {
      assert.equal(Object.hasOwn(PHASES, p), true, `Phase missing in lifecycle.mjs: ${p}`);
    }

    const aiTurnSrc = readText('skills/autoskill/app/autoskill/replay/ai-turn.mts');
    assert.match(aiTurnSrc, /timeoutSeconds\s*=\s*300/);
    assert.match(aiTurnSrc, /quietMs\s*=\s*2000/);
    assert.match(aiTurnSrc, /timeoutSeconds\s*>\s*86400/);

    const flowSrc = readText('skills/autoskill/app/autoskill/flow.mts');
    assert.match(flowSrc, /width\s*<\s*1\s*\|\|\s*width\s*>\s*32/);

    const domDiscoverSrc = readText('skills/autoskill/app/autoskill/recorder/dom-discover.mts');
    assert.match(domDiscoverSrc, /frameDepth\s*>=\s*6/);
  });

  void it('environments-and-accounts.md:61 plan write and plan append flags match cli-options.json', () => {
    const envLines = readText('skills/autoskill/references/environments-and-accounts.md').split('\n');
    const line61 = envLines[60];
    for (const cmd of ['plan write', 'plan append'] as const) {
      const flagGroup = mustMatch(
        line61,
        new RegExp(`${cmd}\\b[^[]*\\[(--[^\\]]+)\\]`),
        1,
        `environments-and-accounts.md:61 (${cmd})`,
      ).split(/\s+/);
      const cliFlags = cliCommandMap.get(cmd);
      assert.ok(cliFlags, `Missing cli-options entry for ${cmd}`);
      const unsupported = flagGroup.filter((f) => !cliFlags.has(f));
      assert.deepEqual(
        unsupported,
        [],
        `environments-and-accounts.md:61 groups ${cmd} with flags missing from cli-options.json: ${unsupported.join(', ')}`,
      );
    }
  });

  void it('browser-recording.md:35 default browser preference order matches browser-config.mts', () => {
    const brLines = readText('skills/autoskill/references/browser-recording.md').split('\n');
    const line35 = brLines[34];
    assert.ok(line35 !== undefined, 'Missing browser-recording.md:35');
    assert.match(line35, /`AUTOSKILL_CHROMIUM`\s*>\s*内置\s*>\s*系统 Chrome\/Edge/);
    const defaultMode = browserMode('/tmp/autoskill-nonexistent-parity-check');
    assert.equal(
      defaultMode,
      'bundled',
      `browser-recording.md:35 documents "AUTOSKILL_CHROMIUM > 内置 > 系统 Chrome/Edge", but browser-config.mts defaults browserMode() to "${defaultMode}"`,
    );
    assert.equal(typeof chrome, 'function');
  });
});
