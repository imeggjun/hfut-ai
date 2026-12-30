import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import plugin from '../src/magpie-plugin.mjs';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const TEST_API_KEY = 'unit-test-api-key';
const TEST_BAD_KEY = 'unit-test-bad-key';
const PROVIDER_ID = 'hfut-ai';
const PLACEHOLDER_KEY = 'local-browser-session';

function createMockProxy() {
  const state = {
    loggedIn: false,
    unauthorized: false,
    rejectKey: false,
    openLoginCalls: 0,
    platformOpened: 0,
    lastAuthorization: null,
    modelRequests: 0,
    failModelsOnce: false,
    includeSecretAsModel: false,
    usageUnauthorized: false,
    usageRequiresKey: false,
    usageForbidden: false,
    usageRequests: 0,
    usageAuthorization: null,
    usageSawKey: false,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__hfut/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, port: server.address().port, version: state.version || PKG_VERSION, target: state.target || "http://172.31.243.207/", loggedIn: state.loggedIn, loginWindow: !state.loggedIn }));
      return;
    }
    if (url.pathname === '/__hfut/open-login' && req.method === 'POST') {
      state.openLoginCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/__hfut/open-platform' && req.method === 'POST') {
      state.platformOpened += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, loginRequired: false }));
      return;
    }
    if (url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>helper</h1>');
      return;
    }
    if (url.pathname === '/v1/models') {
      state.modelRequests += 1;
      state.lastAuthorization = req.headers.authorization || null;
      if (state.unauthorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'webvpn_auth_required' } }));
        return;
      }
      if (state.rejectKey) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'Unauthorized', message: 'invalid api key' } }));
        return;
      }
      if (state.invalidBody) {
        res.end(state.invalidBody);
        return;
      }
      if (state.failModelsOnce) {
        state.failModelsOnce = false;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'Unauthorized', message: 'temporary auth hiccup' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'DeepSeek-V4.1-Flash', object: 'model' },
            { id: 'GLM-5.3', object: 'model' },
            { id: 'Mock-New-Model', object: 'model', name: state.includeSecretAsModel ? TEST_API_KEY : 'Mock New Model', context_length: 65536, max_output_tokens: 16384 },
            ...(state.includeSecretAsModel
              ? [{ id: TEST_API_KEY, object: 'model', name: TEST_API_KEY }]
              : []),
          ],
        })
      );
      return;
    }
    if (url.pathname.startsWith('/v2/')) {
      state.usageRequests += 1;
      state.usageAuthorization = req.headers.authorization || null;
      if (req.headers.authorization) state.usageSawKey = true;
      if (state.usageForbidden) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'API key does not have permission' } }));
        return;
      }
      if (state.usageUnauthorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'webvpn_auth_required' } }));
        return;
      }
      if (state.usageRequiresKey && !req.headers.authorization) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'login required' } }));
        return;
      }
      if (url.pathname === '/v2/billing/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            unlimited: false,
            daily_token_limit: 100000000,
            daily_token_used: 928,
            daily_request_limit: null,
            daily_request_used: 5,
            usage_day: '2026-12-25',
          })
        );
        return;
      }
      if (url.pathname === '/v2/billing/me/usage-overview') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            days: 30,
            model_summary: { total_tokens: 922, input_tokens: 232, output_tokens: 690, api_requests: 4 },
          })
        );
        return;
      }
      if (url.pathname === '/v2/my-models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'DeepSeek-V4.1-Flash',
                categories: ['llm'],
                deleted_at: null,
                usage: { request_count: 2, input_tokens: 100, output_tokens: 400 },
              },
              {
                name: 'GLM-5.3',
                categories: ['llm'],
                deleted_at: null,
                usage: { request_count: 1, input_tokens: 80, output_tokens: 342 },
              },
              {
                name: 'Qwen3.8-Flash',
                categories: ['llm'],
                deleted_at: null,
                usage: { request_count: 0, input_tokens: 0, output_tokens: 0 },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, state };
}

