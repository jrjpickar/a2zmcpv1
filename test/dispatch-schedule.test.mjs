import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanStep, dispatchScheduleConfirm, dispatchSchedulePreview, dispatchWonJob, opsWonJobs } from '../netlify/functions/lib/dispatch-schedule.mjs';
import { mapDispatchJobs } from '../netlify/functions/lib/ops-read.mjs';
import { actions, ROLES } from '../netlify/functions/lib/actions.mjs';

const NOW = Date.parse('2026-12-18T18:00:00Z');
const user = { id: 'u1', display: 'Dee (sample)', ghlUserId: 'ghl-u1' };
const env = { MCP_SEND: 'on', DISPATCH_URL: 'https://dispatch.example', DISPATCH_WRITE_TOKEN: 'write-token-sample', DISPATCH_EXPORT_KEY: 'export-key-sample-1', USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: 'postgres://reader.example:x@pooler.example:6543/postgres' };
const A = 'AbCdEfGhIjKlMnOp', B = 'BbCdEfGhIjKlMnOp', C = 'CbCdEfGhIjKlMnOp';
const details = { jobId: A, step: 'details', version: 0, jobAddress: '1 Test St (sample)', clientPhone: '555-234-5678', monetaryValue: 48000, paymentTerms: 'net-30', crewSize: 4 };
const times = { jobId: A, step: 'times', version: 1, reportDate: '2026-12-21', reportTime: '07:00', reportEndDate: '2026-12-21', reportEndTime: '15:30' };
const schedule = { jobId: A, step: 'schedule', version: 0, jobName: 'Sample job', jobAddress: '1 Test St (sample)', start: '2026-12-21', phases: [{ name: 'Demo', crew: 3, days: 2 }] };
const wonRows = [
  { job_id: A, name: '1 Test St (sample)', address: null, company_name: 'GC One (sample)', contact_name: 'Pat', contact_phone: '+15552345678', kind: 'demo', status: 'won', monetary_value: 48000, assigned_to: 'u9', last_status_change_at: '2026-12-17T10:00:00Z' },
  { job_id: B, name: '2 Test St (sample)', company_name: null, contact_name: null, kind: 'demo', status: 'won', monetary_value: 0, assigned_to: null },
  { job_id: C, name: '3 Test St (sample)', kind: 'demo', status: 'won', monetary_value: 10 },
];
const feed = { version: 1, serverTime: '2026-12-18T17:59:00Z', jobs: [
  { jobId: B, active: true, version: 5, projectConfiguredAt: '2026-12-17T00:00:00Z', timesFirstLockedAt: null, scheduleSavedAt: null, jobAddress: '2 Test St, Irvine, CA', paymentTerms: 'net-7', crewSize: 6, toolsRequired: 'Bobcat, Saw' },
  { jobId: C, active: false, version: 9, projectConfiguredAt: 'x', timesFirstLockedAt: 'x', scheduleSavedAt: 'x' }] };
const fakeSql = rows => { const sql = () => Promise.resolve([]); sql.begin = async (mode, fn) => fn((strings, ...values) => {
  const text = strings.join('?');
  if (/core_api\.sync_health/.test(text)) return Promise.resolve([{ source: 'ghl', last_success_at: '2026-12-18T17:55:00Z' }]);
  if (/from core_api\.jobs/.test(text)) return Promise.resolve(values.includes(A) || values.includes(B) ? rows.filter(r => values.includes(r.job_id)) : rows);
  return Promise.resolve([]);
}); return sql; };
const reads = extra => async url => {
  const path = new URL(url).pathname;
  if (path.endsWith('/metrics-export')) return Response.json(feed);
  if (path === '/users/') return Response.json({ users: [{ id: 'u9', name: 'Dana (sample)' }] });
  if (path === '/api/project-schedule') return Response.json({ schedules: extra || [] });
  throw new Error('unexpected ' + path);
};

