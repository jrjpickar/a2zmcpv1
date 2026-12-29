import { readOnly } from './core-store.mjs';
import { day } from './metrics.mjs';

const shiftDay = (date, amount) => new Date(Date.parse(date + 'T00:00:00Z') + amount * 86400000).toISOString().slice(0, 10);

// A read-only review queue. The Desk remains responsible for bid decisions.
export async function bidTriage(sql, args = {}, now = new Date()) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new RangeError('Arguments must be an object.');
  for (const key of Object.keys(args)) if (!['days', 'lookback', 'limit'].includes(key)) throw new RangeError('Unknown argument: ' + key);
  const integer = (key, fallback, min, max) => {
    const value = args[key] ?? fallback;
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(key + ' is out of range.');
    return value;
  };
  const days = integer('days', 7, 1, 30), lookback = integer('lookback', 0, 0, 14), limit = integer('limit', 20, 1, 50);
  const today = day(now), from = shiftDay(today, -lookback), to = shiftDay(today, days - 1);
  const rows = await readOnly(sql, tx => tx`
    select bid_id, source, job_id, project_name, company_name, contact_email, address, due_at, received_at, status, plan_url
      from core_api.bids
     where status in ('new', 'reviewing')
       and (due_at at time zone 'America/Los_Angeles')::date between ${from}::date and ${to}::date
     order by due_at asc, bid_id asc
     limit ${limit + 1}`);
  const bids = rows.slice(0, limit).map(row => {
    const dueDay = day(row.due_at);
    const missing = [['project_name', 'project name'], ['company_name', 'GC company'], ['contact_email', 'contact email'],
      ['address', 'site address'], ['plan_url', 'plan link']].filter(([key]) => !String(row[key] || '').trim()).map(([, label]) => label);
    return { ...row, dueDay, urgency: dueDay < today ? 'overdue' : dueDay === today ? 'today' : 'upcoming', missing };
  });
  return { source: 'core_api.bids', timezone: 'America/Los_Angeles', asOf: now.toISOString(), from, to,
    statusFilter: ['new', 'reviewing'], truncated: rows.length > limit, bids,
    note: 'Review missing fields and plans in the Desk. This queue excludes bids without a due date and makes no bid decision.' };
}
