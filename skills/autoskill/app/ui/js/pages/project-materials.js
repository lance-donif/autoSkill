import { h } from '../../vendor/preact-10.29.1.js';
import { api, route, scope } from '../core.js';
import { Glyph } from '../ui-components.js';
import { KnowledgePanel } from './knowledge-panel.js';

export { canRefresh } from './knowledge-panel.js';

export async function readView() {
  const { params } = route();
  const { projects } = await api('/project-materials');
  const selected = params.get('project') || scope().projects[0];
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  const data = project && await api('/project-materials/' + encodeURIComponent(project.id) + '?category=knowledge');
  return { projects, data, initialFile: params.get('file') };
}

export function View({ projects, data, initialFile }) {
  if (data) return h(KnowledgePanel, { key: data.project.id + '/' + (initialFile || ''), projects, data, initialFile });
  return [
    h('div', { class: 'page-head' }, h('h1', null, '知识库')),
    h('section', { class: 'card empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'folder' })),
      h('h3', null, '暂无项目')),
  ];
}
