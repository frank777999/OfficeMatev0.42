/**
 * server.js — API 路由 + 静态页面服务
 * 启动：node server.js → http://localhost:3000
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const harness = require('./agent/harness');
const mem = require('./agent/tools/memory');
const OBS = require('./agent/tools/observability');

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.join(__dirname, 'web');

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    /* ---- API ---- */
    if (req.method === 'POST' && url.pathname === '/api/meeting') {
      const body = await readBody(req);
      const result = await harness.runTask('meeting_minutes', body);
      return json(res, 200, { ok: true, result });
    }

    if (req.method === 'POST' && url.pathname === '/api/report') {
      const body = await readBody(req);
      const result = await harness.runTask('weekly_report', body);
      return json(res, 200, { ok: true, result });
    }

    if (req.method === 'GET' && url.pathname === '/api/items') {
      return json(res, 200, { ok: true, items: mem.listItems() });
    }

    if (req.method === 'GET' && url.pathname === '/api/memory') {
      return json(res, 200, { ok: true, ...mem.fullDump() });
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      return json(res, 200, {
        ok: true,
        runs: OBS.readRuns(+url.searchParams.get('limit') || 50),
        llm_calls: OBS.readLLMCalls(+url.searchParams.get('limit') || 50),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/reset') {
      // 自测用：清空记忆库与日志（演示前重置）
      for (const f of ['action_items.json', 'meetings.json', 'weekly_reports.json']) {
        const p = path.join(__dirname, 'data', 'memory', f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      for (const f of ['runs.jsonl', 'llm_calls.jsonl']) {
        const p = path.join(__dirname, 'data', 'logs', f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      return json(res, 200, { ok: true, reset: true });
    }

    /* ---- 静态页面 ---- */
    let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const fp = path.join(WEB_DIR, file);
    if (fp.startsWith(WEB_DIR) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp);
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(fs.readFileSync(fp));
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`OfficeMate demo → http://localhost:${PORT}`);
});
