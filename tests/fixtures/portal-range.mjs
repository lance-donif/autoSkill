// Loopback range shaped like a portal that hosts a sub-platform: a header menu that renders late next to a namesake tab,
// a list whose names are truncated by script, a create dialog kept at the end of <body> beside a hidden namesake button,
// a config page whose whole content lives in a same-origin iframe, and toasts that vanish after a moment.
import { createServer } from 'node:http';

const PAGE = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font: 14px/1.6 sans-serif; margin: 0; }
  .app_header, .side, .tabs, .shelf { display: flex; gap: 16px; padding: 8px 16px; }
  .header_menus-item, .nav, .tab, .agent_item .name { cursor: pointer; }
  .agent_item { border: 1px solid #ccc; margin: 8px 16px; padding: 8px; }
  .ops { visibility: hidden; }
  .agent_item:hover .ops { visibility: visible; }
  .el-message { position: fixed; top: 8px; left: 40%; background: #e1f3d8; padding: 6px 12px; }
  [role="dialog"], .el-popconfirm { position: fixed; top: 20%; left: 30%; background: #fff; border: 1px solid #999; padding: 16px; }
  iframe { width: 100%; height: 600px; border: 0; }
</style></head><body>${body}</body></html>`;

const TOAST_JS = `function toast(text) {
  const node = document.createElement('div');
  node.className = 'el-message';
  node.setAttribute('role', 'alert');
  node.textContent = text;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 1500);
}`;

const HOME = PAGE('门户首页', `<div id="app"><div class="main_app">
  <div class="app_header"><div class="header_menus"><div class="header_menus_list" id="menus"></div></div></div>
  <h3>平台货架</h3>
  <div class="shelf"><span class="tab">算力仓库</span><span class="tab">智能体</span></div>
  <p id="shelf-view">算力仓库内容</p>
</div></div>
<script>
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => { document.getElementById('shelf-view').textContent = tab.textContent + '内容'; });
  }
  // The header arrives after the shelf, as a menu loaded with the user's permissions does.
  setTimeout(() => {
    for (const name of ['首页', '数据集', '智能体']) {
      const item = document.createElement('span');
      item.className = 'header_menus-item';
      item.textContent = name;
      item.addEventListener('click', () => { if (name === '智能体') location.href = '/platform/chat'; });
      document.getElementById('menus').appendChild(item);
    }
  }, 700);
</script>`);

const CHAT = PAGE('智能体平台', `<div id="app"><div class="side">
  <div><span class="nav">智能体对话</span></div>
  <div><span class="nav">项目开发</span></div>
</div><p>智能体对话页</p></div>
<script>document.querySelectorAll('.nav')[1].addEventListener('click', () => { location.href = '/platform/list'; });</script>`);

// With login on: the chat page also offers a sample question that answers in place, a feature to test on the page reached.
const CHAT_SIGNED_IN = CHAT.replace('<p>智能体对话页</p>', '<p>智能体对话页</p><button class="sample">示例问题</button><p class="answer"></p>')
  .replace('</script>', "document.querySelector('.sample').addEventListener('click', () => { document.querySelector('.answer').textContent = '示例回答：你好'; });</script>");

// Shown in place of any page until the mock account signs in; the session cookie carries the login to every page.
const LOGIN = PAGE('登录', `<main><h3>账号登录</h3>
  <div><label for="mock-user">账号</label><input id="mock-user"></div>
  <div><label for="mock-pass">密码</label><input id="mock-pass" type="password"></div>
  <p class="error"></p><button class="login">登录</button>
</main>
<script>
  document.querySelector('.login').addEventListener('click', async () => {
    const reply = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ username: document.getElementById('mock-user').value, password: document.getElementById('mock-pass').value }) });
    if (reply.ok) location.reload();
    else document.querySelector('.error').textContent = '账号或密码错误';
  });
</script>`);

export const MOCK_PORTAL_LOGIN = Object.freeze({ username: 'mock_user', password: 'MockPass!001' });

const LIST = PAGE('智能体列表', `<div id="app"><main>
  <div class="tabs"><div class="tab active">智能体</div><div class="tab">同步的智能体</div></div>
  <div class="header_right">
    <input placeholder="输入智能体名称" class="search">
    <button class="el-button el-button--primary create">创建智能体</button>
  </div>
  <div class="total"></div>
  <div class="list"></div>
