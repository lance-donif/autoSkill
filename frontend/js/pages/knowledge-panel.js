import { Component, h } from '../../vendor/preact-10.29.1.js';
import markdownIt from '../../vendor/markdown-it-15.0.3.mjs';
import { api, apiUrl, beforeRouteChange, deleteSelection, go, href, refresh, toast } from '../core.js';
import { confirm } from '../ui.js';
import { Glyph } from '../ui-components.js';

const STARTER_FILES = ['index.md', 'glossary.md', 'routes.md', 'quirks.md'];
const KNOWLEDGE_TITLES = {
  'index.md': '知识总览',
  'glossary.md': '名词词典',
  'routes.md': '页面路径',
  'quirks.md': '系统坑点',
  'business-rules.md': '业务规则',
  'data-dictionary.md': '数据字典',
  'historical-defects.md': '历史缺陷',
  'test-accounts.md': '测试账号',
  'test-data-rules.md': '测试数据规则',
  'user-roles.md': '用户角色',
  'inventory.md': '功能清单',
  'coverage.md': '覆盖矩阵',
  'regression-hints.md': '回归提示',
};
const raw = (item) => item?.name.split('/')[0].toLowerCase() === 'raw';
const markdown = (name) => name.toLowerCase().endsWith('.md');
const isAsciiSlug = (text) => /^[A-Za-z0-9_.-]+$/.test(text);

function extractLeadingHeading(text) {
  if (typeof text !== 'string') return '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.startsWith('# ') ? trimmed.slice(2).trim() : '';
  }
  return '';
}

function stripLeadingHeading(text) {
  if (typeof text !== 'string') return text;
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first === -1 || !lines[first].trim().startsWith('# ')) return text;
  let rest = first + 1;
  while (rest < lines.length && lines[rest].trim() === '') rest += 1;
  return lines.slice(rest).join('\n');
}

function displayTitle(item, content) {
  if (!item) return '';
  const leaf = item.name.split('/').pop();
  if (raw(item)) return leaf;
  const heading = markdown(item.name) ? extractLeadingHeading(content) : '';
  if (heading && !isAsciiSlug(heading)) return heading;
  if (item.title && !isAsciiSlug(item.title)) return item.title.replace(/^Replay failed:\s*/i, '回放失败：');
  return KNOWLEDGE_TITLES[leaf.toLowerCase()] || (markdown(leaf) ? leaf.slice(0, -3) : leaf);
}

function folderLabel(name) {
  return name.toLowerCase() === 'raw' ? '原始资料' : name;
}
let activePanel;

export function canRefresh() { return !activePanel?.state.editing; }

function fileTree(items) {
  const order = new Map(STARTER_FILES.map((name, index) => [name, index]));
  const priority = (item) => order.get(item.name) ?? STARTER_FILES.length;
  const files = items.toSorted((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name, 'zh-CN'));
  const root = new Map();
  for (const item of files) {
    const parts = item.name.split('/');
    const leaf = parts.pop();
    let branch = root;
    for (const name of parts) {
      if (!branch.has(name)) branch.set(name, { children: new Map(), ids: new Set() });
      const node = branch.get(name);
      node.ids.add(item.id);
      branch = node.children;
    }
    branch.set(leaf, { item });
  }
  return root;
}

function FileTree({ tree, activeId, disabled, filtering, onSelect }) {
  return h('ul', null, [...tree].map(([name, { children, ids, item }]) => h('li', { key: item ? item.id : name },
    children
      ? h('details', { open: name.toLowerCase() !== 'raw' || filtering || ids?.has(activeId) },
        h('summary', null, folderLabel(name)), h(FileTree, { tree: children, activeId, disabled, filtering, onSelect }))
      : h('button', {
        type: 'button', disabled, 'aria-current': item.id === activeId ? 'true' : undefined,
        title: displayTitle(item), onClick: () => onSelect(item),
      }, displayTitle(item)))));
}

function relatedFile(source, target, byName) {
  try {
    const root = 'https://knowledge.invalid/';
    const from = root + source.split('/').map(encodeURIComponent).join('/');
    const url = new URL(target, from);
    if (url.origin !== new URL(root).origin || target.startsWith('#')) return null;
    const resolvedPath = decodeURIComponent(url.pathname.slice(1));
    return byName.get(resolvedPath) ?? null;
  } catch {
    return null;
  }
}

