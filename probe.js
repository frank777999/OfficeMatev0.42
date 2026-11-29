// 跑批前的服务检查：清空记忆库 → 跑第 1 场会议 → 跑第 2 场会议，看第 2 场提取出多少条
// 第 2 场应提取 12 条；不是 12 条说明模型服务的输出不稳定，先不要跑正式的三轮
// 用法：先在另一个终端运行 node server.js，再运行 node probe.js
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://localhost:3000';
const DIR = path.join(__dirname, 'data', 'sample_meetings');
const MEETINGS = [
  { file: 'batch5_01_项目周会_20261109.txt', title: '一键下单·第7次项目周会', date: '2026-11-09', expect: 10 },
  { file: 'batch5_02_需求与技术方案评审会_20261112.txt', title: '一键下单·需求与技术方案评审', date: '2026-11-12', expect: 12 },
];

async function post(p, body) {
  const res = await fetch(BASE + p, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

(async () => {
  let n2 = null;
  await post('/api/reset');
  for (const m of MEETINGS) {
    const text = fs.readFileSync(path.join(DIR, m.file), 'utf8').replace(/^\uFEFF/, '');
    const r = await post('/api/meeting', { meeting_text: text, title: m.title, date: m.date });
    const n = r.result.extracted_items.length;
    console.log(`${m.date} ${m.title}：提取 ${n} 条（应 ${m.expect}）`);
    n2 = n;
  }
  console.log(n2 === 12 ? '检查通过：服务稳定，可以跑三轮' : `检查未通过：第 2 场提取 ${n2} 条，不是 12 条，服务输出不稳定，先停`);
  process.exit(n2 === 12 ? 0 : 1);
})().catch(e => { console.error('检查脚本运行失败：', e.message); process.exit(1); });
