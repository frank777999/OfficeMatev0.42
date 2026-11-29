/**
 * memory.js — 文件记忆库（行动项 + 会议存档 + 周报存档）
 * 设计理由：JSON 文件可审计（用户直接打开看 agent 记了什么=透明页落地）；
 * 状态流转必须带"证据引用"（会议原文），防幻觉。
 */
const fs = require('fs');
const path = require('path');

const MEM_DIR = path.join(__dirname, '..', '..', 'data', 'memory');
const ITEMS_FILE = path.join(MEM_DIR, 'action_items.json');
const MEETINGS_FILE = path.join(MEM_DIR, 'meetings.json');
const REPORTS_FILE = path.join(MEM_DIR, 'weekly_reports.json');

function load(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function save(file, data) {
  fs.mkdirSync(MEM_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function now() { return new Date().toISOString(); }

/* ---------------- 会议存档 ---------------- */

function saveMeeting({ title, raw_text, date }) {
  const db = load(MEETINGS_FILE, { meetings: [] });
  const m = {
    id: `mtg_${String(db.meetings.length + 1).padStart(3, '0')}`,
    title: title || '未命名会议',
    date: date || now().slice(0, 10),
    raw_text,
    created_at: now(),
  };
  db.meetings.push(m);
  save(MEETINGS_FILE, db);
  return m;
}

function listMeetings() {
  return load(MEETINGS_FILE, { meetings: [] }).meetings;
}

/* ---------------- 行动项 ---------------- */

/**
 * 写入新行动项
 * @param {Object} it - { content, owner, deadline, quote, source_meeting_id }
 */
function addActionItem(it) {
  const db = load(ITEMS_FILE, { items: [] });
  // 截止日期审核（缺陷 5/10 修复：代码层判定，模型只准引用结果——缺陷 8/25 教训）
  // 只审计规范格式 YYYY-MM-DD（缺陷 18 的规范化层是后续独立修复）
  const mdb = load(MEETINGS_FILE, { meetings: [] });
  const srcMeeting = mdb.meetings.find(m => m.id === it.source_meeting_id);
  const meetingDate = srcMeeting ? srcMeeting.date : null;
  const flags = [];
  let days_overdue = null;
  const dl = String(it.deadline || '');
  const m = dl.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) {
    const d = m[1];
    const today = now().slice(0, 10);
    if (meetingDate && d < meetingDate) {
      flags.push('inverted');       // 倒挂：截止早于会议日期，逻辑不可能（缺陷 10）
    } else if (d < today) {
      flags.push('overdue');        // 补录场景已过期：布置时合理，录入时已过截止（缺陷 5）
      days_overdue = Math.round((Date.parse(today) - Date.parse(d)) / 86400000);
    }
  }
  const item = {
    id: `ai_${String(db.items.length + 1).padStart(3, '0')}`,
    content: it.content,
    owner: it.owner || '未指明',
    deadline: it.deadline || null,
    quote: it.quote || '',            // 会议原文引用（防幻觉锚点）
    source_meeting_id: it.source_meeting_id,
    created_at: now(),
    status: 'open',                   // open | done | blocked | cancelled（v0.2 新增取消态）
    flags,                            // inverted（倒挂）/ overdue（已过期）——代码判定标记
    days_overdue,                     // 已逾期天数（代码计算，模型/周报只准引用，禁止自算）
    status_history: [{ at: now(), from: null, to: 'open', evidence: '创建' }],
  };
  db.items.push(item);
  save(ITEMS_FILE, db);
  return item;
}

/** 全量行动项（看板用） */
function listItems(filter = {}) {
  const items = load(ITEMS_FILE, { items: [] }).items;
  return items.filter(it =>
    (filter.status ? it.status === filter.status : true) &&
    (filter.source_meeting_id ? it.source_meeting_id === filter.source_meeting_id : true)
  );
}

/** open 状态的旧行动项（跨会议跟踪用） */
function listOpenItems() { return listItems({ status: 'open' }); }

/**
 * v0.4.1 挂起机制（用户 21:04 拍板方案 A）：
 * 被证据校验拦截（复述/对象绑定不过）的项标记 pending_review——
 * 拦截≠open：业务状态保持 open（看板/周报照常），记录被否决的 quote。
 * v0.4.2（11-28 用户指令修正）：quote 级否决——挂起项**仍进下一场跟踪清单**；
 * 下场若模型给同款证据（与已否决 quote 高重叠）→代码快速拒绝（不重复撞墙）；
 * 若是新证据 → 允许重判（通过双重校验则流转+解除挂起，否则更新否决 quote）。
 * 哲学：否决的是那条证据，不是封杀整个项（v0.4.1 教训：A-07 被封杀后
 * 03 会的真取消证据进不来——五轮金字段的 cancelled 被挂死）。
 */
function setPendingReview(id, { rule, quote }) {
  const db = load(ITEMS_FILE, { items: [] });
  const it = db.items.find(x => x.id === id);
  if (!it) return null;
  it.pending_review = { rule, quote, at: now() };
  save(ITEMS_FILE, db);
  return it;
}

function clearPendingReview(id) {
  const db = load(ITEMS_FILE, { items: [] });
  const it = db.items.find(x => x.id === id);
  if (!it) return null;
  delete it.pending_review;
  save(ITEMS_FILE, db);
  return it;
}

/** 跟踪管道可处理的项：open 全量（v0.4.2：挂起项含在内——quote 级否决在场内判，不在清单外挡） */
function listTrackableItems() {
  return listOpenItems();
}

/** 全部挂起项（周报"待人工复核"段+透明页用） */
function listPendingReview() {
  return listItems({ status: 'open' }).filter(it => it.pending_review);
}

/**
 * 【架构占位】上下文检索接口（v0.5，2026-11-28 用户拍板"占位不做实"）
 * 当前策略：跨会议跟踪走"全量上下文"（openItems 整包喂给 LLM）——3 场会 22 项
 * 清单全量喂绰绰有余，检索价值在素材规模大时才显现。
 * 启用阈值（依据实测而非拍脑袋）：v0.4 保守性雪崩实验显示清单 22→28 条时
 * 判定质量崩（注意力稀释，m3_final_scorecard.md 第八节）——**阈值是判定质量
 * 拐点而非 token 窗口**（128k 窗口远未到）：清单 >20 项或会议 ≥5 场时启用
 * "先检索召回 top-k → 再精判"两段式（精判仍走三重校验链）。
 * 本接口当前实现=关键词 2-gram 匹配简版；素材扩容后替换为 embedding 语义检索
 * （替换点：本函数内部，调用方接口不变）。设计文档：docs/context_search_design.md
 */
function searchContext(query, { topK = 8 } = {}) {
  const q = new Set();
  const nq = String(query || '').replace(/\s+/g, '');
  for (let i = 0; i < nq.length - 1; i++) q.add(nq.slice(i, i + 2));
  const score = (text) => {
    const t = String(text || '').replace(/\s+/g, '');
    let s = 0;
    for (let i = 0; i < t.length - 1; i++) if (q.has(t.slice(i, i + 2))) s++;
    return s;
  };
  // 检索范围：行动项（content）+ 周报存档（content）——会议全文检索待扩容后启用
  const itemHits = listItems().map(it => ({
    type: 'item', id: it.id, content: it.content, status: it.status, score: score(it.content),
  })).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  const reportHits = listWeeklyReports().map(r => ({
    type: 'report', id: r.id, week: r.week, score: score(r.content),
  })).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  return { query, topK, hits: [...itemHits, ...reportHits].slice(0, topK), mode: 'keyword_fallback' };
}

/**
 * 状态流转（必须带证据：会议原文引用）
 * @returns 更新后的 item；未找到返回 null
 */
function updateItemStatus(id, { to, evidence, source_meeting_id }) {
  const db = load(ITEMS_FILE, { items: [] });
  const it = db.items.find(x => x.id === id);
  if (!it) return null;
  const from = it.status;
  it.status = to;
  it.status_history.push({ at: now(), from, to, evidence, source_meeting_id });
  save(ITEMS_FILE, db);
  return it;
}

/* ---------------- 周报存档 ---------------- */

function saveWeeklyReport(report) {
  const db = load(REPORTS_FILE, { reports: [] });
  const r = { id: `rpt_${String(db.reports.length + 1).padStart(3, '0')}`, created_at: now(), ...report };
  db.reports.push(r);
  save(REPORTS_FILE, db);
  return r;
}

function listWeeklyReports() { return load(REPORTS_FILE, { reports: [] }).reports; }

/* ---------------- 周边界工具 ---------------- */

/** ISO 周一到周日区间（用于周报拉数） */
function weekRange(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date();
  const day = (d.getDay() + 6) % 7; // 周一=0
  const monday = new Date(d); monday.setDate(d.getDate() - day);
  const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
  const fmt = x => x.toISOString().slice(0, 10);
  return { start: fmt(monday), end: fmt(sunday) };
}

/** 该周内召开的会议 id 集合（v0.2 归周修复：业务日期=会议日期，缺陷 4 落地） */
function meetingsInWeekIds(dateStr) {
  const { start, end } = weekRange(dateStr);
  return new Set(listMeetings().filter(m => m.date >= start && m.date <= end).map(m => m.id));
}

/**
 * 本周行动项：按会议业务日期归周（v0.2 修复）
 * 旧逻辑按 created_at 入库时间归周——跑批当天入库会把历史会议全部错归本周（缺陷 4）
 */
function itemsInWeek(dateStr) {
  const midSet = meetingsInWeekIds(dateStr);
  return listItems().filter(it => midSet.has(it.source_meeting_id));
}

/** 全量逾期项（不限周——周报风险段必须覆盖的数据源，v0.2 修复 B5 漏报根因） */
function listOverdue() {
  return listItems().filter(it => (it.flags || []).includes('overdue'));
}

/** 记忆库全貌（透明页 API 用） */
function fullDump() {
  return {
    action_items: listItems(),
    meetings: listMeetings(),
    weekly_reports: listWeeklyReports(),
  };
}

module.exports = {
  saveMeeting, listMeetings,
  addActionItem, listItems, listOpenItems, updateItemStatus,
  setPendingReview, clearPendingReview, listTrackableItems, listPendingReview,
  searchContext,
  saveWeeklyReport, listWeeklyReports,
  weekRange, meetingsInWeekIds, itemsInWeek, listOverdue, fullDump,
};
