import { groqModelName } from './groq.mjs';
import { readFile, mkdir, rename, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { openFor, sealFor } from './data-seal.mjs';
import { recordMetrics } from './metric-history.mjs';
import { ExposedError, number } from './http.mjs';
import { cashBalance, containerPipelineId, exportFeed, makeAccount, netlifyDeploy, openDeals, siteKeys, source, twilioBalance, wonSalesCached } from './sources.mjs';
import { containerSales as summarizeContainers, day, funnel, pipelineSales, signals, staleBids, unscheduledWins, WON_DAYS, makeCreditBalance, netlifyCreditBalance, rangeFor, runway, workforce, workforceTrace, laborRosterEntries } from './metrics.mjs';
import { appStore, SETTINGS_KEY } from './store.mjs';
import { HISTORY_KEY, sourceState } from './source-history.mjs';
import { coreEnabled, coreSql, wonSalesForRange } from './core-store.mjs';

// One entry per distinct configuration, not per env object: a caller that passes a copy of process.env must still hit
// the same read. The key is a hash of the env contents (never logged), recomputed per call so late env changes count.
const cache = new Map();
const ttl = 90_000;
const cacheKey = env => createHash('sha1').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex');
// Sources objects whose metrics were already stored, per range, so a cached call does not write history again.
const recorded = new WeakMap();

// USE_CORE_STORAGE=true: won sales come from the shared core database (read only) instead of GoHighLevel.
// Cached per config, Pacific day and date range. Same stale-while-revalidate as the report read: past the 90 s
// window the last good read is served at once and one background read replaces it. A failed read never replaces a
// good one. A core failure with nothing to serve is reported, never silently replaced by the GoHighLevel pull
// (APP_CONTRACT.md).
const coreCache = new Map();
const useCore = env => env.DATA_MODE !== 'sample' && coreEnabled(env);
function coreSales(env, today, range) {
  const configKey = cacheKey(env);
  let entries = coreCache.get(configKey);
  if (!entries) coreCache.set(configKey, entries = new Map());
  const key = today + '|' + range.from + '|' + range.to;
  const previous = entries.get(key);
  const age = previous?.finishedAt ? Date.now() - previous.finishedAt : null;
  const limit = ttl + staleLimit(env);
  const stale = record => record.promise.then(value => ({ ...value, stale: true, lastSuccessAt: value.checkedAt }));
  if (previous && (!previous.finishedAt || age < ttl)) return previous.promise;
  if (previous?.refreshing) return age < limit ? stale(previous) : previous.refreshing;
  for (const [k, v] of entries) if (v.finishedAt && Date.now() - v.finishedAt >= limit) entries.delete(k);
  if (entries.size >= 20) entries.delete(entries.keys().next().value);
  const record = { finishedAt: null, ok: false };
  record.promise = source(async () => {
    try {
      return await wonSalesForRange(await coreSql(env), range);
    } catch (error) {
      console.warn('Core won sales unavailable:', error?.code || error?.name || 'error');
      throw new ExposedError(error instanceof RangeError ? error.message : 'Core storage unavailable');
    }
  }).then(result => { record.finishedAt = Date.now(); record.ok = result.status === 'ok'; return result; });
  if (!(previous?.ok && age < limit)) { entries.set(key, record); return record.promise; }
  // Serve the last good read now. The new read takes its place only if it succeeds.
  previous.refreshing = record.promise;
  record.promise.then(() => { if (record.ok && entries.get(key) === previous) entries.set(key, record); }).finally(() => { previous.refreshing = null; });
  return stale(previous);
}

function sample(today) {
  const earlier = new Date(today + 'T00:00:00Z');
  earlier.setUTCDate(earlier.getUTCDate() - 12);
  const salesDay = earlier.toISOString().slice(0, 10);
  const names = ['Miguel Torres', 'Dana Brooks', 'Luis Ortega', 'Sam Patel', 'Rico Alvarez', 'Jordan Lee', 'Tony Nguyen', 'Chris Moreno',
    'Andre Wallace', 'Kim Sato', 'Jose Ramirez', 'Pat Kelly', 'Eddie Flores', 'Marcus Hill'];
  const crew = names.map((name, i) => ({ id: 'w' + i, name, role: i % 8 === 0 ? 'Foreman' : i % 3 ? 'Laborer' : 'Operator' }));
  const bench = ['Ray Castillo', 'Nina Diaz', 'Omar Haddad', 'Leo Grant', 'Tess Romero', 'Victor Cruz', 'Ben Ochoa', 'Gabe Silva']
    .map((name, i) => ({ id: 'b' + i, name, role: i % 3 ? 'Laborer' : 'Operator' }));
  return {
    estimating: { version: 1, mainPipelineId: 'demo', pipelines: [{ id: 'demo', stages: [{ id: 'sent', name: 'Proposal Sent' }] }],
      opportunities: Array.from({ length: 18 }, (_, i) => ({
        id: String(i), pipelineId: 'demo', createdAt: i < 5 ? today : salesDay, stageId: i < 7 ? 'sent' : 'other',
        stageAt: i < 3 ? today : salesDay, status: i >= 14 ? 'won' : 'open', statusAt: today,
      })) },
    dispatch: { jobs: [
      { jobId: 'a', name: 'Harbor Plaza interior demo', active: true, reportDate: today, crew: crew.slice(0, 8) },
      { jobId: 'b', name: 'Bristol St. strip out', active: true, reportDate: today, crew: crew.slice(8, 14) },
    ],
      workers: [...crew, ...bench, { id: 'off', name: 'Off roster', active: false }],
      bookings: [
        { kind: 'job', jobType: 'hourly', at: today, opportunityId: 'lab', monetaryValue: 9200 },
        { kind: 'job', jobType: 'hourly', at: salesDay, opportunityId: 'lab2', monetaryValue: 3600 },
        { kind: 'job', jobType: 'hourly', at: salesDay, opportunityId: 'lab3', monetaryValue: 2150 },
      ],
      health: { pendingGhlScheduleSyncs: 2, makeRuns30d: [{ ok: 113, bad: 3 }] } },
    cash: { balance: 82000, asOf: today + 'T12:00:00Z' },
    ledger: { bills: [{ payments: [{ amount: 87000, date: salesDay }] }] },
    ghl: { pipelines: [{ id: 'demo', name: 'Demolition Bids' }, { id: 'multi', name: 'Multiple GCs Bidding' },
      { id: 'F8i8hB7E5xHrJbJUXFr4', name: 'Containers' }, { id: 'labor', name: 'Labor' }],
    opportunities: [
      { id: 'd1', name: 'Harbor Plaza interior demo', pipelineId: 'demo', status: 'won', value: 48500, at: today },
      { id: 'd2', name: 'Bristol St. retail strip out', pipelineId: 'demo', status: 'won', value: 21750, at: salesDay },
      { id: 'd3', name: 'Fairview office TI demo', pipelineId: 'demo', status: 'won', value: 12400, at: salesDay },
      { id: 'd4', name: 'Newport clinic soft demo', pipelineId: 'demo', status: 'won', value: 6800, at: today },
      { id: 'm1', name: 'Irvine tower bid', pipelineId: 'multi', status: 'won', value: 16200, at: salesDay },
      { id: 'con', name: '40 yd roll off, Main St.', pipelineId: 'F8i8hB7E5xHrJbJUXFr4', status: 'won', value: 5400, at: today },
      { id: 'con2', name: '20 yd roll off, Baker St.', pipelineId: 'F8i8hB7E5xHrJbJUXFr4', status: 'won', value: 1850, at: salesDay },
      { id: 'l1', name: 'Labor crew, Anaheim warehouse', pipelineId: 'labor', status: 'won', value: 9200, at: today },
      { id: 'l2', name: 'Labor crew, Tustin school', pipelineId: 'labor', status: 'won', at: today },
    ], openDeals: [{ id: '3', name: 'Anaheim warehouse gut', value: 28400 }, { id: '4', name: 'Costa Mesa suite demo', value: 7900 },
      { id: '5', name: 'Orange tile removal', value: 3200 }, { id: '6', name: 'Irvine lab strip out', value: 15600 }] },
    twilio: { balance: 48.72, currency: 'USD', asOf: today },
    make: { usage: [{ date: today, credits: 296 }], org: { allowance: 5500, consumed: 296, lastReset: today.slice(0, 8) + '01T00:00:00Z', nextReset: null, fields: [] } },
    builds: Object.fromEntries(Object.keys(siteKeys).map(name => [name, { state: 'ready', publishedAt: today, latestState: 'ready' }])),
  };
}

// The won-jobs to-do list looks back 90 days whatever the date picker says.
const recentRange = today => ({ from: new Date(Date.parse(today) - WON_DAYS * 86400000).toISOString().slice(0, 10), to: today });

async function readSources(env, today) {
  if (env.DATA_MODE === 'sample') {
    const { builds, ...data } = sample(today);
    const ok = data => ({ status: 'ok', data, ms: 0, checkedAt: new Date().toISOString() });
    return { ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, ok(v)])), billing: { status: 'ok', data: {} }, builds: Object.fromEntries(Object.entries(builds).map(([k, v]) => [k, ok(v)])) };
  }

  // Whole-read budget, retries included. Netlify keeps it under the 10 s function limit. The VM (A2Z_STORE_DIR set) keeps 16 s.
  const budget = Number(env.SOURCE_BUDGET_MS) || (env.A2Z_STORE_DIR ? 16000 : 9000);
  const signal = AbortSignal.timeout(Math.min(Math.max(budget, 2000), 25000));
  const ledger = source(() => exportFeed(env, 'LEDGER', ['bills'], signal));
  const estimating = source(() => exportFeed(env, 'ESTIMATING', ['opportunities', 'pipelines'], signal));
  const tasks = {
    estimating,
    dispatch: source(() => exportFeed(env, 'DISPATCH', ['jobs', 'bookings'], signal)),
    cash: ledger.then(async result => {
      const bank = result.data?.cashBalance;
      if (bank?.status === 'ok' && bank.currency === 'USD' && Number.isFinite(bank.balance) && day(bank.asOf)) {
        return { status: 'ok', data: { balance: bank.balance, asOf: bank.asOf } };
      }
      if (bank?.status === 'error' || bank?.status === 'ok') {
        return { status: 'error', detail: 'Ledger bank balance unavailable' };
      }
      if (env.CASH_BALANCE_URL) return source(() => cashBalance(env, signal));
      if (result.status === 'error') return { status: 'error', detail: 'Ledger export unavailable' };
      return { status: 'setup', detail: 'Configure a bank connection on the Ledger' };
    }),
    ledger,
    // Flag on: core read for the default month-to-date range. report() reads the requested range the same way.
    ghl: useCore(env) ? coreSales(env, today, { from: today.slice(0, 7) + '-01', to: today }) : source(async () => {
      // Open-bid names are extra: asked for only when a bid is waiting, and a failed read never takes won sales down.
      const names = estimating.then(r => staleBids(r.data, null, today)?.count ? openDeals(env, signal) : null).catch(() => null);
      const [won, open] = await Promise.all([wonSalesCached(env, signal), names]);
      return { ...won, openDeals: open };
    }),
    twilio: source(() => twilioBalance(env, signal)),
    make: source(() => makeAccount(env, signal)),
    // Billing inputs saved on the Alerts page. Read with the other sources, so once per cache window.
    billing: env.DATA_MODE === 'test' ? { status: 'ok', data: {} } : appStore().get(SETTINGS_KEY, { type: 'json' }).then(s => ({ status: 'ok', data: s?.billing || {} })).catch(() => ({ status: 'ok', data: {} })),
    builds: Promise.all(Object.entries(siteKeys).map(async ([name, key]) => [name, await source(() => netlifyDeploy(env, key, signal))])).then(Object.fromEntries),
  };
  const entries = await Promise.all(Object.entries(tasks).map(async ([name, task]) => [name, await task]));
  return Object.fromEntries(entries.map(([name, result]) => [name, name === 'builds' ? result : { ...result, checkedAt: result.checkedAt || new Date().toISOString() }]));
}

