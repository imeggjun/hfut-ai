// Magpie / OpenCode 供应商插件入口。
// 插件只负责把 Magpie 的请求转给本机 HFUT AI 代理；真实登录发生在工具管理的 Chrome 窗口里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROVIDER_ID = 'hfut-ai';
const DEFAULT_PORT = 8787;
const DEFAULT_TARGET = 'http://172.31.243.207';
const ACCOUNT_ID = 'hfut-ai';
const PLACEHOLDER_KEY = 'local-browser-session';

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
  const target = String(
    options.target ?? process.env.HFUT_AI_TARGET ?? process.env.HFUT_WEBVPN_TARGET ?? DEFAULT_TARGET
  );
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

function createPlugin(options = {}) {
  const cfg = resolveOptions(options);
  let starting = null;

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

  async function ensureDaemon() {
    const health = await getHealth();
    if (health) return health;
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
          async authorize(_inputs, { signal: authorizeSignal } = {}) {
            const health = await ensureDaemon();
            if (authorizeSignal?.aborted) return { type: 'failed', error: '登录已取消' };
            if (!health.loggedIn) {
              await fetch(`${cfg.base}/__hfut/open-login`, { method: 'POST' }).catch(() => {});
            }
            return {
              url: `${cfg.base}/login`,
              instructions:
                '请在弹出的专用 Chrome 窗口中使用学校统一身份认证登录 AI4S 平台。登录后如需调用模型，请在平台「API 密钥」页创建密钥，再回到 Magpie 的 HFUT AI 插件选择「② 填写 AI4S API Key」。',
              method: 'auto',
              async callback(_code, { signal } = {}) {
                const state = await waitForLoggedIn(signal);
                if (!state) {
                  return { type: 'failed', error: '等待学校登录超时或已取消。请重新登录。' };
                }
                return { type: 'success', key: PLACEHOLDER_KEY, accountId: ACCOUNT_ID };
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

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth || (auth.type !== 'api' && auth.type !== 'oauth')) return {};
        const apiKey = auth.type === 'api' && isRealApiKey(auth.key) ? String(auth.key) : null;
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
                const error = new Error('登录已过期，请在 Magpie 的 HFUT AI 插件中重新登录。');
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
        if (!auth) return provider.models;
        const apiKey = auth.type === 'api' && isRealApiKey(auth.key) ? String(auth.key) : null;
        if (!apiKey) {
          const error = new Error(
            '尚未填写 AI4S API Key：请在 magpie 的插件登录里选择「② 填写 AI4S API Key」（密钥在平台「API 密钥」页创建）。'
          );
          error.signIn = 'expired';
          throw error;
        }
        await ensureDaemon();

        let response;
        try {
          response = await fetch(`${cfg.base}/v1/models`, {
            cache: 'no-store',
            headers: { authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(15000),
          });
        } catch {
          return provider.models;
        }

        if (response.status === 401) {
          const info = await responseErrorInfo(response);
          const message =
            info.type === 'webvpn_auth_required'
              ? '登录已过期或尚未登录，请在 Magpie 的 HFUT AI 插件中重新登录。'
              : 'AI4S 平台未接受当前 API Key，请在 magpie 中重新填写 AI4S API Key。';
          const error = new Error(message);
          error.signIn = 'expired';
          throw error;
        }
        if (!response.ok) return provider.models;

        let payload;
        try {
          payload = await response.json();
        } catch {
          return provider.models;
        }
        const list = Array.isArray(payload?.data)
          ? payload.data
          : Array.isArray(payload?.models)
            ? payload.models
            : [];
        if (!list.length) return provider.models;

        const template = provider.models?.['DeepSeek-V4.1-Flash'] || {
          name: 'HFUT Model',
          limit: { context: 128000, output: 8192 },
          tool_call: true,
        };
        const models = {};
        for (const item of list) {
          const id = item?.id || item?.name;
          if (!id) continue;
          const contextLength = Number(
            item.context_length || item.context_window || item.max_context_length || template.limit?.context
          );
          models[id] = {
            ...template,
            id,
            name: item.name || item.display_name || id,
            limit: {
              context: Number.isFinite(contextLength) && contextLength > 0 ? contextLength : 128000,
              output: template.limit?.output || 8192,
            },
          };
        }
        return Object.keys(models).length ? models : provider.models;
      },
    },
  });
}

export default {
  id: 'hfut-ai',
  server: async (input, options) => createPlugin(options)(input),
};
