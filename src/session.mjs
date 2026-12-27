import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { DEFAULT_TARGET, gatewayBase, toWebvpnUrl, normalizeInputUrl } from './wengine.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOGIN_HASH = '#hfut-webvpn-engine';

function envCI(env, name) {
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((item) => item.toLowerCase() === lower);
  return key ? env[key] : undefined;
}

export function defaultDataDir(env = process.env) {
  const configured = env.HFUT_AI_DATA_DIR || env.HFUT_WEBVPN_DATA_DIR;
  if (configured) return path.resolve(configured);
  const legacy = path.join(os.homedir(), '.local', 'share', 'hfut-ai');
  const older = path.join(os.homedir(), '.local', 'share', 'hfut-webvpn');
  if (process.platform === 'darwin') {
    const preferred = path.join(os.homedir(), 'Library', 'Application Support', 'hfut-ai');
    // 老用户已有登录会话时继续使用旧目录，避免升级后被迫重新登录。
    if (fs.existsSync(legacy)) return legacy;
    if (fs.existsSync(older)) return older;
    return preferred;
  }
  if (fs.existsSync(legacy) || !fs.existsSync(older)) return legacy;
  return older;
}

export function findChrome(env = process.env) {
  const candidates = [
    env.HFUT_AI_CHROME_PATH,
    env.HFUT_WEBVPN_CHROME_PATH,
    ...[envCI(env, 'ProgramFiles'), envCI(env, 'ProgramFiles(x86)'), envCI(env, 'LOCALAPPDATA')]
      .filter(Boolean).map(dir => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Google Chrome。请安装 Chrome，或用 HFUT_AI_CHROME_PATH 指定可执行文件路径。');
}

// 在页面内执行：fetch 使用页面所在源（webvpn.hfut.edu.cn）的 Cookie，并把响应流按块回传。
async function pageFetchAndStream(payload) {
  const { requestId, url, method, headers, bodyBase64, gatewayOrigin } = payload;
  let send = window.__hfutWebvpnEvent;
  if (typeof send !== 'function') {
    // 页面刚创建或刚恢复时，Playwright 注入的 binding 可能晚几毫秒出现。
    await new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        send = window.__hfutWebvpnEvent;
        if (typeof send === 'function' || Date.now() - startedAt > 3000) {
          clearInterval(timer);
          resolve();
        }
      }, 25);
    });
  }
  if (typeof send !== 'function') return { kind: 'network-error', message: '浏览器桥接尚未就绪' };

  const controllers = (window.__hfutWebvpnAbort ||= new Map());
  const controller = new AbortController();
  controllers.set(requestId, controller);

  try {
    const init = {
      method,
      headers: headers || {},
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller.signal,
    };
    if (bodyBase64 != null && !['GET', 'HEAD'].includes(String(method).toUpperCase())) {
      const binary = atob(bodyBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      init.body = bytes;
    }

    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      if (controller.signal.aborted) return { kind: 'aborted' };
      return { kind: 'network-error', message: String((error && error.message) || error) };
    }

    const finalUrl = response.url || url;
    let parsedFinal = null;
    try {
      parsedFinal = new URL(finalUrl);
    } catch {}

    // WebVPN 会话过期时，网关会 302 到 /login（或跳去统一认证）；fetch 跟随后的最终地址可用来判断。
    if (!parsedFinal || parsedFinal.origin !== gatewayOrigin || parsedFinal.pathname.startsWith('/login')) {
      await send({ id: requestId, type: 'auth', kind: 'login' });
      return { kind: 'login' };
    }
    if (parsedFinal.pathname.startsWith('/wengine-vpn/failed')) {
      await send({ id: requestId, type: 'auth', kind: 'failed' });
      return { kind: 'failed' };
    }

    const outgoingHeaders = {};
    response.headers.forEach((value, key) => {
      outgoingHeaders[key] = value;
    });
    // 浏览器已经透明解压响应体；这些头由本地 Node 代理重新组织。
    delete outgoingHeaders['content-encoding'];
    delete outgoingHeaders['content-length'];
    delete outgoingHeaders['transfer-encoding'];
    delete outgoingHeaders.connection;
    delete outgoingHeaders['keep-alive'];
    delete outgoingHeaders['set-cookie'];

    await send({
      id: requestId,
      type: 'head',
      status: response.status,
      headers: outgoingHeaders,
      url: finalUrl,
    });

    if (response.body && String(method).toUpperCase() !== 'HEAD' && response.status !== 204 && response.status !== 304) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          let binary = '';
          const step = 0x8000;
          for (let i = 0; i < value.length; i += step) {
            binary += String.fromCharCode.apply(null, value.subarray(i, i + step));
          }
          await send({ id: requestId, type: 'chunk', data: btoa(binary) });
        }
      }
    }
    await send({ id: requestId, type: 'end' });
    return { kind: 'ok', status: response.status, finalUrl };
  } catch (error) {
    if (controller.signal.aborted) return { kind: 'aborted' };
    return { kind: 'network-error', message: String((error && error.message) || error) };
  } finally {
    controllers.delete(requestId);
    window.__hfutWebvpnAbort = controllers;
  }
}