const parser = markdownIt({ html: false });
function headingSlug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '').replace(/\s+/g, '-');
}

function nestedHeading(tokens, index, options, environment, renderer) {
  const token = tokens[index];
  if (token.type === 'heading_open') {
    const children = tokens[index + 1].children || [];
    const text = children.filter(({ type }) => ['text', 'code_inline', 'image'].includes(type)).map(({ content }) => content).join('');
    const base = headingSlug(text) || 'heading';
    let slug = base;
    let suffix = 1;
    while (environment.ids.has(slug)) slug = base + '-' + suffix++;
    environment.ids.add(slug);
    token.attrSet('id', 'knowledge-' + slug);
  }
  token.tag = 'h' + Math.min(6, Number(token.tag[1]) + 2);
  return renderer.renderToken(tokens, index, options);
}
parser.renderer.rules.heading_open = nestedHeading;
parser.renderer.rules.heading_close = nestedHeading;
parser.renderer.rules.image = (tokens, index) => parser.utils.escapeHtml(tokens[index].content);
parser.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const item = relatedFile(environment.source, token.attrGet('href'), environment.byName);
  if (item) {
    token.attrSet('data-knowledge-id', item.id);
    token.attrSet('href', href('project-materials', { project: environment.project, file_id: item.id }));
  }
  return renderer.renderToken(tokens, index, options);
};

class FilePreview extends Component {
  shouldComponentUpdate(next) {
    return ['item', 'text', 'items', 'project', 'onSelect'].some((key) => this.props[key] !== next[key]);
  }

  render({ item, text, items, project, onSelect }) {
    if (!item.text) return null;
    if (!markdown(item.name)) return h('pre', { class: 'knowledge-preview' }, text);
    const byId = new Map(items.map((entry) => [entry.id, entry]));
    const byName = new Map(items.map((entry) => [entry.name, entry]));
    const body = stripLeadingHeading(text);
    const html = parser.render(body, { source: item.name, project, byName, ids: new Set() });
    const onClick = (event) => {
      const link = event.target.closest('a');
      if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (link.dataset.knowledgeId) {
        event.preventDefault();
        onSelect(byId.get(link.dataset.knowledgeId));
        return;
      }
      const fragment = link.getAttribute('href');
      if (fragment?.startsWith('#')) {
        event.preventDefault();
        let slug = fragment.slice(1);
        try { slug = decodeURIComponent(slug); } catch { return; }
        const heading = document.getElementById('knowledge-' + slug);
        if (event.currentTarget.contains(heading)) heading.scrollIntoView({ block: 'start' });
      }
    };
    return h('div', { class: 'knowledge-preview', onClick, dangerouslySetInnerHTML: { __html: html } });
  }
}

function FileEditor({ item, text, busy, error, onSave, onCancel, onDirty }) {
  return h('form', { class: 'stack knowledge-editor', onSubmit: onSave,
    onInput: ({ currentTarget: { elements } }) => onDirty(elements.file.value !== (item?.name || '') || elements.content.value !== text) },
    h('div', { class: 'field' }, h('label', { for: 'knowledge-file' }, '文件名'),
      h('input', { id: 'knowledge-file', class: 'input', name: 'file', required: true, readOnly: !!item || busy,
        defaultValue: item?.name ?? '', placeholder: '例如 订单/退款规则.md' })),
    h('div', { class: 'field' }, h('label', { for: 'knowledge-content' }, '内容'),
      h('textarea', { id: 'knowledge-content', class: 'input mono', name: 'content', rows: 17, defaultValue: text, readOnly: busy })),
    error && h('p', { class: 'error', role: 'alert' }, error),
    h('div', { class: 'row wrap' },
      h('button', { type: 'submit', class: 'btn primary', disabled: busy }, '保存'),
      h('button', { type: 'button', class: 'btn', disabled: busy, onClick: onCancel }, '取消')));
}

function preferredFile(items, preferredId) {
  return (preferredId ? items.find((item) => item.id === preferredId) : null)
    ?? items.find((item) => item.name === 'index.md')
    ?? items[0];
}

