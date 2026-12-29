#!/usr/bin/env node
// Whole-repository real-entrypoint BFS reachability graph explorer.
// Starts from real entrypoints (CLI, HTTP server, Frontend static/ESM graph,
// OpenAPI endpoints, Plugin/DSH entrypoints, Skill markdown/script links),
// executes live probes against the compiled autoskill-blood binary, classifies
// nodes into explored / blocked / broken / unexplored, and emits repo-bfs.dot + repo-bfs.json.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const BLOOD_BIN = process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood';

function parseArgs(argv) {
  const opts = {
    out: '/tmp/repo-bfs-out',
    maxDepth: 6,
    maxNodes: 400,
    maxMs: 60000,
  };
  for (const arg of argv) {
    if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg.startsWith('--max-depth=')) opts.maxDepth = Number(arg.slice(12));
    else if (arg.startsWith('--max-nodes=')) opts.maxNodes = Number(arg.slice(12));
    else if (arg.startsWith('--max-ms=')) opts.maxMs = Number(arg.slice(9));
  }
  return opts;
}

function dotId(s) {
  return 'n_' + s.replace(/[^a-zA-Z0-9_]/g, '_');
}

function dotEsc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

async function startLiveServer(dataDir) {
  const child = spawn(BLOOD_BIN, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(8000) });
  rl.close();
  const parsed = JSON.parse(line);
  const base = 'http://127.0.0.1:' + parsed.port;
  return {
    base,
    stop: async () => {
      if (child.exitCode === null && child.pid) {
        child.kill();
        await new Promise((res) => child.once('close', res));
      }
    },
  };
}

function extractHtmlAssets(html) {
  const out = [];
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
    const u = m[1];
    if (u.startsWith('http://') || u.startsWith('https://') || u.startsWith('data:') || u.startsWith('#')) continue;
    out.push(u.startsWith('/') ? u : '/' + u);
  }
  return [...new Set(out)];
}

function extractJsImports(jsText, currentUrlPath) {
  const out = [];
  const baseDir = posix.dirname(currentUrlPath);
  for (const m of jsText.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      out.push(posix.normalize(posix.join(baseDir, spec)));
    } else if (spec.startsWith('/')) {
      out.push(spec);
    }
  }
  for (const m of jsText.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      out.push(posix.normalize(posix.join(baseDir, spec)));
    }
  }
  return [...new Set(out)];
}

