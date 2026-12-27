// 独立运行与 Magpie 插件共用的配置层。
// 优先级：命令行覆盖 > 环境变量 > dataDir/config.json > 内置默认值。
import fs from 'node:fs';
import path from 'node:path';
import { defaultDataDir } from './paths.mjs';
import { DEFAULT_PORT, DEFAULT_TARGET, normalizeInputUrl } from './wengine.mjs';

export const CONFIG_FILE = 'config.json';

export const CONFIG_KEYS = Object.freeze({
  port: '本地代理端口（1-65535）',
  target: 'AI4S 平台内网目标地址',
  gateway: '学校 WebVPN 网关地址（留空则自动识别）',
  chromePath: 'Chrome / Chromium 可执行文件路径',
  nodePath: 'Node.js 22+ 可执行文件路径',
  bufferChat: '是否缓冲完整 chat/completions 响应以保证工具调用完整（true/false）',
  webRecovery: '是否允许网页工具 400 时降级恢复（true/false）',
  maxConcurrency: '本地代理同时处理的最大请求数（1-16）',
  loginHoldMs: '登录过期时挂起等待的最大毫秒数（0 表示立即返回 401）',
  watchdogMs: '浏览器断连自动恢复检查间隔毫秒数（0 表示关闭）',
  logRequests: '是否输出请求日志（true/false）',
  apiKey: '可选：AI4S API Key（仅在你主动写入配置时使用，文件权限 0600）',
});

function fail(message) {
  const error = new Error(message);
  error.exitCode = 1;
  throw error;
}

function parseBool(value, label) {
  if (typeof value === 'boolean') return value;
  if (value == null) return undefined;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(text)) return false;
  fail(`${label} 需要布尔值（true/false），收到：${value}`);
}

function parseInteger(value, label, min, max) {
  if (value == null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    fail(`${label} 需要 ${min}-${max} 之间的整数，收到：${value}`);
  }
  return number;
}

function parseString(value, label) {
  if (value == null) return undefined;
  if (typeof value !== 'string') fail(`${label} 需要字符串`);
  const text = value.trim();
  return text || undefined;
}

export function configPath(dataDir = defaultDataDir()) {
  return path.join(dataDir, CONFIG_FILE);
}

