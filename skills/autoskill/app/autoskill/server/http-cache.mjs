// Weak comparison of validators for conditional GET and HEAD requests.

export function etagMatches(header, tag) {
  if (!header) return false;
  return String(header)
    .split(',')
    .some((item) => {
      let clean = item.trim();
      if (clean.startsWith('W/')) clean = clean.slice(2);
      return clean === '*' || clean === tag;
    });
}

export const etag_matches = etagMatches;
