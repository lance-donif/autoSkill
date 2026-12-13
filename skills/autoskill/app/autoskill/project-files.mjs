import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { caseDocuments, checkProjectId } from './catalog.mjs';
import { atomicWrite, isDirectory, isFile, stableJson } from './files.mjs';
import { workspace } from './paths.mjs';

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

const KNOWLEDGE = {
  'index.md': '# 知识库\n\n- [业务流与上下游依赖](flows.md)\n- [名词词典](glossary.md)\n- [页面路径](routes.md)\n- [系统坑点](quirks.md)\n',
  'flows.md': '# 业务流与上下游依赖\n\n- 模块入口与核心页面：\n- 上游造数 -> 下游消费链与前置用例（TC-*）：\n- 跨项目依赖与环境/账号约定：\n',
  'glossary.md': '# 名词词典\n',
  'routes.md': '# 页面路径\n',
  'quirks.md': '# 系统坑点\n',
};

function isExistingProjectFolder(candidate) {
  return isFile(join(candidate, 'project.json')) || isDirectory(join(candidate, 'analysis'));
}

export function resolveProjectFolder(folderOrProjectId, root = workspace()) {
  if (typeof folderOrProjectId !== 'string' || !folderOrProjectId.trim()) {
    throw new Error('项目目录或项目 ID 不能为空');
  }
  const target = folderOrProjectId.trim();
  const hasSeparator = target.includes('/') || target.includes('\\');
  if (!hasSeparator && !isAbsolute(target)) {
    if (PROJECT_ID_RE.test(target)) {
      return join(root, 'projects', target);
    }
    if (isExistingProjectFolder(target)) {
      return target;
    }
    checkProjectId(target);
  }
  if (isAbsolute(target) || isExistingProjectFolder(target)) {
    return target;
  }
  throw new Error(`项目目录不存在且不是合法项目标识：${target}`);
}

export function ensureAnalysisFiles(folderOrProjectId, root = workspace()) {
  const folder = resolveProjectFolder(folderOrProjectId, root);
  mkdirSync(join(folder, 'analysis'), { recursive: true });
  for (const name of ['analysis/requirements.json', 'analysis/api-inventory.json']) {
    const target = join(folder, name);
    if (isFile(target)) continue;
    try {
      writeFileSync(target, '[]\n', { flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  return folder;
}

export function readRequirementRecords(folderOrProjectId, root = workspace()) {
  let folder;
  try {
    folder = resolveProjectFolder(folderOrProjectId, root);
  } catch {
    return [];
  }
  const file = join(folder, 'analysis', 'requirements.json');
  if (!isFile(file)) {
    if (!isDirectory(folder)) return [];
    try {
      ensureAnalysisFiles(folder, root);
    } catch {
      return [];
    }
  }
  if (!isFile(file)) return [];
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF+/, '');
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

export function seededKnowledgeFiles() {
  return Object.keys(KNOWLEDGE).map((name) => `knowledge/${name}`);
}

export function seedProject(folder) {
  for (const directory of ['analysis', 'testcases', 'knowledge/raw']) mkdirSync(join(folder, directory), { recursive: true });
  ensureAnalysisFiles(folder);
  for (const name of Object.keys(caseDocuments([], []))) {
    writeFileSync(join(folder, name), '[]\n', { flag: 'wx' });
  }
  for (const [name, contents] of Object.entries(KNOWLEDGE)) {
    writeFileSync(join(folder, 'knowledge', name), contents, { flag: 'wx' });
  }
}

function publish(file, content) {
  if (!isFile(file) || readFileSync(file, 'utf8') !== content) atomicWrite(file, content);
}

function skillText(documents, cases) {
  const title = documents.metadata.name || documents.metadata.id;
  const pid = documents.metadata.id;
  const active = cases.filter((item) => item.lifecycle === 'active');
  const ui = active.filter((item) => item.kind === 'ui').length;
  const login = [documents.auth.ui_case, documents.auth.api_case].filter(Boolean);
  const code = String.fromCharCode(96);
  const fence = code.repeat(3);
  const skill = ['---', 'name: ' + pid.slice(0, 40) + '-cases',
    'description: 「' + title + '」的回放用例（' + ui + ' 条页面用例、' + (active.length - ui) + ' 条接口用例）。对这个系统做回归测试、查看或补充它的用例时使用；需要 autoSkill 技能。',
    '---', '# ' + title, '',
    '- 被测地址：' + (documents.config.base_url || '（未设置）'),
    '- 用例定义：' + code + 'testcases/functional-cases.json' + code + '（页面）、' + code + 'testcases/api-cases.json' + code + '（接口）',
    '- 业务知识：' + code + 'knowledge/' + code + '（业务规则、角色、测试数据；确认过的事实可以写回这里）',
    '- 登录：' + (login.length ? '用例 ' + login.join('、') + '，回放和录制时自动执行，不需要手动登录' : '未定义登录用例'),
    '', '## 怎么用', '', fence,
    'autoskill context ' + pid + '                        # 登录方式、分页用例与知识索引',
    'autoskill cases ' + pid + ' --limit 50               # 按 next_cursor 继续读取；--case <编号> 读取完整定义',
    'autoskill knowledge list ' + pid + '                 # 先看索引，再按需 knowledge read',
    'autoskill run ' + pid + '                            # 回放全部用例；前置用例自动先执行',
    'autoskill run ' + pid + ' --case <编号>',
    'autoskill record start ' + pid + ' --plan <用例编号> # 先设计后执行，结束时 autoskill record stop --wait',
    fence, '', '## 用例', '', '| 编号 | 类型 | 标题 | 前置 |', '| --- | --- | --- | --- |'];
  for (const item of active.slice(0, 20)) {
    const prerequisites = (item.extensions?.depends_on ?? []).join('、');
    skill.push(['', item.id, item.kind === 'ui' ? '页面' : '接口', item.title.replaceAll('|', '\\|'), prerequisites, ''].join(' | ').trim());
  }
  if (active.length > 20) {
    skill.push('', '这里只预览前 20 条，共 ' + active.length + ' 条。用 ' + code + 'autoskill cases ' + pid + code + ' 按返回的 next_cursor 继续读取，或明确加 ' + code + '--all' + code + '。');
  }
  return skill.join('\n') + '\n';
}

export function publishExports(folder, documents, cases, reserved, { includeCases = true } = {}) {
  ensureAnalysisFiles(folder);
  const update = { 'project.json': documents.metadata, 'qa-config.json': documents.config, 'auth.json': documents.auth,
    ...(includeCases ? caseDocuments(cases, reserved) : {}) };
  for (const [relative, value] of Object.entries(update)) {
    publish(join(folder, relative), JSON.stringify(JSON.parse(stableJson(value)), null, 2) + '\n');
  }
  publish(join(folder, 'SKILL.md'), skillText(documents, cases));
}
