export interface OriginMatchOptions {
  allowDowngrade?: boolean;
}

export interface NormalizeHostOptions {
  stripWww?: boolean;
}

export function sameOriginOrHttpsUpgrade(
  actual: string | URL,
  expected: string | URL,
  { allowDowngrade = false }: OriginMatchOptions = {},
): boolean {
  try {
    const a = new URL(actual);
    const e = new URL(expected);
    if (a.origin === e.origin) return true;
    if (a.hostname !== e.hostname || a.port || e.port) return false;
    if (e.protocol === 'http:' && a.protocol === 'https:') return true;
    if (allowDowngrade && e.protocol === 'https:' && a.protocol === 'http:') return true;
    return false;
  } catch {
    return false;
  }
}

export function normalizeOrigin(rawUrl: unknown): string {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim());
    return parsed.origin === 'null' ? '' : parsed.origin;
  } catch {
    return '';
  }
}

export function normalizeHost(
  rawUrl: unknown,
  { stripWww = false }: NormalizeHostOptions = {},
): string {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    try {
      parsed = new URL(`https://${text}`);
    } catch {
      return '';
    }
  }
  const host = parsed.hostname.toLowerCase();
  return stripWww ? host.replace(/^www\./, '') : host;
}

export function urlOriginPath(rawUrl: unknown): string {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim());
    if (parsed.origin === 'null') return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export function normalizeRoutePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') return '';
  const text = rawPath.trim();
  if (!text || text === 'about:blank' || text.startsWith('chrome-error:')) return '';
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const basePath = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
      const hash = parsed.hash && /^#!?\//.test(parsed.hash)
        ? (parsed.hash.split('?')[0] ?? '').replace(/\/+$/, '')
        : '';
      return hash ? `${basePath === '/' ? '/' : basePath}${hash}` : basePath;
    } catch {
      return '';
    }
  }
  if (text.startsWith('/')) {
    const qIdx = text.indexOf('?');
    const hashIdx = text.indexOf('#');
    if (hashIdx !== -1 && /^#!?\//.test(text.slice(hashIdx))) {
      const basePart = text.slice(0, qIdx !== -1 && qIdx < hashIdx ? qIdx : hashIdx).replace(/\/+$/, '') || '/';
      const hashPart = (text.slice(hashIdx).split('?')[0] ?? '').replace(/\/+$/, '');
      return `${basePart === '/' ? '/' : basePart}${hashPart}`;
    }
    const clean = (text.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
    return clean || '/';
  }
  return '';
}
