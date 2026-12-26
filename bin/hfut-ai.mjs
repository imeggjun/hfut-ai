#!/usr/bin/env node
// HFUT AI：合肥工业大学 AI4S 平台本地助手（网瑞达 Wengine 网关）
// 正常浏览器登录窗口 + 仅监听 127.0.0.1 的本地反向代理。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WebVpnSession, defaultDataDir } from '../src/session.mjs';
import { createLocalProxy } from '../src/proxy.mjs';
import { buildUsageReport } from '../src/platform.mjs';
import {
  DEFAULT_PORT,
  DEFAULT_TARGET,
  gatewayBase,
  normalizeInputUrl,
} from '../src/wengine.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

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

用法:
  hfut-ai start [--target <URL>] [--port <端口>] [--no-window]
      后台无窗口启动本地反向代理；只有需要登录时才弹出真实 Chrome 窗口，登录完成后自动收起。
      --target      内网目标，默认 ${DEFAULT_TARGET}
      --port        本地端口，默认 ${DEFAULT_PORT}
      --no-window   强制无窗口模式（仅用于自动化测试；正常登录请勿使用）
      本地 Base URL 填：http://127.0.0.1:<端口>/v1
      示例：hfut-ai start --target http://172.31.243.207 --port 8787

  hfut-ai open <内网URL>
      在可见的工具浏览器窗口中打开经网关转换后的页面（需要时先弹出登录窗口）。
      示例：hfut-ai open http://172.31.243.207

  hfut-ai status
      检查工具浏览器里的登录是否有效。

  hfut-ai usage [--json] [--port <端口>]
      通过正在运行的本地代理读取平台每日额度、今日用量、近 30 天用量和分模型用量。

  hfut-ai logout
      清除工具专用 Chrome profile 里的登录状态（不影响日常 Chrome）。

  hfut-ai stop [--port <端口>]
      关闭正在运行的本地代理和后台工具浏览器（保留 profile 目录）。

环境变量:
  HFUT_AI_DATA_DIR     工具数据目录（默认 ~/.local/share/hfut-ai）
  HFUT_AI_CHROME_PATH  指定 Chrome 可执行文件路径
  HFUT_AI_LOG=0        关闭代理请求日志
  HFUT_AI_GATEWAY      覆盖学校网关地址（测试/自部署用）

会话过期时：本地代理返回 401（type: webvpn_auth_required），同时自动切回/打开登录窗口；
登录成功后窗口会自动关闭并恢复后台无窗口模式，下一次请求即可继续使用；
如果你手动关闭了登录窗口，自动弹出会暂停，重新点击登录或运行 hfut-ai open 才会再次打开。`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getDaemonHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__hfut/status`, {
      cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.ok === true ? data : null;
  } catch {
    return null;
  }
}

function findListeningPid(port) {
  try {
    if (process.platform === 'win32') {
      const netstat = path.join(process.env.SystemRoot, 'System32', 'netstat.exe');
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
      '/usr/sbin/lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      { encoding: 'utf8', timeout: 2000 }
    );
    const pid = Number(String(found.stdout || '').trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

async function fetchLocalJson(port, pathname) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    cache: 'no-store',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {}
  if (!response.ok) {
    const message = data?.error?.message || `本地代理返回 HTTP ${response.status}`;
    throw new Error(String(message).slice(0, 300));
  }
  return data;
}

function parsePortOnlyArgs(command, args) {
  let port = parsePort(process.env.HFUT_AI_PORT || process.env.HFUT_WEBVPN_PORT, DEFAULT_PORT);
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true, port, json };
    if (arg === '--json' && command === 'usage') {
      json = true;
      continue;
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      i = portOpt.next;
      continue;
    }
    fail(`未知的 ${command} 参数：${arg}`);
  }
  return { help: false, port, json };
}

