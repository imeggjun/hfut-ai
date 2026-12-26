// 来自客户端兼容性复盘的回退值。平台返回的有效字段始终优先。
const limits = new Map([
  ['DeepSeek-V4.1-Flash', [1048576, 393216]],
  ['GLM-5.3', [1000000, 131072]],
  ['GLM-5.3-Flash', [1000000, 131072]],
  ['Qwen3.8-Flash', [1000000, 131072]],
]);
export const modelIds = Object.freeze([...limits.keys()]);

function firstLimit(...values) {
  for (const value of values) {
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    const n = Number(value);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
}

export function modelLimits(id, item = {}) {
  const [defaultContext, defaultOutput] = limits.get(id) ?? [128000, 8192];
  const context = firstLimit(item.context_length, item.context_window, item.max_context_length,
    item.limit?.context, defaultContext);
  const output = firstLimit(item.max_output_tokens, item.max_completion_tokens, item.output_token_limit,
    item.max_tokens, item.limit?.output, defaultOutput);
  return { context, output: Math.min(context, output) };
}
