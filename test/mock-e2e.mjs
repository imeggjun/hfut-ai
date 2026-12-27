// 端到端验证：用本地模拟网关走完整流程（新 profile 登录 → 代理 → 重启复用 → 会话过期重新弹窗）。
// 只使用模拟账号和模拟网关，不访问真实 WebVPN，不涉及任何真实凭据。
import plugin from '../src/magpie-plugin.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cliPath = path.join(root, 'bin', 'hfut-ai.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const TARGET = 'http://172.31.243.207';
// 模拟网关专用夹具（与真实网关参数无关）。
const MOCK_GATEWAY_KEY = 'hfut-e2e-testkey';
const ENC = '686675742d6532652d746573746b65794c316ac27194b77467b490b200b1';
const MOCK_COOKIE = 'wf_mock_ticket';
const MOCK_USER = 'mock-user';
const MOCK_PASS = 'mock-pass-not-real';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let diagnosticLogs = '';
const cliLogsList = [];

async function waitFor(fn, { timeout = 30000, interval = 150, label = '条件' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastError ? '（' + lastError.message + '）' : ''}`);
}

async function getFreePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function createMockGateway() {
  let epoch = 0;
  const stats = { loginHits: 0, requests: [] };

  function valid(req) {
    return String(req.headers.cookie || '').includes(`${MOCK_COOKIE}=session-${epoch}`);
  }
  function requireAuth(req, res) {
    if (valid(req)) return true;
    res.writeHead(302, { location: '/login' });
    res.end();
    return false;
  }
  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    stats.requests.push(`${req.method} ${p}`);

    if (p === '/login' && req.method === 'GET') {
      stats.loginHits += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Mock WebVPN Login</title></head>
<body><h1>模拟 WebVPN 登录页</h1>
<form method="post" action="/__mock_login">
  <input name="username" autocomplete="off">
  <input name="password" type="password" autocomplete="off">
  <button type="submit">登录</button>
</form></body></html>`);
      return;
    }

    if (p === '/__mock_login' && req.method === 'POST') {
      const body = (await readBody(req)).toString('utf8');
      const params = new URLSearchParams(body);
      if (params.get('username') !== MOCK_USER || params.get('password') !== MOCK_PASS) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('bad mock credentials');
        return;
      }
      res.writeHead(302, {
        location: '/portal',
        'set-cookie': `${MOCK_COOKIE}=session-${epoch}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }

    if (p === '/portal') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>mock portal</h1>');
      return;
    }

    if (p === '/__mock_expire' && req.method === 'POST') {
      epoch += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, epoch }));
      return;
    }

    if (p === '/user/info') {
      if (!requireAuth(req, res)) return;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          username: MOCK_USER,
          wrdvpnKey: MOCK_GATEWAY_KEY,
          wrdvpnIV: MOCK_GATEWAY_KEY,
        })
      );
      return;
    }

    if (p.startsWith('/http/')) {
      const rest = p.slice('/http/'.length);
      const slash = rest.indexOf('/');
      const encryptedHost = slash >= 0 ? rest.slice(0, slash) : rest;
      const upstreamPath = slash >= 0 ? rest.slice(slash) : '/';
      if (encryptedHost !== ENC) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('unexpected encrypted host');
        return;
      }

      if (upstreamPath === '/' || upstreamPath === '') {
        if (!requireAuth(req, res)) return;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<h1>AI4S mock platform</h1>');
        return;
      }

      if (!requireAuth(req, res)) return;

      if (upstreamPath === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-mock-upstream': 'models' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'DeepSeek-V4.1-Flash', object: 'model' },
              { id: 'GLM-5.3', object: 'model' },
            ],
          })
        );
        return;
      }

      if (upstreamPath === '/v1/chat/completions' && req.method === 'POST') {
        const { model, stream, stream_options, messages, tools } = JSON.parse((await readBody(req)).toString());
        if (req.headers.authorization !== 'Bearer local-test-key' || req.headers['x-api-key']) {
          res.writeHead(401);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (stream !== false || stream_options) return res.end('invalid stream options');
        if (tools?.length && messages.at(-1)?.role === 'user') {
          const tool = { id: 'lookup-1', type: 'function', function: { name: 'lookup', arguments: '{"city":"合肥"}' } };
          res.end(JSON.stringify({ model, choices: [
            { finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [tool] } },
          ] }));
          return;
        }
        const content = messages.at(-1)?.tool_call_id === 'lookup-1' ? messages.at(-1).content : 'ok';
        res.end(JSON.stringify({ model, choices: [{ finish_reason: 'stop', message: { content } }] }));
        return;
      }

      if (upstreamPath === '/v1/echo' && req.method === 'POST') {
        const body = (await readBody(req)).toString('utf8');
        res.writeHead(201, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            method: req.method,
            path: upstreamPath + url.search,
            body,
            headers: {
              'x-test': req.headers['x-test'] || null,
              'content-type': req.headers['content-type'] || null,
              authorization: req.headers.authorization || null,
            },
            hasSessionCookie: valid(req),
          })
        );
        return;
      }

      if (upstreamPath === '/v1/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'x-accel-buffering': 'no',
        });
        res.write('data: chunk-1\n\n');
        await sleep(450);
        res.write('data: chunk-2\n\n');
        await sleep(450);
        res.write('data: chunk-3\n\n');
        res.end();
        return;
      }

      if (upstreamPath === '/v1/gzip' && req.method === 'GET') {
        const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ gzip: true, model: 'DeepSeek-V4.1-Flash' })));
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-encoding': 'gzip',
          'content-length': String(payload.length),
        });
        res.end(payload);
        return;
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('mock 404');
  });

  return { server, stats, getEpoch: () => epoch };
}

function startCli({ gatewayUrl, dataDir, proxyPort, label }) {
  const child = spawn(
    process.execPath,
    [cliPath, 'start', '--target', TARGET, '--port', String(proxyPort)],
    {
      cwd: root,
      env: {
        ...process.env,
        HFUT_AI_GATEWAY: gatewayUrl,
        HFUT_AI_DATA_DIR: dataDir,
        HFUT_AI_LOG: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const logs = [];
  cliLogsList.push(logs);
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  child.on('exit', (code, signal) => {
    logs.push(`\n[cli ${label} exited code=${code} signal=${signal}]\n`);
  });
  return { child, logs };
}

async function getStatus(port) {
  const res = await fetch(`http://127.0.0.1:${port}/__hfut/status`, { cache: 'no-store' });
  assert.equal(res.status, 200);
  return res.json();
}

async function stopCli(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
}

async function connectFresh(portFile) {
  let lastError = null;
  for (let i = 0; i < 100; i += 1) {
    try {
      const raw = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
      if (!raw) throw new Error('empty DevTools port');
      const candidate = await chromium.connectOverCDP(`http://127.0.0.1:${raw}`, { timeout: 1500 });
      if (candidate.contexts().length) return { browser: candidate, port: raw };
      await candidate.close().catch(() => {});
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw lastError || new Error('无法连接工具专用 Chrome');
}

async function portAlive(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function rawGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: pathname, headers },
      (res) => {
        const chunks = [];
        const times = [];
        res.on('data', (chunk) => {
          chunks.push(chunk);
          times.push({ at: Date.now(), text: chunk.toString('utf8') });
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), times }));
      }
    );
    req.on('error', reject);
  });
}

