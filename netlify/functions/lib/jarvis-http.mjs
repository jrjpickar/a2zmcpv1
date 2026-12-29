// Request guards shared by the JARVIS endpoints. Reuses the dashboard access check (x-a2z-key with DASHBOARD_KEY,
// or a HighLevel session) and requires admin. POST also needs a same-origin Origin header and a JSON body.
import { opensAdminMenu, personBoundAccess, verifiedDashboardAccess } from './dashboard-auth.mjs';
import { json } from './http.mjs';

export async function guard(request, { env = process.env, openStore, methods = ['POST'], personal = false } = {}) {
  if (!methods.includes(request.method)) return { response: json({ error: 'Method not allowed.' }, 405, { Allow: methods.join(', ') }) };
  const access = await verifiedDashboardAccess(request, env, openStore);
  if (!access) return { response: json({ error: 'Dashboard key required' }, 401) };
  if (!access.admin && !(personal && personBoundAccess(request, access, env))) return { response: json({ error: 'Administrator access required.' }, 403) };
  if (request.method === 'POST') {
    if (request.headers.get('origin') !== new URL(request.url).origin) return { response: json({ error: 'Origin rejected.' }, 403) };
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return { response: json({ error: 'Expected JSON.' }, 415) };
  }
  return { access };
}

// guard() plus the admin menu rule: see opensAdminMenu in dashboard-auth.mjs.
export async function menuGuard(request, options = {}) {
  const checked = await guard(request, options);
  if (checked.response) return checked;
  return await opensAdminMenu(request, checked.access, options.env, options.openStore) ? checked : { response: json({ error: 'Only the owner can open this.' }, 403) };
}

export async function readBody(request, limit) {
  const tooLarge = () => Object.assign(new Error('Request body exceeds the size limit.'), { status: 413 });
  const declared = Number(request.headers.get('content-length'));
  if (declared > limit) throw tooLarge();
  const reader = request.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw tooLarge(); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const body = JSON.parse(text || '{}');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Expected a JSON object.');
  return body;
}
