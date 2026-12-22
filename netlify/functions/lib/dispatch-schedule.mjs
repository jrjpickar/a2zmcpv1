// Schedule a WON contract job on the Dispatch board from the MCP, in the board's own order:
//   details   save the project details          POST /api/shared-state update_details, then /api/workflow-effect job_details (GHL)
//   times     lock the report and end times    POST /api/shared-state save_times (the board syncs GHL)
//   schedule  save the Project Schedule        POST /api/project-schedule save | submit (submit also sends the PDF to Slack through Make)
// The job already exists in GHL (the Desk won it), so nothing here creates an opportunity. Hourly jobs: dispatch-booking.mjs.
//
//   ops_won_jobs               reads: won contract jobs and where each one stands on the board
//   dispatch_won_job           reads: one job with everything the forms need, and the board versions a save must match
//   dispatch_schedule_preview  reads: checks one step, returns warnings and a confirmToken
//   dispatch_schedule_confirm  writes one step. Off unless MCP_SEND=on. The board's own rules and version checks still run.
// requestId comes from the person, the details and the version, so a retry of the same save is replayed by the board, not repeated.
// As in dispatch-booking.mjs, confirmToken only binds the confirm to what was previewed. It is not an approval.
import { createHash } from 'node:crypto';
import { ExposedError, MissingConfiguration } from './http.mjs';
import { exportFeed } from './sources.mjs';
import { boardJobs } from './metrics.mjs';
import { fail, fetchGhlUsers, wrap } from './ops-read.mjs';
import { JOB_ID } from './contract-docs.mjs';
import { coreEnabled, coreSql, jobDetail, jobsSearch, syncHealth } from './core-store.mjs';
import { bookingReady, dateWarning, hm, PAYMENT_TERMS, phone, text, ymd } from './dispatch-booking.mjs';

export const STEPS = ['details', 'times', 'schedule'];
export const wonJobsReady = env => coreEnabled(env) && Boolean(env.DISPATCH_URL?.trim() && env.DISPATCH_EXPORT_KEY?.trim());
export const scheduleReady = env => wonJobsReady(env) && bookingReady(env);
// The board's starting phases (lib/project-schedule.mjs DEFAULT_PHASES), so a new schedule opens the same way.
export const DEFAULT_PHASES = [
  { name: 'Furniture & Debris Removal', scope: 'Clear all furniture, fixtures, loose debris, and abandoned contents from the floor.', crew: 3, days: 2, loads: 2 },
  { name: 'Drywall Removal', scope: 'Strip gypsum board from walls and ceilings down to the studs and haul it out.', crew: 4, days: 6, loads: 3 },
  { name: 'MEP Removal', scope: 'Pull de-energized electrical, plumbing, and HVAC runs, fixtures, and ductwork.', crew: 4, days: 7, loads: 1 },
  { name: 'Stud Cleaning', scope: 'Remove screws, clips, and remnant board so studs and track are left clean.', crew: 3, days: 5, loads: 1 },
  { name: 'Flooring Removal', scope: 'Take up carpet, tile, VCT, and adhesive down to the slab or subfloor.', crew: 3, days: 7, loads: 1 },
];
const DEFAULT_SAFETY = [
  'Utilities disconnected and verified dead: electrical locked out, water and gas capped',
  'Hazardous materials survey reviewed; no suspect asbestos or lead left in the work area',
  'PPE on every worker: hard hat, safety glasses, cut-resistant gloves, safety-toe boots',
  'Respirators (N95 minimum) issued for drywall and flooring removal',
  'Dust control set up: poly barriers at openings, misting on, HEPA vac on site',
  'Floor sweeps at end of every shift; walkways, stairs, and exits kept clear',
  'Dumpster placed, swap schedule confirmed with hauler, chute or path protected',
  'Ladders inspected; fire extinguisher and first aid kit on the floor',
];

