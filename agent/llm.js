/**
 * llm.js — 模型调用封装（全项目唯一 LLM 入口）
 * 设计理由：换模型/换供应商只改这一个文件；调用即记观测日志。
 * 调用方式：子进程调 z-ai chat CLI，捕获 usage（token 数）与延迟。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const OBS = require('./tools/observability');

const MODEL_TIMEOUT_MS = 120000; // 2 分钟超时

/**
 * 调用 LLM 的统一入口。
 * @param {Object} opts
 * @param {string} opts.task      - 所属任务（meeting_minutes / weekly_report）
 * @param {string} opts.purpose   - 本次调用的用途标识（extract_action_items 等）
 * @param {string} opts.system    - system prompt
 * @param {string} opts.prompt    - user prompt
 * @returns {Promise<{content: string, meta: Object}>}
 */
async function chat({ task, purpose, system, prompt }) {
  const t0 = Date.now();
  const out = path.join('/tmp', `llm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.json`);
  const args = ['chat'];
  if (system) args.push('-s', system);
  args.push('-p', prompt);
  args.push('-o', out);

  return new Promise((resolve, reject) => {
    execFile('z-ai', args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: MODEL_TIMEOUT_MS,
    }, (err) => {
      if (err) return reject(new Error(`LLM 调用失败: ${err.message}`));
      try {
        const raw = fs.readFileSync(out, 'utf8');
        fs.unlinkSync(out);
        const data = JSON.parse(raw);
        const content = data.choices?.[0]?.message?.content ?? '';
        const latency = Date.now() - t0;
        // 观测埋点：调用级日志
        OBS.logLLMCall({
          task, purpose,
          prompt_tokens: data.usage?.prompt_tokens ?? 0,
          completion_tokens: data.usage?.completion_tokens ?? 0,
          total_tokens: data.usage?.total_tokens ?? 0,
          latency_ms: latency,
          model: data.model ?? 'unknown',
          request_id: data.request_id ?? '',
        });
        resolve({ content, meta: { latency_ms: latency, tokens: data.usage ?? {} } });
      } catch (e) {
        reject(new Error(`LLM 输出解析失败: ${e.message}`));
      }
    });
  });
}

/**
 * 调用 LLM 并要求严格 JSON 输出（带一次容错重试）。
 * @returns {Promise<{data: Object, meta: Object}>}
 */
async function chatJSON({ task, purpose, system, prompt }) {
  const sys = (system || '') + '\n输出要求：只输出一个合法的 JSON 对象，不要 markdown 代码块，不要任何解释文字。';
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { content, meta } = await chat({
      task, purpose,
      system: sys,
      prompt: attempt === 2
        ? prompt + '\n\n上一次输出不是合法 JSON，请严格只输出 JSON 对象。'
        : prompt,
    });
    try {
      return { data: extractJSON(content), meta };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`JSON 输出解析两轮失败: ${lastErr.message}`);
}

/** 从模型输出里抠出 JSON（容忍 ```json 包裹 / 前后杂文字） */
function extractJSON(text) {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('输出中未找到 JSON 对象');
  return JSON.parse(t.slice(start, end + 1));
}

module.exports = { chat, chatJSON };