</main></div>
<div class="el-dialog" style="display: none"><p>早先的弹窗</p><button>确定</button></div>
<script>
  ${TOAST_JS}
  let agents = [];
  const short = (name) => (name.length > 12 ? name.slice(0, 12) + '...' : name);
  function render() {
    const keyword = document.querySelector('.search').value.trim();
    const rows = agents.filter((item) => item.name.includes(keyword));
    document.querySelector('.total').textContent = '共 ' + rows.length + ' 条';
    const list = document.querySelector('.list');
    list.replaceChildren();
    for (const item of rows) {
      const card = document.createElement('div');
      card.className = 'agent_item';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = short(item.name);
      name.addEventListener('click', () => { location.href = '/platform/config?appId=' + item.id; });
      const desc = document.createElement('div');
      desc.className = 'desc';
      desc.textContent = item.description;
      const ops = document.createElement('span');
      ops.className = 'ops';
      const remove = document.createElement('button');
      remove.className = 'icon-shanchu1';
      remove.innerHTML = '<i class="iconfont"></i>';
      remove.addEventListener('click', () => confirmRemove(item));
      ops.appendChild(remove);
      card.append(name, desc, ops);
      list.appendChild(card);
    }
  }
  function confirmRemove(item) {
    const box = document.createElement('div');
    box.className = 'el-popconfirm';
    box.innerHTML = '<p>确认要删除吗?</p><button class="cancel">取消</button> <button class="el-button--primary">确定</button>';
    box.querySelector('.cancel').addEventListener('click', () => box.remove());
    box.querySelector('.el-button--primary').addEventListener('click', async () => {
      await fetch('/api/agents/' + item.id, { method: 'DELETE' });
      box.remove();
      toast('删除成功');
      load();
    });
    document.body.appendChild(box);
  }
  async function load() { agents = await (await fetch('/api/agents')).json(); render(); }
  document.querySelector('.search').addEventListener('input', render);
  document.querySelector('.create').addEventListener('click', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', '创建智能体');
    dialog.innerHTML = '<h2>创建智能体</h2>'
      + '<div><label for="agent-name-field">智能体名称</label><input id="agent-name-field" placeholder="给智能体起一个独一无二的名称"></div>'
      + '<div><label for="agent-desc-field">智能体功能描述</label><textarea id="agent-desc-field" placeholder="请描述你希望应用扮演什么角色"></textarea></div>'
      + '<p class="error"></p><button class="cancel">取消</button> <button class="el-button--primary">确定</button>';
    dialog.querySelector('.cancel').addEventListener('click', () => dialog.remove());
    dialog.querySelector('.el-button--primary').addEventListener('click', async () => {
      const name = dialog.querySelector('input').value.trim();
      if (!name) { dialog.querySelector('.error').textContent = '请输入智能体名称'; return; }
      const created = await (await fetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, description: dialog.querySelector('textarea').value }) })).json();
      location.href = '/platform/config?appId=' + created.id;
    });
    document.body.appendChild(dialog);
  });
  load();
</script>`);

const CONFIG = (appId) => PAGE('智能体配置', `<div id="app"><iframe class="iframe-content" src="/platform/config-inner?appId=${appId}"></iframe></div>`);

const CONFIG_INNER = (agent) => PAGE('配置', `<main>
  <button class="back"><i class="iconfont"></i>返回</button>
  <button class="backup"><i class="iconfont ic_config-backup"></i></button>
  <button class="save">保存草稿</button>
  <h3 class="agent-name"></h3>
  <div><label>*功能简介</label><textarea aria-label="*功能简介" class="intro"></textarea></div>
</main>
<script>
  ${TOAST_JS}
  const agent = ${JSON.stringify(agent)};
  document.querySelector('.agent-name').textContent = agent.name;
  document.querySelector('.intro').value = agent.description;
  document.querySelector('.back').addEventListener('click', () => { top.location.href = '/platform/list'; });
  document.querySelector('.save').addEventListener('click', async () => {
    await fetch('/api/agents/' + agent.id, { method: 'PUT', body: JSON.stringify({ description: document.querySelector('.intro').value }) });
    toast('保存成功');
  });
</script>`);

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

/** Start the range on a loopback port; `server.agents` exposes the records it holds. */
export function makePortal(port = 0, host = '127.0.0.1', { login = false } = {}) {
  const agents = [];
  // Record ids differ on every run, like server-generated ids do.
  let nextId = 429_000_000_000 + Math.floor(Math.random() * 1_000_000);
  const send = (response, status, type, body) => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    response.end(body);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const html = (body) => send(response, 200, 'text/html; charset=utf-8', body);
    const json = (body, status = 200) => send(response, status, 'application/json; charset=utf-8', JSON.stringify(body));
    const id = Number(url.pathname.split('/').at(-1));
    if (login && url.pathname === '/api/login' && request.method === 'POST') {
      const body = await readJson(request);
      if (body.username !== MOCK_PORTAL_LOGIN.username || body.password !== MOCK_PORTAL_LOGIN.password) return json({ ok: false }, 401);
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': 'mock_session=mock-token-001; Path=/; SameSite=Lax' });
      return response.end('{"ok":true}');
    }
    const signedIn = !login || /(?:^|;\s*)mock_session=mock-token-001/.test(request.headers.cookie || '');
    if (!signedIn && (url.pathname === '/' || url.pathname.startsWith('/platform/'))) return html(LOGIN);
    if (url.pathname === '/') return html(HOME);
    if (url.pathname === '/platform/chat') return html(login ? CHAT_SIGNED_IN : CHAT);
    if (url.pathname === '/platform/list') return html(LIST);
    if (url.pathname === '/platform/config') return html(CONFIG(Number(url.searchParams.get('appId'))));
    if (url.pathname === '/platform/config-inner') {
      const agent = agents.find((item) => item.id === Number(url.searchParams.get('appId')));
      return agent ? html(CONFIG_INNER(agent)) : send(response, 404, 'text/plain; charset=utf-8', '');
    }
    if (url.pathname === '/api/agents' && request.method === 'GET') return json(agents);
    if (url.pathname === '/api/agents' && request.method === 'POST') {
      const body = await readJson(request);
      const agent = { id: nextId, name: String(body.name ?? ''), description: String(body.description ?? '') };
      nextId += 1;
      agents.unshift(agent);
      return json(agent);
    }
    const agent = agents.find((item) => item.id === id);
    if (url.pathname.startsWith('/api/agents/') && agent && request.method === 'PUT') {
      Object.assign(agent, { description: String((await readJson(request)).description ?? agent.description) });
      return json(agent);
    }
    if (url.pathname.startsWith('/api/agents/') && agent && request.method === 'DELETE') {
      agents.splice(agents.indexOf(agent), 1);
      return json({ ok: true });
    }
    return send(response, 404, 'text/plain; charset=utf-8', '');
  });
  server.agents = agents;
  return new Promise((done) => { server.listen(port, host, () => { server.serverPort = server.address().port; done(server); }); });
}
