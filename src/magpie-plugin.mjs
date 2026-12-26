// Magpie / OpenCode 供应商插件入口。
// 插件只负责把 Magpie 的请求转给本机 HFUT AI 代理；真实登录发生在工具管理的 Chrome 窗口里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildUsageReport } from './platform.mjs';

const PROVIDER_ID = 'hfut-ai';
const DEFAULT_PORT = 8787;
const DEFAULT_TARGET = 'http://172.31.243.207';
const ACCOUNT_ID = 'hfut-ai';
const PLACEHOLDER_KEY = 'local-browser-session';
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
  const rawPort = options.port ?? process.env.HFUT_AI_PORT ?? process.env.HFUT_WEBVPN_PORT ?? DEFAULT_PORT;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('HFUT AI 插件端口无效：需要 1-65535 之间的整数');
  }
  let target = String(
    options.target ?? process.env.HFUT_AI_TARGET ?? process.env.HFUT_WEBVPN_TARGET ?? DEFAULT_TARGET
  );
  try {
    target = new URL(target).href;
  } catch {}
  const gateway = options.gateway ?? process.env.HFUT_AI_GATEWAY ?? process.env.HFUT_WEBVPN_GATEWAY;
  const configuredDataDir =
    options.dataDir ?? process.env.HFUT_AI_DATA_DIR ?? process.env.HFUT_WEBVPN_DATA_DIR;
  let dataDir = configuredDataDir;
  if (!dataDir) {
    const preferred = path.join(os.homedir(), '.local', 'share', 'hfut-ai');
    const legacy = path.join(os.homedir(), '.local', 'share', 'hfut-webvpn');
    dataDir = fs.existsSync(preferred) || !fs.existsSync(legacy) ? preferred : legacy;
  }
  return { port, target, gateway, dataDir, base: `http://127.0.0.1:${port}` };
}