export function readConfigFile(dataDir = defaultDataDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(dataDir), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizePatch(key, value) {
  if (!Object.hasOwn(CONFIG_KEYS, key)) fail(`未知配置项：${key}`);
  switch (key) {
    case 'port': return parseInteger(value, 'port', 1, 65535);
    case 'maxConcurrency': return parseInteger(value, 'maxConcurrency', 1, 16);
    case 'loginHoldMs': return parseInteger(value, 'loginHoldMs', 0, 3600000);
    case 'watchdogMs': return parseInteger(value, 'watchdogMs', 0, 3600000);
    case 'bufferChat':
    case 'webRecovery':
    case 'logRequests': return parseBool(value, key);
    case 'apiKey': {
      const text = parseString(value, 'apiKey');
      if (text && (!/^[!-~]+$/.test(text) || /^Bearer\s/i.test(text))) {
        fail('apiKey 需要密钥本身（不要加 Bearer 前缀，不能含空白或控制字符）');
      }
      return text;
    }
    default: return parseString(value, key);
  }
}

export function writeConfigFile(patch, { dataDir = defaultDataDir() } = {}) {
  const next = readConfigFile(dataDir);
  for (const [key, value] of Object.entries(patch || {})) {
    const normalized = normalizePatch(key, value);
    if (normalized === undefined) delete next[key];
    else next[key] = normalized;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const file = configPath(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  return next;
}

export function loadConfig({ dataDir, env = process.env, overrides = {} } = {}) {
  const resolvedDataDir = dataDir || defaultDataDir(env);
  const file = readConfigFile(resolvedDataDir);
  const pick = (key, envNames, fallback) => {
    if (overrides[key] !== undefined) return overrides[key];
    for (const name of envNames) {
      if (env[name] !== undefined && env[name] !== '') return env[name];
    }
    if (file[key] !== undefined) return file[key];
    return fallback;
  };

  const port = parseInteger(pick('port', ['HFUT_AI_PORT', 'HFUT_WEBVPN_PORT'], DEFAULT_PORT), 'port', 1, 65535);
  const target = normalizeInputUrl(
    pick('target', ['HFUT_AI_TARGET', 'HFUT_WEBVPN_TARGET'], DEFAULT_TARGET)
  ).href;
  const gateway = parseString(
    pick('gateway', ['HFUT_AI_GATEWAY', 'HFUT_WEBVPN_GATEWAY'], null), 'gateway'
  );
  const chromePath = parseString(
    pick('chromePath', ['HFUT_AI_CHROME_PATH', 'HFUT_WEBVPN_CHROME_PATH'], null), 'chromePath'
  );
  const nodePath = parseString(
    pick('nodePath', ['HFUT_AI_NODE', 'HFUT_WEBVPN_NODE'], null), 'nodePath'
  );
  const bufferChat = parseBool(pick('bufferChat', ['HFUT_AI_BUFFER_CHAT'], true), 'bufferChat');
  const webRecovery = parseBool(pick('webRecovery', ['HFUT_AI_WEB_RECOVERY'], false), 'webRecovery');
  const maxConcurrency = parseInteger(
    pick('maxConcurrency', ['HFUT_AI_MAX_CONCURRENCY'], 4), 'maxConcurrency', 1, 16
  );
  const loginHoldMs = parseInteger(
    pick('loginHoldMs', ['HFUT_AI_LOGIN_HOLD_MS'], 0), 'loginHoldMs', 0, 3600000
  );
  const watchdogMs = parseInteger(
    pick('watchdogMs', ['HFUT_AI_WATCHDOG_MS'], 30000), 'watchdogMs', 0, 3600000
  );
  const logRequests = parseBool(
    pick('logRequests', ['HFUT_AI_LOG', 'HFUT_WEBVPN_LOG'], true), 'logRequests'
  );
  const apiKey = parseString(pick('apiKey', ['HFUT_AI_API_KEY'], null), 'apiKey');

  return {
    dataDir: resolvedDataDir,
    configFile: configPath(resolvedDataDir),
    port,
    target,
    gateway,
    chromePath,
    nodePath,
    bufferChat,
    webRecovery,
    maxConcurrency,
    loginHoldMs,
    watchdogMs,
    logRequests,
    apiKey,
  };
}

export function describeConfig(config) {
  const { apiKey, ...rest } = config;
  return { ...rest, apiKey: apiKey ? '<已设置>' : null };
}

export function applyConfigToEnv(config, env = process.env) {
  const next = { ...env };
  next.HFUT_AI_DATA_DIR = config.dataDir;
  next.HFUT_AI_PORT = String(config.port);
  next.HFUT_AI_TARGET = config.target;
  if (config.gateway) next.HFUT_AI_GATEWAY = config.gateway;
  if (config.chromePath) next.HFUT_AI_CHROME_PATH = config.chromePath;
  if (config.nodePath) next.HFUT_AI_NODE = config.nodePath;
  next.HFUT_AI_BUFFER_CHAT = config.bufferChat ? '1' : '0';
  next.HFUT_AI_WEB_RECOVERY = config.webRecovery ? '1' : '0';
  next.HFUT_AI_LOG = config.logRequests ? '1' : '0';
  next.HFUT_AI_MAX_CONCURRENCY = String(config.maxConcurrency);
  next.HFUT_AI_LOGIN_HOLD_MS = String(config.loginHoldMs);
  next.HFUT_AI_WATCHDOG_MS = String(config.watchdogMs);
  if (config.apiKey) next.HFUT_AI_API_KEY = config.apiKey;
  return next;
}
