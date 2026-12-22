// Book an hourly LABOR job on the Dispatch board from the MCP. Two steps, like the Desk writes:
//   dispatch_book_preview  reads only. Checks the same rules the board's Book Job sheet and server enforce, returns what would be booked,
//                          the warnings the board will ask to confirm, and a confirmToken that binds the details.
//   dispatch_book_confirm  writes. Off unless MCP_SEND=on. Needs the same details plus the confirmToken. Posts to the board's own
//                          POST /api/job-action, so its guard rails (duplicate address check, value and date confirms, one creation per requestId) still run.
// Contract (Demo) jobs are NOT booked here: the board refuses them and they come from the Desk and GHL (won stage). Use contract_job_status for those.
// requestId is derived from the signed-in person and the details, so a retry of the same booking is a no-op on the board (same fingerprint).
// The audit line holds a short hash only. Name, phone and address never reach it or the audit line, and the result masks them.
// Note: confirmToken only BINDS the confirm to the previewed details. It is not a secret and not an approval: the gates are the scope, MCP_SEND=on,
// the board's own checks, and whoever (Donut, a person) chooses to call confirm. Board error text (e.g. a duplicate-address message) may name the existing job to the caller.
import { createHash } from 'node:crypto';
import { ExposedError, MissingConfiguration } from './http.mjs';

export const PAYMENT_TERMS = ['net-1', 'net-7', 'net-30', 'net-45', 'net-60'];
const FIELDS = ['firstName', 'lastName', 'clientPhone', 'jobAddress', 'reportDate', 'reportTime', 'reportEndDate', 'reportEndTime',
  'paymentTerms', 'crewSize', 'monetaryValue', 'scopeOfWork', 'assignedUserId', 'toolsRequired', 'nightWork'];
const CONFIRMS = ['confirmValue', 'confirmDate', 'confirmDuplicate'];
const sha = value => createHash('sha256').update(value).digest('hex');
const pacificYmd = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);

export const bookingReady = env => Boolean(env.DISPATCH_URL?.trim() && env.DISPATCH_WRITE_TOKEN?.trim());

export const text = (value, name, max) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new RangeError(name + ' must be 1 to ' + max + ' characters');
  return value.trim();
};
export function phone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
  if (ten.length !== 10) throw new RangeError('clientPhone must be a 10 digit US number');
  return '+1' + ten;
}
export const ymd = (value, name) => {
  const real = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
  if (!real) throw new RangeError(name + ' must be a real date, YYYY-MM-DD');
  return value;
};
export const hm = (value, name) => {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new RangeError(name + ' must be HH:MM (24 hour, Pacific)');
  return value;
};

// Same checks as the board's checkLaborFields and Book Job sheet. Throws RangeError with a plain message.
export function cleanBooking(args, user, { allowConfirms = false } = {}) {
  const known = [...FIELDS, ...(allowConfirms ? [...CONFIRMS, 'confirmToken'] : [])];
  for (const key of Object.keys(args)) if (!known.includes(key)) throw new RangeError('Unknown argument: ' + key);
  const crew = args.crewSize;
  if (!Number.isInteger(crew) || crew < 1 || crew > 30) throw new RangeError('crewSize must be a whole number from 1 to 30');
  if (!PAYMENT_TERMS.includes(args.paymentTerms)) throw new RangeError('paymentTerms must be one of ' + PAYMENT_TERMS.join(', '));
  const value = args.monetaryValue;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RangeError('monetaryValue is required: the job value in dollars, 0 or more (the board will not book without one)');
  const reportDate = ymd(args.reportDate, 'reportDate'), reportTime = hm(args.reportTime, 'reportTime');
  const reportEndDate = args.reportEndDate === undefined ? reportDate : ymd(args.reportEndDate, 'reportEndDate');
  const reportEndTime = hm(args.reportEndTime, 'reportEndTime');
  if (reportEndDate + 'T' + reportEndTime <= reportDate + 'T' + reportTime) throw new RangeError('The end must be after the start');
  if (args.assignedUserId !== undefined && (typeof args.assignedUserId !== 'string' || !/^[\w-]{1,100}$/.test(args.assignedUserId.trim()))) throw new RangeError('assignedUserId must be a GHL user id (letters, digits, - or _)');
  if (args.nightWork !== undefined && typeof args.nightWork !== 'boolean') throw new RangeError('nightWork must be true or false');
  const tools = args.toolsRequired ?? [];
  if (!Array.isArray(tools) || tools.length > 60) throw new RangeError('toolsRequired must be a list of up to 60');
  const assignedUserId = args.assignedUserId?.trim() || user?.ghlUserId || '';
  if (!assignedUserId) throw new RangeError('assignedUserId is required (a GHL user id from ops_users) when the signed-in person has no linked GHL user');
  return {
    firstName: text(args.firstName, 'firstName', 80), lastName: text(args.lastName, 'lastName', 80), clientPhone: phone(args.clientPhone),
    jobAddress: text(args.jobAddress, 'jobAddress', 200), reportDate, reportTime, reportEndDate, reportEndTime,
    paymentTerms: args.paymentTerms, crewSize: crew, monetaryValue: value ?? null,
    scopeOfWork: args.scopeOfWork === undefined ? '' : text(args.scopeOfWork, 'scopeOfWork', 2000), assignedUserId,
    toolsRequired: tools.map(tool => text(tool, 'toolsRequired', 80)), nightWork: args.nightWork === true,
  };
}

