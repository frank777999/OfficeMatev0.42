/**
 * 任务卡 A：会议纪要 → 行动项闭环
 * 流程（两段 LLM + 工具穿插，harness 的 agent loop 最小可运行版）：
 *   ① LLM 提取本次会议的行动项（内容/负责人/截止/原文引用）
 *   ② 工具拉取记忆库 open 状态旧行动项
 *   ③ LLM 判断本次记录中是否有旧行动项的更新证据（完成/受阻）
 *   ④ 工具：状态流转（带证据）+ 新项入库
 * 输出：本次提取 + 旧项状态变化 + 全量看板
 */
const llm = require('../llm');
const mem = require('../tools/memory');

const SYSTEM_EXTRACT = `你是办公助手 agent 的行动项提取器。从会议记录中提取所有"行动项"——即需要某人在会后去做的事（任务/承诺/交付/跟进）。
判定标准：
- 有人承诺去做某事、被安排做某事、答应跟进某事 → 行动项
- 纯讨论、纯汇报已完成且无后续、闲聊、会议流程安排本身 → 不是行动项
- "我们回头看看""下次再聊"这类无明确责任人的模糊表述 → 行动项但 owner 填 "未指明"
字段说明：
- content：行动项内容（动宾结构，简洁）
- owner：负责人（记录里出现的人名；无人认领填 "未指明"）
- deadline：截止时间（记录里明确提到才填 YYYY-MM-DD 或相对描述如"周五前"，否则填 null）
- quote：会议原文中支持该行动项的那句话（一字不改地引用，作为防幻觉锚点）`;

const SYSTEM_TRACK = `你是办公助手 agent 的跨会议跟踪器。给你两样东西：
1. 一批"旧行动项"（之前的会议沉淀的，目前状态为 open）
2. 一份新的会议记录
你的任务：判断新会议记录里，是否出现了某些旧行动项的"更新证据"——比如负责人汇报完成了、说卡住了、被取消了、明确了新的时间。

【扫描范围——最重要的一条】
行动项的状态证据经常不在"行动项"章节里，而是埋在全文的叙述中。必须通读全文找证据，重点包括：
- 遗留事项 / 后续跟进 / 待确认等章节（"A-15 已于 11/14 定稿并上线"这类完成证据最爱藏在这里）
- 处置评价（"做得好的/做得不足的"）——夸奖某机制运转有效=对应任务完成的证据
- 根因分析、时间线、结论先行等叙述段落（"联调从 11/14 拖到 11/17"=延期证据）
- 风险登记、附录
不能只看行动项章节——那里的旧项条文通常只是复述。

【证据有效性规则】
1. 条文复述 ≠ 状态变化：行动项章节里逐字或近似复述旧项原文（含编号、负责人、截止、"状态：未开始/进行中"字样）是信息重申，一律 keep_open。只有出现新的执行事实（交付了什么、延期到哪天、被取消、受阻原因）才是更新证据。
2. 证据对象绑定：quote 必须直接描述目标行动项本身。别的任务的证据（如 A 任务延期）不能安到 B 任务头上——引用前核对证据里的任务内容与被更新的行动项是否同一件事。
3. 设计讨论 ≠ 执行状态：会上讨论某功能怎么设计/怎么实现，不等于该任务卡住或完成——那是方案讨论，不是执行进度。

【状态判定】
- 新记录里有明确话语表明某旧行动项已完成（哪怕只提了一半）→ done
- 新记录里明确说该项受阻/延期/卡住/交付了但有缺口 → blocked
- 新记录里明确说该项被取消/砍掉/不再单独做/合并到别处 → cancelled
- 只是顺便提到、没有状态信息 → keep_open（不算更新）
- 没被提到 → keep_open

验收判定规则（部分完成场景）：
- 完成的判定采用交付物口径：承诺产出的东西已做出并交付（写完/发出/上线），即判 done——即使后续流程环节（评审/确认/审批/上线）尚未闭环。流程环节未闭环属于新的行动项，不影响本项完成判定。
- 交付物只完成一部分（组成部分只交付了部分，或结论不完整、未同步给相关方导致无法验收）→ blocked，quote 里写清"已交付什么、还缺什么"。
- 注意区分：交付后"可能还要按反馈修改"≠受阻（那是正常迭代）；交付物本身缺件才是受阻。
每条判断必须给出 quote（新记录中的原文证据句）。没有证据不许改状态。`;

