// HighLevel contacts and contact tasks for Donut: search, one contact with its context, and tasks (list, create, edit, complete).
// Same token (GHL_PIT_TOKEN) and location as the rest of the Ops tools. API version 2021-07-28. Contact, note and task text is untrusted data.
//
// Private integration scopes (highlevel-api-docs, December 2026):
//   contacts.readonly            search, one contact, its notes and its tasks
//   locations/tasks.readonly     ops_tasks_list without a contactId
//   contacts.write               ops_task_save, ops_task_complete
//   opportunities.readonly       the opportunities on ops_contact          users.readonly   names of assignees
//
// A failed source is an error, or null plus its name in failed[] on ops_contact. Never an empty list. Unknown values are null.
// Writes: off unless MCP_SEND=on, need ops:tasks:write, and never delete. Changing a task that is assigned to someone else needs ops:tasks:any.
// The task is read first, so that rule and the contact link are checked on what HighLevel holds now, not on what the caller says.
import { createHash } from 'node:crypto';
import { ExposedError, readJson, required } from './http.mjs';
import { fail, fetchGhlUsers } from './ops-read.mjs';
import { sendEnabled } from './ops-send.mjs';

const GHL = 'https://services.leadconnectorhq.com', VERSION = '2021-07-28', PACIFIC = 'America/Los_Angeles';
const ID = /^[\w-]{6,100}$/, KEY = /^[A-Za-z0-9._:-]{8,100}$/;
const location = env => env.GHL_LOCATION_ID?.trim() || 'QUcu2PEAxPV1sQm1GQCq';
const text = (value, max = 300) => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, max) : null);
const prose = (value, max) => (typeof value === 'string' && value.trim() ? value.slice(0, 20000).replace(/<(?:br|\/p|\/div|\/li)\b[^>]{0,200}>/gi, '\n').replace(/<[^<>]{1,500}>/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max) || null : null);
const iso = value => { const at = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(at) ? new Date(at).toISOString() : null; };
const live = (source, data, now) => ({ asOf: new Date(now).toISOString(), source, stale: false, ...data });
const status = error => Number(/^Upstream HTTP (\d+)$/.exec(error?.message || '')?.[1]) || null;
const pass = (source, error, scope) => (error instanceof RangeError ? error : fail(source, error, scope));

function client(env, fetchImpl, signal) {
  const token = required(env, 'GHL_PIT_TOKEN');
  return (path, { method = 'GET', body } = {}) => readJson(GHL + path, { method, signal, headers: { Authorization: 'Bearer ' + token, Version: VERSION, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }) }, { fetchImpl });
}
const id = (value, name) => { if (typeof value !== 'string' || !ID.test(value)) throw new RangeError(name + ' is not a valid id'); return value; };
// Names are a nicety: without users.readonly the rows still come back, with display null.
const people = (env, fetchImpl, signal) => fetchGhlUsers(env, fetchImpl, AbortSignal.any([signal, AbortSignal.timeout(5000)])).then(users => new Map(users.map(row => [row.id, row.display])), () => null);
const person = (value, names) => { const found = text(value, 100); return found ? { id: found, display: names?.get(found) ?? null } : null; };

// "(714) 555-0100", "17145550100" -> "+17145550100", like the dispatch board. Anything else is shown as HighLevel holds it.
function phoneOf(value) {
  const raw = text(value, 40);
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return raw.startsWith('+') && digits.length >= 8 && digits.length <= 15 ? '+' + digits : digits.length === 10 ? '+1' + digits : digits.length === 11 && digits[0] === '1' ? '+' + digits : raw;
}
const nameOf = c => text(c.contactName) || text(c.name) || text([c.firstName, c.lastName].filter(Boolean).join(' '));
export const mapContact = (c, names) => ({ id: String(c.id), name: nameOf(c), firstName: text(c.firstName), lastName: text(c.lastName), phone: phoneOf(c.phone), email: text(c.email),
  address: text([c.address1 || c.address, c.city, [c.state, c.postalCode].filter(Boolean).join(' ')].map(part => String(part || '').trim()).filter(Boolean).join(', ')), companyName: text(c.companyName), assignedTo: person(c.assignedTo, names) });
