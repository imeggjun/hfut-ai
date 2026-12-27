#!/usr/bin/env node
// HFUT AI：合肥工业大学 AI4S 平台本地助手（网瑞达 Wengine 网关）
// 正常浏览器登录窗口 + 仅监听 127.0.0.1 的本地反向代理。
// 可独立运行（macOS / Windows），也可作为 Magpie 插件的后端。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebVpnSession } from '../src/session.mjs';
import { findChrome, findLsof } from '../src/paths.mjs';
import { createLocalProxy } from '../src/proxy.mjs';
import { buildUsageReport } from '../src/platform.mjs';
import { modelLimits } from '../src/models.mjs';
import {
  applyConfigToEnv,
  describeConfig,
  loadConfig,
  CONFIG_KEYS,
  writeConfigFile,
} from '../src/config.mjs';
import {
  clearState,
  discoverService,
  probeHealth,
  writeState,
} from '../src/state.mjs';
import { DEFAULT_PORT, DEFAULT_TARGET, gatewayBase, normalizeInputUrl } from '../src/wengine.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const CLI_PATH = fileURLToPath(import.meta.url);

function fail(message, code = 1) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function parsePort(value, fallback = DEFAULT_PORT) {
  const raw = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) fail('端口无效：需要 1-65535 之间的整数');
  return raw;
}

function readOption(args, index, name) {
  const arg = args[index];
  if (arg === name) {
    if (index + 1 >= args.length) fail(`${name} 需要一个值`);
    return { value: args[index + 1], next: index + 1 };
  }
  if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), next: index };
  return null;
}