/* ============ v0.3 双段跟踪（方案 A：结构保证对象绑定，2026-11-27） ============ */
/* 背景：v0.2 三轮验收显示单段跟踪的提示词对象绑定规则遵从度不足（证据错位跨轮复发），
   边际递减。方案 A 把"找证据"与"判对象"拆成两段 LLM，再加代码层对象绑定校验：
   证据句与目标项内容词汇重叠不达标 → 拒绝流转。
   哲学：正确性从"模型自律"改成"结构保证"（同素材 A-23 幂等键"从设计上消除"）。 */

const SYSTEM_CLUE = `你是会议记录的线索句抽取器。从会议记录全文中抽取所有"描述某项工作执行情况"的句子（线索句）。
线索句特征（任一）：
- 完成了 / 交付了 / 发出了 / 定稿了 / 上线了 / 起效了 / 起用了 / 已补充 / 已安排
- 延期了 / 拖到 / 卡住 / 受阻 / 被取消 / 不再单独做 / 合并到 / 砍掉
- 关键执行事件的发生（"X 于 Y 日完成 Z"）
抽取要求：
1. 不限章节：叙述分析、遗留事项、处置评价（做得好的/做得不足的）、风险登记、附录、时间线——全文扫
2. 只负责把句子原样捞出（quote 一字不改），不判定归属哪个任务、不判定状态、不改写、不总结
3. 与行动项章节里"布置/复述条文"的句子无关——那些不是执行情况
4. 宁多勿漏：拿不准的句子也抽出来（下游会做匹配）`;

const SYSTEM_MATCH = `你是办公助手 agent 的行动项匹配器。给你两样东西：
1. 一批"旧行动项"（目前 open）
2. 一批"线索句"（从新会议记录全文抽出的、描述工作执行情况的句子）
你的任务：对每一条旧行动项，判断线索句清单里是否有"直接描述这一项本身"的句子。

【匹配规则——最重要的一条】
quote 描述的事必须就是这条行动项本身：
- 证据句说的是这件事的执行情况（完成了这件事/这件事延期/这件事被取消）→ 可以流转
- 证据句说的是别的任务的事（哪怕领域相近、词语重叠）→ 这条行动项 keep_open，不许借用
- 证据句只说结果不提任务本身（间接推断：如"数据看板能用了"推"字典交付了"）→ keep_open——间接证据不做流转依据（人工复核职责）
- 证据句说的是"某事项并入这项任务"→ 对本任务是范围扩大或确认，不是取消

【状态判定】
- 线索句明确表明该交付物已做出并交付 → done（交付物口径：产出即完成，后续流程环节未闭环不算）
- 交付了一部分 / 结论不完整 / 延期 / 受阻 → blocked
- 该项被明确取消/砍掉/不再单独做（是它被别人替代或砍掉，不是它吸收了别人）→ cancelled
- 没有匹配线索句 / 只是复述条文 → keep_open
quote 必须从线索句清单里原样引用（一字不改），不得自己编写或拼接。
每条行动项独立判断，不要受其他条目的影响。`;

