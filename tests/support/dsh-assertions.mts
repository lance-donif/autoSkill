// Shared DSH rendered output parsing and trailer splitting helpers for tests.

export const TRAILER_SPLIT_RE =
  /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行)\])/;

export function splitRenderedOutput(renderedText: string): { jsonBody: string; trailer: string } {
  const idx = renderedText.search(TRAILER_SPLIT_RE);
  if (idx === -1) return { jsonBody: renderedText, trailer: '' };
  return { jsonBody: renderedText.slice(0, idx), trailer: renderedText.slice(idx) };
}

export function parseRenderedJsonBody(renderedText: string): unknown {
  const { jsonBody } = splitRenderedOutput(renderedText);
  return JSON.parse(jsonBody);
}
