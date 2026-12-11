// Persist dashboard choices inside one data root, atomically consuming legacy browser imports.
import { browserInfo, headed } from './browser-config.mjs';
import { DataError, readMetadata } from './data-store.mjs';
import { markChanged } from './database.mjs';
import { isRecord } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { workspace } from './paths.mjs';
import { saveSettings, settings } from './workspace-settings.mjs';

// Context-window tiers of the DSH compaction switch; the DSH plugin maps each one to a compaction headroom.
export const DSH_COMPACTION_TIERS = Object.freeze(['128k', '256k', '1m']);

function compactionSetting(value) {
  const saved = isRecord(value) ? value : {};
  return { enabled: saved.enabled === true, tier: DSH_COMPACTION_TIERS.includes(saved.tier) ? saved.tier : DSH_COMPACTION_TIERS[0] };
}

function validateCompaction(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'enabled' && key !== 'tier')
    || typeof value.enabled !== 'boolean' || !DSH_COMPACTION_TIERS.includes(value.tier)) {
    throw new Error('dsh_compaction 需要 enabled（布尔值）和 tier（' + DSH_COMPACTION_TIERS.join(' / ') + '）');
  }
  return { enabled: value.enabled, tier: value.tier };
}

// TypeSafe Jev: fast exploration in the DSH browser and replay locator self-heal. The key is stored in plain text by design.
const JEV_MODEL_RE = /^jev-[a-z0-9.-]{1,80}$/;
export const DEFAULT_JEV_URL = 'https://api.typesafe.ai/v1/systemone';

function jevUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function jevSetting(value) {
  const saved = isRecord(value) ? value : {};
  return {
    // The switch itself; Jev is only used when it is on and a key is present.
    enabled: saved.enabled !== false,
    url: jevUrl(saved.url) ?? DEFAULT_JEV_URL,
    api_key: typeof saved.api_key === 'string' ? saved.api_key.trim() : '',
    model: typeof saved.model === 'string' && JEV_MODEL_RE.test(saved.model) ? saved.model : 'jev-latest',
    auto: saved.auto !== false,
    heal: saved.heal !== false,
  };
}

function validateJev(value, current) {
  const keys = new Set(['enabled', 'url', 'api_key', 'model', 'auto', 'heal']);
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error('jev 只接受 enabled、url、api_key、model、auto、heal');
  }
  for (const key of ['enabled', 'auto', 'heal']) {
    if (Object.hasOwn(value, key) && typeof value[key] !== 'boolean') throw new Error(`jev.${key} 必须是布尔值`);
  }
  if (Object.hasOwn(value, 'api_key') && (typeof value.api_key !== 'string' || /[\s\0]/.test(value.api_key.trim()))) {
    throw new Error('jev.api_key 必须是不含空白的字符串');
  }
  if (Object.hasOwn(value, 'url') && value.url !== '' && !jevUrl(value.url)) {
    throw new Error('jev.url 必须是 http:// 或 https:// 开头的地址');
  }
  if (Object.hasOwn(value, 'model') && (typeof value.model !== 'string' || !JEV_MODEL_RE.test(value.model))) {
    throw new Error('jev.model 必须形如 jev-latest');
  }
  const merged = { ...current, ...value };
  return {
    enabled: merged.enabled !== false,
    url: jevUrl(merged.url) ?? DEFAULT_JEV_URL,
    api_key: String(merged.api_key ?? '').trim(),
    model: merged.model,
    auto: merged.auto,
    heal: merged.heal,
  };
}

function folderSetting(value, name) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
    throw new Error(`${name} 必须是有效的目录路径`);
  }
  return value.trim();
}

