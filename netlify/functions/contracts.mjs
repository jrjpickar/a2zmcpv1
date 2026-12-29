// Contract upload portal API (POST /api/contracts). The page is public/contracts.html.
// Signed-in admins only (the same Slack admin-link session as the dashboard settings). The browser never holds the Desk key:
// this function checks the session and the origin, then forwards begin / complete / list / link to the Estimating Desk
// (netlify/functions/contract-docs.js there). The file itself goes from the browser straight to the Desk's B2 bucket with the presigned URL.
import { json } from './lib/http.mjs';
import { readBody } from './lib/jarvis-http.mjs';
import { adminOrigin, adminSessionAuthorized } from './lib/admin-session.mjs';
import { ownerSigningKey, slackSigningKey, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { deskContract, JOB_ID, UPLOAD_ID } from './lib/contract-docs.mjs';
import { ExposedError, MissingConfiguration } from './lib/http.mjs';

const TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const MAX_BYTES = 50 * 1024 ** 2;

export function createContractsHandler({ env = process.env, fetchImpl = fetch, openStore: ownStore } = {}) {
  return async (request, context) => {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    const origin = new URL(request.url).origin;
    if (origin !== adminOrigin(env) || request.headers.get('origin') !== origin) return json({ error: 'Origin rejected.' }, 403);
    const key = env.DASHBOARD_KEY, owner = ownerSigningKey(env), slack = slackSigningKey(env);
    const signedIn = (key?.length >= 24 && adminSessionAuthorized(request, key)) || (owner && adminSessionAuthorized(request, owner)) || (slack && adminSessionAuthorized(request, slack));
    // The signature alone is not enough: a Slack admin who was removed after the link was opened is refused here too.
    if (!signedIn || !(await verifiedDashboardAccess(request, env, ownStore || context?.openStore))?.admin) return json({ error: 'Sign in with an admin link from Slack first.' }, 401);
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: 'Expected JSON.' }, 415);
    let body;
    try { body = await readBody(request, 4096); } catch { return json({ error: 'Invalid request.' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid request.' }, 400);
    if (typeof body.jobId !== 'string' || !JOB_ID.test(body.jobId)) return json({ error: 'Enter the GHL opportunity id of the contract job.' }, 400);
    const send = { jobId: body.jobId };
    if (body.action === 'begin') {
      if (typeof body.fileName !== 'string' || !body.fileName.trim() || body.fileName.length > 200) return json({ error: 'File name is required.' }, 400);
      if (!TYPES.has(body.contentType)) return json({ error: 'Only PDF and Word (.docx) files are accepted.' }, 400);
      if (!Number.isInteger(body.size) || body.size < 1 || body.size > MAX_BYTES) return json({ error: 'Files must be 1 byte to 50 MB.' }, 400);
      Object.assign(send, { fileName: body.fileName, contentType: body.contentType, size: body.size });
    } else if (body.action === 'complete' || body.action === 'link') {
      if (typeof body.uploadId !== 'string' || !UPLOAD_ID.test(body.uploadId)) return json({ error: 'Invalid upload.' }, 400);
      send.uploadId = body.uploadId;
    } else if (body.action !== 'list') return json({ error: 'Unknown action.' }, 400);
    try {
      const result = await deskContract(body.action, send, { id: 'admin-session', display: 'Admin' }, env, fetchImpl);
      // The browser will PUT to or open these. They must be https links.
      for (const field of ['putUrl', 'url']) if (field in result && !/^https:\/\//.test(String(result[field]))) throw new ExposedError('The Estimating Desk returned an unusable link.');
      return json(result);
    } catch (error) {
      if (error instanceof MissingConfiguration) return json({ error: 'Contract storage is not configured.' }, 503);
      return json({ error: error instanceof ExposedError ? error.message : 'Contract storage is unavailable.' }, 502);
    }
  };
}
export default createContractsHandler();
export const config = { path: '/api/contracts' };
