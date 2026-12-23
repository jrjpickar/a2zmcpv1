// Read adapters for the Donut Ops panels (scope ops:read). Read only. One place maps real source fields to the Donut shapes.
// Every result is { asOf, source, stale, fetchedAt, ...data }. asOf is the upstream's own timestamp or null (never guessed);
// stale is null when asOf is unknown. Unknown values stay null, never 0. A failed upstream throws ExposedError, never an empty list.
//
// Field map (source field -> Donut field). "none" = the source has no such field today, so the value is always null.
//   ops_dispatch_jobs   source: Dispatch metrics export (DISPATCH_URL + DISPATCH_EXPORT_KEY), rows from boardJobs()
//     id         jobId | id | opportunityId
//     name       jobName | name | title | clientName | ... (metrics.jobLabel)
//     time       reportTime when it looks like HH:MM, else null
//     crew       crew member names joined with ", ", null when the job has none
//     stage      status text: complete/completed/closed/done/finished -> 3, on site/arrived/started/in progress -> 2, en route/traveling -> 1,
//                empty status or scheduled/booked/confirmed/dispatched/pending -> 0. Negations ("not started", "incomplete") are not matched.
//                Any other status text is NOT forced to a stage: the job is left out of `jobs` and listed in `unmapped` { id, status }.
//                A job with people on the Field App clock right now (clockedIn) is 2 on today's board.
//                (the export has no en-route field; stage 1 appears only when status text says so.
//                 The Dispatch board source is not in this workspace, so these names are checked against metrics.mjs and fixtures only.)
//     date       Pacific day (America/Los_Angeles), default today. A job shows on every day from reportDate to reportEndDate.
//                Jobs with no date are counted in skipped.undated, cancelled jobs in skipped.cancelled. Neither is listed.
//     site       { area, lat, lng } only when the job carries numeric lat/lng (lat|latitude, lng|lon|longitude, or site.*); else null.
//                Nothing geocodes an address here: the Dispatch board looks up each job's address and exports the pin.
//   ops_estimating_pipeline   source: core database (core_api.jobs, open jobs), owners from the GHL users API
//     id         job_id
//     name       name
//     stage      Desk/GHL stage name (index.html STATUS_LABEL) -> 0 Takeoff (New Lead, Contacted, takeoff, estimat),
//                1 Draft (Proposal In Progress, draft), 2 Review (Generated Proposal / Generate Proposal: the document is built and
//                waits for review before the Desk sends it; review, approv), 3 Sent (Proposal Sent, submitted).
//                A stage that matches none (In Negotiation, Job Awarded, ...) is listed in `unmapped`, not forced.
//                Change orders (core kind change_order) are never bids: they are skipped here and read by ops_change_orders.
//     owner      assigned_to (GHL user id) -> user display name; null when unassigned or the user list is unavailable
//     value      monetary_value; 0 or missing -> null (GHL stores unset as 0)
//     takeoff    always null. proposal: always null. The Desk keeps takeoff file/lines (blob a2z-auto-estimates) and proposal drafts
//                (blob a2z-proposal-drafts) per job and serves them only through its read_job bridge, one job per call, as text facts.
//                There is no bulk export, so they are not added here. proposal state is already readable from `stage`.
//   ops_change_orders   source: core database (core_api.jobs where kind = change_order, status not lost/abandoned/deleted)
//     id         job_id
//     jobId      parent_job_id (the won job the CO belongs to), null when the CO has no linked parent
//     jobName    name of that parent job, null when unlinked or the parent is not in core
//     status     GHL stage name of the CO (Customer Requested, CO in Progress, Generate CO, CO Sent, ...), null when the stage is missing
//                (the open/won state is not used as a stage name)
//     amount     monetary_value; 0 or missing -> null
//     requestedAt  created_at of the CO opportunity (ISO), null when missing. The Desk's own request date lives in a Desk blob
//                  (change-order record requestedAt) that core does not hold, so this is the GHL creation time.
//     owner      assigned_to (GHL user id) -> display name, null when unassigned or the user list is unavailable
//   ops_users           source: GHL users API (same call as the Desk's ghl-users.js, without the Estimating access list filter)
//     id, ghlUserId   user id     display   name (or first + last)
import { ExposedError, MissingConfiguration, readJson, required } from './http.mjs';
import { exportFeed } from './sources.mjs';
import { boardJobs, crewOf, day, jobDate, jobEnd, jobLabel } from './metrics.mjs';
import { changeOrdersList, coreEnabled, coreSql, jobsSearch, syncHealth } from './core-store.mjs';

