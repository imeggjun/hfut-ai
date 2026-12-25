#!/usr/bin/env node
// HFUT AI 小样本基准运行器：调用本地 OpenAI 兼容代理，自动评分并输出 JSON。
// 用法：
//   HFUT_AI4S_API_KEY=... node bench/run.mjs [--models m1,m2] [--concurrency 3] [--out results.json]
// 注意：本脚本只把 Key 放在 Authorization 请求头里，不写日志、不落盘。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const apiKey = process.env.HFUT_AI4S_API_KEY;
if (!apiKey) {
  console.error('缺少环境变量 HFUT_AI4S_API_KEY（AI4S 平台「API 密钥」页创建的 Key）。');
  process.exit(1);
}

const baseUrl = String(args.base || process.env.HFUT_AI_BASE_URL || 'http://127.0.0.1:8787/v1').replace(/\/+$/, '');
const datasetPath = path.resolve(args.dataset || path.join(__dirname, 'dataset.json'));
const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
const models = String(args.models || 'DeepSeek-V4.1-Flash,GLM-5.3,GLM-5.3-Flash,Qwen3.8-Flash')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const concurrency = Math.max(1, Number(args.concurrency || 3));
const maxTokens = Math.max(64, Number(args['max-tokens'] || 8192));
const timeoutMs = Math.max(5000, Number(args.timeout || 240000));
const outPath = path.resolve(args.out || path.join(__dirname, `results-${new Date().toISOString().slice(0, 10)}.json`));
const skipSpeed = args['skip-speed'] === true;
const useStream = args.stream === true;
const reasoningEffort = args['reasoning-effort'] ? String(args['reasoning-effort']) : null;

let items = dataset.items;
if (args.category) {
  const wanted = new Set(String(args.category).split(','));
  items = items.filter((item) => wanted.has(item.category));
}
if (args.ids) {
  const wanted = new Set(String(args.ids).split(','));
  items = items.filter((item) => wanted.has(item.id));
}
if (args.limit) items = items.slice(0, Math.max(1, Number(args.limit)));
if (!items.length) {
  console.error('没有可运行的测试项。');
  process.exit(1);
}

function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

async function callOnce(model, prompt, { stream = false } = {}) {
  const started = performance.now();
  const payload = {
    model,
    messages: [
      { role: 'system', content: '你是一位严谨的助手。请直接完成用户任务，不要询问澄清，并严格遵守用户要求的输出格式。' },
      { role: 'user', content: prompt },
    ],
    temperature: 0,
    max_tokens: maxTokens,
    stream,
  };
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
  if (stream) payload.stream_options = { include_usage: true };

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      accept: stream ? 'text/event-stream' : 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }

  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  let done = false;
  let firstAnyMs = null;
  let firstContentMs = null;
  let firstReasoningMs = null;

  const applyObject = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.error) {
      const message = obj.error.message || JSON.stringify(obj.error);
      const error = new Error(`上游返回错误：${message}`);
      error.upstream = true;
      throw error;
    }
    if (obj.usage) usage = obj.usage;
    for (const choice of obj.choices || []) {
      const delta = choice.delta || choice.message || {};
      if (firstAnyMs === null && (delta.content || delta.reasoning_content)) {
        firstAnyMs = performance.now() - started;
      }
      if (delta.reasoning_content) {
        if (firstReasoningMs === null) firstReasoningMs = performance.now() - started;
        reasoning += delta.reasoning_content;
      }
      if (delta.content) {
        if (firstContentMs === null) firstContentMs = performance.now() - started;
        content += delta.content;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  };

  const contentType = String(response.headers.get('content-type') || '');
  if (!stream || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
    applyObject(await response.json());
    // 非流式响应一次性到达，无法测首字延迟；TTFT 由流式速度探针单独测量。
    firstAnyMs = null;
    firstContentMs = null;
    firstReasoningMs = null;
    done = true;
  } else {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const handleLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') {
        done = true;
        return;
      }
      let obj;
      try {
        obj = JSON.parse(data);
      } catch {
        return;
      }
      applyObject(obj);
    };
    while (true) {
      const { done: streamDone, value } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  }

  const totalMs = performance.now() - started;
  const usageMissing = !usage;
  let promptTokens = usage?.prompt_tokens ?? null;
  let completionTokens = usage?.completion_tokens ?? null;
  let reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? null;
  if (usageMissing) {
    promptTokens = estimateTokens(payload.messages.map((m) => m.content).join('\n'));
    completionTokens = estimateTokens(reasoning + content);
    reasoningTokens = estimateTokens(reasoning);
  }
  const tokensPerSecond =
    usage?.tokens_per_second ??
    (completionTokens && totalMs > 0 ? Math.round((completionTokens / (totalMs / 1000)) * 100) / 100 : null);

  return {
    content,
    reasoning,
    finishReason,
    done,
    usage,
    usageMissing,
    promptTokens,
    completionTokens,
    reasoningTokens,
    tokensPerSecond,
    ttftMs: firstAnyMs,
    firstContentMs,
    firstReasoningMs,
    totalMs,
  };
}

