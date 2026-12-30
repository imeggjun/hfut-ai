import fs from 'node:fs';

// 单一版本来源，供 CLI、Magpie 插件入口与本地代理共享，避免发版时多处漂移。
export const VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;