function printHelp() {
  console.log(`hfut-ai v${VERSION} — HFUT AI 本地助手

需要登录时弹出一个专用 Chrome 窗口完成学校统一认证，登录完成后窗口自动关闭，后台无窗口运行本地代理。
不读取你日常 Chrome 的 Cookie 数据库，不使用 macOS Keychain，不自动填表，不保存密码。
可独立运行，也可作为 Magpie 插件的后端（两者共用同一套本地服务与配置）。

用法:
  hfut-ai start [--target <URL>] [--port <端口>] [--no-window] [--daemon] [--force]
      启动本地反向代理；只有需要登录时才弹出真实 Chrome 窗口，登录完成后自动收起。
      --target      内网目标，默认 ${DEFAULT_TARGET}
      --port        本地端口，默认 ${DEFAULT_PORT}
      --no-window   强制无窗口模式（仅用于自动化测试；正常登录请勿使用）
      --daemon      后台守护模式启动，日志写入 <数据目录>/daemon.log
      --force       即使已有实例在运行也重新启动
      本地 Base URL 填：http://127.0.0.1:<端口>/v1
      本地控制台：http://127.0.0.1:<端口>/login

  hfut-ai login [--platform] [--timeout <毫秒>]
      打开学校统一认证登录窗口并等待登录完成（--platform 打开 AI4S 平台页面）。
  hfut-ai open <内网URL>
      在可见的工具浏览器窗口中打开经网关转换后的页面（需要时先弹出登录窗口）。
  hfut-ai status [--json]
      检查代理和工具浏览器里的登录状态（优先从状态文件自动发现端口）。
  hfut-ai models [--json] [--api-key <密钥>]
      列出平台当前可用模型及上下文/输出上限（需要 AI4S API Key）。
  hfut-ai usage [--json] [--port <端口>]
      通过正在运行的本地代理读取平台每日额度、今日用量、近 30 天用量和分模型用量。
  hfut-ai doctor [--network] [--api-key <密钥>]
      检查 Node、Chrome、配置、端口、登录与网关连通性，给出可执行的修复建议。
  hfut-ai logs [--lines <行数>]
      查看后台守护日志（已脱敏）。
  hfut-ai config show|get|set|unset|path
      读写 <数据目录>/config.json（0600）；支持 port、target、gateway、chromePath、
      nodePath、bufferChat、webRecovery、maxConcurrency、loginHoldMs、watchdogMs、logRequests、apiKey。
  hfut-ai logout
      清除工具专用 Chrome profile 里的登录状态（不影响日常 Chrome）。
  hfut-ai stop [--port <端口>]
      关闭正在运行的本地代理和后台工具浏览器（保留 profile 目录）。

环境变量:
  HFUT_AI_DATA_DIR       工具数据目录（默认 ~/.local/share/hfut-ai）
  HFUT_AI_PORT           本地端口（默认 8787）
  HFUT_AI_CHROME_PATH    指定 Chrome 可执行文件路径
  HFUT_AI_API_KEY        AI4S API Key（用于 models/doctor，不写入配置文件）
  HFUT_AI_LOG=0          关闭代理请求日志
  HFUT_AI_GATEWAY        覆盖学校网关地址（测试/自部署用）
  HFUT_AI_BUFFER_CHAT=0  关闭 chat/completions 缓冲兼容模式
  HFUT_AI_WEB_RECOVERY=1 开启网页工具 400 降级恢复
  HFUT_AI_MAX_CONCURRENCY        代理并发上限（1-16，默认 4）
  HFUT_AI_LOGIN_HOLD_MS          登录过期时挂起请求的毫秒数（默认 0，立即 401）
  HFUT_AI_WATCHDOG_MS            浏览器断连自动恢复检查间隔（默认 30000，0 关闭）

会话过期时：本地代理返回 401（type: webvpn_auth_required），同时自动切回/打开登录窗口；
登录成功后窗口会自动关闭并恢复后台无窗口模式，下一次请求即可继续使用；
设置 loginHoldMs 后，等待中的请求会在登录完成后自动继续，而不是直接失败。
如果你手动关闭了登录窗口，自动弹出会暂停，重新点击登录或运行 hfut-ai login 才会再次打开。`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getDaemonHealth(port) {
  return probeHealth(port);
}

function findListeningPid(port) {
  try {
    if (process.platform === 'win32') {
      const netstat = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
      const result = spawnSync(netstat, ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      if (result.status !== 0) return null;
      for (const row of result.stdout.split(/\r?\n/)) {
        const [protocol, local, remote, state, pid] = row.trim().split(/\s+/);
        if (protocol === 'TCP' && local === '127.0.0.1:' + port && remote === '0.0.0.0:0' &&
            state === 'LISTENING') return Number(pid);
      }
      return null;
    }
    const found = spawnSync(
      findLsof(),
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      { encoding: 'utf8', timeout: 2000 }
    );
    const pid = Number(String(found.stdout || '').trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

export function redactLogText(text) {
  return String(text || '')
    .replace(/(authorization\s*[:=]\s*["']?(?:bearer|basic)\s+)[^\s"',;]+/gi, '$1<REDACTED>')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <REDACTED>')
    .replace(/\b((?:sk|pk|rk)-[A-Za-z0-9_-]{6,})\b/gi, '<REDACTED_KEY>')
    .replace(/([?&](?:api[_-]?key|token|access_token|secret)=)[^&\s]+/gi, '$1<REDACTED>')
    .replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, '$1<REDACTED>')
    .replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1<REDACTED>@');
}

function rotateLogIfNeeded(logPath, maxBytes = 5 * 1024 * 1024) {
  try {
    const stat = fs.statSync(logPath);
    if (stat.size >= maxBytes) {
      const rotated = `${logPath}.1`;
      try { fs.rmSync(rotated, { force: true }); } catch {}
      fs.renameSync(logPath, rotated);
    }
  } catch {}
}

async function fetchLocalJson(port, pathname, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    cache: 'no-store',
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {}
  if (!response.ok) {
    const message = data?.error?.message || `本地代理返回 HTTP ${response.status}`;
    const error = new Error(String(message).slice(0, 300));
    error.status = response.status;
    error.type = data?.error?.type ?? data?.type ?? null;
    throw error;
  }
  return data;
}

function parsePortOnlyArgs(command, args, config) {
  let port = config.port;
  let portExplicit = false;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true, port, portExplicit, json };
    if (arg === '--json' && ['usage', 'status', 'models'].includes(command)) {
      json = true;
      continue;
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      portExplicit = true;
      i = portOpt.next;
      continue;
    }
    fail(`未知的 ${command} 参数：${arg}`);
  }
  return { help: false, port, portExplicit, json };
}

function applyConfigEnv(config) {
  // Windows 的 process.env 是大小写不敏感代理，整体替换会丢失 ProgramFiles 等系统变量。
  const applied = applyConfigToEnv(config, process.env);
  for (const key of [
    'HFUT_AI_DATA_DIR',
    'HFUT_AI_PORT',
    'HFUT_AI_TARGET',
    'HFUT_AI_GATEWAY',
    'HFUT_AI_CHROME_PATH',
    'HFUT_AI_NODE',
    'HFUT_AI_BUFFER_CHAT',
    'HFUT_AI_WEB_RECOVERY',
    'HFUT_AI_LOG',
    'HFUT_AI_MAX_CONCURRENCY',
    'HFUT_AI_LOGIN_HOLD_MS',
    'HFUT_AI_WATCHDOG_MS',
    'HFUT_AI_API_KEY',
  ]) {
    if (applied[key] === undefined) delete process.env[key];
    else process.env[key] = applied[key];
  }
  process.env.HFUT_AI_LAUNCHER ||= 'standalone';
}

async function locateService(config, explicitPort = null) {
  const found = await discoverService({
    dataDir: config.dataDir,
    port: explicitPort,
    expect: { target: config.target, version: VERSION },
  });
  return found;
}

async function ensureService(config, explicitPort = null) {
  const found = await locateService(config, explicitPort);
  if (found) return found;
  await cmdStart(['--daemon']);
  const started = await locateService(config, explicitPort);
  if (!started) fail('本地代理启动失败，请运行 hfut-ai doctor 查看原因。');
  return started;
}

function startDetached(config, args) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const logPath = path.join(config.dataDir, 'daemon.log');
  rotateLogIfNeeded(logPath);
  const logFd = fs.openSync(logPath, 'a', 0o600);
  const env = applyConfigToEnv(config, process.env);
  env.HFUT_AI_LAUNCHER = 'standalone';
  let child;
  try {
    child = spawn(process.execPath, [CLI_PATH, ...args], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env,
      cwd: process.cwd(),
      windowsHide: true,
    });
  } finally {
    try { fs.closeSync(logFd); } catch {}
  }
  child.unref();
  return { child, logPath };
}

async function cmdStart(args) {
  const overrides = {};
  let daemon = false;
  let force = false;
  let headless = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      overrides.port = parsePort(portOpt.value);
      i = portOpt.next;
      continue;
    }
    const targetOpt = readOption(args, i, '--target');
    if (targetOpt) {
      overrides.target = targetOpt.value;
      i = targetOpt.next;
      continue;
    }
    if (arg === '--no-window' || arg === '--headless') {
      headless = true;
      continue;
    }
    if (arg === '--daemon' || arg === '-d') {
      daemon = true;
      continue;
    }
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg === '--host' || arg.startsWith('--host=')) {
      fail('为了安全，代理只允许监听 127.0.0.1，不支持 --host。');
    }
    fail('未知的 start 参数：' + arg);
  }

  const config = loadConfig({ overrides });
  applyConfigEnv(config);
  const normalizedTarget = config.target;

  const existing = await locateService(config, overrides.port ?? null);
  let previousPid = null;
  if (existing && !force) {
    console.log(`hfut-ai v${VERSION}`);
    console.log(`本地代理已在运行：http://127.0.0.1:${existing.health.port}/v1（PID ${existing.health.pid}）`);
    console.log(`登录状态：${existing.health.loggedIn ? '已登录' : '等待登录'}`);
    console.log('如需重启，请先运行 hfut-ai stop，或使用 hfut-ai start --force。');
    return { shouldExit: true, code: 0 };
  }
  if (force) {
    const runningHealth = existing?.health ?? await getDaemonHealth(config.port);
    if (runningHealth) {
      const oldPort = runningHealth.port;
      const oldPid = runningHealth.pid;
      previousPid = oldPid;
      if (
        oldPort === config.port &&
        Number.isInteger(oldPid) &&
        oldPid > 1 &&
        oldPid !== process.pid &&
        oldPid === findListeningPid(oldPort)
      ) {
        try { process.kill(oldPid, 'SIGTERM'); } catch {}
        const stopDeadline = Date.now() + 4000;
        while (Date.now() < stopDeadline && (await getDaemonHealth(oldPort))) await sleep(120);
        if (findListeningPid(oldPort) === oldPid) {
          fail('无法停止正在运行的旧代理，请先手动执行 hfut-ai stop。');
        }
        clearState(config.dataDir, oldPid);
      }
    }
  }

  if (daemon) {
    const forwarded = args.filter((arg) => arg !== '--daemon' && arg !== '-d' && arg !== '--force');
    const { child, logPath } = startDetached(config, ['start', ...forwarded]);
    const deadline = Date.now() + 30000;
    let health = null;
    while (Date.now() < deadline && !health) {
      const probed = await probeHealth(config.port, 1000);
      if (
        probed &&
        probed.target === normalizedTarget &&
        probed.version === VERSION &&
        probed.pid !== previousPid &&
        (!child.pid || probed.pid === child.pid)
      ) {
        health = probed;
        break;
      }
      if (child.exitCode != null) break;
      await sleep(300);
    }
    if (!health) {
      fail(`后台启动失败，请查看日志：${logPath}`);
    }
    console.log(`hfut-ai v${VERSION}`);
    console.log(`后台代理已启动：http://127.0.0.1:${health.port}/v1（PID ${health.pid}）`);
    console.log(`本地控制台：http://127.0.0.1:${health.port}/login`);
    console.log(`日志：${logPath}`);
    return { shouldExit: true, code: 0 };
  }

  const session = new WebVpnSession({
    dataDir: config.dataDir,
    headless,
    gateway: config.gateway || gatewayBase(),
    target: normalizedTarget,
  });

  await session.ensureBrowser();

  const proxy = createLocalProxy({
    session,
    target: normalizedTarget,
    port: config.port,
    gateway: session.gateway,
    version: VERSION,
    bufferChat: config.bufferChat,
    chatOptions: { webRecovery: config.webRecovery },
    logRequests: config.logRequests,
    maxConcurrency: config.maxConcurrency,
    loginHoldMs: config.loginHoldMs,
    watchdogMs: config.watchdogMs,
  });
  const actualPort = await proxy.listen();

  const state = writeState(
    {
      pid: process.pid,
      port: actualPort,
      target: normalizedTarget,
      version: VERSION,
      launcher: process.env.HFUT_AI_LAUNCHER === 'magpie' ? 'magpie' : 'standalone',
    },
    config.dataDir
  );

  console.log(`hfut-ai v${VERSION}`);
  console.log(`本地代理已监听：http://127.0.0.1:${actualPort}`);
  console.log(`本地 Base URL：http://127.0.0.1:${actualPort}/v1`);
  console.log(`本地控制台：http://127.0.0.1:${actualPort}/login`);
  console.log(`代理目标：${normalizedTarget}`);
  console.log(`工具浏览器 profile：${session.profileDir}`);

  // 新启动的 Chrome 需要短暂恢复 profile 中的会话 Cookie，避免误判为未登录。
  let auth = { ok: false };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      auth = await session.checkAuth();
    } catch {
      auth = { ok: false };
    }
    if (auth.ok) break;
    if (attempt < 3) await sleep(400);
  }

  if (auth.ok) {
    console.log('已登录，后台无窗口运行中。');
  } else {
    console.log('尚未登录，正在打开学校登录窗口，请在浏览器窗口中正常登录（登录完成后窗口会自动关闭）…');
    session
      .startLoginWatcher({ quiet: false, timeoutMs: 0, manual: true })
      .catch((error) => console.error('登录流程出错：' + error.message));
  }
  console.log(
    '按 Ctrl+C 停止本地代理（后台无窗口浏览器保持运行以保留会话；用 hfut-ai stop 彻底关闭）。'
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearState(config.dataDir, state.pid);
    try {
      await proxy.close();
    } catch {}
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { shouldExit: false };
}

