// 加固回归：针对长周期运行、并发抖动、异常响应与安全边界的故障注入测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLocalProxy } from '../src/proxy.mjs';
import { WebVpnSession } from '../src/session.mjs';
import { loadConfig, writeConfigFile } from '../src/config.mjs';
import { clearState, discoverService, readState, writeState } from '../src/state.mjs';
import { joinTargetUrl, toWebvpnUrl } from '../src/wengine.mjs';

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseSession(overrides = {}) {
  return {
    gateway: 'https://webvpn.example',
    authState: { ok: true, username: 'tester' },
    autoLoginPaused: false,
    loginTask: null,
    switching: false,
    browser: { isConnected: () => true },
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: this.authState.ok }; },
    toWebvpnUrl(url) { return url; },
    async streamFetch({ onHead, onChunk, onEnd }) {
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from('{"ok":true}'));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() { this.authState = { ok: false }; },
    noteAuthSuccess() { this.authState = { ok: true }; },
    ...overrides,
  };
}

async function withProxy(session, options = {}, fn) {
  const port = await freePort();
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    logRequests: false,
    log: () => {},
    ...options,
  });
  await proxy.listen();
  try {
    return await fn({ port, proxy, base: `http://127.0.0.1:${port}` });
  } finally {
    await proxy.close();
  }
}

test('加固：浏览器断连导致暂停后，watchdog 应静默重建后台会话并解除暂停，不弹窗', async () => {
  let watcherCalls = 0;
  let noteCalls = 0;
  let ensureCalls = 0;
  const session = baseSession({
    authState: { ok: false },
    autoLoginPaused: true,
    browser: null,
    async ensureBrowser() { ensureCalls += 1; },
    async checkAuth() { return { ok: true, username: 'restored' }; },
    noteAuthSuccess() {
      noteCalls += 1;
      this.autoLoginPaused = false;
      this.authState = { ok: true, username: 'restored' };
    },
    startLoginWatcher() {
      watcherCalls += 1;
      return { ok: true };
    },
  });
  await withProxy(session, { watchdogMs: 20, pauseProbeMs: 20 }, async () => {
    const deadline = Date.now() + 2000;
    while (noteCalls === 0 && Date.now() < deadline) await sleep(20);
    assert.ok(noteCalls >= 1, '浏览器已消失但仍应静默探测并恢复登录态');
    assert.equal(session.autoLoginPaused, false);
    assert.equal(watcherCalls, 0, '恢复过程不得弹出登录窗口');
    assert.ok(ensureCalls >= 1, '应重建后台浏览器以读取 profile 中的会话 Cookie');
  });
});

test('加固：并发 24 请求中途取消，不越过并发上限、不泄漏并发槽', async () => {
  let peak = 0;
  let inflight = 0;
  const session = baseSession({
    async streamFetch({ signal, onHead, onChunk }) {
      inflight += 1;
      peak = Math.max(peak, inflight);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 120);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
        });
        onHead({ status: 200, headers: { 'content-type': 'application/json' } });
        onChunk(Buffer.from('{"ok":true}'));
        return { kind: 'ok', status: 200 };
      } finally {
        inflight -= 1;
      }
    },
  });
  await withProxy(session, { maxConcurrency: 3 }, async ({ base, proxy }) => {
    const controllers = Array.from({ length: 24 }, () => new AbortController());
    const pending = controllers.map((controller, index) =>
      fetch(base + '/v1/models', { signal: controller.signal })
        .then((res) => ({ status: res.status, index }))
        .catch((error) => ({ status: error.name === 'AbortError' ? 'aborted' : 'error', index }))
    );
    await sleep(20);
    for (let i = 0; i < 12; i += 1) controllers[i].abort();
    const results = await Promise.all(pending);
    assert.equal(results.filter((r) => r.status === 200).length, 12);
    assert.equal(results.filter((r) => r.status === 'aborted').length, 12);
    assert.ok(peak <= 3, `并发峰值 ${peak} 不应超过 3`);
    assert.equal(proxy.server.listening, true);
    const final = await fetch(base + '/__hfut/status').then((r) => r.json());
    assert.equal(final.concurrency.active, 0, '所有并发槽应已释放');
    assert.equal(final.concurrency.queued, 0, '队列应已清空');
  });
});