const str = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const amount = value => (value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const iso = value => { const t = value instanceof Date ? value.getTime() : Date.parse(value); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const cleanId = id => { if (typeof id !== 'string' || !JOB_ID.test(id)) throw new RangeError('jobId must be a GHL opportunity id'); return id; };

// Where a job stands. A board row that was never made means "nothing done yet": the board shows won jobs straight from GHL.
export function boardState(row) {
  const done = { details: Boolean(row?.projectConfiguredAt), times: Boolean(row?.timesFirstLockedAt), schedule: Boolean(row?.scheduleSavedAt) };
  return { closed: row ? row.active === false : false, done, next: STEPS.find(step => !done[step]) || null,
    reportDate: str(row?.reportDate), reportTime: str(row?.reportTime), reportEndDate: str(row?.reportEndDate), reportEndTime: str(row?.reportEndTime),
    crew: Array.isArray(row?.crew) ? row.crew.length : 0 };
}
const rowsById = data => new Map(boardJobs(data).map(row => [String(row.jobId), row]));

export function mapWonJobs(jobs, data, users) {
  const names = users ? new Map(users.map(user => [user.id, user.display])) : null, board = rowsById(data);
  return jobs.map(job => ({ id: String(job.job_id), name: str(job.name), address: str(job.address), client: str(job.company_name) || str(job.contact_name),
    owner: job.assigned_to && names ? names.get(String(job.assigned_to)) ?? null : null, value: amount(job.monetary_value) || null,
    wonAt: iso(job.last_status_change_at), ...boardState(board.get(String(job.job_id))) }));
}

export async function opsWonJobs(args, env, { fetchImpl = fetch, now = Date.now(), sql } = {}) {
  let data;
  try { data = await exportFeed(env, 'DISPATCH', ['jobs'], AbortSignal.timeout(12000), fetchImpl); } catch (error) { throw fail('Dispatch export', error); }
  try {
    const db = sql || await coreSql(env);
    const { jobs, count, limit } = await jobsSearch(db, { status: 'won', kind: 'demo', limit: 50 });
    let users = null;
    try { users = await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(10000)); } catch { /* owners stay null, ownersResolved false */ }
    const synced = await syncHealth(db).then(report => report.sources.find(row => row.source === 'ghl')?.last_success_at ?? null, () => null);
    return wrap('core-jobs', { jobs: mapWonJobs(jobs, data, users), truncated: count >= limit, ownersResolved: Boolean(users) }, synced, now);
  } catch (error) { throw fail('Won jobs', error); }
}

// ---------------- board calls ----------------
function boardUrl(env, path) {
  try {
    const base = new URL(env.DISPATCH_URL.trim());
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error();
    return new URL(path, base);
  } catch { throw new MissingConfiguration('DISPATCH_URL must be an https origin'); }
}
async function board(env, path, body, { fetchImpl, noAnswer, timeout = 20000 }) {
  let response, data;
  try {
    response = await fetchImpl(boardUrl(env, path), { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { ...(body && { 'content-type': 'application/json' }), authorization: 'Bearer ' + env.DISPATCH_WRITE_TOKEN.trim() }, ...(body && { body: JSON.stringify(body) }) });
    data = await response.json().catch(() => null);
  } catch (error) {
    if (error instanceof MissingConfiguration) throw error;
    throw new ExposedError(noAnswer);
  }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error.replace(/[\r\n]+/g, ' ').slice(0, 220) : 'HTTP ' + response.status;
    throw new ExposedError('The Dispatch board refused this (' + response.status + '): ' + message);
  }
  return data;
}

export async function dispatchWonJob(args, env, { fetchImpl = fetch, now = Date.now(), sql } = {}) {
  const jobId = cleanId(args.jobId);
  if (!scheduleReady(env)) throw new MissingConfiguration('DISPATCH_URL, DISPATCH_EXPORT_KEY, DISPATCH_WRITE_TOKEN and the core database are required');
  let found;
  try { found = await jobDetail(sql || await coreSql(env), { jobId }); } catch (error) { throw fail('Won jobs', error); }
  const job = found.job;
  if (!job) throw new ExposedError('That job is not in the A2Z records yet. A job that was just won can take a few minutes to sync.');
  if (job.kind !== 'demo' || job.status !== 'won') throw new ExposedError('Only a won contract job can be scheduled here.');
  let data;
  try { data = await exportFeed(env, 'DISPATCH', ['jobs'], AbortSignal.timeout(12000), fetchImpl); } catch (error) { throw fail('Dispatch export', error); }
  const row = rowsById(data).get(jobId);
  const saved = await board(env, '/api/project-schedule', null, { fetchImpl, noAnswer: 'The Dispatch board did not answer.' });
  if (!Array.isArray(saved?.schedules)) throw new ExposedError('The Dispatch board returned an invalid schedule list.');
  const record = saved.schedules.find(item => item?.jobId === jobId) || null;
  // Saved board details win over the GHL record, as on the board. The board's contract jobs are named by address.
  const address = str(row?.jobAddress) || str(job.name) || str(job.address), client = str(row?.clientName) || str(job.company_name) || str(job.contact_name);
  const tools = row?.toolsRequired;
  return wrap('dispatch-export', {
    jobId, name: str(job.name), ...boardState(row), jobVersion: Number(row?.version) || 0, scheduleVersion: Number(record?.version) || 0,
    details: { jobAddress: address, clientName: client, clientPhone: str(row?.clientPhone) || str(job.contact_phone), monetaryValue: amount(row?.monetaryValue) ?? (amount(job.monetary_value) || null),
      paymentTerms: PAYMENT_TERMS.includes(row?.paymentTerms) ? row.paymentTerms : null, crewSize: Number(row?.crewSize) || null, scopeOfWork: str(row?.scopeOfWork),
      toolsRequired: Array.isArray(tools) ? tools.map(String) : String(tools || '').split(',').map(tool => tool.trim()).filter(Boolean), nightWork: row?.nightWork === true },
    schedule: record?.input ? { jobName: record.input.jobName, start: record.input.start, mode: record.input.mode, phases: record.input.phases, safety: record.input.safety }
      : { jobName: [client, str(job.name)].filter(Boolean).join(' - '), start: str(row?.reportDate) || '', mode: 'seq', phases: DEFAULT_PHASES.map(phase => ({ ...phase, on: true })), safety: DEFAULT_SAFETY },
    scheduleSaved: Boolean(record), scheduleSentAt: str(record?.sentAt),
  }, data.serverTime ?? null, now);
}

