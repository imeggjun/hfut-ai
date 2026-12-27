const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegative(value) {
  const number = finiteNumber(value);
  return number !== null && number >= 0 ? number : null;
}

function groupedInteger(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function trimmedDecimal(value, digits) {
  return value
    .toFixed(digits)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');
}

export function formatCompactNumber(value) {
  const number = nonNegative(value);
  if (number === null) return '—';
  if (number >= 100_000_000) return `${trimmedDecimal(number / 100_000_000, 2)} 亿`;
  if (number >= 10_000) return `${trimmedDecimal(number / 10_000, 1)} 万`;
  return groupedInteger(number);
}

// AI4S 平台按北京时间结算每日额度，usage_day 是北京时间的自然日。
function dayWindow(usageDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(usageDay || ''));
  if (!match) return {};
  const start = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000+08:00`);
  if (Number.isNaN(start.getTime())) return {};
  return {
    startsAt: start.toISOString(),
    resetsAt: new Date(start.getTime() + ONE_DAY_MS).toISOString(),
    span: 86_400,
  };
}

function tokenMeter({ used, limit, usageDay }) {
  const remaining = Math.max(0, limit - used);
  return {
    name: '今日 Token',
    used: limit > 0 ? (used / limit) * 100 : undefined,
    amount: used,
    limit,
    unit: 'Token',
    ...dayWindow(usageDay),
    display: `已用 ${formatCompactNumber(used)} / ${formatCompactNumber(limit)} Token · 还剩 ${formatCompactNumber(remaining)}`,
  };
}

function requestMeter({ used, limit, usageDay }) {
  if (limit > 0) {
    return {
      name: '今日请求',
      used: (used / limit) * 100,
      amount: used,
      limit,
      unit: '次',
      ...dayWindow(usageDay),
      display: `已用 ${groupedInteger(used)} / ${groupedInteger(limit)} 次`,
    };
  }
  return {
    name: '今日请求',
    display: `已用 ${groupedInteger(used)} 次`,
    ...dayWindow(usageDay),
    aside: true,
  };
}

function billingWindows(billing) {
  if (!billing || typeof billing !== 'object') return [];
  const unlimited = billing.unlimited === true;
  const usageDay = billing.usage_day;
  const dailyUsed = nonNegative(billing.daily_token_used);
  const dailyLimit = nonNegative(billing.daily_token_limit);
  const dailyRequestUsed = nonNegative(billing.daily_request_used);
  const dailyRequestLimit = nonNegative(billing.daily_request_limit);
  const windows = [];

  if (unlimited) {
    windows.push({
      name: '今日 Token',
      display: `不限量 · 已用 ${formatCompactNumber(dailyUsed ?? 0)} Token`,
      ...dayWindow(usageDay),
      aside: true,
    });
  } else if (dailyUsed !== null && dailyLimit !== null && dailyLimit > 0) {
    windows.push(tokenMeter({ used: dailyUsed, limit: dailyLimit, usageDay }));
  }

  if (dailyRequestUsed !== null) {
    windows.push(
      requestMeter({
        used: dailyRequestUsed,
        limit: dailyRequestLimit ?? 0,
        usageDay,
      })
    );
  }
  return windows;
}

function overviewWindows(overview) {
  const summary = overview?.model_summary || overview?.summary;
  if (!summary || typeof summary !== 'object') return [];
  const tokens = nonNegative(summary.total_tokens);
  const requests = nonNegative(summary.api_requests ?? summary.request_count ?? summary.requests);
  if (tokens === null && requests === null) return [];
  return [
    {
      name: '近 30 天',
      display: `${formatCompactNumber(tokens ?? 0)} Token · ${groupedInteger(requests ?? 0)} 次请求`,
      aside: true,
    },
  ];
}

function modelUsage(item) {
  if (!item || typeof item !== 'object') return null;
  for (const source of [item.usage, item.stats, item]) {
    if (!source || typeof source !== 'object') continue;
    const input = nonNegative(source.input_tokens);
    const output = nonNegative(source.output_tokens);
    const total = nonNegative(source.total_tokens);
    const requests = nonNegative(source.request_count ?? source.api_requests ?? source.requests);
    if (input === null && output === null && total === null && requests === null) continue;
    return {
      tokens: total ?? (input ?? 0) + (output ?? 0),
      requests: requests ?? 0,
    };
  }
  return null;
}

function modelUsageWindows(models) {
  const items = Array.isArray(models?.items) ? models.items : [];
  const rows = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.deleted_at) continue;
    const categories = Array.isArray(item.categories) ? item.categories : [];
    if (categories.length && !categories.includes('llm')) continue;
    const usage = modelUsage(item);
    if (!usage) continue;
    const { tokens, requests } = usage;
    if (tokens === 0 && requests === 0) continue;
    const name = String(item.name || item.effective_name || item.id || '模型');
    rows.push({ name, tokens, requests });
  }
  rows.sort((left, right) => right.tokens - left.tokens || right.requests - left.requests);
  return rows.slice(0, 6).map(({ name, tokens, requests }) => ({
    name,
    display: `${formatCompactNumber(tokens)} Token · ${groupedInteger(requests)} 次`,
    aside: true,
  }));
}

export function buildUsageReport({ billing, overview, models } = {}) {
  const windows = [
    ...billingWindows(billing),
    ...overviewWindows(overview),
    ...modelUsageWindows(models),
  ];
  const billingObject = billing && typeof billing === 'object' ? billing : null;
  const dailyLimit = nonNegative(billingObject?.daily_token_limit);
  const unlimited = billingObject?.unlimited === true;
  let plan = 'AI4S 科研一体化平台';
  if (unlimited) plan = 'AI4S · 不限量';
  else if (dailyLimit !== null && dailyLimit > 0) {
    plan = `AI4S · 每日 ${formatCompactNumber(dailyLimit)} Token`;
  } else if (!billingObject) {
    plan = '';
  }
  return { ...(plan ? { plan } : {}), windows };
}
