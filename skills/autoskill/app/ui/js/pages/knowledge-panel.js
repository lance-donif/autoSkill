import { Component, h, render } from '../../vendor/preact-10.29.1.js';
import markdownIt from '../../vendor/markdown-it-15.0.3.mjs';
import { api, deleteSelection, href, toast } from '../core.js';
import { confirm } from '../ui.js';

const STARTER_FILES = ['index.md', 'glossary.md', 'routes.md', 'quirks.md'];
const raw = (item) => item?.name.split('/')[0].toLowerCase() === 'raw';
const markdown = (name) => name.toLowerCase().endsWith('.md');

function fileTree(items) {
  const order = new Map(STARTER_FILES.map((name, index) => [name, index]));
  const priority = (item) => order.get(item.name) ?? STARTER_FILES.length;
  const files = [...items].sort((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name, 'zh-CN'));
  const root = new Map();
  for (const item of files) {
    const parts = item.name.split('/');
    const leaf = parts.pop();
    let branch = root;
    for (const name of parts) {
      if (!branch.has(name)) branch.set(name, { children: new Map() });
      branch = branch.get(name).children;
    }
    branch.set(leaf, { item });
  }
  return root;
}

function FileTree({ tree, active, disabled, filtering, onSelect }) {
  return h('ul', null, [...tree].map(([name, { children, item }]) => h('li', { key: name },
    children
      ? h('details', { open: name.toLowerCase() !== 'raw' || filtering },
        h('summary', null, name), h(FileTree, { tree: children, active, disabled, filtering, onSelect }))
      : h('button', {
        type: 'button', disabled, 'aria-current': item.name === active ? 'true' : undefined,
        title: item.name, onClick: () => onSelect(item),
      }, name))));
}

function relatedFile(source, target, items) {
  try {
    const root = 'https://knowledge.invalid/';
    const from = root + source.split('/').map(encodeURIComponent).join('/');
    const url = new URL(target, from);
    if (url.origin !== new URL(root).origin || target.startsWith('#')) return null;
    const name = decodeURIComponent(url.pathname.slice(1));
    return items.find((item) => item.name === name);
  } catch {
    return null;
  }
}

const parser = markdownIt({ html: false });
const nestedHeading = (tokens, index, options, _environment, renderer) => {
  const token = tokens[index];
  token.tag = 'h' + Math.min(6, Number(token.tag[1]) + 2);
  return renderer.renderToken(tokens, index, options);
};
parser.renderer.rules.heading_open = nestedHeading;
parser.renderer.rules.heading_close = nestedHeading;
parser.renderer.rules.image = (tokens, index) => parser.utils.escapeHtml(tokens[index].content);
parser.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const item = relatedFile(environment.source, token.attrGet('href'), environment.items);
  if (item) {
    token.attrSet('data-knowledge-file', item.name);
    token.attrSet('href', href('project-materials', { project: environment.project, file: item.name }));
  } else if (token.attrGet('href')?.startsWith('#')) {
    token.attrSet('href', '#');
    token.attrSet('data-knowledge-anchor', 'true');
  }
  return renderer.renderToken(tokens, index, options);
};

class FilePreview extends Component {
  shouldComponentUpdate(next) {
    return ['item', 'text', 'items', 'project', 'onSelect'].some((key) => this.props[key] !== next[key]);
  }