// Stale-while-revalidate on the VM (A2Z_STORE_DIR set; REPORT_STALE_MS overrides, 0 turns it off). Past the 90 s
// window the last good read is served at once and one background refresh runs, so a voice turn never waits on the
// slowest source (GoHighLevel pages through every won deal). Data older than the stale limit, or from another day,
// is never served: that turn waits for a fresh read. A failed refresh keeps the last good read until it ages out.
const staleLimit = env => {
  const set = Number(env.REPORT_STALE_MS);
  return env.REPORT_STALE_MS !== undefined && env.REPORT_STALE_MS !== '' && Number.isFinite(set) && set >= 0 ? set : env.A2Z_STORE_DIR ? 600_000 : 0;
};

// How long a last good source value may stand in for a failed read. The VM uses its stale limit. Netlify does not serve stale reads,
// but a warm instance still keeps the last good value of one source for 15 minutes when only that source times out. It is marked stale.
const keepLimit = env => staleLimit(env) || (env.REPORT_STALE_MS === undefined || env.REPORT_STALE_MS === '' ? 900_000 : 0);

// Preserve successful source values on transient failures, including independent deploy checks.
const transient = state => state?.status === 'error' && !/^Upstream HTTP (?:400|401|403|404|422)$/.test(state.detail || '');
function keepSource(fresh, old, limit) {
  const goodAt = old?.lastSuccessAt || old?.checkedAt;
  if (!transient(fresh) || !old?.data || (old.status !== 'ok' && !old.stale) || !Number.isFinite(Date.parse(goodAt)) || Date.now() - Date.parse(goodAt) >= limit) return fresh;
  return { ...fresh, data: old.data, stale: true, lastSuccessAt: goodAt };
}
function mergeSources(fresh, old, env) {
  if (!old || !keepLimit(env)) return fresh;
  const limit = ttl + keepLimit(env);
  const results = Object.fromEntries(Object.entries(fresh).map(([key, value]) => [key, key === 'builds'
    ? Object.fromEntries(Object.entries(value).map(([name, result]) => [name, keepSource(result, old.builds?.[name], limit)]))
    : keepSource(value, old[key], limit)]));
  if (/^Upstream HTTP (?:401|403)$/.test(fresh.ledger?.detail || '') && results.cash?.stale) results.cash = fresh.cash;
  return results;
}