async function cmdOpen(args) {
  const config = loadConfig();
  applyConfigEnv(config);
  let headless = false;
  let input = null;
  for (const arg of args) {
    if (arg === '--no-window' || arg === '--headless') {
      headless = true;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    } else if (arg.startsWith('--')) {
      fail('未知的 open 参数：' + arg);
    } else if (!input) {
      input = arg;
    } else {
      fail('open 只接受一个 URL');
    }
  }
  if (!input) fail('用法：hfut-ai open <内网URL>');

  const session = new WebVpnSession({
    dataDir: config.dataDir,
    headless,
    gateway: config.gateway || gatewayBase(),
  });
  normalizeInputUrl(input);

  await session.ensureBrowser({ visible: true });
  let state = null;
  try {
    state = await session.checkAuth();
  } catch {
    state = { ok: false };
  }
  if (!state.ok) {
    console.log('尚未登录，正在打开学校登录窗口，请在浏览器窗口中完成登录…');
    await session.openLoginWindow();
    await session.waitUntilLoggedIn({});
    console.log('登录成功。');
  }

  const webvpnUrl = session.toWebvpnUrl(input);
  const page = await session.getUiPage({ create: true });
  await page.bringToFront().catch(() => {});
  await page.goto(webvpnUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  console.log(`已在工具浏览器中打开：${input}`);
  return { shouldExit: true, code: 0 };
}

async function cmdStatus(args) {
  const config = loadConfig();
  const opts = parsePortOnlyArgs('status', args, config);
  if (opts.help) {
    printHelp();
    return { shouldExit: true, code: 0 };
  }
  applyConfigEnv(config);
  const found = await locateService(config, opts.portExplicit ? opts.port : null);
  if (found) {
    const health = found.health;
    if (opts.json) {
      console.log(JSON.stringify({ ...health, launcher: found.state?.launcher || 'standalone' }, null, 2));
    } else {
      console.log(`hfut-ai v${health.version}（PID ${health.pid}，端口 ${health.port}）`);
      console.log(`学校登录：${health.loggedIn ? '已登录' : '未登录 / 已过期'}`);
      console.log(`浏览器模式：${health.browserMode}${health.loginPaused ? '（自动弹窗已暂停）' : ''}`);
      console.log(`本地 Base URL：http://127.0.0.1:${health.port}/v1`);
      if (health.concurrency) {
        console.log(`请求并发：${health.concurrency.active}/${health.concurrency.max}（排队 ${health.concurrency.queued}）`);
      }
      console.log(`控制台：http://127.0.0.1:${health.port}/login`);
    }
    return { shouldExit: true, code: health.loggedIn ? 0 : 1 };
  }

  const session = new WebVpnSession({ dataDir: config.dataDir, gateway: config.gateway || gatewayBase() });
  const running = await session.isRunning();
  if (!running) {
    if (opts.json) console.log(JSON.stringify({ ok: false, running: false, loggedIn: false }, null, 2));
    else console.log('工具浏览器未运行。运行 hfut-ai start 启动代理并打开登录窗口。');
    return { shouldExit: true, code: 1 };
  }
  const state = await session.checkAuth();
  if (opts.json) console.log(JSON.stringify({ ok: true, running: true, loggedIn: state.ok }, null, 2));
  else if (state.ok) console.log('已登录（代理未运行，可运行 hfut-ai start 启动）。');
  else console.log('尚未登录或会话已过期。运行 hfut-ai start 打开登录窗口。');
  return { shouldExit: true, code: state.ok ? 0 : 1 };
}

async function cmdUsage(args) {
  const config = loadConfig();
  let port = config.port;
  let portExplicit = false;
  let json = false;
  let apiKey = config.apiKey || null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      portExplicit = true;
      i = portOpt.next;
      continue;
    }
    const keyOpt = readOption(args, i, '--api-key');
    if (keyOpt) {
      apiKey = keyOpt.value.trim();
      i = keyOpt.next;
      continue;
    }
    fail(`未知的 usage 参数：${arg}`);
  }
  applyConfigEnv(config);
  const found = await locateService(config, portExplicit ? port : null);
  const activePort = found?.health?.port ?? port;
  const health = found?.health ?? await getDaemonHealth(activePort);
  if (!health) {
    fail(
      `本地 HFUT AI 代理未运行（127.0.0.1:${activePort}）。请先在 Magpie 中使用 HFUT AI，或运行 hfut-ai start。`
    );
  }
  if (!health.loggedIn) {
    await fetch(`http://127.0.0.1:${activePort}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
    fail('尚未登录学校统一认证，已在专用 Chrome 打开登录窗口，请登录后再运行 hfut-ai usage。');
  }
  const fetchUsagePath = async (pathname) => {
    try {
      return await fetchLocalJson(activePort, pathname);
    } catch (error) {
      if (error.status === 401 && error.type !== 'webvpn_auth_required' && apiKey) {
        return fetchLocalJson(activePort, pathname, { authorization: 'Bearer ' + apiKey });
      }
      throw error;
    }
  };
  const results = await Promise.allSettled([
    fetchUsagePath('/v2/billing/me'),
    fetchUsagePath('/v2/billing/me/usage-overview?days=30'),
    fetchUsagePath('/v2/my-models?page=-1'),
  ]);
  const [billing, overview, models] = results.map((item) =>
    item.status === 'fulfilled' ? item.value : null
  );
  if (!billing && !overview && !models) {
    const reason = results.find((item) => item.status === 'rejected')?.reason?.message;
    fail(reason || '平台暂时没有返回可用的额度数据。');
  }
  const report = buildUsageReport({ billing, overview, models });
  if (!report.plan) report.plan = 'AI4S 科研一体化平台';
  if (!billing) {
    const reason = results[0]?.reason?.message;
    if (reason) report.error = `今日额度暂时不可用：${reason}`;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return { shouldExit: true, code: 0 };
  }
  console.log('HFUT AI 用量');
  if (report.plan) console.log(`额度方案：${report.plan}`);
  for (const window of report.windows) {
    const text =
      window.display ||
      [window.name, window.amount != null && window.limit != null ? `${window.amount} / ${window.limit}` : null]
        .filter(Boolean)
        .join('：');
    const reset = window.resetsAt
      ? `（${new Date(window.resetsAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })} 重置）`
      : '';
    console.log(`- ${window.name}：${text}${reset}`);
  }
  if (report.error) console.log(`提示：${report.error}`);
  return { shouldExit: true, code: 0 };
}

async function cmdLogin(args) {
  const config = loadConfig();
  let platform = false;
  let timeoutMs = config.loginHoldMs > 0 ? config.loginHoldMs : 15 * 60 * 1000;
  let port = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    if (arg === '--platform') {
      platform = true;
      continue;
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      i = portOpt.next;
      continue;
    }
    const timeoutOpt = readOption(args, i, '--timeout');
    if (timeoutOpt) {
      timeoutMs = Math.max(1000, Number(timeoutOpt.value) || timeoutMs);
      i = timeoutOpt.next;
      continue;
    }
    fail('未知的 login 参数：' + arg);
  }
  applyConfigEnv(config);
  const found = await ensureService(config, port);
  const activePort = found.health.port;
  await fetch(`http://127.0.0.1:${activePort}/__hfut/${platform ? 'open-platform' : 'open-login'}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
  });
  console.log(platform ? '已请求打开 AI4S 平台窗口，请在专用 Chrome 中完成登录…' : '已打开专用 Chrome 登录窗口，请完成学校统一认证…');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeHealth(activePort, 1500);
    if (health?.loggedIn) {
      console.log('登录成功。');
      return { shouldExit: true, code: 0 };
    }
    if (health && !health.loginWindow && !health.loginPaused) {
      await fetch(`http://127.0.0.1:${activePort}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
    }
    await sleep(1000);
  }
  fail('等待登录超时。请检查专用 Chrome 窗口，或运行 hfut-ai doctor 排查。');
}

async function cmdModels(args) {
  const config = loadConfig();
  let apiKey = config.apiKey || null;
  let json = false;
  let port = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      i = portOpt.next;
      continue;
    }
    const keyOpt = readOption(args, i, '--api-key');
    if (keyOpt) {
      apiKey = keyOpt.value.trim();
      i = keyOpt.next;
      continue;
    }
    fail('未知的 models 参数：' + arg);
  }
  applyConfigEnv(config);
  if (!apiKey) {
    fail('缺少 AI4S API Key。请通过 --api-key 传入、设置 HFUT_AI_API_KEY，或运行 hfut-ai config set apiKey <密钥>。');
  }
  const found = await ensureService(config, port);
  const activePort = found.health.port;
  if (!found.health.loggedIn) {
    fail('学校登录已过期，请先运行 hfut-ai login 完成认证。');
  }
  const data = await fetchLocalJson(activePort, '/v1/models', {
    authorization: 'Bearer ' + apiKey,
  });
  const items = data?.data ?? data?.models;
  if (!Array.isArray(items)) fail('AI4S 模型列表格式异常。');
  const rows = items.map((item) => {
    const id = item?.id ?? item?.name;
    return { id, name: item?.name || item?.display_name || id, limit: modelLimits(id, item) };
  });
  if (json) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log(`HFUT AI 可用模型（${rows.length} 个，Base URL：http://127.0.0.1:${activePort}/v1）`);
    for (const row of rows) {
      console.log(`- ${row.id}：上下文 ${row.limit.context} / 输出 ${row.limit.output}`);
    }
  }
  return { shouldExit: true, code: 0 };
}

