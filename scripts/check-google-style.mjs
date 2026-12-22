#!/usr/bin/env node
// Google TS/JS Style Guide subset. Run from a checkout with Node 24:
// npm exec --yes --package=typescript@5.9.3 -- node scripts/check-google-style.mjs
// Add --json for a machine-readable report. No files are modified.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { delimiter, resolve, basename, dirname } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
const root = resolve(import.meta.dirname, '..');
const review = new Set(['ELSE', 'BANG']);
function inspect(files) {
  const require = createRequire(import.meta.url);
  // npm exec places the requested compiler's .bin directory on PATH.
  const paths = [
    root,
    ...process.env.PATH.split(delimiter)
      .filter((p) => basename(p) === '.bin')
      .map((p) => dirname(dirname(p))),
  ];
  const ts = require(require.resolve('typescript', { paths })),
    K = ts.SyntaxKind,
    out = {};
  for (const f of files) {
    const s = ts.createSourceFile(f, readFileSync(resolve(root, f), 'utf8'), ts.ScriptTarget.Latest, true),
      line = (p) => s.getLineAndCharacterOfPosition(p).line + 1;
    if (s.parseDiagnostics.length) {
      throw new Error('Cannot parse ' + f);
    }
    function record(rule, position) {
      out[rule] ??= {};
      out[rule][f] ??= [];
      out[rule][f].push(line(position));
    }
    function walk(n) {
      const add = (k, x = n) => record(k, x.getStart(s));
      const mod = (k) => n.modifiers?.some((m) => m.kind === k);
      if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) {
        add('VAR');
      }
      if (ts.isImportTypeNode(n)) {
        add('TYPEIMPORT');
      }
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
        add('REQUIRE');
      }
      if (
        (ts.isExportAssignment(n) && !n.isExportEquals) ||
        mod(K.DefaultKeyword) ||
        (ts.isExportSpecifier(n) && n.name.text === 'default')
      ) {
        add('DEFAULT');
      }
      if (
        ts.isVariableStatement(n) &&
        mod(K.ExportKeyword) &&
        n.declarationList.declarations.some((x) => !ts.isIdentifier(x.name))
      ) {
        add('DESTRUCT');
      }
      if (ts.isEnumDeclaration(n) && mod(K.ConstKeyword)) {
        add('ENUM');
      }
      if (n.kind === K.DebuggerStatement) {
        add('DEBUG');
      }
      if (ts.isWithStatement(n)) {
        add('WITH');
      }
      if (
        ts.isBinaryExpression(n) &&
        [K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(n.operatorToken.kind) &&
        ![n.left, n.right].some((x) => ts.skipParentheses(x).kind === K.NullKeyword)
      ) {
        add('EQ', n.operatorToken);
      }
      if (ts.isIfStatement(n)) {
        if (!ts.isBlock(n.thenStatement) && line(n.getStart()) !== line(n.thenStatement.end)) {
          add('IF');
        }
        if (
          n.elseStatement &&
          !ts.isBlock(n.elseStatement) &&
          !ts.isIfStatement(n.elseStatement) &&
          line(n.getStart()) !== line(n.end)
        ) {
          add('ELSE', n.elseStatement);
        }
      }
      if (ts.isIterationStatement(n, false) && !ts.isBlock(n.statement)) {
        add('LOOP');
      }
      if (
        ts.isBlock(n) &&
        n.statements.length &&
        (ts.isIfStatement(n.parent) || ts.isIterationStatement(n.parent, false)) &&
        line(n.getStart()) === line(n.statements[0].getStart())
      ) {
        add('INLINE');
      }
      if (n.name && ts.isPrivateIdentifier(n.name) && n.parent && ts.isClassLike(n.parent)) {
        add('PRIVATE');
      }
      if (mod(K.PublicKeyword) && !(ts.isParameter(n) && !mod(K.ReadonlyKeyword))) {
        add('PUBLIC');
      }
      if (ts.isThrowStatement(n) && ts.isStringLiteralLike(n.expression)) {
        add('THROW');
      }
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const x = n.expression.getText(s);
        if (['Array', 'Object'].includes(x)) {
          add(x);
        }
        if (ts.isNewExpression(n) && ['Boolean', 'String', 'Number'].includes(x)) {
          add('BOX');
        }
        if (ts.isCallExpression(n) && x === 'Error') {
          add('ERROR');
        }
      }
      if (
        ts.isExpressionStatement(n) ||
        ts.isReturnStatement(n) ||
        ts.isVariableStatement(n) ||
        ts.isThrowStatement(n) ||
        ts.isBreakStatement(n) ||
        ts.isContinueStatement(n) ||
        ts.isImportDeclaration(n) ||
        ts.isExportDeclaration(n)
      ) {
        if (s.text[n.end - 1] !== ';') {
          add('ASI');
        }
      }
      if (n.kind === K.AnyKeyword) {
        add('ANY');
      }
      if (ts.isNonNullExpression(n)) {
        add('BANG');
      }
      ts.forEachChild(n, walk);
    }
    walk(s);
    for (const d of s.commentDirectives ?? []) {
      record('SUPPRESS', d.range.pos);
    }
  }
  return out;
}
if (!isMainThread) {
  parentPort.postMessage(inspect(workerData));
} else {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.ts', '*.mts', '*.cts', '*.tsx'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
    .sort();
  if (!files.length) {
    throw new Error('No tracked TypeScript files');
  }
  const batches = Map.groupBy(files, (f) => (f.includes('/') ? f.split('/')[0] : '.'));
  const results = await Promise.all(
    [...batches].map(
      ([name, paths]) =>
        new Promise((resolveBatch, reject) => {
          const worker = new Worker(new URL(import.meta.url), { workerData: paths });
          worker.once('error', reject);
          let data;
          worker.once('message', (out) => {
            data = out;
          });
          worker.once('exit', (code) => {
            if (code || !data) {
              reject(new Error('Scan failed: ' + name));
            } else resolveBatch({ name, count: paths.length, data });
          });
        }),
    ),
  );
  const hits = results.flatMap(({ data }) =>
    Object.entries(data).flatMap(([rule, locations]) =>
      Object.entries(locations).flatMap(([file, lines]) =>
        lines.map((line) => ({ file, line, rule, level: review.has(rule) ? 'review' : 'error' })),
      ),
    ),
  );
  const errors = hits.filter((h) => h.level === 'error').length;
  const summary = { files: files.length, errors, review: hits.length - errors };
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ summary, hits }) + '\n');
  } else {
    for (const h of hits) {
      process.stdout.write(h.file + ':' + h.line + ' ' + h.level + ' ' + h.rule + '\n');
    }
    process.stdout.write(JSON.stringify(summary) + '\n');
  }
  if (errors) {
    process.exitCode = 1;
  }
}
