import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLocalProxy } from '../src/proxy.mjs';
import { clearState, discoverService, isPidAlive, readState, statePath, writeState } from '../src/state.mjs';

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('状态文件：读写、PID 校验与清理', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-state-'));
  try {
    assert.equal(readState(dataDir), null);
    const state = writeState(
      { pid: process.pid, port: 18888, target: 'http://172.31.243.207/', version: '0.4.0', launcher: 'magpie' },
      dataDir
    );
    assert.equal(state.launcher, 'magpie');
    assert.deepEqual(readState(dataDir), state);
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(clearState(dataDir, process.pid + 1000), false);
    assert.equal(readState(dataDir).pid, process.pid);
    assert.equal(clearState(dataDir, process.pid), true);
    assert.equal(readState(dataDir), null);

    fs.writeFileSync(statePath(dataDir), '{bad json');
    assert.equal(readState(dataDir), null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('服务发现：状态文件命中健康实例，版本或目标不匹配时拒绝', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-state-e2e-'));
  const port = await freePort();
  const session = {
    gateway: 'https://webvpn.example',
    authState: { ok: true },
    loginTask: null,
    async startLoginWatcher() { return { ok: true }; },
    async checkAuth() { return { ok: true }; },
    async streamFetch() { return { kind: 'ok', status: 200 }; },
    markAuthRequired() {},
    noteAuthSuccess() {},
  };
  const proxy = createLocalProxy({
    session,
    target: 'http://172.31.243.207/',
    port,
    version: '0.4.0',
    logRequests: false,
    log: () => {},
  });
  await proxy.listen();
  try {
    writeState({ pid: process.pid, port, target: 'http://172.31.243.207/', version: '0.4.0' }, dataDir);
    const found = await discoverService({ dataDir, expect: { target: 'http://172.31.243.207/', version: '0.4.0' } });
    assert.equal(found.source, 'state');
    assert.equal(found.health.port, port);
    assert.equal(found.health.loggedIn, true);

    const wrongVersion = await discoverService({ dataDir, expect: { version: '0.1.0' } });
    assert.equal(wrongVersion, null);
    const wrongTarget = await discoverService({ dataDir, expect: { target: 'http://example.org/' } });
    assert.equal(wrongTarget, null);
  } finally {
    await proxy.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
