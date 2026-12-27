// 本地守护进程状态文件：让 CLI 与 Magpie 插件共享同一个代理实例。
import fs from 'node:fs';
import path from 'node:path';
import { defaultDataDir } from './paths.mjs';

export const STATE_FILE = 'daemon.json';

export function statePath(dataDir = defaultDataDir()) {
  return path.join(dataDir, STATE_FILE);
}

export function readState(dataDir = defaultDataDir()) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const pid = Number(data.pid);
    const port = Number(data.port);
    if (!Number.isInteger(pid) || pid <= 1) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof data.version !== 'string' || typeof data.target !== 'string') return null;
    return {
      pid,
      port,
      target: data.target,
      version: data.version,
      startedAt: Number(data.startedAt) || 0,
      launcher: data.launcher === 'magpie' ? 'magpie' : 'standalone',
    };
  } catch {
    return null;
  }
}

export function writeState(data, dataDir = defaultDataDir()) {
  const state = {
    pid: Number(data.pid),
    port: Number(data.port),
    target: String(data.target || ''),
    version: String(data.version || ''),
    startedAt: Number(data.startedAt) || Date.now(),
    launcher: data.launcher === 'magpie' ? 'magpie' : 'standalone',
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = statePath(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  return state;
}

export function clearState(dataDir = defaultDataDir(), pid = null) {
  const existing = readState(dataDir);
  if (pid != null && existing && existing.pid !== Number(pid)) return false;
  try {
    fs.rmSync(statePath(dataDir), { force: true });
    return true;
  } catch {
    return false;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function probeHealth(port, timeoutMs = 1500) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__hfut/status`, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.ok === true ? data : null;
  } catch {
    return null;
  }
}

// 优先读取状态文件，其次按指定端口探测；expect 可限定 target / version。
export async function discoverService({ dataDir = defaultDataDir(), port = null, expect = {} } = {}) {
  const matches = (health) => {
    if (!health) return false;
    if (expect.target && health.target && health.target !== expect.target) return false;
    if (expect.version && health.version && health.version !== expect.version) return false;
    return true;
  };

  const state = readState(dataDir);
  if (state && (!port || state.port === port) && isPidAlive(state.pid)) {
    const health = await probeHealth(state.port);
    if (health && matches(health) && health.pid === state.pid) {
      return { state, health, source: 'state' };
    }
  }
  if (port) {
    const health = await probeHealth(port);
    if (health && matches(health)) return { state: null, health, source: 'port' };
  }
  return null;
}