// ---------------- checks ----------------
const whole = (value, name, min, max) => { if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(name + ' must be a whole number from ' + min + ' to ' + max); return value; };
const flag = (value, name) => { if (value !== undefined && typeof value !== 'boolean') throw new RangeError(name + ' must be true or false'); return value === true; };
const optional = (value, name, max) => (value === undefined || value === '' ? '' : text(value, name, max));
const strings = (value, name, count, max) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > count) throw new RangeError(name + ' must be a list of up to ' + count);
  return value.map(item => text(item, name, max));
};
const FIELDS = {
  details: ['jobAddress', 'clientPhone', 'monetaryValue', 'paymentTerms', 'crewSize', 'scopeOfWork', 'toolsRequired', 'nightWork'],
  times: ['reportDate', 'reportTime', 'reportEndDate', 'reportEndTime', 'nightWork'],
  schedule: ['jobName', 'jobAddress', 'clientName', 'start', 'mode', 'phases', 'safety', 'send'],
};

export function cleanStep(args) {
  const jobId = cleanId(args.jobId), step = args.step;
  if (!STEPS.includes(step)) throw new RangeError('step must be one of ' + STEPS.join(', '));
  for (const key of Object.keys(args)) if (!['jobId', 'step', 'version', 'confirmToken', 'confirmDate', ...FIELDS[step]].includes(key)) throw new RangeError(key + ' is not used in the ' + step + ' step');
  const base = { jobId, step, version: whole(args.version, 'version', 0, 1e9) };
  if (step === 'details') {
    if (typeof args.monetaryValue !== 'number' || !Number.isFinite(args.monetaryValue) || args.monetaryValue < 0) throw new RangeError('monetaryValue is required: the job value in dollars, 0 or more');
    if (!PAYMENT_TERMS.includes(args.paymentTerms)) throw new RangeError('paymentTerms must be one of ' + PAYMENT_TERMS.join(', '));
    return { ...base, jobAddress: text(args.jobAddress, 'jobAddress', 200), clientPhone: phone(args.clientPhone), monetaryValue: args.monetaryValue, paymentTerms: args.paymentTerms,
      crewSize: whole(args.crewSize, 'crewSize', 1, 30), scopeOfWork: optional(args.scopeOfWork, 'scopeOfWork', 2000), toolsRequired: strings(args.toolsRequired, 'toolsRequired', 60, 80) ?? [], nightWork: flag(args.nightWork, 'nightWork') };
  }
  if (step === 'times') {
    const reportDate = ymd(args.reportDate, 'reportDate'), reportTime = hm(args.reportTime, 'reportTime'), reportEndDate = ymd(args.reportEndDate ?? args.reportDate, 'reportEndDate'), reportEndTime = hm(args.reportEndTime, 'reportEndTime');
    if (reportEndDate + 'T' + reportEndTime <= reportDate + 'T' + reportTime) throw new RangeError('The end must be after the start');
    return { ...base, reportDate, reportTime, reportEndDate, reportEndTime, nightWork: flag(args.nightWork, 'nightWork') };
  }
  const mode = args.mode ?? 'seq';
  if (!['seq', 'par', 'custom'].includes(mode)) throw new RangeError('mode must be seq, par or custom');
  if (!Array.isArray(args.phases) || !args.phases.length || args.phases.length > 20) throw new RangeError('phases must be a list of 1 to 20');
  const phases = args.phases.map((phase, i) => {
    if (!phase || typeof phase !== 'object') throw new RangeError('phases must be a list of phases');
    const at = 'Phase ' + (i + 1) + ' ';
    return { name: text(phase.name, at + 'name', 80), scope: optional(phase.scope, at + 'scope', 240), crew: whole(phase.crew, at + 'crew', 1, 500), days: whole(phase.days, at + 'days', 1, 1000),
      loads: whole(phase.loads ?? 0, at + 'loads', 0, 999), startDay: whole(phase.startDay ?? 1, at + 'startDay', 1, 2000), on: phase.on !== false };
  });
  if (!phases.some(phase => phase.on)) throw new RangeError('Turn on at least one phase');
  return { ...base, jobName: text(args.jobName, 'jobName', 150), jobAddr: text(args.jobAddress, 'jobAddress', 200), clientName: optional(args.clientName, 'clientName', 120),
    start: ymd(args.start, 'start'), mode, phases, safety: strings(args.safety, 'safety', 20, 160) ?? DEFAULT_SAFETY, send: flag(args.send, 'send') };
}

