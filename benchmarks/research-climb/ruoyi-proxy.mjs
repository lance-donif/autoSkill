#!/usr/bin/env node
// Minimal static + /prod-api reverse proxy for RuoYi-Vue3 frontend -> Spring Boot backend.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.RUOYI_FRONT_PORT || 19105);
const BACKEND_HOST = process.env.RUOYI_BACK_HOST || '127.0.0.1';
const BACKEND_PORT = Number(process.env.RUOYI_BACK_PORT || 18080);
const DIST_DIR = process.env.RUOYI_DIST_DIR || '/home/antigravity/lance-donif/benchmark_sites/ruoyi-vue3/dist';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function serveStatic(req, res) {
  const cleanUrl = (req.url || '/').split('?')[0];
  let rel = cleanUrl === '/' ? '/index.html' : cleanUrl;
  let filePath = path.normalize(path.join(DIST_DIR, rel));
  if (!filePath.startsWith(path.normalize(DIST_DIR))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/prod-api/') || url === '/prod-api') {
    const targetPath = url.replace(/^\/prod-api/, '') || '/';
    const headers = { ...req.headers, host: `${BACKEND_HOST}:${BACKEND_PORT}` };
    const proxyReq = http.request(
      { hostname: BACKEND_HOST, port: BACKEND_PORT, path: targetPath, method: req.method, headers },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 502, msg: `proxy_error: ${err.message}` }));
    });
    req.pipe(proxyReq);
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`ruoyi-proxy listening on http://127.0.0.1:${PORT} -> http://${BACKEND_HOST}:${BACKEND_PORT}`);
});