const here = (row, env) => !row.locationId || row.locationId === location(env);

export async function opsContactsSearch(args, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const query = typeof args.query === 'string' ? args.query.trim() : '', limit = args.limit ?? 20;
  if (query.length < 2 || query.length > 80) throw new RangeError('query must be 2 to 80 characters');
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new RangeError('limit must be a whole number from 1 to 20');
  const signal = AbortSignal.timeout(14000);
  try {
    const ghl = client(env, fetchImpl, signal);
    // The same two steps as the dispatch board's Book Job search.
    const found = await ghl('/contacts/search', { method: 'POST', body: { locationId: location(env), pageLimit: limit, query } })
      .catch(error => { if ([401, 403].includes(status(error)) || signal.aborted) throw error; return ghl('/contacts/?' + new URLSearchParams({ locationId: location(env), query, limit: String(limit) })); });
    if (!Array.isArray(found?.contacts)) throw new Error('Invalid contacts');
    const rows = found.contacts.filter(row => row?.id && here(row, env)).slice(0, limit);
    const names = rows.some(row => row.assignedTo) ? await people(env, fetchImpl, signal) : null;
    return live('ghl-contacts', { contacts: rows.map(row => mapContact(row, names)) }, now);
  } catch (error) { throw pass('Contact search', error, 'contacts.readonly'); }
}

// ---------- tasks ----------
export function mapTask(task, { names, contactId = null, contactName = null } = {}) {
  const who = task.contactDetails && typeof task.contactDetails === 'object' ? nameOf(task.contactDetails) : null;
  return { id: text(task.id ?? task._id, 100), contactId: text(task.contactId, 100) || contactId, contactName: contactName || who, title: text(task.title, 300), body: prose(task.body, 2000),
    dueDate: iso(task.dueDate), completed: typeof task.completed === 'boolean' ? task.completed : null, assignedTo: person(task.assignedTo, names) };
}
const byDue = (a, b) => (a.completed === true) - (b.completed === true) || (a.dueDate === null) - (b.dueDate === null) || String(a.dueDate).localeCompare(String(b.dueDate));
const taskList = data => { if (!Array.isArray(data?.tasks)) throw new Error('Invalid tasks'); return data.tasks.filter(row => row && typeof row === 'object' && (row.id ?? row._id) && row.deleted !== true); };

async function contactOf(ghl, contactId, env) {
  let found;
  try { found = (await ghl('/contacts/' + encodeURIComponent(contactId)))?.contact; }
  catch (error) { if ([400, 404, 422].includes(status(error))) throw new RangeError('No contact has that id'); throw error; }
  if (!found?.id) throw new Error('Invalid contact');
  if (String(found.id) !== contactId || !here(found, env)) throw new RangeError('No contact has that id'); // merged away, or another location
  return found;
}

function meOr(value, user, name) {
  if (/^me$/i.test(String(value).trim())) {
    if (!user?.ghlUserId) throw new ExposedError('This sign-in is not linked to a HighLevel user, so "me" cannot be resolved.');
    return user.ghlUserId;
  }
  return id(String(value).trim(), name);
}

