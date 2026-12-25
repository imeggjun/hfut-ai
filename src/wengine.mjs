import crypto from 'node:crypto';

export const DEFAULT_GATEWAY = 'https://webvpn.hfut.edu.cn';
export const DEFAULT_TARGET = 'http://172.31.243.207';
export const DEFAULT_PORT = 8787;

export function gatewayBase(env = process.env) {
  return String(env.HFUT_AI_GATEWAY || env.HFUT_WEBVPN_GATEWAY || DEFAULT_GATEWAY).replace(/\/+$/, '');
}

export function normalizeInputUrl(input) {
  let text = String(input ?? '').trim();
  if (!text) throw new Error('缺少目标 URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('无效 URL：' + input);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只支持 http:// 或 https:// URL');
  }
  return url;
}

function keyBytes(value, label) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = value;
  else if (value instanceof Uint8Array) bytes = Buffer.from(value);
  else if (typeof value === 'string') bytes = Buffer.from(value, 'ascii');
  else throw new Error(`${label} 无效：登录后由学校网关提供`);
  if (bytes.length !== 16) throw new Error(`${label} 长度无效：需要 16 字节`);
  return bytes;
}

// key / iv 来自登录后的 /user/info（wrdvpnKey / wrdvpnIV），不在源码或仓库中保存。
export function encryptWengineHost(hostname, { key, iv = key } = {}) {
  const keyBuf = keyBytes(key, '网关加密 key');
  const ivBuf = keyBytes(iv, '网关加密 iv');
  const cipher = crypto.createCipheriv('aes-128-cfb', keyBuf, ivBuf);
  cipher.setAutoPadding(false);
  const plain = Buffer.from(hostname, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]).subarray(0, plain.length);
  // 浏览器端格式：IV 的 hex（32 字符）+ 密文的 hex。
  return ivBuf.toString('hex') + ciphertext.toString('hex');
}

export function toWebvpnUrl(input, { gateway = gatewayBase(), key, iv = key } = {}) {
  const url = normalizeInputUrl(input);
  const gw = new URL(gateway);
  // 已经是 WebVPN 链接就不再二次加密。
  if (url.hostname === gw.hostname) return url.href;
  if (!key) {
    const error = new Error('尚未取得学校网关的加密参数，请先完成浏览器登录。');
    error.code = 'wengine_keys_missing';
    throw error;
  }

  const scheme = url.protocol.slice(0, -1);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port;
  const protoSegment = port ? `${scheme}-${port}` : scheme;
  const encryptedHost = encryptWengineHost(host, { key, iv });
  const suffix = (url.pathname || '/') + url.search + url.hash;
  return `${gw.origin}/${protoSegment}/${encryptedHost}${suffix}`;
}

// 把本地反向代理收到的 path + query 拼到固定目标上，拒绝绝对 URL 和协议相对 URL。
export function joinTargetUrl(target, requestUrl) {
  if (typeof requestUrl !== 'string' || !requestUrl.startsWith('/') || requestUrl.startsWith('//')) {
    throw new Error('本地请求必须使用以 / 开头的路径');
  }
  const targetUrl = normalizeInputUrl(target);
  const local = new URL(requestUrl, 'http://127.0.0.1');
  if (local.origin !== 'http://127.0.0.1') throw new Error('拒绝代理到其他主机');

  const basePath = targetUrl.pathname.replace(/\/+$/, '');
  const joined = new URL(targetUrl.origin);
  joined.pathname = basePath + local.pathname;
  joined.search = local.search;
  return joined.href;
}

export function isWebvpnUrl(input, { gateway = gatewayBase() } = {}) {
  try {
    return new URL(input).hostname === new URL(gateway).hostname;
  } catch {
    return false;
  }
}
