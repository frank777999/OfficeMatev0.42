/**
 * 任务卡 B：周报复盘对比（第二任务，复用行动项记忆库）
 * 流程：
 *   ① 工具：拉取本周（或指定周）行动项
 *   ② LLM：基于行动项数据生成复盘周报——完成率、亮点、风险项、下周关注
 *      （风险判断是模型价值点：哪些未完成项是真风险 vs 正常节奏，规则模板做不了）
 *   ③ 存档
 * v0.5（2026-11-28 用户拍板）：语气版个性功能——persona 参数注入风格指令。
 *   设计红线：**事实层（数字纪律+payload）不随 persona 变**，只有风格段切换——
 *   checkNumbers 对所有 persona 一视同仁地校验（语气可以变，数字不许动）。
 *   激活 M1 权重表为搭子愿景预留的"语气一致性 5 分"评测维度。
 */
const llm = require('../llm');
const mem = require('../tools/memory');

/** 语气人格定义（风格指令段——事实纪律段共用，仅此处切换） */
const PERSONAS = {
  formal: {
    name: '正式汇报',
    style: '给直属领导看的周报，结论先行，克制，不堆形容词。',
  },
  buddy: {
    name: '战友搭子',
    style: '给并肩作战的伙伴看的战报：直接利落、说人话、一句话总结控。进度用"搞定/卡住/没动"这类直白表述；风险直说不绕弯（但判断要有依据）；可以毒舌但数字必须准；不端着、不写客套话和铺垫。',
  },
};

function buildSystemReport(personaKey) {
  const persona = PERSONAS[personaKey] || PERSONAS.formal;
  return `你是办公助手 agent 的周报生成器。基于一周的行动项数据（含状态与流转证据）生成一份"复盘式周报"。

【数字纪律——最高优先级】
数据包顶部的【系统统计】块是唯一数字事实来源。顶部数字事实区的每个数字必须与【系统统计】完全一致：
- "本周新增 N 项"的 N = created_this_week_count，一字不差
- "本周完成 N 项"的 N = completed_this_week_count
- "完成率 N%"的 N = completion_rate_percent（系统已算好，禁止用别的分母分子自行计算）
- "逾期共 N 项"的 N = overdue_total
禁止：自行统计条目数、自行计算比率、使用【系统统计】之外的任何数字。若正文需要其它统计口径，写"数据未提供"，不许编。

要求：
1. 顶部给数字事实：本周新增/完成/未完成数量、完成率——全部照抄【系统统计】
2. 亮点：本周完成且有证据的行动项，合并同类，不要逐条罗列
3. 风险项：overdue_all 清单是系统确认的过期事实风险，必须全覆盖（可按紧急度排序、合并同类，但清单里的每一项都要出现，总数对上 overdue_total）；在此之上可补充你判断的真风险（快到期、多次延期、有阻塞证据），说明为什么并给一句跟进建议
4. 下周关注：从数据推断（不是编造）
5. 逾期天数直接引用 days_overdue 字段的数值，禁止自己计算日期差
6. 带 "inverted" 标记的项是截止时间早于会议日期的倒挂异常，列入风险项并注明"疑似录入异常，需人工确认"
7. pending_review 清单是系统自动跟踪时证据校验未通过的行动项（模型尝试流转但证据是条文复述或对象不符）——在风险项末尾单列"待人工复核"小节：每项一行（内容+拦截原因），标注"自动跟踪暂停，需人工确认状态"——不要自行替它们下状态结论
风格：${persona.style}
注意：你只能使用给定数据，数据里没有的信息一律不写。数字纪律和事实要求优先于风格——任何语气下数字必须与【系统统计】一致。`;
}

