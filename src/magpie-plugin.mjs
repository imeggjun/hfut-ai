import { createHash } from 'node:crypto';
import { modelIds, modelLimits } from './models.mjs';
import { createDaemon } from './daemon.mjs';
import { buildUsageReport } from './platform.mjs';

const ID = 'hfut-ai';
const KEYS_URL = 'https://one.hfut.edu.cn/';
const PLACEHOLDER_KEY = 'local-browser-session';
const SDK = '@ai-sdk/openai-compatible';
const KEY_REQUIRED = '请在 HFUT AI 插件中填写 AI4S API Key。学校登录完成后仍需要密钥。';
const SCHOOL_LOGIN = '学校登录已过期，请在专用 Chrome 窗口完成登录后重试。';
const KEY_REJECTED = 'AI4S 平台未接受当前 API Key，请检查或重新填写密钥。';

function expired(message) {
  return Object.assign(new Error(message), { signIn: 'expired' });
}

function readKey(auth) {
  const key = typeof auth?.key === 'string' ? auth.key.trim() : '';
  if (!key || key === PLACEHOLDER_KEY || !/^[!-~]+$/.test(key)) throw expired(KEY_REQUIRED);
  return key;
}

function safeLabel(value, key) {
  return typeof value === 'string' && value.length <= 128 && !value.includes(key) &&
    !/(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}|bearer\s|basic\s|[\x00-\x1f]/i.test(value);
}

