// Contract documents for won CONTRACT jobs. Storage, signing and the audit trail live in the Estimating Desk
// (netlify/functions/contract-docs.js, same B2 presigned URLs and Blobs as the Desk's plans). The MCP only
//   - proxies the Desk's four actions for the portal page (begin, complete, list, link), after its own sign-in check, and
//   - gives read tools: contract_documents, contract_document_link, contract_job_status.
// Nothing is attached to GHL or the Desk job record. A Desk failure is an error, never an empty list.
//
// Desk action shapes (POST ESTIMATING_URL/.netlify/functions/contract-docs, header x-jarvis-action-key, body.actor {id, display}):
//   begin    { jobId, fileName, size, contentType }  -> { uploadId, putUrl, headers, expiresAt }
//   complete { jobId, uploadId }                      -> { contract: Doc }
//   list     { jobId }                                -> { contracts: [Doc] }
//   link     { jobId, uploadId }                      -> { url, expiresAt, contract: Doc }
//   Doc = { id, jobId, fileName, size, contentType, uploadedAt, uploadedBy: { id, display }, source }
import { ExposedError, MissingConfiguration } from './http.mjs';
import { exportFeed } from './sources.mjs';
import { boardJobs } from './metrics.mjs';
import { fail, wrap } from './ops-read.mjs';

export const JOB_ID = /^[A-Za-z0-9]{10,40}$/;
export const UPLOAD_ID = /^[a-f0-9-]{36}$/;
export const contractsReady = env => Boolean(env.ESTIMATING_URL?.trim() && env.ESTIMATING_ACTION_KEY?.trim());
const ACTIONS = new Set(['begin', 'complete', 'list', 'link']);

export async function deskContract(action, body, actor, env, fetchImpl = fetch) {
  if (!ACTIONS.has(action)) throw new RangeError('Unknown contract action');
  let url;
  try {
    const base = new URL(env.ESTIMATING_URL);
    if (base.protocol !== 'https:' || base.username || base.password || !env.ESTIMATING_ACTION_KEY?.trim()) throw new Error();
    url = new URL('/.netlify/functions/contract-docs', base);
  } catch { throw new MissingConfiguration('ESTIMATING_URL and ESTIMATING_ACTION_KEY are required'); }
  let response, data;
  try {
    response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'x-jarvis-action-key': env.ESTIMATING_ACTION_KEY.trim() },
      body: JSON.stringify({ ...body, action, actor: { id: String(actor?.id ?? ''), display: String(actor?.display ?? actor?.id ?? '') } }),
    });
    data = await response.json().catch(() => null);
  } catch { throw new ExposedError('The Estimating Desk did not answer the contract request.'); }
  if (!response.ok || !data || typeof data !== 'object' || Array.isArray(data)) {
    // The Desk replies { detail }, other services { error }. Show whichever is a string.
    const message = [data?.error, data?.detail].find(value => typeof value === 'string');
    const detail = message ? ': ' + message.replace(/[\r\n]+/g, ' ').slice(0, 160) : '';
    throw new ExposedError('The Estimating Desk refused the contract request (' + response.status + ')' + detail);
  }
  return data;
}

const clean = (job, upload) => {
  if (typeof job !== 'string' || !JOB_ID.test(job)) throw new RangeError('jobId must be a GHL opportunity id');
  if (upload !== undefined && (typeof upload !== 'string' || !UPLOAD_ID.test(upload))) throw new RangeError('uploadId is not valid');
};
const doc = row => ({ id: row?.id ?? null, fileName: row?.fileName ?? null, size: Number.isFinite(row?.size) ? row.size : null, contentType: row?.contentType ?? null,
  uploadedAt: row?.uploadedAt ?? null, uploadedBy: row?.uploadedBy?.display ?? null });

export async function contractDocuments(args, env, { user, fetchImpl, now = Date.now() } = {}) {
  clean(args.jobId);
  const data = await deskContract('list', { jobId: args.jobId }, user, env, fetchImpl);
  if (!Array.isArray(data.contracts)) throw new ExposedError('The Estimating Desk returned an invalid contract list.');
  return wrap('desk-contract-docs', { jobId: args.jobId, documents: data.contracts.map(doc) }, new Date(now).toISOString(), now);
}

export async function contractDocumentLink(args, env, { user, fetchImpl, now = Date.now() } = {}) {
  clean(args.jobId, args.uploadId);
  const data = await deskContract('link', { jobId: args.jobId, uploadId: args.uploadId }, user, env, fetchImpl);
  if (typeof data.url !== 'string' || !/^https:\/\//.test(data.url)) throw new ExposedError('The Estimating Desk returned no download link.');
  return wrap('desk-contract-docs', { jobId: args.jobId, document: doc(data.contract), url: data.url, expiresAt: data.expiresAt ?? null,
    note: 'Short-lived link. Do not store or forward it.' }, new Date(now).toISOString(), now);
}

// The order on the Dispatch board for a contract job: it arrives (GHL/Make) -> project configured -> first times locked -> project schedule saved.
// The contract file is tracked beside it. null = not known (older board, or the Desk list failed), never false.
export const CONTRACT_STEPS = [['onBoard', 'Job is on the Dispatch board'], ['configured', 'Project details saved'], ['timesLocked', 'First report times locked'],
  ['scheduleSaved', 'Project Schedule saved (after times are locked)'], ['contractUploaded', 'Contract uploaded']];
const iso = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

export function mapContractStatus(data, jobId, docsCount) {
  const row = boardJobs(data).find(job => String(job?.jobId ?? job?.id ?? '') === jobId) || null;
  const isContract = row ? (row.jobType === 'contract' || ['demo', 'contract'].includes(row.sourceType)) : null;
  const at = key => (row ? iso(row[key]) : null);
  const known = key => Boolean(row) && key in row;
  const state = {
    onBoard: Boolean(row),
    configured: known('projectConfiguredAt') ? at('projectConfiguredAt') !== null : null,
    timesLocked: known('timesFirstLockedAt') ? at('timesFirstLockedAt') !== null : null,
    scheduleSaved: known('scheduleSavedAt') ? at('scheduleSavedAt') !== null : null,
    contractUploaded: docsCount === null ? null : docsCount > 0,
  };
  const steps = CONTRACT_STEPS.map(([key, label]) => ({ key, label, done: state[key] }));
  const next = steps.find(step => step.done !== true);
  return { jobId, onBoard: Boolean(row), isContract, steps, next: next ? { key: next.key, label: next.label, unknown: next.done === null } : null,
    times: { projectConfiguredAt: at('projectConfiguredAt'), timesFirstLockedAt: at('timesFirstLockedAt'), scheduleSavedAt: at('scheduleSavedAt') } };
}

export async function contractJobStatus(args, env, { user, fetchImpl = fetch, now = Date.now() } = {}) {
  clean(args.jobId);
  let data;
  try { data = await exportFeed(env, 'DISPATCH', ['jobs'], AbortSignal.timeout(12000), fetchImpl); }
  catch (error) { throw fail('Dispatch export', error); }
  let count = null, documentsError = null;
  if (contractsReady(env)) {
    try { count = (await deskContract('list', { jobId: args.jobId }, user, env, fetchImpl)).contracts?.length ?? null; }
    catch (error) { documentsError = error instanceof ExposedError ? error.message : 'Contract list unavailable'; }
  } else documentsError = 'Contract storage is not configured';
  return wrap('dispatch-export', { ...mapContractStatus(data, args.jobId, count), documentCount: count, documentsError }, data.serverTime ?? data.generatedAt ?? null, now);
}