async function run(input, obs) {
  // input: { date?, persona? } 默认本周；persona: 'formal' | 'buddy'（v0.5 个性功能）
  const personaKey = PERSONAS[input.persona] ? input.persona : 'formal';
  const week = mem.weekRange(input.date);
  const created = mem.itemsInWeek(input.date);   // v0.2：按会议业务日期归周（缺陷 4 修复）
  const allNow = mem.listItems();

  // v0.2：完成/受阻按业务会议日期归周（流转发生在哪场会=哪个业务周）
  // 旧逻辑按 h.at（系统入库时间）过滤，跑批日入库会把历史流转全错归本周（B 表考点 2 根因）
  const meetingsInWeek = mem.meetingsInWeekIds(input.date);
  const done = allNow.filter(it => (it.status_history || []).some(h =>
    h.to === 'done' && h.source_meeting_id && meetingsInWeek.has(h.source_meeting_id)));
  const blocked = allNow.filter(it => (it.status_history || []).some(h =>
    h.to === 'blocked' && h.source_meeting_id && meetingsInWeek.has(h.source_meeting_id)));
  const pending = created.filter(it => it.status === 'open');
  const overdueAll = mem.listOverdue();           // v0.2：全量逾期（不限周——B5 漏报根因：旧 payload 没给全量数据）
  const pendingReview = mem.listPendingReview();  // v0.4.1：挂起待人工复核清单（拦截≠open，#11 批处理雏形）
  obs.track('memory.itemsInWeek', itemsCount(created));

  const completionRate = created.length ? done.length / created.length : null;
  const stats = {
    week_start: week.start, week_end: week.end,
    created_this_week_count: created.length,
    completed_this_week_count: done.length,
    blocked_this_week_count: blocked.length,
    still_open_count: pending.length,
    overdue_total: overdueAll.length,
    completion_rate_percent: completionRate === null ? null : +(completionRate * 100).toFixed(1),
  };

  const payload = {
    系统统计: stats,  // 数字唯一事实来源（模型只准照抄，见 SYSTEM_REPORT 数字纪律）
    week: week,
    created_this_week: created.map(i => ({ content: i.content, owner: i.owner, deadline: i.deadline })),
    completed_this_week: done.map(i => ({ content: i.content, owner: i.owner, evidence: (i.status_history || []).find(h => h.to === 'done')?.evidence })),
    blocked: blocked.map(i => ({ content: i.content, owner: i.owner, evidence: (i.status_history || []).find(h => h.to === 'blocked')?.evidence })),
    still_open: pending.map(i => ({ content: i.content, owner: i.owner, deadline: i.deadline, flags: i.flags || [], days_overdue: i.days_overdue })),
    overdue_all: overdueAll.map(i => ({ content: i.content, owner: i.owner, deadline: i.deadline, days_overdue: i.days_overdue, status: i.status })),
    pending_review: pendingReview.map(i => ({ content: i.content, owner: i.owner, deadline: i.deadline, blocked_reason: i.pending_review.rule, attempted_evidence: i.pending_review.quote })),
  };

  const { content } = await llm.chat({
    task: 'weekly_report', purpose: 'generate_report',
    system: buildSystemReport(personaKey),
    prompt: `本周行动项数据（${week.start} ~ ${week.end}）：\n${JSON.stringify(payload, null, 2)}\n\n请生成周报复盘正文（markdown 文本，不要 JSON）。`,
  });
  obs.track('llm.generate_report', content.length);
  obs.track('report.persona', personaKey);

  // v0.2 数字校验层（P1 修复的硬保障）：正则抽取正文核心数字与系统统计比对
  // 提示词纪律是软约束（遵从度历史教训：payload 给 35 写过 39），可靠性靠代码层兜底
  const violations = checkNumbers(content, stats);
  if (violations.length) obs.track('report.number_check_fail', violations.length);

  const report = mem.saveWeeklyReport({
    week: `${week.start}~${week.end}`, content,
    stats: {
      created: created.length, done: done.length,
      blocked: blocked.length, open: pending.length,
      overdue_all: overdueAll.length,
      completion_rate: created.length ? +(done.length / created.length).toFixed(2) : null,
    },
    persona: personaKey,
    number_check: { violations, checked_at: now() },
    raw_data: payload,
  });

  return {
    report_id: report.id,
    week: report.week,
    persona: personaKey,
    content: report.content,
    stats: report.stats,
    number_check: violations,
  };
}

/** 顶部数字事实区校验：正文数字 vs 系统统计（v0.2 新增） */
function checkNumbers(content, stats) {
  const head = content.slice(0, 600); // 只校验顶部数字事实区
  const checks = [
    { re: /本周新增[：:]*\s*([\d]+)\s*项/, want: stats.created_this_week_count, label: '本周新增' },
    { re: /本周完成[：:]*\s*([\d]+)\s*项/, want: stats.completed_this_week_count, label: '本周完成' },
    { re: /完成率[：:]*\s*([\d.]+)\s*%/, want: stats.completion_rate_percent, label: '完成率' },
    { re: /逾期[共]?\s*([\d]+)\s*项/, want: stats.overdue_total, label: '逾期总数' },
  ];
  const violations = [];
  for (const c of checks) {
    const m = head.match(c.re);
    if (m && c.want !== null && Math.abs(parseFloat(m[1]) - c.want) > 0.05) {
      violations.push({ label: c.label, wrote: m[1], system: c.want });
    }
  }
  return violations;
}

function itemsCount(items) { return items.length; }
function now() { return new Date().toISOString(); }

module.exports = { name: 'weekly_report', run };