function expireStale(sources, env) {
  const limit = ttl + keepLimit(env);
  const expire = value => value?.stale && Date.now() - Date.parse(value.lastSuccessAt) >= limit
    ? (({ data, stale, ...rest }) => rest)(value) : value;
  if (!Object.values(sources).some(value => value?.stale && expire(value) !== value) && !Object.values(sources.builds || {}).some(value => expire(value) !== value)) return sources;
  return Object.fromEntries(Object.entries(sources).map(([key, value]) => [key, key === 'builds'
    ? Object.fromEntries(Object.entries(value).map(([name, result]) => [name, expire(result)])) : expire(value)]));
}

// One private snapshot per VM data directory. Reuse only the same configuration and Pacific day.
const restored = new Map();
const persistEnabled = env => env.REPORT_PERSIST_CACHE === '1' && env.A2Z_STORE_DIR && env.DATA_MODE !== 'sample';
const snapshotKey = env => cacheKey(Object.fromEntries(Object.entries(env).filter(([key]) => /^(ESTIMATING_|DISPATCH_|LEDGER_|CASH_|GHL_|CORE_|TWILIO_|MAKE_|NETLIFY_|SUPABASE_|USE_CORE_STORAGE$|DATA_MODE$)/.test(key))));
const snapshotLimit = 8 * 1024 * 1024;
const snapshotPath = env => join(env.A2Z_STORE_DIR, 'report-snapshot.json');
async function restoreSnapshot(env, today) {
  if (!persistEnabled(env)) return;
  const key = cacheKey(env);
  if (cache.has(key)) return;
  if (!restored.has(key)) restored.set(key, (async () => {
    try {
      if ((await stat(snapshotPath(env))).size > snapshotLimit * 1.4) return; // encrypted text is a third longer
      const snapshot = openFor(env, 'report-snapshot', 'snapshot', JSON.parse(await readFile(snapshotPath(env), 'utf8')));
      if (!cache.has(key) && snapshot.version === 1 && snapshot.key === snapshotKey(env) && snapshot.today === today &&
          Number.isFinite(snapshot.finishedAt) && snapshot.finishedAt <= Date.now() && Date.now() - snapshot.finishedAt < ttl + staleLimit(env) && snapshot.sources?.builds) {
        cache.set(key, { today, finishedAt: snapshot.finishedAt, promise: Promise.resolve(snapshot.sources), value: snapshot.sources });
      }
    } catch { /* Missing, invalid or expired snapshots get a normal source refresh. */ }
  })());
  return restored.get(key);
}
async function persistSnapshot(env, key, record, sources) {
  if (!persistEnabled(env) || cache.get(key) !== record) return;
  const path = snapshotPath(env), temporary = path + '.' + randomUUID();
  try {
    await mkdir(env.A2Z_STORE_DIR, { recursive: true, mode: 0o700 });
    const snapshot = { version: 1, key: snapshotKey(env), today: record.today, finishedAt: record.finishedAt, sources };
    if (Buffer.byteLength(JSON.stringify(snapshot)) > snapshotLimit) { console.warn('Report snapshot exceeds the size limit.'); return; }
    await writeFile(temporary, JSON.stringify(sealFor(env, 'report-snapshot', 'snapshot', snapshot)), { mode: 0o600, flag: 'wx' });
    if (cache.get(key) === record) await rename(temporary, path);
  } catch { console.warn('Report snapshot unavailable.'); }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}

