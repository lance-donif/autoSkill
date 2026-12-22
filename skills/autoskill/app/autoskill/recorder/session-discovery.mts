// Link inventory, keyword link search, and page content/diagram probing for recording sessions.
import { AttachedPage } from './context.mts';
import * as ui from '../replay/ui.mts';
import {
  RecordError,
  activeTabUrl,
  identity,
  isRecord,
  nearestBacktrackHub,
  normUrl,
  readCurrentBrowserUrl,
  recordCandidateHub,
  sameOriginOrHttpsUpgrade,
  saveRec,
  sessionName,
  type CandidateHubItem,
  type JsonRecord,
  type RecordingState,
} from './session-state.mts';

interface AttachedEvalPage {
  evaluate<R, A>(fn: (root: unknown, arg: A) => R, arg?: A): Promise<R>;
}

interface RawLinkItem {
  text: string;
  url: string;
  section?: string;
  hits?: number;
  target: string;
}

interface LinksEvalResult {
  links?: RawLinkItem[];
  searchInput?: string;
  docUrl?: string;
}

interface ProbeDiagramItem {
  selector: string;
  tag: string;
  heading: string;
  width: number;
  height: number;
  text_preview: string;
}

interface ProbeEvalResult {
  title: string;
  h1: string;
  doc?: JsonRecord;
  hits: string[];
  direct_misses?: string[];
  prior_misses?: string[];
  diagrams: ProbeDiagramItem[];
  diagram_selectors: string[];
  misses?: string[];
  matched?: boolean;
  backtrack_url?: string;
  remaining_candidates?: string[];
  hint?: string;
}