export const BID_STAGES = ['Takeoff', 'Draft', 'Review', 'Sent'];
const STALE_MS = 15 * 60 * 1000;
const GHL_USERS_VERSION = '2023-02-21';

export const wrap = (source, data, asOf, now) => {
  const time = typeof asOf === 'string' && Number.isFinite(Date.parse(asOf)) ? new Date(asOf).toISOString() : null;
  return { asOf: time, source, stale: time ? now - Date.parse(time) > STALE_MS : null, fetchedAt: new Date(now).toISOString(), ...data };
};

// Turn any upstream failure into a message that is safe to show: no URL, key or body.
// scopeHint: shown only on HTTP 401/403, so the operator knows which GHL private-integration scope to check. It names no value.
export function fail(source, error, scopeHint) {
  if (error instanceof ExposedError) return error;
  if (error instanceof MissingConfiguration) return new ExposedError(source + ' is not configured (' + error.message + ').');
  const http = /^Upstream HTTP (\d+)$/.exec(error?.message || '');
  const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
  const hint = scopeHint && http && (http[1] === '401' || http[1] === '403') ? ' (GHL rejected the token for this call: check the private integration has scope ' + scopeHint + ' and belongs to GHL_LOCATION_ID)' : '';
  return new ExposedError(source + ' is unavailable: ' + (http ? 'HTTP ' + http[1] : timeout ? 'timed out' : 'invalid response') + hint + '.');
}

const text = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const finite = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()) ? (Number.isFinite(Number(value)) ? Number(value) : null) : null);

// ---------------- users ----------------
// includeDeleted (directory import only): keep deactivated GHL users, flagged, and refuse a response that says it holds more users than it returned.
export async function fetchGhlUsers(env, fetchImpl, signal, { includeDeleted = false } = {}) {
  const token = required(env, 'GHL_PIT_TOKEN');
  const location = env.GHL_LOCATION_ID?.trim() || 'QUcu2PEAxPV1sQm1GQCq';
  const data = await readJson('https://services.leadconnectorhq.com/users/?locationId=' + encodeURIComponent(location),
    { headers: { Authorization: 'Bearer ' + token, Version: GHL_USERS_VERSION, Accept: 'application/json' }, signal }, { fetchImpl });
  const rows = Array.isArray(data?.users) ? data.users : Array.isArray(data?.data) ? data.data : null;
  if (!rows) throw new Error('Invalid users');
  const total = [data?.total, data?.count, data?.meta?.total].find(Number.isFinite);
  if (includeDeleted && total > rows.length) throw new Error('Incomplete users');
  return rows.filter(user => user?.id && (includeDeleted || !user.deleted)).map(user => ({
    ...(includeDeleted && { deleted: user.deleted === true }),
    id: String(user.id),
    display: text(user.name) || text([user.firstName, user.lastName].filter(Boolean).join(' ')) || null,
    ghlUserId: String(user.id),
    email: typeof user.email === 'string' && user.email.includes('@') ? user.email.trim().toLowerCase() : null, // internal: never returned by ops_users
    phone: text(user.phone), // internal too: the phone ops_call_start rings
  }));
}

// One GHL user id is the key to a person's account in every A2Z system:
//   Estimating Desk  access list matches on GHL user id (or email)      -> ghlUserId
//   Dispatch board   users and roles match on the GHL user id           -> ghlUserId
//   Email Inbox      mailbox is keyed by the person's email, and the Inbox sign-in carries the GHL user id -> email from GHL
// The email is read live from the GHL users API (cached 5 minutes), not stored in the user directory.
// This maps the identity. It does not prove the person has access in each system; that stays each system's own rule.
const emailCache = new Map();
export async function accountsFor(user, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const id = user?.ghlUserId;
  if (!id) return null;
  const linked = { linked: true, ghlUserId: id };
  let email = { address: null, source: 'ghl-users', lookup: 'not_configured' };
  if (env.GHL_PIT_TOKEN?.trim()) {
    const cacheKey = (env.GHL_LOCATION_ID || '') + '|' + id;
    const hit = emailCache.get(cacheKey);
    if (hit && hit.until > now) email = hit.value;
    else {
      try {
        const found = (await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(8000))).find(row => row.id === id);
        email = { address: found?.email ?? null, source: 'ghl-users', lookup: found ? 'ok' : 'not_found' };
        emailCache.set(cacheKey, { until: now + 300000, value: email });
      } catch (error) {
        const status = /^Upstream HTTP (\d{3})$/.exec(error?.message || '')?.[1];
        console.error('HighLevel user lookup failed: ' + (status ? 'HTTP ' + status : 'no usable answer'));
        email = { address: null, source: 'ghl-users', lookup: status === '401' || status === '403' ? 'denied' : 'unavailable' };
      }
    }
  }
  return { estimating: linked, dispatch: linked, email };
}

