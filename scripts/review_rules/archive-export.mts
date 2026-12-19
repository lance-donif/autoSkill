// Detect public ZIP exports opened in truncating mode targeting the returned delivery path.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SOURCE = 'skills/autoskill/app/autoskill/share.mts';

const STRIP_COMMENTS_AND_STRINGS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
interface ExtractedFunction {
  params: string[];
  body: string;
  lineBase: number;
}

interface ReviewFinding {
  rule: string;
  severity: 'error';
  path: string;
  line: number;
  message: string;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function extractFunctionBody(source: string, fnName: string): ExtractedFunction | null {
  const re = new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?function\\s+${fnName}\\s*\\(([^)]*)\\)\\s*\\{`);
  const match = re.exec(source);
  if (!match) return null;
  const rawParams = match[1] ?? '';
  const params = rawParams.split(',').map((p) => (p.trim().split('=')[0] ?? '').trim()).filter(Boolean);
  const startOffset = match.index + match[0].length;
  const lineBase = source.slice(0, startOffset).split('\n').length;
  let depth = 1;
  let i = startOffset;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === quote) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  return { params, body: source.slice(startOffset, i - 1), lineBase };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function scanTruncatingWrites(body: string, params: string[], lineBase: number): number[] {
  const aliases = new Map<string, string>();
  for (const param of params) {
    if (param === 'out' || param === 'outputPath') aliases.set(param, 'out');
  }
  const directWrites: Array<{ line: number; alias: string }> = [];
  let returnedAlias: string | null = null;
  const lines = body.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = lineBase + idx;
    const rawLine = lines[idx] ?? '';
    const clean = rawLine.replace(STRIP_COMMENTS_AND_STRINGS, (token) => (token.startsWith('//') || token.startsWith('/*') ? '' : token));
    const assignMatch = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+?);?\s*$/.exec(clean)
      || /^([A-Za-z_$][\w$]*)\s*=\s*(.+?);?\s*$/.exec(clean.trim());
    if (assignMatch) {
      const varName = assignMatch[1] ?? '';
      const expr = assignMatch[2] ?? '';
      const ident = expr.replace(/\b(?:resolve|resolvePath|archiveFile|String)\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^)]*)?\s*\)/g, '$1').trim();
      const targetAlias = aliases.get(ident);
      if (targetAlias !== undefined && varName) {
        aliases.set(varName, targetAlias);
      } else if (varName && (expr.includes('withSuffix') || expr.includes('.tmp') || expr.includes('.part'))) {
        aliases.delete(varName);
      }
    }
    const writeCall = /\b(?:writeFileSync|createWriteStream|openSync)\s*\(\s*([A-Za-z_$][\w$]*)\s*(?:,\s*(['"]w['"]|[^,)]+))?/.exec(clean);
    if (writeCall) {
      const targetVar = writeCall[1] ?? '';
      const modeArg = writeCall[2] || '';
      const isOpenSyncNonWrite = clean.includes('openSync(') && !modeArg.includes('w');
      const targetAlias = aliases.get(targetVar);
      if (!isOpenSyncNonWrite && targetAlias !== undefined) {
        directWrites.push({ line: lineNo, alias: targetAlias });
      }
    }
    const returnMatch = /\breturn\s*\{[^}]*\b(?:path|file)\s*:\s*(?:(?:String|resolve|resolvePath)\s*\(\s*)?([A-Za-z_$][\w$]*)(?:\s*\))?/.exec(clean);
    if (returnMatch && returnMatch[1] && aliases.has(returnMatch[1])) {
      returnedAlias = aliases.get(returnMatch[1]) ?? null;
    }
  }
  if (!returnedAlias) return [];
  return directWrites.filter((item) => item.alias === returnedAlias).map((item) => item.line);
}

export function run(root: string): ReviewFinding[] {
  const resolvedRoot = resolve(root);
  const filePath = join(resolvedRoot, SOURCE);
  if (!existsSync(filePath)) return [];
  const source = readFileSync(filePath, 'utf8');
  const findings: ReviewFinding[] = [];
  for (const fnName of ['pack', 'packFull']) {
    const fn = extractFunctionBody(source, fnName);
    if (!fn) continue;
    for (const line of scanTruncatingWrites(fn.body, fn.params, fn.lineBase)) {
      findings.push({
        rule: 'archive_export',
        severity: 'error',
        path: SOURCE,
        line,
        message: `${fnName} 在交付前用非原子截断写入回执指向的正式 ZIP，同名重试可能损坏已有交付。`,
      });
    }
  }
  return findings;
}