export function reportReadiness(env = process.env) {
  if (env.DATA_MODE === 'sample') return { ready: true, ageMs: 0 };
  const record = cache.get(cacheKey(env));
  const last = record?.kept || record;
  const ageMs = last?.finishedAt ? Date.now() - last.finishedAt : null;
  const configured = ['estimating', 'dispatch', 'ledger'].filter(name => env[name.toUpperCase() + '_URL']);
  if (useCore(env) || env.GHL_PIT_TOKEN) configured.push('ghl');
  const required = String(env.MCP_READY_SOURCES ?? configured.join(',')).split(',').map(value => value.trim()).filter(Boolean);
  const sources = last?.value;
  const freshEnough = last?.today === day(new Date()) && ageMs !== null && ageMs < ttl + staleLimit(env);
  const healthy = required.every(name => sources?.[name]?.status === 'ok' && (!sources[name].stale || Date.now() - Date.parse(sources[name].lastSuccessAt) < ttl + staleLimit(env)));
  return { ready: !required.length || freshEnough && healthy, ageMs };
}

function startRead(key, env, today, kept) {
  const record = { today, finishedAt: null, kept };
  record.promise = readSources(env, today).then(result => {
    const sources = mergeSources(result, kept?.value, env);
    record.finishedAt = Date.now();
    record.kept = null;
    record.value = sources;
    void persistSnapshot(env, key, record, sources);
    return sources;
  }).catch(error => {
    if (cache.get(key) === record) {
      if (kept) cache.set(key, kept); else cache.delete(key);
    }
    throw error;
  });
  cache.set(key, record);
  return record;
}

