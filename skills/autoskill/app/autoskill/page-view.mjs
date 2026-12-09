// What an action changed on the page, as lines of the text snapshot, so the model reads the effect instead of re-reading the page.
const MAX_REMOVED = 8;
const indentOf = (line) => line.length - line.trimStart().length;
const bare = (line) => line.trim().replace(/^- /, '');
// A wrapper without a name or a ref ("- generic", "- listitem [level=1]") says nothing once the indentation is gone.
const wrapper = (line) => !/"|\bref=/.test(line);
const refOf = (line) => /\bref=(e\d+)/.exec(line)?.[1] ?? null;
// Lines are compared without their ref: a list that re-renders gets new refs for the same content, which is not a change.
const content = (line) => line.replace(/,? ?\bref=e\d+/, '');

/**
 * Rows are [mark, text]: '-' disappeared, '+' appeared, '=' an unchanged parent shown for orientation.
 * A control that only got a new value keeps its ref and is reported once, as added.
 */
export function diffPageLines(before, after) {
  const left = new Map();
  const oldRefs = new Set();
  for (const line of before) {
    left.set(content(line), (left.get(content(line)) ?? 0) + 1);
    if (refOf(line)) oldRefs.add(line.trim());
  }
  let renumbered = false;
  const added = after.map((line) => {
    const count = left.get(content(line)) ?? 0;
    if (count > 0) {
      left.set(content(line), count - 1);
      if (refOf(line) && !oldRefs.has(line.trim())) renumbered = true;
    }
    return count === 0 && !wrapper(line);
  });
  const current = new Set(after.filter((_, index) => added[index]).map(refOf).filter(Boolean));
  const gone = new Map(left);
  const removed = [];
  for (const line of before) {
    const count = gone.get(content(line)) ?? 0;
    if (count === 0) continue;
    gone.set(content(line), count - 1);
    if (line.trim() && !wrapper(line) && !current.has(refOf(line))) removed.push(bare(line));
  }
  const rows = removed.slice(0, MAX_REMOVED).map((line) => ['-', line]);
  if (removed.length > MAX_REMOVED) rows.push(['-', '… 另有 ' + (removed.length - MAX_REMOVED) + ' 行消失']);
  let lastParent = -1;
  for (let index = 0; index < after.length; index += 1) {
    if (!added[index]) continue;
    if (index === 0 || !added[index - 1]) {
      let depth = indentOf(after[index]);
      let parent = index - 1;
      // The nearest ancestor that has a name: wrappers in between carry no information.
      for (; parent >= 0; parent -= 1) {
        if (indentOf(after[parent]) >= depth) continue;
        if (!wrapper(after[parent])) break;
        depth = indentOf(after[parent]);
      }
      if (parent >= 0 && !added[parent] && parent !== lastParent) { rows.push(['=', bare(after[parent])]); lastParent = parent; }
    }
    rows.push(['+', bare(after[index])]);
  }
  if (renumbered) rows.push(['=', '（部分元素已重新渲染，@编号变了：用旧编号报失效时先 ["snapshot"]）']);
  return rows;
}
