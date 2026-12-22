import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchBookConfirm, dispatchBookPreview } from '../netlify/functions/lib/dispatch-booking.mjs';
import { contractDocumentLink, contractDocuments, contractJobStatus, deskContract, mapContractStatus } from '../netlify/functions/lib/contract-docs.mjs';
import { actions, ROLES } from '../netlify/functions/lib/actions.mjs';

const NOW = Date.parse('2026-12-18T18:00:00Z');
const user = { id: 'u1', display: 'Dee (sample)', ghlUserId: 'ghl-u1' };
const env = { MCP_SEND: 'on', DISPATCH_URL: 'https://dispatch.example', DISPATCH_WRITE_TOKEN: 'write-token-sample', ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-sample-1234', DISPATCH_EXPORT_KEY: 'export-key-sample-1' };
const args = { firstName: 'Sam', lastName: 'Sample', clientPhone: '(555) 234-5678', jobAddress: '1 Test St (sample)', reportDate: '2026-12-20', reportTime: '07:00',
  reportEndTime: '15:30', paymentTerms: 'net-30', crewSize: 3, monetaryValue: 2500 };
const JOB = 'AbCdEfGhIjKlMnOp';

test('preview: checks rules, masks the phone, writes nothing, returns a token', () => {
  const out = dispatchBookPreview(args, env, { user, now: NOW });
  assert.equal(out.written, false);
  assert.equal(out.booking.clientPhone, '***-***-5678');
  assert.equal(out.booking.assignedUserId, 'ghl-u1');
  assert.deepEqual(out.warnings, []);
  assert.match(out.confirmToken, /^[a-f0-9]{40}$/);
  assert.equal(out.sendReady, true);
  assert.throws(() => dispatchBookPreview({ ...args, paymentTerms: 'cash' }, env, { user, now: NOW }), /paymentTerms/);
  assert.throws(() => dispatchBookPreview({ ...args, clientPhone: '123' }, env, { user, now: NOW }), /10 digit/);
  assert.throws(() => dispatchBookPreview({ ...args, reportEndTime: '06:00' }, env, { user, now: NOW }), /end must be after/);
  assert.throws(() => dispatchBookPreview({ ...args, crewSize: 0 }, env, { user, now: NOW }), /crewSize/);
  assert.throws(() => dispatchBookPreview({ ...args, extra: 1 }, env, { user, now: NOW }), /Unknown argument/);
  assert.throws(() => dispatchBookPreview(args, env, { user: { id: 'u2' }, now: NOW }), /assignedUserId/);
});

test('preview warns on value, past date; the token changes with the details and the person', () => {
  const warned = dispatchBookPreview({ ...args, monetaryValue: 0, reportDate: '2026-12-01', reportEndDate: '2026-12-01' }, env, { user, now: NOW });
  assert.deepEqual(warned.warnings.map(w => w.confirm), ['confirmValue', 'confirmDate']);
  const a = dispatchBookPreview(args, env, { user, now: NOW }).confirmToken;
  assert.notEqual(a, dispatchBookPreview({ ...args, crewSize: 4 }, env, { user, now: NOW }).confirmToken);
  assert.notEqual(a, dispatchBookPreview(args, env, { user: { ...user, id: 'u2' }, now: NOW }).confirmToken);
});

test('confirm: off without MCP_SEND, refuses a wrong token and unconfirmed warnings, posts once to the board', async () => {
  const token = dispatchBookPreview(args, env, { user, now: NOW }).confirmToken;
  await assert.rejects(dispatchBookConfirm({ ...args, confirmToken: token }, { ...env, MCP_SEND: '' }, { user, now: NOW }), /Booking is off/);
  await assert.rejects(dispatchBookConfirm({ ...args, confirmToken: 'x'.repeat(40) }, env, { user, now: NOW, fetchImpl: async () => { throw new Error('no call'); } }), /confirmToken/);
  const zero = { ...args, monetaryValue: 0 };
  const zeroToken = dispatchBookPreview(zero, env, { user, now: NOW }).confirmToken;
  await assert.rejects(dispatchBookConfirm({ ...zero, confirmToken: zeroToken }, env, { user, now: NOW, fetchImpl: async () => { throw new Error('no call'); } }), /confirmValue/);
  const seen = [], notes = [];
  const fetchImpl = async (url, init) => { seen.push({ url: String(url), init }); return Response.json({ opportunityId: JOB, ownerAssignment: { status: 'ok' } }); };
  const out = await dispatchBookConfirm({ ...args, confirmToken: token }, env, { user, now: NOW, fetchImpl, note: value => notes.push(value) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://dispatch.example/api/job-action');
  assert.equal(seen[0].init.headers.authorization, 'Bearer write-token-sample');
  const sent = JSON.parse(seen[0].init.body);
  assert.equal(sent.action, 'create'); assert.equal(sent.jobType, 'hourly'); assert.equal(sent.clientPhone, '+15552345678');
  assert.deepEqual([sent.toolsRequired, sent.nightWork], [[], false]);
  assert.equal(sent.requestId, 'mcp-' + token); assert.ok(!('pipelineId' in sent));
  assert.deepEqual({ ok: out.ok, written: out.written, jobId: out.jobId, ownerAssignment: out.ownerAssignment }, { ok: true, written: true, jobId: JOB, ownerAssignment: 'ok' });
  const text = JSON.stringify([out, notes]);
  for (const leak of ['2345678', '234-5678', 'Sample', 'Test St', 'write-token']) assert.ok(!text.includes(leak), 'leaked ' + leak);
});

test('tools and night work reach the board and are bound by the token', async () => {
  const night = { ...args, reportTime: '19:00', reportEndDate: '2026-12-21', reportEndTime: '03:00', nightWork: true, toolsRequired: ['Jackhammer'] };
  const token = dispatchBookPreview(night, env, { user, now: NOW }).confirmToken;
  await assert.rejects(dispatchBookConfirm({ ...night, toolsRequired: [], confirmToken: token }, env, { user, now: NOW }), /confirmToken/);
  let sent;
  await dispatchBookConfirm({ ...night, confirmToken: token }, env, { user, now: NOW, fetchImpl: async (url, init) => { sent = JSON.parse(init.body); return Response.json({ opportunityId: JOB }); } });
  assert.deepEqual([sent.toolsRequired, sent.nightWork], [['Jackhammer'], true]);
  assert.throws(() => dispatchBookPreview({ ...args, toolsRequired: 'saw' }, env, { user, now: NOW }), /toolsRequired/);
});

test('confirm: board 428 and failures are passed on in plain words; a network failure says retry is safe', async () => {
  const token = dispatchBookPreview(args, env, { user, now: NOW }).confirmToken;
  const dup = async () => Response.json({ error: 'A labor job at 1 Test St is already booked for 2026-12-20. Confirm before booking it again.' }, { status: 428 });
  await assert.rejects(dispatchBookConfirm({ ...args, confirmToken: token }, env, { user, now: NOW, fetchImpl: dup }), /confirmDuplicate/);
  const refused = async () => Response.json({ error: 'Contract (Demo) projects must be created in GHL or Make' }, { status: 403 });
  await assert.rejects(dispatchBookConfirm({ ...args, confirmToken: token }, env, { user, now: NOW, fetchImpl: refused }), /refused the booking \(403\)/);
  const down = async () => { throw new Error('boom'); };
  await assert.rejects(dispatchBookConfirm({ ...args, confirmToken: token }, env, { user, now: NOW, fetchImpl: down }), /cannot book twice/);
});

test('duplicate confirm is forwarded as confirmedDuplicate, never as part of the request id', async () => {
  const token = dispatchBookPreview(args, env, { user, now: NOW }).confirmToken;
  let body;
  await dispatchBookConfirm({ ...args, confirmToken: token, confirmDuplicate: true }, env, { user, now: NOW, fetchImpl: async (u, init) => { body = JSON.parse(init.body); return Response.json({ opportunityId: JOB }); } });
  assert.equal(body.confirmedDuplicate, true); assert.equal(body.requestId, 'mcp-' + token);
});

test('desk contract proxy: key header, actor, https only, errors are explicit', async () => {
  let call;
  const ok = async (url, init) => { call = { url: String(url), init }; return Response.json({ contracts: [{ id: 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12), fileName: 'c.pdf', size: 10, contentType: 'application/pdf', uploadedAt: '2026-12-18T00:00:00Z', uploadedBy: { id: 'u1', display: 'Dee (sample)' } }] }); };
  const out = await contractDocuments({ jobId: JOB }, env, { user, fetchImpl: ok, now: NOW });
  assert.equal(call.url, 'https://desk.example/.netlify/functions/contract-docs');
  assert.equal(call.init.headers['x-jarvis-action-key'], 'desk-key-sample-1234');
  assert.deepEqual(JSON.parse(call.init.body), { jobId: JOB, action: 'list', actor: { id: 'u1', display: 'Dee (sample)' } });
  assert.equal(out.stale === false || out.stale === null || out.stale === true, true);
  assert.equal(out.documents[0].uploadedBy, 'Dee (sample)');
  assert.ok(!JSON.stringify(out).includes('desk-key'));
  await assert.rejects(contractDocuments({ jobId: 'bad id' }, env, { user, fetchImpl: ok }), /jobId/);
  await assert.rejects(deskContract('list', { jobId: JOB }, user, { ...env, ESTIMATING_URL: 'http://desk.example' }, ok), /required/);
  await assert.rejects(contractDocuments({ jobId: JOB }, env, { user, fetchImpl: async () => Response.json({ error: 'B2 is not configured' }, { status: 503 }) }), /refused.*503.*B2/);
  await assert.rejects(contractDocuments({ jobId: JOB }, env, { user, fetchImpl: async () => Response.json({ detail: 'Upload expired. Begin a new upload.' }, { status: 404 }) }), /refused.*404.*Upload expired/);
  await assert.rejects(contractDocuments({ jobId: JOB }, env, { user, fetchImpl: async () => { throw new Error('x'); } }), /did not answer/);
  await assert.rejects(contractDocuments({ jobId: JOB }, env, { user, fetchImpl: async () => Response.json({ nope: 1 }) }), /invalid contract list/);
});

test('contract link returns an https url only, with the short-lived note', async () => {
  const uploadId = '11111111-2222-3333-4444-555555555555';
  const fetchImpl = async () => Response.json({ url: 'https://b2.example/signed?x=1', expiresAt: '2026-12-18T18:10:00Z', contract: { id: uploadId, fileName: 'c.pdf' } });
  const out = await contractDocumentLink({ jobId: JOB, uploadId }, env, { user, fetchImpl, now: NOW });
  assert.equal(out.url, 'https://b2.example/signed?x=1'); assert.match(out.note, /Short-lived/);
  await assert.rejects(contractDocumentLink({ jobId: JOB, uploadId }, env, { user, fetchImpl: async () => Response.json({ url: 'http://x' }) }), /no download link/);
});

const row = extra => ({ jobId: JOB, jobType: 'contract', ...extra });
test('contract status: step order is lock times then schedule; unknown stays null, never false', () => {
  const full = mapContractStatus({ jobs: [row({ projectConfiguredAt: '2026-12-10T00:00:00Z', timesFirstLockedAt: '2026-12-11T00:00:00Z', scheduleSavedAt: null })] }, JOB, 1);
  assert.deepEqual(full.steps.map(step => [step.key, step.done]), [['onBoard', true], ['configured', true], ['timesLocked', true], ['scheduleSaved', false], ['contractUploaded', true]]);
  assert.equal(full.next.key, 'scheduleSaved'); assert.equal(full.next.unknown, false);
  const old = mapContractStatus({ jobs: [row({})] }, JOB, null);
  assert.deepEqual(old.steps.map(step => step.done), [true, null, null, null, null]);
  assert.equal(old.next.key, 'configured'); assert.equal(old.next.unknown, true);
  const missing = mapContractStatus({ jobs: [] }, JOB, 0);
  assert.equal(missing.onBoard, false); assert.equal(missing.isContract, null);
  assert.equal(mapContractStatus({ jobs: [{ jobId: JOB, jobType: 'hourly' }] }, JOB, 0).isContract, false);
});

test('contract_job_status: reads the export and the Desk list; a Desk failure is shown, not zero', async () => {
  const feed = { version: 1, jobs: [row({ projectConfiguredAt: '2026-12-10T00:00:00Z', timesFirstLockedAt: '2026-12-11T00:00:00Z', scheduleSavedAt: '2026-12-12T00:00:00Z' })], serverTime: '2026-12-18T17:59:00Z' };
  const good = async url => String(url).includes('metrics-export') ? Response.json(feed) : Response.json({ contracts: [] });
  const out = await contractJobStatus({ jobId: JOB }, env, { user, fetchImpl: good, now: NOW });
  assert.equal(out.documentCount, 0); assert.equal(out.next.key, 'contractUploaded'); assert.equal(out.documentsError, null);
  const deskDown = async url => String(url).includes('metrics-export') ? Response.json(feed) : Response.json({ error: 'x' }, { status: 503 });
  const bad = await contractJobStatus({ jobId: JOB }, env, { user, fetchImpl: deskDown, now: NOW });
  assert.equal(bad.documentCount, null); assert.match(bad.documentsError, /503/); assert.equal(bad.steps.at(-1).done, null);
});

test('tool registry: booking and contract tools, scopes, read-only hints', () => {
  const by = name => actions.find(entry => entry.name === name);
  for (const name of ['dispatch_book_preview', 'contract_job_status', 'contract_documents', 'contract_document_link']) assert.equal(by(name).annotations.readOnlyHint, true, name);
  assert.equal(by('dispatch_book_confirm').annotations.readOnlyHint, false);
  assert.equal(by('dispatch_book_confirm').enabled({ ...env, MCP_SEND: '' }), false);
  assert.equal(by('dispatch_book_confirm').enabled(env), true);
  assert.equal(by('dispatch_book_preview').enabled({}), false);
  assert.ok(ROLES.dispatcher.includes('ops:dispatch:write') && !ROLES.estimator.includes('ops:dispatch:write') && !ROLES.viewer.includes('ops:contract:read'));
});

test('review fixes: impossible dates, bad assignedUserId and a missing value are rejected, not guessed', () => {
  for (const reportDate of ['2026-02-31', '2026-13-01', '2026-12-32']) assert.throws(() => dispatchBookPreview({ ...args, reportDate, reportEndDate: reportDate }, env, { user, now: NOW }), /real date/);
  for (const assignedUserId of [123, {}, 'a b', 'x'.repeat(101), '']) assert.throws(() => dispatchBookPreview({ ...args, assignedUserId }, env, { user, now: NOW }), /assignedUserId/, String(assignedUserId));
  assert.throws(() => dispatchBookPreview({ ...args, monetaryValue: undefined }, env, { user, now: NOW }), /monetaryValue is required/);
  assert.throws(() => dispatchBookPreview({ ...args, monetaryValue: null }, env, { user, now: NOW }), /monetaryValue is required/);
  assert.equal(dispatchBookPreview({ ...args, assignedUserId: ' ghl-other ' }, env, { user, now: NOW }).booking.assignedUserId, 'ghl-other');
  assert.ok(!actions.some(entry => entry.scope === 'ops:contract:write'));
});

test('value 0 forwards confirmedOpportunityValue 0 once confirmValue is set', async () => {
  const zero = { ...args, monetaryValue: 0 };
  const token = dispatchBookPreview(zero, env, { user, now: NOW }).confirmToken;
  let body;
  await dispatchBookConfirm({ ...zero, confirmToken: token, confirmValue: true }, env, { user, now: NOW, fetchImpl: async (u, init) => { body = JSON.parse(init.body); return Response.json({ opportunityId: JOB }); } });
  assert.equal(body.confirmedOpportunityValue, 0); assert.equal(body.monetaryValue, 0);
});