// info (optional) receives the debug facts: state fresh|stale|miss, ageMs, staleEnabled, missReason.
function cachedSources(env, today, info = {}) {
  const key = cacheKey(env);
  const previous = cache.get(key);
  const stale = staleLimit(env);
  const limit = ttl + stale;
  // A refresh is running over a last good read: keep serving that read until the refresh lands or the read ages out.
  const base = previous?.kept ?? previous;
  const age = base?.finishedAt ? Date.now() - base.finishedAt : null;
  const usable = base?.today === today && age !== null && age < limit;
  info.staleEnabled = stale > 0;
  info.ageMs = age;
  if (previous?.today === today && (!previous.finishedAt || Date.now() - previous.finishedAt < ttl)) {
    info.state = previous.finishedAt ? 'fresh' : previous.kept && usable ? 'stale' : 'miss';
    info.missReason = info.state === 'fresh' ? 'none' : 'no_record';
    return previous.kept && usable ? previous.kept.promise : previous.promise;
  }
  info.state = usable ? 'stale' : 'miss';
  info.missReason = usable ? 'none' : !base || age === null ? 'no_record' : base.today !== today ? 'other_day'
    : stale === 0 ? 'stale_disabled' : age >= limit ? 'too_old' : 'other';
  const keepable = base?.today === today && age !== null && age < ttl + keepLimit(env);
  const record = startRead(key, env, today, usable || keepable ? base : null);
  if (!usable) return record.promise;
  record.promise.catch(() => {});
  return base.promise;
}

// Background warm read for the long-running server. Same single-flight path as a request: a read already in flight
// for today is joined, never doubled. Resolves when the read lands; callers catch.
export async function refreshReport(env = process.env, now = new Date()) {
  const key = cacheKey(env);
  const today = day(now);
  if (persistEnabled(env)) await restoreSnapshot(env, today);
  const previous = cache.get(key);
  if (previous?.today === today && !previous.finishedAt) return previous.promise;
  const base = previous?.kept ?? previous;
  const usable = base?.today === today && base.finishedAt && Date.now() - base.finishedAt < ttl + staleLimit(env);
  const read = startRead(key, env, today, usable ? base : null).promise;
  // Core reads per range are cached on their own. Warm every preset so no voice turn waits on the database.
  if (!useCore(env)) return read;
  const presets = [...['today', 'wtd', 'mtd', '30d', 'ytd'].map(preset => rangeFor({ preset }, now)), recentRange(today)].map(range => coreSales(env, today, range));
  return Promise.all([read, ...presets]).then(([result]) => result);
}

// Per-record memo of everything derived from a read (KPIs, signals, definitions), so a cached call only restamps time.
const memos = new WeakMap();

export async function report(input = {}, env = process.env, now = new Date()) {
  const t0 = performance.now();
  const range = rangeFor(input, now);
  const today = day(now);
  const info = {};
  if (persistEnabled(env)) await restoreSnapshot(env, today);
  const sources = expireStale(await cachedSources(env, today, info), env);
  const t1 = performance.now();
  const memoKey = range.from + '|' + range.to;
  const memoized = !useCore(env) && memos.get(sources)?.get(memoKey);
  const base = memoized || await build(sources, range, today, env, now);
  if (!memoized && !useCore(env)) {
    if (!memos.has(sources)) memos.set(sources, new Map());
    const entries = memos.get(sources);
    if (entries.size >= 20) entries.delete(entries.keys().next().value);
    entries.set(memoKey, base);
  }
  const result = { ...base, generatedAt: now.toISOString(), cache: { state: info.state, ageMs: info.ageMs } };
  const t2 = performance.now();
  const seen = recorded.get(sources) || recorded.set(sources, new Set()).get(sources);
  const preset = input.from && input.to ? null : input.preset || 'mtd';
  const recordKey = memoKey + '|' + preset;
  if (!seen.has(recordKey)) {
    if (seen.size >= 200) seen.delete(seen.values().next().value);
    seen.add(recordKey);
    const timestamps = Object.fromEntries(Object.entries(sources).map(([source, state]) => [source,
      state?.lastSuccessAt || state?.data?.asOf || state?.data?.generatedAt || state?.data?.updatedAt || null]));
    const write = recordMetrics(result, { env, sourceTimes: timestamps, preset }).catch(() => {
      seen.delete(recordKey);
      console.warn('Metric snapshot unavailable.');
    });
    // The VM writes off the request path. Netlify may freeze after the response, so it still waits.
    if (!env.A2Z_STORE_DIR) await write;
  }
  if (env.REPORT_DEBUG === '1') {
    const ms = v => Math.round(v * 10) / 10;
    console.log('report ' + JSON.stringify({ cacheState: info.state, ageMs: info.ageMs, staleEnabled: info.staleEnabled, missReason: info.missReason,
      phases: { lookupMs: ms(t1 - t0), computeMs: ms(t2 - t1), recordMs: ms(performance.now() - t2) }, totalMs: ms(performance.now() - t0) }));
  }
  return result;
}