// Past dates and dates more than 120 days out (usually a year typo).
export function dateWarning(date, now, label) {
  if (date < pacificYmd(now)) return label + ' ' + date + ' is in the past.';
  if (date > pacificYmd(now + 120 * 864e5)) return label + ' ' + date + ' is more than 4 months out. Check the year.';
  return null;
}

// Warnings the board will stop on (HTTP 428) unless confirmed. Duplicate address needs the board's own data, so it shows up at confirm time.
export function warningsFor(booking, now) {
  const out = [];
  const value = booking.monetaryValue;
  if (value === 0 || value >= 10000) out.push({ confirm: 'confirmValue', message: 'Job value is ' + value + '. Confirm it is right.' });
  const date = dateWarning(booking.reportDate, now, 'Report date');
  if (date) out.push({ confirm: 'confirmDate', message: date });
  return out;
}

const tokenFor = (booking, user) => sha('dispatch-book\u0000' + (user?.id ?? '') + '\u0000' + JSON.stringify(FIELDS.map(key => booking[key] ?? null))).slice(0, 40);

export function dispatchBookPreview(args, env, { user, now = Date.now() } = {}) {
  const booking = cleanBooking(args, user);
  const warnings = warningsFor(booking, now);
  return {
    ok: true, written: false, kind: 'labor',
    booking: { ...booking, clientPhone: '***-***-' + booking.clientPhone.slice(-4) },
    warnings, confirmToken: tokenFor(booking, user),
    sendReady: String(env.MCP_SEND ?? '').trim().toLowerCase() === 'on' && bookingReady(env),
    next: 'Review, then call dispatch_book_confirm with the same details and this confirmToken. Add the confirm flags named in warnings. The board also checks for a duplicate job at the same address and date.',
  };
}

export async function dispatchBookConfirm(args, env, { user, fetchImpl = fetch, now = Date.now(), note } = {}) {
  if (String(env.MCP_SEND ?? '').trim().toLowerCase() !== 'on') throw new ExposedError('Booking is off. Set MCP_SEND=on to enable it.');
  if (!bookingReady(env)) throw new MissingConfiguration('DISPATCH_URL and DISPATCH_WRITE_TOKEN are required');
  if (!user?.id) throw new ExposedError('Booking needs a named user.');
  const booking = cleanBooking(args, user, { allowConfirms: true });
  const token = tokenFor(booking, user);
  if (args.confirmToken !== token) throw new RangeError('confirmToken does not match these details. Run dispatch_book_preview again.');
  const confirms = {};
  for (const key of CONFIRMS) if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new RangeError(key + ' must be true or false');
  for (const warning of warningsFor(booking, now)) if (args[warning.confirm] !== true) throw new RangeError('Not confirmed: ' + warning.message + ' Set ' + warning.confirm + ' to true.');
  if (args.confirmValue === true) confirms.confirmedOpportunityValue = booking.monetaryValue;
  if (args.confirmDate === true) confirms.confirmedReportDate = booking.reportDate;
  if (args.confirmDuplicate === true) confirms.confirmedDuplicate = true;
  note?.({ hash: sha(token).slice(0, 8) });
  let url;
  try {
    const base = new URL(env.DISPATCH_URL.trim());
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error();
    url = new URL('/api/job-action', base);
  } catch { throw new MissingConfiguration('DISPATCH_URL must be an https origin'); }
  const payload = {
    action: 'create', requestId: 'mcp-' + token, jobType: 'hourly', ...booking,
    clientName: booking.firstName + ' ' + booking.lastName, assignedUserName: user.display || '', bookedBy: user.display || user.id,
    ...confirms,
  };
  let response, data;
  try {
    response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.DISPATCH_WRITE_TOKEN.trim() },
      body: JSON.stringify(payload),
    });
    data = await response.json().catch(() => null);
  } catch {
    // The request may have reached the board. Retrying with the same details reuses the same requestId, so it cannot book twice.
    throw new ExposedError('The Dispatch board did not answer. The booking may or may not exist. Retry with the same details and confirmToken: it cannot book twice.');
  }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error.replace(/[\r\n]+/g, ' ').slice(0, 220) : 'HTTP ' + response.status;
    if (response.status === 428) throw new ExposedError('The board needs a confirmation: ' + message + (/already booked/i.test(message) ? ' Set confirmDuplicate to true to book it anyway.' : ''));
    throw new ExposedError('The Dispatch board refused the booking (' + response.status + '): ' + message);
  }
  const jobId = typeof data?.opportunityId === 'string' ? data.opportunityId : typeof data?.jobId === 'string' ? data.jobId : null;
  return {
    ok: true, written: true, kind: 'labor', jobId, duplicate: data?.duplicate === true || data?.replayed === true,
    ownerAssignment: typeof data?.ownerAssignment?.status === 'string' ? data.ownerAssignment.status : null,
    next: ['Lock the report times on the Dispatch board (Save Times).', 'Add crew on the board.'],
  };
}
