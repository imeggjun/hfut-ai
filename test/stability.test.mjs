import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLocalProxy } from '../src/proxy.mjs';
import { WebVpnSession } from '../src/session.mjs';
import { VERSION } from '../src/version.mjs';

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function baseSession(overrides = {}) {
  return {
    gateway: 'https://webvpn.example',
    authState: { ok: false },
    autoLoginPaused: false,
    loginTask: null,
    switching: false,
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: this.authState.ok }; },
    toWebvpnUrl(url) { return url; },
    async streamFetch({ onHead, onChunk, onEnd }) {
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from('{"ok":true}'));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() {},
    noteAuthSuccess() { this.authState.ok = true; },
    ...overrides,
  };
}

test('稳定性：登录流程失败后进入冷却，避免并发请求反复弹窗；手动切换不受冷却限制', async () => {
  const port = await freePort();
  let watcherCalls = 0;
  const session = baseSession({
    async startLoginWatcher() {
      watcherCalls += 1;
      throw new Error('等待登录超时，请重新运行 hfut-ai start。');
    },
  });
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    loginCooldownMs: 5000,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const first = await fetch(`http://127.0.0.1:${port}/v1/models`);
    const second = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(first.status, 401);
    assert.equal(second.status, 401);
    assert.equal((await first.json()).error.type, 'webvpn_auth_required');
    assert.equal(watcherCalls, 1, '冷却期内不应再次自动触发登录流程');

    const manual = await fetch(`http://127.0.0.1:${port}/__hfut/open-login`, { method: 'POST' });
    assert.equal(manual.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(watcherCalls, 2, '手动切换登录窗口应绕过冷却');
  } finally {
    await proxy.close();
  }
});

test('稳定性：登录失效期间合并 401 日志，保留首条与抑制计数', async () => {
  const port = await freePort();
  const logs = [];
  const session = baseSession({
    async startLoginWatcher() { return { ok: true }; },
  });
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    authLogIntervalMs: 60000,
    logRequests: true,
    log: (line) => logs.push(line),
  });
  await proxy.listen();
  try {
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`);
      assert.equal(res.status, 401);
      await res.arrayBuffer();
    }
  } finally {
    await proxy.close();
  }
  const authLogs = logs.filter((line) => line.includes('-> 401 ('));
  assert.equal(authLogs.length, 1, '时间窗内只应输出一条 401 日志');
  assert.match(logs.join('\n'), /共抑制 5 条 401 日志/, '关闭时应汇总被抑制的日志数量');
  assert.doesNotMatch(logs.join('\n'), /(Bearer|Cookie|api[_-]?key)/i);
});

test('稳定性：暂停自动弹窗后低频探测到已登录时自动恢复，绝不主动弹窗', async () => {
  const port = await freePort();
  let watcherCalls = 0;
  let noteCalls = 0;
  const session = baseSession({
    autoLoginPaused: true,
    browser: { isConnected: () => true },
    checkAuth: async () => ({ ok: true, username: 'restored' }),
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
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    watchdogMs: 20,
    pauseProbeMs: 20,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const deadline = Date.now() + 2000;
    while (noteCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(noteCalls >= 1, '应自动探测到已登录并解除暂停');
    assert.equal(session.autoLoginPaused, false);
    assert.equal(watcherCalls, 0, '不得主动弹出登录窗口');
  } finally {
    await proxy.close();
  }
});

test('稳定性：恢复页面时收敛多余标签，避免 renderer 长期堆积', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-pages-'));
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
    const ui = makePage('https://webvpn.example/login');
    const blank1 = makePage('about:blank');
    const blank2 = makePage('about:blank');
    session.context = { pages: () => [engine, ui, blank1, blank2] };

    session._recoverPages();
    assert.equal(session.enginePage, engine);
    assert.equal(session.uiPage, ui);
    assert.deepEqual(closed, ['about:blank', 'about:blank'], '多余空白标签应被收敛');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('稳定性：延后后台切换时同步认证状态，消除恢复瞬间 401 竞态', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-auth-'));
  try {
    const session = new WebVpnSession({
      dataDir: tempDir,
      headless: true,
      gateway: 'https://webvpn.example',
      log: () => {},
    });
    session.browser = { isConnected: () => true };
    session.checkAuth = async () => ({ ok: true, username: 'tester', checkedAt: Date.now() });
    const state = await session.waitUntilLoggedIn({ deferSuccess: true });
    assert.equal(state.ok, true);
    assert.equal(session.authState.ok, true, 'deferSuccess 也应立即同步 authState，避免 loginHoldMs 误判');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('去重：CLI / 代理 / Magpie 入口共享单一版本来源，且保留 SSO 会话恢复参数', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(VERSION, pkg.version);
  for (const file of ['src/proxy.mjs', 'src/daemon.mjs', 'bin/hfut-ai.mjs']) {
    const code = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(code, /version\.mjs/, `${file} 应复用统一版本来源`);
    assert.doesNotMatch(code, /readFileSync\(new URL\('\.\.\/package\.json'/, `${file} 不应重复读取 package.json`);
  }
  const sessionCode = fs.readFileSync(path.join(root, 'src/session.mjs'), 'utf8');
  assert.match(sessionCode, /--restore-last-session/, '需保留该参数以在 headless/visible 切换后恢复 session cookie');
});
