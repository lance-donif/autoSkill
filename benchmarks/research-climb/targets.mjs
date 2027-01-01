#!/usr/bin/env node
// Deterministic lifecycle manager & objective backend/DB oracle reader for 5 complex messy OSS targets.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = process.env.AUTOSKILL_BENCHMARK_ROOT || '/home/antigravity/lance-donif/benchmark_sites';
const STATE_DIR = path.join(__dirname, 'state');
const PID_DIR = path.join(STATE_DIR, 'pids');

fs.mkdirSync(PID_DIR, { recursive: true });

function sh(cmd, args = [], opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

function shSafe(cmd, args = [], opts = {}) {
  try {
    return { ok: true, out: sh(cmd, args, opts) };
  } catch (e) {
    return { ok: false, out: (e.stdout || '').toString().trim(), err: (e.stderr || e.message || '').toString().trim() };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitHttp(url, { timeoutSec = 45, acceptCodes = [200, 302, 307] } = {}) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const res = shSafe('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '2', url]);
    const code = Number(res.out || 0);
    if (acceptCodes.includes(code)) return code;
    await sleep(1000);
  }
  throw new Error(`Timeout waiting for ${url}`);
}

function killPidFile(name) {
  const f = path.join(PID_DIR, `${name}.pid`);
  if (!fs.existsSync(f)) return;
  const pid = Number(fs.readFileSync(f, 'utf8').trim());
  if (pid > 1) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  try { fs.unlinkSync(f); } catch {}
}

function dockerRm(...names) {
  shSafe('docker', ['rm', '-f', ...names]);
}

function sqlInt(res) {
  const m = String(res || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

export const TARGET_SPECS = {
  grocy: {
    id: 'grocy',
    name: 'Grocy ERP',
    tier: 1,
    weight: 1.2,
    port: 19101,
    url: 'http://127.0.0.1:19101',
    credentials: { username: 'admin', password: 'admin' },
    challenges: 'Messy PHP+jQuery+Bootstrap ERP: non-standard date/barcode widgets, nested modals, inline table actions, SQLite persistence.',
    mission: [
      'Login with admin / admin at /login.',
      'Explore inventory/master-data/chores/tasks/shopping-list pages; perform real persistent Create/Edit flows (e.g. create a new Task or Shopping list item or Product/Location and verify it persists after reload).',
      'Test real form validation & user-blocking functional defects only (do NOT report static HTML lint like duplicate id or missing aria-label if user actions work).',
    ],
    async stop() {
      dockerRm('rc-grocy');
    },
    async start() {
      await this.stop();
      sh('docker', [
        'run', '-d', '--name', 'rc-grocy', '-p', '19101:80',
        '-e', 'PUID=1000', '-e', 'PGID=1000', '-e', 'TZ=UTC',
        'lscr.io/linuxserver/grocy:latest',
      ]);
      await waitHttp('http://127.0.0.1:19101/login', { timeoutSec: 30, acceptCodes: [200] });
      await waitHttp(this.url, { timeoutSec: 30 });
      // Wait for SQLite DB creation
      for (let i = 0; i < 15; i++) {
        const chk = shSafe('docker', ['exec', 'rc-grocy', 'sh', '-c', 'test -f /config/data/grocy.db && echo OK']);
        if (chk.out === 'OK') break;
        await sleep(500);
      }
      return { url: this.url, ready: true };
    },
    oracleSnapshot() {
      const tmpDb = path.join(os.tmpdir(), `rc-grocy-oracle-${process.pid}.db`);
      let authEvents = 0;
      const entities = {
        products: 0,
        locations: 0,
        quantity_units: 0,
        shopping_list: 0,
        tasks: 0,
        chores: 0,
        stock_log: 0,
        batteries: 0,
      };
      try {
        sh('docker', ['cp', 'rc-grocy:/config/data/grocy.db', tmpDb]);
        if (!fs.statSync(tmpDb).size) throw new Error('Empty snapshot');
        const db = new DatabaseSync(tmpDb, { open: true, readOnly: true });
        try {
          const qCount = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
          authEvents = qCount('sessions');
          for (const k of Object.keys(entities)) entities[k] = qCount(k);
        } finally {
          db.close();
        }
      } catch {
        throw new Error('Oracle snapshot unavailable for ' + this.id);
      } finally {
        try { fs.unlinkSync(tmpDb); } catch {}
      }
      const errs = shSafe('docker', ['exec', 'rc-grocy', 'sh', '-c', "grep -cE 'HTTP/1\\.[01]\" 5[0-9]{2}|PHP Fatal error' /config/log/nginx/error.log /config/log/php/error.log 2>/dev/null || echo 0"]);
      return {
        target: 'grocy',
        auth_events: authEvents,
        entities,
        oracle_bugs: [],
        server_5xx: sqlInt(errs.out),
      };
    },
  },

  'juice-shop': {
    id: 'juice-shop',
    name: 'OWASP Juice Shop',
    tier: 2,
    weight: 1.5,
    port: 19102,
    url: 'http://127.0.0.1:19102',
    credentials: { note: 'Register a new user account on /#/register (or discover real auth/business defects).' },
    challenges: 'Complex Angular Material SPA: welcome modal overlay, cookie banner, custom mat-select, multi-step cart/checkout, 118 objective real functional/security defects.',
    mission: [
      'Dismiss welcome overlay/cookie banner, search products, inspect reviews, register a real user account, login, add items to basket, and test checkout/address/feedback flows.',
      'Also test realistic user-facing edge cases (e.g. score board / negative quantity / broken validation / feedback / search / auth flaws) and record reproducible cases.',
      'Only report real user-facing functional/security bugs (never HTML lint).',
    ],
    async stop() {
      dockerRm('rc-juice');
    },
    async start() {
      await this.stop();
      sh('docker', [
        'run', '-d', '--name', 'rc-juice', '-p', '19102:3000',
        'bkimminich/juice-shop:latest',
      ]);
      await waitHttp('http://127.0.0.1:19102/api/Challenges/', { timeoutSec: 45, acceptCodes: [200] });
      return { url: this.url, ready: true };
    },
    oracleSnapshot() {
      const chRaw = shSafe('curl', ['-s', '--max-time', '5', 'http://127.0.0.1:19102/api/Challenges/']);
      let solved = [];
      let totalChallenges = 0;
      try {
        const parsed = JSON.parse(chRaw.out || '{}');
        const list = Array.isArray(parsed.data) ? parsed.data : [];
        totalChallenges = list.length;
        solved = list
          .filter((c) => c.solved === true)
          .map((c) => ({ key: c.key, name: c.name, category: c.category, difficulty: Number(c.difficulty || 1) }));
      } catch { throw new Error('Invalid challenge snapshot'); }
      if (!totalChallenges) throw new Error('No challenge snapshot');

      const apiLen = (ep) => {
        const r = shSafe('curl', ['-s', '--max-time', '4', `http://127.0.0.1:19102${ep}`]);
        try {
          const j = JSON.parse(r.out || '{}');
          return Array.isArray(j.data) ? j.data.length : 0;
        } catch { return 0; }
      };
      // Copy SQLite out of distroless container and query via host node:sqlite
      const tmpDb = path.join(os.tmpdir(), `rc-juice-oracle-${process.pid}.sqlite`);
      const counts = { users: 0, feedbacks: apiLen('/api/Feedbacks/'), basket_items: 0, addresses: 0, complaints: 0 };
      try {
        sh('docker', ['cp', 'rc-juice:/juice-shop/data/juiceshop.sqlite', tmpDb]);
        const db = new DatabaseSync(tmpDb, { open: true, readOnly: true });
        try {
          const qCount = (tbl) => {
            return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get().c);
          };
          counts.users = qCount('Users');
          counts.feedbacks = Math.max(counts.feedbacks, qCount('Feedbacks'));
          counts.basket_items = qCount('BasketItems');
          counts.addresses = qCount('Addresses');
          counts.complaints = qCount('Complaints');
        } finally {
          db.close();
        }
      } catch {
        throw new Error('Oracle snapshot unavailable for ' + this.id);
      } finally {
        try { fs.unlinkSync(tmpDb); } catch {}
      }
      return {
        target: 'juice-shop',
        // Registration is a user-table write. This fixture exposes no reliable login event counter.
        auth_events: null,
        entities: counts,
        oracle_bugs: solved,
        oracle_bugs_total_pool: totalChallenges,
        server_5xx: 0,
      };
    },
  },

  zentao: {
    id: 'zentao',
    name: 'ZenTao 23.0 PMS',
    tier: 3,
    weight: 2.0,
    port: 19103,
    url: 'http://127.0.0.1:19103',
    credentials: { username: 'admin', password: 'AutoSkill@2026' },
    challenges: 'Chinese enterprise R&D platform (ZUI3/ZIN): heavy iframe/morphUpdate navigation, custom pickers/dropdowns, non-standard DOM, multi-module product/story/bug workflow.',
    mission: [
      'Login with admin / AutoSkill@2026.',
      'Navigate across real ZenTao modules (Product/Story, QA/Bug, Execution/Task), create a real Bug or Story or Task through the actual web UI forms, and verify persistence after reload.',
      'Test real workflow actions and report only genuine user-facing functional failures.',
    ],
    async stop() {
      dockerRm('rc-zentao');
    },
    async start() {
      await this.stop();
      sh('docker', [
        'run', '-d', '--name', 'rc-zentao', '-p', '19103:80',
        '-e', 'MYSQL_INTERNAL=true',
        'easysoft/zentao:latest',
      ]);
      // Wait for internal MySQL
      for (let i = 0; i < 35; i++) {
        const chk = shSafe('docker', ['exec', 'rc-zentao', '/opt/zbox/bin/mysql', '-uroot', '-p123456', '-e', 'SELECT 1']);
        if (chk.ok) break;
        await sleep(1000);
      }
      // Direct deterministic SQL + demo data + my.php bootstrap (~3s)
      const initScript = `
set -e
/opt/zbox/bin/mysql -uroot -p123456 -e "CREATE DATABASE IF NOT EXISTS zentao DEFAULT CHARSET utf8mb4;"
sed "s/__DATABASE__/zentao/g; s/__PREFIX__/zt_/g" /apps/zentao/db/zentao.sql | /opt/zbox/bin/mysql -uroot -p123456 zentao
if [ -f /apps/zentao/db/demo.sql ]; then
  sed "s/__DATABASE__/zentao/g; s/__PREFIX__/zt_/g" /apps/zentao/db/demo.sql | /opt/zbox/bin/mysql -uroot -p123456 zentao || true
fi
PASS_MD5=$(printf "%s" "AutoSkill@2026" | md5sum | awk "{print \\$1}")
/opt/zbox/bin/mysql -uroot -p123456 zentao <<SQL
INSERT IGNORE INTO zt_company (id, name, admins, deleted) VALUES (1, "AutoSkillBench", ",admin,", "0");
REPLACE INTO zt_user (id, account, password, realname, nickname, role, gender, deleted)
VALUES (1, "admin", "\${PASS_MD5}", "Admin", "Admin", "qa", "m", "0");
REPLACE INTO zt_config (vision, owner, module, section, \\\`key\\\`, value) VALUES
("", "system", "common", "global", "version", "23.0"),
("", "system", "common", "global", "mode", "light"),
("", "system", "common", "global", "flow", "full"),
("", "system", "common", "safe", "mode", "1"),
("", "system", "common", "safe", "changeWeak", "0");
SQL
cat > /apps/zentao/config/my.php <<'PHP'
<?php
$config->installed       = true;
$config->debug           = 0;
$config->requestType     = "PATH_INFO";
$config->timezone        = "Asia/Shanghai";
$config->db->host        = "127.0.0.1";
$config->db->port        = "3306";
$config->db->name        = "zentao";
$config->db->user        = "root";
$config->db->encoding    = "UTF8";
$config->db->password    = "123456";
$config->db->prefix      = "zt_";
$config->webRoot         = getWebRoot();
$config->default->lang   = "zh-cn";
PHP
chown nobody:nogroup /apps/zentao/config/my.php 2>/dev/null || chmod 644 /apps/zentao/config/my.php
`;
      sh('docker', ['exec', 'rc-zentao', 'sh', '-c', initScript]);
      await waitHttp('http://127.0.0.1:19103/user-login.html', { timeoutSec: 25, acceptCodes: [200, 302] });
      return { url: this.url, ready: true };
    },
    oracleSnapshot() {
      const q = (sql) => {
        const r = shSafe('docker', ['exec', 'rc-zentao', '/opt/zbox/bin/mysql', '-uroot', '-p123456', 'zentao', '-sN', '-e', sql]);
        if (!r.ok || !/^\d+$/.test(r.out)) throw new Error('Oracle counter unavailable for ' + this.id);
        return Number(r.out);
      };
      return {
        target: 'zentao',
        auth_events: q("SELECT COUNT(*) FROM zt_action WHERE action='login'"),
        entities: {
          products: q('SELECT COUNT(*) FROM zt_product'),
          stories: q('SELECT COUNT(*) FROM zt_story'),
          tasks: q('SELECT COUNT(*) FROM zt_task'),
          bugs: q('SELECT COUNT(*) FROM zt_bug'),
          cases: q('SELECT COUNT(*) FROM zt_case'),
          actions: q('SELECT COUNT(*) FROM zt_action'),
        },
        oracle_bugs: [],
        server_5xx: 0,
      };
    },
  },

  mantisbt: {
    id: 'mantisbt',
    name: 'MantisBT 2.22',
    tier: 2,
    weight: 1.5,
    port: 19104,
    url: 'http://127.0.0.1:19104',
    credentials: { username: 'administrator', password: 'root' },
    challenges: 'Legacy PHP 5.6 nested-table bug tracker: two-step login, sprawling legacy forms, custom status workflows, issue notes/filters/tags.',
    mission: [
      'Login with administrator / root (note MantisBT uses a two-step username -> password login flow).',
      'Report a real issue in project "Benchmark Core", add a bug note, change status or edit fields, verify persistence after reload, and test issue filtering/search.',
      'Only report real user-facing functional failures (never HTML lint).',
    ],
    async stop() {
      dockerRm('rc-mantis', 'rc-mantis-db');
      shSafe('docker', ['network', 'rm', 'rc-mantis-net']);
    },
    async start() {
      await this.stop();
      sh('docker', ['network', 'create', 'rc-mantis-net']);
      sh('docker', [
        'run', '-d', '--name', 'rc-mantis-db', '--network', 'rc-mantis-net',
        '-e', 'MARIADB_ROOT_PASSWORD=rootpass',
        '-e', 'MARIADB_DATABASE=bugtracker',
        '-e', 'MARIADB_USER=mantis',
        '-e', 'MARIADB_PASSWORD=mantispass',
        'mariadb:10.11',
      ]);
      sh('docker', [
        'run', '-d', '--name', 'rc-mantis', '--network', 'rc-mantis-net', '-p', '19104:80',
        'vimagick/mantisbt:latest',
      ]);
      for (let i = 0; i < 35; i++) {
        if (shSafe('docker', ['exec', 'rc-mantis-db', 'mariadb', '-uroot', '-prootpass', '-e', 'SELECT 1']).ok) break;
        await sleep(1000);
      }
      await waitHttp('http://127.0.0.1:19104/admin/install.php', { timeoutSec: 20, acceptCodes: [200] });
      sh('curl', [
        '-s', '-X', 'POST', 'http://127.0.0.1:19104/admin/install.php',
        '-d', 'install=2&hostname=rc-mantis-db&db_type=mysqli&database_name=bugtracker&db_username=mantis&db_password=mantispass&admin_username=root&admin_password=rootpass&timezone=UTC',
      ]);
      // Seed a default project so issues can be reported immediately without extra admin setup
      sh('docker', [
        'exec', 'rc-mantis-db', 'mariadb', '-umantis', '-pmantispass', 'bugtracker', '-e',
        "INSERT IGNORE INTO mantis_project_table (id, name, status, enabled, view_state, access_min, file_path, description, category_id, inherit_global) VALUES (1, 'Benchmark Core', 10, 1, 10, 10, '', 'AutoSkill QA benchmark project', 1, 1);",
      ]);
      await waitHttp('http://127.0.0.1:19104/login_page.php', { timeoutSec: 20, acceptCodes: [200] });
      return { url: this.url, ready: true };
    },
    oracleSnapshot() {
      const q = (sql) => {
        const r = shSafe('docker', ['exec', 'rc-mantis-db', 'mariadb', '-umantis', '-pmantispass', 'bugtracker', '-sN', '-e', sql]);
        if (!r.ok || !/^\d+$/.test(r.out)) throw new Error('Oracle counter unavailable for ' + this.id);
        return Number(r.out);
      };
      return {
        target: 'mantisbt',
        auth_events: q('SELECT login_count FROM mantis_user_table WHERE username="administrator"'),
        entities: {
          bugs: q('SELECT COUNT(*) FROM mantis_bug_table'),
          bugnotes: q('SELECT COUNT(*) FROM mantis_bugnote_table'),
          projects: q('SELECT COUNT(*) FROM mantis_project_table'),
          history: q('SELECT COUNT(*) FROM mantis_bug_history_table'),
          tags: q('SELECT COUNT(*) FROM mantis_tag_table'),
        },
        oracle_bugs: [],
        server_5xx: 0,
      };
    },
  },

  'ruoyi-vue': {
    id: 'ruoyi-vue',
    name: 'RuoYi-Vue3 Admin',
    tier: 3,
    weight: 2.0,
    port: 19105,
    url: 'http://127.0.0.1:19105',
    credentials: { username: 'admin', password: 'admin123' },
    challenges: 'Enterprise Vue3 + ElementPlus + SpringBoot4 + Redis + MariaDB: zero data-testid, custom ElementPlus tree-selects/dialogs/tables/pagination, RBAC CRUD.',
    mission: [
      'Login at /login with admin / admin123 (captcha disabled via sys_config so focus is on complex UI workflows).',
      'Navigate into System Management (e.g. Post/Notice/Dict/User management), create/edit real records via ElementPlus dialog modals, verify persistence after reload, and test search/filter.',
      'Only report genuine user-facing functional failures (never HTML lint).',
    ],
    async stop() {
      killPidFile('ruoyi-proxy');
      killPidFile('ruoyi-java');
      dockerRm('rc-ruoyi-db', 'rc-ruoyi-redis');
    },
    async start() {
      await this.stop();
      const ruoyiDir = path.join(BENCH_ROOT, 'ruoyi-vue');
      const jarPath = path.join(ruoyiDir, 'ruoyi-admin', 'target', 'ruoyi-admin.jar');
      const distDir = path.join(BENCH_ROOT, 'ruoyi-vue3', 'dist');
      if (!fs.existsSync(jarPath) || !fs.existsSync(path.join(distDir, 'index.html'))) {
        throw new Error(`RuoYi-Vue artifacts missing: ${jarPath} or ${distDir}`);
      }
      const logbackPath = path.join(STATE_DIR, 'ruoyi-logback.xml');
      const uploadDir = path.join(STATE_DIR, 'ruoyi-upload');
      fs.mkdirSync(uploadDir, { recursive: true });
      fs.writeFileSync(
        logbackPath,
        `<configuration><appender name="STDOUT" class="ch.qos.logback.core.ConsoleAppender"><encoder><pattern>%d{HH:mm:ss} %-5level %logger{24} - %msg%n</pattern></encoder></appender><root level="INFO"><appender-ref ref="STDOUT"/></root></configuration>\n`,
        'utf8'
      );

      sh('docker', [
        'run', '-d', '--name', 'rc-ruoyi-db', '-p', '13306:3306',
        '-e', 'MARIADB_ROOT_PASSWORD=rootpass',
        '-e', 'MARIADB_DATABASE=ry-vue',
        '-v', `${path.join(ruoyiDir, 'sql')}:/docker-entrypoint-initdb.d:ro`,
        'mariadb:10.11',
      ]);
      sh('docker', ['run', '-d', '--name', 'rc-ruoyi-redis', '-p', '16379:6379', 'redis:7-alpine']);

      for (let i = 0; i < 60; i++) {
        const r = shSafe('docker', ['exec', 'rc-ruoyi-db', 'mariadb', '-h', '127.0.0.1', '-uroot', '-prootpass', 'ry-vue', '-sN', '-e', "SELECT COUNT(*) FROM sys_config WHERE config_key='sys.account.captchaEnabled'"]);
        if (r.ok && sqlInt(r.out) >= 1) {
          const u = shSafe('docker', [
            'exec', 'rc-ruoyi-db', 'mariadb', '-h', '127.0.0.1', '-uroot', '-prootpass', 'ry-vue', '-e',
            "UPDATE sys_config SET config_value='false' WHERE config_key='sys.account.captchaEnabled';",
          ]);
          if (u.ok) break;
        }
        await sleep(1000);
      }

      const javaLog = fs.openSync(path.join(STATE_DIR, 'ruoyi-java.log'), 'w');
      const javaProc = spawn(
        'java',
        [
          '-Xmx512m',
          `-Dlogback.configurationFile=${logbackPath}`,
          '-jar', jarPath,
          `--logging.config=file:${logbackPath}`,
          '--server.port=18080',
          `--ruoyi.profile=${uploadDir}`,
          '--spring.datasource.druid.master.url=jdbc:mysql://127.0.0.1:13306/ry-vue?useUnicode=true&characterEncoding=utf8&zeroDateTimeBehavior=convertToNull&useSSL=false&serverTimezone=GMT%2B8&allowPublicKeyRetrieval=true',
          '--spring.datasource.druid.master.username=root',
          '--spring.datasource.druid.master.password=rootpass',
          '--spring.data.redis.host=127.0.0.1',
          '--spring.data.redis.port=16379',
        ],
        { detached: true, stdio: ['ignore', javaLog, javaLog] }
      );
      javaProc.unref();
      fs.writeFileSync(path.join(PID_DIR, 'ruoyi-java.pid'), String(javaProc.pid));

      await waitHttp('http://127.0.0.1:18080/captchaImage', { timeoutSec: 45, acceptCodes: [200] });

      const proxyLog = fs.openSync(path.join(STATE_DIR, 'ruoyi-proxy.log'), 'w');
      const proxyProc = spawn(process.execPath, [path.join(__dirname, 'ruoyi-proxy.mjs')], {
        detached: true,
        stdio: ['ignore', proxyLog, proxyLog],
        env: {
          ...process.env,
          RUOYI_FRONT_PORT: '19105',
          RUOYI_BACK_PORT: '18080',
          RUOYI_DIST_DIR: distDir,
        },
      });
      proxyProc.unref();
      fs.writeFileSync(path.join(PID_DIR, 'ruoyi-proxy.pid'), String(proxyProc.pid));

      await waitHttp('http://127.0.0.1:19105/prod-api/captchaImage', { timeoutSec: 15, acceptCodes: [200] });
      return { url: this.url, ready: true };
    },
    oracleSnapshot() {
      const q = (sql) => {
        const r = shSafe('docker', ['exec', 'rc-ruoyi-db', 'mariadb', '-uroot', '-prootpass', 'ry-vue', '-sN', '-e', sql]);
        if (!r.ok || !/^\d+$/.test(r.out)) throw new Error('Oracle counter unavailable for ' + this.id);
        return Number(r.out);
      };
      return {
        target: 'ruoyi-vue',
        auth_events: q("SELECT COUNT(*) FROM sys_logininfor WHERE status='0'"),
        entities: {
          users: q('SELECT COUNT(*) FROM sys_user'),
          roles: q('SELECT COUNT(*) FROM sys_role'),
          posts: q('SELECT COUNT(*) FROM sys_post'),
          notices: q('SELECT COUNT(*) FROM sys_notice'),
          dicts: q('SELECT COUNT(*) FROM sys_dict_type'),
          oper_logs: q("SELECT COUNT(*) FROM sys_oper_log WHERE status=0"),
        },
        oracle_bugs: [],
        server_5xx: 0, // Failed operations include validation errors, not only HTTP 5xx.
      };
    },
  },
};

export const ALL_TARGET_IDS = Object.keys(TARGET_SPECS);

async function main() {
  const [cmd, targetArg] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log('Usage: node targets.mjs <start|stop|oracle|status> [grocy|juice-shop|zentao|mantisbt|ruoyi-vue|all]');
    process.exit(0);
  }
  const ids = !targetArg || targetArg === 'all' ? ALL_TARGET_IDS : [targetArg];
  for (const id of ids) {
    if (!TARGET_SPECS[id]) {
      console.error(`Unknown target: ${id}. Valid: ${ALL_TARGET_IDS.join(', ')}`);
      process.exit(2);
    }
  }
  if (cmd === 'start') {
    const out = [];
    for (const id of ids) {
      const t0 = Date.now();
      const res = await TARGET_SPECS[id].start();
      const oracle = TARGET_SPECS[id].oracleSnapshot();
      out.push({ id, ...res, boot_s: Number(((Date.now() - t0) / 1000).toFixed(1)), oracle });
    }
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'stop') {
    for (const id of ids) await TARGET_SPECS[id].stop();
    console.log(JSON.stringify({ stopped: ids }));
  } else if (cmd === 'oracle') {
    const out = ids.map((id) => TARGET_SPECS[id].oracleSnapshot());
    console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2));
  } else if (cmd === 'status') {
    const out = [];
    for (const id of ids) {
      const spec = TARGET_SPECS[id];
      const r = shSafe('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '2', spec.url]);
      out.push({ id, name: spec.name, tier: spec.tier, weight: spec.weight, url: spec.url, http_code: Number(r.out || 0) });
    }
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
