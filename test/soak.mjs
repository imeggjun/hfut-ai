// 长周期多轮压力回归：真实 Chrome + 模拟网关，连续模拟会话过期/并发洪流/登录续传/后台切换。
// 只使用本地模拟账号与临时数据目录，不访问真实 WebVPN，不触碰本机运行中的登录态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'bin', 'hfut-ai.mjs');
const TARGET = 'http://172.31.243.207';
const KEY = 'hfut-e2e-testkey';
const ENC = '686675742d6532652d746573746b65794c316ac27194b77467b490b200b1';
const COOKIE = 'wf_mock_ticket';
const USER = 'mock-user';
const PASS = 'mock-pass-not-real';
const CYCLES = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(fn, { timeout = 20000, interval = 150, label = '条件' } = {}) {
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

function createMockGateway() {
  let epoch = 0;
  const stats = { loginHits: 0, requests: 0 };
  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
  const valid = (req) => String(req.headers.cookie || '').includes(`${COOKIE}=session-${epoch}`);
  const server = http.createServer(async (req, res) => {
    stats.requests += 1;
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p === '/login') {
      stats.loginHits += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<form method="post" action="/__mock_login"><input name="username"><input name="password" type="password"><button type="submit">登录</button></form>');
      return;
    }
    if (p === '/__mock_login' && req.method === 'POST') {
      const params = new URLSearchParams((await readBody(req)).toString());
      if (params.get('username') !== USER || params.get('password') !== PASS) {
        res.writeHead(401); res.end('bad'); return;
      }
      res.writeHead(302, { location: '/portal', 'set-cookie': `${COOKIE}=session-${epoch}; Path=/; HttpOnly; SameSite=Lax` });
      res.end(); return;
    }
    if (p === '/portal') { res.writeHead(200); res.end('ok'); return; }
    if (p === '/__mock_expire' && req.method === 'POST') {
      epoch += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ epoch })); return;
    }
    if (p === '/user/info') {
      if (!valid(req)) { res.writeHead(302, { location: '/login' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ username: USER, wrdvpnKey: KEY, wrdvpnIV: KEY })); return;
    }
    if (p.startsWith(`/http/${ENC}/v1/`)) {
      if (!valid(req)) { res.writeHead(302, { location: '/login' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'DeepSeek-V4.1-Flash' }, { id: 'GLM-5.3' }] }));
      return;
    }
    res.writeHead(404); res.end('mock 404');
  });
  return { server, stats };
}

