/**
 * observability.js — 全链路观测（评测数据源，day 1 埋好）
 * 两本账：
 *   llm_calls.jsonl — 每次 LLM 调用：token/延迟/用途/模型
 *   runs.jsonl      — 每次任务执行：调用次数/总 token/总延迟/工具轨迹/结果状态
 */
const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', '..', 'data', 'logs');
const LLM_LOG = path.join(LOG_DIR, 'llm_calls.jsonl');
const RUN_LOG = path.join(LOG_DIR, 'runs.jsonl');

function now() { return new Date().toISOString(); }

function append(file, obj) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ts: now(), ...obj }) + '\n');
}

/** 单次 LLM 调用记录（由 llm.js 自动调用） */
function logLLMCall(m) { append(LLM_LOG, m); }

/** 任务级运行记录（由 harness 在任务开始/结束时调用） */
function logRun(m) { append(RUN_LOG, m); }

/** 读取日志供 API/界面展示 */
function readLLMCalls(limit = 50) { return readJSONL(LLM_LOG, limit); }
function readRuns(limit = 50) { return readJSONL(RUN_LOG, limit); }

/** 当前 LLM 调用日志总行数（harness 用于行数差精确归属） */
function llmCallCount() {
  if (!fs.existsSync(LLM_LOG)) return 0;
  return fs.readFileSync(LLM_LOG, 'utf8').trim() ? fs.readFileSync(LLM_LOG, 'utf8').trim().split('\n').length : 0;
}

/** 取第 n 行之后的新增调用（n = run 开始时的行数） */
function llmCallsSince(lineCount) {
  if (!fs.existsSync(LLM_LOG)) return [];
  const lines = fs.readFileSync(LLM_LOG, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(lineCount)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

function readJSONL(file, limit) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-limit)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean).reverse();
}

module.exports = { logLLMCall, logRun, readLLMCalls, readRuns, llmCallCount, llmCallsSince };
