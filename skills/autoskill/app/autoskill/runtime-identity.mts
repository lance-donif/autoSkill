// Identifying a worker requires its birth time as well as the PID and the current data location.
import { readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import koffi from 'koffi';
import { canonicalPath, isFile, isRecord, readJson, sha256, writeJson } from './files.mts';
import { windowsProcessBirth } from './native-locks.mts';
import { localPath, workspace } from './paths.mts';

type RegGetValueFn = (
  hkey: number,
  subKey: string,
  value: string,
  flags: number,
  type: null,
  data: Buffer,
  size: number[],
) => number;

let machineIdentity: string | undefined;
let regGetValueW: RegGetValueFn | undefined;

function linuxMachine(): string | null {
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const value = readFileSync(file, 'ascii').trim();
      if (value) return value;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
      if (code !== 'ENOENT' && code !== 'EACCES') throw error;
    }
  }
  return null;
}

function windowsMachine(): string | null {
  try {
    if (regGetValueW === undefined) {
      const advapi = koffi.load('advapi32.dll');
      regGetValueW = advapi.func(
        'int32_t __stdcall RegGetValueW(uintptr_t hkey, const str16 subKey, const str16 value, uint32_t flags, void *type, void *data, uint32_t *size)',
      ) as RegGetValueFn;
    }
    const hklm = 0x80000002;
    const flags = 0x00010002; // RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY
    const size = [512];
    const buffer = Buffer.alloc(size[0] ?? 512);
    const status = regGetValueW(hklm, 'SOFTWARE\\Microsoft\\Cryptography', 'MachineGuid', flags, null, buffer, size);
    const bytes = size[0] ?? 0;
    if (status !== 0 || bytes < 2) return null;
    const text = buffer.subarray(0, bytes).toString('utf16le').replace(/\0+$/, '').trim();
    return text || null;
  } catch {
    return null;
  }
}

function localMac(): number {
  const addresses = Object.values(networkInterfaces()).flat()
    .map((item) => item?.mac)
    .filter((mac): mac is string => Boolean(mac && mac !== '00:00:00:00:00:00'));
  const preferred = addresses.find((mac) => !(Number.parseInt(mac.slice(0, 2), 16) & 2)) ?? addresses[0];
  return preferred ? Number.parseInt(preferred.replaceAll(':', ''), 16) : 0;
}

export function machineId(): string {
  if (machineIdentity === undefined) {
    const value = process.platform === 'win32' ? windowsMachine() : linuxMachine();
    machineIdentity = sha256(value || `${hostname()}:${localMac()}`);
  }
  return machineIdentity;
}

export function locationId(root = workspace()): string {
  const location = canonicalPath(root);
  return sha256(process.platform === 'win32' ? location.toLowerCase() : location);
}

export function processBirth(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xFFFFFFFF) return null;
  if (process.platform === 'win32') return windowsProcessBirth(pid);
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const values = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (values[0] === 'Z' || values[0] === 'X' || !values[19]) return null;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'ascii').trim();
    return `linux:${boot}:${values[19]}`;
  } catch {
    return null;
  }
}

export function current(pid = process.pid, root = workspace()) {
  return { machine_id: machineId(), location_id: locationId(root), pid, process_started_at: processBirth(pid) };
}

export function decode(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return isRecord(value) ? value : {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function isLocal(owner: unknown, root = workspace()): boolean {
  const value = decode(owner);
  return value.machine_id === machineId() && value.location_id === locationId(root);
}

export function owns(pid: number, owner: unknown, root = workspace()): boolean {
  const value = decode(owner);
  return isLocal(value, root) && value.pid === pid && Boolean(value.process_started_at)
    && processBirth(pid) === value.process_started_at;
}

export function legacyMatches(pid: number, root = workspace()): boolean {
  if (process.platform !== 'linux' || !processBirth(pid)) return false;
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (!args.some((part) => part.includes('autoskill'))) return false;
    const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    const binding = 'AUTOSKILL_WORKSPACE=';
    const selected = env.find((entry) => entry.startsWith(binding))?.slice(binding.length);
    return Boolean(selected) && canonicalPath(selected as string) === canonicalPath(root);
  } catch {
    return false;
  }
}

export function noteNewDatabase(root = workspace()) {
  const marker = join(localPath(root), 'runtime-location.json');
  if (!isFile(marker)) writeJson(marker, { machine_id: machineId(), location_id: locationId(root) });
}

export function readLocation(root = workspace()) {
  return readJson(join(localPath(root), 'runtime-location.json'), {});
}
