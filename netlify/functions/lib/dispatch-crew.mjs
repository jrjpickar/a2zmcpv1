import { ExposedError, MissingConfiguration } from './http.mjs';
import { createHash } from 'node:crypto';
import { looksLikeSecret } from './jose-execution/secretguard.mjs';

export const crewReady = env => Boolean(env.DISPATCH_URL?.trim() && env.DISPATCH_WRITE_TOKEN?.trim());
const hash = s => createHash('sha256').update(s).digest('hex');
function id(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) throw new RangeError(label + ' is invalid');
  return value;
}
function clean(args, confirm = false) {
  const jobId = id(args.jobId, 'jobId');
  if (!['add', 'remove'].includes(args.action)) throw new RangeError('action must be add or remove');
  if (!Number.isInteger(args.version) || args.version < 0) throw new RangeError('version must be a nonnegative integer from dispatch_roster');
  if (!Array.isArray(args.workerIds) || !args.workerIds.length || args.workerIds.length > 100) throw new RangeError('workerIds must contain 1 to 100 IDs');
  const workerIds = args.workerIds.map(w => id(w, 'workerId'));
  if (new Set(workerIds).size !== workerIds.length) throw new RangeError('workerIds must be unique');
  const mode = args.text?.mode || 'default';
  if (!['default', 'now', 'custom', 'none'].includes(mode)) throw new RangeError('Invalid text mode');
  if (mode === 'custom' && (typeof args.text?.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?-0[78]:00$/.test(args.text.at))) throw new RangeError('Custom text needs a Pacific ISO date and quarter hour');
  for (const k of ['confirmConflict', 'confirmOverage']) if (args[k] !== undefined && typeof args[k] !== 'boolean') throw new RangeError(k + ' must be boolean');
  const base = { jobId, action: args.action, version: args.version, workerIds, text: { mode, ...(mode === 'custom' && { at: args.text.at }) },
    confirmConflict: args.confirmConflict === true, confirmOverage: args.confirmOverage === true };
  if (confirm && (typeof args.confirmToken !== 'string' || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(args.confirmToken))) throw new RangeError('Run dispatch_crew_preview first');
  return base;
}
async function board(env, path, body, fetchImpl) {
  if (!crewReady(env)) throw new MissingConfiguration('DISPATCH_URL and DISPATCH_WRITE_TOKEN are required');
  let url;
  try {
    const base = new URL(env.DISPATCH_URL.trim());
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error();
    url = new URL(path, base);
  } catch { throw new MissingConfiguration('DISPATCH_URL must be an https origin'); }
  let response, data;
  try {
    response = await fetchImpl(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { authorization: 'Bearer ' + env.DISPATCH_WRITE_TOKEN.trim(), ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }) });
    data = await response.json();
  } catch { throw new ExposedError(body?.op === 'confirm' ? 'The board did not answer. The save is unverified. Check the board before taking further action.' : 'The Dispatch board did not answer.'); }
  if (!response.ok) {
    const error = new ExposedError(response.status === 409 ? 'Dispatch changed (409). Refresh and review the crew again.'
      : response.status === 404 ? 'Dispatch job was not found (404).'
      : 'The Dispatch board refused this (' + response.status + '). Check the board before taking further action.');
    error.status = response.status;
    throw error;
  }
  return data;
}
const safeString = s => typeof s === 'string' ? (looksLikeSecret(s) ? '[redacted]' :
  s.replace(/\+?\d[\d () .-]{8,}\d/g, m => m.replace(/\D/g, '').length >= 10 ? '[redacted]' : m)).slice(0, 200) : null;
export async function dispatchRoster(args, env, { fetchImpl = fetch } = {}) {
  const jobId = id(args.jobId, 'jobId');
  if (typeof args.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) throw new RangeError('date must be YYYY-MM-DD');
  const data = await board(env, '/api/ops/dispatch/roster?' + new URLSearchParams({ jobId, date: args.date }), null, fetchImpl);
  if (!Array.isArray(data?.workers) || !Array.isArray(data.assigned)) throw new ExposedError('Invalid Dispatch roster.');
  return { asOf: safeString(data.asOf), stale: data.stale === true, version: Number.isInteger(data.version) ? data.version : null,
    assignedCount: Number.isInteger(data.assignedCount) ? data.assignedCount : data.assigned.length,
    crewSize: Number.isInteger(data.crewSize) ? data.crewSize : null, assigned: data.assigned.filter(v => typeof v === 'string' && !looksLikeSecret(v) && /^[A-Za-z0-9_-]{1,160}$/.test(v)),
    workers: data.workers.filter(w => typeof w?.id === 'string' && !looksLikeSecret(w.id) && /^[A-Za-z0-9_-]{1,160}$/.test(w.id)).map(w => ({
      id: w.id, name: safeString(w.name), tags: Array.isArray(w.tags) ? w.tags.map(safeString).filter(Boolean) : [], hasPhone: w.hasPhone === true,
      status: ['free', 'assigned_here', 'booked', 'unknown'].includes(w.status) ? w.status : 'unknown',
      conflicts: Array.isArray(w.conflicts) ? w.conflicts.map(c => ({ jobId: safeString(c.jobId), jobName: safeString(c.jobName), start: safeString(c.start), end: safeString(c.end) })) : []
    })) };
}
export async function dispatchCrewPreview(args, env, { fetchImpl = fetch, user } = {}) {
  const base = clean(args);
  const data = await board(env, '/api/ops/dispatch/crew', { op: 'preview', ...base }, fetchImpl);
  if (!/^[a-f0-9]{64}$/.test(data?.confirmToken || '')) throw new ExposedError('Invalid Dispatch preview.');
  return { ok: true, written: false, jobId: base.jobId, version: base.version, warnings: Array.isArray(data.warnings) ? data.warnings.filter(w => ['double_booked','over_crew_size','no_phone','schedule_missing'].includes(w.code)).map(w => ({ code: w.code, message: safeString(w.message) })) : [],
    text: { mode: base.text.mode, ...(base.text.at && { at: base.text.at }), recipients: Array.isArray(data.text?.recipients) ? data.text.recipients.map(safeString).filter(Boolean) : [], timing: safeString(data.text?.timing) },
    confirmToken: hash(JSON.stringify([user?.id || '', base, data.confirmToken])) + '.' + data.confirmToken,
    sendReady: String(env.MCP_SEND || '').trim().toLowerCase() === 'on' && crewReady(env) };
}
export async function dispatchCrewConfirm(args, env, { fetchImpl = fetch, user } = {}) {
  if (String(env.MCP_SEND || '').trim().toLowerCase() !== 'on' || !user?.id) throw new ExposedError('Crew writes require MCP_SEND=on and a named user.');
  const base = clean(args, true), [binding, token, extra] = args.confirmToken.split('.');
  if (extra || !token || binding !== hash(JSON.stringify([user.id, base, token]))) throw new RangeError('Confirmation does not match. Run dispatch_crew_preview again.');
  const data = await board(env, '/api/ops/dispatch/crew', { op: 'confirm', ...base, confirmToken: token }, fetchImpl);
  return { ok: data?.ok === true, written: data?.written === true, jobId: base.jobId, version: Number.isInteger(data?.version) ? data.version : null, replayed: data?.replayed === true };
}
