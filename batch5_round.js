// 评测跑批：批次 5「一键下单」全链路单轮（清空记忆库 → 三场会议 → 周报 → 导出结果）
// 用法：先在另一个终端运行 node server.js，再运行 node batch5_round.js <轮次号>
// 同一个版本连跑 3 次、轮次号分别填 1/2/3，三轮结果取平均，单轮不作数
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE || 'http://localhost:3000';
const ROUND = process.argv[2] || 'x';
const DIR = path.join(__dirname, 'data', 'sample_meetings');
const MEETINGS = [
  { file: 'batch5_01_项目周会_20261109.txt', title: '一键下单·第7次项目周会', date: '2026-11-09' },
  { file: 'batch5_02_需求与技术方案评审会_20261112.txt', title: '一键下单·需求与技术方案评审', date: '2026-11-12' },
  { file: 'batch5_03_灰度故障复盘会_20261124.txt', title: '一键下单·灰度故障复盘', date: '2026-11-24' },
];

async function post(pathname, body) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(BASE + pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(300000), // 单次请求 5 分钟超时，防止服务卡住时客户端一直等
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      console.error(`  [重试 ${attempt}/3] ${pathname}: ${e.message}`);
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 5000 * attempt));
    }
  }
}

(async () => {
  console.log(`== 评测跑批 第 ${ROUND} 轮 ==`);
  const t0 = Date.now();
  await post('/api/reset');

  for (const m of MEETINGS) {
    const text = fs.readFileSync(path.join(DIR, m.file), 'utf8').replace(/^\uFEFF/, '');
    const ts = Date.now();
    const res = await post('/api/meeting', { meeting_text: text, title: m.title, date: m.date });
    const r = res.result;
    console.log(`[${m.date}] ${m.title}：提取 ${r.extracted_items.length} 条｜状态更新 ${r.status_changes.length} 条｜证据与任务不对应被拦下 ${(r.binding_rejected || []).length} 条｜${((Date.now() - ts) / 1000).toFixed(0)}s`);
    for (const c of r.status_changes) {
      console.log(`    ${c.item_id} ${c.from}→${c.to}｜${(c.content || '').slice(0, 34)}｜证据:${(c.evidence || '').slice(0, 40)}｜规则:${c.binding_rule}`);
    }
    for (const b of (r.binding_rejected || [])) {
      console.log(`    拦下 ${b.item_id} ${b.new_status}｜${(b.quote || '').slice(0, 40)}｜${b.rule}`);
    }
  }

  // 周报（11/24 所在的业务周）
  const rep = await post('/api/report', { date: '2026-11-24' });
  const rr = rep.result;
  console.log(`\n周报 ${rr.week}：stats=${JSON.stringify(rr.stats)}`);
  console.log(`数字校验：${rr.number_check && rr.number_check.length ? '不一致 ' + JSON.stringify(rr.number_check) : '全部一致'}`);
  fs.writeFileSync(__dirname + `/data/rerun_round${ROUND}_report.txt`, rr.content);

  // 导出全部行动项
  const items = await fetch(BASE + '/api/items').then(r => r.json());
  fs.writeFileSync(__dirname + `/data/rerun_round${ROUND}_items.json`, JSON.stringify(items, null, 2));
  const byStatus = {};
  for (const it of items.items) byStatus[it.status] = (byStatus[it.status] || 0) + 1;
  console.log(`导出 ${items.items.length} 条｜状态分布: ${JSON.stringify(byStatus)}｜总耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})().catch(e => { console.error('跑批失败：', e.message); process.exit(1); });
