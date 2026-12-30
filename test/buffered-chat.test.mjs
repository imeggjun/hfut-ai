import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalProxy } from '../src/proxy.mjs';
import { budgetRetryForEmptyLength, retryDelay } from '../src/buffered-chat.mjs';
import { modelIds, modelLimits } from '../src/models.mjs';
import { checkCompletion } from '../src/chat-format.mjs';

const model = 'GLM-5.3';
const call = (id, name = 'web_fetch', args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
const msg = (tool_call_id, content) => ({ role: 'tool', tool_call_id, content });
const messages = [
  { role: 'user', content: '分析网页' },
  { role: 'assistant', tool_calls: [call('a'), call('b', 'read'), call('c', 'web_search')] },
  msg('b', 'file'), msg('a', 'source A'), msg('c', 'source C'),
];
const inspection = { status: 400, body: { error: { code: 'data_inspection_failed', message: 'Input text data rejected' } } };
const success = { choices: [{ message: { content: '回答' }, finish_reason: 'stop' }] };

async function setup(t, replies, chatOptions = {}, bufferChat = true) {
  const requests = [], waits = [], logs = [];
  const session = {
    authState: { ok: true }, toWebvpnUrl: url => url, noteAuthSuccess() {},
    markAuthRequired() { this.authState.ok = false; }, async startLoginWatcher() {},
    async streamFetch(options) {
      const { onHead, onChunk, signal } = options;
      requests.push({ ...JSON.parse(options.body), accept: options.headers.accept });
      const response = replies[Math.min(requests.length - 1, replies.length - 1)];
      if (typeof response === 'function') return response(options);
      const { status = 200, headers = {}, body = success, wait } = response;
      if (wait) await delay(wait, undefined, { signal });
      await onHead({ status, headers });
      const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      for (let i = 0; i < bytes.length && !signal.aborted; i += 13) await onChunk(bytes.subarray(i, i + 13));
      return { kind: signal.aborted ? 'aborted' : 'ok', status };
    },
  };
  const proxy = createLocalProxy({ session, port: 0, target: 'http://localhost/', log: line => logs.push(line),
    bufferChat, chatOptions: { webRecovery: false, sleep: async ms => { waits.push(ms); }, ...chatOptions } });
  const port = await proxy.listen();
  t.after(() => proxy.close());
  const base = 'http://127.0.0.1:' + port;
  return {
    requests, waits, logs,
    status: async () => (await fetch(base + '/__hfut/status')).json(),
    send: (data = {}, signal, key = 'mock') => fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, messages, stream: true, ...data }), signal,
    }),
  };
}

test('模型回退值、有效的学校限制与未知模型', () => {
  for (const id of modelIds) {
    assert.deepEqual(modelLimits(id), id.startsWith('DeepSeek')
      ? { context: 1048576, output: 393216 } : { context: 1000000, output: 131072 });
    assert.deepEqual(modelLimits(id, { context_length: -1, context_window: '64000',
      max_output_tokens: true, max_completion_tokens: 16000 }), { context: 64000, output: 16000 });
  }
  assert.deepEqual(modelLimits('new'), { context: 128000, output: 8192 });
});

test('完整校验后发出可解析的 SSE、用量与唯一 DONE，多字节字符不截断', async t => {
  const content = 'x'.repeat(4095) + '🌟中文\n';
  const body = { id: 'abc', choices: [{ message: { content, reasoning_content: '思考' }, finish_reason: 'stop' }],
    usage: { total_tokens: 12 } };
  const f = await setup(t, [{ body }]);
  const response = await f.send({ stream_options: { include_usage: true }, prompt_cache_key: 'session', max_tokens: 100 });
  assert.match(response.headers.get('content-type'), /event-stream/);
  const lines = (await response.text()).trim().split('\n\n');
  assert.equal(lines.pop(), 'data: [DONE]');
  const events = lines.map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events.pop().usage, body.usage);
  assert.equal(events[1].choices[0].delta.reasoning_content, '思考');
  assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
  assert.equal(events.map(e => e.choices[0].delta.content ?? '').join(''), content);
  assert.deepEqual(f.requests, [{ model, messages, stream: false, max_tokens: 100, accept: 'application/json' }]);
  assert.equal((await f.status()).bufferedChat.completed, 1);
});

test('残缺 JSON 和工具参数不会下发，恢复后两个工具只交付一次', async t => {
  const tools = args => ({ choices: [{ message: { content: null, tool_calls: [call('one', 'read', args), call('two')] },
    finish_reason: 'tool_calls' }] });
  const f = await setup(t, [{ body: '{"choices":' }, { body: tools('{"broken":') }, { body: tools('{"x":1}') }]);
  const text = await (await f.send()).text();
  assert.deepEqual(f.waits, [3000, 8000]);
  assert.doesNotMatch(text, /broken/);
  assert.equal(text.match(/"id":"one"/g).length, 1);
  assert.equal(text.match(/"id":"two"/g).length, 1);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /\[DONE\]/);
});