  render({ item, text, items, project, onSelect }) {
    if (!item.text) return h('p', { class: 'sub' }, '请下载查看原文件');
    if (!markdown(item.name)) return h('pre', { class: 'knowledge-preview' }, text);
    const html = parser.render(text, { source: item.name, project, items });
    const onClick = (event) => {
      const link = event.target.closest('a');
      if (link?.hasAttribute('data-knowledge-anchor')) event.preventDefault();
      if (!link?.dataset.knowledgeFile || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onSelect(items.find((file) => file.name === link.dataset.knowledgeFile));
    };
    return h('div', { class: 'knowledge-preview', onClick, dangerouslySetInnerHTML: { __html: html } });
  }
}

function FileEditor({ item, text, busy, error, onSave, onCancel }) {
  return h('form', { class: 'stack knowledge-editor', onSubmit: onSave },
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

function preferredFile(items, preferred) {
  return items.find((item) => item.name === preferred)
    ?? items.find((item) => item.name === 'index.md')
    ?? items[0];
}

class KnowledgePanel extends Component {
  constructor(props) {
    super(props);
    const items = props.data.items.filter((item) => item.category === 'knowledge');
    this.state = {
      items, item: preferredFile(items, props.initialFile), document: null, editing: '',
      query: '', matches: null, searchError: '', error: '', busy: false,
    };
    this.endpoint = '/project-materials/' + encodeURIComponent(props.data.project.id) + '/knowledge';
  }

  componentDidMount() { void this.select(this.state.item); }

  componentWillUnmount() {
    this.readRequest?.abort();
    this.searchRequest?.abort();
    clearTimeout(this.searchTimer);
    this.closed = true;
  }

  select = async (item) => {
    this.readRequest?.abort();
    this.setState({ item, document: null, editing: '', error: '' });
    if (!item?.text) return;
    const request = new AbortController();
    this.readRequest = request;
    try {
      const document = await api(this.endpoint + '?file=' + encodeURIComponent(item.name) + '&all=1', { signal: request.signal });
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
        if (!search.signal.aborted) this.setState({ matches: new Set(result.matches.map((item) => item.path)) });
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
    const previous = this.state.editing === 'edit' ? this.state.document.content_revision : null;
    this.setState({ busy: true, error: '' });
    try {
      const identity = this.props.data.workspace_identity;
      const query = identity ? '?' + new URLSearchParams({ expected_workspace: identity }) : '';
      const item = await api(this.endpoint + query, { method: 'PUT', body: { file, content, expected_hash: previous } });
      if (this.closed) return;
      this.setState(({ items }) => ({
        items: [...items.filter((entry) => entry.name !== item.name), item], item, editing: '',
        document: { content, content_revision: item.sha256 },
      }));
      this.search(this.state.query);
      toast('知识已保存');
    } catch (error) {
      if (!this.closed) this.setState({ error: error.message });
    } finally {
      if (!this.closed) this.setState({ busy: false });
    }
  };

  remove = async (item) => {
    const agreed = await confirm({ title: '删除这份知识？', text: item.name, action: '删除', danger: true });
    if (!agreed || this.closed) return;
    this.setState({ busy: true, error: '' });
    try {
      await deleteSelection(this.endpoint, [this.props.data], { body: { file: item.name, expected_hash: this.state.document?.content_revision ?? item.sha256 } });
      if (this.closed) return;
      const items = this.state.items.filter((entry) => entry.name !== item.name);
      this.setState({ items });
      await this.select(preferredFile(items));
      toast('已删除');
    } catch (error) {
      if (!this.closed) toast(error.message, { bad: true });
    } finally {
      if (!this.closed) this.setState({ busy: false });
    }
  };

  preview(item, document, busy, error) {
    if (!item) return h('p', { class: 'sub' }, '还没有知识文件');
    const editable = !raw(item) && markdown(item.name);
    return [
      h('div', { class: 'row wrap knowledge-heading' }, h('h2', { class: 'grow' }, item.name),
        editable && h('button', { class: 'btn', disabled: busy || !document, onClick: () => this.setState({ editing: 'edit' }) }, '编辑'),
        h('a', { class: 'btn', href: item.download_url, download: '' }, '下载'),
        !raw(item) && h('button', { class: 'btn danger', disabled: busy, onClick: () => this.remove(item) }, '删除')),
      error && h('p', { class: 'error', role: 'alert' }, error),
      (!item.text || document) ? h(FilePreview, {
        item, text: document?.content, items: this.state.items, project: this.props.data.project.id, onSelect: this.select,
      }) : !error && h('p', { class: 'sub', role: 'status' }, '正在读取文件…'),
    ];
  }

  render(_props, { items, item, document, editing, query, matches, searchError, error, busy }) {
    const visible = matches ? items.filter((entry) => matches.has(entry.name)) : items;
    const tree = fileTree(visible);
    return h('div', { class: 'knowledge-workspace' },
      h('div', { class: 'toolbar wrap knowledge-toolbar' },
        h('input', { class: 'input grow', type: 'search', 'aria-label': '搜索知识', placeholder: '搜索标题或正文',
          value: query, onInput: (event) => this.search(event.currentTarget.value) }),
        h('button', { class: 'btn primary', disabled: busy || !!editing, onClick: () => this.setState({ editing: 'new', error: '' }) }, '新建知识')),
      searchError && h('p', { class: 'error', role: 'alert' }, searchError),
      h('div', { class: 'knowledge-columns' },
        h('nav', { class: 'card card-body knowledge-tree', 'aria-label': '知识目录' },
          tree.size ? h(FileTree, { tree, active: item?.name, disabled: busy || !!editing, filtering: !!matches, onSelect: this.select })
            : h('p', { class: 'sub', role: 'status' }, matches ? '没有匹配的知识' : '还没有知识文件')),
        h('section', { class: 'card card-body knowledge-reader', 'aria-label': '知识文件' },
          editing ? h(FileEditor, {
            item: editing === 'edit' ? item : null, text: editing === 'edit' ? document.content : '',
            busy, error, onSave: this.save, onCancel: () => this.setState({ editing: '', error: '' }),
          }) : this.preview(item, document, busy, error))));
  }
}

export function mountKnowledge(host, data, initialFile) {
  render(h(KnowledgePanel, { data, initialFile }), host);
  return () => render(null, host);
}