test('won jobs: where each one stands; no board row means nothing done yet; unknown stays null', async () => {
  const out = await opsWonJobs({}, { ...env, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123' }, { fetchImpl: reads(), now: NOW, sql: fakeSql(wonRows) });
  const [a, b, c] = out.jobs;
  assert.deepEqual([a.client, a.owner, a.value, a.next, a.closed], ['GC One (sample)', 'Dana (sample)', 48000, 'details', false]);
  assert.deepEqual([b.client, b.owner, b.value, b.next], [null, null, null, 'times']);
  assert.deepEqual([c.next, c.closed], [null, true]);
  assert.equal(JSON.stringify(out).includes('5552345678'), false, 'no phone in the list');
  await assert.rejects(opsWonJobs({}, env, { fetchImpl: async () => new Response('', { status: 503 }), now: NOW, sql: fakeSql(wonRows) }), /Dispatch export is unavailable/);
});

test('one won job: saved board details win, versions are returned, a new schedule starts from the board phases', async () => {
  const fresh = await dispatchWonJob({ jobId: A }, env, { fetchImpl: reads(), now: NOW, sql: fakeSql(wonRows) });
  assert.deepEqual([fresh.jobVersion, fresh.scheduleVersion, fresh.details.jobAddress, fresh.details.monetaryValue, fresh.details.paymentTerms], [0, 0, '1 Test St (sample)', 48000, null]);
  assert.equal(fresh.schedule.phases.length, 5);
  const saved = await dispatchWonJob({ jobId: B }, env, { fetchImpl: reads([{ jobId: B, version: 3, input: { jobName: 'J', start: '2027-01-04', mode: 'par', phases: [{ name: 'X' }], safety: [] }, sentAt: '' }]), now: NOW, sql: fakeSql(wonRows) });
  assert.deepEqual([saved.jobVersion, saved.scheduleVersion, saved.details.paymentTerms, saved.schedule.mode, saved.scheduleSentAt], [5, 3, 'net-7', 'par', null]);
  assert.deepEqual(saved.details.toolsRequired, ['Bobcat', 'Saw']);
  await assert.rejects(dispatchWonJob({ jobId: A }, env, { fetchImpl: reads(), now: NOW, sql: fakeSql([{ ...wonRows[0], status: 'open' }]) }), /Only a won contract job/);
  await assert.rejects(dispatchWonJob({ jobId: '../x' }, env, { now: NOW }), /jobId/);
});

test('step checks: each step takes only its own fields', () => {
  assert.throws(() => cleanStep({ ...details, reportDate: '2026-12-21' }), /not used in the details step/);
  assert.throws(() => cleanStep({ ...details, monetaryValue: undefined }), /monetaryValue/);
  assert.throws(() => cleanStep({ ...details, paymentTerms: 'cash' }), /paymentTerms/);
  assert.throws(() => cleanStep({ ...times, reportEndTime: '06:00' }), /end must be after/);
  assert.throws(() => cleanStep({ ...schedule, phases: [{ name: 'Demo', crew: 3, days: 2, on: false }] }), /at least one phase/);
  assert.throws(() => cleanStep({ ...schedule, phases: [{ name: 'Demo', crew: 1.5, days: 2 }] }), /Phase 1 crew/);
  assert.throws(() => cleanStep({ ...times, version: undefined }), /version/);
  assert.equal(cleanStep({ ...times, reportEndDate: '2026-12-22', reportEndTime: '03:00', nightWork: true }).nightWork, true);
});

test('preview warns on dates; the token is bound to the details, the version and the person', () => {
  const token = (args, who = user) => dispatchSchedulePreview(args, env, { user: who, now: NOW }).confirmToken;
  assert.deepEqual(dispatchSchedulePreview({ ...times, reportDate: '2026-12-01' }, env, { user, now: NOW }).warnings.map(w => w.confirm), ['confirmDate']);
  assert.deepEqual(dispatchSchedulePreview(times, env, { user, now: NOW }).warnings, []);
  assert.notEqual(token(times), token({ ...times, version: 2 }));
  assert.notEqual(token(times), token({ ...times, reportTime: '06:30' }));
  assert.notEqual(token(times), token(times, { id: 'u2' }));
});

test('confirm: gates, then posts to the board with the version and one requestId', async () => {
  const never = async () => { throw new Error('no call'); };
  const confirmToken = dispatchSchedulePreview(details, env, { user, now: NOW }).confirmToken;
  await assert.rejects(dispatchScheduleConfirm({ ...details, confirmToken }, { ...env, MCP_SEND: '' }, { user, now: NOW, fetchImpl: never }), /Scheduling is off/);
  await assert.rejects(dispatchScheduleConfirm({ ...details, crewSize: 9, confirmToken }, env, { user, now: NOW, fetchImpl: never }), /confirmToken does not match/);
  const past = { ...times, reportDate: '2026-12-01' }, pastToken = dispatchSchedulePreview(past, env, { user, now: NOW }).confirmToken;
  await assert.rejects(dispatchScheduleConfirm({ ...past, confirmToken: pastToken }, env, { user, now: NOW, fetchImpl: never }), /in the past/);
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ path: new URL(url).pathname, auth: init.headers.authorization, body: JSON.parse(init.body) }); return seen.length === 1 ? Response.json({ record: { version: 1, reportDate: '' } }) : new Response('{}', { status: 502 }); };
  const out = await dispatchScheduleConfirm({ ...details, confirmToken }, env, { user, now: NOW, fetchImpl });
  assert.deepEqual(seen.map(s => s.path), ['/api/shared-state', '/api/workflow-effect']);
  assert.deepEqual([seen[0].body.action, seen[0].body.expectedVersion, seen[0].body.clientPhone, seen[0].auth], ['update_details', 0, '+15552345678', 'Bearer write-token-sample']);
  assert.equal(seen[0].body.requestId, seen[1].body.requestId);
  assert.equal(out.version, 1);
  assert.match(out.warnings[0], /GHL update was not confirmed/, 'the save stands and the GHL problem is said');
});