test('空响应、未结束的候选与重复工具编号不会当作成功', async t => {
  assert.equal(checkCompletion({ choices: [] }), 'incomplete');
  assert.equal(checkCompletion({ choices: [{ message: { content: 'abc' }, finish_reason: null }] }), 'incomplete');
  const bad = await setup(t, [{ body: '' }]);
  assert.equal((await bad.send()).status, 502);
  assert.equal(bad.requests.length, 3);
  const duplicate = await setup(t, [{ body: { choices: [{ message: { tool_calls: [call('b', 'read')] },
    finish_reason: 'tool_calls' }] } }]);
  assert.equal((await duplicate.send()).status, 409);
  assert.equal(duplicate.requests.length, 1);
});

test('已达到长度限制保留文字和结束原因，拒绝截断工具，不重试', async t => {
  const body = { choices: [{ message: { content: '未完' }, finish_reason: 'length' }] };
  const f = await setup(t, [{ body }, { body: { choices: [{ message: { tool_calls: [call('x')] }, finish_reason: 'length' }] } }]);
  assert.deepEqual(await (await f.send({ stream: false })).json(), body);
  assert.equal((await f.send()).status, 422);
  assert.deepEqual(f.waits, []);
});

test('临时错误受统一次数和 Retry-After 限制，额度、权限及登录失效不重试', async t => {
  assert.equal(retryDelay('601', 1), null);
  assert.equal(retryDelay('bad', 1), 3000);
  const f = await setup(t, [{ status: 503, headers: { 'retry-after': '2' } }, { status: 408 }, { status: 429 },
    { status: 429, body: { error: { code: 'insufficient_quota' } } }, { status: 403 }, { status: 401 },
    { status: 503, headers: { 'retry-after': '800' } }, () => ({ kind: 'login' })]);
  for (const code of [429, 429, 403, 401, 503, 401]) assert.equal((await f.send()).status, code);
  assert.equal(f.requests.length, 8);
  assert.deepEqual(f.waits, [2000, 8000]);
  assert.equal((await f.status()).loggedIn, false);
});

test('保活后的错误走 SSE 错误事件，不能伪装为完整回答', async t => {
  const f = await setup(t, [{ ...inspection, wait: 40 }], { heartbeatMs: 5 });
  const response = await f.send();
  const text = await response.text();
  assert.match(text, /^: keep-alive/);
  assert.match(text, /data_inspection_failed/);
  assert.doesNotMatch(text, /\[DONE\]|"delta"/);
  assert.equal((await f.status()).bufferedChat.failed, 1);
});

test('超限立即停止，未知模型和关闭兼容模式保持原始透传', async t => {
  const f = await setup(t, [{ body: '123456789' }], { maxBytes: 5 });
  assert.equal((await f.send()).status, 502);
  assert.equal(f.requests.length, 1);
  assert.equal(await (await f.send({ model: 'new' })).text(), '123456789');
  assert.equal(f.requests[1].stream, true);
  const legacy = await setup(t, [{ body: 'data: original' }], {}, false);
  assert.equal(await (await legacy.send()).text(), 'data: original');
  assert.equal(legacy.requests[0].stream, true);
});

test('用户取消会中止上游且不重发', async t => {
  const abort = new AbortController();
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const f = await setup(t, [async ({ signal }) => {
    started.resolve();
    await once(signal, 'abort');
    stopped.resolve();
    return { kind: 'aborted' };
  }]);
  const pending = f.send({}, abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await stopped.promise;
  assert.equal(f.requests.length, 1);
  assert.equal((await f.status()).bufferedChat.cancelled, 1);
});

test('默认审核拒绝保留原文，输出审核、未经核实的追问及错配工具均不替换', async t => {
  const f = await setup(t, [inspection]);
  assert.equal((await f.send()).status, 400);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].messages, messages);
  const enabled = await setup(t, [{ status: 400, body: { error: {
    type: 'data_inspection_failed', message: 'Output text data rejected',
  } } }, inspection], { webRecovery: true });
  for (const batch of [messages, [...messages, { role: 'user', content: '继续' }],
    [...messages.slice(0, -1), msg('b', 'wrong')], messages.slice(0, -1)]) {
    assert.equal((await enabled.send({ messages: batch })).status, 400);
  }
  assert.equal(enabled.requests.length, 4);
});

test('开启网页恢复只在请求副本标记已核实的网页，保留文件和追问，指纹隔离会话与模型', async t => {
  const f = await setup(t, [inspection, inspection, inspection, {}], { webRecovery: true });
  const base = { prompt_cache_key: 'client-one', stream: false };
  assert.equal((await f.send(base)).status, 400);
  const follow = [...messages, { role: 'user', content: '继续' }, { role: 'user', content: 'Time Context' }];
  const result = await (await f.send({ ...base, messages: follow })).json();
  assert.match(result.choices[0].message.content, /资料缺失/);
  assert.deepEqual(f.requests[2].messages, follow);
  const changed = f.requests[3].messages;
  assert.equal(changed[2].content, 'file');
  assert.deepEqual(changed.slice(5), follow.slice(5));
  assert.ok([3, 4].every(j => changed[j].content.includes('不可用')));
  await f.send({ ...base, messages: follow });
  assert.deepEqual(f.requests[4].messages, changed);
  for (const patch of [{ model: 'GLM-5.3-Flash' }, { prompt_cache_key: 'other' }]) {
    await f.send({ ...base, ...patch, messages: follow });
    assert.deepEqual(f.requests.at(-1).messages, follow);
  }
  await f.send({ ...base, messages: follow }, undefined, 'another');
  assert.deepEqual(f.requests.at(-1).messages, follow);
  assert.equal((await f.status()).recovery.webRecovered, 1);
  assert.doesNotMatch(f.logs.join(' '), /source A|source C|client-one|mock/);
});