function accountIdForKey(key) {
  return `${ID}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
}

function modelMap(items, key, base, existingModels = {}) {
  const models = {};
  for (const item of items) {
    const id = item?.id ?? item?.name;
    if (!safeLabel(id, key) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id) || Object.hasOwn(Object.prototype, id)) continue;
    const name = item.name || item.display_name;
    const existing = existingModels && Object.hasOwn(existingModels, id) ? existingModels[id] : null;
    models[id] = {
      ...(existing && typeof existing === 'object' ? existing : {}),
      id,
      name: safeLabel(name, key) ? name : id,
      tool_call: true,
      capabilities: {
        ...(existing?.capabilities && typeof existing.capabilities === 'object' ? existing.capabilities : {}),
        toolcall: true,
      },
      api: { id, url: base + '/v1', npm: SDK },
      limit: modelLimits(id, item),
    };
  }
  if (!Object.keys(models).length) throw new Error('AI4S 未返回可用模型，请检查账号权限。');
  return models;
}

async function checkAuth(response) {
  if (response.status !== 401) return;
  const body = await response.json().catch(() => null);
  const school = (body?.error?.type ?? body?.type) === 'webvpn_auth_required';
  if (school) throw Object.assign(new Error(SCHOOL_LOGIN), { school: true });
  throw expired(KEY_REJECTED);
}

async function server(input, options) {
  const { base, getHealth, ensureDaemon, waitForLoggedIn } = createDaemon(options);
  const actions = input?.magpie?.cardActions ? { actions: [
    { id: 'open-platform', label: '打开 AI4S 平台', labels: { zh: '打开 AI4S 平台', en: 'Open AI4S Platform' } },
    { id: 'open-login', label: '切换登录窗口', labels: { zh: '切换登录窗口', en: 'Open Sign-In Window' } },
  ] } : {};
  const pending = new Map();
  // 管理接口 403 通常是当前 API Key 权限不足，短时间内不会自愈；按账号负缓存避免每分钟刷屏。
  const usageDenied = new Map();
  const USAGE_DENIED_TTL_MS = 15 * 60 * 1000;

  async function request(path, { key, signal, method = 'GET' } = {}) {
    const timeout = AbortSignal.timeout(20000);
    return fetch(base + path, {
      method, cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: key ? { authorization: 'Bearer ' + key } : {},
    });
  }

  async function json(response) {
    await checkAuth(response);
    if (!response.ok) {
      throw Object.assign(new Error('AI4S 平台返回 HTTP ' + response.status), { status: response.status });
    }
    try { return await response.json(); }
    catch { throw new Error('平台未返回有效 JSON，请检查学校登录状态。'); }
  }

  async function listModels(key, signal, existingModels) {
    const body = await json(await request('/v1/models', { key, signal }));
    const items = body?.data ?? body?.models;
    if (!Array.isArray(items)) throw new Error('AI4S 模型列表格式异常。');
    return modelMap(items, key, base, existingModels);
  }

  async function login(signal) {
    await json(await request('/__hfut/open-login', { method: 'POST', signal }));
    if (!await waitForLoggedIn(signal)) throw new Error('学校登录已取消或超时。');
  }

  async function authorize(inputs, { signal } = {}) {
    try {
      signal?.throwIfAborted();
      const key = readKey({ key: inputs?.apiKey });
      const health = await ensureDaemon();
      if (!health.loggedIn) await login(signal);
      try {
        await listModels(key, signal);
      } catch (error) {
        // 状态探测后学校会话也可能过期，只允许重新登录一次。
        if (!error.school || !health.loggedIn) throw error;
        await login(signal);
        await listModels(key, signal);
      }
      signal?.throwIfAborted();
      return { type: 'success', key, accountId: accountIdForKey(key) };
    } catch (error) {
      return { type: 'failed', error: signal?.aborted ? '登录已取消。' : error.message };
    }
  }

  async function loader(getAuth) {
    if (!await getAuth()) return {};
    return {
      baseURL: base + '/v1',
      async fetch(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== base || !url.pathname.startsWith('/v1/')) {
          throw new Error('HFUT AI 只能请求本机代理的 /v1/ 接口。');
        }
        const key = readKey(await getAuth());
        await ensureDaemon();
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
        headers.delete('x-api-key');
        headers.set('authorization', 'Bearer ' + key);
        const response = await fetch(input, { ...init, headers, redirect: 'error' });
        await checkAuth(response);
        return response;
      },
    };
  }

  async function usage(getAuth, _provider, { signal, asked } = {}) {
    const unavailable = (error, signIn) => ({
      error,
      windows: [],
      ...(signIn ? { signIn } : {}),
      ...actions,
    });
    try {
      const key = readKey(await getAuth());
      const account = accountIdForKey(key);
      const health = await (asked ? ensureDaemon() : getHealth());
      if (!health) return unavailable('本地代理尚未启动，请先使用模型。', 'kept');
      if (!health.loggedIn) return unavailable(SCHOOL_LOGIN, 'kept');
      const denied = usageDenied.get(account);
      if (denied && denied.until > Date.now()) return unavailable(denied.message);
      usageDenied.delete(account);
      async function read(path) {
        let res = await request(path, { signal });
        if (res.status === 401) {
          try { await checkAuth(res); }
          catch (error) { if (error.school) throw error; }
          res = await request(path, { key, signal });
        }
        return json(res);
      }
      let billing;
      try {
        billing = await read('/v2/billing/me');
      } catch (error) {
        if (error.status === 403) {
          const message =
            'AI4S 平台返回 HTTP 403：当前 API Key 无管理权限，无法查询每日额度与用量（15 分钟内不重复查询；可在 AI4S 平台更换密钥后恢复）。';
          usageDenied.set(account, { until: Date.now() + USAGE_DENIED_TTL_MS, message });
          return unavailable(message);
        }
        throw error;
      }
      const [overview, models] = await Promise.all([
        read('/v2/billing/me/usage-overview?days=30').catch(() => null),
        read('/v2/my-models?page=-1').catch(() => null),
      ]);
      signal?.throwIfAborted();
      const report = buildUsageReport({ billing, overview, models });
      report.windows = report.windows.filter(w => safeLabel(w.name, key));
      return { ...report, ...actions };
    } catch (error) {
      signal?.throwIfAborted();
      const signIn = error.signIn ?? (error.school ? 'kept' : undefined);
      return unavailable(error.message, signIn);
    }
  }

  async function action(_getAuth, _provider, { id, signal } = {}) {
    if (!['open-login', 'open-platform'].includes(id)) throw new Error('未知操作');
    await ensureDaemon();
    const result = await json(await request('/__hfut/' + id, { method: 'POST', signal }));
    const needsLogin = id === 'open-login' || result.loginRequired;
    return {
      message: needsLogin ? '请在学校登录窗口完成认证。' : '已请求打开 AI4S 平台。',
      messages: needsLogin
        ? { zh: '请在学校登录窗口完成认证。', en: 'Please finish university sign-in in the Chrome window.' }
        : { zh: '已请求打开 AI4S 平台。', en: 'Requested to open the AI4S platform.' },
    };
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider[ID] ??= {
        name: 'HFUT AI', npm: SDK, api: base + '/v1', keysUrl: KEYS_URL,
        models: Object.fromEntries(modelIds.map(name => [name, {
          name, limit: modelLimits(name), tool_call: true,
        }])),
      };
    },
    async 'chat.headers'(chatInput, output) {
      if (chatInput?.model?.providerID === ID && typeof chatInput?.sessionID === 'string' && chatInput.sessionID.trim()) {
        output.headers['x-hfut-session-id'] = chatInput.sessionID.trim();
      }
    },
    auth: {
      provider: ID, keysUrl: KEYS_URL, loader, usage, action,
      methods: [{
        type: 'api', label: '填写 AI4S API Key',
        prompts: [{ type: 'password', key: 'apiKey', message: 'AI4S API Key',
          placeholder: '在 AI4S 平台「API 密钥」页创建' }],
        authorize,
      }],
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (!auth) return {};
        const key = readKey(auth);
        if (!pending.has(key)) {
          pending.set(
            key,
            ensureDaemon().then(() => listModels(key, undefined, provider?.models)).finally(() => pending.delete(key))
          );
        }
        return pending.get(key);
      },
    },
  };
}

export default { id: ID, server };
