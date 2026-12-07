// Two-origin browser fixture with mixed frame/shadow scopes and root decoys.
import { createServer } from 'node:http';

export const CONTEXT = [
  { kind: 'shadow', locators: [{ by: 'css', value: '#top-shell' }] },
  { kind: 'frame', locators: [{ by: 'css', value: '#remote-frame' }] },
  { kind: 'shadow', locators: [{ by: 'css', value: '#middle-shell' }] },
  { kind: 'frame', locators: [{ by: 'css', value: '#inner-frame' }] },
  { kind: 'shadow', locators: [{ by: 'css', value: '#leaf-shell' }] },
];

export class LocatorSite {
  constructor() {
    this._hits = [];
    this.servers = [];
    this.base_url = '';
    this.other_url = '';
  }

  async start() {
    const create = () => createServer((req, res) => {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      let body;
      let contentType;
      if (parsed.pathname === '/hit') {
        this._hits.push({
          where: parsed.searchParams.get('where') || '',
          value: parsed.searchParams.get('value') || '',
        });
        body = JSON.stringify({ saved: true });
        contentType = 'application/json';
      } else {
        body = this.document(parsed.pathname);
        contentType = 'text/html; charset=utf-8';
      }
      const raw = Buffer.from(body, 'utf8');
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(raw.length),
        'Access-Control-Allow-Origin': '*',
      });
      res.end(raw);
    });
    for (let i = 0; i < 2; i += 1) {
      const server = create();
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      this.servers.push(server);
    }
    this.base_url = `http://127.0.0.1:${this.servers[0].address().port}`;
    this.other_url = `http://127.0.0.1:${this.servers[1].address().port}`;
    return this;
  }

  async close() {
    for (const server of this.servers) {
      await new Promise((r) => {
        server.close(r);
        server.closeIdleConnections?.();
      });
    }
  }

  get context() {
    return structuredClone(CONTEXT);
  }

  get hits() {
    return structuredClone(this._hits);
  }

  config(timeoutSeconds = 2) {
    return {
      base_url: this.base_url,
      allowed_origins: [this.base_url, this.other_url],
      timeout_seconds: timeoutSeconds,
      page_load_seconds: 10,
    };
  }

  static form() {
    return `<section id="content"><label for="name">项目名称</label>
<input id="name" data-testid="name" placeholder="输入项目名称" value="原名称">
<button id="save" data-testid="save">保存</button><p id="result" data-testid="result">尚未保存</p>
<p id="present" data-testid="present">一直可见</p>
<button id="quoted">包含 &quot;双引号&quot; 和 '单引号'</button>
<button class="duplicate">同名</button><button class="duplicate">同名</button></section>`;
  }

  wire(scope, where) {
    return `(function(root) {
  root.querySelector('#save').onclick = async function() {
    const value = root.querySelector('#name').value;
    const response = await fetch(${JSON.stringify(this.base_url)} + '/hit?where=' + ${JSON.stringify(where)} + '&value=' + encodeURIComponent(value));
    if ((await response.json()).saved) root.querySelector('#result').textContent = '保存成功：' + value;
  };
})(${scope});`;
  }

  static mount(host, content) {
    return `document.getElementById(${JSON.stringify(host)}).attachShadow({mode:'open'}).innerHTML=${JSON.stringify(content)};`;
  }

  document(path) {
    let content;
    let script;
    if (path === '/outer') {
      content = LocatorSite.form() + '<div id="middle-shell"></div>';
      const inner = `<section id="frame-anchor"><iframe id="inner-frame" title="内层" src="${this.base_url}/inner"></iframe></section>`;
      script = this.wire('document', 'outer-decoy') + LocatorSite.mount('middle-shell', inner);
    } else if (path === '/inner') {
      content = LocatorSite.form() + '<div id="leaf-shell"></div>';
      script = this.wire('document', 'inner-decoy')
        + LocatorSite.mount('leaf-shell', LocatorSite.form())
        + this.wire("document.getElementById('leaf-shell').shadowRoot", 'leaf');
    } else if (path === '/decoy') {
      content = LocatorSite.form();
      script = this.wire('document', 'sibling-decoy');
    } else if (path === '/plain') {
      content = LocatorSite.form();
      script = this.wire('document', 'plain');
    } else {
      content = LocatorSite.form()
        + '<div id="top-shell"></div><div id="closed-shell"></div>'
        + `<iframe id="sibling-frame" title="同名干扰" src="${this.other_url}/decoy"></iframe>`;
      const frame = `<section id="frame-anchor"><iframe id="remote-frame" title="跨域" src="${this.other_url}/outer"></iframe></section>`;
      script = this.wire('document', 'root-decoy')
        + LocatorSite.mount('top-shell', frame)
        + "document.getElementById('closed-shell').attachShadow({mode:'closed'}).innerHTML='<button>不可访问</button>';";
    }
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>定位上下文验收</title><body>${content}<script>${script}</script></body></html>`;
  }

  automation(value = '新的项目', { mixed = true, forceXpath = false } = {}) {
    const target = (name, tag) => {
      const primary = { by: 'testid', value: forceXpath ? `missing-${name}` : name };
      const xpath = { by: 'xpath', value: `.//${tag}[@id='${name}']`, xpath_anchor: '#content' };
      return forceXpath ? [primary, xpath] : [primary, { by: 'css', value: `#${name}` }, xpath];
    };
    const scoped = (step) => (mixed ? { ...step, context: this.context } : step);
    return {
      start_url: mixed ? '/mixed' : '/plain',
      actions: [
        scoped({ action: 'fill', locators: target('name', 'input'), value }),
        scoped({ action: 'click', locators: target('save', 'button') }),
      ],
      assertions: [
        scoped({ assertion: 'text', locators: target('result', 'p'), expected: `保存成功：${value}` }),
      ],
    };
  }
}
