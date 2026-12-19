// Agent Studio front-end controller for global portal sidebar and 3-tier agent workbench.
(() => {
  const ALLOWED_EXTS = ['.png', '.jpg', '.pdf', '.txt'];
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const NAME_MAX_LEN = 32;
  const SEMVER_RE = /^v\d+\.\d+\.\d+$/;
  const CHANNEL_LABELS = {
    web: 'Web网页端',
    api: 'API接口渠道',
    wecom: '企微机器人',
  };

  const $ = (id) => document.getElementById(id);

  async function api(method, path, body) {
    const headers = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const init = {
      method,
      headers,
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function statusClass(status) {
    if (status === '已发布') return 'status-published';
    if (status === '有改动未发布') return 'status-modified';
    if (status === '已停用') return 'status-disabled';
    return 'status-draft';
  }

  function applyStatusBadge(el, status) {
    if (!el) return;
    el.textContent = status;
    el.className = `status-badge ${statusClass(status)}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function setError(el, message) {
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    el.textContent = message;
    el.hidden = false;
  }

  function initGlobalSider(currentPage) {
    const siderItems = Array.from(document.querySelectorAll('.global-sider .sider-item'));
    const workspace = $('module-workspace');
    const placeholder = $('module-placeholder');
    if (!siderItems.length || !workspace || !placeholder) return;

    function activateAgentModule() {
      for (const btn of siderItems) {
        const isAgent = btn.dataset.module === 'agent-studio';
        btn.classList.toggle('active', isAgent);
        if (isAgent) {
          btn.setAttribute('aria-current', 'page');
        } else {
          btn.removeAttribute('aria-current');
        }
      }
      placeholder.hidden = true;
      workspace.hidden = false;
    }

    for (const item of siderItems) {
      item.addEventListener('click', () => {
        const mod = item.dataset.module;
        if (mod === 'agent-studio') {
          if (currentPage !== 'list' && placeholder.hidden) {
            window.location.href = '/';
            return;
          }
          activateAgentModule();
          return;
        }
        for (const peer of siderItems) {
          peer.classList.toggle('active', peer === item);
          if (peer === item) {
            peer.setAttribute('aria-current', 'page');
          } else {
            peer.removeAttribute('aria-current');
          }
        }
        const label = item.textContent.trim();
        $('placeholder-module-title').textContent = `${label}（非当前迭代模块）`;
        $('placeholder-module-desc').textContent = `「${label}」属于门户其他业务模块，非当前迭代范围；当前仅聚焦「智能体管理」。`;
        workspace.hidden = true;
        placeholder.hidden = false;
      });
    }

    $('return-agent-module')?.addEventListener('click', () => {
      activateAgentModule();
    });
  }

  function createTag(text, extraClass = '') {
    const span = document.createElement('span');
    span.className = extraClass ? `meta-tag ${extraClass}` : 'meta-tag';
    span.textContent = text;
    return span;
  }

  function buildCardActions(agent, handlers) {
    const bar = document.createElement('div');
    bar.className = 'card-actions';

    const btnConfig = document.createElement('button');
    btnConfig.type = 'button';
    btnConfig.className = 'btn-sm action-config';
    btnConfig.textContent = '去配置';
    btnConfig.addEventListener('click', () => {
      window.location.href = `/config.html?id=${encodeURIComponent(agent.appId)}`;
    });

    const btnPublish = document.createElement('button');
    btnPublish.type = 'button';
    btnPublish.className = 'btn-sm btn-primary-soft action-publish';
    btnPublish.textContent = '去发布';
    btnPublish.addEventListener('click', () => {
      window.location.href = `/publish.html?id=${encodeURIComponent(agent.appId)}`;
    });

    bar.append(btnConfig, btnPublish);

    if (agent.status === '已发布') {
      const btnDisable = document.createElement('button');
      btnDisable.type = 'button';
      btnDisable.className = 'btn-sm btn-warn action-disable';
      btnDisable.textContent = '停用';
      btnDisable.addEventListener('click', () => handlers.onToggleStatus(agent, 'disable'));
      bar.append(btnDisable);
    } else if (agent.status === '已停用') {
      const btnEnable = document.createElement('button');
      btnEnable.type = 'button';
      btnEnable.className = 'btn-sm btn-success action-enable';
      btnEnable.textContent = '启用';
      btnEnable.addEventListener('click', () => handlers.onToggleStatus(agent, 'enable'));
      bar.append(btnEnable);
    }

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'btn-sm btn-danger action-delete';
    btnDelete.textContent = '删除';
    btnDelete.addEventListener('click', () => handlers.onAskDelete(agent));
    bar.append(btnDelete);

    return bar;
  }

  function renderAgentCard(agent, handlers) {
    const card = document.createElement('article');
    card.className = 'agent-card';
    card.dataset.appId = agent.appId;

    const top = document.createElement('div');
    const header = document.createElement('div');
    header.className = 'card-header';

    const title = document.createElement('h3');
    title.className = 'agent-name';
    title.textContent = agent.name;

    const badge = document.createElement('span');
    applyStatusBadge(badge, agent.status);
    header.append(title, badge);

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.append(
      createTag(agent.versionType, 'version-tag'),
      createTag(agent.domain, 'domain-tag'),
      createTag(agent.appId),
    );
    if (agent.releaseVersion) {
      meta.append(createTag(agent.releaseVersion, 'release-tag'));
    }
    if (Array.isArray(agent.channels) && agent.channels.length > 0) {
      const labels = agent.channels.map((ch) => CHANNEL_LABELS[ch] || ch).join(' / ');
      meta.append(createTag(labels));
    }

    const desc = document.createElement('p');
    desc.className = 'card-desc';
    desc.textContent = agent.description;

    top.append(header, meta, desc);
    card.append(top, buildCardActions(agent, handlers));
    return card;
  }

  function validateSelectedFile(file) {
    const lower = file.name.toLowerCase();
    const dot = lower.lastIndexOf('.');
    const ext = dot >= 0 ? lower.slice(dot) : '';
    if (!ALLOWED_EXTS.includes(ext)) {
      return '不支持的文件格式，仅支持 .png、.jpg、.pdf、.txt';
    }
    if (file.size === 0) {
      return '不能上传 0 字节空文件';
    }
    if (file.size > MAX_FILE_BYTES) {
      return '文件大小不能超过 2MB';
    }
    return '';
  }

  function initListPage() {
    let versionFilter = '';
    let modalVersion = '智能体V2.0';
    let uploadedFileMeta = null;
    let pendingDelete = null;
    let knownNames = new Set();
    let loadSeq = 0;

    async function refreshKnownNames() {
      const res = await api('GET', '/api/agents');
      if (res.ok && Array.isArray(res.data.items)) {
        knownNames = new Set(res.data.items.map((item) => item.name));
      }
    }

    function showNotice(text) {
      const banner = $('list-notice');
      banner.textContent = text;
      banner.hidden = false;
    }

    async function loadAgents() {
      const seq = ++loadSeq;
      const params = new URLSearchParams();
      const keyword = $('search-input').value.trim();
      if (keyword) params.set('q', keyword);
      if (versionFilter) params.set('version', versionFilter);
      const query = params.toString();
      const res = await api('GET', `/api/agents${query ? `?${query}` : ''}`);
      if (!res.ok || seq !== loadSeq) return;
      const items = res.data.items || [];
      if (!keyword && !versionFilter) {
        knownNames = new Set(items.map((item) => item.name));
      }
      $('agent-total').textContent = `共 ${items.length} 个智能体`;
      const handlers = {
        onToggleStatus: async (agent, action) => {
          const updated = await api('POST', `/api/agents/${encodeURIComponent(agent.appId)}/status`, { action });
          if (updated.ok) {
            showNotice(action === 'disable' ? `已停用智能体：${agent.name}` : `已启用智能体：${agent.name}`);
            await loadAgents();
          }
        },
        onAskDelete: (agent) => {
          pendingDelete = agent;
          $('delete-modal-message').textContent = `确定要删除智能体“${agent.name}”吗？此操作不可撤销。`;
          $('delete-modal').hidden = false;
        },
      };
      $('agent-list').replaceChildren(...items.map((item) => renderAgentCard(item, handlers)));
      $('empty-list').hidden = items.length > 0;
    }

    for (const tab of document.querySelectorAll('#version-filter-bar .version-tab')) {
      tab.addEventListener('click', () => {
        for (const peer of document.querySelectorAll('#version-filter-bar .version-tab')) {
          peer.classList.remove('active');
        }
        tab.classList.add('active');
        versionFilter = tab.dataset.version || '';
        void loadAgents();
      });
    }

    $('search-input').addEventListener('input', () => {
      void loadAgents();
    });

    $('clear-search').addEventListener('click', () => {
      $('search-input').value = '';
      void loadAgents();
    });

    function clearAttachmentState() {
      $('knowledge-file').value = '';
      uploadedFileMeta = null;
      $('file-preview-name').textContent = '';
      $('file-preview').hidden = true;
      setError($('upload-error'), '');
    }

    function resetCreateModal() {
      $('create-agent-form').reset();
      modalVersion = '智能体V2.0';
      for (const tab of document.querySelectorAll('#modal-version-tabs .modal-version-tab')) {
        tab.classList.toggle('active', tab.dataset.version === '智能体V2.0');
      }
      clearAttachmentState();
      setError($('create-error'), '');
    }

    $('open-create-modal').addEventListener('click', () => {
      resetCreateModal();
      $('create-modal').hidden = false;
      void refreshKnownNames();
    });

    $('cancel-create').addEventListener('click', () => {
      $('create-modal').hidden = true;
    });

    for (const tab of document.querySelectorAll('#modal-version-tabs .modal-version-tab')) {
      tab.addEventListener('click', () => {
        for (const peer of document.querySelectorAll('#modal-version-tabs .modal-version-tab')) {
          peer.classList.remove('active');
        }
        tab.classList.add('active');
        modalVersion = tab.dataset.version || '智能体V2.0';
      });
    }

    $('upload-trigger').addEventListener('click', () => {
      $('knowledge-file').click();
    });

    $('knowledge-file').addEventListener('change', () => {
      const file = $('knowledge-file').files?.[0];
      if (!file) return;
      const errMsg = validateSelectedFile(file);
      if (errMsg) {
        $('knowledge-file').value = '';
        uploadedFileMeta = null;
        $('file-preview-name').textContent = '';
        $('file-preview').hidden = true;
        setError($('upload-error'), errMsg);
        return;
      }
      setError($('upload-error'), '');
      uploadedFileMeta = { name: file.name, size: file.size };
      $('file-preview-name').textContent = `${file.name} (${formatBytes(file.size)})`;
      $('file-preview').hidden = false;
    });

    $('remove-file').addEventListener('click', () => {
      clearAttachmentState();
    });

    $('create-agent-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = $('agent-name').value.trim();
      const domain = $('agent-domain').value.trim();
      const description = $('agent-desc').value.trim();
      if (!name) {
        setError($('create-error'), '请输入智能体名称');
        return;
      }
      if (name.length > NAME_MAX_LEN) {
        setError($('create-error'), `智能体名称不能超过 ${NAME_MAX_LEN} 个字符`);
        return;
      }
      if (knownNames.has(name)) {
        setError($('create-error'), '智能体名称已存在，请更换名称');
        return;
      }
      if (!domain) {
        setError($('create-error'), '请选择所属业务域');
        return;
      }
      if (!description) {
        setError($('create-error'), '请输入智能体功能描述');
        return;
      }
      setError($('create-error'), '');
      const res = await api('POST', '/api/agents', {
        versionType: modalVersion,
        name,
        domain,
        description,
        knowledgeFile: uploadedFileMeta,
      });
      if (!res.ok) {
        setError($('create-error'), res.data.message || '创建智能体失败');
        return;
      }
      window.location.href = `/config.html?id=${encodeURIComponent(res.data.appId)}`;
    });

    $('cancel-delete').addEventListener('click', () => {
      pendingDelete = null;
      $('delete-modal').hidden = true;
    });

    $('confirm-delete').addEventListener('click', async () => {
      if (!pendingDelete) return;
      const target = pendingDelete;
      pendingDelete = null;
      $('delete-modal').hidden = true;
      const res = await api('DELETE', `/api/agents/${encodeURIComponent(target.appId)}`);
      if (res.ok) {
        showNotice(`已删除智能体：${target.name}`);
        await refreshKnownNames();
        await loadAgents();
      }
    });

    void loadAgents();
  }

  function renderDebugMessages(container, history) {
    if (!Array.isArray(history) || history.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'muted';
      hint.textContent = '发送一条测试问题，即时验证当前编排效果。';
      container.replaceChildren(hint);
      return;
    }
    const nodes = [];
    for (const entry of history) {
      const bubble = document.createElement('div');
      bubble.className = entry.role === 'user' ? 'debug-msg debug-msg-user' : 'debug-msg debug-msg-assistant';
      bubble.textContent = entry.content;
      nodes.push(bubble);
    }
    container.replaceChildren(...nodes);
    container.scrollTop = container.scrollHeight;
  }

  async function initConfigPage() {
    const appId = new URLSearchParams(window.location.search).get('id') || '';
    if (!appId) {
      $('config-workbench').hidden = true;
      $('save-config').hidden = true;
      $('go-publish').hidden = true;
      $('config-error').hidden = false;
      return;
    }
    const res = await api('GET', `/api/agents/${encodeURIComponent(appId)}`);
    if (!res.ok) {
      $('config-workbench').hidden = true;
      $('save-config').hidden = true;
      $('go-publish').hidden = true;
      $('config-error').hidden = false;
      return;
    }
    const agent = res.data;
    $('config-agent-name').textContent = agent.name;
    $('config-app-id').textContent = agent.appId;
    applyStatusBadge($('config-status-badge'), agent.status);
    $('system-prompt').value = agent.systemPrompt || '';
    const switchBtn = $('knowledge-switch');
    switchBtn.setAttribute('aria-checked', agent.knowledgeRetrieval ? 'true' : 'false');
    if (agent.knowledgeFile) {
      $('config-file-meta').textContent = `已关联知识文档：${agent.knowledgeFile.name}`;
    }
    renderDebugMessages($('debug-messages'), agent.debugHistory || []);

    switchBtn.addEventListener('click', () => {
      const next = switchBtn.getAttribute('aria-checked') !== 'true';
      switchBtn.setAttribute('aria-checked', next ? 'true' : 'false');
    });

    async function sendDebug() {
      const text = $('debug-input').value.trim();
      if (!text) return;
      $('debug-input').value = '';
      const replyRes = await api('POST', `/api/agents/${encodeURIComponent(appId)}/debug`, { message: text });
      if (replyRes.ok) {
        renderDebugMessages($('debug-messages'), replyRes.data.history);
      }
    }

    $('debug-send').addEventListener('click', () => {
      void sendDebug();
    });

    $('debug-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void sendDebug();
      }
    });

    $('save-config').addEventListener('click', async () => {
      const systemPrompt = $('system-prompt').value;
      const knowledgeRetrieval = switchBtn.getAttribute('aria-checked') === 'true';
      const saveRes = await api('PATCH', `/api/agents/${encodeURIComponent(appId)}/config`, {
        systemPrompt,
        knowledgeRetrieval,
      });
      if (saveRes.ok) {
        applyStatusBadge($('config-status-badge'), saveRes.data.agent.status);
        const notice = $('config-notice');
        notice.textContent = saveRes.data.message;
        notice.hidden = false;
      }
    });

    $('go-publish').addEventListener('click', () => {
      window.location.href = `/publish.html?id=${encodeURIComponent(appId)}`;
    });
  }

  async function initPublishPage() {
    const appId = new URLSearchParams(window.location.search).get('id') || '';
    if (!appId) {
      $('publish-panel').hidden = true;
      $('publish-not-found').hidden = false;
      return;
    }
    $('back-to-config').href = `/config.html?id=${encodeURIComponent(appId)}`;
    const res = await api('GET', `/api/agents/${encodeURIComponent(appId)}`);
    if (!res.ok) {
      $('publish-panel').hidden = true;
      $('publish-not-found').hidden = false;
      return;
    }
    const agent = res.data;
    $('publish-agent-name').textContent = agent.name;
    $('publish-app-id').textContent = agent.appId;
    applyStatusBadge($('publish-status-badge'), agent.status);

    const checkboxes = Array.from(document.querySelectorAll('#channel-group input[name="channel"]'));
    for (const box of checkboxes) {
      box.addEventListener('change', () => {
        const wrapper = box.closest('.ant-checkbox');
        if (wrapper) {
          wrapper.classList.toggle('ant-checkbox-checked', box.checked);
        }
      });
    }

    $('confirm-publish').addEventListener('click', async () => {
      const releaseVersion = $('release-version').value.trim();
      const releaseNotes = $('release-notes').value.trim();
      const channels = checkboxes.filter((box) => box.checked).map((box) => box.value);

      if (!SEMVER_RE.test(releaseVersion)) {
        setError($('publish-error'), '版本号格式不正确，需符合 vX.Y.Z（例如 v0.0.1）');
        return;
      }
      if (!releaseNotes) {
        setError($('publish-error'), '请输入版本说明');
        return;
      }
      if (channels.length === 0) {
        setError($('publish-error'), '请至少勾选 1 个发布渠道');
        return;
      }
      setError($('publish-error'), '');
      const pubRes = await api('POST', `/api/agents/${encodeURIComponent(appId)}/publish`, {
        releaseVersion,
        releaseNotes,
        channels,
      });
      if (!pubRes.ok) {
        setError($('publish-error'), pubRes.data.message || '发布失败');
        return;
      }
      window.location.href = '/';
    });
  }

  const page = document.body?.dataset?.page;
  initGlobalSider(page);
  if (page === 'list') {
    initListPage();
  } else if (page === 'config') {
    void initConfigPage();
  } else if (page === 'publish') {
    void initPublishPage();
  }
})();
