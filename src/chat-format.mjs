import { randomUUID } from 'node:crypto';
import { modelIds } from './models.mjs';

export function chatRequest(body) {
  const request = parseResponse(body);
  if (modelIds.includes(request?.model) && Array.isArray(request.messages) &&
      (request.n == null || (Number.isInteger(request.n) && request.n > 0)) &&
      (request.stream == null || typeof request.stream === 'boolean')) return request;
  return null;
}

export function parseResponse(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

function validFunction(fn) {
  if (!fn || typeof fn.name !== 'string' || !fn.name.trim() || typeof fn.arguments !== 'string') return false;
  try {
    const args = JSON.parse(fn.arguments);
    return args !== null && typeof args === 'object' && !Array.isArray(args);
  } catch {
    return false;
  }
}

// 先检查所有候选项，再允许调用方发出任何工具数据。
export function checkCompletion(reply, count = 1) {
  if (!Array.isArray(reply?.choices) || !reply.choices.length) return 'incomplete';
  if (reply.choices.some(c => c?.finish_reason === 'content_filter')) return 'filtered';
  const invalid = reply.choices.some(c => c?.finish_reason === 'length') ? 'length' : 'incomplete';
  const indices = new Set();
  for (const [position, choice] of reply.choices.entries()) {
    const { message, finish_reason: reason, index = position } = choice ?? {};
    if (reason === 'length' && (message?.tool_calls?.length || message?.function_call || !message?.content)) {
      return 'length';
    }
    if (!Number.isInteger(index) || index < 0 || index >= count || indices.has(index) ||
        !['stop', 'length', 'tool_calls', 'function_call'].includes(reason) ||
        !message || (message.role != null && message.role !== 'assistant') ||
        (message.content != null && typeof message.content !== 'string')) return invalid;
    indices.add(index);
    const calls = message.tool_calls ?? [];
    if (!Array.isArray(calls) || (calls.length > 0) !== (reason === 'tool_calls') ||
        Boolean(message.function_call) !== (reason === 'function_call')) return invalid;
    if (message.function_call && !validFunction(message.function_call)) return invalid;
    const ids = new Set();
    for (const call of calls) {
      if (!call || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
          call.type !== 'function' || !validFunction(call.function)) return invalid;
      ids.add(call.id);
    }
    if (!calls.length && !message.function_call && !message.content?.trim() &&
        !(typeof message.refusal === 'string' && message.refusal.trim())) return invalid;
  }
  return indices.size === count ? null : invalid;
}

// 按 Unicode 码点边界切分长文本，避免把一个代理对拆到两个事件。
function* pieces(text) {
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 4096, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(i, end);
    i = end;
  }
}

export function* completionEvents(reply, request) {
  const meta = {
    id: reply.id || 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk',
    created: reply.created ?? Math.floor(Date.now() / 1000), model: reply.model || request.model,
    system_fingerprint: reply.system_fingerprint, service_tier: reply.service_tier,
  };
  for (const [position, choice] of reply.choices.entries()) {
    const { message, index = position, finish_reason, logprobs } = choice;
    const event = (delta, finish = null) => ({
      ...meta, choices: [{ index, delta, finish_reason: finish, logprobs: finish ? logprobs : null }],
    });
    yield event({ role: 'assistant' });
    for (const name of ['reasoning_content', 'reasoning', 'content', 'refusal']) {
      if (typeof message[name] !== 'string') continue;
      for (const piece of pieces(message[name])) yield event({ [name]: piece });
    }
    if (message.function_call) yield event({ function_call: message.function_call });
    for (const [i, call] of (message.tool_calls ?? []).entries()) {
      const { arguments: args, ...fn } = call.function;
      yield event({ tool_calls: [{ ...call, index: i, function: { ...fn, arguments: '' } }] });
      for (const piece of pieces(args)) {
        yield event({ tool_calls: [{ index: i, function: { arguments: piece } }] });
      }
    }
    yield event({}, finish_reason);
  }
  if (request.stream_options?.include_usage && reply.usage) yield { ...meta, choices: [], usage: reply.usage };
}
