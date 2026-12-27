import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  describeConfig,
  loadConfig,
  readConfigFile,
  writeConfigFile,
} from '../src/config.mjs';

function tempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-config-'));
}

test('配置优先级：命令行覆盖 > 环境变量 > config.json > 默认值', () => {
  const dataDir = tempDataDir();
  try {
    writeConfigFile({ port: 9001, maxConcurrency: 2, bufferChat: false }, { dataDir });
    const env = { HFUT_AI_PORT: '9002', HFUT_AI_BUFFER_CHAT: '1' };
    const plain = loadConfig({ dataDir, env });
    assert.equal(plain.port, 9002);
    assert.equal(plain.maxConcurrency, 2);
    assert.equal(plain.bufferChat, true);
    assert.equal(plain.webRecovery, false);
    assert.equal(plain.target, 'http://172.31.243.207/');

    const overridden = loadConfig({ dataDir, env, overrides: { port: 9003, webRecovery: 'true' } });
    assert.equal(overridden.port, 9003);
    assert.equal(overridden.webRecovery, true);
    assert.equal(overridden.loginHoldMs, 0);
    assert.equal(overridden.watchdogMs, 30000);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('配置文件只接受合法键与合法值，且不泄露 API Key', () => {
  const dataDir = tempDataDir();
  try {
    writeConfigFile({ apiKey: 'sk-testkey123456', loginHoldMs: 5000 }, { dataDir });
    const file = readConfigFile(dataDir);
    assert.equal(file.apiKey, 'sk-testkey123456');
    assert.equal(file.loginHoldMs, 5000);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dataDir, 'config.json')).mode & 0o777, 0o600);
    }
    assert.throws(() => writeConfigFile({ unknown: 'ignored' }, { dataDir }), /未知配置项/);
    assert.equal(readConfigFile(dataDir).unknown, undefined);

    const config = loadConfig({ dataDir, env: {} });
    assert.equal(config.apiKey, 'sk-testkey123456');
    assert.equal(describeConfig(config).apiKey, '<已设置>');
    assert.equal(JSON.stringify(describeConfig(config)).includes('sk-testkey123456'), false);

    assert.throws(() => writeConfigFile({ port: 70000 }, { dataDir }), /1-65535/);
    assert.throws(() => writeConfigFile({ bufferChat: 'maybe' }, { dataDir }), /布尔值/);
    assert.throws(() => writeConfigFile({ apiKey: 'Bearer abc' }, { dataDir }), /Bearer/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
