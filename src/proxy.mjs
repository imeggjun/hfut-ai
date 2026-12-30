import http from 'node:http';
import { chatRequest } from './chat-format.mjs';
import { createBufferedChat } from './buffered-chat.mjs';
import { joinTargetUrl } from './wengine.mjs';
import { VERSION as PACKAGE_VERSION } from './version.mjs';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
]);

// 这些请求头不能透传给上游：Cookie 由浏览器自动携带，Host/Origin 由浏览器按真实网关重写。
const DROP_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP,
  'host',
  'cookie',
  'origin',
  'referer',
  'content-length',
  'x-hfut-session-id',
]);

// 代理只监听 127.0.0.1，CORS 也只放行同源的 IPv4 本机来源，不放行 IPv6 环回上的其他本地服务。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function corsOrigin(value, port) {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname)) return null;
    const originPort = Number(parsed.port || 80);
    return originPort === Number(port) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function waitForDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

function helperHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HFUT AI 登录</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.65 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; background: #f5f6f8; color: #1d2129; }
  main { width: min(560px, calc(100vw - 32px)); box-sizing: border-box; padding: 32px; border-radius: 16px; background: #fff; box-shadow: 0 12px 40px rgba(0,0,0,.08); }
  h1 { margin: 0 0 12px; font-size: 22px; }
  p { margin: 0 0 12px; color: #4e5969; }
  button { appearance: none; border: 0; border-radius: 10px; padding: 10px 18px; font: inherit; font-weight: 600; color: #fff; background: #0f6fff; cursor: pointer; }
  button:hover { background: #0b5ed7; }
  .status { margin-top: 18px; padding: 12px 14px; border-radius: 10px; background: #f2f3f5; font-size: 14px; }
  .ok { background: #e8ffea; color: #0a7a2f; }
  .hint { font-size: 13px; color: #86909c; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f1115; color: #e8eaed; }
    main { background: #171a21; box-shadow: none; }
    p { color: #a9b0bd; }
    .status { background: #232733; }
    .ok { background: #11351f; color: #7ee2a0; }
    .hint { color: #7c8494; }
  }
</style>
</head>
<body>
<main>
  <h1>HFUT AI 登录</h1>
  <p>HFUT AI 已经打开了专用的 Chrome 登录窗口，请在<b>那个窗口</b>里使用学校统一身份认证正常登录。</p>
  <p class="hint">本工具不会读取密码、不会自动填表，也不会读取你日常 Chrome 的 Cookie；登录态只保存在工具自己的 Chrome profile 中。</p>
  <p class="hint">登录完成后这个登录窗口会自动关闭，本地代理继续在后台无窗口运行。若需要创建 API Key，可点下方按钮临时打开 AI4S 平台页面。</p>
  <p><button id="open">打开 / 切回登录窗口</button> <button id="platform" style="background:#4e5969">打开 AI4S 平台</button></p>
  <div id="status" class="status">正在检查登录状态…</div>
</main>
<script>
const statusEl = document.getElementById('status');
async function openLogin() {
  try { await fetch('/__hfut/open-login', { method: 'POST' }); } catch {}
}
document.getElementById('open').addEventListener('click', openLogin);
document.getElementById('platform').addEventListener('click', () => {
  fetch('/__hfut/open-platform', { method: 'POST' }).catch(() => {});
});
openLogin();
async function poll() {
  try {
    const res = await fetch('/__hfut/status', { cache: 'no-store' });
    const data = await res.json();
    if (data.loggedIn) {
      statusEl.textContent = '✓ 已登录 HFUT AI，可以关闭此页并回到应用继续使用。';
      statusEl.classList.add('ok');
    } else {
      statusEl.textContent = data.loginWindow
        ? '等待在专用 Chrome 窗口中完成登录…'
        : '尚未打开登录窗口，请点击上方按钮重试。';
      statusEl.classList.remove('ok');
    }
  } catch {
    statusEl.textContent = '本地代理似乎已停止。请重新运行 hfut-ai start。';
  }
}
poll();
setInterval(poll, 1500);
</script>
</body>
</html>`;
}

export function createLocalProxy({
  session,
  target,
  port,
  gateway = session.gateway,
  version = PACKAGE_VERSION,
  bufferChat = process.env.HFUT_AI_BUFFER_CHAT !== '0',
  chatOptions,
  log = console.log,
  logRequests = (process.env.HFUT_AI_LOG ?? process.env.HFUT_WEBVPN_LOG) !== '0',
  maxConcurrency = 4,
  maxRequestBytes = 32 * 1024 * 1024,
  loginHoldMs = 0,
  watchdogMs = 0,
  loginCooldownMs = 60 * 1000,
  loginTriggerGapMs = 2000,
  authLogIntervalMs = 30 * 1000,
  pauseProbeMs = Math.max(watchdogMs * 10, 5 * 60 * 1000),
} = {}) {
  const startedAt = Date.now();
  let loginCooldownUntil = 0;
  let lastLoginTriggerAt = 0;
  let lastAuthLogAt = 0;
  let suppressedAuthLogs = 0;
  let lastPauseProbeAt = 0;
  let loginWatcher = null;
  const chat = createBufferedChat(chatOptions);
  const reservedPaths = new Set([
    '/__hfut/status',
    '/__hfut/open-login',
    '/__hfut/open-platform',
    '/login',
  ]);

  const limit = Number.isInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : 4;
  let active = 0;
  const waiting = [];
  const concurrency = { active: 0, queued: 0, max: limit, total: 0 };
  function pumpQueue() {
    while (active < limit && waiting.length) {
      const entry = waiting.shift();
      if (entry.done) continue;
      entry.done = true;
      entry.cancel?.();
      active += 1;
      entry.resolve(releaseSlot);
    }
    concurrency.active = active;
    concurrency.queued = waiting.length;
  }
  function releaseSlot() {
    active = Math.max(0, active - 1);
    concurrency.active = active;
    concurrency.queued = waiting.length;
    pumpQueue();
  }
  function acquireSlot(signal) {
    if (active < limit) {
      active += 1;
      concurrency.active = active;
      concurrency.queued = waiting.length;
      concurrency.total += 1;
      return Promise.resolve(releaseSlot);
    }
    return new Promise((resolve, reject) => {
      const entry = { done: false, cancel: null, resolve, reject };
      const onAbort = () => {
        if (entry.done) return;
        entry.done = true;
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        concurrency.queued = waiting.length;
        reject(Object.assign(new Error('请求已取消'), { code: 'aborted' }));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.cancel = () => signal?.removeEventListener('abort', onAbort);
      waiting.push(entry);
      concurrency.queued = waiting.length;
      concurrency.total += 1;
    });
  }

  // 独立运行时浏览器可能被系统休眠/回收；自动恢复以免代理长期僵死。
  let watchdog = null;
  if (Number.isFinite(watchdogMs) && watchdogMs > 0 &&
      (typeof session.ensureBrowser === 'function' || typeof session.checkAuth === 'function')) {
    watchdog = setInterval(() => {
      if (session.loginFlowActive || session.switching) return;
      if (session.autoLoginPaused) {
        // 用户关闭登录窗口后绝不主动弹窗；但如果浏览器已断连或用户已在窗口中补登录，
        // 低频静默重建后台无窗口浏览器并探测 Cookie，有效则自动解除暂停，避免永久 401 僵死。
        if (typeof session.checkAuth !== 'function' ||
            Date.now() - lastPauseProbeAt < pauseProbeMs) return;
        lastPauseProbeAt = Date.now();
        Promise.resolve()
          .then(() => (!session.browser?.isConnected?.() && typeof session.ensureBrowser === 'function'
            ? session.ensureBrowser({ visible: false })
            : null))
          .then(() => session.checkAuth())
          .then((state) => {
            if (state?.ok) session.noteAuthSuccess?.();
          })
          .catch(() => {});
        return;
      }
      if (typeof session.ensureBrowser !== 'function' || session.browser?.isConnected?.()) return;
      session
        .ensureBrowser()
        .then(() => session.checkAuth())
        .then((state) => {
          if (!state?.ok) triggerLogin();
        })
        .catch((error) => log(`浏览器自动恢复失败：${error.message}`));
    }, watchdogMs);
    watchdog.unref?.();
  }

  function triggerLogin({ keepVisible = false, showPlatform = false, manual = false } = {}) {
    if (
      !manual &&
      (session.autoLoginPaused || Date.now() < loginCooldownUntil ||
        Date.now() - lastLoginTriggerAt < loginTriggerGapMs)
    ) return null;
    // 合并同时在途的登录流程，避免并发请求各自拉起一次 watcher；手动切换仍可独立调用以置前窗口。
    if (!manual && loginWatcher) return loginWatcher;
    lastLoginTriggerAt = Date.now();
    const settled = Promise.resolve()
      .then(() => session.startLoginWatcher({
        quiet: false,
        timeoutMs: 10 * 60 * 1000,
        keepVisible,
        navigateToTarget: showPlatform,
        manual,
      }))
      .catch((error) => {
        log(`登录流程中断：${error.message}`);
        if (!manual) loginCooldownUntil = Date.now() + loginCooldownMs;
      })
      .finally(() => {
        if (loginWatcher === settled) loginWatcher = null;
      });
    loginWatcher = settled;
    return settled;
  }

  function authRequiredMessage() {
    if (session.autoLoginPaused) {
      return '登录窗口已关闭，自动弹出已暂停。请在 Magpie 的 HFUT AI 卡片点击「切换登录窗口」，或运行 hfut-ai open 重新打开登录窗口。';
    }
    return undefined;
  }

  function sendJson(res, status, body, extraHeaders = {}) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    const payload = Buffer.from(JSON.stringify(body) + '\n', 'utf8');
    res.writeHead(status, {
      ...extraHeaders,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      'cache-control': 'no-store',
    });
    res.end(payload);
  }

  function errorBody(message, type, code = type) {
    return { error: { message, type, code, param: null } };
  }

  function authRequired(res, corsHeaders, message) {
    sendJson(
      res,
      401,
      errorBody(
        message || '登录已过期或尚未登录。已在浏览器窗口打开学校登录页，请完成登录后重试。',
        'webvpn_auth_required'
      ),
      corsHeaders
    );
  }

  // 登录失效时并发请求会集中返回 401；按时间窗合并日志，保留首条与抑制数量，避免一周刷出上万行。
  function logAuthRequired(req, res, pathname, note) {
    if (!logRequests || res.destroyed) return;
    const now = Date.now();
    if (now - lastAuthLogAt < authLogIntervalMs) {
      suppressedAuthLogs += 1;
      return;
    }
    const suppressed = suppressedAuthLogs ? `，已抑制 ${suppressedAuthLogs} 条同类日志` : '';
    suppressedAuthLogs = 0;
    lastAuthLogAt = now;
    log(
      `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${req.method} ${pathname} -> 401 (${note}${suppressed})`
    );
  }

  function hostAllowed(req, port) {
    const host = String(req.headers.host || '').toLowerCase();
    if (!host) return false;
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === `127.0.0.1:${port}` ||
      host === `localhost:${port}`
    );
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let pathname = '/';
    try {
      if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) {
        throw new Error('bad request target');
      }
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      return sendJson(res, 400, errorBody('无效的本地请求路径', 'webvpn_bad_request'));
    }

    const listeningPort = server.address()?.port ?? port;
    if (!hostAllowed(req, listeningPort)) {
      return sendJson(res, 403, errorBody('只接受发往 127.0.0.1 的本地请求', 'webvpn_forbidden_host'));
    }

    const originHeader = req.headers.origin;
    const allowedOrigin = corsOrigin(originHeader, listeningPort);
    if (originHeader && !allowedOrigin) {
      return sendJson(res, 403, errorBody('不接受来自其他网页的跨域请求', 'webvpn_forbidden_origin'));
    }
    const corsHeaders = allowedOrigin
      ? {
          'access-control-allow-origin': allowedOrigin,
          vary: 'Origin',
        }
      : {};

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders,
        'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }

    if (pathname === '/__hfut/status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, errorBody('仅支持 GET', 'webvpn_method_not_allowed'), corsHeaders);
      }
      const browserRunning = Boolean(session.browser?.isConnected?.());
      const browserMode = browserRunning ? (session.headless ? 'headless' : 'window') : 'stopped';
      return sendJson(
        res,
        200,
        {
          ok: true,
          pid: process.pid,
          loggedIn: Boolean(session.authState.ok),
          loginWindow: Boolean(session.loginFlowActive),
          loginPaused: Boolean(session.autoLoginPaused),
          switching: Boolean(session.switching),
          browserMode,
          windowVisible: browserMode === 'window',
          target,
          port: listeningPort,
          version,
          bufferedChat: { enabled: bufferChat, ...chat.stats },
          recovery: chat.recovery,
          concurrency: { ...concurrency },
          uptimeMs: Date.now() - startedAt,
        },
        corsHeaders
      );
    }

    if (pathname === '/__hfut/open-login') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, errorBody('仅支持 POST', 'webvpn_method_not_allowed'), corsHeaders);
      }
      if (session.loginTask && !session.autoLoginPaused) {
        session
          .getUiPage({ create: true })
          .then((page) => page?.bringToFront())
          .catch(() => {});
      } else {
        triggerLogin({ keepVisible: false, showPlatform: false, manual: true });
      }
      return sendJson(res, 200, { ok: true }, corsHeaders);
    }

    if (pathname === '/__hfut/open-platform') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, errorBody('仅支持 POST', 'webvpn_method_not_allowed'), corsHeaders);
      }
      let state;
      try {
        state = await session.checkAuth();
      } catch {
        state = { ok: false };
      }
      if (!state.ok) {
        triggerLogin({ keepVisible: true, showPlatform: true, manual: true });
        return sendJson(res, 200, { ok: true, loginRequired: true }, corsHeaders);
      }
      session
        .showPlatform()
        .catch((error) => log(`打开平台页面时出现提示：${String(error.message).split('\n')[0]}`));
      return sendJson(res, 200, { ok: true, loginRequired: false }, corsHeaders);
    }

    if (pathname === '/login') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, errorBody('仅支持 GET', 'webvpn_method_not_allowed'), corsHeaders);
      }
      const html = Buffer.from(helperHtml(), 'utf8');
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.length),
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
      res.end(html);
      return;
    }

    const slotAbort = new AbortController();
    res.once('close', () => slotAbort.abort());
    let releaseSlot = null;
    try {
      releaseSlot = await acquireSlot(slotAbort.signal);
    } catch {
      return;
    }
    try {
      await handleUpstream(req, res, { pathname, corsHeaders, started });
    } finally {
      releaseSlot();
    }
  });

  async function waitForLoginHold(req, res, pathname) {
    const holdMs = Number.isFinite(loginHoldMs) && loginHoldMs > 0 ? loginHoldMs : 0;
    if (holdMs <= 0 || session.autoLoginPaused) return { held: false, recovered: false };
    const deadline = Date.now() + holdMs;
    while (Date.now() < deadline && !res.destroyed && !session.authState.ok && !session.autoLoginPaused) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (session.authState.ok && !res.destroyed) {
      if (logRequests) {
        log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${req.method} ${pathname} -> 登录恢复后继续`);
      }
      return { held: true, recovered: true };
    }
    return { held: true, recovered: false };
  }

  async function handleUpstream(req, res, { pathname, corsHeaders, started }) {
    // 会话尚未登录：打开登录窗口；可选挂起请求等待登录完成后继续。
    if (!session.authState.ok) {
      triggerLogin();
      const { held, recovered } = await waitForLoginHold(req, res, pathname);
      if (!recovered) {
        if (!res.destroyed) {
          authRequired(res, corsHeaders, authRequiredMessage());
          logAuthRequired(req, res, pathname, held ? '等待登录超时' : '等待登录');
        }
        return;
      }
    }

    let targetUrl;
    let upstreamUrl;
    try {
      targetUrl = joinTargetUrl(target, req.url);
      upstreamUrl = session.toWebvpnUrl(targetUrl);
    } catch (error) {
      if (error?.code === 'wengine_keys_missing') {
        try {
          await session.ensureBrowser();
          const state = await session.checkAuth();
          if (!state?.ok) throw error;
          upstreamUrl = session.toWebvpnUrl(targetUrl);
        } catch {
          session.markAuthRequired();
          triggerLogin();
          return authRequired(res, corsHeaders, authRequiredMessage());
        }
      } else {
        return sendJson(res, 400, errorBody(error.message, 'webvpn_bad_request'), corsHeaders);
      }
    }

    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        const chunks = [];
        let bodySize = 0;
        for await (const chunk of req) {
          bodySize += chunk.length;
          if (maxRequestBytes > 0 && bodySize > maxRequestBytes) {
            if (!res.destroyed) {
              sendJson(res, 413, errorBody('请求体超过代理大小限制', 'request_too_large'), corsHeaders);
            }
            req.resume();
            return;
          }
          chunks.push(chunk);
        }
        body = chunks.length ? Buffer.concat(chunks, bodySize) : Buffer.alloc(0);
      } catch (error) {
        if (!res.destroyed) {
          sendJson(res, 400, errorBody('读取请求体失败：' + error.message, 'webvpn_bad_body'), corsHeaders);
        }
        return;
      }
    }

    const rawSessionId = req.headers['x-hfut-session-id'];
    const sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : null;
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (DROP_REQUEST_HEADERS.has(lower) || value === undefined) continue;
      headers[lower] = Array.isArray(value) ? value.join(', ') : value;
    }

    let headSent = false;
    let streamError = null;

    const onHead = async (payload) => {
      if (res.destroyed) return;
      const outgoing = { ...corsHeaders };
      for (const [key, value] of Object.entries(payload.headers || {})) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower)) continue;
        outgoing[lower] = value;
      }
      res.writeHead(Number(payload.status) || 502, outgoing);
      headSent = true;
      res.flushHeaders?.();
    };

    const onChunk = async (buffer) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.write(buffer)) await waitForDrainOrClose(res);
    };

    const logLine = (status, note = '') => {
      if (!logRequests) return;
      log(
        `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${req.method} ${pathname} -> ${status}${
          note ? ` (${note})` : ''
        } (${Date.now() - started} ms)`
      );
    };

    async function holdAndRefreshUrl() {
      session.markAuthRequired();
      triggerLogin();
      const { recovered } = await waitForLoginHold(req, res, pathname);
      if (!recovered || res.destroyed) return null;
      try {
        return session.toWebvpnUrl(targetUrl);
      } catch {
        return null;
      }
    }

    const options = { url: upstreamUrl, method: req.method, headers, body, signal: controller.signal };
    if (res.destroyed) return;
    if (bufferChat && req.method === 'POST' && /^\/v1\/chat\/completions\/?$/.test(pathname) &&
        !headers['content-encoding']) {
      const request = chatRequest(body);
      if (request) return chat.handle({
        session, options, request, res, corsHeaders, sendJson, onChunk, log: logLine, sessionId,
        holdLogin: loginHoldMs > 0 ? holdAndRefreshUrl : null,
        login() {
          session.markAuthRequired();
          triggerLogin();
          return authRequiredMessage() || '学校登录已过期，请完成认证后重试。';
        },
      });
    }

    let result;
    for (let loginAttempt = 0; loginAttempt < 2; loginAttempt += 1) {
      try {
        result = await session.streamFetch({ ...options, onHead, onChunk });
      } catch (error) {
        streamError = error;
        result = { kind: 'network-error', message: String(error.message || error) };
      }
      if (result.kind === 'login' && !headSent && loginAttempt === 0 && loginHoldMs > 0) {
        const refreshedUrl = await holdAndRefreshUrl();
        if (refreshedUrl) {
          options.url = refreshedUrl;
          continue;
        }
      }
      break;
    }

    if (result.kind === 'aborted') {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }

    if (result.kind === 'login') {
      session.markAuthRequired();
      triggerLogin();
      if (!headSent) authRequired(res, corsHeaders, authRequiredMessage());
      else if (!res.writableEnded) res.end();
      logAuthRequired(req, res, pathname, '登录失效，已弹出登录窗口');
      return;
    }

    if (result.kind === 'failed') {
      const message =
        '学校网关返回失败（/wengine-vpn/failed）：目标服务可能暂时不可达，或会话需要刷新。请先在工具浏览器窗口中确认目标页面能打开，然后重试。';
      if (!headSent) sendJson(res, 502, errorBody(message, 'webvpn_upstream_failed'), corsHeaders);
      else if (!res.writableEnded) res.end();
      logLine(502, 'wengine failed');
      return;
    }

    if (result.kind === 'network-error') {
      const message = `通过浏览器会话请求失败：${result.message || streamError?.message || '未知错误'}`;
      if (!headSent) {
        sendJson(
          res,
          502,
          errorBody(message + '。如果登录窗口已关闭，请重新运行 hfut-ai start。', 'webvpn_proxy_error'),
          corsHeaders
        );
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      logLine(502, result.message || 'network error');
      return;
    }

    if (result.kind === 'ok') {
      session.noteAuthSuccess();
      if (!headSent) {
        sendJson(res, 502, errorBody('上游响应没有产生响应头', 'webvpn_proxy_error'), corsHeaders);
        logLine(502, 'missing head');
        return;
      }
      if (!res.writableEnded) res.end();
      logLine(result.status);
      return;
    }

    if (!headSent) sendJson(res, 502, errorBody('未知的代理结果', 'webvpn_proxy_error'), corsHeaders);
    else if (!res.writableEnded) res.end();
    logLine(502, 'unknown result');
  }

  server.on('connect', (_req, socket) => {
    socket.end(
      'HTTP/1.1 501 Not Implemented\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' +
        '本地代理只提供固定目标的反向代理，不支持 HTTP CONNECT 隧道。请直接访问 http://127.0.0.1 上的路径。\n'
    );
  });

  async function listen() {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        if (error.code === 'EADDRINUSE') {
          reject(new Error(`本地端口 ${port} 已被占用。请关闭占用该端口的程序，或用 --port 换一个端口。`));
        } else {
          reject(error);
        }
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
    return server.address().port;
  }

  async function close() {
    if (logRequests && suppressedAuthLogs > 0) {
      log(`登录等待期间共抑制 ${suppressedAuthLogs} 条 401 日志（登录恢复后自动继续）`);
      suppressedAuthLogs = 0;
    }
    if (watchdog) clearInterval(watchdog);
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return { server, listen, close, port, reservedPaths };
}