async function cmdDoctor(args) {
  const config = loadConfig();
  let checkNetwork = false;
  let apiKey = config.apiKey || null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    if (arg === '--network') {
      checkNetwork = true;
      continue;
    }
    const keyOpt = readOption(args, i, '--api-key');
    if (keyOpt) {
      apiKey = keyOpt.value.trim();
      i = keyOpt.next;
      continue;
    }
    fail('未知的 doctor 参数：' + arg);
  }
  applyConfigEnv(config);
  let failures = 0;
  const check = (ok, label, detail) => {
    console.log(`${ok ? '[OK]  ' : '[FAIL]'} ${label}${detail ? ' — ' + detail : ''}`);
    if (!ok) failures += 1;
  };
  const warn = (label, detail) => console.log(`[WARN] ${label}${detail ? ' — ' + detail : ''}`);

  console.log(`hfut-ai v${VERSION} 诊断（${process.platform} / ${process.arch}，Node ${process.version}）`);
  const [major] = process.versions.node.split('.').map(Number);
  check(major >= 22, 'Node.js 版本 >= 22', major >= 22 ? process.version : '请升级到 Node.js 22 或更高版本');

  try {
    const chrome = findChrome(config.chromePath ? { HFUT_AI_CHROME_PATH: config.chromePath } : process.env);
    check(true, 'Chrome / Chromium', chrome);
  } catch (error) {
    check(false, 'Chrome / Chromium', error.message);
  }

  try {
    fs.accessSync(config.dataDir, fs.constants.W_OK);
    check(true, '数据目录可写', config.dataDir);
  } catch {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      check(true, '数据目录已创建', config.dataDir);
    } catch (error) {
      check(false, '数据目录可写', error.message);
    }
  }

  const found = await locateService(config, null);
  if (found) {
    const health = found.health;
    check(true, '本地代理', `http://127.0.0.1:${health.port}/v1（PID ${health.pid}，v${health.version}）`);
    check(health.loggedIn, '学校登录态', health.loggedIn ? '已登录' : '未登录，请运行 hfut-ai login');
    if (health.version !== VERSION) warn('代理版本与 CLI 不一致', `运行 hfut-ai stop 后重新启动`);
    if (apiKey && health.loggedIn) {
      try {
        const data = await fetchLocalJson(health.port, '/v1/models', { authorization: 'Bearer ' + apiKey });
        const count = (data?.data ?? data?.models ?? []).length;
        check(count > 0, 'AI4S API Key', `有效，返回 ${count} 个模型（密钥未显示）`);
      } catch (error) {
        check(false, 'AI4S API Key', error.message);
      }
    }
  } else {
    const mismatched = await probeHealth(config.port, 800);
    if (mismatched) {
      warn(
        '端口上的 HFUT AI 实例与当前配置不匹配',
        `端口 ${config.port} 运行着 v${mismatched.version}（目标 ${mismatched.target}），请运行 hfut-ai stop 后重新启动`
      );
    } else if (findListeningPid(config.port)) {
      warn('端口上有其他服务', `端口 ${config.port} 已被其他进程占用，请用 --port 或 config set port 换端口`);
    }
    check(false, '本地代理', `未运行，请运行 hfut-ai start --daemon 启动`);
  }

  if (checkNetwork) {
    const gateway = config.gateway || gatewayBase();
    try {
      const response = await fetch(gateway + '/user/info', {
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      check(response.status < 500, '学校网关连通性', `${gateway} -> HTTP ${response.status}`);
    } catch (error) {
      check(false, '学校网关连通性', `${gateway} 无法访问（${error.message}）；请确认已连接校园网`);
    }
  } else {
    warn('学校网关连通性', '已跳过（加 --network 检查，需连接校园网）');
  }

  console.log(failures ? `\n发现 ${failures} 项问题，请按上面提示修复。` : '\n基础检查全部通过。');
  return { shouldExit: true, code: failures ? 1 : 0 };
}

async function cmdLogs(args) {
  const config = loadConfig();
  let lines = 80;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    const linesOpt = readOption(args, i, '--lines') || readOption(args, i, '-n');
    if (linesOpt) {
      lines = Math.max(1, Math.min(2000, Number(linesOpt.value) || 80));
      i = linesOpt.next;
      continue;
    }
    fail('未知的 logs 参数：' + arg);
  }
  const logPath = path.join(config.dataDir, 'daemon.log');
  if (!fs.existsSync(logPath)) {
    console.log(`暂无后台日志：${logPath}`);
    return { shouldExit: true, code: 0 };
  }
  const text = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
  console.log(redactLogText(text.slice(-lines).join('\n')));
  return { shouldExit: true, code: 0 };
}