async function cmdStart(args) {
  let port = parsePort(process.env.HFUT_AI_PORT || process.env.HFUT_WEBVPN_PORT, DEFAULT_PORT);
  let target = process.env.HFUT_AI_TARGET || process.env.HFUT_WEBVPN_TARGET || DEFAULT_TARGET;
  let headless = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return { shouldExit: true, code: 0 };
    }
    const portOpt = readOption(args, i, '--port') || readOption(args, i, '-p');
    if (portOpt) {
      port = parsePort(portOpt.value);
      i = portOpt.next;
      continue;
    }
    const targetOpt = readOption(args, i, '--target');
    if (targetOpt) {
      target = targetOpt.value;
      i = targetOpt.next;
      continue;
    }
    if (arg === '--no-window' || arg === '--headless') {
      headless = true;
      continue;
    }
    if (arg === '--host' || arg.startsWith('--host=')) {
      fail('为了安全，代理只允许监听 127.0.0.1，不支持 --host。');
    }
    fail('未知的 start 参数：' + arg);
  }

  const normalizedTarget = normalizeInputUrl(target).href;
  const session = new WebVpnSession({
    dataDir: defaultDataDir(),
    headless,
    gateway: gatewayBase(),
    target: normalizedTarget,
  });

  await session.ensureBrowser();

  const proxy = createLocalProxy({
    session,
    target: normalizedTarget,
    port,
    gateway: session.gateway,
    version: VERSION,
  });
  const actualPort = await proxy.listen();

  console.log(`hfut-ai v${VERSION}`);
  console.log(`本地代理已监听：http://127.0.0.1:${actualPort}`);
  console.log(`本地 Base URL：http://127.0.0.1:${actualPort}/v1`);
  console.log(`代理目标：${normalizedTarget}`);
  console.log(`工具浏览器 profile：${session.profileDir}`);

  let state = null;
  try {
    state = await session.checkAuth();
  } catch {
    state = { ok: false };
  }

  if (state.ok) {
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

  const shutdown = async () => {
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
    dataDir: defaultDataDir(),
    headless,
    gateway: gatewayBase(),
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

async function cmdStatus() {
  const session = new WebVpnSession({ dataDir: defaultDataDir(), gateway: gatewayBase() });
  const running = await session.isRunning();
  if (!running) {
    console.log('工具浏览器未运行。运行 hfut-ai start 打开登录窗口。');
    return { shouldExit: true, code: 1 };
  }
  const state = await session.checkAuth();
  if (state.ok) {
    console.log('已登录。');
    return { shouldExit: true, code: 0 };
  }
  console.log('尚未登录或会话已过期。运行 hfut-ai start 打开登录窗口。');
  return { shouldExit: true, code: 1 };
}

async function cmdUsage(args) {
  const opts = parsePortOnlyArgs('usage', args);
  if (opts.help) {
    printHelp();
    return { shouldExit: true, code: 0 };
  }
  const health = await getDaemonHealth(opts.port);
  if (!health) {
    fail(
      `本地 HFUT AI 代理未运行（127.0.0.1:${opts.port}）。请先在 Magpie 中使用 HFUT AI，或运行 hfut-ai start。`
    );
  }
  if (!health.loggedIn) {
    await fetch(`http://127.0.0.1:${opts.port}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
    fail('尚未登录学校统一认证，已在专用 Chrome 打开登录窗口，请登录后再运行 hfut-ai usage。');
  }
  const results = await Promise.allSettled([
    fetchLocalJson(opts.port, '/v2/billing/me'),
    fetchLocalJson(opts.port, '/v2/billing/me/usage-overview?days=30'),
    fetchLocalJson(opts.port, '/v2/my-models?page=-1'),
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
  if (opts.json) {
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
      ? `（${new Date(window.resetsAt).toLocaleString('zh-CN', { hour12: false })} 重置）`
      : '';
    console.log(`- ${window.name}：${text}${reset}`);
  }
  if (report.error) console.log(`提示：${report.error}`);
  return { shouldExit: true, code: 0 };
}

async function cmdLogout() {
  const session = new WebVpnSession({ dataDir: defaultDataDir(), gateway: gatewayBase() });
  await session.logout();
  console.log('已清除本工具 Chrome profile 中的登录状态（不影响日常使用的 Chrome）。');
  return { shouldExit: true, code: 0 };
}

async function cmdStop(args) {
  const opts = parsePortOnlyArgs('stop', args);
  if (opts.help) {
    printHelp();
    return { shouldExit: true, code: 0 };
  }
  let daemonStopped = false;
  const health = await getDaemonHealth(opts.port);
  if (health) {
    const pid = health.pid;
    if (health.port !== opts.port || typeof health.loggedIn !== 'boolean' ||
        !health.target || !health.version || pid !== findListeningPid(opts.port) ||
        !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      fail('无法确认端口上的 HFUT AI 进程，未停止任何服务。');
    }
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (await getDaemonHealth(opts.port))) await sleep(120);
    if (findListeningPid(opts.port) === pid) fail('本地代理尚未退出，请稍后重试。');
    daemonStopped = true;
  }
  const session = new WebVpnSession({ dataDir: defaultDataDir(), gateway: gatewayBase() });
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
  if (command === 'open') return cmdOpen(rest);
  if (command === 'status' || command === 'check') return cmdStatus();
  if (command === 'usage' || command === 'quota') return cmdUsage(rest);
  if (command === 'logout') return cmdLogout();
  if (command === 'stop') return cmdStop(rest);
  fail(`未知命令：${command}\n运行 hfut-ai --help 查看用法。`);
}

main()
  .then((result) => {
    if (result?.shouldExit) process.exit(result.code ?? 0);
  })
  .catch((error) => {
    console.error(error?.message || String(error));
    process.exit(error?.exitCode || 1);
  });