export async function opsUsers(env, { fetchImpl = fetch, now = Date.now() } = {}) {
  try {
    const users = (await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(10000))).map(({ email, phone, ...user }) => user); // private: used inside the server only
    return wrap('ghl-users', { users }, new Date(now).toISOString(), now);
  } catch (error) { throw fail('GHL users', error, 'users.readonly'); }
}

// ---------------- dispatch ----------------
// null = the status text is not one we know. Never forced to a stage.
const stageOf = status => {
  const s = String(status || '').trim();
  if (!s || /^(?:scheduled|booked|confirmed|dispatched|pending|assigned)$/i.test(s)) return 0;
  if (/\b(?:not|never|un)[ -]?(?:started|complete|completed|finished|arrived)\b|\bincomplete\b/i.test(s)) return null;
  if (/\b(?:complete|completed|closed|done|finished)\b/i.test(s)) return 3;
  if (/\bon[ -]?site\b|\barrived\b|\bstarted\b|\bin[ -]?progress\b/i.test(s)) return 2;
  if (/\ben[ -]?route\b|\btravel(?:l?ing)?\b/i.test(s)) return 1;
  return null;
};
const timeOf = job => { const t = String(job.reportTime || '').trim(); return /^\d{1,2}:\d{2}/.test(t) ? t : null; };
// City from "123 Main St, Irvine, CA 92618". null when the address has no city part.
const cityOf = address => { const part = String(address || '').split(',')[1]?.trim(); return part && /^[A-Za-z][A-Za-z .'-]{2,40}$/.test(part) ? part : null; };
export function siteOf(job) {
  const src = job.site && typeof job.site === 'object' ? job.site : job;
  const lat = finite(src.lat ?? src.latitude), lng = finite(src.lng ?? src.lon ?? src.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { area: text(src.area) || text(job.area) || text(src.city) || cityOf(job.jobAddress), lat, lng };
}

// today: the Pacific day now. clockedIn (people on the Field App clock at the job right now) only means On site for today's board.
export function mapDispatchJobs(data, date, today = null) {
  const jobs = [], cancelled = [], unmapped = [];
  let undated = 0;
  for (const job of boardJobs(data)) {
    const start = jobDate(job);
    if (!start) { undated++; continue; }
    const end = jobEnd(job) || start;
    if (date < start || date > (end < start ? start : end)) continue;
    if (job.active === false || /cancel/i.test(String(job.status || ''))) { cancelled.push(String(job.jobId)); continue; }
    const status = job.status || job.stage;
    let stage = stageOf(status);
    if (stage !== null && stage < 2 && date === today && finite(job.clockedIn) > 0) stage = 2;
    if (stage === null) { unmapped.push({ id: String(job.jobId), status: text(status) }); continue; }
    const crew = crewOf(job).map(member => text(member?.name || member?.fullName) || null).filter(Boolean);
    jobs.push({ id: String(job.jobId), name: text(jobLabel(job)), time: timeOf(job), crew: crew.length ? crew.join(', ') : null,
      stage, site: siteOf(job) });
  }
  // noSite: jobs with site null (no usable lat/lng in the Dispatch export). unmapped is only jobs whose stage text is unknown.
  return { date, jobs, unmapped, noSite: jobs.filter(job => job.site === null).length, skipped: { undated, cancelled: cancelled.length } };
}

export async function opsDispatchJobs(args, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const date = args.date === undefined ? day(new Date(now).toISOString()) : args.date;
  if (typeof date !== 'string' || day(date) !== date) throw new RangeError('date must be YYYY-MM-DD');
  try {
    const data = await exportFeed(env, 'DISPATCH', ['jobs'], AbortSignal.timeout(12000), fetchImpl);
    return wrap('dispatch-export', mapDispatchJobs(data, date, day(new Date(now).toISOString())), data.serverTime ?? data.generatedAt ?? null, now);
  } catch (error) { throw fail('Dispatch export', error); }
}

// ---------------- estimating ----------------
const BID_PATTERNS = [[0, /takeoff|estimat|new lead|contacted/i], [2, /generat|review|approv/i], [1, /draft|proposal in progress/i], [3, /sent|submitted/i]];
export const bidStage = name => BID_PATTERNS.find(([, pattern]) => pattern.test(String(name || '')))?.[0] ?? null;

export function mapBids(rows, users) {
  const names = users ? new Map(users.map(user => [user.id, user.display])) : null;
  const bids = [], unmapped = [];
  for (const row of rows) {
    if (row.kind === 'change_order') continue; // change orders are not bids (see ops_change_orders)
    const stage = bidStage(row.stage);
    if (stage === null) { unmapped.push({ id: String(row.job_id), stage: text(row.stage) }); continue; }
    const value = finite(row.monetary_value);
    bids.push({ id: String(row.job_id), name: text(row.name), takeoff: null, proposal: null, stage,
      owner: row.assigned_to && names ? names.get(String(row.assigned_to)) ?? null : null, value: value ? value : null });
  }
  return { bids, unmapped };
}

export async function opsEstimatingPipeline(args, env, { fetchImpl = fetch, now = Date.now(), sql, user } = {}) {
  let wanted = args.owner === undefined ? null : text(args.owner);
  if (wanted?.toLowerCase() === 'me') { // the caller's own bids, by their linked GHL user id
    if (!user?.ghlUserId) throw new ExposedError('This sign-in is not linked to a GHL user, so "me" cannot be resolved.');
    wanted = user.ghlUserId;
  }
  if (args.owner !== undefined && !wanted) throw new RangeError('owner must be a name or user id');
  try {
    if (!sql && !coreEnabled(env)) throw new MissingConfiguration('core database');
    const db = sql || await coreSql(env);
    const names = env.OPS_BID_PIPELINES?.split(',').map(name => name.trim()).filter(Boolean);
    const found = new Map();
    let truncated = false;
    for (const pipeline of names?.length ? names : [undefined]) {
      const { jobs, count, limit } = await jobsSearch(db, { status: 'open', limit: 50, ...(pipeline && { pipeline }) });
      for (const job of jobs) found.set(job.job_id, job);
      if (count >= limit) truncated = true;
    }
    // Owners are display names from GHL. If that lookup fails the bids still return with owner null and ownersResolved false.
    let users = null;
    try { users = await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(10000)); } catch { /* reported below */ }
    if (wanted && !users) throw new ExposedError('The owner filter needs the GHL user list, which is unavailable.');
    let { bids, unmapped } = mapBids([...found.values()], users);
    if (wanted) {
      const names = new Set(users.filter(user => user.id === wanted || user.display?.toLowerCase() === wanted.toLowerCase()).map(user => user.display));
      bids = bids.filter(bid => bid.owner && names.has(bid.owner));
    }
    // asOf is the last good GHL sync into the core database; null when the sync report is unavailable.
    const synced = await syncHealth(db).then(report => report.sources.find(row => row.source === 'ghl')?.last_success_at ?? null, () => null);
    return wrap('core-jobs', { stages: BID_STAGES, bids, unmapped, truncated, ownersResolved: Boolean(users) }, synced, now);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw fail('Estimating pipeline', error);
  }
}

// ---------------- change orders ----------------
export function mapChangeOrders(rows, users) {
  const names = users ? new Map(users.map(user => [user.id, user.display])) : null;
  const time = value => { const t = value instanceof Date ? value.getTime() : Date.parse(value); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  return rows.map(row => {
    const amount = finite(row.monetary_value);
    return { id: String(row.job_id), jobId: text(row.parent_job_id), jobName: text(row.parent_name), status: text(row.stage),
      amount: amount ? amount : null, requestedAt: time(row.created_at),
      owner: row.assigned_to && names ? names.get(String(row.assigned_to)) ?? null : null };
  });
}

export async function opsChangeOrders(args, env, { fetchImpl = fetch, now = Date.now(), sql } = {}) {
  const jobId = args.jobId === undefined ? undefined : text(args.jobId);
  if (args.jobId !== undefined && !jobId) throw new RangeError('jobId must be a job ID');
  try {
    if (!sql && !coreEnabled(env)) throw new MissingConfiguration('core database');
    const db = sql || await coreSql(env);
    const { rows, count, limit } = await changeOrdersList(db, { ...(jobId && { jobId }) });
    let users = null;
    try { users = await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(10000)); } catch { /* owners stay null, ownersResolved false */ }
    const synced = await syncHealth(db).then(report => report.sources.find(row => row.source === 'ghl')?.last_success_at ?? null, () => null);
    return wrap('core-jobs', { orders: mapChangeOrders(rows, users), truncated: count >= limit, ownersResolved: Boolean(users) }, synced, now);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw fail('Change orders', error);
  }
}