async function cmdConfig(args) {
  const config = loadConfig();
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log('用法：hfut-ai config show|get <键>|set <键> <值>|unset <键>|path');
    console.log('可配置项：');
    for (const [key, desc] of Object.entries(CONFIG_KEYS)) console.log(`  ${key}：${desc}`);
    return { shouldExit: true, code: 0 };
  }
  if (sub === 'path') {
    console.log(config.configFile);
    return { shouldExit: true, code: 0 };
  }
  if (sub === 'show') {
    console.log(JSON.stringify(describeConfig(config), null, 2));
    return { shouldExit: true, code: 0 };
  }
  if (sub === 'get') {
    const key = rest[0];
    if (!Object.hasOwn(CONFIG_KEYS, key)) fail(`未知配置项：${key}`);
    const value = key === 'apiKey' && config.apiKey ? '<已设置>' : config[key];
    console.log(value === undefined || value === null ? '(未设置)' : String(value));
    return { shouldExit: true, code: 0 };
  }
  if (sub === 'set' || sub === 'unset') {
    const key = rest[0];
    if (!key) fail(`用法：hfut-ai config ${sub} <键> [值]`);
    const value = sub === 'unset' ? undefined : rest.slice(1).join(' ');
    if (sub === 'set' && value === '') fail('请提供配置值');
    writeConfigFile({ [key]: value }, { dataDir: config.dataDir });
    console.log(`${sub === 'unset' ? '已清除' : '已设置'} ${key}（写入 ${config.configFile}）`);
    if (['port', 'target', 'gateway', 'chromePath', 'bufferChat', 'webRecovery', 'maxConcurrency', 'loginHoldMs', 'watchdogMs'].includes(key)) {
      const restartCmd = process.platform === 'win32'
        ? 'hfut-ai stop; hfut-ai start --daemon'
        : 'hfut-ai stop && hfut-ai start --daemon';
      console.log(`此配置在下次启动代理时生效；如需立即生效，请运行 ${restartCmd}。`);
    }
    return { shouldExit: true, code: 0 };
  }
  fail(`未知的 config 子命令：${sub}`);
}