function summarizeHints(inventory, gaps) {
  const pages = Array.isArray(inventory?.pages) ? inventory.pages : [];
  const featureCount = pages.reduce((sum, page) => sum + (Array.isArray(page.features) ? page.features.length : 0), 0)
    || (Array.isArray(inventory?.features) ? inventory.features.length : 0);
  const gapItems = Array.isArray(gaps?.gaps?.items)
    ? gaps.gaps.items
    : (Array.isArray(gaps?.items)
      ? gaps.items
      : (Array.isArray(gaps?.gaps)
        ? gaps.gaps
        : (Array.isArray(gaps) ? gaps : [])));
  const topGaps = gapItems.slice(0, 3);
  return { pageCount: pages.length, featureCount, gapCount: gapItems.length, topGaps };
}

function VerifiedHintsBanner({ projectId, hints }) {
  if (!hints || (!hints.pageCount && !hints.featureCount && !hints.gapCount)) return null;
  return h('section', { class: 'card card-body', style: 'margin-bottom:16px', 'aria-label': '已验证清单与回归提示' },
    h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' },
      h('span', { class: 'tag accent' }, h(Glyph, { name: 'spark' }), '已验证清单与回归提示'),
      hints.pageCount > 0 && h('span', { class: 'tag' }, `${hints.pageCount} 个页面`),
      hints.featureCount > 0 && h('span', { class: 'tag' }, `${hints.featureCount} 个功能点`),
      hints.gapCount > 0 && h('span', { class: 'status blocked' }, `${hints.gapCount} 项回归/覆盖缺口`),
      h('span', { class: 'grow' }),
      h('a', { class: 'btn sm', href: href('inventory', { project: projectId }) }, h(Glyph, { name: 'table' }), '查看功能清单'),
      h('a', { class: 'btn sm', href: href('coverage', { project: projectId }) }, h(Glyph, { name: 'spark' }), '查看覆盖矩阵')),
    hints.topGaps.length > 0 && h('div', { class: 'stack', style: 'gap:4px;margin-top:8px' },
      hints.topGaps.map((gap, index) => h('p', { key: gap.id || index, class: 'sub' },
        `[${gap.priority || gap.severity || 'P2'}] ${gap.title || gap.summary || gap.message || '待补齐回归项'}`
        + (gap.recommendation || gap.suggestion ? ` — ${gap.recommendation || gap.suggestion}` : '')))));
}

function formatMetricBadge(label, metric) {
  if (!metric) return h('span', { class: 'tag' }, `${label}：未知`);
  const ratioText = `${metric.numerator}/${metric.denominator}`;
  if (metric.unknown || metric.rate === null || metric.rate === undefined) {
    const why = metric.reason === 'anomaly_halted' ? '异常停报' : '未知';
    return h('span', { class: metric.reason === 'anomaly_halted' ? 'status blocked' : 'tag', title: `来源：${metric.source || ''}` }, `${label}：${why}（${ratioText}）`);
  }
  return h('span', { class: 'tag', title: `来源：${metric.source || ''}` }, `${label}：${ratioText}`);
}

