import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinTargetUrl, toWebvpnUrl, encryptWengineHost } from '../src/wengine.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 仅用于测试的固定夹具，不是任何真实网关的参数。
const TEST_KEY = crypto.createHash('sha256').update('hfut-ai-test-fixture').digest().subarray(0, 16);
const ENC_207 = 'cb3682a33cef6f990bd7dc31a8b774f2ed995e2bb674f82b2822cdbd104d';
const ENC_57 = 'cb3682a33cef6f990bd7dc31a8b774f2ed995e2bb674f82b2822cdba17';

test('Wengine URL: 使用登录后取得的 key/iv 加密内网主机', () => {
  assert.equal(
    toWebvpnUrl('http://172.31.243.207/v1/models', { key: TEST_KEY, iv: TEST_KEY }),
    `https://webvpn.hfut.edu.cn/http/${ENC_207}/v1/models`
  );
});

test('Wengine URL: 非默认端口 HTTPS 目标', () => {
  assert.equal(
    toWebvpnUrl('https://172.31.243.57:40000/ControlCenter/sbo.html', { key: TEST_KEY, iv: TEST_KEY }),
    `https://webvpn.hfut.edu.cn/https-40000/${ENC_57}/ControlCenter/sbo.html`
  );
});

test('Wengine URL: 保留 path、query、hash', () => {
  const url = toWebvpnUrl('http://172.31.243.207/service/a/b?x=1&y=%E4%B8%AD#/research/skills', {
    key: TEST_KEY,
    iv: TEST_KEY,
  });
  assert.ok(
    url.startsWith(
      `https://webvpn.hfut.edu.cn/http/${ENC_207}/service/a/b?x=1&y=%E4%B8%AD#/research/skills`
    )
  );
});

test('Wengine URL: 已是网关地址时不二次加密，也不要求 key', () => {
  const input = `https://webvpn.hfut.edu.cn/http/${ENC_207}/v1/models`;
  assert.equal(toWebvpnUrl(input), input);
});

test('Wengine URL: 未登录取得 key 前明确报错', () => {
  assert.throws(
    () => toWebvpnUrl('http://172.31.243.207/v1/models'),
    (error) => error.code === 'wengine_keys_missing'
  );
  assert.throws(() => encryptWengineHost('172.31.243.207', { key: Buffer.alloc(8) }), /16 字节/);
});

test('Wengine URL: 主机加密为 32 字符 IV + 与主机等长的密文', () => {
  const encrypted = encryptWengineHost('172.31.243.207', { key: TEST_KEY, iv: TEST_KEY });
  assert.equal(encrypted.length, 32 + '172.31.243.207'.length * 2);
  assert.equal(encrypted, ENC_207);
});

test('joinTargetUrl: 拼接本地路径并拒绝越权主机', () => {
  assert.equal(joinTargetUrl('http://172.31.243.207', '/v1/models'), 'http://172.31.243.207/v1/models');
  assert.equal(
    joinTargetUrl('http://172.31.243.207/base', '/v1/models?x=1'),
    'http://172.31.243.207/base/v1/models?x=1'
  );
  assert.throws(() => joinTargetUrl('http://172.31.243.207', '//evil.example/v1/models'));
  assert.throws(() => joinTargetUrl('http://172.31.243.207', 'http://evil.example/v1/models'));
});

test('源码不包含读取 Chrome Cookie / Keychain 的实现', () => {
  const files = [];
  for (const dir of ['bin', 'src']) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      files.push(path.join(root, dir, name));
    }
  }
  const text = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  for (const forbidden of [
    'find-generic-password',
    'Chrome Safe Storage',
    'sqlite',
    'Application Support/Google',
    'Network/Cookies',
    'keytar',
  ]) {
    assert.equal(text.includes(forbidden), false, `不应出现：${forbidden}`);
  }
  assert.equal(/security\s+find/.test(text), false);
});