/** 中文 2-gram 集合（对象绑定校验用，去数字标点） */
function bigrams(s) {
  const t = String(s || '').replace(/[\s。，、；：（）()【】\[\]""'''\-—→|/·\d]/g, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

/**
 * 代码层对象绑定校验（v0.3 方案 A 的结构保证）
 * 规则：quote 与目标项 content 的 2-gram 重叠
 *   - 总命中 ≥4（密集重叠=大概率同件事）→ 通过
 *   - 区分性命中 ≥1（目标项的独有/罕见词出现在证据里）→ 通过
 *   - 否则拒绝流转（返回 false，上游记日志）
 * 区分性 = 该 2-gram 在同批 openItems 的 content 里出现 ≤2 项（不随大流才有对象指向力）
 */
function relevanceCheck(quote, targetContent, allOpenItems) {
  const q = bigrams(quote);
  const c = bigrams(targetContent);
  let total = 0;
  const hits = [];
  for (const g of c) {
    if (q.has(g)) { total++; hits.push(g); }
  }
  if (total >= 4) return { pass: true, rule: 'dense_overlap', hits };
  // 区分性：命中的 bigram 在同批项里的稀缺度
  const freq = new Map();
  for (const g of hits) {
    let n = 0;
    for (const it of allOpenItems) {
      if (bigrams(it.content).has(g)) n++;
    }
    freq.set(g, n);
  }
  const distinctive = [...freq.entries()].filter(([, n]) => n <= 1).length; // 独有词才有对象指向力（n≤1：仅本项 content 含该词）
  if (distinctive >= 1) return { pass: true, rule: 'distinctive_word', hits };
  return { pass: false, rule: 'insufficient_overlap', hits };
}

/* ============ v0.4（2026-11-27 20:45 用户拍板：⚠ 严格口径 + 两刀协同） ============ */
/* 刀 1：遗留节结构喂料——v0.2/v0.3' 两代证明提示词"全文档扫描"召回不足（A-03/04/05/13/14/16/19/21
   九条漏流转病灶），改为代码层把疑似证据富矿章节切片置顶（结构化输入>提示词祈祷）。
   刀 2：条文复述硬层——A-06/A-08 型"歪打正着"（用条文复述判对终态）在 20:45 被用户定为 ⚠，
   复述证据=LCS 归一化覆盖率>0.8 → 拒绝流转。与刀 1 协同：02 会复述被拦保持 open →
   03 会真证据（喂料后召回提升）接力判 done → 终态对+证据对。 */

/** v0.4.2：同款证据判定（quote 级否决）——新 quote 与已否决 quote 的 LCS 双向覆盖 >0.7 = 同款撞墙 */
function isSameEvidence(newQuote, vetoedQuote) {
  const norm = (s) => String(s || '').replace(/[\s。，、；：（）()【】\[\]""'''\-—→|/·*#：:~`'“”]/g, '');
  const q = norm(newQuote), v = norm(vetoedQuote);
  if (q.length < 4 || v.length < 4) return false;
  const dp = Array.from({ length: v.length + 1 }, () => new Uint16Array(q.length + 1));
  for (let i = 1; i <= v.length; i++) {
    for (let j = 1; j <= q.length; j++) {
      dp[i][j] = v[i - 1] === q[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const lcs = dp[v.length][q.length];
  return Math.max(lcs / v.length, lcs / q.length) > 0.7;
}

/** v0.4 刀 1：从会议记录中切片"事实性状态证据富矿"章节（遗留/评价/时间线/结论）
 *  v0.4.1 修正：剔除预测性章节（风险登记/待确认）——风险是预测不是执行事实，
 *  喂进去会被当成受阻证据（v0.4 附带发现：A-07 被风险条目提前锁死） */
function extractEvidenceSections(text) {
  const KEYWORDS = ['遗留', '后续跟进', '跟进', '处置', '评价', '做得好', '做得不足', '时间线', '结论', '复盘', '附录', '总结', '生效', '起效', '验证'];
  // 注意：不含'风险'（预测性）/'待确认'（开放问题）——v0.4.1 剔除；'后续跟进'保留但'后续'单字不匹配（避免误配纯计划节）
  const lines = String(text || '').split('\n');
  const sections = [];
  let current = null;
  const isHeading = (l) => {
    const t = l.trim();
    if (!t || t.length > 40) return false;
    if (/^#{1,6}\s/.test(t)) return true;                    // markdown #
    if (/^\*\*[^*]+\*\*$/.test(t)) return true;              // **加粗标题行**
    if (/^[（(]?[一二三四五六七八九十§]{1,3}[)）]?[、.：:]/.test(t)) return true; // 一、/（二）/§三
    if (/^\d+(\.\d+)*[、.：:\s]/.test(t) && t.length < 30) return true;  // 3. / 3.2 编号标题
    return false;
  };
  for (const line of lines) {
    if (isHeading(line)) {
      const title = line.trim();
      const hit = KEYWORDS.some(k => title.includes(k));
      if (hit) { current = { title, lines: [] }; sections.push(current); }
      else current = null;
    } else if (current) {
      current.lines.push(line);
    }
  }
  return sections
    .map(s => ({ title: s.title, content: s.lines.join('\n').trim() }))
    .filter(s => s.content.length >= 8);   // 太短的节丢弃（防噪声）
}

/** v0.4 刀 2：条文复述检测——归一化 LCS 覆盖率双向取 max，>0.8 判复述 */
function isRestatement(quote, content) {
  // norm 只去标点/空白/格式符，保留数字（R1 教训：日期数字是延期证据的核心信息，
  // 去掉后"从 11/14 拖到 11/17"崩塌成"从拖到"→短 quote 高重叠→误判复述）
  const norm = (s) => String(s || '').replace(/[\s。，、；：（）()【】\[\]""'''\-—→|/·*#：:~`'“”]/g, '');
  const q = norm(quote), c = norm(content);
  if (q.length < 4 || c.length < 4) return false;
  // LCS（两串均 <80 字符，O(n²) 可承受）
  const dp = Array.from({ length: c.length + 1 }, () => new Uint16Array(q.length + 1));
  for (let i = 1; i <= c.length; i++) {
    for (let j = 1; j <= q.length; j++) {
      dp[i][j] = c[i - 1] === q[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const lcs = dp[c.length][q.length];
  const cover = Math.max(lcs / c.length, lcs / q.length);
  return cover > 0.8;   // 阈值 0.8：只拦最典型的整条文复述（A-06 型 100%），保守不误拦
}

async function run(input, obs) {
  // input: { meeting_text, title?, date? }
  const meeting_text = (input.meeting_text || '').trim();
  if (!meeting_text) throw new Error('会议记录为空');

  // 0. 会议存档（先拿 meeting_id，行动项要挂来源）
  const meeting = mem.saveMeeting({
    title: input.title, raw_text: meeting_text, date: input.date,
  });
  obs.track('memory.saveMeeting', meeting.id);

  // ① 提取本次行动项
  const extractRes = await llm.chatJSON({
    task: 'meeting_minutes', purpose: 'extract_action_items',
    system: SYSTEM_EXTRACT,
    prompt: `会议记录如下：\n"""\n${meeting_text}\n"""\n\n输出 JSON：{"action_items": [{"content": string, "owner": string, "deadline": string|null, "quote": string}]}`,
  });
  const newItems = Array.isArray(extractRes.data.action_items) ? extractRes.data.action_items : [];
  obs.track('llm.extract_action_items', newItems.length);

  // ② 拉取旧行动项（open 且未挂起——v0.4.1：挂起项不进清单，防保守性雪崩）
  const openItems = mem.listTrackableItems();

  // ③ 跨会议跟踪（v0.4.1：单段判定+双重校验+结构喂料+挂起机制）
  // v0.4 失败归因（m3_final_scorecard.md 第八节）：保守性雪崩——拦截的项保持 open 进下场清单
  // →清单膨胀→注意力稀释→判定躺平。v0.4.1 挂起：拦截≠open，标记 pending_review
  // 待人工复核（问询机制 #11 批处理雏形），清单不膨胀。
  // 喂料修正：只喂事实性章节（遗留/处置/时间线/结论），剔除预测性章节（风险登记/待确认——
  // v0.4 附带发现：R-07"沙箱验证被挤占"是风险预测非执行事实，A-07 被提前锁死终态）
  let statusChanges = [];
  let bindingRejected = [];
  if (openItems.length > 0) {
    // 刀 1：代码层切片"事实性证据富矿"章节，置顶喂给 LLM（结构化输入>提示词祈祷）
    const sections = extractEvidenceSections(meeting_text);
    const sectionBlock = sections.length > 0
      ? `\n\n【系统定位的状态证据重点段落（从下方全文中自动摘出——这些章节里最常埋着旧行动项的完成/延期/取消证据，必须逐句核对）】\n${sections.map(s => `〔${s.title}〕\n${s.content}`).join('\n\n')}`
      : '';
    obs.track('v04.evidence_sections', sections.length);

    const trackRes = await llm.chatJSON({
      task: 'meeting_minutes', purpose: 'track_old_items',
      system: SYSTEM_TRACK,
      prompt: `旧行动项清单：\n${JSON.stringify(openItems.map(i => ({
        id: i.id, content: i.content, owner: i.owner, deadline: i.deadline,
      })), null, 2)}\n\n新会议记录${sectionBlock}：\n"""\n${meeting_text}\n"""\n\n输出 JSON：{"updates": [{"item_id": string, "new_status": "done"|"blocked"|"cancelled"|"keep_open", "quote": string}]}`,
    });
    const updates = Array.isArray(trackRes.data.updates) ? trackRes.data.updates : [];
    // 三重校验链（v0.4.2：quote 级否决 + 复述硬层 + 对象绑定）+ 挂起记录 + 状态流转
    for (const u of updates) {
      if (!u.item_id || !['done', 'blocked', 'cancelled'].includes(u.new_status)) continue;
      if (!u.quote) continue; // 无证据不流转——防幻觉
      const oldItem = openItems.find(i => i.id === u.item_id);
      if (!oldItem) continue;
      // v0.4.2 第一道：quote 级否决——挂起项的同款证据快速拒绝（不重复撞墙）
      if (oldItem.pending_review && isSameEvidence(u.quote, oldItem.pending_review.quote)) {
        bindingRejected.push({
          item_id: u.item_id, content: oldItem.content, new_status: u.new_status,
          quote: u.quote, rule: 'pending_veto', hits: [], pending_review: true,
        });
        continue;   // 保持原否决记录不动（同款证据，无需更新）
      }
      // 第二道：条文复述检测（复述=信息重申，不是执行证据）
      if (isRestatement(u.quote, oldItem.content)) {
        bindingRejected.push({
          item_id: u.item_id, content: oldItem.content, new_status: u.new_status,
          quote: u.quote, rule: 'restatement', hits: [], pending_review: true,
        });
        mem.setPendingReview(u.item_id, { rule: 'restatement', quote: u.quote });
        continue;
      }
      // 第三道：对象绑定校验
      const bind = relevanceCheck(u.quote, oldItem.content, openItems);
      if (!bind.pass) {
        bindingRejected.push({
          item_id: u.item_id, content: oldItem.content, new_status: u.new_status,
          quote: u.quote, rule: bind.rule, hits: bind.hits, pending_review: true,
        });
        mem.setPendingReview(u.item_id, { rule: bind.rule, quote: u.quote });
        continue;
      }
      // 三道全过：流转（若此前挂起 → 新证据获信任，解除挂起）
      if (oldItem.pending_review) mem.clearPendingReview(u.item_id);
      const fromStatus = oldItem.status;
      const updated = mem.updateItemStatus(u.item_id, {
        to: u.new_status,
        evidence: u.quote,
        source_meeting_id: meeting.id,
      });
      if (updated) statusChanges.push({
        item_id: u.item_id, content: updated.content,
        owner: updated.owner, from: fromStatus, to: u.new_status, evidence: u.quote,
        binding_rule: bind.rule,
        released_from_pending: !!oldItem.pending_review,
      });
    }
    obs.track('memory.updateItemStatus', statusChanges.length);
    if (bindingRejected.length) obs.track('track.binding_rejected', bindingRejected.length);
  }

  // ④' 新行动项入库
  const savedItems = newItems.map(it => mem.addActionItem({
    content: it.content, owner: it.owner, deadline: it.deadline,
    quote: it.quote, source_meeting_id: meeting.id,
  }));
  obs.track('memory.addActionItem', savedItems.length);

  return {
    meeting: { id: meeting.id, title: meeting.title, date: meeting.date },
    extracted_items: savedItems,
    status_changes: statusChanges,
    binding_rejected: bindingRejected,   // v0.3：对象绑定校验拒绝明细（结构保证层的可观测性）
    open_items_remaining: mem.listOpenItems(),
    stats: {
      new_items: savedItems.length,
      old_items_checked: openItems.length,
      status_changed: statusChanges.length,
      binding_rejected: bindingRejected.length,
    },
  };
}

module.exports = { name: 'meeting_minutes', run };