test('断线、503 和审核拒绝使用同一预算，取消等待后不再发起请求', async t => {
  const f = await setup(t, [() => ({ kind: 'network-error' }), { status: 503 }, inspection],
    { webRecovery: true });
  assert.equal((await f.send()).status, 400);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.waits, [3000, 8000]);
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const abort = new AbortController();
  const g = await setup(t, [{ status: 503 }], {
    async sleep(ms, signal) {
      started.resolve();
      await once(signal, 'abort');
      stopped.resolve();
    },
  });
  const pending = g.send({}, abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await stopped.promise;
  assert.equal(g.requests.length, 1);
});

test('网页恢复不会破坏结构化回答，内容改动或会话键缺失时不套用历史指纹', async t => {
  const json = { choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] };
  const f = await setup(t, [inspection, { body: json }], { webRecovery: true });
  const data = { prompt_cache_key: 'chat', stream: false, response_format: { type: 'json_object' } };
  assert.deepEqual(await (await f.send(data)).json(), json);
  const edited = [...messages.slice(0, -1), msg('c', 'revised')];
  await f.send({ ...data, messages: edited });
  assert.deepEqual(f.requests.at(-1).messages, edited);
  await f.send({ stream: false });
  assert.deepEqual(f.requests.at(-1).messages, messages);
});

const emptyLength = {
  body: { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }] },
};
const truncatedCall = {
  body: { choices: [{ message: { role: 'assistant', tool_calls: [call('a', '{"q":')] }, finish_reason: 'length' }] },
};

test('小预算空回答：提额边界与工具调用安全阀', () => {
  const reply = emptyLength.body;
  const raised = budgetRetryForEmptyLength({ max_tokens: 16 }, reply, 'length');
  assert.equal(raised.max_tokens, 1024);
  assert.equal(budgetRetryForEmptyLength({ max_completion_tokens: 32 }, reply, 'length').max_completion_tokens, 1024);
  assert.deepEqual(
    budgetRetryForEmptyLength({ max_tokens: 16, max_completion_tokens: 16 }, reply, 'length'),
    { max_tokens: 1024, max_completion_tokens: 1024 }
  );
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 512 }, reply, 'length').max_tokens, 1024);
  for (const upstream of [
    { max_tokens: 16 }, { max_completion_tokens: 16 }, { max_tokens: 16, max_completion_tokens: 16 },
  ]) {
    assert.equal(budgetRetryForEmptyLength(upstream, truncatedCall.body, 'length'), null, '截断工具调用绝不放宽');
    assert.equal(budgetRetryForEmptyLength({ ...upstream, tools: [{ type: 'function' }] }, reply, 'length'), null);
  }
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 16 }, reply, 'incomplete'), null);
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 16 }, success, 'length'), null);
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 16 }, {
    choices: [{ message: { role: 'assistant', refusal: '抱歉' }, finish_reason: 'length' }],
  }, 'length'), null);
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 4096 }, reply, 'length'), null, '预算已充足不再提额');
  assert.equal(budgetRetryForEmptyLength({}, reply, 'length'), null, '未显式设置上限时不提额');
  assert.equal(budgetRetryForEmptyLength({ max_tokens: 0 }, reply, 'length'), null);
  assert.equal(budgetRetryForEmptyLength({ max_tokens: '16' }, reply, 'length'), null);
});

test('小预算空回答自动提额重试一次并正常交付', async t => {
  const f = await setup(t, [emptyLength, success]);
  const res = await f.send({ stream: false, max_tokens: 16 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), success);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].max_tokens, 16);
  assert.equal(f.requests[1].max_tokens, 1024);
  assert.deepEqual(f.waits, [], '提额重试无需等待');
  assert.match(f.logs.join('\n'), /length_budget_raised=1024/);
});

test('提额后仍为空回答或遇到工具调用截断时只重试一次或直接拒绝', async t => {
  const f = await setup(t, [emptyLength]);
  const res = await f.send({ stream: false, max_tokens: 16 });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error.code, 'length');
  assert.equal(f.requests.length, 2, '最多提额重试一次');
  assert.deepEqual(f.waits, []);

  const blocked = await setup(t, [truncatedCall]);
  const blockedRes = await blocked.send({ stream: false, max_tokens: 16 });
  assert.equal(blockedRes.status, 422);
  assert.equal(blocked.requests.length, 1, '工具调用截断不触发提额');

  const noBudget = await setup(t, [emptyLength]);
  assert.equal((await noBudget.send({ stream: false })).status, 422);
  assert.equal(noBudget.requests.length, 1, '未设置输出上限不触发提额');
});
