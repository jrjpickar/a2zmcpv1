import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchRoster, dispatchCrewPreview, dispatchCrewConfirm } from '../netlify/functions/lib/dispatch-crew.mjs';
import { actions } from '../netlify/functions/lib/actions.mjs';
const env = { DISPATCH_URL: 'https://dispatch.example', DISPATCH_WRITE_TOKEN: 'sample-token', MCP_SEND: 'on' };
const user = { id: 'sample-user' };
const args = { jobId: 'job1', action: 'add', version: 2, workerIds: ['w1'], text: { mode: 'default' } };
const token = 'a'.repeat(64);
test('roster only returns permitted fields and never phone numbers', async () => {
  const out = await dispatchRoster({ jobId: 'job1', date: '2027-01-04' }, env, { fetchImpl: async (url, opt) => {
    assert.equal(new URL(url).searchParams.get('date'), '2027-01-04');
    assert.equal(opt.method, 'GET');
    return Response.json({ version: 2, assigned: [], workers: [{ id: 'w1', name: 'Alex Sample', phone: '555-010-1000', tags: ['lead', 'sk-testabcdefghijklmnopqrstuv'], hasPhone: true, status: 'booked', conflicts: [{ jobId: 'job2', jobName: 'Sample', start: '2027-01-04T07:00', end: '2027-01-04T15:00' }] }] });
  } });
  assert.equal(out.workers[0].hasPhone, true);
  assert.equal(out.workers[0].conflicts[0].start, '2027-01-04T07:00');
  assert.doesNotMatch(JSON.stringify(out), /555-010/);
  assert.doesNotMatch(JSON.stringify(out), /sk-test/);
});
test('preview binds confirmation to user and details and write switch', async () => {
  const calls = [];
  const fetchImpl = async (url, opt) => {
    const body = JSON.parse(opt.body); calls.push(body);
    return Response.json(body.op === 'preview' ? { confirmToken: token, warnings: [{ code: 'double_booked', message: 'Conflict' }], text: { recipients: ['Alex Sample'], timing: '12 hours before start' } } : { ok: true, written: true, version: 3 });
  };
  const preview = await dispatchCrewPreview(args, env, { fetchImpl, user });
  assert.equal(calls.length, 1);
  assert.equal(preview.warnings[0].code, 'double_booked');
  await assert.rejects(dispatchCrewConfirm({ ...args, confirmToken: preview.confirmToken }, { ...env, MCP_SEND: '' }, { fetchImpl, user }), /MCP_SEND/);
  await assert.rejects(dispatchCrewConfirm({ ...args, workerIds: ['w2'], confirmToken: preview.confirmToken }, env, { fetchImpl, user }), /does not match/);
  await assert.rejects(dispatchCrewConfirm({ ...args, confirmToken: preview.confirmToken }, env, { fetchImpl, user: { id: 'other' } }), /does not match/);
  const saved = await dispatchCrewConfirm({ ...args, confirmToken: preview.confirmToken }, env, { fetchImpl, user });
  assert.equal(saved.version, 3);
  assert.deepEqual(calls.map(c => c.op), ['preview', 'confirm']);
  assert.equal(calls[1].confirmToken, token);
});
test('crew tools use dispatch scope and only confirmation writes', () => {
  for (const name of ['dispatch_roster', 'dispatch_crew_preview', 'dispatch_crew_confirm']) {
    const tool = actions.find(a => a.name === name);
    assert.equal(tool.scope, 'ops:dispatch:write');
    assert.equal(tool.risk, name.endsWith('confirm') ? 'write' : 'read');
  }
});
test('board conflicts, missing jobs and lost confirmation replies remain distinct', async () => {
  for (const status of [409, 404]) {
    await assert.rejects(dispatchCrewPreview(args, env, { user, fetchImpl: async () => Response.json({}, { status }) }), e => e.status === status);
  }
  const preview = await dispatchCrewPreview(args, env, { user, fetchImpl: async () => Response.json({ confirmToken: token }) });
  let calls = 0;
  await assert.rejects(dispatchCrewConfirm({ ...args, confirmToken: preview.confirmToken }, env, { user, fetchImpl: async () => { calls++; throw new Error('lost'); } }), /unverified.*Check the board/);
  assert.equal(calls, 1);
});