function linkInventory(rec: RecordingState, args: string[], entry: string): Promise<unknown> {
  const first = args[0] ?? '';
  const offset = args.length ? (/^\d+$/.test(first) ? Number.parseInt(first, 10) : -1) : 0;
  if (args.length > 1 || offset < 0 || offset > 0x7fffffff) throw new RecordError('用法：browser links --inventory [非负偏移量]');
  return AttachedPage.open(
    sessionName(),
    rec,
    (attached: AttachedEvalPage) => attached.evaluate(
      // Browser-context evaluation callback; DOM types are not in ES2024 node lib.
      ((root: JsonRecord, [entryUrl, startOffset]: [string, number]) => {
        const doc = (root.ownerDocument || root) as JsonRecord;
        const win = doc.defaultView as JsonRecord | null | undefined;
        const cssEscape = (win?.CSS as JsonRecord | undefined)?.escape as ((s: string) => string) | undefined;
        const esc = (s: string): string => (cssEscape ? cssEscape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
        const page = new URL(String(doc.URL));
        const baseUrlObj = entryUrl ? new URL(entryUrl) : page;
        const isSameOriginOrHttps = (cand: URL, base: URL): boolean => cand.origin === base.origin
          || (base.protocol === 'http:' && !base.port && cand.protocol === 'https:' && !cand.port && cand.hostname === base.hostname);
        const eligible: Array<{ link: JsonRecord; url: string }> = [];
        const excluded = { not_actionable: 0, non_navigation: 0, same_document: 0, outside_origin: 0 };
        const qsa = root.querySelectorAll as (sel: string) => Iterable<JsonRecord>;
        const getComputedStyle = win?.getComputedStyle as (el: JsonRecord) => JsonRecord;
        for (const link of qsa.call(root, 'a[href]')) {
          const style = getComputedStyle(link);
          const rects = (link.getClientRects as () => { length: number })();
          const closest = link.closest as (sel: string) => unknown;
          const checkVis = link.checkVisibility as ((opts: JsonRecord) => boolean) | undefined;
          if (!rects.length || style.visibility !== 'visible'
            || style.pointerEvents === 'none' || closest.call(link, '[inert],[aria-disabled="true"]')
            || checkVis?.call(link, { opacityProperty: true }) === false) {
            excluded.not_actionable += 1;
            continue;
          }
          const getAttr = link.getAttribute as (name: string) => string | null;
          const hasAttr = link.hasAttribute as (name: string) => boolean;
          if (!(getAttr.call(link, 'href') ?? '').trim() || hasAttr.call(link, 'download') || !['http:', 'https:'].includes(String(link.protocol))) {
            excluded.non_navigation += 1;
            continue;
          }
          if (!isSameOriginOrHttps(link as unknown as URL, baseUrlObj)) excluded.outside_origin += 1;
          else if (link.origin === page.origin && link.pathname === page.pathname && link.search === page.search) excluded.same_document += 1;
          else {
            eligible.push({ link, url: String(link.href) });
          }
        }
        const targetFn = (link: JsonRecord): string => {
          const getAttr = link.getAttribute as (name: string) => string | null;
          const selector = 'a[href="' + esc(getAttr.call(link, 'href') ?? '') + '"]';
          if ((root.querySelectorAll as (sel: string) => { length: number })(selector).length === 1) return 'css=' + selector;
          const path: string[] = [];
          for (let el: JsonRecord | null | undefined = link; el && (el.parentNode as JsonRecord | undefined)?.children; el = el.parentElement as JsonRecord | null | undefined) {
            const parentChildren = (el.parentNode as JsonRecord).children as ArrayLike<unknown>;
            const index = Array.prototype.indexOf.call(parentChildren, el) + 1;
            path.unshift((el === link ? selector : esc(String(el.localName))) + ':nth-child(' + index + ')');
          }
          return 'css=' + path.join(' > ');
        };
        const links = eligible.slice(startOffset, startOffset + 40).map(({ link, url }) => {
          const getAttr = link.getAttribute as (name: string) => string | null;
          // biome-ignore lint/performance/useDomNodeTextContent: rendered visible link label required
          const rawText = String(link.innerText ?? '').trim() || getAttr.call(link, 'aria-label') || String(link.title ?? '');
          return {
            text: rawText.trim().slice(0, 160),
            url,
            target: targetFn(link),
          };
        });
        const visibleLinks = eligible.length + excluded.non_navigation + excluded.same_document + excluded.outside_origin;
        return {
          document_url: doc.URL, visible_links: visibleLinks, total: eligible.length, excluded,
          offset: startOffset, links, unique_targets: new Set(eligible.map((item) => item.url)).size,
          next_offset: startOffset + links.length < eligible.length ? startOffset + links.length : null,
        };
      }) as (root: unknown, arg: [string, number]) => unknown,
      [entry, offset],
    ),
  );
}

export async function recordingLinks(
  rec: RecordingState,
  terms: string[],
  { baseUrl = '' }: { baseUrl?: string } = {},
): Promise<JsonRecord> {
  if (terms[0] === '--inventory') return (await linkInventory(rec, terms.slice(1), rec.approved_entry || baseUrl)) as JsonRecord;
  if (!terms.length) throw new RecordError('links 需要关键词，例如 browser links 订单；清点入口用 browser links --inventory');
  const evaluated = await (AttachedPage.open(
    sessionName(),
    rec,
    (attached: AttachedEvalPage) => attached.evaluate(
      ((root: JsonRecord, words: string[]) => {
        const doc = (root.ownerDocument || root) as JsonRecord;
        const win = doc.defaultView as JsonRecord | null | undefined;
        const cssEscape = (win?.CSS as JsonRecord | undefined)?.escape as ((s: string) => string) | undefined;
        const esc = (s: string): string => (cssEscape ? cssEscape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
        const qsa = root.querySelectorAll as (sel: string) => Iterable<JsonRecord>;
        const links = Array.from(qsa.call(root, 'a[href]')).flatMap((a) => {
          const getAttr = a.getAttribute as (name: string) => string | null;
          // biome-ignore lint/performance/useDomNodeTextContent: rendered visible link label required
          const label = String(a.innerText || getAttr.call(a, 'aria-label') || a.title || '').trim();
          const rects = (a.getClientRects as () => { length: number })();
          if (!label || !rects.length) return [];
          const hay = (label + ' ' + String(a.pathname) + ' ' + String(a.search || '')).toLowerCase();
          const hits = words.filter((word) => hay.includes(word.toLowerCase())).length;
          if (!hits) return [];
          const closest = a.closest as (sel: string) => JsonRecord | null;
          const secEl = closest.call(a, 'section,nav,aside,div');
          const secHeading = secEl ? (secEl.querySelector as (sel: string) => JsonRecord | null)('h1,h2,h3,h4,.title') : null;
          const sec = String(secHeading?.textContent ?? '').trim().slice(0, 60);
          return [{ text: label.slice(0, 160), url: String(a.href), section: sec, hits, target: 'css=a[href=' + JSON.stringify(getAttr.call(a, 'href')) + ']' }];
        });
        const searchCandidates = qsa.call(
          root,
          'input[type="search"], [role="searchbox"], input[name="s"], input[name*="search" i], '
          + 'input[name*="keyword" i], input[name*="query" i], input[id*="search" i], '
          + 'input[placeholder*="搜索"], input[placeholder*="查找"], input[placeholder*="search" i]',
        );
        let searchInput = '';
        for (const el of searchCandidates) {
          const rects = (el.getClientRects as () => { length: number })();
          if (!rects.length || el.disabled || el.readOnly) continue;
          const getAttr = el.getAttribute as (name: string) => string | null;
          if (el.id && (root.querySelectorAll as (sel: string) => { length: number })('#' + esc(String(el.id))).length === 1) searchInput = 'css=#' + esc(String(el.id));
          else if (getAttr.call(el, 'name')) searchInput = 'css=' + String(el.localName) + '[name=' + JSON.stringify(getAttr.call(el, 'name')) + ']';
          else if (getAttr.call(el, 'placeholder')) searchInput = 'css=' + String(el.localName) + '[placeholder=' + JSON.stringify(getAttr.call(el, 'placeholder')) + ']';
          else if (getAttr.call(el, 'type') === 'search') searchInput = 'css=input[type="search"]';
          else {
            searchInput = 'css=[role="searchbox"]';
          }
          break;
        }
        return { links, searchInput, docUrl: String(doc.URL || '') };
      }) as (root: unknown, arg: string[]) => RawLinkItem[] | LinksEvalResult,
      terms,
    ),
  ) as Promise<RawLinkItem[] | LinksEvalResult>);
  const rawLinks = Array.isArray(evaluated) ? evaluated : (evaluated?.links ?? []);
  const searchInput = Array.isArray(evaluated) ? '' : String(evaluated?.searchInput || '');
  const curUrl = (!Array.isArray(evaluated) && evaluated?.docUrl) || activeTabUrl(rec) || readCurrentBrowserUrl();
  const entry = rec.approved_entry;
  const visited = new Set((rec.visited_urls ?? []).map((u) => normUrl(u)));
  const filtered = rawLinks
    .filter((link) => /^https?:\/\//i.test(link.url) && (!entry || sameOriginOrHttpsUpgrade(link.url, entry)))
    .map((link) => ({ ...link, visited: visited.has(normUrl(link.url)) }));
  filtered.sort((a, b) => Number(a.visited) - Number(b.visited) || (b.hits ?? 1) - (a.hits ?? 1) || a.text.length - b.text.length);
  const capped = filtered.slice(0, 40).map(({ hits: _hits, ...rest }) => rest);
  const unvisitedCount = capped.filter((item) => !item.visited).length;
  const visitedCount = capped.length - unvisitedCount;
  if (unvisitedCount >= 2 || (capped.length >= 2 && unvisitedCount >= 1)) {
    recordCandidateHub(rec, curUrl, capped as CandidateHubItem[]);
  }
  const backtrack = unvisitedCount === 0 ? nearestBacktrackHub(rec, curUrl) : null;
  let hint = '';
  if (unvisitedCount === 0) {
    if (!capped.length) {
      if (searchInput) {
        hint = `当前页未找到匹配链接；检测到站内搜索框（${searchInput}），请优先执行 qa act --fill '${searchInput}' --value '<核心词>' 再 qa act --press Enter 搜索`;
        if (backtrack) hint += `，或执行 qa act --open ${backtrack.url} 返回上一候选页`;
      } else if (backtrack) {
        hint = `当前页未找到匹配链接；可执行 qa act --open ${backtrack.url} 返回上一候选页尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}），或精简核心词重试`;
      } else {
        const backEntry = entry && normUrl(curUrl) !== normUrl(entry) ? `，或执行 browser open ${entry} 返回授权入口` : '';
        hint = `当前页未找到匹配链接；请用精简核心词重试或运行 browser snapshot 查找站内搜索框${backEntry}`;
      }
    } else if (backtrack) {
      hint = `当前页匹配链接均已访问，可执行 qa act --open ${backtrack.url} 返回上一候选页继续尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}）`;
    } else if (searchInput) {
      hint = `当前页匹配链接均已访问；可使用站内搜索框（${searchInput}）搜索核心词${entry ? `，或执行 browser open ${entry} 返回授权入口尝试其他栏目` : ''}`;
    } else if (entry) {
      hint = `当前页匹配链接均已访问，建议执行 browser open ${entry} 返回授权入口尝试其他栏目`;
    }
  }
  return {
    links: capped, unvisited_count: unvisitedCount, visited_count: visitedCount,
    ...(searchInput ? { search_input: searchInput } : {}),
    ...(backtrack ? { backtrack_url: backtrack.url, remaining_candidates: backtrack.remaining.map((c) => c.text) } : {}),
    ...(hint ? { hint } : {}),
  };
}

export async function probePage(rec: RecordingState, terms: string[]): Promise<JsonRecord> {
  if (!terms.length) throw new RecordError('probe 需要至少一个目标短语，例如 browser probe 标题 流程图');
  const preUrl = normUrl(activeTabUrl(rec) || readCurrentBrowserUrl());
  const preScopeKey = rec.context?.length ? `${preUrl}#${JSON.stringify(rec.context)}` : preUrl;
  const priorUnmet = Array.isArray(rec.unmet_probes?.[preScopeKey]) ? rec.unmet_probes[preScopeKey] : [];
  let info: ProbeEvalResult;
  try {
    info = await (AttachedPage.open(
      sessionName(),
      rec,
      (attached: AttachedEvalPage) => attached.evaluate(
        ((root: JsonRecord, [phrases, priorList]: [string[], string[]]) => {
          const doc = (root.ownerDocument || root) as JsonRecord;
          const win = doc.defaultView as JsonRecord | null | undefined;
          const cssEscape = (win?.CSS as JsonRecord | undefined)?.escape as ((s: string) => string) | undefined;
          const esc = (s: string): string => (cssEscape ? cssEscape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
          const body = root.nodeType === 9
            ? String((root.body as JsonRecord | undefined)?.innerText ?? '')
            : Array.from(root.children as ArrayLike<JsonRecord>, (el) => String(el.innerText || el.textContent || '')).join('\n');
          const lower = body.toLowerCase();
          const hits = phrases.filter((t) => lower.includes(t.toLowerCase()));
          const directMisses = phrases.filter((t) => !lower.includes(t.toLowerCase()));
          const stillUnmetPrior = (priorList || []).filter((t) => !lower.includes(String(t).toLowerCase()));
          const diagrams: ProbeDiagramItem[] = [];
          const seenSel = new Set<string>();
          const buildSelector = (el: JsonRecord): string => {
            const parts: string[] = [];
            for (let item: JsonRecord | null | undefined = el; item && item !== root; item = item.parentElement as JsonRecord | null | undefined) {
              const id = item.id ? '#' + esc(String(item.id)) : '';
              if (id && (root.querySelectorAll as (sel: string) => { length: number })(id).length === 1) {
                parts.unshift(id);
                break;
              }
              const siblings = Array.from((item.parentNode as JsonRecord).children as ArrayLike<JsonRecord>).filter((c) => c.tagName === item.tagName);
              parts.unshift(esc(String(item.localName)) + ':nth-of-type(' + (siblings.indexOf(item) + 1) + ')');
            }
            return parts.join(' > ');
          };
          const pushDiagram = (node: JsonRecord, headingText: string): void => {
            const rect = (node.getBoundingClientRect as () => { width: number; height: number })();
            if (rect.width < 80 || rect.height < 40) return;
            const sel = buildSelector(node);
            if (seenSel.has(sel)) return;
            seenSel.add(sel);
            const getAttr = node.getAttribute as (name: string) => string | null;
            const preview = String(getAttr.call(node, 'alt') || getAttr.call(node, 'title') || node.textContent || '')
              .trim()
              .replace(/\s+/g, ' ')
              .slice(0, 120);
            diagrams.push({
              selector: sel, tag: String(node.tagName).toLowerCase(), heading: headingText.slice(0, 80),
              width: Math.round(rect.width), height: Math.round(rect.height), text_preview: preview,
            });
          };
          const diagramHintRe = /流程|架构|示意|原理|结构|图|diagram|flow|architecture/i;
          const qsa = root.querySelectorAll as (sel: string) => Iterable<JsonRecord>;
          for (const h of qsa.call(root, 'h1,h2,h3,h4,p,strong')) {
            const headingText = String(h.textContent || '').trim();
            const lowerH = headingText.toLowerCase();
            if (!headingText || (!phrases.some((t) => lowerH.includes(t.toLowerCase())) && !diagramHintRe.test(headingText))) continue;
            let sib = h.nextElementSibling as JsonRecord | null | undefined;
            for (let i = 0; i < 5 && sib && diagrams.length < 5; i += 1, sib = sib.nextElementSibling as JsonRecord | null | undefined) {
              const sibTag = String(sib.tagName).toLowerCase();
              const candidates = ['svg', 'pre', 'img', 'canvas'].includes(sibTag)
                ? [sib]
                : Array.from((sib.querySelectorAll as (sel: string) => Iterable<JsonRecord>)('svg,img,pre,canvas'));
              for (const node of candidates) {
                pushDiagram(node, headingText);
                if (diagrams.length >= 5) break;
              }
            }
            if (diagrams.length >= 5) break;
          }
          const qs = root.querySelector as (sel: string) => JsonRecord | null;
          const heading = qs.call(root, 'main h1, article h1, #content h1') || qs.call(root, 'h1');
          const h1 = String(heading?.textContent || '').trim().slice(0, 160);
          if (hits.length > 0 && diagrams.length === 0) {
            const container = qs.call(root, 'article, main, #content') || root;
            for (const node of (container.querySelectorAll as (sel: string) => Iterable<JsonRecord>)('svg,img,pre,canvas')) {
              pushDiagram(node, h1);
              if (diagrams.length >= 5) break;
            }
          }
          return {
            title: String(doc.title || '').trim(), h1,
            doc: { url: doc.URL, is_main_frame: win === win?.top, scope: root.nodeType === 11 ? 'shadow' : 'document' },
            hits, direct_misses: directMisses, prior_misses: stillUnmetPrior, diagrams, diagram_selectors: diagrams.map((d) => d.selector),
          };
        }) as (root: unknown, arg: [string[], string[]]) => ProbeEvalResult,
        [terms, priorUnmet],
      ),
    ) as Promise<ProbeEvalResult>);
  } catch (error: unknown) {
    if (error instanceof ui.StepError) {
      throw new RecordError(
        `${error.message}；当前定位上下文可能已失效，请运行 browser context top 或 browser context parent 后重新 browser snapshot`,
        { code: 'context_stale', details: { recovery: 'browser context top', alternative: 'browser context parent' } },
      );
    }
    throw error;
  }
  if (info.doc && isRecord(info.doc)) info.doc.tab = identity(rec).tab;
  const entry = rec.approved_entry;
  const docUrl = typeof info.doc?.url === 'string' ? info.doc.url : '';
  const curUrl = normUrl(docUrl || activeTabUrl(rec) || readCurrentBrowserUrl());
  const scopeKey = rec.context?.length ? `${curUrl}#${JSON.stringify(rec.context)}` : curUrl;
  const effectiveMisses = [...(info.direct_misses ?? [])];
  const priorMisses = curUrl === preUrl ? (info.prior_misses ?? []) : [];
  for (const missed of priorMisses) {
    if (!effectiveMisses.some((item) => item.toLowerCase() === String(missed).toLowerCase())) effectiveMisses.push(missed);
  }
  Reflect.deleteProperty(info, 'direct_misses');
  if (!priorMisses.length) Reflect.deleteProperty(info, 'prior_misses');
  info.misses = effectiveMisses;
  info.matched = effectiveMisses.length === 0;
  if (!rec.unmet_probes || typeof rec.unmet_probes !== 'object') rec.unmet_probes = {};
  if (effectiveMisses.length > 0) rec.unmet_probes[scopeKey] = effectiveMisses;
  else {
    Reflect.deleteProperty(rec.unmet_probes, scopeKey);
  }
  rec.last_probe = { url: curUrl, matched: Boolean(info.matched), misses: [...effectiveMisses] };
  saveRec(rec);
  const backtrack = !info.matched ? nearestBacktrackHub(rec, curUrl) : null;
  if (backtrack) {
    info.backtrack_url = backtrack.url;
    info.remaining_candidates = backtrack.remaining.map((c) => c.text);
  }
  if (info.matched) {
    info.hint = '已命中全部目标短语，可执行 check contains body <短语> 与 browser screenshot <图表选择器> 完成正式校验';
  } else {
    const recovery = backtrack
      ? `请执行 qa act --open ${backtrack.url} 返回上一候选页继续尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}）`
      : `请换候选链接${entry ? `或 browser open ${entry} 返回入口` : ''}`;
    info.hint = priorMisses.length > 0 && (effectiveMisses.length === priorMisses.length)
      ? `本页仍未命中此前核对的原目标短语 ${JSON.stringify(priorMisses)}，已拦截在本页直接 check；禁止改写原验收词在近似页通过，${recovery}`
      : `本页未命中 ${JSON.stringify(info.misses)}，已拦截在本页直接 check；禁止改写原验收预期，${recovery}`;
  }
  return info as unknown as JsonRecord;
}
