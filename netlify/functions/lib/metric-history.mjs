import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openFor, sealFor } from './data-seal.mjs';
import { openJarvisStore } from './jarvis-store.mjs';
import { update } from './jarvis-memory.mjs';

const dayMs = 86400000;
const periods = ['raw', 'hour', 'day'];
const metricName = /^[a-z][\w.-]{0,99}$/i;
const serialByDir = new Map();
const dimensionKey = row => JSON.stringify(Object.entries(row.dims || {}).filter(([key]) => key !== 'sourceTime').sort());
const keyOf = row => [row.metric, row.source, dimensionKey(row)].join('|');
const iso = value => new Date(value).toISOString();

export const metricHistorySchema = {
  type: 'object',
  properties: { metric: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, period: { type: 'string', enum: periods } },
  required: ['metric', 'from', 'to', 'period'], additionalProperties: false,
};

function collectedKpis(report, sourceTimes, preset) {
  const sources = { funnel: 'estimating', labor: 'ghl', containers: 'ghl', pipelines: 'ghl', workforce: 'dispatch', runway: 'ledger' };
  const bounds = preset ? { preset } : { from: report.range?.from, to: report.range?.to };
  const rows = [];
  function visit(metric, value, source, dims) {
    if (Number.isFinite(value)) rows.push({ taken_at: report.generatedAt, period: 'raw', metric, value, dims, source });
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, item] of Object.entries(value)) visit(metric + '.' + field, item, source, dims);
    }
  }
  for (const [group, value] of Object.entries(report.kpis || {})) {
    const source = sources[group] || 'report';
    if (report.system?.sources?.[source]?.stale || (group === 'runway' && report.system?.sources?.cash?.stale)) continue;
    const dims = { ...bounds, sourceTime: sourceTimes[source] || null };
    if (group === 'pipelines') {
      for (const row of value || []) {
        const { count, amount, missingValue, missingDate } = row;
        visit(group, { count, amount, missingValue, missingDate }, source, { ...dims, pipelineId: row.id || row.pipelineId });
      }
    } else visit(group, value, source, dims);
  }
  return rows;
}

export function newMetricRows(previous, incoming) {
  const latest = new Map();
  for (const row of previous) if (row.period === 'raw' && (!latest.has(keyOf(row)) || latest.get(keyOf(row)).taken_at <= row.taken_at)) latest.set(keyOf(row), row);
  return incoming.filter(row => {
    const prior = latest.get(keyOf(row));
    latest.set(keyOf(row), row);
    return !prior || prior.value !== row.value || prior.dims?.sourceTime !== row.dims?.sourceTime;
  });
}

export function rollupRows(rows, now) {
  const boundary = Date.parse(iso(now).slice(0, 10));
  const cutoff = boundary - 14 * dayMs;
  const hourlyCutoff = boundary - 180 * dayMs;
  const aggregate = new Map();
  for (const row of rows) {
    if (row.period !== 'raw' || Date.parse(row.taken_at) >= boundary) continue;
    const { sourceTime, ...dims } = row.dims || {};
    for (const period of ['hour', 'day']) {
      const taken_at = row.taken_at.slice(0, period === 'hour' ? 13 : 10) + (period === 'hour' ? ':00:00.000Z' : 'T00:00:00.000Z');
      const key = [period, taken_at, keyOf(row)].join('|');
      const stat = aggregate.get(key) || { row: { ...row, period, taken_at, dims }, sum: 0, count: 0 };
      stat.sum += row.value;
      stat.count++;
      aggregate.set(key, stat);
    }
  }
  const buckets = new Map(rows.filter(row => row.period !== 'raw').map(row => [[row.period, row.taken_at, keyOf(row)].join('|'), row]));
  for (const [key, stat] of aggregate) buckets.set(key, { ...stat.row, value: stat.sum / stat.count });
  return [
    ...rows.filter(row => row.period === 'raw' && Date.parse(row.taken_at) >= cutoff),
    ...[...buckets.values()].filter(row => row.period === 'day' || Date.parse(row.taken_at) >= hourlyCutoff),
  ];
}

