import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/daemon.mjs';
import { writeConfigFile } from '../src/config.mjs';
import { writeState } from '../src/state.mjs';
import { WebVpnSession } from '../src/session.mjs';

test('package.json 符合 Magpie 插件规范：不误设 localFolder，且声明推荐 options', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.magpie?.providers?.['hfut-ai']?.localFolder, undefined);
  assert.equal(typeof pkg.magpie?.options?.port, 'number');
  assert.equal(typeof pkg.magpie?.options?.bufferChat, 'boolean');
});

test('轻量模块不静态依赖 playwright-core（解耦 session.mjs）', () => {
  for (const rel of ['../src/paths.mjs', '../src/config.mjs', '../src/state.mjs', '../src/daemon.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(src.includes('session.mjs'), false, `${rel} 不应导入 session.mjs`);
    assert.equal(src.includes('playwright-core'), false, `${rel} 不应导入 playwright-core`);
  }
});

test('daemon.mjs 复用 config.json 与 daemon.json，不另起第二个代理', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-daemon-cfg-'));
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const savedPort = process.env.HFUT_AI_PORT;
  const savedWebvpnPort = process.env.HFUT_WEBVPN_PORT;
  delete process.env.HFUT_AI_PORT;
  delete process.env.HFUT_WEBVPN_PORT;
  try {
    writeConfigFile({ port: 9123 }, { dataDir });
    const d1 = createDaemon({ dataDir });
    assert.equal(d1.base, 'http://127.0.0.1:9123');

    writeState(
      { pid: process.pid, port: 9456, target: 'http://172.31.243.207/', version: pkg.version, launcher: 'standalone' },
      dataDir
    );
    const d2 = createDaemon({ dataDir });
    assert.equal(d2.base, 'http://127.0.0.1:9456', '已有匹配状态的运行中守护进程时应直接复用其端口');

    const d3 = createDaemon({ dataDir, port: 9789 });
    assert.equal(d3.base, 'http://127.0.0.1:9789', '显式传入的 options.port 优先级最高');
  } finally {
    if (savedPort !== undefined) process.env.HFUT_AI_PORT = savedPort;
    if (savedWebvpnPort !== undefined) process.env.HFUT_WEBVPN_PORT = savedWebvpnPort;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('WebVpnSession.ensureBrowser 并发调用只拉起一次 Chrome', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-session-lock-'));
  try {
    const session = new WebVpnSession({ dataDir, headless: true });
    let launchCount = 0;
    session.tryConnectExisting = async () => false;
    session._launchChrome = async () => {
      launchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      session.browser = { isConnected: () => true };
      session.context = {};
    };
    await Promise.all([session.ensureBrowser(), session.ensureBrowser(), session.ensureBrowser()]);
    assert.equal(launchCount, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI 日志脱敏函数会隐藏 Bearer、API Key、Cookie 与 URL 凭据', () => {
  // 直接测试脱敏正则逻辑，避免导入 bin/hfut-ai.mjs 触发 main()
  const cliSrc = fs.readFileSync(new URL('../bin/hfut-ai.mjs', import.meta.url), 'utf8');
  const match = cliSrc.match(/export function redactLogText\(text\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'bin/hfut-ai.mjs 应导出 redactLogText');
  const redact = new Function('text', match[0].replace(/^export function redactLogText\(text\) \{/, '').replace(/\}$/, ''));
  const sample = [
    'Authorization: Bearer sk-secret1234567890',
    'Cookie: wrdvpn_session=abcdef123456',
    'https://user:pass123@example.org/path?api_key=mysecret&x=1',
    'plain log line ok',
  ].join('\n');
  const cleaned = redact(sample);
  assert.equal(cleaned.includes('sk-secret1234567890'), false);
  assert.equal(cleaned.includes('abcdef123456'), false);
  assert.equal(cleaned.includes('pass123'), false);
  assert.equal(cleaned.includes('mysecret'), false);
  assert.ok(cleaned.includes('plain log line ok'));
});
