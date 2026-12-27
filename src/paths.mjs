import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function envCI(env, name) {
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((item) => item.toLowerCase() === lower);
  return key ? env[key] : undefined;
}

export function defaultDataDir(env = process.env) {
  const configured = env.HFUT_AI_DATA_DIR || env.HFUT_WEBVPN_DATA_DIR;
  if (configured) return path.resolve(configured);
  const legacy = path.join(os.homedir(), '.local', 'share', 'hfut-ai');
  const older = path.join(os.homedir(), '.local', 'share', 'hfut-webvpn');
  if (process.platform === 'darwin') {
    const preferred = path.join(os.homedir(), 'Library', 'Application Support', 'hfut-ai');
    // 老用户已有登录会话时继续使用旧目录，避免升级后被迫重新登录。
    if (fs.existsSync(legacy)) return legacy;
    if (fs.existsSync(older)) return older;
    return preferred;
  }
  if (fs.existsSync(legacy) || !fs.existsSync(older)) return legacy;
  return older;
}

export function findChrome(env = process.env) {
  const candidates = [
    env.HFUT_AI_CHROME_PATH,
    env.HFUT_WEBVPN_CHROME_PATH,
    ...[envCI(env, 'ProgramFiles'), envCI(env, 'ProgramFiles(x86)'), envCI(env, 'LOCALAPPDATA')]
      .filter(Boolean)
      .map((dir) => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Google Chrome。请安装 Chrome，或用 HFUT_AI_CHROME_PATH 指定可执行文件路径。');
}

export function findLsof() {
  for (const candidate of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'lsof';
}