test('加固：超大请求体返回 413 后连接仍可复用，不泄漏并发槽', async () => {
  await withProxy(baseSession(), { maxRequestBytes: 256, maxConcurrency: 1 }, async ({ base, proxy }) => {
    const agent = new http.Agent({ keepAlive: true });
    try {
      const oversized = await new Promise((resolve, reject) => {
        const req = http.request(`${base}/v1/chat/completions`, {
          method: 'POST', agent,
          headers: { 'content-type': 'application/json', 'content-length': '2048' },
        }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end('x'.repeat(2048));
      });
      assert.equal(oversized, 413);
      const next = await new Promise((resolve, reject) => {
        const req = http.request(`${base}/v1/models`, { agent }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(next, 200, '413 后同一 keep-alive 连接应继续可用');
      const status = await fetch(base + '/__hfut/status').then((r) => r.json());
      assert.equal(status.concurrency.active, 0);
      assert.equal(status.concurrency.queued, 0);
    } finally {
      agent.destroy();
      assert.equal(proxy.server.listening, true);
    }
  });
});

test('加固：上游响应头非法字符时返回 502 且不崩溃、不泄漏并发槽', async () => {
  const session = baseSession({
    async streamFetch({ onHead, onChunk }) {
      try {
        await onHead({ status: 200, headers: { 'x-broken': 'line1\r\nline2' } });
      } catch {
        return { kind: 'network-error', message: '响应头格式错误' };
      }
      await onChunk(Buffer.from('{"ok":true}'));
      return { kind: 'ok', status: 200 };
    },
  });
  await withProxy(session, { maxConcurrency: 1 }, async ({ base, proxy }) => {
    const res = await fetch(base + '/v1/models');
    assert.equal(res.status, 502);
    await res.arrayBuffer();
    const status = await fetch(base + '/__hfut/status').then((r) => r.json());
    assert.equal(status.concurrency.active, 0);
    assert.equal(proxy.server.listening, true);
  });
});

test('加固：客户端中途断开不产生未处理异常，并发槽及时回收', async () => {
  const session = baseSession({
    async streamFetch({ onHead, onChunk, signal }) {
      onHead({ status: 200, headers: { 'content-type': 'text/event-stream' } });
      await onChunk(Buffer.from('data: {"ok":true}\n\n'));
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { kind: 'aborted' };
    },
  });
  await withProxy(session, { maxConcurrency: 1 }, async ({ base }) => {
    const controller = new AbortController();
    const res = await fetch(base + '/v1/chat/completions', { signal: controller.signal });
    assert.equal(res.status, 200);
    await res.body.getReader().read();
    controller.abort();
    await sleep(80);
    const status = await fetch(base + '/__hfut/status').then((r) => r.json());
    assert.equal(status.concurrency.active, 0);
  });
});

test('加固：Host / Origin / 路径越权请求一律拒绝', async () => {
  await withProxy(baseSession(), {}, async ({ port, base }) => {
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/models', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);
    for (const origin of [
      `http://127.0.0.1:${port + 1}`,
      'http://127.0.0.1',
      `http://127.0.0.1.evil.example:${port}`,
      `https://127.0.0.1:${port}`,
      `http://[::1]:${port}`,
    ]) {
      const res = await fetch(base + '/v1/models', { headers: { origin } });
      assert.equal(res.status, 403, `应拒绝 Origin ${origin}`);
      await res.arrayBuffer();
    }
    const good = await fetch(base + '/v1/models', { headers: { origin: base } });
    assert.equal(good.status, 200);
    await good.arrayBuffer();
    const weirdStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '//evil.example/v1/models' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(weirdStatus, 400);
  });
});

test('加固：登录等待期内并发洪流只触发一次登录，恢复后全部自动续传', async () => {
  const logs = [];
  let watcherCalls = 0;
  const session = baseSession({
    authState: { ok: false },
    async startLoginWatcher() {
      watcherCalls += 1;
      return { ok: true };
    },
  });
  await withProxy(
    session,
    { loginHoldMs: 3000, authLogIntervalMs: 60000, maxConcurrency: 8, logRequests: true, log: (line) => logs.push(line) },
    async ({ base }) => {
      const pending = Array.from({ length: 12 }, () =>
        fetch(base + '/v1/models').then(async (res) => ({ status: res.status, body: await res.json() }))
      );
      await sleep(120);
      session.noteAuthSuccess();
      const results = await Promise.all(pending);
      assert.equal(results.filter((r) => r.status === 200).length, 12, '登录恢复后请求应全部继续');
      assert.equal(watcherCalls, 1, '同一登录窗口内不应重复触发登录流程');
      assert.doesNotMatch(logs.join('\n'), /-> 401/, '挂起等待期不应刷出 401 日志');
    }
  );
});

test('加固：恢复页面时优先保留登录/平台标签，而不是随机关闭正在认证的页面', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-ui-'));
  try {
    const session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    const closed = [];
    const makePage = (url) => ({
      url: () => url,
      isClosed: () => false,
      close: () => { closed.push(url); return Promise.resolve(); },
    });
    const engine = makePage('https://webvpn.example/user/info#hfut-webvpn-engine');
    const blank = makePage('about:blank');
    const info = makePage('https://webvpn.example/user/info');
    const login = makePage('https://webvpn.example/login');
    session.context = { pages: () => [engine, blank, info, login] };
    session._recoverPages();
    assert.equal(session.uiPage, login, '应优先保留正在登录的页面');
    assert.deepEqual(closed, ['about:blank', 'https://webvpn.example/user/info']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：引擎页被网关重定向到 /login#hfut-webvpn-engine 后仍识别为引擎页，不误关登录标签', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-engine-'));
  try {
    const session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    const closed = [];
    const makePage = (url) => ({
      url: () => url,
      isClosed: () => false,
      close: () => { closed.push(url); return Promise.resolve(); },
    });
    const engine = makePage('https://webvpn.example/login#hfut-webvpn-engine');
    const ui = makePage('https://webvpn.example/login');
    const blank = makePage('about:blank');
    session.context = { pages: () => [engine, ui, blank] };
    session._recoverPages();
    assert.equal(session.enginePage, engine, '重定向后的引擎页仍应保留引擎身份');
    assert.equal(session.uiPage, ui, '真正的登录标签不应被关闭');
    assert.deepEqual(closed, ['about:blank']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：CDP 连接之后才恢复出来的旧标签也会被延迟收敛', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-prune-'));
  let session = null;
  try {
    session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    const closed = [];
    const makePage = (url) => ({
      url: () => url,
      isClosed: () => false,
      close: () => { closed.push(url); return Promise.resolve(); },
    });
    const engine = makePage('https://webvpn.example/user/info#hfut-webvpn-engine');
    const ui = makePage('https://webvpn.example/login');
    const pages = [engine, ui];
    const browser = { isConnected: () => true, contexts: () => [{ pages: () => pages }], on: () => {} };
    session._attachBrowser(browser);
    assert.equal(session.uiPage, ui);
    pages.push(makePage('about:blank'), makePage('about:blank'));
    await sleep(2300);
    assert.deepEqual(closed, ['about:blank', 'about:blank'], '延迟恢复的旧标签也应被收敛');
  } finally {
    session?._resetBrowserState();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：手动登录等待超时不受 loginHoldMs 配置缩短', () => {
  const code = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'hfut-ai.mjs'), 'utf8');
  const section = code.slice(code.indexOf('async function cmdLogin'), code.indexOf('async function cmdModels'));
  assert.doesNotMatch(section, /timeoutMs\s*=\s*config\.loginHoldMs/);
  assert.match(section, /15 \* 60 \* 1000/);
});

test('加固：getUiPage 应跳过已关闭的页面', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-closed-'));
  try {
    const session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    let created = 0;
    const deadPage = { url: () => 'https://webvpn.example/login', isClosed: () => true };
    const alivePage = { url: () => 'about:blank', isClosed: () => false };
    session.browser = { isConnected: () => true };
    session.context = {
      pages: () => [deadPage, alivePage],
      newPage: async () => { created += 1; return alivePage; },
    };
    const ui = await session.getUiPage({ create: true });
    assert.equal(ui, alivePage, '不应返回已关闭页面');
    assert.equal(created, 0, '已有可用页面时不应新建标签');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：浏览器已断连时 _closeBrowserRaw 仍应清空认证与登录态', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-reset-'));
  try {
    const session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    session.browser = { isConnected: () => false };
    session.loginFlowActive = true;
    session.gatewayKey = Buffer.alloc(16, 1);
    session.gatewayIv = Buffer.alloc(16, 2);
    session.authState = { ok: true, username: 'stale' };
    const closed = await session._closeBrowserRaw();
    assert.equal(closed, false);
    assert.equal(session.loginFlowActive, false);
    assert.equal(session.gatewayKey, null);
    assert.equal(session.gatewayIv, null);
    assert.equal(session.authState.ok, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：配置与状态文件异常输入不会导致崩溃或误连旧实例', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-cfg-'));
  try {
    assert.throws(() => writeConfigFile({ port: '99999' }, { dataDir: tempDir }), /1-65535/);
    assert.throws(() => writeConfigFile({ maxConcurrency: 0 }, { dataDir: tempDir }), /1-16/);
    assert.throws(() => writeConfigFile({ loginHoldMs: -1 }, { dataDir: tempDir }), /0-3600000/);
    assert.throws(() => writeConfigFile({ apiKey: 'Bearer sk-abcdef123' }, { dataDir: tempDir }), /不要加 Bearer/);
    assert.throws(() => writeConfigFile({ unknownKey: 1 }, { dataDir: tempDir }), /未知配置项/);
    fs.writeFileSync(path.join(tempDir, 'config.json'), '{broken json', 'utf8');
    const cfg = loadConfig({ dataDir: tempDir, env: {} });
    assert.equal(cfg.port, 8787);
    assert.equal(cfg.watchdogMs, 30000);

    writeState({ pid: 1, port: 8787, target: 'http://172.31.243.207/', version: '0.4.2' }, tempDir);
    assert.equal(readState(tempDir), null, '非法 PID 应被忽略');
    writeState({ pid: process.pid, port: 8787, target: 'http://172.31.243.207/', version: '0.4.1' }, tempDir);
    assert.equal(readState(tempDir).version, '0.4.1');
    clearState(tempDir, process.pid);
    assert.equal(readState(tempDir), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('加固：URL 拼接拒绝协议相对路径、控制字符与越权主机', () => {
  assert.throws(() => joinTargetUrl('http://172.31.243.207', '/\\evil.com'), /以 \/ 开头|拒绝代理/);
  assert.throws(() => joinTargetUrl('http://172.31.243.207', '//evil.com/v1'), /以 \/ 开头/);
  assert.equal(joinTargetUrl('http://172.31.243.207', '/v1/models?a=1').includes('evil'), false);
  assert.throws(() => toWebvpnUrl('ftp://172.31.243.207'), /只支持 http/);
});