async function main() {
  const mock = createMockGateway();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${mock.server.address().port}`;
  const proxyPort = await getFreePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-e2e-'));
  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  let cli = startCli({ gatewayUrl, dataDir, proxyPort, label: 'first' });
  let cli2 = null;
  let cli3 = null;
  let browser = null;
  let connected = false;

  try {
    console.log(`[1] 以正常可见登录窗口模式启动 CLI，模拟网关 ${gatewayUrl}，代理端口 ${proxyPort}`);
    const status0 = await waitFor(() => getStatus(proxyPort), { label: '本地代理就绪' });
    assert.equal(status0.loggedIn, false);
    assert.equal(status0.ok, true);
    assert.equal(Number.isInteger(status0.pid), true);
    assert.equal(status0.version, PKG_VERSION);

    const wrongOrigin = await fetch(`${proxyBase}/__hfut/status`, {
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await wrongOrigin.json()).error.type, 'webvpn_forbidden_origin');
    const ownOrigin = await fetch(`${proxyBase}/__hfut/status`, {
      headers: { origin: proxyBase },
    });
    assert.equal(ownOrigin.status, 200);
    assert.equal(ownOrigin.headers.get('access-control-allow-origin'), proxyBase);
    console.log('[1b] 仅允许同源本机页面访问，其他 Origin 返回 403 ✓');

    // 未登录时只应弹出可见登录窗口，而不是在后台常驻可见窗口。
    await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.browserMode === 'window' && status.loginWindow && status.windowVisible;
      },
      { timeout: 20000, label: '弹出可见登录窗口' }
    );
    const portFile = path.join(dataDir, 'chrome-profile', 'DevToolsActivePort');
    let devPort = null;
    let fresh = await connectFresh(portFile);
    browser = fresh.browser;
    connected = true;
    devPort = fresh.port;
    const visiblePort = fresh.port;
    let context = browser.contexts()[0];

    const uiPage = await waitFor(
      () => context.pages().find((page) => page.url().endsWith('/login')),
      { timeout: 15000, label: '登录页窗口' }
    );
    assert.equal(mock.stats.loginHits >= 1, true);
    console.log('[2] 新 profile 已弹出真实可见的模拟登录窗口 ✓');

    const beforeLogin = await fetch(`${proxyBase}/v1/models`);
    assert.equal(beforeLogin.status, 401);
    const beforeLoginBody = await beforeLogin.json();
    assert.equal(beforeLoginBody.error.type, 'webvpn_auth_required');
    console.log('[3] 未登录时代理返回清楚的 401 ✓');

    // 模拟用户正常填表登录（仅针对本地模拟网关的测试账号）。
    await uiPage.fill('input[name="username"]', MOCK_USER);
    await uiPage.fill('input[name="password"]', MOCK_PASS);
    const loginAt = Date.now();
    await uiPage.click('button[type="submit"]');
    const loggedInStatus = await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.loggedIn && status.browserMode === 'headless' && !status.loginWindow && !status.windowVisible
          ? status
          : null;
      },
      { timeout: 20000, label: '登录成功后切到后台无窗口模式' }
    );
    assert.equal(loggedInStatus.browserMode, 'headless');
    assert.equal(loggedInStatus.windowVisible, false);
    assert.equal(browser.isConnected(), false, '旧可见窗口浏览器应已关闭');
    await waitFor(async () => !(await portAlive(visiblePort)), {
      timeout: 10000,
      label: '旧可见窗口 CDP 端口关闭',
    });
    console.log(`[4] 登录后 ${Date.now() - loginAt}ms 自动关闭可见窗口，切到后台无窗口模式 ✓`);
    fresh = await connectFresh(portFile);
    browser = fresh.browser;
    devPort = fresh.port;
    context = browser.contexts()[0];

    const modelsRes = await fetch(`${proxyBase}/v1/models`);
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get('x-mock-upstream'), 'models');
    const models = await modelsRes.json();
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes('DeepSeek-V4.1-Flash'));
    assert.ok(ids.includes('GLM-5.3'));
    console.log(`[5] GET /v1/models -> 200，模型：${ids.join(', ')} ✓`);

    const echoBody = JSON.stringify({ hello: 'world', n: 42 });
    const hooks = await plugin.server({}, { port: proxyPort, target: TARGET });
    const result = await hooks.auth.methods[0].authorize({ apiKey: 'local-test-key' });
    assert.equal(result.type, 'success');
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: result.key }));
    const config = {};
    await hooks.config(config);
    const names = Object.keys(config.provider['hfut-ai'].models);
    assert.equal(names.length, 4);
    await Promise.all(names.map(async model => {
      const response = await loader.fetch(proxyBase + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'old' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'test' }] }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).model, model);
    }));
    console.log('[5b] 插件 → 代理 → Chrome → 模拟平台四路并发，逐一核对凭据和模型 ✓');

    const buffered = await loader.fetch(proxyBase + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: names[1], stream: true, stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'test' }] }),
    });
    const events = (await buffered.text()).trim().split('\n\n');
    assert.equal(events.pop(), 'data: [DONE]');
    const choices = events.map(event => JSON.parse(event.slice(6)).choices[0]);
    assert.equal(choices[1].delta.content, 'ok');
    assert.equal(choices.at(-1).finish_reason, 'stop');
    assert.equal((await getStatus(proxyPort)).bufferedChat.completed, 5);
    console.log('[5c] 代理整包接收后转换为标准聊天 SSE ✓');

    const toolChat = async (model, messages) => {
      const response = await loader.fetch(proxyBase + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true,
          tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }),
      });
      assert.equal(response.status, 200);
      const frames = (await response.text()).trim().split('\n\n');
      assert.equal(frames.pop(), 'data: [DONE]');
      return frames.map(frame => JSON.parse(frame.slice(6)).choices[0]);
    };
    await Promise.all(names.map(async model => {
      const messages = [{ role: 'user', content: '查询' }];
      const first = await toolChat(model, messages);
      assert.equal(first.at(-1).finish_reason, 'tool_calls');
      const parts = first.flatMap(c => c.delta.tool_calls ?? []);
      const { id, type, function: fn } = parts[0];
      const args = parts.map(part => part.function.arguments).join('');
      assert.deepEqual(JSON.parse(args), { city: '合肥' });
      assert.equal(fn.name, 'lookup');
      messages.push({ role: 'assistant', content: null, tool_calls: [
        { id, type, function: { name: fn.name, arguments: args } },
      ] }, { role: 'tool', tool_call_id: id, content: '回传-' + model });
      const second = await toolChat(model, messages);
      assert.equal(second.map(c => c.delta.content).join(''), '回传-' + model);
    }));
    console.log('[5d] 四模型模拟两轮工具调用，参数完整且结果不串线 ✓');

    const echoRes = await fetch(`${proxyBase}/v1/echo?foo=bar`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test': 'hello-header',
        authorization: 'Bearer local-test-key',
      },
      body: echoBody,
    });
    assert.equal(echoRes.status, 201);
    const echo = await echoRes.json();
    assert.equal(echo.method, 'POST');
    assert.equal(echo.path, '/v1/echo?foo=bar');
    assert.equal(echo.body, echoBody);
    assert.equal(echo.headers['x-test'], 'hello-header');
    assert.equal(echo.headers['content-type'], 'application/json');
    assert.equal(echo.headers.authorization, 'Bearer local-test-key');
    assert.equal(echo.hasSessionCookie, true);
    console.log('[6] POST 请求体/查询串/自定义头/状态码透传，浏览器自动带会话 ✓');

    const streamStart = Date.now();
    const stream = await rawGet(proxyPort, '/v1/stream');
    const streamEnd = Date.now();
    assert.equal(stream.status, 200);
    assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8');
    const streamText = stream.body.toString('utf8');
    assert.ok(streamText.includes('data: chunk-1'));
    assert.ok(streamText.includes('data: chunk-3'));
    const firstChunk = stream.times.find((entry) => entry.text.includes('chunk-1'));
    const lastChunk = stream.times.find((entry) => entry.text.includes('chunk-3'));
    assert.ok(firstChunk && lastChunk);
    assert.ok(lastChunk.at - firstChunk.at >= 700, '分块应增量到达，而不是整包缓冲');
    assert.ok(streamEnd - streamStart >= 850);
    console.log(
      `[7] SSE 流式转发：首块 ${firstChunk.at - streamStart} ms，末块 ${lastChunk.at - streamStart} ms（增量到达）✓`
    );

    const gzipRes = await rawGet(proxyPort, '/v1/gzip');
    assert.equal(gzipRes.status, 200);
    assert.equal(gzipRes.headers['content-encoding'], undefined);
    const gzipJson = JSON.parse(gzipRes.body.toString('utf8'));
    assert.equal(gzipJson.gzip, true);
    console.log('[8] gzip 上游被浏览器解压后正确返回（不重复编码）✓');

    // 停止代理进程，Chrome 保持运行；重新启动应直接复用会话。
    await stopCli(cli.child);
    await sleep(300);
    fs.rmSync(portFile, { force: true });
    const loginHitsBeforeRestart = mock.stats.loginHits;
    cli2 = startCli({ gatewayUrl, dataDir, proxyPort, label: 'second' });
    const statusRestart = await waitFor(
      async () => {
        const s = await getStatus(proxyPort);
        return s.loggedIn && s.browserMode === 'headless' && !s.windowVisible ? s : null;
      },
      { label: '重启后仍已登录' }
    );
    assert.equal(statusRestart.loggedIn, true);
    assert.equal(statusRestart.browserMode, 'headless');
    assert.equal(mock.stats.loginHits, loginHitsBeforeRestart, '重启不应重新要求登录');
    const modelsAgain = await fetch(`${proxyBase}/v1/models`);
    assert.equal(modelsAgain.status, 200);
    console.log('[9] 停止并重启工具后，后台无窗口会话仍在，无需重新登录 ✓');

    // 让模拟网关的会话失效，下一次请求应返回 401 并弹出登录页。
    const expireRes = await fetch(`${gatewayUrl}/__mock_expire`, { method: 'POST' });
    assert.equal(expireRes.status, 200);
    const expiredRes = await fetch(`${proxyBase}/v1/models`);
    assert.equal(expiredRes.status, 401);
    const expiredBody = await expiredRes.json();
    assert.equal(expiredBody.error.type, 'webvpn_auth_required');
    await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.browserMode === 'window' && status.loginWindow && !status.loggedIn;
      },
      { timeout: 15000, label: '过期后弹出可见登录窗口' }
    );
    await waitFor(async () => (await getStatus(proxyPort)).loggedIn === false, { label: '过期状态' });
    fresh = await connectFresh(portFile);
    browser = fresh.browser;
    devPort = fresh.port;
    let visiblePort2 = fresh.port;
    context = browser.contexts()[0];
    console.log('[10] 会话过期：代理返回 401 并弹出可见登录窗口 ✓');

    // 用户手动关闭登录窗口后，应停止等待并暂停自动弹窗，不能被轮询请求反复拉起。
    const closeCdp = await browser.newBrowserCDPSession();
    await closeCdp.send('Browser.close');
    await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.loginPaused && !status.loginWindow && status.browserMode === 'stopped' ? status : null;
      },
      { timeout: 15000, label: '关闭登录窗口后暂停自动弹窗' }
    );
    await waitFor(async () => !(await portAlive(visiblePort2)), {
      timeout: 10000,
      label: '用户关闭后的登录窗口 CDP 端口关闭',
    });
    const pausedHits = mock.stats.loginHits;
    for (let i = 0; i < 3; i += 1) {
      const pausedRes = await fetch(`${proxyBase}/v1/models`);
      assert.equal(pausedRes.status, 401);
      const pausedBody = await pausedRes.json();
      assert.equal(pausedBody.error.type, 'webvpn_auth_required');
      assert.ok(pausedBody.error.message.includes('已暂停'));
    }
    await sleep(1200);
    const pausedStatus = await getStatus(proxyPort);
    assert.equal(pausedStatus.loginPaused, true);
    assert.equal(pausedStatus.loginWindow, false);
    assert.equal(pausedStatus.browserMode, 'stopped');
    assert.equal(pausedStatus.windowVisible, false);
    assert.equal(mock.stats.loginHits, pausedHits, '暂停后后续请求不应重新拉起登录窗口');
    assert.equal(await portAlive(visiblePort2), false);
    console.log('[10b] 关闭登录窗口后自动弹出暂停，后续 401 请求不会反复拉起窗口 ✓');

    // 只有显式点击登录/切换登录窗口时才清理暂停状态并重新弹出。
    const reopenRes = await fetch(`${proxyBase}/__hfut/open-login`, { method: 'POST' });
    assert.equal(reopenRes.status, 200);
    await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.browserMode === 'window' && status.loginWindow && !status.loginPaused ? status : null;
      },
      { timeout: 20000, label: '显式点击后重新打开登录窗口' }
    );
    fresh = await connectFresh(portFile);
    browser = fresh.browser;
    devPort = fresh.port;
    visiblePort2 = fresh.port;
    context = browser.contexts()[0];
    console.log('[10c] 显式点击登录后重新弹出可见登录窗口 ✓');

    // 在重新出现的登录页上再次正常登录，下一次请求应恢复。
    const loginPage2 = await waitFor(
      () => context.pages().find((page) => page.url().endsWith('/login')),
      { timeout: 15000, label: '第二次登录页' }
    );
    await loginPage2.fill('input[name="username"]', MOCK_USER);
    await loginPage2.fill('input[name="password"]', MOCK_PASS);
    const reloginAt = Date.now();
    await loginPage2.click('button[type="submit"]');
    await waitFor(
      async () => {
        const status = await getStatus(proxyPort);
        return status.loggedIn && status.browserMode === 'headless' && !status.loginWindow && !status.windowVisible;
      },
      { timeout: 20000, label: '重新登录成功后自动切回后台无窗口模式' }
    );
    assert.equal(browser.isConnected(), false, '重新登录时的可见窗口应已关闭');
    await waitFor(async () => !(await portAlive(visiblePort2)), {
      timeout: 10000,
      label: '重新登录后的旧窗口 CDP 端口关闭',
    });
    fresh = await connectFresh(portFile);
    browser = fresh.browser;
    devPort = fresh.port;
    context = browser.contexts()[0];
    const recovered = await fetch(`${proxyBase}/v1/models`);
    assert.equal(recovered.status, 200);
    const recoveredJson = await recovered.json();
    assert.ok(recoveredJson.data.some((m) => m.id === 'DeepSeek-V4.1-Flash'));
    console.log(`[11] 重新登录后 ${Date.now() - reloginAt}ms 自动收起窗口，下一次请求恢复正常 200 ✓`);

    // 只有用户主动点「打开 AI4S 平台」时才保留可见平台窗口。
    const openPlatformRes = await fetch(`${proxyBase}/__hfut/open-platform`, { method: 'POST' });
    assert.equal(openPlatformRes.status, 200);
    assert.equal((await openPlatformRes.json()).loginRequired, false);
    await waitFor(async () => (await getStatus(proxyPort)).browserMode === 'window', {
      timeout: 15000,
      label: '用户主动打开平台窗口',
    });
    fresh = await connectFresh(portFile);
    browser = fresh.browser;
    devPort = fresh.port;
    context = browser.contexts()[0];
    await waitFor(
      () => context.pages().some((page) => page.url().includes(`/http/${ENC}/`)),
      { timeout: 15000, label: '用户主动打开平台页面' }
    );
    console.log('[11b] 只有用户主动点击「打开 AI4S 平台」时才显示可见平台窗口 ✓');

    // 安全与隐私检查：日志不能出现 Cookie、密码或 Cookie 请求头。
    const allLogs = [cli.logs.join(''), cli2.logs.join('')].join('\n');
    diagnosticLogs = allLogs;
    assert.equal(allLogs.includes(MOCK_PASS), false, '日志不应包含密码');
    assert.equal(allLogs.includes('session-'), false, '日志不应包含会话值');
    assert.equal(/cookie\s*:/i.test(allLogs), false, '日志不应包含 Cookie 请求头');
    assert.equal(allLogs.includes(MOCK_COOKIE), false, '日志不应包含会话 Cookie 名');
    assert.ok(cli.logs.join('').includes('GET /v1/models -> 200'));
    console.log('[12] 日志仅含方法/路径/状态码，无 Cookie 或密码 ✓');

    // 验证 stop 能真正关闭本地代理和专用 Chrome，避免测试或日常使用留下后台进程。
    const stopResult = spawnSync(process.execPath, [cliPath, 'stop', '--port', String(proxyPort)], {
      cwd: root,
      env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(stopResult.status, 0, stopResult.stderr || stopResult.stdout);
    assert.ok(stopResult.stdout.includes('已停止本地代理'));
    let proxyClosed = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        await fetch(`${proxyBase}/__hfut/status`, { signal: AbortSignal.timeout(500) });
      } catch {
        proxyClosed = true;
        break;
      }
      await sleep(200);
    }
    assert.equal(proxyClosed, true, 'stop 后本地代理应已停止');
    let cdpClosed = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        await fetch(`http://127.0.0.1:${devPort}/json/version`, { signal: AbortSignal.timeout(500) });
      } catch {
        cdpClosed = true;
        break;
      }
      await sleep(200);
    }
    assert.equal(cdpClosed, true, 'stop 后专用 Chrome 应已关闭');
    console.log('[13] stop 关闭专用 Chrome，不残留后台进程 ✓');

    // 完整退出后再次启动（同一 profile）：会话应随浏览器会话恢复，继续无窗口运行。
    const hitsBeforeColdRestart = mock.stats.loginHits;
    cli3 = startCli({ gatewayUrl, dataDir, proxyPort, label: 'third' });
    const statusCold = await waitFor(
      async () => {
        const s = await getStatus(proxyPort).catch(() => null);
        return s && s.loggedIn && s.browserMode === 'headless' && !s.windowVisible ? s : null;
      },
      { timeout: 20000, label: '完整停止后重启复用后台会话' }
    );
    assert.equal(statusCold.browserMode, 'headless');
    assert.equal(statusCold.windowVisible, false);
    assert.equal(mock.stats.loginHits, hitsBeforeColdRestart, '会话仍在时重启不应重新登录');
    const modelsCold = await fetch(`${proxyBase}/v1/models`);
    assert.equal(modelsCold.status, 200);
    console.log('[14] stop 后重新启动：无需登录，直接以后台无窗口模式复用会话 ✓');

    // 独立运行模式：状态文件自动发现 + 后台守护启动 + 独立 CLI 命令。
    const stopBeforeDaemon = spawnSync(process.execPath, [cliPath, 'stop'], {
      cwd: root,
      env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(stopBeforeDaemon.status, 0, stopBeforeDaemon.stderr || stopBeforeDaemon.stdout);
    const daemonStart = spawnSync(
      process.execPath,
      [cliPath, 'start', '--daemon', '--target', TARGET, '--port', String(proxyPort)],
      {
        cwd: root,
        env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
        encoding: 'utf8',
        timeout: 40000,
      }
    );
    assert.equal(daemonStart.status, 0, daemonStart.stderr || daemonStart.stdout);
    assert.ok(daemonStart.stdout.includes('后台代理已启动'), daemonStart.stdout);
    const discovered = await waitFor(
      () => {
        const result = spawnSync(process.execPath, [cliPath, 'status', '--json'], {
          cwd: root,
          env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
          encoding: 'utf8',
          timeout: 15000,
        });
        if (result.status !== 0) return null;
        const parsed = JSON.parse(result.stdout);
        return parsed.loggedIn ? parsed : null;
      },
      { timeout: 15000, label: '独立模式状态自动发现（含登录态）' }
    );
    assert.equal(discovered.port, proxyPort);
    assert.equal(discovered.launcher, 'standalone');
    const modelsStandalone = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cliPath, 'models', '--api-key', 'local-test-key'], {
        cwd: root,
        env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      const timer = setTimeout(() => { child.kill(); resolve({ status: null, stdout, stderr }); }, 15000);
      child.on('exit', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
    assert.equal(modelsStandalone.status, 0, modelsStandalone.stderr || modelsStandalone.stdout);
    assert.ok(modelsStandalone.stdout.includes('DeepSeek-V4.1-Flash'), modelsStandalone.stdout);
    const stopDaemon = spawnSync(process.execPath, [cliPath, 'stop'], {
      cwd: root,
      env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(stopDaemon.status, 0, stopDaemon.stderr || stopDaemon.stdout);
    assert.ok(stopDaemon.stdout.includes('已停止本地代理'), stopDaemon.stdout);
    console.log('[15] 独立模式：--daemon、状态自动发现、status/models/stop 全部可用 ✓');

    console.log('\n全部模拟端到端检查通过。');
  } finally {
    if (cli?.child && cli.child.exitCode === null) await stopCli(cli.child);
    if (cli2?.child && cli2.child.exitCode === null) await stopCli(cli2.child);
    if (cli3?.child && cli3.child.exitCode === null) await stopCli(cli3.child);
    if (browser && connected) {
      try {
        const cdp = await browser.newBrowserCDPSession();
        await cdp.send('Browser.close');
      } catch {}
      try {
        await browser.close();
      } catch {}
      await sleep(500);
    }
    try {
      spawnSync('/usr/bin/pkill', ['-f', dataDir]);
    } catch {}
    try {
      await new Promise((resolve) => mock.server.close(resolve));
    } catch {}
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n端到端验证失败：' + (error?.stack || error));
    console.error('\n--- CLI 日志 ---\n' + cliLogsList.map((logs) => logs.join('')).join('\n---\n'));
    process.exit(1);
  });