async function connectFresh(portFile) {
  let lastError = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const raw = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${raw}`, { timeout: 1500 });
      if (browser.contexts().length) return browser;
      await browser.close().catch(() => {});
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw lastError || new Error('无法连接工具专用 Chrome');
}

async function main() {
  const mock = createMockGateway();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${mock.server.address().port}`;
  const proxyPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai-soak-'));
  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  let cli = null;
  let cliLogText = '';

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    loginHoldMs: 8000,
    maxConcurrency: 2,
    watchdogMs: 1000,
    logRequests: true,
  }), { mode: 0o600 });

  const startCli = () => {
    const child = spawn(process.execPath, [cliPath, 'start', '--target', TARGET, '--port', String(proxyPort)], {
      cwd: root,
      env: {
        ...process.env,
        HFUT_AI_GATEWAY: gatewayUrl,
        HFUT_AI_DATA_DIR: dataDir,
        HFUT_AI_LOG: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => { cliLogText += chunk; });
    child.stderr.on('data', (chunk) => { cliLogText += chunk; });
    return child;
  };

  const status = async () => fetch(proxyBase + '/__hfut/status', { cache: 'no-store' }).then((r) => r.json());
  const logLines = () => cliLogText.split(/\r?\n/).filter(Boolean).length;
  const portFile = path.join(dataDir, 'chrome-profile', 'DevToolsActivePort');

  try {
    cli = startCli();
    await waitFor(async () => (await status()).loginWindow, { label: '首个登录窗口' });
    let browser = await connectFresh(portFile);
    const ui = await waitFor(
      () => browser.contexts()[0].pages().find((page) => page.url().endsWith('/login')),
      { label: '登录表单' }
    );
    await ui.fill('input[name="username"]', USER);
    await ui.fill('input[name="password"]', PASS);
    await ui.click('button[type="submit"]');
    await waitFor(async () => {
      const s = await status();
      return s.loggedIn && s.browserMode === 'headless' && !s.windowVisible ? s : null;
    }, { label: '切到后台无窗口' });
    await browser.close().catch(() => {});
    console.log('[soak 0] 初始登录与后台切换 ✓');

    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      const linesBefore = logLines();
      await fetch(gatewayUrl + '/__mock_expire', { method: 'POST' });
      // 会话过期瞬间打进 12 个并发请求；loginHoldMs 应挂起并在重新登录后全部自动续传。
      const burst = Array.from({ length: 12 }, () =>
        fetch(proxyBase + '/v1/models').then(async (res) => ({ status: res.status, body: await res.json() }))
      );
      await waitFor(async () => {
        const s = await status();
        return s.loginWindow && s.browserMode === 'window' ? s : null;
      }, { label: `第 ${cycle} 轮登录窗口` });
      browser = await connectFresh(portFile);
      const loginPage = await waitFor(
        () => browser.contexts()[0].pages().find((page) => /\/login(?:\?|$)/.test(page.url())),
        { timeout: 30000, label: `第 ${cycle} 轮登录表单` }
      ).catch(async (error) => {
        const urls = browser.contexts()[0].pages().map((p) => p.url());
        throw new Error(`${error.message}；当前标签：${urls.join(' | ')}`);
      });
      await loginPage.fill('input[name="username"]', USER);
      await loginPage.fill('input[name="password"]', PASS);
      await loginPage.click('button[type="submit"]');
      const results = await Promise.all(burst);
      assert.equal(results.filter((r) => r.status === 200).length, 12, `第 ${cycle} 轮 12 个挂起请求应全部自动续传`);
      await waitFor(async () => {
        const s = await status();
        return s.loggedIn && s.browserMode === 'headless' ? s : null;
      }, { label: `第 ${cycle} 轮回到后台` });

      // 延迟收敛后检查页面标签数量，确认没有随重启累积。
      await sleep(2200);
      browser = await connectFresh(portFile);
      const pageCount = browser.contexts()[0].pages().filter((p) => !p.isClosed()).length;
      const s = await status();
      assert.ok(pageCount <= 4, `第 ${cycle} 轮标签数 ${pageCount} 不应持续增长`);
      assert.equal(s.concurrency.active, 0);
      assert.equal(s.concurrency.queued, 0);
      assert.equal(s.version, '0.4.2');
      const delta = logLines() - linesBefore;
      assert.ok(delta < 120, `第 ${cycle} 轮新增日志 ${delta} 行应在受控范围`);
      await browser.close().catch(() => {});
      console.log(`[soak ${cycle}] 12 并发自动续传 ✓ | 标签 ${pageCount} | 新增日志 ${delta} 行 ✓`);
    }

    const final = await status();
    assert.equal(final.loggedIn, true);
    assert.equal(final.loginPaused, false);
    console.log(`[soak done] ${CYCLES} 轮通过，模拟网关请求 ${mock.stats.requests} 次，无标签/日志/并发泄漏 ✓`);
  } finally {
    // Windows 会锁住 Chrome profile；先通过 CLI stop 彻底关闭专用浏览器再清理目录。
    spawnSync(process.execPath, [cliPath, 'stop', '--port', String(proxyPort)], {
      cwd: root,
      env: { ...process.env, HFUT_AI_GATEWAY: gatewayUrl, HFUT_AI_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 25000,
    });
    if (cli && cli.exitCode === null) {
      const exited = new Promise((resolve) => cli.once('exit', resolve));
      cli.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
    }
    await new Promise((resolve) => mock.server.close(resolve));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
}

main().catch((error) => {
  console.error('soak 失败：', error);
  process.exitCode = 1;
});
