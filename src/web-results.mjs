import { createHash } from 'node:crypto';

const webTools = new Set(['web_fetch', 'web_search']);
const missing = '该网页结果不可用。请勿引用或猜测其内容，并在回答中说明资料缺失。';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// 只接受紧随 assistant 的完整批次。工具名取自原调用，结果按唯一 ID 对应。
function batchAt(messages, i) {
  const calls = messages[i]?.tool_calls;
  if (messages[i]?.role !== 'assistant' || !Array.isArray(calls) || !calls.length) return null;
  const pending = new Map();
  for (const call of calls) {
    if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id || pending.has(call.id) ||
        typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string') return null;
    pending.set(call.id, call.function.name);
  }
  const positions = [];
  const end = i + 1 + calls.length;
  if (end > messages.length || messages[end]?.role === 'tool') return null;
  for (let j = i + 1; j < end; j++) {
    const msg = messages[j];
    if (msg?.role !== 'tool' || !pending.has(msg.tool_call_id)) return null;
    const name = pending.get(msg.tool_call_id);
    if (msg.name != null && msg.name !== name) return null;
    if (webTools.has(name) && typeof msg.content === 'string' && msg.content.trim()) positions.push(j);
    pending.delete(msg.tool_call_id);
  }
  return positions.length ? { positions, end } : null;
}

// 仅在显式开启时使用。短期指纹限定在同一代理、凭据、模型和会话内，不读取 Harness 文件。
export function createWebRecovery() {
  const records = new Map();
  function mark(key, recovered) {
    if (!key) return;
    records.delete(key);
    records.set(key, { recovered, expires: Date.now() + 3600000 });
    if (records.size > 256) records.delete(records.keys().next().value);
  }
  return (request, authorization, fallbackSession) => {
    const { model, messages, prompt_cache_key } = request;
    const session = typeof prompt_cache_key === 'string' && prompt_cache_key.trim()
      ? prompt_cache_key
      : fallbackSession;
    const scope = authorization && typeof session === 'string' && session.trim()
      ? digest([authorization, model, session]) : null;
    const copy = messages.slice();
    const replace = batch => {
      for (const j of batch.positions) copy[j] = { ...messages[j], content: missing };
    };
    let candidate;
    let changed = false;
    let attempted = false;
    for (let i = 0; i < messages.length; i++) {
      const batch = batchAt(messages, i);
      if (!batch) continue;
      const key = scope && digest([scope, messages.slice(i, batch.end)]);
      const record = records.get(key);
      const recent = record && record.expires > Date.now();
      if (recent && record.recovered) {
        replace(batch);
        changed = true;
      } else if (batch.end === messages.length ||
          (recent && messages.slice(batch.end).every(m => m?.role === 'user'))) {
        candidate = { batch, key };
      }
      i = batch.end - 1;
    }
    return {
      messages: copy,
      get changed() { return changed; },
      rejected() {
        if (!candidate || attempted) return false;
        attempted = true;
        mark(candidate.key, false);
        replace(candidate.batch);
        changed = true;
        return true;
      },
      succeeded() {
        if (attempted) mark(candidate.key, true);
        else if (candidate?.key) records.delete(candidate.key);
      },
    };
  };
}