export class WebVpnSession {
  constructor({
    dataDir = defaultDataDir(),
    headless = false,
    gateway = gatewayBase(),
    target = DEFAULT_TARGET,
    log = console.log,
  } = {}) {
    this.dataDir = dataDir;
    this.profileDir = path.join(dataDir, 'chrome-profile');
    this.modeFile = path.join(this.dataDir, 'browser-mode.json');
    this.forceHeadless = Boolean(headless);
    this.headless = this.forceHeadless;
    this.gateway = String(gateway).replace(/\/+$/, '');
    this.gatewayOrigin = new URL(this.gateway).origin;
    this.target = normalizeInputUrl(target).href;
    this.log = log;

    this.browser = null;
    this.context = null;
    this.uiPage = null;
    this.enginePage = null;
    this._bindingContext = null;
    this._bindingReady = null;
    this._engineCreating = null;
    this._modeSwitch = null;
    this._cdpPort = null;
    this._pageRequests = new Map();
    this._pageRequestSeq = 0;

    this.loginFlowActive = false;
    this.loginTask = null;
    this.switching = false;
    this.autoLoginPaused = false;
    this._closingBrowsers = new WeakSet();
    this._keepVisibleAfterLogin = false;
    this._showPlatformAfterLogin = false;
    this.authState = { ok: false, username: null, checkedAt: 0 };
    this.gatewayKey = null;
    this.gatewayIv = null;
  }