const digest = value => createHash('sha256').update(value).digest('hex');
const tokenFor = (clean, user) => digest('dispatch-schedule\u0000' + (user?.id ?? '') + '\u0000' + JSON.stringify(clean)).slice(0, 40);
function warningsFor(clean, now) {
  const message = clean.step === 'details' ? null : dateWarning(clean.step === 'times' ? clean.reportDate : clean.start, now, clean.step === 'times' ? 'Report date' : 'Start date');
  return message ? [{ confirm: 'confirmDate', message }] : [];
}

export function dispatchSchedulePreview(args, env, { user, now = Date.now() } = {}) {
  const clean = cleanStep(args);
  return { ok: true, written: false, step: clean.step, jobId: clean.jobId, warnings: warningsFor(clean, now), confirmToken: tokenFor(clean, user),
    sendReady: String(env.MCP_SEND ?? '').trim().toLowerCase() === 'on' && scheduleReady(env),
    next: 'Review, then call dispatch_schedule_confirm with the same details and this confirmToken.' };
}

export async function dispatchScheduleConfirm(args, env, { user, fetchImpl = fetch, now = Date.now(), note } = {}) {
  if (String(env.MCP_SEND ?? '').trim().toLowerCase() !== 'on') throw new ExposedError('Scheduling is off. Set MCP_SEND=on to enable it.');
  if (!scheduleReady(env)) throw new MissingConfiguration('DISPATCH_URL, DISPATCH_EXPORT_KEY and DISPATCH_WRITE_TOKEN are required');
  if (!user?.id) throw new ExposedError('Scheduling needs a named user.');
  const clean = cleanStep(args), token = tokenFor(clean, user);
  if (args.confirmToken !== token) throw new RangeError('confirmToken does not match these details. Run dispatch_schedule_preview again.');
  for (const warning of warningsFor(clean, now)) if (args.confirmDate !== true) throw new RangeError('Not confirmed: ' + warning.message + ' Set confirmDate to true.');
  note?.({ hash: digest(token).slice(0, 8) });
  const { jobId, step, version, ...fields } = clean, requestId = 'mcp-' + token;
  const retry = 'The Dispatch board did not answer. This may or may not be saved. Refresh the job to see, then try again: it cannot save twice.';

  if (step === 'schedule') {
    const { send, ...input } = fields;
    const saved = await board(env, '/api/project-schedule', { action: send ? 'submit' : 'save', expectedVersion: version, jobId, ...input },
      { fetchImpl, noAnswer: send ? 'The Dispatch board did not answer. The schedule may be saved and sent. Check Slack and refresh the job before you send it again.' : retry });
    return { ok: true, written: true, step, jobId, version: Number(saved?.record?.version) || null, sent: send, warnings: [], next: ['Assign crew on the Dispatch board.'] };
  }

  const saved = await board(env, '/api/shared-state', { action: step === 'details' ? 'update_details' : 'save_times', jobId, ...fields, expectedVersion: version, requestId }, { fetchImpl, noAnswer: retry });
  const record = saved?.record || {}, warnings = [];
  if (step === 'details') {
    // The board also pushes the details to the GHL opportunity. The save above stands even if this part fails.
    const payload = { jobId, action: 'update_details', ...fields, shiftType: fields.nightWork ? 'night' : 'day',
      reportDate: record.reportDate || '', reportTime: record.reportTime || '', reportEndDate: record.reportEndDate || '', reportEndTime: record.reportEndTime || '' };
    try { await board(env, '/api/workflow-effect', { requestId, kind: 'job_details', payload, effectKey: 'job_details' }, { fetchImpl, noAnswer: 'no answer' }); }
    catch { warnings.push('Saved on the board. The GHL update was not confirmed: check Admin > Make / GHL problems on the board.'); }
  } else {
    if (saved?.crmSync?.ok === false) warnings.push('Times saved on the board. The GHL date sync needs a retry on the board.');
    if (Array.isArray(record.crew) && record.crew.length) warnings.push('Crew is already on this job and was not texted about the times. Text them from the board if the times changed.');
  }
  return { ok: true, written: true, step, jobId, version: Number(record.version) || null, replayed: saved?.replayed === true, warnings,
    next: [step === 'details' ? 'Lock the report times.' : 'Save the Project Schedule.'] };
}