function KnowledgeMetricsCard({ metrics, metricsError, onRecompute }) {
  if (metricsError) {
    return h('section', { class: 'card card-body', style: 'margin-bottom:16px', 'aria-label': '知识贡献指标' },
      h('p', { class: 'error', role: 'alert' }, `知识贡献指标读取失败：${metricsError}`));
  }
  if (!metrics) return null;
  const halted = metrics.status === 'anomaly_halted' || metrics.reconciliation?.halted;
  const statusLabel = halted ? '异常停报' : (metrics.status === 'unknown' ? '未知' : '正常');
  return h('section', { class: 'card card-body', style: 'margin-bottom:16px', 'aria-label': '知识贡献指标' },
    h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' },
      h('span', { class: halted ? 'status blocked' : 'tag accent' }, `知识贡献（${metrics.period || ''}）：${statusLabel}`),
      formatMetricBadge('检索率', metrics.retrieval_rate),
      formatMetricBadge('命中率', metrics.hit_rate),
      formatMetricBadge('采纳率', metrics.adoption_rate),
      formatMetricBadge('执行关联', metrics.execution_linkage_rate),
      h('span', { class: 'sub' }, `来源：${metrics.source || 'autoskill_knowledge_usage'}`),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn sm', onClick: onRecompute }, '重算')));
}

export class KnowledgePanel extends Component {
  constructor(props) {
    super(props);
    const items = props.data.items.filter((item) => item.category === 'knowledge');
    this.state = {
      items, item: preferredFile(items, props.initialFileId), document: null, editing: '', dirty: false,
      query: '', matches: null, searchError: '', error: '', busy: false, hints: null,
      metrics: null, metricsError: '',
    };
  }

  get endpoint() {
    return '/project-materials/' + encodeURIComponent(this.props.data.project.id) + '/knowledge';
  }

  componentDidMount() {
    activePanel = this;
    this.address = location.hash;
    this.stopGuard = beforeRouteChange(() => {
      if (!this.mayDiscard()) {
        history.replaceState(history.state, '', this.address);
        return false;
      }
      this.address = location.hash;
      this.setState({ editing: '', dirty: false });
    });
    void this.read(this.state.item);
    void this.loadHints();
    void this.loadMetrics(false);
  }

  componentDidUpdate(previous) {
    if (previous.data === this.props.data || this.state.editing) return;
    const items = this.props.data.items.filter((item) => item.category === 'knowledge');
    const item = preferredFile(items, this.state.item?.id);
    const changed = item?.id !== this.state.item?.id || item?.sha256 !== this.state.item?.sha256;
    this.setState(changed ? { items, item, document: null } : { items, item });
    if (changed) void this.read(item);
    if (this.state.query) this.search(this.state.query);
    if (previous.data.project.id !== this.props.data.project.id) {
      void this.loadHints();
      void this.loadMetrics(false);
    }
  }

  componentWillUnmount() {
    activePanel = null;
    this.stopGuard();
    this.readRequest?.abort();
    this.searchRequest?.abort();
    this.hintsRequest?.abort();
    this.metricsRequest?.abort();
    clearTimeout(this.searchTimer);
    this.closed = true;
  }

  loadMetrics = async (recompute) => {
    this.metricsRequest?.abort();
    const request = new AbortController();
    this.metricsRequest = request;
    const encoded = encodeURIComponent(this.props.data.project.id);
    const url = recompute
      ? `/projects/${encoded}/knowledge/metrics?recompute=1`
      : `/projects/${encoded}/knowledge/metrics`;
    try {
      const data = await api(url, { signal: request.signal });
      if (!request.signal.aborted && !this.closed) {
        this.setState({ metrics: data, metricsError: '' });
      }
    } catch (error) {
      if (request.signal.aborted || this.closed) return;
      if (error.status === 409 && error.body && typeof error.body === 'object') {
        this.setState({ metrics: error.body, metricsError: '' });
      } else {
        this.setState({ metrics: null, metricsError: error.message || 'unknown_error' });
      }
    }
  };

  loadHints = async () => {
    this.hintsRequest?.abort();
    const request = new AbortController();
    this.hintsRequest = request;
    const encoded = encodeURIComponent(this.props.data.project.id);
    const [inventory, gaps] = await Promise.all([
      api(`/projects/${encoded}/inventory`, { signal: request.signal }).catch(() => null),
      api(`/projects/${encoded}/coverage/gaps`, { signal: request.signal }).catch(() => null),
    ]);
    if (!request.signal.aborted && !this.closed) {
      this.setState({ hints: summarizeHints(inventory, gaps) });
    }
  };

  mayDiscard = () => !this.state.dirty || window.confirm('放弃未保存的修改？');

  select = (item) => {
    if (!item || (!this.state.editing && item.id === this.state.item?.id) || !this.mayDiscard()) return;
    this.setState({ item, document: null, editing: '', dirty: false, error: '' });
    void this.read(item);
  };

  cancel = () => {
    if (!this.mayDiscard()) return;
    this.setState({ editing: '', dirty: false, error: '' }, refresh);
  };

  read = async (item) => {
    this.readRequest?.abort();
    if (!item?.text || !item?.id) return;
    const request = new AbortController();
    this.readRequest = request;
    try {
      const document = await api(this.endpoint + '/' + encodeURIComponent(item.id) + '?all=1', { signal: request.signal });
      if (!request.signal.aborted) this.setState({ document });
    } catch (error) {
      if (!request.signal.aborted) this.setState({ error: error.message });
    }
  };

  search = (value) => {
    this.searchRequest?.abort();
    clearTimeout(this.searchTimer);
    this.setState({ query: value, matches: null, searchError: '' });
    const term = value.trim();
    if (!term) return;
    const search = new AbortController();
    this.searchRequest = search;
    const project = encodeURIComponent(this.props.data.project.id);
    this.searchTimer = setTimeout(async () => {
      try {
        const result = await api('/projects/' + project + '/knowledge-search?q=' + encodeURIComponent(term), { signal: search.signal });
        const rawItems = Array.isArray(result?.items) ? result.items : (Array.isArray(result?.matches) ? result.matches : []);
        if (!search.signal.aborted) this.setState({ matches: new Set(rawItems.map((item) => item.id)) });
      } catch (error) {
        if (!search.signal.aborted) this.setState({ searchError: error.message });
      }
    }, 180);
  };

  save = async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = String(form.get('file')).trim();
    if (!markdown(file)) {
      this.setState({ error: '知识文件名需要以 .md 结尾' });
      return;
    }
    const content = String(form.get('content'));
    const isEdit = this.state.editing === 'edit';
    const previous = isEdit ? (this.state.document?.content_revision ?? this.state.item?.sha256 ?? null) : null;
    this.setState({ busy: true, error: '' });
    try {
      const identity = this.props.data.workspace_identity;
      const query = identity ? '?' + new URLSearchParams({ expected_workspace: identity }) : '';
      const item = isEdit
        ? await api(this.endpoint + '/' + encodeURIComponent(this.state.item.id) + query, {
          method: 'PUT',
          body: { content, content_revision: previous, expected_hash: previous },
        })
        : await api(this.endpoint + query, {
          method: 'POST',
          body: { name: file, content },
        });
      if (this.closed) return;
      this.setState(({ items }) => ({
        items: [...items.filter((entry) => entry.id !== item.id), item], item, editing: '', dirty: false,
        document: { id: item.id, file: 'knowledge/' + item.name, content: item.content ?? content, content_revision: item.content_revision ?? item.sha256 },
      }));
      this.search(this.state.query);
      toast('知识已保存');
    } catch (error) {
      if (!this.closed) {
        const displayMsg = (error.conflict || error.status === 409 || error.notImplemented || error.status === 501)
          ? (error.hint || error.message)
          : error.message;
        if (error.conflict || error.status === 409) {
          this.setState({ error: displayMsg });
          toast(displayMsg, { bad: true, action: { label: '刷新', run: () => { this.setState({ editing: '', dirty: false, error: '' }); refresh(); } } });
        } else {
          this.setState({ error: displayMsg });
        }
      }
    } finally {
      if (!this.closed) this.setState({ busy: false });
    }
  };

  remove = async (item) => {
    const data = this.props.data;
    const expectedHash = this.state.document?.content_revision ?? item.content_revision ?? item.sha256;
    const agreed = await confirm({ title: '删除这份知识？', text: item.name, action: '删除', danger: true });
    if (!agreed || this.closed) return;
    this.setState({ busy: true, error: '' });
    try {
      await deleteSelection(
        this.endpoint + '/' + encodeURIComponent(item.id),
        [data],
        { body: { content_revision: expectedHash, expected_hash: expectedHash } },
      );
      if (this.closed) return;
      const items = this.state.items.filter((entry) => entry.id !== item.id);
      this.setState({ items });
      const next = preferredFile(items);
      this.setState({ item: next, document: null });
      await this.read(next);
      toast('已删除');
    } catch (error) {
      if (!this.closed) {
        const displayMsg = (error.conflict || error.status === 409 || error.notImplemented || error.status === 501)
          ? (error.hint || error.message)
          : error.message;
        if (error.conflict || error.status === 409) {
          toast(displayMsg, {
            bad: true,
            action: { label: '刷新', run: () => refresh() },
          });
        } else {
          toast(displayMsg, { bad: true });
        }
      }
    } finally {
      if (!this.closed) this.setState({ busy: false });
    }
  };

  upload = async (event) => {
    const input = event.currentTarget;
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    this.setState({ busy: true });
    const endpoint = this.endpoint;
    try {
      if (!markdown(file.name)) throw new Error('请选择 UTF-8 Markdown 文件');
      if (file.size > 2 * 1024 * 1024) throw new Error('知识文件不能超过 2 MiB');
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      if (this.closed || endpoint !== this.endpoint) return;
      const item = await api(endpoint, { method: 'POST', body: { name: file.name, content } });
      if (this.closed) return;
      this.setState(({ items }) => ({ items: [...items.filter((entry) => entry.id !== item.id), item] }));
      this.select(item);
      toast('资料已上传');
    } catch (error) {
      if (!this.closed) toast(error.message, { bad: true });
    } finally {
      if (!this.closed) this.setState({ busy: false });
    }
  };

  preview(item, document, busy, error) {
    if (!item) return h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'folder' })),
      h('h3', null, '暂无知识文档'));
    const editable = !raw(item) && markdown(item.name);
    const title = displayTitle(item, document?.content);
    return [
      h('div', { class: 'row wrap knowledge-heading' }, h('h2', { class: 'grow' }, title),
        editable && h('button', { class: 'btn', disabled: busy || !document, onClick: () => this.setState({ editing: 'edit' }) }, '编辑'),
        h('a', { class: 'btn', href: typeof item.download_url === 'string' && item.download_url.startsWith('/api/') ? apiUrl(item.download_url) : item.download_url, download: '' }, '下载'),
        !raw(item) && h('button', { class: 'btn danger', disabled: busy, onClick: () => this.remove(item) }, '删除')),
      error && h('p', { class: 'error', role: 'alert' }, error),
      (!item.text || document) ? h(FilePreview, {
        item, text: document?.content, items: this.state.items, project: this.props.data.project.id, onSelect: this.select,
      }) : !error && h('p', { class: 'sub', role: 'status' }, '正在读取文件…'),
    ];
  }

  render({ data, projects }, { items, item, document, editing, query, matches, searchError, error, busy, hints }) {
    const visible = matches ? items.filter((entry) => matches.has(entry.id)) : items;
    const tree = fileTree(visible);
    return [
      h('div', { class: 'page-head knowledge-head' }, h('h1', null, '知识库'),
        h('div', { class: 'page-actions' },
          h('select', { class: 'select', 'aria-label': '知识库项目', value: data.project.id, disabled: busy,
            onChange: (event) => {
              const project = event.currentTarget.value;
              event.currentTarget.value = data.project.id;
              go('project-materials', { project });
            },
          }, projects.map((project) => h('option', { key: project.id, value: project.id }, project.name))),
          h('input', { class: 'input', type: 'search', 'aria-label': '搜索知识', placeholder: '搜索知识',
            value: query, onInput: (event) => this.search(event.currentTarget.value) }),
          h('button', { class: 'btn', disabled: busy || !!editing, onClick: () => this.fileInput.click() }, '上传资料'),
          h('input', { type: 'file', accept: '.md', 'aria-label': '资料文件', hidden: true, ref: (input) => { this.fileInput = input; }, onChange: this.upload }))),
      searchError && h('p', { class: 'error', role: 'alert' }, searchError),
      h(VerifiedHintsBanner, { projectId: data.project.id, hints }),
      h(KnowledgeMetricsCard, { metrics: this.state.metrics, metricsError: this.state.metricsError, onRecompute: () => void this.loadMetrics(true) }),
      h('div', { class: 'knowledge-columns' },
        h('nav', { class: 'card card-body knowledge-tree', 'aria-label': '知识目录' },
          h('div', { class: 'knowledge-tree-head' },
            h('span', { class: 'sub' }, '目录'),
            h('button', {
              type: 'button', class: 'btn sm icon', 'aria-label': '新建文档', title: '新建文档',
              disabled: busy || !!editing, onClick: () => this.setState({ editing: 'new', error: '' }),
            }, h(Glyph, { name: 'plus' }))),
          tree.size ? h(FileTree, { tree, activeId: item?.id, disabled: busy, filtering: !!matches, onSelect: this.select })
            : matches && h('div', { class: 'empty', role: 'status' },
              h('div', { class: 'art' }, h(Glyph, { name: 'folder' })), h('h3', null, '暂无匹配文档'))),
        h('section', { class: 'card card-body knowledge-reader', 'aria-label': '知识文件' },
          editing ? h(FileEditor, {
            item: editing === 'edit' ? item : null, text: editing === 'edit' ? document.content : '',
            busy, error, onSave: this.save, onCancel: this.cancel, onDirty: (dirty) => this.setState({ dirty }),
          }) : this.preview(item, document, busy, error)),
      ),
    ];
  }
}
