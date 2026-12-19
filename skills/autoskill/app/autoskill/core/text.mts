export function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function cleanStr(value: unknown): string {
  return cleanText(value);
}

export function cleanToken(value: unknown): string {
  return String(value ?? '').trim();
}

export function normLower(value: unknown): string {
  return cleanText(value).toLowerCase();
}

export function uniqueStrings(values: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(values) ? values : []) {
    const text = cleanText(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function pickText(...values: unknown[]): string {
  for (const value of values) {
    const text = cleanText(value);
    if (text) return text;
  }
  return '';
}
