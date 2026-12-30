import { setTimeout as delay } from 'node:timers/promises';
import { checkCompletion, completionEvents, parseResponse } from './chat-format.mjs';
import { createWebRecovery } from './web-results.mjs';

const temporary = new Set([408, 429, 500, 502, 503, 504]);
const notice = '【资料缺失】部分网页结果不可用，本次回答未使用这些原文。\n\n';
const SMALL_BUDGET_MAX = 512;
const RAISED_BUDGET = 1024;

// 仅针对「请求显式给了很小的输出上限，模型把预算耗在推理上导致空正文 + finish_reason=length」，
// 自动提额重试一次。带工具定义或响应含任何工具调用的截断一律不放宽，继续由 422 拒绝。
export function budgetRetryForEmptyLength(upstream, reply, issue) {
  if (issue !== 'length') return null;
  const choices = reply?.choices;
  if (!Array.isArray(choices) || !choices.length) return null;
  if (upstream.tools?.length || upstream.functions?.length) return null;
  if (choices.some(c => c?.message?.tool_calls?.length || c?.message?.function_call)) return null;
  if (choices.some(c => {
    const m = c?.message;
    return (typeof m?.content === 'string' && m.content.trim()) ||
      (typeof m?.refusal === 'string' && m.refusal.trim());
  })) return null;
  const keys = ['max_tokens', 'max_completion_tokens']
    .filter(key => Number.isInteger(upstream[key]) && upstream[key] > 0 && upstream[key] <= SMALL_BUDGET_MAX);
  if (!keys.length) return null;
  const next = { ...upstream };
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (Number.isInteger(next[key]) && next[key] > 0) next[key] = Math.max(RAISED_BUDGET, next[key]);
  }
  return next;
}

export function retryDelay(value, attempt) {
  const fallback = [3000, 8000][attempt - 1];
  if (!value || (!/^\d+$/.test(value) && !value.includes('GMT'))) return fallback;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (Number.isNaN(ms)) return fallback;
  return ms > 600000 ? null : Math.max(0, ms);
}

async function collect(session, options, maxBytes) {
  const controller = new AbortController();
  const chunks = [];
  let size = 0;
  let head;
  let result;
  try {
    result = await session.streamFetch({
      ...options, signal: AbortSignal.any([options.signal, controller.signal]),
      onHead(value) { head = value; },
      onChunk(chunk) {
        size += chunk.length;
        if (size > maxBytes) controller.abort();
        else chunks.push(chunk);
      },
    });
  } catch {
    result = { kind: 'network-error' };
  }
  if (size > maxBytes) return { issue: 'oversized' };
  if (result.kind === 'login' || result.kind === 'failed' || result.kind === 'aborted') return result;
  const status = head?.status ?? result.status;
  const reply = parseResponse(Buffer.concat(chunks, size));
  if (status >= 400) return { status, reply, retryAfter: head?.headers?.['retry-after'] };
  if (result.kind !== 'ok' || !status) return { issue: 'network' };
  return { status, reply };
}