export async function opsTasksList(args, env, { fetchImpl = fetch, now = Date.now(), user } = {}) {
  const limit = args.limit ?? 50, wanted = args.status ?? 'open';
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be a whole number from 1 to 100');
  if (!['open', 'done', 'all'].includes(wanted)) throw new RangeError('status must be open, done or all');
  const assignee = args.assignedTo === undefined ? null : meOr(args.assignedTo, user, 'assignedTo');
  const contactId = args.contactId === undefined ? null : id(args.contactId, 'contactId');
  const signal = AbortSignal.timeout(16000);
  let scope = contactId ? 'contacts.readonly' : 'locations/tasks.readonly';
  try {
    const ghl = client(env, fetchImpl, signal);
    let contactName = null, rows, more = false;
    if (contactId) {
      contactName = nameOf(await contactOf(ghl, contactId, env));
      rows = taskList(await ghl('/contacts/' + encodeURIComponent(contactId) + '/tasks'));
    } else {
      rows = taskList(await ghl('/locations/' + encodeURIComponent(location(env)) + '/tasks/search', { method: 'POST',
        body: { limit: limit + 1, skip: 0, ...(assignee && { assignedTo: [assignee] }), ...(wanted !== 'all' && { completed: wanted === 'done' }) } }));
      more = rows.length > limit;
    }
    // Checked again here: a filter HighLevel did not apply must not show as a match.
    const kept = rows.filter(row => here(row, env) && (!assignee || row.assignedTo === assignee) && (wanted === 'all' || row.completed === (wanted === 'done')) && (!contactId || !row.contactId || row.contactId === contactId));
    const names = kept.some(row => row.assignedTo) ? await people(env, fetchImpl, signal) : null;
    const tasks = kept.map(row => mapTask(row, { names, contactId, contactName })).sort(byDue).slice(0, limit);
    // Contact names, when the list did not carry them. A name that cannot be read stays null.
    const unnamed = [...new Set(tasks.filter(task => !task.contactName && task.contactId && ID.test(task.contactId)).map(task => task.contactId))].slice(0, 12);
    const found = new Map(await Promise.all(unnamed.map(async one => [one, await contactOf(ghl, one, env).then(nameOf, () => null)])));
    return live('ghl-tasks', { tasks: tasks.map(task => ({ ...task, contactName: task.contactName || found.get(task.contactId) || null })), truncated: more || kept.length > limit }, now);
  } catch (error) { throw pass('Tasks', error, scope); }
}

export async function opsContact(args, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const contactId = id(args.id, 'id'), signal = AbortSignal.timeout(16000), failed = [];
  try {
    const ghl = client(env, fetchImpl, signal), path = '/contacts/' + encodeURIComponent(contactId);
    const part = (name, work) => work.catch(error => { console.error('ops_contact ' + name + ' failed: ' + (status(error) ? 'HTTP ' + status(error) : 'no usable answer')); failed.push(name); return null; });
    const list = (data, name) => { if (!Array.isArray(data?.[name])) throw new Error('Invalid ' + name); return data[name].filter(row => row && typeof row === 'object'); };
    const contact = await contactOf(ghl, contactId, env); // first, so a wrong id reads nothing else
    const [names, notes, tasks, deals, stages] = await Promise.all([
      people(env, fetchImpl, signal),
      part('notes', ghl(path + '/notes').then(data => list(data, 'notes'))),
      part('tasks', ghl(path + '/tasks').then(taskList)),
      part('opportunities', ghl('/opportunities/search?' + new URLSearchParams({ location_id: location(env), contact_id: contactId, status: 'all', limit: '20' })).then(data => list(data, 'opportunities'))),
      ghl('/opportunities/pipelines?' + new URLSearchParams({ locationId: location(env) })).then(data => new Map(list(data, 'pipelines').flatMap(row => (row.stages || []).map(stage => [stage.id, text(stage.name)]))), () => null),
    ]);
    if (!names && contact.assignedTo) failed.push('assignee_names');
    const ours = deals?.filter(row => row.id && here(row, env) && (row.contactId ?? row.contact?.id ?? contactId) === contactId) ?? null;
    if (ours?.length && !stages) failed.push('stage_names');
    return live('ghl-contacts', { contact: { ...mapContact(contact, names), tags: Array.isArray(contact.tags) ? contact.tags.map(tag => text(tag, 60)).filter(Boolean).slice(0, 30) : [],
      notes: notes && notes.map(note => ({ id: text(note.id, 100), body: prose(note.bodyText || note.body, 1000), at: iso(note.dateAdded) })).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 10),
      opportunities: ours && ours.slice(0, 10).map(row => ({ id: String(row.id), name: text(row.name), stage: stages?.get(row.pipelineStageId) ?? null, value: Number.isFinite(row.monetaryValue) ? row.monetaryValue : null })),
      tasks: tasks && tasks.map(task => mapTask(task, { names, contactId, contactName: nameOf(contact) })).sort(byDue).slice(0, 10) }, failed }, now);
  } catch (error) { throw pass('Contact', error, 'contacts.readonly'); }
}