function findNode(options = {}) {
  const candidates = [
    options.nodePath,
    process.env.HFUT_AI_NODE,
    process.env.HFUT_WEBVPN_NODE,
    globalThis.Bun?.which?.('node'),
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

function createPlugin(options = {}, pluginInput = {}) {
  const cfg = resolveOptions(options);
  const canUseActions = pluginInput?.magpie?.cardActions === true;
  let starting = null;
  let modelsInFlight = null;
  let lastKnownModels = null;
  let usageUnsupportedUntil = 0;
  let usageUnsupportedReason = null;

  async function getHealth() {
    try {
      const res = await fetch(`${cfg.base}/__hfut/status`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data?.ok === true ? data : null;
    } catch {
      return null;
    }
  }

  async function stopStaleDaemon(health) {
    let pid = Number(health?.pid);
    if (!Number.isInteger(pid) || pid <= 1) {
      const found = spawnSync(
        '/usr/sbin/lsof',
        ['-nP', `-iTCP:${cfg.port}`, '-sTCP:LISTEN', '-t'],
        { encoding: 'utf8', timeout: 2000 }
      );
      pid = Number(String(found.stdout || '').trim().split(/\s+/)[0]);
    }
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
    try {
      const node = findNode(options);
      const cli = findCli();
      const env = { ...process.env, HFUT_AI_DATA_DIR: cfg.dataDir };
      if (cfg.gateway) env.HFUT_AI_GATEWAY = cfg.gateway;
      spawnSync(node, [cli, 'stop', '--port', String(cfg.port)], {
        encoding: 'utf8',
        env,
        timeout: 15000,
      });
    } catch {}
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return false;
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await sleep(120);
      if (!(await getHealth())) return true;
    }
    return false;
  }

  async function ensureDaemon() {
    let health = await getHealth();
    if (health?.version && health.version !== PLUGIN_VERSION) {
      if (await stopStaleDaemon(health)) health = null;
    }
    if (health) {
      if (health.target && health.target !== cfg.target) {
        throw new Error(
          `本地端口 ${cfg.port} 已运行另一个 HFUT AI 代理（目标 ${health.target}）。` +
            `请把 HFUT_AI_PORT 改成其他端口，或先停止旧代理。`
        );
      }
      return health;
    }
    if (!starting) {
      starting = (async () => {
        const node = findNode(options);
        const cli = findCli();
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        const logPath = path.join(cfg.dataDir, 'daemon.log');
        const logFd = fs.openSync(logPath, 'a', 0o600);
        const env = { ...process.env, HFUT_AI_DATA_DIR: cfg.dataDir };
        if (cfg.gateway) env.HFUT_AI_GATEWAY = cfg.gateway;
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
        if (failures === 5) {
          // 代理进程可能被关闭了；重新拉起（会重新弹出登录窗口）。
          await ensureDaemon().catch(() => {});
        }
      }
      await sleepOrAbort(1500, signal);
    }
    return null;
  }

  async function responseErrorInfo(response) {
    try {
      const copy = response.clone();
      const data = await copy.json();
      return {
        type: data?.error?.type || data?.type || null,
        message: data?.error?.message || data?.message || null,
      };
    } catch {
      return { type: null, message: null };
    }
  }

  function isRealApiKey(key) {
    return typeof key === 'string' && key.length > 0 && key !== PLACEHOLDER_KEY;
  }

  function apiKeyFromAuth(auth) {
    if (!auth || typeof auth !== 'object') return null;
    const candidates = auth.type === 'oauth' ? [auth.access, auth.key] : [auth.key];
    for (const candidate of candidates) {
      if (isRealApiKey(candidate)) return String(candidate);
    }
    return null;
  }

function isSafeModelId(id, apiKey) {
  if (typeof id !== 'string' || !id || id !== id.trim()) return false;
  if (apiKey && (id === apiKey || id.includes(apiKey))) return false;
  if (/^(sk|pk|rk)-[A-Za-z0-9_-]{6,}$/i.test(id)) return false;
  if (/^(bearer|basic)\s+/i.test(id)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id);
}

function sanitizeModelMap(models, apiKey) {
  const clean = {};
  if (!models || typeof models !== 'object') return clean;
  for (const [id, model] of Object.entries(models)) {
    if (isSafeModelId(id, apiKey)) clean[id] = model;
  }
  return clean;
}

  async function validateApiKey(apiKey, signal) {
    const timeout = AbortSignal.timeout(20000);
    const combined =
      signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal || timeout;
    return fetch(`${cfg.base}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      cache: 'no-store',
      signal: combined,
    });
  }

  async function fetchPlatformJson(pathname, auth, signal) {
    const timeout = AbortSignal.timeout(15000);
    const combined =
      signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal || timeout;
    const apiKey = apiKeyFromAuth(auth);
    const request = (withKey) =>
      fetch(`${cfg.base}${pathname}`, {
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          ...(withKey && apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: combined,
      });

    let response = await request(false);
    if (response.status === 401) {
      const info = await responseErrorInfo(response);
      if (info.type === 'webvpn_auth_required') {
        const error = new Error('学校统一认证已过期，已打开登录窗口；登录完成后窗口会自动关闭，重试即可。');
        error.signIn = 'expired';
        throw error;
      }
      if (!apiKey) {
        const error = new Error(
          '读取额度需要 AI4S API Key：请在 Magpie 的 HFUT AI 插件里选择「② 填写 AI4S API Key」，密钥在平台「API 密钥」页创建。'
        );
        throw error;
      }
      if (apiKey) response = await request(true);
    }
    if (response.status === 401) {
      const info = await responseErrorInfo(response);
      if (info.type === 'webvpn_auth_required') {
        const error = new Error('学校统一认证已过期，已打开登录窗口；登录完成后窗口会自动关闭，重试即可。');
        error.signIn = 'expired';
        throw error;
      }
      const reason = String(info.message || '').trim().slice(0, 180);
      throw new Error(reason ? `AI4S 平台拒绝了用量请求：${reason}` : 'AI4S 平台拒绝了用量请求（HTTP 401）。');
    }
    if (!response.ok) {
      const error = new Error(`AI4S 平台返回 HTTP ${response.status}`);
      error.permissionDenied = response.status === 403;
      throw error;
    }
    try {
      return await response.json();
    } catch {
      throw new Error('AI4S 平台返回了无法解析的额度数据');
    }
  }

  function usageActions() {
    if (!canUseActions) return {};
    return {
      actions: [
        { id: 'open-platform', label: '打开 AI4S 平台' },
        { id: 'open-login', label: '切换登录窗口' },
      ],
    };
  }

  const seedModels = {
    'DeepSeek-V4.1-Flash': {
      name: 'DeepSeek-V4.1-Flash',
      limit: { context: 128000, output: 8192 },
      tool_call: true,
    },
    'GLM-5.3': {
      name: 'GLM-5.3',
      limit: { context: 128000, output: 8192 },
      tool_call: true,
    },
    'GLM-5.3-Flash': {
      name: 'GLM-5.3-Flash',
      limit: { context: 128000, output: 8192 },
      tool_call: true,
    },
    'Qwen3.8-Flash': {
      name: 'Qwen3.8-Flash',
      limit: { context: 128000, output: 8192 },
      tool_call: true,
    },
  };

  return async () => ({
    config: async (openCodeConfig) => {
      openCodeConfig.provider ??= {};
      openCodeConfig.provider[PROVIDER_ID] ??= {
        name: 'HFUT AI',
        npm: '@ai-sdk/openai-compatible',
        api: `${cfg.base}/v1`,
        models: seedModels,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: 'oauth',
          label: '① 登录 HFUT AI（弹出浏览器窗口）',
          async authorize(_inputs, { signal: authorizeSignal, account } = {}) {
            const health = await ensureDaemon();
            if (authorizeSignal?.aborted) return { type: 'failed', error: '登录已取消' };
            if (!health.loggedIn) {
              await fetch(`${cfg.base}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
            }
            const preservedKey = apiKeyFromAuth(account);
            return {
              url: `${cfg.base}/login`,
              instructions:
                '请在弹出的专用 Chrome 窗口中使用学校统一身份认证登录 AI4S 平台；登录完成后登录窗口会自动关闭，后台无窗口运行。如需创建 API Key，请在插件卡片点「打开 AI4S 平台」临时打开平台页面，再到「API 密钥」页创建，然后回到 Magpie 选择「② 填写 AI4S API Key」。已保存密钥时重新登录会保留原密钥。',
              method: 'auto',
              opened: true,
              async callback(_code, { signal } = {}) {
                const state = await waitForLoggedIn(signal);
                if (!state) {
                  return { type: 'failed', error: '登录窗口已关闭或等待超时，请重新登录。' };
                }
                return { type: 'success', key: preservedKey || PLACEHOLDER_KEY, accountId: ACCOUNT_ID };
              },
            };
          },
        },
        {
          type: 'api',
          label: '② 填写 AI4S API Key',
          placeholder: '在 AI4S 平台「API 密钥」页创建',
          prompts: [
            {
              type: 'password',
              key: 'apiKey',
              message: 'AI4S API Key',
              placeholder: '粘贴平台「API 密钥」页创建的 Key',
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const apiKey = String(inputs?.apiKey || '').trim();
            if (!apiKey) return { type: 'failed', error: '没有填写 AI4S API Key。' };
            if (apiKey === PLACEHOLDER_KEY) {
              return { type: 'failed', error: '请填写 AI4S 平台「API 密钥」页创建的真实 API Key。' };
            }

            let health = await ensureDaemon();
            if (!health.loggedIn) {
              await fetch(`${cfg.base}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
              const state = await waitForLoggedIn(signal);
              if (!state) return { type: 'failed', error: '等待学校登录超时或已取消。请重新登录。' };
            }

            for (let attempt = 0; attempt < 2; attempt += 1) {
              let response;
              try {
                response = await validateApiKey(apiKey, signal);
              } catch (error) {
                if (signal?.aborted) return { type: 'failed', error: '登录已取消。' };
                return { type: 'failed', error: `无法通过本地代理验证 API Key：${error.message}` };
              }

              if (response.ok) {
                return { type: 'success', key: apiKey, accountId: ACCOUNT_ID };
              }

              if (response.status === 401) {
                const info = await responseErrorInfo(response);
                if (info.type === 'webvpn_auth_required' && attempt === 0) {
                  await fetch(`${cfg.base}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
                  const state = await waitForLoggedIn(signal);
                  if (!state) return { type: 'failed', error: '学校登录未完成，无法验证 API Key。' };
                  continue;
                }
                if (info.type === 'webvpn_auth_required') {
                  return { type: 'failed', error: '学校登录仍未完成，请重试。' };
                }
                const reason = String(info.message || 'AI4S 平台返回 HTTP 401').slice(0, 300);
                return { type: 'failed', error: `AI4S 平台未接受这个 API Key：${reason}` };
              }

              return { type: 'failed', error: `AI4S 平台返回 HTTP ${response.status}，无法验证 API Key。` };
            }
            return { type: 'failed', error: 'API Key 验证失败，请重试。' };
          },
        },
      ],

      async usage(getAuth, _provider, usageOptions = {}) {
        const auth = await getAuth();
        if (Date.now() < usageUnsupportedUntil) {
          return {
            plan: 'AI4S 科研一体化平台',
            error: usageUnsupportedReason || '平台当前未开放额度接口权限。',
            windows: [],
            ...usageActions(),
          };
        }
        let health = await getHealth();
        if (!health) {
          if (usageOptions?.asked !== true) {
            return {
              plan: 'AI4S 科研一体化平台',
              error: '本地代理尚未启动；开始使用任一模型或点“打开 AI4S 平台”后即可读取额度。',
              windows: [],
              ...usageActions(),
            };
          }
          try {
            health = await ensureDaemon();
          } catch (error) {
            return { error: `无法启动本地代理：${error.message}`, windows: [], ...usageActions() };
          }
        }
        const signal = usageOptions?.signal;
        const results = await Promise.allSettled([
          fetchPlatformJson('/v2/billing/me', auth, signal),
          fetchPlatformJson('/v2/billing/me/usage-overview?days=30', auth, signal),
          fetchPlatformJson('/v2/my-models?page=-1', auth, signal),
        ]);
        if (signal?.aborted) {
          const error = new Error('读取额度已取消');
          error.name = 'AbortError';
          throw error;
        }
        const expired = results.find((item) => item.status === 'rejected' && item.reason?.signIn === 'expired');
        if (expired) {
          return { error: expired.reason.message, signIn: 'expired', windows: [], ...usageActions() };
        }
        const [billing, overview, models] = results.map((item) =>
          item.status === 'fulfilled' ? item.value : null
        );
        const report = buildUsageReport({ billing, overview, models });
        if (!billing && !overview && !models) {
          const rejected = results.filter((item) => item.status === 'rejected');
          if (rejected.length === results.length && rejected.every((item) => item.reason?.permissionDenied)) {
            usageUnsupportedUntil = Date.now() + 5 * 60 * 1000;
            usageUnsupportedReason = rejected[0].reason.message;
          }
          const firstReason = results.find((item) => item.status === 'rejected')?.reason?.message;
          return {
            plan: report.plan || 'AI4S 科研一体化平台',
            error: firstReason || '平台暂时没有返回可用的额度数据。',
            windows: [],
            ...usageActions(),
          };
        }
        if (!billing) {
          const firstReason = results[0]?.reason?.message;
          if (firstReason) report.error = `今日额度暂时不可用：${firstReason}`;
        }
        if (!report.plan) report.plan = 'AI4S 科研一体化平台';
        return { ...report, ...usageActions() };
      },

      async action(_getAuth, _provider, { id } = {}) {
        try {
          await ensureDaemon();
          if (id === 'open-platform') {
            const response = await fetch(`${cfg.base}/__hfut/open-platform`, {
              method: 'POST',
              signal: AbortSignal.timeout(15000),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json().catch(() => ({}));
            return {
              message: data.loginRequired
                ? '还在等待学校登录，请先在专用 Chrome 窗口中完成登录。'
                : '已在专用 Chrome 中打开 AI4S 平台。',
            };
          }
          if (id === 'open-login') {
            const response = await fetch(`${cfg.base}/__hfut/open-login`, {
              method: 'POST',
              signal: AbortSignal.timeout(15000),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return { message: '已切到专用 Chrome 登录窗口。' };
          }
          throw new Error('不支持的 HFUT AI 操作');
        } catch (error) {
          throw new Error(`操作失败：${error.message}`);
        }
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth || (auth.type !== 'api' && auth.type !== 'oauth')) return {};
        const apiKey = apiKeyFromAuth(auth);
        return {
          baseURL: `${cfg.base}/v1`,
          async fetch(input, init) {
            await ensureDaemon();
            const headers = new Headers(
              init?.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
            );
            if (apiKey) headers.set('authorization', `Bearer ${apiKey}`);
            else headers.delete('authorization');
            const response = await fetch(input, { ...init, headers });
            if (response.status === 401) {
              const info = await responseErrorInfo(response);
              if (info.type === 'webvpn_auth_required') {
                const error = new Error(
                  '学校登录已过期，请在专用 Chrome 登录窗口完成登录，登录后窗口会自动关闭；若窗口未弹出，请在 Magpie 的 HFUT AI 插件中重新登录。'
                );
                error.signIn = 'expired';
                throw error;
              }
            }
            return response;
          },
        };
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        if (!auth) return sanitizeModelMap(provider.models, null);
        const apiKey = apiKeyFromAuth(auth);
        if (!apiKey) {
          const error = new Error(
            '尚未填写 AI4S API Key：请在 Magpie 的插件登录里选择「② 填写 AI4S API Key」（密钥在平台「API 密钥」页创建）。'
          );
          error.signIn = 'expired';
          throw error;
        }
        const safeTemplateModels = sanitizeModelMap(provider.models, apiKey);
        await ensureDaemon();
        if (!modelsInFlight) {
          const task = (async () => {
            let response = null;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                response = await fetch(`${cfg.base}/v1/models`, {
                  cache: 'no-store',
                  headers: { authorization: `Bearer ${apiKey}` },
                  signal: AbortSignal.timeout(15000),
                });
              } catch {
                if (attempt === 0) {
                  await sleepOrAbort(250);
                  continue;
                }
                return lastKnownModels || safeTemplateModels;
              }
              if (response.status !== 401) break;
              const info = await responseErrorInfo(response);
              if (info.type === 'webvpn_auth_required') {
                const error = new Error(
                  '学校登录已过期，请在专用 Chrome 登录窗口完成登录，登录后窗口会自动关闭；若窗口未弹出，请在 Magpie 的 HFUT AI 插件中重新登录。'
                );
                error.signIn = 'expired';
                throw error;
              }
              if (attempt === 0) {
                await sleepOrAbort(250);
                continue;
              }
              const error = new Error('AI4S 平台未接受当前 API Key，请在 Magpie 中重新填写 AI4S API Key。');
              error.signIn = 'expired';
              throw error;
            }
            if (!response?.ok) return lastKnownModels || safeTemplateModels;

            let payload;
            try {
              payload = await response.json();
            } catch {
              return lastKnownModels || safeTemplateModels;
            }
            const list = Array.isArray(payload?.data)
              ? payload.data
              : Array.isArray(payload?.models)
                ? payload.models
                : [];
            if (!list.length) return lastKnownModels || safeTemplateModels;

            const fallbackModel = {
              name: 'HFUT Model',
              limit: { context: 128000, output: 8192 },
              tool_call: true,
            };
            const models = {};
            for (const item of list) {
              const rawId = item?.id || item?.name;
              const id = typeof rawId === 'string' ? rawId.trim() : '';
              if (!isSafeModelId(id, apiKey)) continue;
              const modelTemplate =
                safeTemplateModels[id] || safeTemplateModels['DeepSeek-V4.1-Flash'] || fallbackModel;
              const baseApi =
                modelTemplate.api && typeof modelTemplate.api === 'object' ? modelTemplate.api : {};
              const contextLength = Number(
                item.context_length ||
                  item.context_window ||
                  item.max_context_length ||
                  modelTemplate.limit?.context
              );
              models[id] = {
                ...modelTemplate,
                id,
                name: item.name || item.display_name || id,
                api: {
                  ...baseApi,
                  id,
                  url: `${cfg.base}/v1`,
                  npm: baseApi.npm || '@ai-sdk/openai-compatible',
                },
                limit: {
                  context: Number.isFinite(contextLength) && contextLength > 0 ? contextLength : 128000,
                  output: modelTemplate.limit?.output || 8192,
                },
              };
            }
            if (!Object.keys(models).length) return lastKnownModels || safeTemplateModels;
            lastKnownModels = models;
            return models;
          })();
          modelsInFlight = task;
          const cleanup = () => {
            if (modelsInFlight === task) modelsInFlight = null;
          };
          task.then(cleanup, cleanup);
        }
        return modelsInFlight;
      },
    },
  });
}

export default {
  id: 'hfut-ai',
  server: async (input, options) => createPlugin(options, input)(input),
};