async function callWithRetry(model, prompt, options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await callOnce(model, prompt, options);
    } catch (error) {
      lastError = error;
      if (error.status === 400 || error.status === 401 || error.status === 403) break;
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  throw lastError;
}

function extractMcq(content, optionCount) {
  const text = String(content || '').replace(/\r/g, '');
  const allowed = 'ABCDEFGHIJ'.slice(0, optionCount || 10);
  const explicit = [
    ...text.matchAll(
      /(?:最终答案|正确答案|答案|Answer|ANSWER)\s*[:：]?\s*\*{0,2}\s*(?:是|为|选|应为|应该是|应选)?\s*[（(\s]*([A-J])(?![A-Za-z])/g
    ),
  ];
  for (let i = explicit.length - 1; i >= 0; i -= 1) {
    const letter = explicit[i][1].toUpperCase();
    if (allowed.includes(letter)) return letter;
  }
  const boxed = [...text.matchAll(/\\boxed\{\s*([A-J])\s*\}/g)];
  for (let i = boxed.length - 1; i >= 0; i -= 1) {
    const letter = boxed[i][1].toUpperCase();
    if (allowed.includes(letter)) return letter;
  }
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\*{1,2}/g, '').trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /^[（(]?\s*([A-J])\s*[）).。]?$/.exec(lines[i]);
    if (match && allowed.includes(match[1].toUpperCase())) return match[1].toUpperCase();
  }
  const stripped = text.replace(/\*{1,2}/g, '').trim();
  if (/^[A-J]$/.test(stripped) && allowed.includes(stripped)) return stripped;
  return null;
}

function extractMath(content) {
  const text = String(content || '').trim();
  const answers = [...text.matchAll(/(?:最终答案|答案|Answer)\s*[:：]\s*(.{1,160})/g)];
  if (answers.length) return answers[answers.length - 1][1].replace(/[\*`]/g, '').trim();
  const boxed = [...text.matchAll(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)];
  if (boxed.length) return boxed[boxed.length - 1][1].trim();
  const lines = text
    .split('\n')
    .map((line) => line.replace(/[\*`]/g, '').trim())
    .filter(Boolean);
  return (lines[lines.length - 1] || '').trim();
}

function normalizeMath(value) {
  let text = String(value || '').trim();
  text = text.replace(/^\$+|\$+$/g, '');
  text = text.replace(/\\left|\\right|\\,|\\!|\\;/g, '');
  text = text.replace(/\\dfrac|\\tfrac/g, '\\frac');
  text = text.replace(/\\text\{([^}]*)\}/g, '$1');
  text = text.replace(/[。.]$/g, '');
  text = text.replace(/\s+/g, '');
  text = text.replace(/^[a-zA-Z]=/, '');
  text = text.replace(/^[（(](.*)[）)]$/, '$1');
  return text;
}

