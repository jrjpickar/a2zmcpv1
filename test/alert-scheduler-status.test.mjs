// Diagnostics: no enabled alert rules is idle (not a fault) while the scheduler runs. Real failures stay visible.
import assert from 'node:assert/strict';
import test from 'node:test';
import diagnosticsApi from '../netlify/functions/diagnostics.mjs';
import { schedulerStatus } from '../netlify/functions/lib/alerts.mjs';
import { SETTINGS_KEY } from '../netlify/functions/lib/store.mjs';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const minutesAgo = m => new Date(NOW - m * 60000).toISOString();
const on = { enabled: true, rules: {} };
const withRule = { enabled: true, rules: { cash: { enabled: true, op: 'below', threshold: 1 } } };

test('zero enabled rules with a recent healthy run is idle, not setup', () => {
  const s = schedulerStatus({ settings: on, run: { at: minutesAgo(5), result: { skipped: 'No alert rules enabled' } }, now: NOW });
  assert.equal(s.status, 'idle');
  assert.match(s.detail, /scheduler is running/);
  assert.equal(s.rulesEnabled, 0);
  assert.equal(schedulerStatus({ settings: { enabled: true, rules: { cash: { enabled: false } } }, run: { at: minutesAgo(1), result: {} }, now: NOW }).status, 'idle');
});

test('scheduler failures stay visible even with zero rules', () => {
  assert.equal(schedulerStatus({ settings: on, run: { at: minutesAgo(5), result: { error: 'Alert check failed' } }, now: NOW }).status, 'error');
  const stale = schedulerStatus({ settings: on, run: { at: minutesAgo(90), result: { skipped: 'No alert rules enabled' } }, now: NOW });
  assert.equal(stale.status, 'error');
  assert.match(stale.detail, /90 minutes ago/);
  assert.equal(schedulerStatus({ settings: null, run: null, now: NOW }).status, 'error');
});

test('no run yet and alerts turned off remain setup; enabled rules keep ok and error behavior', () => {
  assert.equal(schedulerStatus({ settings: on, run: null, now: NOW }).status, 'setup');
  assert.equal(schedulerStatus({ settings: { enabled: false, rules: {} }, run: { at: minutesAgo(1), result: {} }, now: NOW }).detail, 'Alerts are turned off');
  assert.equal(schedulerStatus({ settings: withRule, run: { at: minutesAgo(5), result: { sent: 0, triggered: 0 } }, now: NOW }).status, 'ok');
  assert.equal(schedulerStatus({ settings: withRule, run: { at: minutesAgo(60), result: {} }, now: NOW }).status, 'error');
  assert.equal(schedulerStatus({ settings: withRule, run: { at: minutesAgo(60), manual: true, result: {} }, now: NOW }).status, 'ok');
});

test('GET /api/diagnostics reports the alert scheduler as idle or failed from the stored run', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, { DATA_MODE: 'sample', DASHBOARD_KEY: 'dashboard-test-key-0123456789' });
  const check = async (settings, run) => {
    const data = new Map([[SETTINGS_KEY, settings], ['alerts/lastRun', run]].filter(([, v]) => v));
    const store = { async get(k) { return data.has(k) ? structuredClone(data.get(k)) : null; }, async setJSON(k, v) { data.set(k, v); } };
    const res = await diagnosticsApi(new Request('https://a.test/api/diagnostics', { headers: { 'x-a2z-key': process.env.DASHBOARD_KEY } }), { store });
    assert.equal(res.status, 200);
    return (await res.json()).checks.find(c => c.id === 'alerts');
  };
  const idle = await check({ ...on, webhookUrl: 'https://hook.test/x' }, { at: new Date().toISOString(), result: { skipped: 'No alert rules enabled' } });
  assert.equal(idle.status, 'idle');
  assert.equal(idle.records.rulesEnabled, 0);
  const failed = await check({ ...on, webhookUrl: 'https://hook.test/x' }, { at: new Date().toISOString(), result: { error: 'Alert check failed' } });
  assert.equal(failed.status, 'error');
  assert.equal(failed.detail, 'Alert check failed');
});
