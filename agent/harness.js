/**
 * harness.js — 主循环：任务路由 + 统一日志埋点
 * 加新功能 = 注册新任务卡（往 CARDS 里插一项），地基不动。
 */
const OBS = require('./tools/observability');

const CARDS = {
  meeting_minutes: require('./task_cards/meeting_minutes'),
  weekly_report: require('./task_cards/weekly_report'),
};

/**
 * 统一任务入口。
 * @param {string} taskName - CARDS 里的键名
 * @param {Object} input    - 任务卡各自的输入
 * @returns {Promise<Object>} 任务卡输出（自动包裹观测数据）
 */
async function runTask(taskName, input = {}) {
  const card = CARDS[taskName];
  if (!card) throw new Error(`未知任务: ${taskName}（已注册: ${Object.keys(CARDS).join(', ')}）`);

  const t0 = Date.now();
  const llmLineCount0 = OBS.llmCallCount(); // run 开始前的调用日志行数
  const toolsTrace = [];
  const obs = {
    track: (tool, detail) => toolsTrace.push({ tool, detail: String(detail).slice(0, 200) }),
  };

  let outcome = 'success', error = null, result = null;
  try {
    result = await card.run(input, obs);
  } catch (e) {
    outcome = 'failed'; error = e.message;
  }

  const run = {
    task: taskName,
    outcome,
    error,
    latency_ms: Date.now() - t0,
    tools_trace: toolsTrace,
    input_keys: Object.keys(input),
  };
  // 本次 run 的 LLM 调用 = 日志行数差（精确归属，不用时间窗口）
  const newCalls = OBS.llmCallsSince(llmLineCount0);
  run.llm_calls = newCalls.length;
  run.llm_total_tokens = newCalls.reduce((s, c) => s + (c.total_tokens || 0), 0);

  OBS.logRun(run);

  if (outcome === 'failed') throw new Error(error);
  return { ...result, _run: { task: taskName, latency_ms: run.latency_ms, llm_calls: run.llm_calls, llm_total_tokens: run.llm_total_tokens } };
}

module.exports = { runTask, CARDS };