async function cmdLogout() {
  const config = loadConfig();
  applyConfigEnv(config);
  const session = new WebVpnSession({ dataDir: config.dataDir, gateway: config.gateway || gatewayBase() });
  await session.logout();
  console.log('已清除本工具 Chrome profile 中的登录状态（不影响日常使用的 Chrome）。');
  return { shouldExit: true, code: 0 };
}

async function cmdStop(args) {
  const config = loadConfig();
  const opts = parsePortOnlyArgs('stop', args, config);
  if (opts.help) {
    printHelp();
    return { shouldExit: true, code: 0 };
  }
  applyConfigEnv(config);
  const found = await locateService(config, opts.portExplicit ? opts.port : null);
  const port = found?.health?.port ?? opts.port;
  let daemonStopped = false;
  const health = found?.health ?? await getDaemonHealth(port);
  if (health) {
    const pid = health.pid;
    if (health.port !== port || typeof health.loggedIn !== 'boolean' ||
        !health.target || !health.version || pid !== findListeningPid(port) ||
        !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      fail('无法确认端口上的 HFUT AI 进程，未停止任何服务。');
    }
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (await getDaemonHealth(port))) await sleep(120);
    if (findListeningPid(port) === pid) fail('本地代理尚未退出，请稍后重试。');
    clearState(config.dataDir, pid);
    daemonStopped = true;
  } else {
    clearState(config.dataDir);
  }
  const session = new WebVpnSession({ dataDir: config.dataDir, gateway: config.gateway || gatewayBase() });
  const closed = await session.closeBrowser();
  if (daemonStopped) console.log('已停止本地代理。');
  if (closed) console.log('已关闭工具专用 Chrome 浏览器。');
  if (!daemonStopped && !closed) console.log('本地代理和工具专用 Chrome 浏览器均未运行。');
  return { shouldExit: true, code: 0 };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return { shouldExit: true, code: 0 };
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(`hfut-ai v${VERSION}`);
    return { shouldExit: true, code: 0 };
  }
  if (command === 'start' || command === 'serve') return cmdStart(rest);
  if (command === 'login') return cmdLogin(rest);
  if (command === 'open') return cmdOpen(rest);
  if (command === 'status' || command === 'check') return cmdStatus(rest);
  if (command === 'models') return cmdModels(rest);
  if (command === 'usage' || command === 'quota') return cmdUsage(rest);
  if (command === 'doctor') return cmdDoctor(rest);
  if (command === 'logs') return cmdLogs(rest);
  if (command === 'config') return cmdConfig(rest);
  if (command === 'logout') return cmdLogout();
  if (command === 'stop') return cmdStop(rest);
  fail(`未知命令：${command}\n运行 hfut-ai --help 查看用法。`);
}

main()
  .then((result) => {
    if (result?.shouldExit) {
      const code = result.code ?? 0;
      process.exitCode = code;
      setTimeout(() => process.exit(code), 50).unref();
    }
  })
  .catch((error) => {
    console.error(error?.message || String(error));
    const code = error?.exitCode || 1;
    process.exitCode = code;
    setTimeout(() => process.exit(code), 50).unref();
  });
