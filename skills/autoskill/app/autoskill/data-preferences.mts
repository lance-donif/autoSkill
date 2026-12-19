// Persist dashboard choices inside one data root, atomically consuming legacy browser imports.
import { browserInfo, headed } from './browser-config.mts';
import { DataError, readMetadata } from './data-store.mts';
import { markChanged } from './database.mts';
import { isRecord } from './files.mts';
import { withNamedLock } from './locking.mts';
import { workspace } from './paths.mts';
import { saveSettings, settings } from './workspace-settings.mts';

// Context-window tiers of the DSH compaction switch; the DSH plugin maps each one to a compaction headroom.
export const DSH_COMPACTION_TIERS = Object.freeze(['128k', '256k', '1m']);

function compactionSetting(value: unknown) {
  const saved = isRecord(value) ? value : {};
  const tier = typeof saved.tier === 'string' && DSH_COMPACTION_TIERS.includes(saved.tier) ? saved.tier : DSH_COMPACTION_TIERS[0];
  return { enabled: saved.enabled === true, tier };
}

function validateCompaction(value: unknown) {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'enabled' && key !== 'tier')
    || typeof value.enabled !== 'boolean' || typeof value.tier !== 'string' || !DSH_COMPACTION_TIERS.includes(value.tier)) {
    throw new Error('dsh_compaction 需要 enabled（布尔值）和 tier（' + DSH_COMPACTION_TIERS.join(' / ') + '）');
  }
  return { enabled: value.enabled, tier: value.tier };
}

// Private decision service, used exclusively during recording.
const JEV_MODEL_RE = /^[a-zA-Z0-9_./-]{1,120}$/;
export const DEFAULT_JEV_URL = '';

function jevUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export interface JevSetting {
  enabled: boolean;
  url: string;
  api_key: string;
  model: string;
  auto: boolean;
}

export function jevSetting(value: unknown): JevSetting {
  const saved = isRecord(value) ? value : {};
  return {
    // The switch itself; Jev is only used when it is on and a key is present.
    enabled: saved.enabled === true,
    url: jevUrl(saved.url) ?? DEFAULT_JEV_URL,
    api_key: typeof saved.api_key === 'string' ? saved.api_key.trim() : '',
    model: typeof saved.model === 'string' && JEV_MODEL_RE.test(saved.model) ? saved.model : 'jev-latest',
    auto: saved.auto !== false,
  };
}

function validateJev(value: unknown, current: JevSetting): JevSetting {
  const keys = new Set(['enabled', 'url', 'api_key', 'model', 'auto']);
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error('jev 只接受 enabled、url、api_key、model、auto');
  }
  for (const key of ['enabled', 'auto']) {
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
  const merged = { ...current, ...value } as JevSetting;
  if (merged.url !== current.url && !Object.hasOwn(value, 'api_key')) merged.api_key = '';
  return {
    enabled: merged.enabled !== false,
    url: jevUrl(merged.url) ?? DEFAULT_JEV_URL,
    api_key: String(merged.api_key ?? '').trim(),
    model: merged.model,
    auto: merged.auto,
  };
}

function folderSetting(value: unknown, name: string): string {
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

function validateDashboard(value: unknown): Record<string, unknown> {
  const allowed = new Set(['theme', 'engine', 'headed']);
  if (!isRecord(value) || Object.keys(value).some((k) => !allowed.has(k))) {
    throw new Error('dashboard 只接受 theme、engine 和 headed 设置');
  }
  const choices: Record<string, string[]> = { theme: ['light', 'dark'], engine: ['playwright', 'selenium'] };
  for (const [key, opts] of Object.entries(choices)) {
    if (Object.hasOwn(value, key) && (typeof value[key] !== 'string' || !opts.includes(value[key]))) {
      throw new Error(`${key} 设置无效`);
    }
  }
  if (Object.hasOwn(value, 'headed') && typeof value.headed !== 'boolean') {
    throw new Error('headed 必须是布尔值');
  }
  return value;
}

export function update(body: unknown, root = workspace()) {
  const allowedFields = new Set(['browser', 'dashboard', 'dsh_compaction', 'jev', 'expected_data_id', 'legacy_dashboard_import', 'sync_dir', 'error_dir']);
  if (!isRecord(body) || Object.keys(body).some((k) => !allowedFields.has(k))) {
    throw new Error('设置包含不支持的字段');
  }
  if (Object.hasOwn(body, 'browser') && (typeof body.browser !== 'string' || !['system', 'bundled'].includes(body.browser))) {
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
    const values: Record<string, unknown> = {};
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
