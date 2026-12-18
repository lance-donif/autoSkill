export function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function cleanStr(value) {
  return cleanText(value);
}

export function cleanToken(value) {
  return String(value ?? '').trim();
}

export function normLower(value) {
  return cleanText(value).toLowerCase();
}

export function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(values) ? values : []) {
    const text = cleanText(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function pickText(...values) {
  for (const value of values) {
    const text = cleanText(value);
    if (text) return text;
  }
  return '';
}