test('confirm schedule: save or send; a refusal and a lost answer are plain, never success', async () => {
  const run = (args, fetchImpl) => dispatchScheduleConfirm({ ...args, confirmToken: dispatchSchedulePreview(args, env, { user, now: NOW }).confirmToken }, env, { user, now: NOW, fetchImpl });
  const bodies = [], ok = async (url, init) => { bodies.push(JSON.parse(init.body)); return Response.json({ ok: true, record: { version: 1 } }); };
  assert.equal((await run(schedule, ok)).sent, false);
  assert.equal((await run({ ...schedule, send: true }, ok)).sent, true);
  assert.deepEqual(bodies.map(b => b.action), ['save', 'submit']);
  assert.equal(bodies[0].jobAddr, '1 Test St (sample)');
  await assert.rejects(run(schedule, async () => Response.json({ error: 'Someone else saved this Project Schedule.' }, { status: 409 })), /refused this \(409\): Someone else/);
  await assert.rejects(run({ ...schedule, send: true }, async () => { throw new Error('net'); }), /Check Slack/);
});

test('actions: scopes and gates; estimators read won jobs but do not gain board writes', () => {
  const by = name => actions.find(entry => entry.name === name);
  assert.equal(by('ops_won_jobs').scope, 'ops:read');
  for (const name of ['dispatch_won_job', 'dispatch_schedule_preview', 'dispatch_schedule_confirm']) assert.equal(by(name).scope, 'ops:dispatch:write', name);
  assert.equal(by('dispatch_schedule_confirm').annotations.readOnlyHint, false);
  assert.equal(by('dispatch_schedule_confirm').enabled({ ...env, MCP_SEND: '' }), false);
  assert.equal(by('dispatch_schedule_confirm').enabled(env), true);
  assert.equal(ROLES.estimator.includes('ops:dispatch:write'), false);
});

test('dispatch jobs: pin, city and clocked-in crew come from the export', () => {
  const job = { jobId: 'j', jobAddress: '1 Test St, Irvine, CA 92618', reportDate: '2026-12-18', reportEndDate: '2026-12-19', lat: 33.68, lng: -117.79, clockedIn: 2 };
  const [today] = mapDispatchJobs({ jobs: [job] }, '2026-12-18', '2026-12-18').jobs;
  assert.deepEqual([today.stage, today.site], [2, { area: 'Irvine', lat: 33.68, lng: -117.79 }]);
  assert.equal(mapDispatchJobs({ jobs: [job] }, '2026-12-19', '2026-12-18').jobs[0].stage, 0, 'clocked in now says nothing about tomorrow');
  assert.equal(mapDispatchJobs({ jobs: [{ ...job, jobAddress: 'No city' }] }, '2026-12-18', '2026-12-18').jobs[0].site.area, null);
});
