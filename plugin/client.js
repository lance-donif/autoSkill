// Minimal DeepSeek Harness client page shell for the local autoSkill Blood dashboard.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-autoskill',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;

    const STARTUP_BACKOFF_MS = [120, 200, 350];

    const STYLE = {
      shell: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 'calc(100vh - 48px)', overflow: 'hidden' },
      toolbar: { height: 38, minHeight: 38, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', borderBottom: '1px solid var(--dsw-alias-border-l2, currentColor)', boxSizing: 'border-box' },
      dotReady: { width: 8, height: 8, borderRadius: '50%', background: '#22c55e', flexShrink: 0 },
      dotStarting: { width: 8, height: 8, borderRadius: '50%', background: '#f59e0b', flexShrink: 0 },
      dotError: { width: 8, height: 8, borderRadius: '50%', background: '#ef4444', flexShrink: 0 },
      title: { fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' },
      spacer: { flex: 1 },
      toolbarBtn: { font: 'inherit', fontSize: 12, color: 'inherit', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: 6, padding: '3px 9px', background: 'transparent', textDecoration: 'none', display: 'inline-block', lineHeight: 1.4, whiteSpace: 'nowrap' },
      iframe: { flex: 1, width: '100%', height: '100%', border: 0, minHeight: 0, display: 'block' },
      card: { border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: 8, padding: 16, margin: 16, maxWidth: 720, overflowWrap: 'anywhere' },
      row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
      button: { font: 'inherit', color: 'inherit', cursor: 'pointer', border: '1px solid currentColor', borderRadius: 7, padding: '4px 10px', background: 'transparent', textDecoration: 'none', display: 'inline-block' },
      muted: { color: 'var(--dsw-alias-label-secondary, currentColor)', marginBlock: 6, fontSize: 12 },
      logDrawer: { flexShrink: 0, padding: '8px 12px', borderBottom: '1px solid var(--dsw-alias-border-l2, currentColor)', maxHeight: 200, overflow: 'auto' },
      logBox: { marginTop: 6, padding: 10, borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, currentColor)', fontSize: 12, lineHeight: 1.45, maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      skeletonWrap: { flex: 1, display: 'flex', flexDirection: 'column', gap: 12, padding: 20 },
      skeletonBar: { height: 14, borderRadius: 6, background: 'var(--dsw-alias-border-l2, currentColor)', opacity: 0.25 },
      skeletonGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginTop: 8 },
      skeletonCard: { height: 96, borderRadius: 8, background: 'var(--dsw-alias-border-l2, currentColor)', opacity: 0.18 },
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

    function parseEmbedPath(value) {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (!trimmed.startsWith('/autoskill-ui/')) return null;
      if (trimmed.includes('\\') || trimmed.includes('\0') || trimmed.includes('..') || /%2e|%2f|%5c|%00/i.test(trimmed)) return null;
      try {
        const parsed = new URL(trimmed, 'http://127.0.0.1');
        if (parsed.origin !== 'http://127.0.0.1' || !parsed.pathname.startsWith('/autoskill-ui/')) return null;
        return trimmed;
      } catch {
        return null;
      }
    }

    async function resolveHost(signal) {
      try {
        const res = await fetch('/api/autoskill.host', { credentials: 'same-origin', cache: 'no-store', signal });
        if (res.ok) {
          const data = await res.json();
          const logPath = typeof data?.log_path === 'string' ? data.log_path : '';
          const recentLogs = Array.isArray(data?.recent_logs) ? data.recent_logs.filter((x) => typeof x === 'string') : [];
          if (data?.status === 'starting') return { starting: true, origin: null, embedPath: null, status: 'starting', logPath, recentLogs };
          if (data?.status === 'ready') {
            return {
              starting: false,
              origin: parseOrigin(data.dashboard_origin),
              embedPath: parseEmbedPath(data.embed_path),
              status: 'ready',
              logPath,
              recentLogs,
            };
          }
          return { starting: false, origin: null, embedPath: null, status: typeof data?.status === 'string' ? data.status : 'offline', logPath, recentLogs };
        }
      } catch {
        // Never send the user to another process on a guessed port.
      }
      return { starting: false, origin: null, embedPath: null, status: 'unreachable', logPath: '', recentLogs: [] };
    }

    function openBrowserTab(ctx, url) {
      if (!ctx?.sidebarRight || typeof ctx.sidebarRight.openTab !== 'function') return false;
      try {
        ctx.sidebarRight.openTab('browser', { params: { url } });
        return true;
      } catch {
        return false;
      }
    }

    exports.inject = ['slots', 'layout'];
    exports.apply = (ctx) => {
      let host = { starting: true, origin: null, embedPath: null, status: 'starting', logPath: '', recentLogs: [] };
      let logsOpen = false;
      let iframeFailed = false;
      let iframeKey = 0;
      let retryAttempt = 0;
      let snapshot = { ...host, logsOpen, iframeFailed, iframeKey };
      let retry;
      let pending;
      let disposed = false;
      const listeners = new Set();
      const emit = () => {
        snapshot = { ...host, logsOpen, iframeFailed, iframeKey };
        for (const fn of listeners) fn();
      };

      const toggleLogs = () => {
        logsOpen = !logsOpen;
        emit();
      };

      const reloadDashboard = () => {
        iframeFailed = false;
        iframeKey += 1;
        emit();
        void refresh();
      };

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
          if (next.starting) {
            const waitMs = STARTUP_BACKOFF_MS[Math.min(retryAttempt, STARTUP_BACKOFF_MS.length - 1)];
            retryAttempt += 1;
            retry = setTimeout(refresh, waitMs);
          } else {
            retryAttempt = 0;
          }
          const wasReady = !host.starting && Boolean(host.origin);
          const nowReady = !next.starting && Boolean(next.origin);
          const logsChanged = next.logPath !== host.logPath || next.recentLogs.join('\n') !== host.recentLogs.join('\n');
          const changed =
            next.starting !== host.starting ||
            next.origin !== host.origin ||
            next.embedPath !== host.embedPath ||
            next.status !== host.status ||
            logsChanged;
          if (changed) {
            if (!wasReady && nowReady) iframeFailed = false;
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
      const getHost = () => snapshot;

      const renderLogsDrawer = (logPath, logSummary) => {
        if (!logsOpen) return null;
        return h('div', { style: STYLE.logDrawer },
          logPath ? h('p', { style: STYLE.muted }, '日志文件：' + logPath) : null,
          h('pre', { style: STYLE.logBox }, logSummary || '暂无日志输出。'));
      };

      const Panel = () => {
        const snap = React.useSyncExternalStore(subscribe, getHost, getHost);
        const { origin: currentOrigin, embedPath, starting, status: hostStatus, logPath, recentLogs } = snap;
        const logSummary = recentLogs && recentLogs.length > 0 ? recentLogs.slice(-15).join('\n') : '';

        if (starting) {
          return h('section', { style: STYLE.shell },
            h('header', { style: STYLE.toolbar },
              h('span', { style: STYLE.dotStarting, 'aria-hidden': true }),
              h('span', { style: STYLE.title }, 'autoSkill 仪表盘'),
              h('span', { style: STYLE.spacer }),
              h('button', { type: 'button', style: STYLE.toolbarBtn, onClick: toggleLogs }, logsOpen ? '收起日志' : '日志')),
            renderLogsDrawer(logPath, logSummary),
            h('div', { style: STYLE.skeletonWrap },
              h('p', { role: 'status', style: { margin: 0, fontSize: 13 } }, '仪表盘启动中，就绪后将自动连接。'),
              h('div', { style: { ...STYLE.skeletonBar, width: '36%' } }),
              h('div', { style: STYLE.skeletonGrid },
                h('div', { style: STYLE.skeletonCard }),
                h('div', { style: STYLE.skeletonCard }),
                h('div', { style: STYLE.skeletonCard })),
              h('div', { style: { ...STYLE.skeletonBar, width: '82%' } }),
              h('div', { style: { ...STYLE.skeletonBar, width: '64%' } })));
        }

        if (!currentOrigin) {
          return h('section', { style: STYLE.shell },
            h('header', { style: STYLE.toolbar },
              h('span', { style: STYLE.dotError, 'aria-hidden': true }),
              h('span', { style: STYLE.title }, 'autoSkill 仪表盘'),
              h('span', { style: STYLE.spacer }),
              h('button', { type: 'button', style: STYLE.toolbarBtn, onClick: toggleLogs }, logsOpen ? '收起日志' : '日志')),
            renderLogsDrawer(logPath, logSummary),
            h('div', { style: STYLE.card },
              h('p', null, '仪表盘尚未就绪，请检查服务、端口和数据目录。' + (hostStatus && hostStatus !== 'ready' ? '（状态：' + hostStatus + '）' : '')),
              h('button', { type: 'button', style: STYLE.button, onClick: reloadDashboard }, '重新连接'),
              logPath ? h('p', { style: STYLE.muted }, '日志文件：' + logPath) : null,
              logSummary ? h('pre', { style: STYLE.logBox }, logSummary) : null));
        }

        const target = currentOrigin + '/#/dashboard';
        const openInSidebarOrTab = () => {
          if (!openBrowserTab(ctx, target)) window.open(target, '_blank', 'noopener,noreferrer');
        };
        const toolbar = h('header', { style: STYLE.toolbar },
          h('span', { style: snap.iframeFailed ? STYLE.dotError : STYLE.dotReady, 'aria-hidden': true }),
          h('span', { style: STYLE.title }, 'autoSkill 仪表盘'),
          h('span', { style: STYLE.spacer }),
          h('a', { href: target, target: '_blank', rel: 'noopener noreferrer', style: STYLE.toolbarBtn }, '新标签页打开'),
          h('button', { type: 'button', style: STYLE.toolbarBtn, onClick: reloadDashboard }, '刷新'),
          h('button', { type: 'button', style: STYLE.toolbarBtn, onClick: toggleLogs }, logsOpen ? '收起日志' : '日志'));

        if (embedPath && !snap.iframeFailed) {
          return h('section', { style: STYLE.shell },
            toolbar,
            renderLogsDrawer(logPath, logSummary),
            h('iframe', {
              key: snap.iframeKey,
              src: embedPath,
              title: 'autoSkill 仪表盘',
              referrerPolicy: 'no-referrer',
              style: STYLE.iframe,
              onError: () => {
                iframeFailed = true;
                emit();
              },
            }));
        }

        return h('section', { style: STYLE.shell },
          toolbar,
          renderLogsDrawer(logPath, logSummary),
          h('div', { style: STYLE.card },
            h('h2', { style: { margin: '0 0 8px', fontSize: 18 } }, 'autoSkill 仪表盘'),
            h('p', { style: STYLE.muted }, snap.iframeFailed
              ? '内嵌仪表盘加载失败，请在右侧栏或新标签页中查看。'
              : '在当前会话的右侧栏打开，或在新标签页中查看。'),
            h('div', { style: STYLE.row },
              h('button', { type: 'button', style: STYLE.button, onClick: openInSidebarOrTab }, '在右侧栏打开'),
              h('a', { href: target, target: '_blank', rel: 'noopener noreferrer', style: STYLE.button }, '新标签页打开'),
              h('button', { type: 'button', style: STYLE.button, onClick: reloadDashboard }, '重新连接')),
            h('p', { style: STYLE.muted }, '服务地址：' + target),
            logPath ? h('p', { style: STYLE.muted }, '日志文件：' + logPath) : null,
            logSummary ? h('pre', { style: STYLE.logBox }, logSummary) : null));
      };

      const Icon = () => {
        return h('svg', {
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