export function read(root = workspace()) {
  const metadata = readMetadata(root);
  const saved = settings(root);
  const dashboard = isRecord(saved.dashboard) ? saved.dashboard : {};
  const syncDir = saved.sync_dir;
  const errorDir = saved.error_dir;
  return {
    data_id: metadata.data_id ?? null,
    dashboard,
    dashboard_defaults: { headed: headed(root) },
    sync_dir: typeof syncDir === 'string' ? syncDir.trim() : '',
    error_dir: typeof errorDir === 'string' ? errorDir.trim() : '',
    configured_fields: Object.keys(dashboard).sort(),
    browser: browserInfo(root),
    dsh_compaction: compactionSetting(saved.dsh_compaction),
    jev: jevSetting(saved.jev),
    legacy_dashboard_import_eligible: Boolean(metadata.legacy_dashboard_import_eligible && !saved.dashboard_legacy_imported),
  };
}

function validateDashboard(value) {
  const allowed = new Set(['theme', 'engine', 'headed']);
  if (!isRecord(value) || Object.keys(value).some((k) => !allowed.has(k))) {
    throw new Error('dashboard 只接受 theme、engine 和 headed 设置');
  }
  const choices = { theme: ['light', 'dark'], engine: ['playwright', 'selenium'] };
  for (const [key, opts] of Object.entries(choices)) {
    if (Object.hasOwn(value, key) && !opts.includes(value[key])) {
      throw new Error(`${key} 设置无效`);
    }
  }
  if (Object.hasOwn(value, 'headed') && typeof value.headed !== 'boolean') {
    throw new Error('headed 必须是布尔值');
  }
  return value;
}

export function update(body, root = workspace()) {
  const allowedFields = new Set(['browser', 'dashboard', 'dsh_compaction', 'jev', 'expected_data_id', 'legacy_dashboard_import', 'sync_dir', 'error_dir']);
  if (!isRecord(body) || Object.keys(body).some((k) => !allowedFields.has(k))) {
    throw new Error('设置包含不支持的字段');
  }
  if (Object.hasOwn(body, 'browser') && !['system', 'bundled'].includes(body.browser)) {
    throw new Error('browser 只能是 system 或 bundled');
  }
  const dashboard = Object.hasOwn(body, 'dashboard') ? validateDashboard(body.dashboard) : null;
  const compaction = Object.hasOwn(body, 'dsh_compaction') ? validateCompaction(body.dsh_compaction) : null;
  const syncDir = Object.hasOwn(body, 'sync_dir') ? folderSetting(body.sync_dir, 'sync_dir') : null;
  const errorDir = Object.hasOwn(body, 'error_dir') ? folderSetting(body.error_dir, 'error_dir') : null;
  const legacy = Object.hasOwn(body, 'legacy_dashboard_import') ? body.legacy_dashboard_import : false;
  if (typeof legacy !== 'boolean') throw new Error('legacy_dashboard_import 必须是布尔值');

  return withNamedLock('settings', 'workspace', () => {
    const current = read(root);
    if (Object.hasOwn(body, 'expected_data_id') && body.expected_data_id !== current.data_id) {
      throw new DataError('data_changed', '数据目录已变化，请刷新页面后在当前数据目录重新选择偏好');
    }
    const values = {};
    if (Object.hasOwn(body, 'browser')) values.browser = body.browser;
    if (compaction !== null) values.dsh_compaction = compaction;
    if (Object.hasOwn(body, 'jev')) values.jev = validateJev(body.jev, jevSetting(settings(root).jev));
    if (syncDir !== null) values.sync_dir = syncDir;
    if (errorDir !== null) values.error_dir = errorDir;
    if (legacy) {
      if (current.legacy_dashboard_import_eligible) {
        values.dashboard = Object.fromEntries(
          Object.entries(dashboard ?? {}).filter(([k]) => !Object.hasOwn(current.dashboard, k)),
        );
        values.dashboard_legacy_imported = true;
      }
    } else if (dashboard !== null) {
      values.dashboard = dashboard;
    }
    if (Object.keys(values).length) {
      saveSettings(values, root);
      if (Object.hasOwn(values, 'sync_dir') || Object.hasOwn(values, 'error_dir')) {
        markChanged(root);
      }
    }
    return read(root);
  }, root);
}
