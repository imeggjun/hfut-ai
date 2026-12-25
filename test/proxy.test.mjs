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