function numericMath(value) {
  const text = normalizeMath(value);
  const frac = /^\\frac\{(-?\d+(?:\.\d+)?)\}\{(-?\d+(?:\.\d+)?)\}$/.exec(text);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return null;
}

function gradeMath(item, content) {
  const extracted = extractMath(content);
  const expected = normalizeMath(item.answer);
  const actual = normalizeMath(extracted);
  if (actual && actual === expected) return { correct: true, extracted, detail: 'exact' };
  const expectedNumber = numericMath(item.answer);
  const actualNumber = numericMath(extracted);
  if (expectedNumber !== null && actualNumber !== null && Math.abs(expectedNumber - actualNumber) < 1e-6) {
    return { correct: true, extracted, detail: 'numeric' };
  }
  return { correct: false, extracted, detail: `expected=${item.answer}` };
}

function extractCode(content) {
  const text = String(content || '');
  const blocks = [...text.matchAll(/```(?:python|py|Python)?\s*\n([\s\S]*?)```/g)];
  if (blocks.length) return blocks[blocks.length - 1][1].trim();
  return text.trim();
}

function gradeCode(item, content) {
  const code = extractCode(content);
  if (!code) return { correct: false, extracted: '', detail: '未找到代码' };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-bench-'));
  const file = path.join(tempDir, 'solution.py');
  try {
    fs.writeFileSync(file, `${code}\n\n${item.test}\n\ncheck(${item.entry_point})\nprint("BENCH_OK")\n`);
    const result = spawnSync('python3', [file], {
      timeout: 15000,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    const stdout = String(result.stdout || '');
    const stderr = String(result.stderr || '');
    const passed = result.status === 0 && stdout.includes('BENCH_OK');
    return {
      correct: passed,
      extracted: code.slice(0, 200),
      detail: passed
        ? 'tests passed'
        : `exit=${result.status ?? result.signal} ${stderr.split('\n').filter(Boolean).slice(-1)[0] || ''}`.slice(0, 240),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function gradeIf(item, content) {
  const text = String(content || '').trim();
  if (item.grading === 'if_json') {
    if (text.startsWith('```')) return { correct: false, extracted: text.slice(0, 80), detail: '不允许代码块' };
    try {
      const obj = JSON.parse(text);
      const keys = Object.keys(obj).sort().join(',');
      const ok =
        keys === 'name,tags,year' &&
        obj.name === '合肥工业大学' &&
        obj.year === 1945 &&
        Array.isArray(obj.tags) &&
        obj.tags.length === 3 &&
        obj.tags[0] === 'AI' &&
        obj.tags[1] === '工科' &&
        obj.tags[2] === '合肥';
      return { correct: ok, extracted: text.slice(0, 120), detail: ok ? 'JSON 严格匹配' : '字段或类型不符' };
    } catch {
      return { correct: false, extracted: text.slice(0, 120), detail: '不是合法 JSON' };
    }
  }
  if (item.grading === 'if_20hanzi') {
    const hanzi = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const ok = hanzi === 20 && !/\n/.test(text) && text.length <= 30 && !/[“”"']/.test(text);
    return { correct: ok, extracted: `${hanzi} 个汉字`, detail: `汉字数=${hanzi}` };
  }
  if (item.grading === 'if_lines') {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const expected = item.answer;
    const ok = lines.length === expected.length && lines.every((line, i) => line === expected[i]);
    return { correct: ok, extracted: lines.join('|').slice(0, 120), detail: ok ? '逐行匹配' : `期望 ${expected.join('|')}` };
  }
  if (item.grading === 'if_tag') {
    const ok = /^<ans>\s*4\s*<\/ans>$/.test(text);
    return { correct: ok, extracted: text.slice(0, 80), detail: ok ? '标签匹配' : '期望仅输出 <ans>4</ans>' };
  }
  return { correct: false, extracted: '', detail: '未知评分类型' };
}

function grade(item, content) {
  if (item.grading === 'mcq') {
    const letter = extractMcq(content, item.options);
    return { correct: letter === item.answer, extracted: letter, detail: letter ? `答案=${letter}` : '未识别选项' };
  }
  if (item.grading === 'math') return gradeMath(item, content);
  if (item.grading === 'code_python') return gradeCode(item, content);
  return gradeIf(item, content);
}

async function mapPool(list, limit, worker) {
  const results = new Array(list.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= list.length) return;
      results[current] = await worker(list[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function median(values) {
  const numbers = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (!numbers.length) return null;
  const mid = Math.floor(numbers.length / 2);
  return numbers.length % 2 ? numbers[mid] : (numbers[mid - 1] + numbers[mid]) / 2;
}

function round(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function runModel(model) {
  const records = new Array(items.length);
  let completed = 0;
  const startedAt = Date.now();
  await mapPool(items, concurrency, async (item, index) => {
    const callStarted = performance.now();
    let call = null;
    let graded = { correct: false, extracted: null, detail: '调用失败' };
    let error = null;
    try {
      call = await callWithRetry(model, item.prompt, { stream: useStream });
      graded = grade(item, call.content);
      if (!call.content && !graded.correct) {
        graded.detail = call.reasoning
          ? `${graded.detail}（仅有思考内容，正文为空）`
          : `${graded.detail}（正文为空）`;
      }
    } catch (err) {
      error = String(err?.message || err).slice(0, 300);
    }
    const wallMs = performance.now() - callStarted;
    completed += 1;
    records[index] = {
      model,
      id: item.id,
      category: item.category,
      benchmark: item.benchmark,
      correct: Boolean(graded.correct),
      extracted: graded.extracted ?? null,
      detail: graded.detail,
      error,
      ttftMs: call?.ttftMs != null ? round(call.ttftMs) : null,
      firstContentMs: call?.firstContentMs != null ? round(call.firstContentMs) : null,
      totalMs: call ? round(call.totalMs) : round(wallMs),
      finishReason: call?.finishReason ?? null,
      done: call?.done ?? false,
      usageMissing: call?.usageMissing ?? true,
      promptTokens: call?.promptTokens ?? null,
      completionTokens: call?.completionTokens ?? null,
      reasoningTokens: call?.reasoningTokens ?? null,
      tokensPerSecond: call?.tokensPerSecond ?? null,
      reasoningChars: call ? call.reasoning.length : 0,
      content: call ? call.content : '',
      reasoningPreview: call ? call.reasoning.slice(0, 1200) : '',
    };
    const mark = records[index].correct ? '✓' : '✗';
    process.stdout.write(
      `[${model}] ${completed}/${items.length} ${item.id} ${mark} ${(records[index].totalMs / 1000).toFixed(1)}s ${graded.detail}\n`
    );
  });
  return {
    model,
    records,
    elapsedMs: Date.now() - startedAt,
  };
}

async function runSpeedProbe(model) {
  const prompt = '只回答一个数字：1+1等于几？';
  const runs = [];
  await callOnce(model, prompt, { stream: true }).catch(() => null);
  for (let i = 0; i < 3; i += 1) {
    try {
      const call = await callOnce(model, prompt, { stream: true });
      runs.push({
        ttftMs: round(call.ttftMs),
        firstContentMs: round(call.firstContentMs),
        totalMs: round(call.totalMs),
        completionTokens: call.completionTokens,
        reasoningTokens: call.reasoningTokens,
        tokensPerSecond: call.tokensPerSecond,
        usageMissing: call.usageMissing,
        answer: call.content.trim().slice(0, 40),
      });
    } catch (error) {
      runs.push({ error: String(error?.message || error).slice(0, 200) });
    }
  }
  const okRuns = runs.filter((run) => !run.error);
  return {
    runs,
    median: {
      ttftMs: round(median(okRuns.map((run) => run.ttftMs))),
      firstContentMs: round(median(okRuns.map((run) => run.firstContentMs))),
      totalMs: round(median(okRuns.map((run) => run.totalMs))),
      completionTokens: round(median(okRuns.map((run) => run.completionTokens))),
      tokensPerSecond: round(median(okRuns.map((run) => run.tokensPerSecond))),
    },
  };
}

function summarize(modelRuns) {
  const categories = [...new Set(items.map((item) => item.category))];
  return modelRuns.map(({ model, records, elapsedMs }) => {
    const byCategory = {};
    for (const category of categories) {
      const rows = records.filter((record) => record.category === category);
      byCategory[category] = {
        correct: rows.filter((row) => row.correct).length,
        total: rows.length,
        accuracy: rows.length ? round((rows.filter((row) => row.correct).length / rows.length) * 100) : null,
      };
    }
    const correct = records.filter((record) => record.correct).length;
    const used = records.filter((record) => !record.error);
    const promptTokens = records.reduce((sum, record) => sum + (record.promptTokens || 0), 0);
    const completionTokens = records.reduce((sum, record) => sum + (record.completionTokens || 0), 0);
    return {
      model,
      correct,
      total: records.length,
      accuracy: round((correct / records.length) * 100),
      byCategory,
      errors: records.filter((record) => record.error).length,
      usageMissing: records.filter((record) => record.usageMissing).length,
      truncated: records.filter((record) => record.finishReason === 'length').length,
      emptyContent: records.filter((record) => !record.error && !String(record.content || '').trim()).length,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      tokensNote: '上游未返回 usage 的调用按字符数估算（中文 1 字≈1 token，其他 4 字符≈1 token）',
      medianTtftMs: round(median(used.map((record) => record.ttftMs))),
      medianTotalMs: round(median(used.map((record) => record.totalMs))),
      medianTokensPerSecond: round(median(used.map((record) => record.tokensPerSecond))),
      elapsedMs,
    };
  });
}

async function main() {
  console.log(`模型：${models.join('、')}`);
  console.log(
    `题量：${items.length}（${[...new Set(items.map((item) => item.category))].join(', ')}），并发 ${concurrency}，max_tokens ${maxTokens}，temperature 0，评分模式 ${useStream ? 'stream' : 'non-stream'}`
  );
  console.log(`接口：${baseUrl}（Key 仅用于 Authorization 请求头）\n`);

  const modelRuns = [];
  for (const model of models) {
    console.log(`===== ${model} =====`);
    modelRuns.push(await runModel(model));
    console.log('');
  }

  const speed = {};
  if (!skipSpeed) {
    for (const model of models) {
      console.log(`===== 速度探针 ${model} =====`);
      speed[model] = await runSpeedProbe(model);
      console.log(JSON.stringify(speed[model].median));
    }
  }

  const summary = summarize(modelRuns);
  const output = {
    meta: {
      createdAt: new Date().toISOString(),
      baseUrl,
      models,
      dataset: path.basename(datasetPath),
      itemCount: items.length,
      concurrency,
      maxTokens,
      temperature: 0,
      scoringMode: useStream ? 'stream' : 'non-stream',
      reasoningEffort,
      note: '小样本自测，不是官方完整基准复现；评分为非流式（保证正文完整与 usage），速度探针为流式串行 1 次热身 + 3 次正式测。',
    },
    summary,
    speed,
    results: modelRuns.flatMap((run) => run.records),
  };
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

  console.log('\n===== 汇总 =====');
  for (const row of summary) {
    const cats = Object.entries(row.byCategory)
      .map(([name, value]) => `${name} ${value.correct}/${value.total}`)
      .join('  ');
    console.log(
      `${row.model}: 总 ${row.correct}/${row.total} (${row.accuracy}%) | ${cats} | tokens≈${row.totalTokens} | 错误 ${row.errors} 截断 ${row.truncated} 空正文 ${row.emptyContent}`
    );
  }
  console.log(`\n结果已写入：${outPath}`);
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
