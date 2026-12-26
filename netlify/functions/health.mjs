import { dataStatus } from './lib/data-seal.mjs';
import { json } from './lib/http.mjs';

export default async (request, { env = process.env } = {}) => {
  if (!['GET', 'HEAD'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, HEAD' });
  const memory = env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim() ? 'supabase' : 'blobs';
  return request.method === 'HEAD' ? new Response(null) : json({ status: 'ok', service: 'a2z-mcp', memory, ...dataStatus(env) });
};
export const config = { path: '/health' };
