import test from 'node:test';
import assert from 'node:assert/strict';
import { createContractsHandler } from '../netlify/functions/contracts.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';

const ORIGIN = 'https://mcp.example';
const KEY = 'dashboard-key-sample-0123456789';
const env = { A2Z_ADMIN_ORIGIN: ORIGIN, DASHBOARD_KEY: KEY, ESTIMATING_URL: 'https://desk.example', JARVIS_ACTION_KEY: 'unused', ESTIMATING_ACTION_KEY: 'desk-key-sample-1234' };
const cookie = newAdminSession(KEY).split(';')[0];
const JOB = 'AbCdEfGhIjKlMnOp';
const req = (body, { origin = ORIGIN, signed = true, method = 'POST', type = 'application/json' } = {}) => new Request(ORIGIN + '/api/contracts', {
  method, headers: { 'content-type': type, ...(origin && { origin }), ...(signed && { cookie }) }, ...(method === 'POST' && { body: JSON.stringify(body) }) });
const begin = { action: 'begin', jobId: JOB, fileName: 'contract.pdf', contentType: 'application/pdf', size: 1000 };

test('portal API: method, origin, session and content type are checked first', async () => {
  const calls = [];
  const handler = createContractsHandler({ env, fetchImpl: async (...a) => { calls.push(a); return Response.json({}); } });
  assert.equal((await handler(req(null, { method: 'GET' }))).status, 405);
  assert.equal((await handler(req(begin, { origin: 'https://evil.example' }))).status, 403);
  assert.equal((await handler(req(begin, { signed: false }))).status, 401);
  assert.equal((await handler(req(begin, { type: 'text/plain' }))).status, 415);
  assert.equal(calls.length, 0, 'nothing reached the Desk');
});

test('portal API: validates input before the Desk is called', async () => {
  const calls = [];
  const handler = createContractsHandler({ env, fetchImpl: async () => { calls.push(1); return Response.json({}); } });
  for (const bad of [
    { ...begin, jobId: 'short' }, { ...begin, contentType: 'image/png' }, { ...begin, size: 51 * 1024 ** 2 }, { ...begin, size: 0 },
    { ...begin, fileName: '' }, { action: 'complete', jobId: JOB, uploadId: 'nope' }, { action: 'delete', jobId: JOB }, [1],
  ]) assert.equal((await handler(req(bad))).status, 400, JSON.stringify(bad).slice(0, 60));
  assert.equal(calls.length, 0);
});

test('portal API: forwards to the Desk with the key and an admin actor; the key never reaches the browser', async () => {
  const seen = [];
  const handler = createContractsHandler({ env, fetchImpl: async (url, init) => { seen.push({ url: String(url), init }); return Response.json({ uploadId: '11111111-2222-3333-4444-555555555555', putUrl: 'https://s3.us-west-004.backblazeb2.com/x?sig=1', headers: {}, expiresAt: '2026-12-18T19:00:00Z' }); } });
  const response = await handler(req({ ...begin, evil: 'ignored' }));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes('desk-key'));
  assert.equal(seen[0].url, 'https://desk.example/.netlify/functions/contract-docs');
  assert.equal(seen[0].init.headers['x-jarvis-action-key'], 'desk-key-sample-1234');
  assert.deepEqual(JSON.parse(seen[0].init.body), { jobId: JOB, fileName: 'contract.pdf', contentType: 'application/pdf', size: 1000, action: 'begin', actor: { id: 'admin-session', display: 'Admin' } });
});

test('portal API: Desk failure is a visible error (502), missing config is 503, never an empty success', async () => {
  const down = createContractsHandler({ env, fetchImpl: async () => Response.json({ error: 'B2 is not configured' }, { status: 503 }) });
  const out = await down(req({ action: 'list', jobId: JOB }));
  assert.equal(out.status, 502); assert.match((await out.json()).error, /503/);
  const unset = createContractsHandler({ env: { ...env, ESTIMATING_URL: '' }, fetchImpl: async () => Response.json({}) });
  assert.equal((await unset(req({ action: 'list', jobId: JOB }))).status, 503);
});

test('portal API: a Desk link that is not https is refused before it reaches the browser', async () => {
  const handler = createContractsHandler({ env, fetchImpl: async () => Response.json({ uploadId: '11111111-2222-3333-4444-555555555555', putUrl: 'javascript:alert(1)', headers: {} }) });
  const out = await handler(req(begin));
  assert.equal(out.status, 502); assert.match((await out.json()).error, /unusable link/);
});