function backend(env, fetchImpl) {
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY)?.trim();
  const url = env.SUPABASE_URL?.trim();
  if (!key || !url) return null;
  const base = new URL(url);
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('Invalid metrics endpoint.');
  return async (path, query, body) => {
    const target = new URL('/rest/v1/' + path, base);
    target.search = new URLSearchParams(query);
    const response = await fetchImpl(target, { redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error('Metric storage HTTP ' + response.status);
    return response.status === 204 ? null : response.json();
  };
}

function fileHistory(dataDir, env) {
  const dir = join(dataDir, 'metrics');
  const fileFor = month => join(dir, month + '.jsonl');
  // Each line is encrypted on its own when data encryption is on. The rollup rewrites whole files, so older lines follow.
  const encode = (month, rows) => rows.map(row => JSON.stringify(sealFor(env, 'a2z-metrics', month, row)) + '\n').join('');
  const serial = run => {
    const current = (serialByDir.get(dir) || Promise.resolve()).then(run);
    serialByDir.set(dir, current.catch(() => {}));
    return current;
  };
  async function months() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return (await readdir(dir)).filter(name => /^\d{4}-\d{2}\.jsonl$/.test(name)).map(name => name.slice(0, 7)).sort();
  }
  async function read(month) {
    try { return (await readFile(fileFor(month), 'utf8')).trim().split('\n').filter(Boolean).map(line => openFor(env, 'a2z-metrics', month, JSON.parse(line))); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  return {
    write: rows => serial(async () => {
      const files = await months();
      const month = rows[0].taken_at.slice(0, 7);
      const previous = (await Promise.all(files.slice(-2).map(read))).flat();
      const data = encode(month, newMetricRows(previous, rows));
      if (data) await appendFile(fileFor(month), data, { mode: 0o600 });
    }),
    read: () => serial(async () => (await Promise.all((await months()).map(read))).flat()),
    rollup: now => serial(async () => {
      for (const month of await months()) {
        const rows = rollupRows(await read(month), now);
        const file = fileFor(month);
        const temp = file + '.' + randomUUID();
        await writeFile(temp, encode(month, rows), { mode: 0o600 });
        await rename(temp, file);
      }
    }),
  };
}

function blobHistory(store) {
  const prefix = 'metrics/';
  async function entries() {
    const { blobs } = await store.list({ prefix });
    return blobs.filter(row => /^metrics\/\d{4}-\d{2}-\d{2}$/.test(row.key));
  }
  const get = async key => (await store.getWithMetadata(key, { type: 'json' }))?.data || [];
  return {
    async write(rows) {
      const at = rows[0].taken_at;
      const prior = await get(prefix + iso(Date.parse(at) - dayMs).slice(0, 10));
      await update(store, prefix + at.slice(0, 10), () => [], values => {
        values.push(...newMetricRows([...prior, ...values], rows));
      });
    },
    async read() { return (await Promise.all((await entries()).map(row => get(row.key)))).flat(); },
    async rollup(now) {
      for (const { key } of await entries()) {
        if (key.slice(prefix.length) >= iso(now).slice(0, 10)) continue;
        await update(store, key, () => [], rows => rows.splice(0, rows.length, ...rollupRows(rows, now)));
      }
    },
  };
}

async function fallback(env, openStore) {
  if (env.DATA_DIR) return fileHistory(env.DATA_DIR, env);
  return blobHistory(await openStore());
}

export async function recordMetrics(report, { env = process.env, fetchImpl = fetch, sourceTimes = {}, preset, openStore = () => openJarvisStore(env) } = {}) {
  if (report.mode === 'sample' || env.METRIC_HISTORY === 'off') return;
  const rows = collectedKpis(report, sourceTimes, preset);
  if (!rows.length) return;
  const api = backend(env, fetchImpl);
  if (api) await api('rpc/a2z_record_metrics', {}, { batch: rows });
  else await (await fallback(env, openStore)).write(rows);
}

export async function rollupMetrics({ env = process.env, fetchImpl = fetch, now = Date.now(), openStore = () => openJarvisStore(env) } = {}) {
  const api = backend(env, fetchImpl);
  if (api) await api('rpc/a2z_rollup_metrics', {}, { cutoff: iso(now) });
  else await (await fallback(env, openStore)).rollup(now);
}

export async function metricHistory({ metric, from, to, period }, { env = process.env, fetchImpl = fetch, openStore = () => openJarvisStore(env) } = {}) {
  if (typeof metric !== 'string' || !metricName.test(metric) || !periods.includes(period) ||
      typeof from !== 'string' || typeof to !== 'string' || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(from) > Date.parse(to)) {
    throw new RangeError('Use a metric name, a raw, hour or day period and a valid from/to range.');
  }
  const start = iso(from);
  const end = /^\d{4}-\d{2}-\d{2}$/.test(to) ? iso(Date.parse(to) + dayMs - 1) : iso(to);
  const api = backend(env, fetchImpl);
  const rows = api ? await api('a2z_metric_snapshots', { select: 'taken_at,period,metric,value,dims,source', metric: 'eq.' + metric,
    period: 'eq.' + period, and: '(taken_at.gte.' + start + ',taken_at.lte.' + end + ')', order: 'taken_at.desc,id.desc', limit: 500 })
    : (await (await fallback(env, openStore)).read()).filter(row =>
      row.metric === metric && row.period === period && row.taken_at >= start && row.taken_at <= end
    ).sort((a, b) => b.taken_at.localeCompare(a.taken_at)).slice(0, 500);
  rows.reverse();
  const values = rows.map(row => Number(row.value));
  const first = values[0], last = values.at(-1);
  return { rows, trend: values.length ? { first, last, change: last - first, min: Math.min(...values), max: Math.max(...values) } : null };
}