// ---------- writes ----------
// A day alone means 5 PM Pacific on that day. HighLevel would read it as midnight UTC, which is the day before here.
export function dueOf(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (day) {
    const at = Date.parse(raw + 'T17:00:00Z');
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== raw) throw new RangeError('dueDate is not a real date');
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: PACIFIC, hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
    return new Date(at + (17 - Number(parts.hour)) * 3600000).toISOString();
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(raw) || !Number.isFinite(Date.parse(raw))) throw new RangeError('dueDate must be YYYY-MM-DD, or a date and time with its offset');
  return new Date(raw).toISOString();
}
function line(value, name, max, { multi = false } = {}) {
  if (typeof value !== 'string') throw new RangeError(name + ' must be text');
  const out = (multi ? value.replace(/\r\n?/g, '\n') : value.replace(/\s+/g, ' ')).trim();
  if ((!multi && !out) || out.length > max) throw new RangeError(name + ' must be ' + (multi ? 'at most ' : '1 to ') + max + ' characters');
  return out;
}
const sha = value => createHash('sha256').update(value).digest('hex');

// The task as HighLevel holds it now, and the rule for other people's tasks.
async function currentTask(ghl, contactId, taskId, { user, any }) {
  let task;
  try { task = (await ghl('/contacts/' + encodeURIComponent(contactId) + '/tasks/' + encodeURIComponent(taskId)))?.task; }
  catch (error) { if ([400, 404, 422].includes(status(error))) throw new RangeError('That contact has no task with that id'); throw error; }
  if (!task || String(task.id ?? task._id) !== taskId || (task.contactId && task.contactId !== contactId)) throw new RangeError('That contact has no task with that id');
  if (task.assignedTo && task.assignedTo !== user?.ghlUserId && !any) throw new ExposedError('That task is assigned to someone else. Only they or an administrator can change it. Nothing was changed.');
  return task;
}
function writable(env, user) {
  if (!sendEnabled(env)) throw new ExposedError('Writing is off. Set MCP_SEND=on to enable it.');
  if (!user?.id) throw new ExposedError('Changing a task needs a named user.');
}
// A 4xx answer means HighLevel refused. A timeout, a broken connection, 408 or 5xx leaves the outcome unknown (it may have saved first), and says so.
const unclear = error => { const code = status(error); return !code || code === 408 || code >= 500; };
const writeError = (error, unknown) => (error instanceof RangeError || error instanceof ExposedError ? error
  : new ExposedError(unknown ? 'HighLevel did not answer, so the task may or may not have been saved. Look at the contact before you try again.' : fail('Task save', error, 'contacts.write').message + ' Nothing was changed.'));

