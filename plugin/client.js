// Minimal DeepSeek Harness client page shell for the local autoSkill Blood dashboard.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-autoskill',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;


    const STYLE = {
      card: { border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: 8, padding: 16, margin: 16, maxWidth: 720, overflowWrap: 'anywhere' },
      row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
      button: { font: 'inherit', color: 'inherit', cursor: 'pointer', border: '1px solid currentColor', borderRadius: 7, padding: '4px 10px', background: 'transparent', textDecoration: 'none', display: 'inline-block' },
      muted: { color: 'var(--dsw-alias-label-secondary, currentColor)', marginBlock: 6 },
    };

    function parseOrigin(value) {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) return null;
        return parsed.origin;
      } catch {
        return null;
      }
    }

    async function resolveHost(signal) {
      try {
        const res = await fetch('/api/autoskill.host', { credentials: 'same-origin', cache: 'no-store', signal });
        if (res.ok) {
          const data = await res.json();
          if (data?.status === 'starting') return { starting: true, origin: null };
          if (data?.status === 'ready') return { starting: false, origin: parseOrigin(data.dashboard_origin) };
        }
      } catch {
        // Never send the user to another process on a guessed port.
      }
      return { starting: false, origin: null };
    }

    function openBrowserTab(ctx, url) {
      try {
        ctx.sidebarRight.openTab('browser', { params: { url } });
        return true;
      } catch {
        return false;
      }
    }

    exports.inject = ['slots', 'layout', 'sidebarRight'];
    exports.apply = (ctx) => {
      let host = { starting: true, origin: null };
      let retry;
      let pending;
      let disposed = false;
      const listeners = new Set();
      const emit = () => { for (const fn of listeners) fn(); };

      async function refresh() {
        if (disposed) return;
        clearTimeout(retry);
        pending?.abort();
        const controller = new AbortController();
        pending = controller;
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const next = await resolveHost(controller.signal);
          if (disposed || pending !== controller) return;
          if (next.starting) retry = setTimeout(refresh, 500);
          if (next.starting !== host.starting || next.origin !== host.origin) {
            host = next;
            emit();
          }
        } finally {
          clearTimeout(timer);
          if (pending === controller) pending = null;
        }
      }

      const subscribe = (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      };
      const getHost = () => host;

      const Panel = () => {
        const { origin: currentOrigin, starting } = React.useSyncExternalStore(subscribe, getHost, getHost);
        if (starting) return h('section', { style: STYLE.card },
          h('p', { role: 'status' }, '仪表盘启动中，就绪后将自动连接。'));
        if (!currentOrigin) return h('section', { style: STYLE.card },
          h('p', null, '仪表盘尚未就绪，请检查服务、端口和数据目录。'),
          h('button', { type: 'button', onClick: refresh }, '重新连接'));
        const target = currentOrigin + '/#/dashboard';
        return h('section', { style: STYLE.card },
          h('h2', { style: { margin: '0 0 8px', fontSize: 18 } }, 'autoSkill 仪表盘'),
          h('p', { style: STYLE.muted }, '在当前会话的右侧栏打开，或在新标签页中查看。'),
          h('div', { style: STYLE.row },
            h('button', { type: 'button', style: STYLE.button, onClick: () => { if (!openBrowserTab(ctx, target)) window.open(target, '_blank', 'noopener,noreferrer'); } }, '在右侧栏打开'),
            h('a', { href: target, target: '_blank', rel: 'noopener noreferrer', style: STYLE.button }, '新标签页打开'),
            h('button', { type: 'button', style: STYLE.button, onClick: () => { void refresh(); } }, '重新连接')),
          h('p', { style: STYLE.muted }, '服务地址：' + target));
      };

      const Icon = () => {
        const iconRef = React.useRef(null);
        React.useLayoutEffect(() => {
          const btn = iconRef.current?.closest('button');
          if (!btn) return undefined;
          const onClick = (event) => {
            if (host.origin && openBrowserTab(ctx, host.origin + '/#/dashboard')) {
              event.preventDefault();
              event.stopPropagation();
            }
          };
          btn.addEventListener('click', onClick, true);
          return () => btn.removeEventListener('click', onClick, true);
        }, []);
        return h('svg', {
          ref: iconRef,
          'aria-hidden': true, width: 18, height: 18, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        }, h('path', { d: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z' }));
      };

      void refresh();
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'autoskill-dashboard' }, Panel)), 'autoskill: dashboard panel');
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'autoskill-dashboard', order: 30, label: () => 'autoSkill 仪表盘' }, Icon)), 'autoskill: dashboard nav');
      ctx.effect(() => () => {
        disposed = true;
        clearTimeout(retry);
        pending?.abort();
        listeners.clear();
      }, 'autoskill: shell lifetime');
    };
    return module.exports;
  },
});
