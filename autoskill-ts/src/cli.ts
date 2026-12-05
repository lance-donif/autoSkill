import fs from 'node:fs';
import path from 'node:path';

import { exportBundle, exportPostman, exportSelenium, importBundle, runLoadTest } from './addons.js';
import { initProject, loadProjectConfig, resolveBrowserSettings, saveLocalSettings } from './config.js';
import { StateStore } from './db.js';
import { explorePage, runVerify } from './engine.js';
import { lintCaseSource } from './guardrails.js';
import { createDashboardServer } from './server.js';
import { writeSpecAndExcel } from './spec.js';

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  const projectDir = path.resolve(String(flags['project-dir'] || '.'));

  if (!cmd || cmd === 'help' || flags.help) {
    console.log('autoSkill (Node.js 22 + TypeScript) CLI\nCommands: init | spec | explore | lint | verify | export | load | schedule | sync | settings | serve');
    return;
  }

  if (cmd === 'init') {
    const cfg = initProject(
      projectDir,
      String(flags.name || path.basename(projectDir)),
      String(flags.url || ''),
      String(flags['api-url'] || ''),
      flags['insecure-tls'] ? true : undefined,
    );
    console.log(JSON.stringify({ ok: true, config: cfg }, null, 2));
    return;
  }

  if (cmd === 'settings') {
    if (flags.browser || flags.headed !== undefined || flags.headless) {
      const saved = saveLocalSettings(projectDir, {
        ...(flags.browser === 'system' || flags.browser === 'bundled' ? { browser: flags.browser } : {}),
        ...(flags.headless ? { headed: false } : (flags.headed ? { headed: true } : {})),
      });
      console.log(JSON.stringify({ ok: true, settings: saved }, null, 2));
      return;
    }
    console.log(JSON.stringify(resolveBrowserSettings(projectDir), null, 2));
    return;
  }

  if (cmd === 'spec') {
    const cfg = loadProjectConfig(projectDir);
    const specData = JSON.parse(fs.readFileSync(path.resolve(String(flags.file)), 'utf8'));
    const res = await writeSpecAndExcel(projectDir, cfg.project, specData, Boolean(flags.strict));
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'explore') {
    const res = await explorePage(projectDir, String(flags.url || ''), flags.env ? String(flags.env) : undefined);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'lint') {
    const errors: string[] = [];
    let checked = 0;
    for (const sub of ['cases/draft', 'cases/verified']) {
      const dir = path.join(projectDir, sub);
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir).filter((x) => /\.(m?js)$/.test(x)).sort()) {
          checked++;
          errors.push(...lintCaseSource(fs.readFileSync(path.join(dir, f), 'utf8'), f));
        }
      }
    }
    console.log(JSON.stringify({ ok: errors.length === 0, checked, errors }, null, 2));
    process.exit(errors.length === 0 ? 0 : 1);
  }

  if (cmd === 'verify') {
    const res = await runVerify(projectDir, {
      envName: flags.env ? String(flags.env) : undefined,
      scope: (flags.scope as any) || 'all',
      promote: !flags['no-promote'],
      headed: flags.headless ? false : (flags.headed ? true : undefined),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'export') {
    const fmt = String(flags.format || 'postman');
    const out = String(flags.output || flags.o || (fmt === 'postman' ? 'postman.json' : 'selenium_reg.py'));
    const res = fmt === 'selenium'
      ? exportSelenium(projectDir, out, flags.env ? String(flags.env) : undefined)
      : exportPostman(projectDir, out, flags.env ? String(flags.env) : undefined);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'load') {
    const res = await runLoadTest(projectDir, {
      targetPath: String(flags.url || '/'),
      users: Number(flags.users || 10),
      durationS: Number(flags.duration || 5),
      envName: flags.env ? String(flags.env) : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'sync') {
    const action = positional[1];
    const res = action === 'export'
      ? await exportBundle(projectDir, String(flags.output || flags.o || 'bundle.zip'))
      : await importBundle(projectDir, positional[2] || String(flags.file || ''), Boolean(flags.overwrite));
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'schedule') {
    const action = positional[1];
    const store = new StateStore(path.join(projectDir, '.autoskill', 'state.db'));
    const cfg = loadProjectConfig(projectDir);
    if (action === 'add') {
      console.log(JSON.stringify(store.addSchedule(cfg.project, String(flags.env || cfg.defaultEnv), Number(flags.interval || 60), String(flags.scope || 'verified')), null, 2));
    } else if (action === 'list') {
      console.log(JSON.stringify({ items: store.listSchedules(cfg.project) }, null, 2));
    } else if (action === 'remove') {
      store.deleteSchedule(positional[2]);
      console.log(JSON.stringify({ ok: true }));
    }
    store.close();
    return;
  }

  if (cmd === 'serve') {
    const port = Number(flags.port || 8787);
    const host = String(flags.host || '127.0.0.1');
    const { server } = createDashboardServer(projectDir);
    server.listen(port, host, () => {
      console.log(JSON.stringify({ ok: true, origin: `http://${host}:${port}` }));
    });
    return;
  }

  console.error(JSON.stringify({ ok: false, error: `Unknown command: ${cmd}` }));
  process.exit(2);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(2);
});