export function createBufferedChat({
  heartbeatMs = 15000, maxBytes = 32 * 1024 * 1024,
  webRecovery = process.env.HFUT_AI_WEB_RECOVERY === '1',
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
} = {}) {
  const prepare = webRecovery ? createWebRecovery() : null;
  const stats = { requests: 0, active: 0, completed: 0, failed: 0, cancelled: 0 };
  const recovery = { retries: 0, webRecovery, webRetries: 0, webRecovered: 0, inspectionStopped: 0 };

  async function handle({ session, options, request, res, corsHeaders, sendJson, onChunk, login, holdLogin, sessionId, log }) {
    const { signal } = options;
    const stream = Boolean(request.stream);
    const headers = { ...options.headers, accept: 'application/json' };
    const begin = () => {
      if (!res.headersSent) res.writeHead(200, {
        ...corsHeaders, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      });
    };
    const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';
    const fail = (status, code, message, error, retryAfter) => {
      if (res.destroyed || res.writableEnded) return;
      const data = { error: { type: code, code, ...error, message } };
      if (res.headersSent) res.end(frame(data));
      else sendJson(res, status, data, retryAfter ? { ...corsHeaders, 'retry-after': retryAfter } : corsHeaders);
      log(status, code + ' attempt=' + attempt);
    };
    const beat = stream && setInterval(() => {
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
      begin();
      res.write(': keep-alive\n\n');
    }, heartbeatMs);
    stats.requests++;
    stats.active++;
    let completed = false;
    let recovering = false;
    let loginRetried = false;
    let budgetRaised = false;
    let currentUrl = options.url;
    let attempt = 0;
    try {
      const web = prepare?.(request, options.headers.authorization, sessionId);
      let upstream = { ...request, stream: false, messages: web?.messages ?? request.messages };
      delete upstream.stream_options;
      delete upstream.prompt_cache_key;
      for (attempt = 1; attempt <= 3; attempt++) {
        signal.throwIfAborted();
        const result = await collect(session, {
          ...options, url: currentUrl, headers, body: Buffer.from(JSON.stringify(upstream)),
        }, maxBytes);
        signal.throwIfAborted();
        const { status, reply, retryAfter } = result;
        if (result.kind === 'login') {
          if (!res.headersSent && holdLogin && !loginRetried) {
            const refreshedUrl = await holdLogin();
            if (refreshedUrl) {
              currentUrl = refreshedUrl;
              loginRetried = true;
              attempt--;
              continue;
            }
          }
          return fail(401, 'webvpn_auth_required', login());
        }
        if (result.kind === 'failed') return fail(502, 'webvpn_upstream_failed', '学校网关无法连接目标服务，请检查登录状态。');
        if (result.kind === 'aborted') return res.destroy();
        if (result.issue === 'oversized') return fail(502, 'response_too_large', '上游回复超过缓冲限制，请缩短输出。');
        if (status) session.noteAuthSuccess();

        const error = typeof reply?.error === 'string' ? { message: reply.error } : reply?.error;
        const detail = [error?.type, error?.code, error?.message].join(' ');
        const inspection = status === 400 && [error?.type, error?.code].includes('data_inspection_failed');
        const permanent = /quota|insufficient|balance|额度|余额|欠费|context_length|maximum context|data_inspection_failed|content_filter|invalid_api_key|permission/i.test(detail);
        const issue = result.issue || (status < 400 && !error && checkCompletion(reply, request.n ?? 1));
        if (!budgetRaised && attempt < 3) {
          const raised = budgetRetryForEmptyLength(upstream, reply, issue);
          if (raised) {
            budgetRaised = true;
            upstream = raised;
            recovery.retries++;
            log(status || 200, 'attempt=' + attempt + ' length_budget_raised=' +
              (upstream.max_completion_tokens ?? upstream.max_tokens));
            continue;
          }
        }
        if (issue === 'length') return fail(422, 'length', '输出已达长度限制，未交付不完整的工具调用或空回答。');
        if (issue === 'filtered') return fail(422, 'content_filter', '平台未返回可用输出，已停止请求。');
        if (!issue && status === 200 && !error) {
          const previous = new Set(request.messages.filter(m => m?.role === 'tool').map(m => m.tool_call_id));
          if (reply.choices.some(c => c.message.tool_calls?.some(call => previous.has(call.id)))) {
            return fail(409, 'repeated_tool_call', '工具调用编号已出现在执行结果中，请核对任务进度。');
          }
          clearInterval(beat);
          web?.succeeded();
          if (recovering) recovery.webRecovered++;
          if (web?.changed && (!request.response_format || request.response_format.type === 'text')) {
            for (const { message } of reply.choices) {
              if (message.content && !message.tool_calls?.length && !message.function_call) {
                message.content = notice + message.content;
              }
            }
          }
          if (stream) {
            begin();
            for (const event of completionEvents(reply, request)) {
              signal.throwIfAborted();
              await onChunk(frame(event));
            }
            signal.throwIfAborted();
            res.end('data: [DONE]\n\n');
          } else sendJson(res, 200, reply, corsHeaders);
          completed = true;
          log(200, 'attempt=' + attempt + (web?.changed ? ' web_unavailable' : ''));
          return;
        }

        let retry = !permanent && !recovering && (temporary.has(status) || Boolean(issue));
        if (inspection) {
          retry = !recovering && attempt < 3 && /\binput text data\b/i.test(error.message) &&
            !/\boutput\b/i.test(error.message) && web?.rejected();
          if (retry) recovering = true;
          else recovery.inspectionStopped++;
        }
        const wait = attempt < 3 && retry ? retryDelay(retryAfter, attempt) : null;
        if (wait == null) {
          if (status >= 400 || error) {
            const code = inspection ? 'data_inspection_failed' : 'upstream_error';
            const message = inspection
              ? '平台审核未通过，已保留原对话。请核对原始资料和任务上下文。' + (error?.message || '')
              : error?.message || '平台请求失败，请检查登录、权限和账号额度。';
            return fail(status >= 400 ? status : 502, code, message, error, retryAfter);
          }
          return fail(502, 'incomplete_response', '上游回复中断或工具参数不完整，未交付工具调用。');
        }
        recovery.retries++;
        if (recovering) recovery.webRetries++;
        log(status || 502, 'attempt=' + attempt + ' retry_ms=' + wait + (recovering ? ' web_unavailable' : ''));
        await sleep(wait, signal);
      }
    } catch (error) {
      if (!signal.aborted) {
        log(502, 'chat_proxy_error: ' + String(error?.message || error).split('\n')[0]);
        fail(502, 'chat_proxy_error', '代理处理回复失败，请检查服务状态。');
      }
    } finally {
      clearInterval(beat);
      stats.active--;
      if (signal.aborted) stats.cancelled++;
      else if (completed) stats.completed++;
      else stats.failed++;
    }
  }
  return { handle, stats, recovery };
}
