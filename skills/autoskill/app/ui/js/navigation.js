import { h, render } from '../vendor/preact-10.29.1.js';
import { attempt, href, iconShape } from './core.js';
import { setTheme } from './preferences.js';

const SHARED = [
  ['dashboard', '总览', 'dashboard'],
  ['cases', '用例与设计表', 'cases'],
  ['project-materials', '知识库', 'folder'],
];
const DEV = [...SHARED, ['runs', '执行记录', 'runs']];
const CENTER = [
  ...SHARED,
  ['runs', '执行与压测', 'runs'],
  ['schedules', '定时巡检', 'clock'],
  ['data', '同步与数据', 'folder'],
];
const DATA = ['data', '数据与同步', 'folder'];
const CASES = [['cases', '用例库'], ['case-plans', '设计表']];
const EXECUTION = [['runs', '功能回归记录'], ['load-tests', '接口压测记录']];
const GROUPS = {
  cases: CASES,
  'case-plans': CASES,
  runs: EXECUTION,
  'load-tests': EXECUTION,
};
const PAGE_LABELS = {
  'case-plans': '设计表', 'load-tests': '接口压测记录', schedules: '定时巡检',
  'native-assets': '原生资产', 'native-runs': '原生执行记录',
  conversations: '多轮对话', diagnostics: '运行诊断',
};

function Glyph({ name }) {
  const { attributes, path } = iconShape(name);
  return h('svg', attributes, h('path', { d: path }));
}

function SectionNav({ page, sections }) {
  return h('nav', { class: 'section-nav', 'aria-label': '子页面' }, sections.map(([id, label]) =>
    h('a', { key: id, href: href(id), 'aria-current': page === id ? 'page' : undefined }, label)));
}

function NavLink({ entry: [id, label, glyph], current, active, onNavigate }) {
  return h('a', {
    href: href(id), title: label, 'aria-label': label, 'data-page': id,
    'aria-current': id === current ? 'page' : undefined, onClick: onNavigate,
  }, h(Glyph, { name: glyph }), h('span', { class: 'label' }, label),
  id === 'runs' && active > 0 && h('span', { class: 'count', title: '正在执行' }, active));
}

function Sidebar({ page, active, online, center, expanded, onToggle, onNavigate }) {
  const entries = center ? CENTER : DEV;
  const current = GROUPS[page]?.[0][0] ?? (page === 'native-runs' ? 'runs' : page);
  const allEntries = center ? entries : [...entries, DATA];
  const label = PAGE_LABELS[page] ?? allEntries.find(([id]) => id === current)?.[1] ?? '总览';
  const dark = document.documentElement.dataset.theme === 'dark';
  const themeLabel = dark ? '浅色' : '深色';
  return [
    h('div', { key: 'heading', class: 'side-heading' },
      h('a', {
        class: 'brand', href: href('dashboard'), 'aria-label': 'autoSkill 总览', onClick: onNavigate,
      }, h('span', { class: 'brand-mark' }, h(Glyph, { name: 'spark' })),
      h('span', { class: 'brand-name' }, 'autoSkill')),
      h('button', {
        class: 'nav-toggle btn', 'aria-expanded': String(expanded), 'aria-controls': 'side-panel', onClick: onToggle,
      }, '功能导航', h(Glyph, { name: 'chevron' })),
      h('span', { class: 'nav-location', 'aria-live': 'polite' }, '当前位置：' + label)),
    h('div', { key: 'panel', class: 'side-panel', id: 'side-panel' },
      h('nav', { class: 'nav', 'aria-label': '主导航' }, entries.map((entry) =>
        h(NavLink, { key: entry[0], entry, current, active, onNavigate }))),
      h('div', { class: 'side-foot' },
        !center && h('details', { class: 'side-more', open: current === 'data' ? true : undefined },
          h('summary', null, h(Glyph, { name: 'chevron' }), '更多'),
          h('nav', { class: 'nav', 'aria-label': '更多功能' }, h(NavLink, { entry: DATA, current, active, onNavigate }))),
        h('div', { class: 'line service-status', title: '连不上本机服务', hidden: online },
          h('i', { class: 'dot off' }), h('span', { class: 'text' }, '服务已断开')),
        h('button', {
          class: 'theme-toggle', title: '切换深浅色', 'aria-label': themeLabel,
          onClick: (event) => attempt(() => setTheme(dark ? 'light' : 'dark'), event.currentTarget),
        }, h(Glyph, { name: dark ? 'sun' : 'moon' }), h('span', { class: 'text' }, themeLabel)))),
  ];
}

export function renderNavigation({ page, id, center, active, online }) {
  const side = document.getElementById('side');
  const sectionNav = document.getElementById('section-nav');
  const sections = !id && GROUPS[page];
  const onNavigate = () => {
    if (side.dataset.navOpen === 'true') setExpanded(false, true);
  };
  const setExpanded = (expanded, restoreFocus = false) => {
    side.dataset.navOpen = String(expanded);
    draw();
    const toggle = side.querySelector('.nav-toggle');
    if (restoreFocus && toggle.getClientRects().length) toggle.focus({ preventScroll: true });
  };
  const draw = () => {
    const expanded = side.dataset.navOpen === 'true';
    render(h(Sidebar, {
      page, center, expanded, active, online, onNavigate, onToggle: () => setExpanded(!expanded),
    }), side);
  };
  if (!side.hasChildNodes()) {
    // Use the current toggle on global events, including after route and status updates.
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && side.dataset.navOpen === 'true') {
        event.preventDefault();
        side.querySelector('.nav-toggle').click();
        side.querySelector('.nav-toggle').focus({ preventScroll: true });
      }
    });
    document.addEventListener('pointerdown', (event) => {
      if (side.dataset.navOpen === 'true' && !side.contains(event.target)) side.querySelector('.nav-toggle').click();
    }, true);
  }
  draw();
  render(sections ? h(SectionNav, { page, sections }) : null, sectionNav);
}