  _findChromePids() {
    if (process.platform === 'win32') {
      try {
        const marker = `--user-data-dir=${this.profileDir}`;
        const escaped = marker.replace(/'/g, "''");
        const ps = path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
        );
        const script =
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='chromium.exe'\" | " +
          `Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${escaped}') } | ` +
          'Select-Object -ExpandProperty ProcessId';
        const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
        });
        if (result.status !== 0 || !result.stdout) return [];
        const pids = [];
        for (const line of result.stdout.split(/\r?\n/)) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && !pids.includes(pid)) pids.push(pid);
        }
        return pids;
      } catch {
        return [];
      }
    }
    try {
      const result = spawnSync('/bin/ps', ['-axo', 'pid=,command='], {
        encoding: 'utf8',
        timeout: 2000,
      });
      if (result.status !== 0 || !result.stdout) return [];
      const marker = `--user-data-dir=${this.profileDir}`;
      const pids = [];
      for (const line of result.stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!match) continue;
        const pid = Number(match[1]);
        const command = match[2];
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
        if (!command.includes(marker)) continue;
        if (command.includes('--type=')) continue;
        if (!command.includes('--remote-debugging-port=')) continue;
        if (!/Google Chrome|Chromium/i.test(command)) continue;
        pids.push(pid);
      }
      return pids;
    } catch {
      return [];
    }
  }

  _discoverCdpPorts() {
    const ports = [];
    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    try {
      const port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.push(port);
    } catch {}
    const pids = this._findChromePids();
    if (!pids.length) return ports;
    const pidSet = new Set(pids);
    if (process.platform === 'win32') {
      try {
        const netstat = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
        const result = spawnSync(netstat, ['-ano', '-p', 'tcp'], {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
        });
        if (result.status === 0 && result.stdout) {
          for (const row of result.stdout.split(/\r?\n/)) {
            const parts = row.trim().split(/\s+/);
            if (parts[0] !== 'TCP' || parts[3] !== 'LISTENING') continue;
            const pid = Number(parts[4]);
            if (!pidSet.has(pid)) continue;
            const port = Number(parts[1].split(':').pop());
            if (Number.isInteger(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port);
          }
        }
      } catch {}
      return ports;
    }
    for (const pid of pids) {
      try {
        const result = spawnSync(
          '/usr/sbin/lsof',
          ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
          { encoding: 'utf8', timeout: 2000 }
        );
        if (!result.stdout) continue;
        for (const line of result.stdout.split('\n')) {
          if (!line.startsWith('n')) continue;
          const address = line.slice(1);
          const separator = address.lastIndexOf(':');
          if (separator < 0) continue;
          const port = Number(address.slice(separator + 1));
          if (Number.isInteger(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port);
        }
      } catch {}
    }
    return ports;
  }

  async _terminateStaleChromes() {
    const pids = this._findChromePids();
    if (!pids.length) return;
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      for (const pid of pids) {
        try {
          spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 5000,
            windowsHide: true,
          });
        } catch {}
      }
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && this._findChromePids().length) await sleep(150);
      return;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && this._findChromePids().length) await sleep(100);
    for (const pid of this._findChromePids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }

  async tryConnectExisting({ timeout = 5000 } = {}) {
    const ports = this._discoverCdpPorts();
    if (!ports.length) return false;
    for (const port of ports) {
      try {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout });
        if (!browser.isConnected()) continue;
        let actualHeadless = null;
        try {
          const cdp = await browser.newBrowserCDPSession();
          const info = await cdp.send('Browser.getVersion');
          await cdp.detach().catch(() => {});
          if (typeof info?.userAgent === 'string') {
            actualHeadless = /HeadlessChrome/i.test(info.userAgent);
          }
        } catch {}
        this._attachBrowser(browser);
        this._cdpPort = port;
        if (actualHeadless !== null) {
          this.headless = actualHeadless;
        } else {
          try {
            const mode = JSON.parse(fs.readFileSync(this.modeFile, 'utf8'));
            if (mode && typeof mode.headless === 'boolean') this.headless = mode.headless;
          } catch {
            this.headless = true;
          }
        }
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async isRunning() {
    if (this.browser && this.browser.isConnected() && this.context) return true;
    return this.tryConnectExisting({ timeout: 3000 });
  }

  _attachBrowser(browser) {
    this.browser = browser;
    this._bindingContext = null;
    this._bindingReady = null;
    this._engineCreating = null;
    browser.on('disconnected', () => {
      if (this.browser !== browser) return;
      const intentionalClose = this._closingBrowsers.has(browser);
      const wasLoginFlow = this.loginFlowActive;
      this.browser = null;
      this.context = null;
      this.uiPage = null;
      this.enginePage = null;
      this._bindingContext = null;
      this._bindingReady = null;
      this._engineCreating = null;
      this._cdpPort = null;
      this.loginFlowActive = false;
      this.gatewayKey = null;
      this.gatewayIv = null;
      if (!intentionalClose && wasLoginFlow) this.autoLoginPaused = true;
    });
    const contexts = browser.contexts();
    if (!contexts.length) throw new Error('Chrome 已启动，但没有可用的浏览器上下文');
    this.context = contexts[0];
    this._recoverPages();
  }

  _recoverPages() {
    if (!this.context) return;
    const pages = this.context.pages().filter((page) => !page.isClosed());
    const engine = pages.find((page) => this._isEnginePage(page)) || null;
    this.enginePage = engine;
    this.uiPage = pages.find((page) => page !== engine) || null;
  }

  _isEnginePage(page) {
    try {
      const url = new URL(page.url());
      return url.origin === this.gatewayOrigin && url.pathname === '/user/info' && url.hash === LOGIN_HASH;
    } catch {
      return false;
    }
  }

  async ensureBrowser({ visible = false } = {}) {
    const wantVisible = Boolean(visible) && !this.forceHeadless;
    if (this._modeSwitch) await this._modeSwitch.catch(() => {});
    if (this.browser && this.browser.isConnected() && this.context) {
      if (!wantVisible || !this.headless) return;
      return this._switchBrowserMode({ visible: true });
    }
    if (await this.tryConnectExisting()) {
      if (!wantVisible || !this.headless) return;
      return this._switchBrowserMode({ visible: true });
    }
    await this._launchChrome({ visible: wantVisible });
  }

  async _switchBrowserMode({ visible = false } = {}) {
    const targetVisible = Boolean(visible) && !this.forceHeadless;
    const targetHeadless = !targetVisible;
    if (this._modeSwitch) await this._modeSwitch.catch(() => {});
    if (this.browser?.isConnected() && this.context && this.headless === targetHeadless) return;
    const task = (async () => {
      const oldPort = this._cdpPort;
      if (this.browser?.isConnected()) {
        await this._closeBrowserRaw();
        await this._waitForCdpClose(oldPort);
        await sleep(150);
      }
      await this._launchChrome({ visible: targetVisible });
    })();
    this._modeSwitch = task;
    try {
      await task;
    } finally {
      if (this._modeSwitch === task) this._modeSwitch = null;
    }
  }

  async _waitForCdpClose(port, timeoutMs = 6000) {
    if (!port) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: AbortSignal.timeout(300),
        });
        await response.arrayBuffer().catch(() => {});
      } catch {
        return;
      }
      await sleep(100);
    }
  }

  async _launchChrome({ visible = false } = {}) {
    const headless = this.forceHeadless || !visible;
    this.headless = headless;
    fs.mkdirSync(this.profileDir, { recursive: true });
    await this._terminateStaleChromes();
    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    try {
      fs.rmSync(portFile, { force: true });
    } catch {}

    const chromePath = findChrome();
    const args = [
      `--user-data-dir=${this.profileDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--restore-last-session',
      '--hide-crash-restore-bubble',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--window-size=1280,900',
      headless ? '--headless=new' : null,
      !headless && process.env.HFUT_AI_WINDOW_OFFSCREEN === '1'
        ? '--window-position=-10000,-10000'
        : null,
      'about:blank',
    ].filter(Boolean);

    const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
    child.unref();
    let exitInfo = null;
    child.once('error', (error) => { exitInfo = { code: error.code }; });
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
    });

    const deadline = Date.now() + 25000;
    while (!exitInfo && Date.now() < deadline && !fs.existsSync(portFile)) {
      await sleep(100);
    }
    if (!fs.existsSync(portFile)) {
      const extra = exitInfo ? `（Chrome 退出码 ${exitInfo.code ?? exitInfo.signal}）` : '';
      throw new Error(`等待 Chrome 启动超时${extra}。请确认没有其他程序占用 ${this.profileDir}。`);
    }

    let port;
    for (let i = 0; i < 30; i += 1) {
      try {
        const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        port = Number(lines[0]);
        if (Number.isInteger(port) && port > 0 && lines[1]) break;
      } catch {}
      await sleep(100);
    }
    if (!Number.isInteger(port) || port < 1) throw new Error('无法读取 Chrome 调试端口');

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 20000 });
    this._attachBrowser(browser);
    this._cdpPort = port;
    try {
      fs.writeFileSync(this.modeFile, JSON.stringify({ headless }), { mode: 0o600 });
    } catch {}
  }

  async getUiPage({ create = true } = {}) {
    await this.ensureBrowser();
    const pages = this.context.pages().filter((page) => !page.isClosed());
    if (this.uiPage && !this.uiPage.isClosed() && pages.includes(this.uiPage)) return this.uiPage;
    this.uiPage = pages.find((page) => page !== this.enginePage) || null;
    if (!this.uiPage && create) {
      const page = await this.context.newPage();
      this.uiPage = page;
      page.once('close', () => {
        if (this.uiPage === page) this.uiPage = null;
      });
    }
    return this.uiPage;
  }

  async _ensureBinding() {
    if (this._bindingContext === this.context && this._bindingReady) return this._bindingReady;
    const context = this.context;
    this._bindingContext = context;
    this._bindingReady = context
      .exposeBinding('__hfutWebvpnEvent', async (_source, payload) => {
        await this._handlePageEvent(payload);
      })
      .catch((error) => {
        if (this._bindingContext === context) {
          this._bindingContext = null;
          this._bindingReady = null;
        }
        throw error;
      });
    return this._bindingReady;
  }

  async _handlePageEvent(payload) {
    if (!payload || typeof payload.id !== 'string') return;
    const request = this._pageRequests.get(payload.id);
    if (!request) return;
    try {
      if (payload.type === 'head') {
        if (request.onHead) await request.onHead(payload);
      } else if (payload.type === 'chunk') {
        const buffer = Buffer.from(String(payload.data || ''), 'base64');
        if (request.onChunk) await request.onChunk(buffer);
      } else if (payload.type === 'end') {
        if (request.onEnd) await request.onEnd();
      } else if (payload.type === 'auth') {
        request.authKind = payload.kind;
      }
    } catch (error) {
      request.error = error;
    }
  }

  async getEnginePage() {
    await this.ensureBrowser();
    await this._ensureBinding();
    if (this.enginePage && !this.enginePage.isClosed()) {
      try {
        if (new URL(this.enginePage.url()).origin === this.gatewayOrigin) return this.enginePage;
      } catch {}
    }
    if (this._engineCreating) {
      const creating = await this._engineCreating.catch(() => null);
      if (creating && !creating.isClosed()) return creating;
    }

    const pages = this.context.pages().filter((page) => !page.isClosed());
    let page = pages.find((candidate) => this._isEnginePage(candidate)) || null;
    if (!page) {
      const creating = (async () => {
        const created = await this.context.newPage();
        this.enginePage = created;
        created.once('close', () => {
          if (this.enginePage === created) this.enginePage = null;
        });
        await created
          .goto(`${this.gateway}/user/info${LOGIN_HASH}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
          .catch(() => {});
        await this.uiPage?.bringToFront().catch(() => {});
        return created;
      })();
      this._engineCreating = creating;
      try {
        page = await creating;
      } finally {
        if (this._engineCreating === creating) this._engineCreating = null;
      }
    } else {
      this.enginePage = page;
    }
    return page;
  }

  async _prepareEngine() {
    try {
      if (this._engineCreating) {
        await this._engineCreating.catch(() => {});
      } else if (!this.enginePage || this.enginePage.isClosed() || !this._isEnginePage(this.enginePage)) {
        await this.getEnginePage();
      }
      await this.uiPage?.bringToFront().catch(() => {});
    } catch {}
  }

  async checkAuth({ markSuccess = true } = {}) {
    await this.ensureBrowser();
    const response = await this.context.request.get(`${this.gateway}/user/info`, {
      maxRedirects: 0,
      failOnStatusCode: false,
      timeout: 15000,
      headers: { accept: 'application/json' },
    });
    let ok = false;
    let username = null;
    if (response.status() === 200) {
      try {
        const data = await response.json();
        if (typeof data?.username === 'string' && data.username.trim()) {
          ok = true;
          username = data.username.trim();
          this._rememberGatewayKeys(data);
        }
      } catch {}
    }
    const state = { ok, status: response.status(), username, checkedAt: Date.now() };
    if (ok) {
      if (markSuccess) this.noteAuthSuccess(username);
    }
    else {
      this.authState = state;
      this.gatewayKey = null;
      this.gatewayIv = null;
    }
    return state;
  }

  noteAuthSuccess(username = this.authState.username) {
    this.authState = { ok: true, username: username || null, checkedAt: Date.now() };
    this.loginFlowActive = false;
    this.autoLoginPaused = false;
  }

  _rememberGatewayKeys(data) {
    const rawKey = data?.wrdvpnKey;
    const rawIv = data?.wrdvpnIV ?? rawKey;
    if (typeof rawKey !== 'string' || typeof rawIv !== 'string') return;
    const key = Buffer.from(rawKey, 'ascii');
    const iv = Buffer.from(rawIv, 'ascii');
    if (key.length !== 16 || iv.length !== 16) return;
    this.gatewayKey = key;
    this.gatewayIv = iv;
  }

  getGatewayKeys() {
    if (!this.gatewayKey || !this.gatewayIv) {
      const error = new Error('尚未取得学校网关的加密参数，请先完成浏览器登录。');
      error.code = 'wengine_keys_missing';
      throw error;
    }
    return { key: this.gatewayKey, iv: this.gatewayIv };
  }

  toWebvpnUrl(input) {
    return toWebvpnUrl(input, { gateway: this.gateway, ...this.getGatewayKeys() });
  }

  markAuthRequired() {
    this.authState = { ok: false, username: null, checkedAt: Date.now() };
    this.gatewayKey = null;
    this.gatewayIv = null;
  }

  async openLoginWindow() {
    this.autoLoginPaused = false;
    await this.ensureBrowser({ visible: true });
    const ui = await this.getUiPage({ create: true });
    const loginUrl = `${this.gateway}/login`;
    const current = ui.url();
    let blank = true;
    let onLoginPage = false;
    try {
      const parsed = new URL(current);
      blank = parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
      onLoginPage = parsed.origin === this.gatewayOrigin && parsed.pathname.startsWith('/login');
    } catch {
      blank = true;
    }

    const needNavigate = blank || (!this.loginFlowActive && !onLoginPage);
    if (needNavigate) {
      this.loginFlowActive = true;
      await ui
        .goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
        .catch((error) => this.log(`打开登录页时出现提示：${String(error.message).split('\n')[0]}`));
    } else if (onLoginPage) {
      this.loginFlowActive = true;
    }
    await ui.bringToFront().catch(() => {});
    return ui;
  }

  async showPlatform() {
    await this.ensureBrowser({ visible: true });
    const ui = await this.getUiPage({ create: true });
    if (!this.gatewayKey || !this.gatewayIv) {
      const state = await this.checkAuth();
      if (!state.ok) throw new Error('登录状态不可用，请重新登录。');
    }
    const platformUrl = this.toWebvpnUrl(this.target);
    let already = false;
    try {
      already = ui.url().startsWith(platformUrl.replace(/\/+$/, ''));
    } catch {}
    if (!already) {
      await ui
        .goto(platformUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
        .catch((error) => this.log(`打开平台页面时出现提示：${String(error.message).split('\n')[0]}`));
    }
    await ui.bringToFront().catch(() => {});
    await this._prepareEngine();
  }

  async waitUntilLoggedIn({ timeoutMs = 0, pollMs = 1500, quiet = false, deferSuccess = false } = {}) {
    const startedAt = Date.now();
    let lastNotice = Date.now();

    while (true) {
      if (this.autoLoginPaused) {
        const error = new Error('登录窗口已关闭，已停止自动弹出。');
        error.code = 'login_window_closed';
        throw error;
      }
      if (!this.browser?.isConnected()) {
        const error = new Error('登录窗口已关闭，已停止自动弹出。');
        error.code = 'login_window_closed';
        throw error;
      }
      let state = null;
      try {
        state = await this.checkAuth({ markSuccess: !deferSuccess });
      } catch {
        if (this.autoLoginPaused) {
          const error = new Error('登录窗口已关闭，已停止自动弹出。');
          error.code = 'login_window_closed';
          throw error;
        }
        // 浏览器异常断开：重新拉起并回到登录页。
        try {
          await this.openLoginWindow();
        } catch {}
      }

      if (state?.ok) {
        if (!deferSuccess) this.loginFlowActive = false;
        return state;
      }

      if (!state) {
        try {
          const ui = await this.getUiPage({ create: true });
          const current = ui.url();
          const blank = !/^https?:/i.test(current);
          const onLogin = current.startsWith(`${this.gateway}/login`);
          if (blank || (!this.loginFlowActive && !onLogin)) await this.openLoginWindow();
        } catch {}
      }

      if (timeoutMs > 0 && Date.now() - startedAt > timeoutMs) {
        throw new Error('等待登录超时，请重新运行 hfut-ai start。');
      }
      if (!quiet && Date.now() - lastNotice > 30000) {
        this.log('仍在等待浏览器窗口中完成登录…');
        lastNotice = Date.now();
      }
      await sleep(pollMs);
    }
  }

  async enterBackgroundMode() {
    if (this.forceHeadless) {
      const state = await this.checkAuth().catch(() => ({ ok: false }));
      if (state.ok) return state;
      throw new Error('登录状态检查失败，请重新登录。');
    }

    this.markAuthRequired();
    let switchError = null;
    this.switching = true;
    try {
      if (!this.headless || !this.browser?.isConnected() || !this.context) {
        await this._switchBrowserMode({ visible: false });
      }
    } catch (error) {
      switchError = error;
    } finally {
      this.switching = false;
    }

    if (!switchError) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let state = null;
        try {
          state = await this.checkAuth();
        } catch {
          state = { ok: false };
        }
        if (state.ok) return state;
        await sleep(400);
      }
    }

    this.markAuthRequired();
    this.switching = true;
    try {
      await this._switchBrowserMode({ visible: true }).catch(() => {});
      await this.openLoginWindow().catch(() => {});
    } finally {
      this.switching = false;
    }
    const detail = switchError ? `（${String(switchError.message || switchError).split('\n')[0]}）` : '';
    const error = new Error(
      `登录态未能保留到后台无窗口模式${detail}，已重新打开登录窗口，请重新登录。`
    );
    error.code = 'background_session_lost';
    throw error;
  }

  async startLoginWatcher({
    navigateToTarget = false,
    quiet = false,
    timeoutMs = 0,
    keepVisible = false,
    manual = false,
  } = {}) {
    if (manual) {
      if (this.loginTask) await this.loginTask.catch(() => {});
      this.autoLoginPaused = false;
    }
    if (this.autoLoginPaused) return { ok: false, paused: true };
    if (keepVisible) this._keepVisibleAfterLogin = true;
    if (navigateToTarget) this._showPlatformAfterLogin = true;
    if (this.loginTask) return this.loginTask;
    this.loginTask = (async () => {
      try {
        await this.openLoginWindow();
        await this.waitUntilLoggedIn({ quiet, timeoutMs, deferSuccess: true });
        if (this._keepVisibleAfterLogin) {
          if (!this.authState.ok) {
            const state = await this.checkAuth().catch(() => ({ ok: false }));
            if (!state.ok) throw new Error('登录状态检查失败，请重新登录。');
          }
          if (this._showPlatformAfterLogin) await this.showPlatform();
        } else {
          await this.enterBackgroundMode();
        }
        if (!quiet) this.log('登录成功');
        return this.authState;
      } catch (error) {
        if (!this.authState.ok) this.loginFlowActive = false;
        throw error;
      } finally {
        this.loginTask = null;
        this._keepVisibleAfterLogin = false;
        this._showPlatformAfterLogin = false;
      }
    })();
    return this.loginTask;
  }

  async streamFetch({ url, method = 'GET', headers = {}, body = null, onHead, onChunk, onEnd, signal } = {}) {
    if (signal?.aborted) return { kind: 'aborted' };
    const page = await this.getEnginePage();
    if (signal?.aborted) return { kind: 'aborted' };
    const id = `${process.pid}-${++this._pageRequestSeq}-${Date.now()}`;
    const info = { onHead, onChunk, onEnd, authKind: null, error: null };
    this._pageRequests.set(id, info);

    const abortInPage = () => {
      if (page.isClosed()) return;
      page
        .evaluate((requestId) => {
          try {
            window.__hfutWebvpnAbort?.get(requestId)?.abort();
          } catch {}
        }, id)
        .catch(() => {});
    };
    const onAbort = () => abortInPage();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let result;
      try {
        result = await page.evaluate(pageFetchAndStream, {
          requestId: id,
          url,
          method,
          headers,
          bodyBase64: body && body.length ? body.toString('base64') : null,
          gatewayOrigin: this.gatewayOrigin,
        });
      } catch (error) {
        if (signal?.aborted) return { kind: 'aborted' };
        return { kind: 'network-error', message: String(error?.message || error).split('\n')[0] };
      }
      if (signal?.aborted) return { kind: 'aborted' };
      if (info.error && result?.kind === 'ok') {
        return { kind: 'network-error', message: String(info.error.message || info.error) };
      }
      return result || { kind: 'network-error', message: '页面请求没有返回结果' };
    } finally {
      this._pageRequests.delete(id);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async closeBrowser() {
    if (!(await this.isRunning())) return false;
    return this._closeBrowserRaw();
  }

  async _closeBrowserRaw() {
    const browser = this.browser;
    if (!browser || !browser.isConnected()) {
      this.browser = null;
      this.context = null;
      this.uiPage = null;
      this.enginePage = null;
      this._cdpPort = null;
      return false;
    }
    this._closingBrowsers.add(browser);
    try {
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send('Browser.close');
    } catch {}
    try {
      await browser.close();
    } catch {}
    if (this.browser === browser) {
      this.browser = null;
      this.context = null;
      this.uiPage = null;
      this.enginePage = null;
      this._bindingContext = null;
      this._bindingReady = null;
      this._engineCreating = null;
      this._cdpPort = null;
      this.gatewayKey = null;
      this.gatewayIv = null;
      this.loginFlowActive = false;
    }
    return true;
  }

  async logout() {
    const wasRunning = await this.isRunning();
    let launchedHere = false;
    if (!wasRunning) {
      // 只操作工具自己的 profile；用无窗口方式清除登录态。
      await this.ensureBrowser();
      launchedHere = true;
    }
    await this.context.clearCookies();
    this.markAuthRequired();
    this.loginFlowActive = false;
    if (launchedHere) {
      await this._closeBrowserRaw();
      return;
    }
    try {
      const ui = await this.getUiPage({ create: true });
      await ui.goto(`${this.gateway}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await ui.bringToFront().catch(() => {});
    } catch {}
  }
}