function extractSkillLinks(mdText, relFile) {
  const out = [];
  const baseDir = posix.dirname(relFile);
  for (const m of mdText.matchAll(/\]\(([^)#\s]+)\)/g)) {
    const target = m[1];
    if (target.startsWith('http://') || target.startsWith('https://') || target.startsWith('mailto:')) continue;
    out.push(posix.normalize(posix.join(baseDir, target)));
  }
  return [...new Set(out)];
}

function extractCliVerbs() {
  const src = readFileSync(join(REPO_ROOT, 'cli/main.blood'), 'utf8');
  const verbs = new Set();
  for (const m of src.matchAll(/verb == "([^"]+)"/g)) {
    verbs.add(m[1]);
  }
  return [...verbs];
}

function safeCliArgs(verb, dataDir) {
  switch (verb) {
    case 'version':
    case '--version':
      return ['--version'];
    case 'help':
    case '--help':
      return ['--help'];
    case 'doctor':
      return ['doctor', dataDir];
    case 'project':
      return ['project', 'list'];
    case 'case':
      return ['case', 'list'];
    case 'kb':
      return ['kb', 'list'];
    case 'record':
      return ['record', 'help'];
    case 'replay':
      return ['replay', 'help'];
    case 'load':
      return ['load', 'help'];
    case 'inventory':
      return ['inventory', 'help'];
    case 'context':
      return ['context', 'bfs_proj', dataDir];
    case 'pw':
    case 'run-pw':
      return ['pw', '--version'];
    case 'captcha':
      return ['captcha', 'help'];
    case 'report':
      return ['report', 'bfs_proj'];
    case 'serve':
    case 'ui':
      return null; // verified via live server root
    default:
      return [verb, '--help'];
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = performance.now();
  const dataDir = mkdtempSync(join(tmpdir(), 'autoskill-repo-bfs-'));
  let srv = null;

  const nodes = new Map(); // id -> { id, kind, depth, state, httpStatus, detail }
  const edges = []; // { from, to, label }
  const queue = [];
  const enqueued = new Set();

  function enqueue(id, kind, depth, meta, from = null, edgeLabel = '') {
    if (from) edges.push({ from, to: id, label: edgeLabel });
    if (enqueued.has(id)) return;
    enqueued.add(id);
    if (depth > opts.maxDepth) {
      nodes.set(id, { id, kind, depth, state: 'unexplored', detail: 'max_depth_exceeded' });
      return;
    }
    queue.push({ id, kind, depth, meta });
  }

  try {
    srv = await startLiveServer(dataDir);

    // Seed real entities in normalized SQLite tables via live HTTP API
    const seedPost = async (path, body) => {
      const r = await fetch(srv.base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`Seed ${path} failed: ${r.status} ${await r.text()}`);
      return r.json();
    };
    await seedPost('/api/projects', { id: 'bfs_proj', name: 'BFS Repo Project', base_url: 'http://127.0.0.1:18080' });
    await seedPost('/api/cases', {
      id: 'bfs_case',
      project_id: 'bfs_proj',
      title: 'BFS API Case',
      kind: 'api',
      api: { method: 'GET', path: '/health', expect_status: 200, expect_contains: ['ok'] },
    });
    await seedPost('/api/knowledge/upsert', {
      id: 'bfs_kb',
      project_id: 'bfs_proj',
      category: 'rule',
      title: 'BFS Rule',
      content: 'BFS reachability rule content',
    });
    await seedPost('/api/tasks', { id: 'bfs_task', project_id: 'bfs_proj', title: 'BFS Task', case_ids: ['bfs_case'] });

    // Root real entrypoints (depth 0)
    enqueue('root:repo', 'root', 0, {});
    enqueue('entry:cli', 'entry', 1, {}, 'root:repo', 'cli');
    enqueue('entry:frontend', 'entry', 1, { url: '/' }, 'root:repo', 'http_ui');
    enqueue('entry:openapi', 'entry', 1, {}, 'root:repo', 'http_api');
    enqueue('entry:plugin', 'entry', 1, {}, 'root:repo', 'dsh_plugin');
    enqueue('entry:skill', 'entry', 1, { rel: 'skills/autoskill/SKILL.md' }, 'root:repo', 'skill_doc');

    let processed = 0;

    while (queue.length > 0) {
      const item = queue.shift();
      if (processed >= opts.maxNodes || performance.now() - t0 > opts.maxMs) {
        nodes.set(item.id, { id: item.id, kind: item.kind, depth: item.depth, state: 'unexplored', detail: 'budget_exhausted' });
        continue;
      }
      processed += 1;

      if (item.kind === 'root') {
        nodes.set(item.id, { id: item.id, kind: 'root', depth: 0, state: 'explored', detail: 'autoSkill repository' });
        continue;
      }

      if (item.id === 'entry:cli') {
        const verbs = extractCliVerbs();
        nodes.set(item.id, { id: item.id, kind: 'entry', depth: item.depth, state: 'explored', detail: `${verbs.length} verbs` });
        for (const verb of verbs) {
          enqueue(`cli:${verb}`, 'cli_verb', item.depth + 1, { verb }, item.id, verb);
        }
        continue;
      }

      if (item.kind === 'cli_verb') {
        const args = safeCliArgs(item.meta.verb, dataDir);
        if (args === null) {
          nodes.set(item.id, { id: item.id, kind: 'cli_verb', depth: item.depth, state: 'explored', detail: `live serve at ${srv.base}` });
          continue;
        }
        try {
          const out = execFileSync(BLOOD_BIN, args, {
            env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir },
            encoding: 'utf8',
            timeout: 8000,
          });
          nodes.set(item.id, { id: item.id, kind: 'cli_verb', depth: item.depth, state: 'explored', detail: `exit=0 len=${out.trim().length}` });
        } catch (err) {
          const code = typeof err.status === 'number' ? err.status : -1;
          // help subcommands on some verbs return exit 0 or 2 (usage); doctor returns 0/3/4/5
          if (code === 2 && args[1] === 'help') {
            nodes.set(item.id, { id: item.id, kind: 'cli_verb', depth: item.depth, state: 'explored', detail: 'usage exit=2' });
          } else {
            nodes.set(item.id, { id: item.id, kind: 'cli_verb', depth: item.depth, state: 'broken', detail: `exit=${code} ${String(err.stdout || err.message).slice(0, 120)}` });
          }
        }
        continue;
      }

      if (item.id === 'entry:frontend' || item.kind === 'http_asset') {
        const urlPath = item.meta.url;
        const r = await fetch(srv.base + urlPath, { signal: AbortSignal.timeout(5000) });
        const text = await r.text();
        if (r.status === 200) {
          nodes.set(item.id, { id: item.id, kind: item.kind, depth: item.depth, state: 'explored', httpStatus: 200, detail: `${text.length} bytes` });
          if (urlPath === '/' || urlPath.endsWith('.html')) {
            for (const asset of extractHtmlAssets(text)) {
              enqueue(`asset:${asset}`, 'http_asset', item.depth + 1, { url: asset }, item.id, 'html_ref');
            }
          } else if (urlPath.endsWith('.js') || urlPath.endsWith('.mjs')) {
            for (const imp of extractJsImports(text, urlPath)) {
              enqueue(`asset:${imp}`, 'http_asset', item.depth + 1, { url: imp }, item.id, 'esm_import');
            }
          }
        } else {
          nodes.set(item.id, { id: item.id, kind: item.kind, depth: item.depth, state: 'broken', httpStatus: r.status, detail: `HTTP ${r.status}` });
        }
        continue;
      }

      if (item.id === 'entry:openapi') {
        const spec = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/openapi.json'), 'utf8'));
        const paths = Object.entries(spec.paths || {});
        nodes.set(item.id, { id: item.id, kind: 'entry', depth: item.depth, state: 'explored', detail: `${paths.length} OpenAPI paths` });
        for (const [tmpl, ops] of paths) {
          for (const method of Object.keys(ops)) {
            const up = method.toUpperCase();
            if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(up)) continue;
            const concrete = tmpl
              .replace(/\{pid\}|\{project_id\}/g, 'bfs_proj')
              .replace(/\{id\}|\{task_id\}/g, 'bfs_task')
              .replace(/\{run_id\}/g, 'bfs_run')
              .replace(/\{step\}/g, '1');
            enqueue(`api:${up} ${tmpl}`, 'http_api', item.depth + 1, { method: up, path: concrete, template: tmpl }, item.id, up);
          }
        }
        continue;
      }

      if (item.kind === 'http_api') {
        const { method, path } = item.meta;
        if (method === 'GET') {
          const r = await fetch(srv.base + path, { signal: AbortSignal.timeout(5000) });
          await r.text();
          if (r.status === 501) {
            nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'blocked', httpStatus: 501, detail: 'explicit_501' });
          } else if (r.status >= 500) {
            nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'broken', httpStatus: r.status, detail: `HTTP ${r.status}` });
          } else {
            nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'explored', httpStatus: r.status, detail: `HTTP ${r.status}` });
          }
        } else if (method === 'POST' && path === '/api/diagnostics') {
          const r = await fetch(srv.base + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(5000),
          });
          const body = await r.text();
          if (r.status >= 500) {
            nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'broken', httpStatus: r.status, detail: body.slice(0, 100) });
          } else {
            nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'explored', httpStatus: r.status, detail: `HTTP ${r.status}` });
          }
        } else {
          // Mutating / destructive API endpoints are classified as guarded/blocked for side-effect safety in read-only repo BFS
          nodes.set(item.id, { id: item.id, kind: 'http_api', depth: item.depth, state: 'blocked', detail: `mutating_${method}_guarded` });
        }
        continue;
      }

      if (item.id === 'entry:plugin') {
        nodes.set(item.id, { id: item.id, kind: 'entry', depth: item.depth, state: 'explored', detail: 'DSH plugin entrypoints' });
        enqueue('file:plugin/index.js', 'repo_js', item.depth + 1, { rel: 'plugin/index.js' }, item.id, 'main');
        enqueue('file:plugin/client.js', 'repo_js', item.depth + 1, { rel: 'plugin/client.js' }, item.id, 'client');
        continue;
      }

      if (item.kind === 'repo_js') {
        const abs = join(REPO_ROOT, item.meta.rel);
        if (!existsSync(abs)) {
          nodes.set(item.id, { id: item.id, kind: 'repo_js', depth: item.depth, state: 'broken', detail: 'missing_file' });
          continue;
        }
        try {
          execFileSync(process.execPath, ['--check', abs], { timeout: 5000 });
          const text = readFileSync(abs, 'utf8');
          nodes.set(item.id, { id: item.id, kind: 'repo_js', depth: item.depth, state: 'explored', detail: 'node --check ok' });
          for (const imp of extractJsImports(text, '/' + item.meta.rel)) {
            const rel = imp.replace(/^\/+/, '');
            if (rel.startsWith('frontend/') || rel.startsWith('plugin/') || rel.startsWith('scripts/') || rel.startsWith('skills/')) {
              enqueue(`file:${rel}`, 'repo_js', item.depth + 1, { rel }, item.id, 'import');
            }
          }
        } catch (err) {
          nodes.set(item.id, { id: item.id, kind: 'repo_js', depth: item.depth, state: 'broken', detail: String(err.message).slice(0, 120) });
        }
        continue;
      }

      if (item.id === 'entry:skill' || item.kind === 'skill_file') {
        const rel = item.meta.rel;
        const abs = join(REPO_ROOT, rel);
        if (!existsSync(abs)) {
          nodes.set(item.id, { id: item.id, kind: item.kind, depth: item.depth, state: 'broken', detail: 'missing_file' });
          continue;
        }
        const text = readFileSync(abs, 'utf8');
        nodes.set(item.id, { id: item.id, kind: item.kind, depth: item.depth, state: 'explored', detail: `${text.length} bytes` });
        if (rel.endsWith('.md')) {
          for (const link of extractSkillLinks(text, rel)) {
            enqueue(`skill:${link}`, 'skill_file', item.depth + 1, { rel: link }, item.id, 'md_link');
          }
        }
        continue;
      }
    }

    const counts = { explored: 0, blocked: 0, broken: 0, unexplored: 0 };
    const brokenList = [];
    for (const n of nodes.values()) {
      counts[n.state] = (counts[n.state] || 0) + 1;
      if (n.state === 'broken') brokenList.push(n);
    }

    const elapsedMs = Number((performance.now() - t0).toFixed(3));
    mkdirSync(opts.out, { recursive: true });

    const colorMap = {
      explored: '#d4edda',
      blocked: '#fff3cd',
      broken: '#f8d7da',
      unexplored: '#e2e3e5',
    };
    const dotLines = ['digraph RepoBFS {', '  rankdir=LR;', '  node [shape=box, style=filled, fontname="sans-serif"];'];
    for (const n of nodes.values()) {
      const label = `${n.id}\\n[${n.state}] ${n.detail || ''}`;
      dotLines.push(`  ${dotId(n.id)} [label="${dotEsc(label)}", fillcolor="${colorMap[n.state] || '#ffffff'}"];`);
    }
    for (const e of edges) {
      dotLines.push(`  ${dotId(e.from)} -> ${dotId(e.to)} [label="${dotEsc(e.label)}"];`);
    }
    dotLines.push('}');
    writeFileSync(join(opts.out, 'repo-bfs.dot'), dotLines.join('\n') + '\n');

    const report = {
      timestamp: new Date().toISOString(),
      bin: BLOOD_BIN,
      budgets: { maxDepth: opts.maxDepth, maxNodes: opts.maxNodes, maxMs: opts.maxMs },
      counts,
      total_nodes: nodes.size,
      total_edges: edges.length,
      elapsed_ms: elapsedMs,
      broken: brokenList,
      nodes: [...nodes.values()],
    };
    writeFileSync(join(opts.out, 'repo-bfs.json'), JSON.stringify(report, null, 2) + '\n');

    console.log(
      `REPO_BFS(live): total=${nodes.size}, explored=${counts.explored}, blocked=${counts.blocked}, broken=${counts.broken}, unexplored=${counts.unexplored}, edges=${edges.length}, elapsed=${elapsedMs}ms`,
    );
    if (brokenList.length > 0) {
      for (const b of brokenList) {
        console.error(`BROKEN: ${b.id} (${b.detail})`);
      }
      process.exitCode = 1;
    }
  } finally {
    if (srv) await srv.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('REPO_BFS_ERROR:', err);
  process.exit(1);
});
