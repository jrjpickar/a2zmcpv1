// Emit a bounded stream of fixed metadata. Never accept request URLs, headers,
// identifiers, exception contents, or user text as log fields.
const counts = new Map();
let windowAt = 0;
export function securityEvent(event, status, now = Date.now()) {
  if (!['access_denied', 'worker_denied', 'vm_access_denied', 'development_edit_rejected'].includes(event)) return;
  if (now - windowAt >= 60000) { counts.clear(); windowAt = now; }
  const count = counts.get(event) || 0;
  if (count >= 10) return;
  counts.set(event, count + 1);
  console.warn(JSON.stringify({ event, status: Number.isInteger(status) ? status : undefined, at: new Date(now).toISOString() }));
}
