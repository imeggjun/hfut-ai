// Magpie / OpenCode 供应商插件入口。
// 插件只负责把 Magpie 的请求转给本机 HFUT AI 代理；真实登录发生在工具管理的 Chrome 窗口里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from './paths.mjs';
import { applyConfigToEnv, loadConfig } from './config.mjs';
import { isPidAlive, readState } from './state.mjs';


const DEFAULT_PORT = 8787;
const DEFAULT_TARGET = 'http://172.31.243.207';
const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sleepOrAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveOptions(options = {}) {
  const overrides = {};
  if (options.port !== undefined) overrides.port = options.port;
  if (options.target !== undefined) overrides.target = options.target;
  if (options.gateway !== undefined) overrides.gateway = options.gateway;
  if (options.nodePath !== undefined) overrides.nodePath = options.nodePath;
  if (options.chromePath !== undefined) overrides.chromePath = options.chromePath;
  if (options.bufferChat !== undefined) overrides.bufferChat = options.bufferChat;
  if (options.webRecovery !== undefined) overrides.webRecovery = options.webRecovery;
  if (options.maxConcurrency !== undefined) overrides.maxConcurrency = options.maxConcurrency;
  if (options.loginHoldMs !== undefined) overrides.loginHoldMs = options.loginHoldMs;
  if (options.watchdogMs !== undefined) overrides.watchdogMs = options.watchdogMs;
  if (options.logRequests !== undefined) overrides.logRequests = options.logRequests;

  const config = loadConfig({ dataDir: options.dataDir, env: process.env, overrides });
  let port = config.port;
  const hasExplicitPort =
    options.port !== undefined ||
    Boolean(process.env.HFUT_AI_PORT) ||
    Boolean(process.env.HFUT_WEBVPN_PORT);
  if (!hasExplicitPort) {
    const state = readState(config.dataDir);
    if (
      state &&
      isPidAlive(state.pid) &&
      state.target === config.target &&
      state.version === PLUGIN_VERSION
    ) {
      port = state.port;
    }
  }
  return {
    ...config,
    port,
    base: `http://127.0.0.1:${port}`,
  };
}

function findNode(options = {}, cfg = {}) {
  const candidates = [
    options.nodePath,
    cfg.nodePath,
    process.env.HFUT_AI_NODE,
    process.env.HFUT_WEBVPN_NODE,
    /^node(?:\.exe)?$/i.test(path.basename(process.execPath)) && process.execPath,
    globalThis.Bun?.which?.('node'),
    ...['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']
      .map(name => Object.keys(process.env).find(key => key.toLowerCase() === name.toLowerCase()))
      .map(key => key && process.env[key])
      .filter(Boolean).map(dir => path.join(dir, 'nodejs', 'node.exe')),
    '/opt/homebrew/bin/node',
    '/opt/homebrew/opt/node@22/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
    path.join(os.homedir(), '.local', 'bin', 'node'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  if (process.platform === 'win32') throw new Error('找不到 Node.js 22+，请用 HFUT_AI_NODE 指定 node.exe 的完整路径。');
  const which = spawnSync('/usr/bin/which', ['node'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${process.env.PATH || ''}:/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin`,
    },
  });
  const found = String(which.stdout || '').trim();
  if (found && fs.existsSync(found)) return found;
  throw new Error('找不到 Node.js 22+。请安装 Node.js，或把可执行文件路径写到 HFUT_AI_NODE 环境变量。');
}

function findCli() {
  const bundled = fileURLToPath(new URL('../bin/hfut-ai.mjs', import.meta.url));
  if (fs.existsSync(bundled)) return bundled;
  const global = globalThis.Bun?.which?.('hfut-ai') || globalThis.Bun?.which?.('hfut-webvpn');
  if (global) return global;
  throw new Error('找不到 hfut-ai 命令行入口，请重新安装插件（npm 包应包含 bin/hfut-ai.mjs）。');
}

export function createDaemon(options = {}) {
  const cfg = resolveOptions(options);

  let starting = null;

  async function getHealth() {
    let response;
    try {
      response = await fetch(cfg.base + '/__hfut/status', {
        redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(2000),
      });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED' || error.code === 'ECONNREFUSED') return null;
      throw new Error('无法确认本机代理状态，请检查端口 ' + cfg.port);
    }
    const state = await response.json().catch(() => null);
    if (!response.ok || state?.ok !== true || typeof state.loggedIn !== 'boolean' ||
        state.port !== cfg.port || state.target !== cfg.target) {
      throw new Error('本机端口 ' + cfg.port + ' 的服务或目标不匹配，已停止请求。');
    }
    if (state.version !== PLUGIN_VERSION) {
      throw new Error('本机代理版本不匹配，请先停止旧版 HFUT AI 代理。');
    }
    return state;
  }

  async function ensureDaemon() {
    const health = await getHealth();
    if (health) return health;
    if (!starting) {
      starting = (async () => {
        const node = findNode(options, cfg);
        const cli = findCli();
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        const logPath = path.join(cfg.dataDir, 'daemon.log');
        const logFd = fs.openSync(logPath, 'a', 0o600);
        const env = applyConfigToEnv(cfg, process.env);
        env.HFUT_AI_LAUNCHER = 'magpie';
        const args = [cli, 'start', '--target', cfg.target, '--port', String(cfg.port)];
        let child;
        try {
          child = spawn(node, args, {
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env,
          });
        } finally {
          try {
            fs.closeSync(logFd);
          } catch {}
        }
        child.unref();
        let exitInfo = null;
        child.once('error', () => { exitInfo = { code: '无法启动 Node.js' }; });
        child.once('exit', (code, signal) => {
          exitInfo = { code, signal };
        });

        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          await sleep(300);
          const ready = await getHealth();
          if (ready) return ready;
          if (exitInfo) {
            await sleep(300);
            const late = await getHealth();
            if (late) return late;
            throw new Error(
              `本地 HFUT AI 代理启动失败（退出码 ${exitInfo.code ?? exitInfo.signal}）。` +
                `请先在终端运行 "node ${cli} start --port ${cfg.port} --target ${cfg.target}" 查看原因。` +
                `启动日志：${logPath}`
            );
          }
        }
        throw new Error(
          `等待本地 HFUT AI 代理启动超时（端口 ${cfg.port}）。` +
            `请检查是否已有 Chrome 占用工具 profile，或先在终端运行 "node ${cli} start --port ${cfg.port}"。` +
            `启动日志：${logPath}`
        );
      })().finally(() => {
        starting = null;
      });
    }
    return starting;
  }

  async function waitForLoggedIn(signal) {
    const deadline = Date.now() + 15 * 60 * 1000;
    let failures = 0;
    while (Date.now() < deadline && !signal?.aborted) {
      const health = await getHealth();
      if (health) {
        failures = 0;
        if (health.loggedIn) return health;
        if (health.loginPaused) return null;
      } else {
        failures += 1;
        if (failures >= 3) throw new Error('登录期间本机代理已停止。');
      }
      await sleepOrAbort(750, signal);
    }
    return null;
  }

  return { base: cfg.base, getHealth, ensureDaemon, waitForLoggedIn };
}