export async function opsTaskSave(args, env, { fetchImpl = fetch, now = Date.now(), user, any = false, openStore, note } = {}) {
  writable(env, user);
  const contactId = id(args.contactId, 'contactId'), taskId = args.taskId === undefined ? null : id(args.taskId, 'taskId');
  const fields = { title: line(args.title, 'title', 200), dueDate: dueOf(args.dueDate), ...(args.body !== undefined && { body: line(args.body, 'body', 2000, { multi: true }) }),
    ...(args.assignedTo !== undefined && { assignedTo: meOr(args.assignedTo, user, 'assignedTo') }) };
  if (typeof args.idempotencyKey !== 'string' || !KEY.test(args.idempotencyKey)) throw new RangeError('idempotencyKey must be 8 to 100 letters, digits or . _ : -');
  if (!openStore) throw new ExposedError('Saving is unavailable: no state store. Nothing was changed.');
  const print = sha(JSON.stringify([contactId, taskId, fields])), record = 'ops-send/idem/' + sha(user.id + '\u0000ops_task_save\u0000' + args.idempotencyKey).slice(0, 40);
  note?.({ hash: sha('ops_task_save\u0000' + print).slice(0, 8) });
  let store, held;
  try { store = await openStore(); held = await store.setJSON(record, { state: 'pending', print, at: new Date(now).toISOString() }, { onlyIfNew: true }); }
  catch { throw new ExposedError('Saving is unavailable: state store error. Nothing was changed.'); }
  if (!held?.modified) {
    const prior = (await store.getWithMetadata(record).catch(() => null))?.data;
    if (prior && prior.print !== print) throw new RangeError('That idempotencyKey was used for a different task. Nothing was changed.');
    if (prior?.state === 'saved') return { ok: true, written: false, duplicate: true, task: prior.task };
    throw new ExposedError('That save was already sent and its result is not known. Look at the contact before you try again.');
  }
  let sent = false;
  try {
    const signal = AbortSignal.timeout(16000), ghl = client(env, fetchImpl, signal), path = '/contacts/' + encodeURIComponent(contactId) + '/tasks';
    const [contact, names] = await Promise.all([contactOf(ghl, contactId, env), people(env, fetchImpl, signal)]);
    if (fields.assignedTo && names && !names.has(fields.assignedTo)) throw new RangeError('assignedTo is not a HighLevel user of this location');
    if (taskId) await currentTask(ghl, contactId, taskId, { user, any });
    sent = true;
    const saved = (await ghl(taskId ? path + '/' + encodeURIComponent(taskId) : path, taskId ? { method: 'PUT', body: fields } : { method: 'POST', body: { ...fields, completed: false } }))?.task;
    const task = mapTask({ ...fields, completed: taskId ? undefined : false, ...saved, id: saved?.id ?? saved?._id ?? taskId }, { names, contactId, contactName: nameOf(contact) });
    await store.setJSON(record, { state: 'saved', print, task, at: new Date(now).toISOString() }).catch(() => {});
    return { ok: true, written: true, task };
  } catch (error) {
    const unknown = sent && unclear(error);
    if (unknown) await store.setJSON(record, { state: 'unknown', print, at: new Date(now).toISOString() }).catch(() => {});
    else await store.delete(record).catch(() => {}); // refused before or by HighLevel: the same key may be used again
    throw writeError(error, unknown);
  }
}

// Setting the same state twice changes nothing, so no key is needed.
export async function opsTaskComplete(args, env, { fetchImpl = fetch, user, any = false, note } = {}) {
  writable(env, user);
  const contactId = id(args.contactId, 'contactId'), taskId = id(args.taskId, 'taskId');
  if (typeof args.completed !== 'boolean') throw new RangeError('completed must be true or false');
  note?.({ hash: sha(['ops_task_complete', contactId, taskId, args.completed].join('\u0000')).slice(0, 8) });
  let sent = false;
  try {
    const signal = AbortSignal.timeout(16000), ghl = client(env, fetchImpl, signal);
    const [contact, names] = await Promise.all([contactOf(ghl, contactId, env), people(env, fetchImpl, signal)]);
    const before = await currentTask(ghl, contactId, taskId, { user, any }), shown = { names, contactId, contactName: nameOf(contact) };
    if (before.completed === args.completed) return { ok: true, written: false, task: mapTask(before, shown) };
    sent = true;
    const saved = (await ghl('/contacts/' + encodeURIComponent(contactId) + '/tasks/' + encodeURIComponent(taskId) + '/completed', { method: 'PUT', body: { completed: args.completed } }))?.task;
    return { ok: true, written: true, task: mapTask({ ...before, completed: args.completed, ...saved }, shown) };
  } catch (error) { throw writeError(error, sent && unclear(error)); }
}