const salesExclude = config => [config.GHL_MULTI_GC_PIPELINE_ID, ...(config.SALES_EXCLUDE_PIPELINE_IDS || '').split(',')]
  .map(x => x?.trim()).filter(x => x && x !== 'off');

async function build(sources, range, today, env, now) {
  const { estimating, dispatch, ledger, cash, twilio, make, builds } = sources;
  const ghl = useCore(env) ? await coreSales(env, today, range) : sources.ghl;
  const billing = sources.billing?.data || {};
  const demonstration = env.DATA_MODE === 'sample';
  const config = demonstration ? {
    MONTHLY_CASH_BURN_USD: '29000',
    MAKE_CYCLE_START: today, MAKE_CYCLE_CREDITS: '5500', NETLIFY_CREDITS_REMAINING: '232', NETLIFY_CREDITS_AS_OF: today,
  } : env;
  const status = ({ status, detail, checkedAt, stale, lastSuccessAt }) => ({ status, detail, checkedAt: checkedAt || null, ...(stale && { stale: true, lastSuccessAt }) });
  // All sales values come from GoHighLevel won opportunities. Labor is one of the pipelines (marked labor: true) and
  // is also reported on its own for saved alerts.
  const sales = { pipelines: null, labor: null };
  if (ghl.data) {
    const all = pipelineSales(ghl.data, range, containerPipelineId(config), salesExclude(config));
    const laborId = config.LABOR_PIPELINE_ID?.trim();
    const isLabor = p => laborId ? p.id === laborId : /\blabou?r\b/i.test(p.name);
    const labor = all.find(isLabor);
    sales.pipelines = all.map(p => p === labor ? { ...p, labor: true } : p);
    sales.labor = labor ? { pipelineId: labor.id, name: labor.name, count: labor.count, amount: labor.amount, missingValue: labor.missingValue,
      missingDate: labor.missingDate, jobs: labor.jobs, jobsMore: labor.jobsMore } : null;
  }
  const result = {
    mode: demonstration ? 'sample' : 'live',
    range,
    generatedAt: now.toISOString(),
    kpis: {
      funnel: estimating.data ? funnel(estimating.data, range) : null,
      labor: sales.labor,
      containers: ghl.data ? summarizeContainers(ghl.data.opportunities.filter(r => r.pipelineId === containerPipelineId(config)), range) : null,
      pipelines: sales.pipelines,
      workforce: dispatch.data ? workforce(dispatch.data, today) : null,
      runway: runway(ledger.data, cash.data, config, today),
    },
    system: {
      sources: Object.fromEntries(Object.entries({ estimating, dispatch, ledger, cash, ghl, twilio, make }).map(([name, state]) => [name, status(state)])),
      deploys: Object.fromEntries(Object.entries(builds).map(([name, result]) => [name, { ...status(result), ...result.data }])),
      make: makeCreditBalance(make.data, config, today, billing),
      netlify: netlifyCreditBalance(config, today, billing),
      twilio: twilio.data ?? null,
      dispatch: dispatch.data?.health && {
        pendingSyncs: number(dispatch.data.health.pendingGhlScheduleSyncs),
        makeRuns30d: (dispatch.data.health.makeRuns30d || []).reduce((total, row) => ({
          ok: total.ok + (number(row.ok) || 0), bad: total.bad + (number(row.bad) || 0),
        }), { ok: 0, bad: 0 }),
      },
    },
    definitions: {
      leads: 'New opportunities in the primary Estimating pipeline, by creation date.',
      proposals: 'One per bid opportunity. Uses saved proposal events and current Proposal Sent timestamps, including additional GC bids.',
      wins: 'One per awarded job opportunity. Uses saved award events and current primary-pipeline win or award timestamps.',
      labor: 'GoHighLevel Labor pipeline opportunities currently marked Won, dated by status change. Won value, before collections.',
      containers: 'GoHighLevel Container pipeline opportunities currently marked Won. Won value, before collections.',
      pipelines: 'Includes Labor. GoHighLevel opportunities currently marked Won, grouped by pipeline and dated by status change. Multiple GCs Bidding, Hiring and New Customer are excluded. Won value, before collections.',
      workforce: 'Read the same way as the Dispatch board. Booked: workers on open jobs that hold today, including multi-day jobs started earlier and undated open jobs, minus anyone sent home. Available: the board labor roster (plus manual workers, minus hidden) not booked today.',
      runway: 'Cash on hand divided by monthly cash burn. The Ledger estimate covers recorded bill payments only.',
    },
  };
  // To-do lists do not follow the date picker: won jobs look back 90 days, bids show everything still open.
  const recent = useCore(env)
    ? await coreSales(env, today, recentRange(today)) : ghl;
  result.followups = {
    unscheduled: unscheduledWins(recent.data, dispatch.data, today, { containerId: containerPipelineId(config), exclude: salesExclude(config) }),
    staleBids: staleBids(estimating.data, sources.ghl?.data?.openDeals, today),
  };
  result.links = { opportunity: 'https://app.gohighlevel.com/v2/location/' + encodeURIComponent(env.GHL_LOCATION_ID || 'QUcu2PEAxPV1sQm1GQCq') + '/opportunities/' };
  result.signals = signals(result.kpis, result.system, result.followups);
  return result;
}

