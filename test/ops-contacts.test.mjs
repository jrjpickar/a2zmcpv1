// HighLevel contacts and tasks, against a fake HighLevel. All people and records are made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import { ROLES } from '../netlify/functions/lib/actions.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { dueOf } from '../netlify/functions/lib/ops-contacts.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { createKey } from '../netlify/functions/lib/user-keys.mjs';

const PEOPLE = [['u_aaaaaaaaaa', 'user-dana', []], ['u_bbbbbbbbbb', 'user-eve1', []], ['u_cccccccccc', 'user-ann1', ['admin']]].map(([uid, ghlUserId, roles]) => ({ uid, name: ghlUserId, ghlUserId, slackUserId: null, deskAdmin: false, roles, active: true }));
async function rig(over = {}) {
  const store = memoryAdapter(), calls = [], broken = {};
  const tasks = new Map([
    ['task-own1', { id: 'task-own1', contactId: 'contact-1', title: 'Send the price', body: '<p>Call first</p>', dueDate: '2026-12-24T01:00:00.000Z', completed: false, assignedTo: 'user-dana' }],
    ['task-eve1', { id: 'task-eve1', contactId: 'contact-1', title: 'Walk the site', dueDate: '2026-12-23T01:00:00.000Z', completed: false, assignedTo: 'user-eve1' }],
    ['task-free', { id: 'task-free', contactId: 'contact-1', title: 'Order dumpsters', completed: true }]]);
  const contact = { id: 'contact-1', locationId: 'loc-1', firstName: 'Gail', lastName: 'Sample', phone: '(714) 555-0100', email: 'gail@gc.example', address1: '1 Oak St', city: 'Irvine', state: 'CA', postalCode: '92618', companyName: 'GC One', assignedTo: 'user-dana', tags: ['gc'] };
  const env = { DATA_MODE: 'sample', MCP_KEY: 'main-mcp-key-at-least-sixteen', GHL_PIT_TOKEN: 'pit-secret-token', GHL_LOCATION_ID: 'loc-1', MCP_SEND: 'on', MCP_RATE_PER_MINUTE: '9999', A2Z_USERS: JSON.stringify(PEOPLE), ...over };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input)), method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : null, path = url.pathname;
    calls.push({ method, path, body, query: Object.fromEntries(url.searchParams) });
    for (const [part, status] of Object.entries(broken)) if ((method + ' ' + path).includes(part)) { if (status === 'hang') throw new TypeError('socket closed'); return new Response('{}', { status }); }
    if (path === '/users/') return Response.json({ users: PEOPLE.map(person => ({ id: person.ghlUserId, name: 'Name ' + person.ghlUserId })) });
    if (path === '/contacts/search') return Response.json({ contacts: [contact, { ...contact, id: 'contact-x', locationId: 'loc-OTHER' }] });
    if (path === '/contacts/') return Response.json({ contacts: [contact] });
    if (path === '/contacts/contact-1') return Response.json({ contact });
    if (path === '/contacts/contact-x') return Response.json({ contact: { ...contact, id: 'contact-x', locationId: 'loc-OTHER' } });
    if (path === '/contacts/contact-1/notes') return Response.json({ notes: Array.from({ length: 12 }, (_, i) => ({ id: 'note-' + i, body: '<b>Note</b> ' + i, dateAdded: new Date(1790000000000 + i * 1000).toISOString() })) });
    if (path === '/opportunities/search') return Response.json({ opportunities: [{ id: 'opp-1', name: 'Oak St demo', pipelineStageId: 's1', monetaryValue: 5000, contact: { id: 'contact-1' } }, { id: 'opp-2', name: 'Not theirs', contact: { id: 'contact-9' } }] });
    if (path === '/opportunities/pipelines') return Response.json({ pipelines: [{ id: 'p', stages: [{ id: 's1', name: 'Proposal Sent' }] }] });
    if (path === '/locations/loc-1/tasks/search') return Response.json({ tasks: [...tasks.values()].slice(0, body.limit) });
    if (path === '/contacts/contact-1/tasks' && method === 'GET') return Response.json({ tasks: [...tasks.values()] });
    if (path === '/contacts/contact-1/tasks' && method === 'POST') { const task = { id: 'task-new' + tasks.size, contactId: 'contact-1', ...body }; tasks.set(task.id, task); return Response.json({ task }, { status: 201 }); }
    const [, taskId, done] = /^\/contacts\/contact-1\/tasks\/([\w-]+)(\/completed)?$/.exec(path) || [];
    if (taskId && tasks.has(taskId)) { if (method === 'PUT') Object.assign(tasks.get(taskId), done ? { completed: body.completed } : body); return Response.json({ task: tasks.get(taskId) }); }
    return new Response('{}', { status: 400 });
  };
  const directory = { userByUid: uid => ({ uid, active: true, roles: ['admin'] }), byUid: uid => ({ uid, active: true }) };
  const make = async (uid, roles) => (await createKey(store, { uid, roles }, { directory, env })).key;
  const keys = { dana: await make('u_aaaaaaaaaa', ['dispatcher']), eve: await make('u_bbbbbbbbbb', ['viewer']), ann: await make('u_cccccccccc', ['admin']) };
  const call = async (who, name, args = {}) => {
    clearUsersCache();
    const { result, error } = await (await mcp(new Request('https://ops.test/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + keys[who] }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), { env, fetchImpl, openStore: async () => store, audit() {} })).json();
    return error ? { error: error.message } : result.isError ? { error: result.content[0].text } : result.structuredContent;
  };
  return { calls, tasks, broken, call, env, writes: () => calls.filter(item => item.method === 'PUT' || (item.method === 'POST' && !item.path.endsWith('/search'))) };
}

test('contact search: the board\'s shape, this location only, with the fallback, and errors are errors', async () => {
  const t = await rig(), out = await t.call('dana', 'ops_contacts_search', { query: 'gail' });
  assert.deepEqual(out.contacts, [{ id: 'contact-1', name: 'Gail Sample', firstName: 'Gail', lastName: 'Sample', phone: '+17145550100', email: 'gail@gc.example', address: '1 Oak St, Irvine, CA 92618', companyName: 'GC One', assignedTo: { id: 'user-dana', display: 'Name user-dana' } }]);
  assert.deepEqual(t.calls[0].body, { locationId: 'loc-1', pageLimit: 20, query: 'gail' });
  t.broken['POST /contacts/search'] = 422;
  assert.equal((await t.call('dana', 'ops_contacts_search', { query: 'gail' })).contacts.length, 1);
  t.broken['POST /contacts/search'] = 401;
  assert.match((await t.call('dana', 'ops_contacts_search', { query: 'gail' })).error, /HTTP 401.*contacts\.readonly/);
  for (const query of ['g', 'x'.repeat(81)]) assert.match((await t.call('dana', 'ops_contacts_search', { query })).error, /query/);
  assert.equal((await t.call('eve', 'ops_contacts_search', { query: 'gail' })).error, 'Unknown tool', 'viewer');
});

test('one contact: context is capped, a failed part is null and named, and another location is not found', async () => {
  const t = await rig(), { contact, failed } = await t.call('dana', 'ops_contact', { id: 'contact-1' });
  assert.deepEqual(failed, []);
  assert.deepEqual([contact.tags, contact.notes.length, contact.notes[0]], [['gc'], 10, { id: 'note-11', body: 'Note 11', at: new Date(1790000011000).toISOString() }]);
  assert.deepEqual(contact.opportunities, [{ id: 'opp-1', name: 'Oak St demo', stage: 'Proposal Sent', value: 5000 }]);
  assert.deepEqual(contact.tasks.map(task => task.id), ['task-eve1', 'task-own1', 'task-free']);
  Object.assign(t.broken, { '/notes': 403, '/opportunities/search': 401 });
  const part = await t.call('dana', 'ops_contact', { id: 'contact-1' });
  assert.deepEqual([part.contact.notes, part.contact.opportunities, part.failed.sort()], [null, null, ['notes', 'opportunities']]);
  assert.match((await t.call('dana', 'ops_contact', { id: 'contact-x' })).error, /No contact has that id/);
  assert.match((await t.call('dana', 'ops_contact', { id: '../users' })).error, /not a valid id/);
});

test('task list: open by default, mine, by contact, and a filter that was not applied shows nothing extra', async () => {
  const t = await rig(), list = async args => (await t.call('dana', 'ops_tasks_list', args)).tasks.map(task => task.id);
  assert.deepEqual(await list({}), ['task-eve1', 'task-own1']);
  assert.deepEqual(t.calls.find(item => item.path.endsWith('/tasks/search')).body, { limit: 51, skip: 0, completed: false });
  const [mine] = (await t.call('dana', 'ops_tasks_list', { assignedTo: 'me' })).tasks;
  assert.deepEqual(mine, { id: 'task-own1', contactId: 'contact-1', contactName: 'Gail Sample', title: 'Send the price', body: 'Call first', dueDate: '2026-12-24T01:00:00.000Z', completed: false, assignedTo: { id: 'user-dana', display: 'Name user-dana' } });
  assert.deepEqual(await list({ contactId: 'contact-1', status: 'done' }), ['task-free']);
  assert.equal((await t.call('dana', 'ops_tasks_list', { limit: 1, status: 'all' })).truncated, true);
  t.broken['/tasks/search'] = 401;
  assert.match((await t.call('dana', 'ops_tasks_list', {})).error, /locations\/tasks\.readonly/);
});

test('save: creates once per key, edits only what was given, and keeps to the person\'s own tasks', async () => {
  const t = await rig(), args = { contactId: 'contact-1', title: 'Call Gail', dueDate: '2026-12-30', assignedTo: 'me', idempotencyKey: 'key-00000001' };
  const made = await t.call('dana', 'ops_task_save', args);
  assert.deepEqual([made.ok, made.written, made.task.assignedTo.id, made.task.completed], [true, true, 'user-dana', false]);
  assert.deepEqual(t.writes().map(item => item.body), [{ title: 'Call Gail', dueDate: '2026-12-31T01:00:00.000Z', assignedTo: 'user-dana', completed: false }]);
  const again = await t.call('dana', 'ops_task_save', args);
  assert.deepEqual([again.written, again.duplicate, again.task.id, t.writes().length], [false, true, made.task.id, 1]);
  assert.match((await t.call('dana', 'ops_task_save', { ...args, title: 'Other' })).error, /different task/);
  const edit = { taskId: 'task-own1', contactId: 'contact-1', title: 'Send the final price', dueDate: '2026-12-30T09:00:00-08:00', idempotencyKey: 'key-00000002' };
  assert.equal((await t.call('dana', 'ops_task_save', edit)).task.body, 'Call first');
  assert.deepEqual(t.writes().at(-1).body, { title: 'Send the final price', dueDate: '2026-12-30T17:00:00.000Z' });
  const count = t.writes().length, others = { ...edit, taskId: 'task-eve1', idempotencyKey: 'key-00000003' };
  assert.match((await t.call('dana', 'ops_task_save', others)).error, /assigned to someone else/);
  assert.match((await t.call('dana', 'ops_task_complete', { taskId: 'task-eve1', contactId: 'contact-1', completed: true })).error, /assigned to someone else/);
  assert.match((await t.call('dana', 'ops_task_save', { ...args, assignedTo: 'user-nobody', idempotencyKey: 'key-00000004' })).error, /not a HighLevel user/);
  assert.match((await t.call('dana', 'ops_task_save', { ...args, contactId: 'contact-x', idempotencyKey: 'key-00000005' })).error, /No contact/);
  assert.equal(t.writes().length, count, 'nothing was written');
  assert.equal((await t.call('ann', 'ops_task_save', others)).written, true, 'an administrator may');
});

test('complete: writes only a change; the right and MCP_SEND are both needed; an unknown outcome is said', async () => {
  const t = await rig(), done = { taskId: 'task-own1', contactId: 'contact-1', completed: true };
  assert.deepEqual([(await t.call('dana', 'ops_task_complete', done)).written, (await t.call('dana', 'ops_task_complete', done)).written], [true, false]);
  assert.equal((await t.call('dana', 'ops_task_complete', { ...done, completed: false })).task.completed, false);
  assert.match((await t.call('dana', 'ops_task_complete', { ...done, taskId: 'task-none' })).error, /no task with that id/);
  assert.equal((await t.call('eve', 'ops_task_complete', done)).error, 'Unknown tool');
  t.broken['PUT '] = 'hang';
  assert.match((await t.call('dana', 'ops_task_complete', done)).error, /may or may not/);
  t.broken['POST /contacts/contact-1/tasks'] = 'hang';
  const args = { contactId: 'contact-1', title: 'Call', dueDate: '2026-12-30', idempotencyKey: 'key-00000009' }, before = t.writes().length;
  assert.match((await t.call('dana', 'ops_task_save', args)).error, /may or may not/);
  assert.match((await t.call('dana', 'ops_task_save', args)).error, /result is not known/);
  assert.equal(t.writes().length, before + 1, 'an unknown save is never sent twice');
  for (const code of [408, 500, 502, 504]) {
    const g = await rig(), save = { ...args, idempotencyKey: 'key-gateway-' + code };
    Object.assign(g.broken, { 'POST /contacts/contact-1/tasks': code, 'PUT ': code });
    assert.match((await g.call('dana', 'ops_task_save', save)).error, /may or may not/, String(code));
    assert.match((await g.call('dana', 'ops_task_save', save)).error, /result is not known/);
    assert.equal(g.writes().length, 1);
    assert.match((await g.call('dana', 'ops_task_complete', done)).error, /may or may not/);
  }
  const refused = await rig(), again = { ...args, idempotencyKey: 'key-refused-1' };
  refused.broken['POST /contacts/contact-1/tasks'] = 422;
  assert.match((await refused.call('dana', 'ops_task_save', again)).error, /Nothing was changed/);
  delete refused.broken['POST /contacts/contact-1/tasks'];
  assert.equal((await refused.call('dana', 'ops_task_save', again)).written, true, 'a refused save may be tried again');
  const off = await rig({ MCP_SEND: '' });
  for (const name of ['ops_task_save', 'ops_task_complete']) assert.equal((await off.call('ann', name, done)).error, 'Unknown tool');
  for (const role of ['viewer', 'dispatcher', 'estimator', 'comms']) assert.ok(!ROLES[role].includes('ops:tasks:any'));
});

test('a day alone is 5 PM Pacific, summer and winter', () => {
  assert.equal(dueOf('2026-12-30'), '2026-12-31T01:00:00.000Z');
  assert.equal(dueOf('2026-07-01'), '2026-07-02T00:00:00.000Z');
  for (const bad of ['2026-02-30', 'Friday', '2026-12-30T09:00', '', null]) assert.throws(() => dueOf(bad), RangeError, String(bad));
});