test('HFUT AI Magpie 插件：供应商声明、模型列表、API Key 注入与登录流程', async () => {
  const mock = createMockProxy();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = mock.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const hooks = await plugin.server({ magpie: { cardActions: true } }, { port });
    assert.equal(typeof hooks.config, 'function');
    assert.equal(hooks.auth.provider, PROVIDER_ID);
    assert.equal(hooks.provider.id, PROVIDER_ID);

    const config = {};
    await hooks.config(config);
    const provider = config.provider[PROVIDER_ID];
    assert.equal(provider.api, `${base}/v1`);
    assert.equal(provider.npm, '@ai-sdk/openai-compatible');
    assert.ok(provider.models['DeepSeek-V4.1-Flash']);
    assert.ok(provider.models['GLM-5.3']);

    const magpieProvider = {
      models: Object.fromEntries(
        Object.entries(provider.models).map(([id, model]) => [
          id,
          {
            ...model,
            id,
            api: { id, url: `${base}/v1`, npm: '@ai-sdk/openai-compatible' },
          },
        ])
      ),
    };

    const models = await hooks.provider.models(
      magpieProvider,
      { auth: { type: 'api', key: TEST_API_KEY } }
    );
    assert.deepEqual(Object.keys(models).sort(), ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'Mock-New-Model']);
    assert.equal(models['DeepSeek-V4.1-Flash'].api.id, 'DeepSeek-V4.1-Flash');
    assert.equal(models['GLM-5.3'].api.id, 'GLM-5.3', '刷新后的模型不能沿用 DeepSeek 的 API id');
    assert.equal(models['Mock-New-Model'].api.id, 'Mock-New-Model');
    assert.equal(models['Mock-New-Model'].api.url, `${base}/v1`);
    assert.equal(models['Mock-New-Model'].name, 'Mock New Model');
    assert.equal(models['Mock-New-Model'].capabilities.toolcall, true);
    assert.deepEqual(models['Mock-New-Model'].limit, { context: 65536, output: 16384 });
    for (const id of ['GLM-5.3', 'DeepSeek-V4.1-Flash']) {
      assert.deepEqual(models[id].limit, provider.models[id].limit);
    }
    assert.equal(mock.state.lastAuthorization, `Bearer ${TEST_API_KEY}`);
    assert.equal(JSON.stringify(models).includes(TEST_API_KEY), false, '返回给 Magpie 的模型列表不能包含 API Key');

    const requestsBeforeRetry = mock.state.modelRequests;
    mock.state.failModelsOnce = true;
    const refresh = (key = TEST_API_KEY) => hooks.provider.models(magpieProvider, { auth: { type: 'api', key } });
    await assert.rejects(refresh(), /API Key/);
    assert.equal(mock.state.modelRequests, requestsBeforeRetry + 1, '不重复请求已拒绝的凭据');
    await Promise.all([refresh(), refresh(), refresh(), refresh(TEST_BAD_KEY)]);
    assert.equal(mock.state.modelRequests, requestsBeforeRetry + 3, '仅同密钥合并请求');
    mock.state.target = 'http://example.org/';
    await assert.rejects(refresh(), /不匹配/);
    mock.state.target = null;
    mock.state.version = '0.1.0';
    await assert.rejects(refresh(), /版本不匹配/);
    mock.state.version = null;

    mock.state.includeSecretAsModel = true;
    const filteredModels = await hooks.provider.models(
      magpieProvider,
      { auth: { type: 'api', key: TEST_API_KEY } }
    );
    assert.deepEqual(Object.keys(filteredModels).sort(), ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'Mock-New-Model']);
    assert.equal(JSON.stringify(filteredModels).includes(TEST_API_KEY), false, '上游异常返回 Key 时也必须过滤');
    mock.state.includeSecretAsModel = false;

    const keyLikeModelId = 'sk-e2testkey1234567890';
    const dirtyProvider = {
      models: {
        ...magpieProvider.models,
        [keyLikeModelId]: { id: keyLikeModelId, name: keyLikeModelId },
      },
    };
    const noAuthModels = await hooks.provider.models(dirtyProvider, {});
    assert.equal(JSON.stringify(noAuthModels).includes(keyLikeModelId), false, '模板里残留的 Key 条目不能透传');

    await assert.rejects(
      () => hooks.provider.models(magpieProvider, { auth: { type: 'api', key: PLACEHOLDER_KEY } }),
      (error) => error.signIn === 'expired' && error.message.includes('API Key')
    );

    mock.state.unauthorized = true;
    await assert.rejects(
      () => hooks.provider.models(magpieProvider, { auth: { type: 'api', key: TEST_API_KEY } }),
      (error) => error.school === true
    );
    mock.state.unauthorized = false;

    mock.state.rejectKey = true;
    await assert.rejects(
      () => hooks.provider.models(magpieProvider, { auth: { type: 'api', key: TEST_API_KEY } }),
      (error) => error.signIn === 'expired' && error.message.includes('API Key')
    );
    mock.state.rejectKey = false;

    const loaderOptions = await hooks.auth.loader(async () => ({ type: 'api', key: TEST_API_KEY }));
    assert.equal(loaderOptions.baseURL, `${base}/v1`);
    const forwarded = await loaderOptions.fetch(`${base}/v1/models`);
    assert.equal(forwarded.status, 200);
    const forwardedJson = await forwarded.json();
    assert.ok(forwardedJson.data.some((model) => model.id === 'DeepSeek-V4.1-Flash'));
    assert.equal(mock.state.lastAuthorization, `Bearer ${TEST_API_KEY}`);

    let currentKey = PLACEHOLDER_KEY;
    const dynamic = await hooks.auth.loader(async () => ({ type: 'api', key: currentKey }));
    const before = mock.state.modelRequests;
    await Promise.all(Array.from({ length: 4 }, () =>
      assert.rejects(() => dynamic.fetch(`${base}/v1/models`), /填写 AI4S API Key/)
    ));
    assert.equal(mock.state.modelRequests, before);
    currentKey = TEST_API_KEY;
    await dynamic.fetch(new Request(`${base}/v1/models`));
    assert.equal(mock.state.lastAuthorization, `Bearer ${TEST_API_KEY}`);
    currentKey = '  ';
    await assert.rejects(() => dynamic.fetch(`${base}/v1/models`), /填写 AI4S/);
    await assert.rejects(() => loaderOptions.fetch('https://example.org/v1/models'), /本机代理/);

    mock.state.unauthorized = true;
    await assert.rejects(() => loaderOptions.fetch(`${base}/v1/models`), (error) => error.school === true);
    mock.state.unauthorized = false;
    assert.deepEqual(await hooks.auth.loader(async () => null), {});

    const [apiMethod] = hooks.auth.methods;
    assert.equal(hooks.auth.methods.length, 1);
    assert.equal(apiMethod.type, 'api');
    assert.equal(apiMethod.prompts[0].type, 'password');
    mock.state.loggedIn = true;
    for (const body of ['<html>login</html>', '{}', '{"data":[]}', '{"data":[{"id":"constructor"}]}']) {
      mock.state.invalidBody = body;
      const result = await apiMethod.authorize({ apiKey: TEST_API_KEY });
      assert.equal(result.type, 'failed');
      assert.ok(!result.error.includes(TEST_API_KEY));
    }
    mock.state.invalidBody = null;
    for (const apiKey of [PLACEHOLDER_KEY, 'Bearer bad', 'abc\r\nxyz']) {
      assert.equal((await apiMethod.authorize({ apiKey })).type, 'failed');
    }

    // API Key 方式：未登录时先弹登录窗口并等待，随后验证 Key。
    mock.state.loggedIn = false;
    const openCallsBefore = mock.state.openLoginCalls;
    const keyLogin = apiMethod.authorize({ apiKey: TEST_API_KEY }, { signal: new AbortController().signal });
    setTimeout(() => {
      mock.state.loggedIn = true;
    }, 250);
    const keyResult = await keyLogin;
    assert.equal(keyResult.type, 'success');
    assert.equal(keyResult.key, TEST_API_KEY);
    assert.match(keyResult.accountId, /^hfut-ai-[0-9a-f]{8}$/);
    assert.equal(keyResult.accountId.includes(TEST_API_KEY), false);
    const secondKeyResult = await apiMethod.authorize({ apiKey: 'unit-test-second-key' }, { signal: new AbortController().signal });
    assert.equal(secondKeyResult.type, 'success');
    assert.notEqual(secondKeyResult.accountId, keyResult.accountId, '不同 API Key 应生成不同 accountId 以支持多账号');
    assert.ok(mock.state.openLoginCalls > openCallsBefore);
    assert.equal(mock.state.lastAuthorization, 'Bearer unit-test-second-key');

    mock.state.rejectKey = true;
    const badKey = await apiMethod.authorize({ apiKey: TEST_BAD_KEY }, { signal: new AbortController().signal });
    assert.equal(badKey.type, 'failed');
    assert.ok(badKey.error.includes('AI4S 平台未接受'));
    mock.state.rejectKey = false;
    assert.equal((await apiMethod.authorize({ apiKey: '' }, {})).type, 'failed');

    mock.state.loggedIn = false;
    const aborted = new AbortController();
    aborted.abort();
    const flow2 = await apiMethod.authorize({ apiKey: TEST_API_KEY }, { signal: aborted.signal });
    assert.equal(flow2.type, 'failed');

    mock.state.loggedIn = true;
    const usage = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.equal(usage.plan, 'AI4S · 每日 1 亿 Token');
    const usageNames = usage.windows.map((window) => window.name);
    assert.deepEqual(usageNames.slice(0, 3), ['今日 Token', '今日请求', '近 30 天']);
    assert.ok(usageNames.includes('DeepSeek-V4.1-Flash'));
    assert.ok(usageNames.includes('GLM-5.3'));
    assert.equal(usage.windows[0].amount, 928);
    assert.equal(usage.windows[0].limit, 100000000);
    assert.ok(usage.windows[0].used > 0.0009 && usage.windows[0].used < 0.001);
    assert.equal(usage.windows[0].resetsAt, '2026-12-25T16:00:00.000Z');
    assert.ok(usage.windows[0].display.includes('还剩 9999.9 万'));
    assert.equal(usage.windows[1].aside, true);
    assert.equal(
      usage.windows.find((window) => window.name === 'DeepSeek-V4.1-Flash').display,
      '500 Token · 2 次'
    );
    assert.equal(
      usage.windows.find((window) => window.name === 'GLM-5.3').display,
      '422 Token · 1 次'
    );
    assert.equal(mock.state.usageSawKey, false, '优先使用浏览器会话读取额度');
    assert.deepEqual(
      usage.actions.map((action) => action.id),
      ['open-platform', 'open-login']
    );

    mock.state.usageRequiresKey = true;
    const keyedUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.equal(keyedUsage.windows[0].name, '今日 Token');
    assert.equal(mock.state.usageSawKey, true);
    assert.equal(mock.state.usageAuthorization, `Bearer ${TEST_API_KEY}`);

    mock.state.usageSawKey = false;
    const missingKeyUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: PLACEHOLDER_KEY }),
      provider,
      { asked: true }
    );
    assert.ok(missingKeyUsage.error.includes('AI4S API Key'));
    assert.equal(missingKeyUsage.windows.length, 0);
    mock.state.usageRequiresKey = false;
    mock.state.usageSawKey = false;

    mock.state.usageUnauthorized = true;
    const expiredUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.match(expiredUsage.error, /学校登录/);
    assert.equal(expiredUsage.signIn, 'kept', '学校会话过期不应标记 API Key 为 expired');
    assert.equal(expiredUsage.windows.length, 0);
    mock.state.usageUnauthorized = false;

    mock.state.usageForbidden = true;
    const requestsBeforeForbidden = mock.state.usageRequests;
    const forbiddenUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.ok(forbiddenUsage.error.includes('403'));
    assert.equal(mock.state.usageRequests, requestsBeforeForbidden + 1);
    const forbiddenAgain = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.ok(forbiddenAgain.error.includes('403'));
    assert.equal(mock.state.usageRequests, requestsBeforeForbidden + 1, '403 负缓存生效：不再并发请求其他接口，也不重复轮询主接口');
    assert.match(forbiddenAgain.error, /无管理权限/);
    const cachedUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: TEST_API_KEY }),
      provider,
      { asked: true }
    );
    assert.ok(cachedUsage.error.includes('403'));
    assert.equal(mock.state.usageRequests, requestsBeforeForbidden + 1, '缓存期内重复查询不应产生上游请求');
    const otherKeyUsage = await hooks.auth.usage(
      async () => ({ type: 'api', key: 'another-key-for-cache-isolation' }),
      provider,
      { asked: true }
    );
    assert.ok(otherKeyUsage.error.includes('403'));
    assert.equal(mock.state.usageRequests, requestsBeforeForbidden + 2, '换 Key 应绕过旧账号的负缓存');
    mock.state.usageForbidden = false;

    const platformAction = await hooks.auth.action(null, provider, { id: 'open-platform' });
    assert.ok(platformAction.message.includes('打开'));
    assert.equal(mock.state.platformOpened, 1);
    const loginCallsBeforeAction = mock.state.openLoginCalls;
    const loginAction = await hooks.auth.action(null, provider, { id: 'open-login' });
    assert.ok(loginAction.message.includes('登录窗口'));
    assert.ok(loginAction.messages?.en);
    assert.ok(mock.state.openLoginCalls > loginCallsBeforeAction);

    // keysUrl 与 chat.headers 钩子符合 Magpie 规范
    assert.equal(hooks.auth.keysUrl, 'https://one.hfut.edu.cn/');
    assert.equal(provider.keysUrl, 'https://one.hfut.edu.cn/');
    const chatOut = { headers: {} };
    await hooks['chat.headers']({ model: { providerID: PROVIDER_ID }, sessionID: 'sess-123' }, chatOut);
    assert.equal(chatOut.headers['x-hfut-session-id'], 'sess-123');
    const otherOut = { headers: {} };
    await hooks['chat.headers']({ model: { providerID: 'other' }, sessionID: 'sess-123' }, otherOut);
    assert.equal(otherOut.headers['x-hfut-session-id'], undefined);
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
});