// ---------------- diagnostics ----------------
const has = (env, ...keys) => Object.fromEntries(keys.map(k => [k, Boolean(env[k]?.trim?.())]));
const count = v => Array.isArray(v) ? v.length : null;
const labels = { estimating: 'Estimating Desk export', dispatch: 'Dispatch export', ledger: 'Ledger export', cash: 'Bank cash balance',
  ghl: 'GoHighLevel opportunities', twilio: 'Twilio balance API', make: 'Make usage API' };

export function sourceRecords(name, data, today) {
  if (!data) return null;
  if (name === 'estimating') return { opportunities: count(data.opportunities), pipelines: count(data.pipelines), events: count(data.history?.events) };
  if (name === 'dispatch') {
    const roster = ['workers', 'roster', 'employees', 'crewMembers', 'laborers'].find(k => Array.isArray(data[k]));
    const labor = laborRosterEntries(data);
    const t = workforceTrace(data, today);
    return { jobsOnBoard: t.jobs, jobsHoldingCrewToday: t.today, crewToday: t.crewEntries, carriedOverFromEarlierDay: t.carriedOver, undatedOpen: t.noDate,
      skippedClosed: t.inactive, skippedOtherDay: t.otherDay, skippedStale: t.stale, skippedNoCrew: t.noCrew, datesSeen: t.datesSeen,
      laborRoster: labor ? 'cached' : 'not cached yet', roster: labor ? labor.length : roster ? data[roster].length : 'missing', exportKeys: t.exportKeys, jobFields: t.jobFields, crewFields: t.crewFields };
  }
  if (name === 'ledger') return { bills: count(data.bills), bankStatus: data.cashBalance?.status || 'not sent' };
  if (name === 'ghl' && data.core) return { storage: 'core', wonInMonthToDate: data.core.wonInRange, pipelines: count(data.pipelines) };
  if (name === 'ghl') return { wonOpportunities: count(data.opportunities), pipelines: count(data.pipelines) };
  if (name === 'make') return { days: count(data.usage), credits30d: Math.round((data.usage || []).reduce((t, r) => t + r.credits, 0)),
    planAllowance: data.org?.allowance ?? 'not reported', consumed: data.org?.consumed ?? 'not reported', lastReset: data.org?.lastReset?.slice(0, 10) || 'not reported',
    organizationFields: data.org ? data.org.fields.join(', ') || 'none' : 'organization call failed' };
  if (name === 'twilio') return { balance: data.balance, currency: data.currency };
  if (name === 'cash') return { balance: data.balance, asOf: data.asOf };
  return null;
}

