import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLocalProxy } from '../src/proxy.mjs';

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function rawRequest({ port, path, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('本地代理：只接受本机同源页面，并支持打开平台与打开登录窗口', async () => {
  const port = await freePort();
  const state = {
    authOk: true,
    showPlatformCalls: 0,
    loginWatcherCalls: 0,
    healthChecks: 0,
  };
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: false },
    loginTask: null,
    async startLoginWatcher() {
      state.loginWatcherCalls += 1;
      return { ok: true };
    },
    async getUiPage() {
      return { bringToFront: async () => {} };
    },
    async checkAuth() {
      state.healthChecks += 1;
      const ok = state.authOk;
      return { ok, status: ok ? 200 : 302, username: null, checkedAt: Date.now() };
    },
    async showPlatform() {
      state.showPlatformCalls += 1;
    },
    async streamFetch() {
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() {},
    noteAuthSuccess() {},
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207',
    port,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const denied = await fetch(`http://127.0.0.1:${port}/__hfut/status`, {
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.type, 'webvpn_forbidden_origin');

    const allowed = await fetch(`http://127.0.0.1:${port}/__hfut/status`, {
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`);
    const status = await allowed.json();
    assert.equal(status.ok, true);
    assert.equal(Number.isInteger(status.pid), true);

    const badHost = await rawRequest({ port, path: '/__hfut/status', headers: { host: 'evil.example' } });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body.toString()).error.type, 'webvpn_forbidden_host');

    const opened = await fetch(`http://127.0.0.1:${port}/__hfut/open-platform`, { method: 'POST' });
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).loginRequired, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.showPlatformCalls, 1);

    state.authOk = false;
    const needsLogin = await fetch(`http://127.0.0.1:${port}/__hfut/open-platform`, { method: 'POST' });
    assert.equal(needsLogin.status, 200);
    assert.equal((await needsLogin.json()).loginRequired, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.loginWatcherCalls, 1);

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/__hfut/open-platform`);
    assert.equal(wrongMethod.status, 405);
  } finally {
    await proxy.close();
  }
});

test('本地代理：并发上限排队，不越过 maxConcurrency', async () => {
  const port = await freePort();
  const state = { active: 0, peak: 0 };
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: true },
    loginTask: null,
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: true }; },
    toWebvpnUrl(url) { return url; },
    async streamFetch({ onHead, onChunk, onEnd }) {
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      await new Promise((resolve) => setTimeout(resolve, 120));
      state.active -= 1;
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from('{"ok":true}'));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() {},
    noteAuthSuccess() {},
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    maxConcurrency: 1,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const results = await Promise.all(
      [1, 2, 3].map(() => fetch(`http://127.0.0.1:${port}/v1/models`).then((res) => res.status))
    );
    assert.deepEqual(results, [200, 200, 200]);
    assert.equal(state.peak, 1);
    const status = await (await fetch(`http://127.0.0.1:${port}/__hfut/status`)).json();
    assert.equal(status.concurrency.max, 1);
    assert.equal(status.concurrency.active, 0);
    assert.equal(status.concurrency.queued, 0);
  } finally {
    await proxy.close();
  }
});

test('本地代理：loginHoldMs 挂起等待登录完成后继续，超时返回 401', async () => {
  const port = await freePort();
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: false },
    autoLoginPaused: false,
    loginTask: null,
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: session.authState.ok }; },
    toWebvpnUrl(url) { return url; },
    async streamFetch({ onHead, onChunk, onEnd }) {
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from('{"ok":true}'));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() {},
    noteAuthSuccess() {},
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    loginHoldMs: 1500,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const pending = fetch(`http://127.0.0.1:${port}/v1/models`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    session.authState.ok = true;
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    session.authState.ok = false;
    const expired = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).error.type, 'webvpn_auth_required');
  } finally {
    await proxy.close();
  }
});

test('本地代理：并发排队出队时 concurrency 计数准确，超大请求体返回 413', async () => {
  const port = await freePort();
  let releaseFirst;
  let releaseSecond;
  let calls = 0;
  let seenHeaders = null;
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: true },
    loginTask: null,
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: true }; },
    toWebvpnUrl(url) { return url; },
    async streamFetch({ headers, onHead, onChunk, onEnd }) {
      calls += 1;
      seenHeaders = headers;
      if (calls === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      if (calls === 2) await new Promise((resolve) => { releaseSecond = resolve; });
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from('{"ok":true}'));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() {},
    noteAuthSuccess() {},
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    maxConcurrency: 1,
    maxRequestBytes: 64,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const req1 = fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { 'x-hfut-session-id': 'sess-abc' },
    });
    const req2 = fetch(`http://127.0.0.1:${port}/v1/models`);
    while (!releaseFirst) await new Promise((resolve) => setTimeout(resolve, 10));
    const statusBefore = await (await fetch(`http://127.0.0.1:${port}/__hfut/status`)).json();
    assert.equal(statusBefore.concurrency.active, 1);
    assert.equal(statusBefore.concurrency.queued, 1);

    releaseFirst();
    await req1;
    while (!releaseSecond) await new Promise((resolve) => setTimeout(resolve, 10));
    const statusMid = await (await fetch(`http://127.0.0.1:${port}/__hfut/status`)).json();
    assert.equal(statusMid.concurrency.active, 1, '队列出队后 active 应保持为 1');
    assert.equal(statusMid.concurrency.queued, 0, '队列出队后 queued 应降为 0');
    assert.equal(seenHeaders['x-hfut-session-id'], undefined, '内部会话头不能透传给上游');

    releaseSecond();
    await req2;

    const tooLarge = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(128),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).error.type, 'request_too_large');
  } finally {
    await proxy.close();
  }
});

test('本地代理：会话中途过期时 loginHoldMs 挂起等待并在登录后自动重放', async () => {
  const port = await freePort();
  let fetchCount = 0;
  let tokenVersion = 1;
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: true },
    autoLoginPaused: false,
    loginTask: null,
    async startLoginWatcher() {
      setTimeout(() => {
        tokenVersion = 2;
        session.authState.ok = true;
      }, 250);
      return { ok: true };
    },
    async checkAuth() { return { ok: session.authState.ok }; },
    toWebvpnUrl(url) { return `${url}?v=${tokenVersion}`; },
    async streamFetch({ url, onHead, onChunk, onEnd }) {
      fetchCount += 1;
      if (fetchCount === 1) return { kind: 'login' };
      onHead({ status: 200, headers: { 'content-type': 'application/json' } });
      onChunk(Buffer.from(JSON.stringify({ ok: true, url })));
      onEnd?.();
      return { kind: 'ok', status: 200 };
    },
    markAuthRequired() { session.authState.ok = false; },
    noteAuthSuccess() { session.authState.ok = true; },
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    loginHoldMs: 1500,
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.match(body.url, /\?v=2$/, '登录后应重新生成 Wengine URL');
    assert.equal(fetchCount, 2);
  } finally {
    await proxy.close();
  }
});
