import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import plugin from '../src/magpie-plugin.mjs';

const TEST_API_KEY = 'unit-test-api-key';
const TEST_BAD_KEY = 'unit-test-bad-key';
const PROVIDER_ID = 'hfut-ai';
const PLACEHOLDER_KEY = 'local-browser-session';

function createMockProxy() {
  const state = { loggedIn: false, unauthorized: false, rejectKey: false, openLoginCalls: 0, lastAuthorization: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__hfut/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, loggedIn: state.loggedIn, loginWindow: !state.loggedIn }));
      return;
    }
    if (url.pathname === '/__hfut/open-login' && req.method === 'POST') {
      state.openLoginCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>helper</h1>');
      return;
    }
    if (url.pathname === '/v1/models') {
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'DeepSeek-V4.1-Flash', object: 'model' },
            { id: 'GLM-5.3', object: 'model' },
            { id: 'Mock-New-Model', object: 'model', name: 'Mock New Model', context_length: 65536 },
          ],
        })
      );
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
    const hooks = await plugin.server({}, { port });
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

    const models = await hooks.provider.models(
      { models: provider.models },
      { auth: { type: 'api', key: TEST_API_KEY } }
    );
    assert.deepEqual(Object.keys(models).sort(), ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'Mock-New-Model']);
    assert.equal(models['Mock-New-Model'].name, 'Mock New Model');
    assert.equal(models['Mock-New-Model'].limit.context, 65536);
    assert.equal(mock.state.lastAuthorization, `Bearer ${TEST_API_KEY}`);

    await assert.rejects(
      () => hooks.provider.models({ models: provider.models }, { auth: { type: 'api', key: PLACEHOLDER_KEY } }),
      (error) => error.signIn === 'expired' && error.message.includes('API Key')
    );

    mock.state.unauthorized = true;
    await assert.rejects(
      () => hooks.provider.models({ models: provider.models }, { auth: { type: 'api', key: TEST_API_KEY } }),
      (error) => error.signIn === 'expired'
    );
    mock.state.unauthorized = false;

    mock.state.rejectKey = true;
    await assert.rejects(
      () => hooks.provider.models({ models: provider.models }, { auth: { type: 'api', key: TEST_API_KEY } }),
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

    const placeholderLoader = await hooks.auth.loader(async () => ({
      type: 'api',
      key: PLACEHOLDER_KEY,
    }));
    const placeholderRes = await placeholderLoader.fetch(`${base}/v1/models`);
    assert.equal(placeholderRes.status, 200);
    assert.equal(mock.state.lastAuthorization, null, '占位标记不能当作 API Key 发到平台');

    mock.state.unauthorized = true;
    await assert.rejects(() => loaderOptions.fetch(`${base}/v1/models`), (error) => error.signIn === 'expired');
    mock.state.unauthorized = false;
    assert.deepEqual(await hooks.auth.loader(async () => null), {});

    const oauthMethod = hooks.auth.methods.find((method) => method.type === 'oauth');
    const apiMethod = hooks.auth.methods.find((method) => method.type === 'api');
    assert.ok(oauthMethod);
    assert.ok(apiMethod);
    assert.equal(apiMethod.prompts[0].type, 'password');

    const flow = await oauthMethod.authorize(undefined, { signal: new AbortController().signal });
    assert.equal(flow.url, `${base}/login`);
    assert.equal(flow.method, 'auto');
    assert.ok(mock.state.openLoginCalls >= 1);

    const pendingCallback = flow.callback('', {});
    setTimeout(() => {
      mock.state.loggedIn = true;
    }, 250);
    const result = await pendingCallback;
    assert.deepEqual(result, { type: 'success', key: PLACEHOLDER_KEY, accountId: PROVIDER_ID });

    // API Key 方式：未登录时先弹登录窗口并等待，随后验证 Key。
    mock.state.loggedIn = false;
    const openCallsBefore = mock.state.openLoginCalls;
    const keyLogin = apiMethod.authorize({ apiKey: TEST_API_KEY }, { signal: new AbortController().signal });
    setTimeout(() => {
      mock.state.loggedIn = true;
    }, 250);
    const keyResult = await keyLogin;
    assert.deepEqual(keyResult, { type: 'success', key: TEST_API_KEY, accountId: PROVIDER_ID });
    assert.ok(mock.state.openLoginCalls > openCallsBefore);
    assert.equal(mock.state.lastAuthorization, `Bearer ${TEST_API_KEY}`);

    mock.state.rejectKey = true;
    const badKey = await apiMethod.authorize({ apiKey: TEST_BAD_KEY }, { signal: new AbortController().signal });
    assert.equal(badKey.type, 'failed');
    assert.ok(badKey.error.includes('AI4S 平台未接受'));
    mock.state.rejectKey = false;
    assert.equal((await apiMethod.authorize({ apiKey: '' }, {})).type, 'failed');

    mock.state.loggedIn = false;
    const aborted = new AbortController();
    aborted.abort();
    const flow2 = await oauthMethod.authorize(undefined, { signal: aborted.signal });
    assert.equal(flow2.type, 'failed');
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
});