// What the Diagnostics tab shows. fresh=true skips the 90 second cache for one full re-read.
export async function diagnostics({ env = process.env, now = new Date(), fresh = false, fetchImpl = fetch, historyStore } = {}) {
  const today = day(now);
  if (fresh) { cache.delete(cacheKey(env)); coreCache.delete(cacheKey(env)); }
  const started = Date.now();
  const sources = await cachedSources(env, today);
  const cached = cache.get(cacheKey(env));
  const { builds, billing, ...feeds } = sources;
  const checks = Object.entries(feeds).map(([name, r]) => ({ id: 'source:' + name, group: 'Data sources', label: name === 'ghl' && useCore(env) ? 'Won sales (core storage)' : labels[name] || name,
    status: r.status, detail: r.detail || null, ms: r.ms ?? null, checkedAt: r.checkedAt || null, records: sourceRecords(name, r.data, today) }));
  // Uptime and state per source from the alert check samples (Diagnostics only, best effort).
  const history = env.DATA_MODE === 'test' ? null : await (historyStore || appStore()).get(HISTORY_KEY, { type: 'json' }).catch(() => null);
  for (const check of checks) {
    const state = sourceState(history?.[check.id.slice('source:'.length)], Number(env.SOURCE_DOWN_AFTER) || 1);
    if (state) check.records = { ...check.records, state: state.state, uptime24h: state.uptime24h == null ? null : state.uptime24h + '%', checks24h: state.checks24h };
  }
  for (const [name, r] of Object.entries(builds)) checks.push({ id: 'deploy:' + name, group: 'Deploys', label: name + ' production deploy',
    status: r.status === 'ok' ? (r.data.state === 'ready' ? 'ok' : 'error') : r.status, detail: r.detail || (r.data && ['state ' + r.data.state,
      r.data.latestState && r.data.latestState !== r.data.state && 'latest build ' + r.data.latestState].filter(Boolean).join(', ')) || null,
    ms: r.ms ?? null, checkedAt: r.checkedAt || null, records: r.data ? { publishedAt: r.data.publishedAt } : null });
  // Groq: checks the key and model with the free models endpoint, only on a fresh run.
  const model = groqModelName(env.GROQ_MODEL);
  let groq = { status: env.GROQ_API_KEY ? 'ok' : 'setup', detail: env.GROQ_API_KEY ? 'Key set. Run a fresh check to verify it' : 'GROQ_API_KEY is not set for functions' };
  if (env.GROQ_API_KEY && fresh && env.DATA_MODE !== 'sample') {
    const t0 = Date.now();
    try {
      const res = await fetchImpl('https://api.groq.com/openai/v1/models/' + encodeURIComponent(model), { headers: { Authorization: 'Bearer ' + env.GROQ_API_KEY }, signal: AbortSignal.timeout(8000) });
      groq = res.ok ? { status: 'ok', detail: 'Key valid, model available' } : { status: 'error', detail: res.status === 401 ? 'Groq rejected the key' : res.status === 404 ? 'Model ' + model + ' not available' : 'Groq HTTP ' + res.status };
    } catch { groq = { status: 'error', detail: 'Groq unreachable' }; }
    groq.ms = Date.now() - t0;
  }
  checks.push({ id: 'groq', group: 'Services', label: 'Groq (' + model + ')', ...groq, checkedAt: now.toISOString() });
  const config = {
    Dashboard: has(env, 'DASHBOARD_KEY', 'MCP_KEY'),
    'Estimating Desk': has(env, 'ESTIMATING_URL', 'ESTIMATING_EXPORT_KEY'),
    Dispatch: has(env, 'DISPATCH_URL', 'DISPATCH_EXPORT_KEY'),
    Ledger: has(env, 'LEDGER_URL', 'LEDGER_EXPORT_KEY'),
    GoHighLevel: has(env, 'GHL_PIT_TOKEN', 'GHL_LOCATION_ID', 'CONTAINER_PIPELINE_ID'),
    ...(useCore(env) && { 'Core storage (read only)': has(env, 'USE_CORE_STORAGE', 'CORE_READER_DB_URL') }),
    Twilio: has(env, 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'),
    Make: has(env, 'MAKE_ZONE', 'MAKE_ORG_ID', 'MAKE_API_TOKEN'),
    Netlify: has(env, 'NETLIFY_ACCESS_TOKEN', 'ESTIMATING_NETLIFY_SITE_ID', 'DISPATCH_NETLIFY_SITE_ID', 'LEDGER_NETLIFY_SITE_ID'),
    'Billing inputs (Alerts page)': { netlifyCreditsRemaining: billing?.data?.netlifyCreditsRemaining != null, makeCycleCredits: billing?.data?.makeCycleCredits != null },
    Groq: has(env, 'GROQ_API_KEY', 'GROQ_MODEL'),
  };
  return {
    mode: env.DATA_MODE === 'sample' ? 'sample' : 'live', generatedAt: now.toISOString(), fresh, totalMs: Date.now() - started,
    cache: { ageSeconds: cached?.finishedAt ? Math.round((Date.now() - cached.finishedAt) / 1000) : null, ttlSeconds: ttl / 1000 },
    runtime: { node: process.version, context: env.CONTEXT || null, commit: env.COMMIT_REF ? env.COMMIT_REF.slice(0, 7) : null, deployId: env.DEPLOY_ID || null },
    checks, config,
  };
}
