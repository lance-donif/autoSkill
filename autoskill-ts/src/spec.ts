import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

export interface SpecCase {
  id?: string;
  module?: string;
  priority?: string;
  title: string;
  preconditions?: string;
  steps?: string;
  expected?: string;
  kind?: string;
  url?: string;
  method?: string;
  dependsOn?: string;
  tags?: string;
  uid?: string;
}

export interface SpecDocument {
  module: string;
  requirement?: string;
  type?: string;
  cases: SpecCase[];
}

const CRUD_REQUIRED_OPS: Record<string, string[]> = {
  create: ['create', '新增', '创建', '添加', '提交'],
  read: ['read', 'query', 'list', 'detail', '查询', '列表', '详情', '读取', '查看'],
  update: ['update', 'edit', 'modify', '编辑', '修改', '更新'],
  delete: ['delete', 'remove', '删除', '移除'],
  validation: ['validation', 'invalid', 'empty', 'required', '校验', '必填', '格式', '异常', '错误'],
  duplicate: ['duplicate', 'conflict', 'repeat', '重复', '冲突'],
  permission: ['permission', 'auth', 'role', 'unauthorized', '权限', '越权', '未登录', '禁用'],
};

export const EXCEL_COLUMNS = [
  '用例编号', '所属模块', '优先级', '用例标题', '前置条件', '测试步骤',
  '预期结果', '测试类型', '关联接口/路径', '上下游依赖', '状态', '实际结果',
  '所属需求', '唯一ID',
];

export function stableCaseUid(project: string, caseId: string): string {
  return crypto.createHash('sha256').update(`${project}:${caseId}`).digest('hex').slice(0, 16);
}

export function lintSpecDepth(spec: SpecDocument): string[] {
  const cases = spec.cases || [];
  if (!cases.length) return ['Spec contains 0 cases.'];
  if ((spec.type || 'general').toLowerCase() === 'crud') {
    const combined = cases.map((c) => `${c.title || ''} ${c.steps || ''} ${c.tags || ''}`.toLowerCase()).join(' ');
    const missing = Object.entries(CRUD_REQUIRED_OPS)
      .filter(([, kws]) => !kws.some((kw) => combined.includes(kw)))
      .map(([op]) => op);
    if (missing.length) {
      return [`CRUD module '${spec.module || 'unknown'}' is too shallow; missing scenarios: ${missing.join(', ')}`];
    }
  }
  return [];
}

export async function exportSpecsToExcel(
  projectDir: string,
  projectName: string,
  statusMap: Record<string, { status: string; message: string }> = {},
): Promise<string> {
  const root = path.resolve(projectDir);
  const specsDir = path.join(root, 'specs');
  const deliverDir = path.join(root, 'deliverables');
  fs.mkdirSync(deliverDir, { recursive: true });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('功能测试用例');
  const headerRow = ws.addRow(EXCEL_COLUMNS);
  headerRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  });

  if (fs.existsSync(specsDir)) {
    for (const file of fs.readdirSync(specsDir).filter((f) => f.endsWith('.json')).sort()) {
      const data: SpecDocument = JSON.parse(fs.readFileSync(path.join(specsDir, file), 'utf8'));
      const req = data.requirement || data.module || '';
      for (const c of data.cases || []) {
        const cid = c.id || '';
        const st = statusMap[cid];
        ws.addRow([
          cid,
          c.module || data.module || '',
          c.priority || 'P1',
          c.title || '',
          c.preconditions || '',
          c.steps || '',
          c.expected || '',
          c.kind || 'UI+API',
          c.url || '',
          c.dependsOn || '',
          st?.status || 'NotRun',
          st?.message || '',
          req,
          c.uid || stableCaseUid(projectName, cid),
        ]);
      }
    }
  }

  const outPath = path.join(deliverDir, '功能测试用例.xlsx');
  await wb.xlsx.writeFile(outPath);
  return outPath;
}

export async function writeSpecAndExcel(
  projectDir: string,
  projectName: string,
  spec: SpecDocument,
  strict = false,
): Promise<{ ok: boolean; specPath?: string; excelPath?: string; caseCount?: number; warnings: string[] }> {
  const root = path.resolve(projectDir);
  const specsDir = path.join(root, 'specs');
  fs.mkdirSync(specsDir, { recursive: true });

  const cases = (spec.cases || []).map((c, idx) => {
    const id = c.id || `TC-${String(idx + 1).padStart(3, '0')}`;
    return {
      ...c,
      id,
      module: c.module || spec.module || 'default',
      priority: c.priority || 'P1',
      uid: c.uid || stableCaseUid(projectName, id),
    };
  });
  const normalized: SpecDocument = { ...spec, cases };
  const warnings = lintSpecDepth(normalized);
  if (strict && warnings.length) return { ok: false, warnings };

  const safeName = (spec.module || 'spec').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_') || 'spec';
  const specPath = path.join(specsDir, `${safeName}.json`);
  fs.writeFileSync(specPath, JSON.stringify(normalized, null, 2), 'utf8');
  const excelPath = await exportSpecsToExcel(root, projectName);
  return { ok: true, specPath, excelPath, caseCount: cases.length, warnings };
}
