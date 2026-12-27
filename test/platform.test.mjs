import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageReport, formatCompactNumber } from '../src/platform.mjs';

test('用量格式化：Token 数量按中文习惯缩写', () => {
  assert.equal(formatCompactNumber(0), '0');
  assert.equal(formatCompactNumber(928), '928');
  assert.equal(formatCompactNumber(12_345), '1.2 万');
  assert.equal(formatCompactNumber(100_000_000), '1 亿');
  assert.equal(formatCompactNumber(250_000_000), '2.5 亿');
  assert.equal(formatCompactNumber(-1), '—');
  assert.equal(formatCompactNumber(undefined), '—');
});

test('用量报告：每日 Token 额度、今日请求、近 30 天与分模型用量', () => {
  const report = buildUsageReport({
    billing: {
      unlimited: false,
      daily_token_limit: 100_000_000,
      daily_token_used: 928,
      daily_request_limit: null,
      daily_request_used: 5,
      usage_day: '2026-12-25',
    },
    overview: {
      model_summary: {
        total_tokens: 922,
        input_tokens: 232,
        output_tokens: 690,
        api_requests: 4,
      },
    },
    models: {
      items: [
        {
          name: 'GLM-5.3',
          categories: ['llm'],
          deleted_at: null,
          usage: { request_count: 1, input_tokens: 80, output_tokens: 342 },
        },
        {
          name: 'DeepSeek-V4.1-Flash',
          categories: ['llm'],
          deleted_at: null,
          usage: { request_count: 2, input_tokens: 100, output_tokens: 400 },
        },
        {
          name: 'Qwen3.8-Flash',
          categories: ['llm'],
          deleted_at: null,
          usage: { request_count: 0, input_tokens: 0, output_tokens: 0 },
        },
        {
          name: '已删除模型',
          categories: ['llm'],
          deleted_at: '2026-12-01T00:00:00Z',
          usage: { request_count: 3, input_tokens: 1000, output_tokens: 1000 },
        },
      ],
    },
  });

  assert.equal(report.plan, 'AI4S · 每日 1 亿 Token');
  assert.deepEqual(
    report.windows.map((window) => window.name),
    ['今日 Token', '今日请求', '近 30 天', 'DeepSeek-V4.1-Flash', 'GLM-5.3']
  );

  const [daily, requests, overview, deepseek, glm] = report.windows;
  assert.equal(daily.amount, 928);
  assert.equal(daily.limit, 100_000_000);
  assert.ok(Math.abs(daily.used - 0.000928) < 1e-9);
  assert.equal(daily.startsAt, '2026-12-24T16:00:00.000Z');
  assert.equal(daily.resetsAt, '2026-12-25T16:00:00.000Z');
  assert.equal(
    new Date(daily.startsAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
    '2026/12/25 00:00:00'
  );
  assert.equal(
    new Date(daily.resetsAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
    '2026/12/26 00:00:00'
  );
  assert.equal(daily.span, 86_400);
  assert.equal(daily.display, '已用 928 / 1 亿 Token · 还剩 9999.9 万');
  assert.equal(requests.display, '已用 5 次');
  assert.equal(requests.aside, true);
  assert.equal(requests.used, undefined);
  assert.equal(overview.display, '922 Token · 4 次请求');
  assert.equal(overview.aside, true);
  assert.equal(deepseek.display, '500 Token · 2 次');
  assert.equal(glm.display, '422 Token · 1 次');
});

test('用量报告：不限量账号与缺失字段不会伪造额度', () => {
  const unlimited = buildUsageReport({
    billing: {
      unlimited: true,
      daily_token_limit: null,
      daily_token_used: 123_456,
      usage_day: '2026-12-25',
    },
  });
  assert.equal(unlimited.plan, 'AI4S · 不限量');
  assert.equal(unlimited.windows[0].aside, true);
  assert.equal(unlimited.windows[0].display, '不限量 · 已用 12.3 万 Token');
  assert.equal(unlimited.windows[0].used, undefined);

  const partial = buildUsageReport({
    overview: { model_summary: { total_tokens: 0, api_requests: 0 } },
  });
  assert.equal(partial.plan, undefined);
  assert.equal(partial.windows.length, 1);
  assert.equal(partial.windows[0].display, '0 Token · 0 次请求');

  const empty = buildUsageReport({ billing: { daily_token_limit: null, daily_token_used: 10 } });
  assert.equal(empty.plan, 'AI4S 科研一体化平台');
  assert.deepEqual(empty.windows, []);
});

test('用量报告：兼容模型统计直接放在条目上或放在 summary 中', () => {
  const report = buildUsageReport({
    overview: { summary: { total_tokens: 1200, request_count: 3 } },
    models: {
      items: [
        {
          name: 'DeepSeek-V4.1-Flash',
          categories: ['llm'],
          input_tokens: 300,
          output_tokens: 700,
          api_requests: 2,
        },
      ],
    },
  });
  assert.equal(report.windows[0].display, '1,200 Token · 3 次请求');
  assert.equal(report.windows[1].name, 'DeepSeek-V4.1-Flash');
  assert.equal(report.windows[1].display, '1,000 Token · 2 次');
});
