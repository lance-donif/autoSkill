// End-to-end verification for progressive page-by-page plan.append, binding preservation, and vertical subpage route awareness.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TASK_OPERATIONS, taskRoute } from '../plugin/host-operations.mjs';
const MAIN_MJS = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';

test('1. plan.append merges features/controls/scenarios/cases/out_of_scope/visited_routes and works via CLI dispatchPlan', async () => {
  const execTempBase = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(execTempBase, { recursive: true });
  const root = mkdtempSync(join(execTempBase, 'plan-append-unit-'));
  try {
    paths.withWorkspace(root, () => {
      database.init(root);
      const pid = projects.create('StudioUnit', 'https://app.test', '', 'studio-unit', root).id;

      // Calling plan.append when no plan exists yet falls back cleanly to plan.write.
      const first = taskContext.withSession('unit-sess-1', () => plan.append(pid, {
        visited_routes: ['https://app.test/list?tab=all'],
        features: [
          {
            id: 'F01',
            module: '智能体列表',
            name: '新建智能体',
            kind: 'input',
            controls: ['智能体名称', '新建按钮'],
            scenarios: [
              { id: 'F01-S1', type: '正常', name: '合法名称创建' },
              { id: 'F01-S2', type: '无效', name: '空名称拦截' },
            ],
          },
        ],
        cases: [
          {
            id: 'TC-001',
            scenario: 'F01-S1',
            covers: ['F01-S1', 'F01-S2'],
            module: '智能体列表',
            title: '新建智能体成功',
            priority: 'P0',
            preconditions: '已进入列表页',
            steps: ['1. 输入智能体名称', '2. 点击新建按钮'],
            expected: ['1. 创建成功'],
          },
        ],
        out_of_scope: [{ target: '帮助链接', reason: '静态外链' }],
      }, { strictStructure: true, root }));

      assert.equal(first.cases, 1);
      assert.deepEqual(first.visited_routes, ['/list']);

      // Append same feature F01 (new control + new boundary scenario), new feature F02, new cases, and deduplicated out_of_scope.
      const deltaFile = join(root, 'delta-config.json');
      writeFileSync(deltaFile, JSON.stringify({
        visited_routes: ['https://app.test/config?id=1', 'https://app.test/#/publish?step=2'],
        features: [
          {
            id: 'F01',
            controls: ['新建按钮', '描述输入'],
            scenarios: [
              { id: 'F01-S2', type: '无效', name: '空名称与空白字符拦截' },
              { id: 'F01-S3', type: '边界', name: '最大长度名称创建' },
            ],
          },
          {
            id: 'F02',
            module: '智能体配置',
            name: '系统提示词保存',
            kind: 'action',
            route: '/config',
            controls: ['系统提示词', '保存配置'],
            scenarios: [
              { id: 'F02-S1', type: '成功', name: '保存合法提示词' },
              { id: 'F02-S2', type: '失败', name: '空提示词拦截' },
            ],
          },
        ],
        cases: [
          {
            id: 'TC-002',
            scenario: 'F01-S3',
            title: '最大长度智能体名称创建',
            steps: ['1. 输入64字符名称并创建'],
            expected: ['1. 创建成功'],
          },
          {
            id: 'TC-003',
            scenario: 'F02-S1',
            covers: ['F02-S1', 'F02-S2'],
            title: '保存系统提示词与空值校验',
            steps: ['1. 输入提示词点击保存配置'],
            expected: ['1. 提示配置已保存'],
          },
        ],
        out_of_scope: [
          { target: '帮助链接', reason: '静态说明外链' },
          { target: '调试开关', reason: '仅开发环境可见' },
        ],
      }), 'utf8');

      const parsedArgs = cliArguments.parseCommand([
        '--session', 'unit-sess-1',
        'plan', 'append', pid,
        '--file', deltaFile,
      ]);
      assert.equal(parsedArgs.command, 'plan');
      assert.equal(parsedArgs.action, 'append');

      const cliRun = spawnSync(
        process.execPath,
        [MAIN_MJS, '--session', 'unit-sess-1', 'plan', 'append', pid, '--file', deltaFile],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            AUTOSKILL_WORKSPACE: root,
            AUTOSKILL_BRIDGE: 'off',
          },
        },
      );
      assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
      const appended = JSON.parse(cliRun.stdout);
      assert.equal(appended.cases, 3);
      assert.equal(appended.appended, true);
      assert.equal(appended.task_id, first.task_id, 'plan.append must preserve existing task_id');
      assert.deepEqual(appended.visited_routes, ['/list', '/config', '/#/publish']);

      const covJson = JSON.parse(readFileSync(join(appended.skill, 'coverage.json'), 'utf8'));
      assert.equal(covJson.features.length, 2);
      assert.deepEqual(covJson.features[0].controls, ['智能体名称', '新建按钮', '描述输入']);
      assert.deepEqual(covJson.features[0].scenarios.map((s) => s.id), ['F01-S1', 'F01-S2', 'F01-S3']);
      assert.equal(covJson.features[0].scenarios[1].name, '空名称与空白字符拦截');
      assert.deepEqual(covJson.out_of_scope, [
        { target: '帮助链接', reason: '静态说明外链' },
        { target: '调试开关', reason: '仅开发环境可见' },
      ]);

      // Verify host-operations exposes plan.append -> POST /api/plans/append.
      assert.ok(TASK_OPERATIONS.includes('plan.append'));
      const route = taskRoute('plan.append', { cases: [] }, { host_session_id: 'dsh-u1', project_id: pid }, 'req-pa-1');
      assert.equal(route.path, '/api/plans/append');
      assert.equal(route.body.project_id, pid);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
