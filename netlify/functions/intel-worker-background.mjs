// Netlify background function (up to 15 minutes): deep research tasks and GitHub repo indexing queued by /api/intel.
// Only accepts work signed with DASHBOARD_KEY by /api/intel. With INTEL_WORKER_ON=vm the VM worker handles the queue instead.
import { withBackupKeys } from './lib/groq-vault.mjs';
import { acceptsWorker, boundedText, claimDelivery } from './lib/worker-auth.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { createIntel } from './lib/intel/orchestrator.mjs';
import { modelLogger } from './lib/model-log.mjs';
import { compact } from './lib/groq.mjs';
import { report as buildReport } from './lib/report.mjs';
import { audit } from './lib/intel/safety.mjs';

export function createIntelWorker({ env = process.env, fetchImpl = fetch, openStore = () => openJarvisStore(env) } = {}) {
  return async function work(payload) {
    const store = await openStore();
    const logger = modelLogger({ openStore: async () => store });
    const intel = createIntel({ env: { ...env, MODEL_TIMEOUT_MS: env.MODEL_TIMEOUT_MS || '20000' }, fetchImpl: logger.wrap(withBackupKeys(fetchImpl, { env, openStore })), store,
      readLive: async filters => compact(await buildReport(filters || { preset: '30d' }, env)) });
    try {
      if (payload.taskId) return await intel.processQueued(payload.taskId);
      if (payload.queued) return await intel.processQueued();
      if (payload.sync) {
        const report = await intel.knowledge.syncRepo({ ...payload.sync, deadlineMs: 12 * 60000 });
        await audit(store, { actor: 'intel-worker', action: 'knowledge.sync', target: report.repo, result: 'indexed ' + report.indexed + ', unchanged ' + report.unchanged + ', pruned ' + report.pruned + ', failed ' + report.failed.length });
        return report;
      }
      return null;
    } finally { await logger.flush(2000); }
  };
}

export default async request => {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  let body;
  try { body = await boundedText(request, 16384); } catch { return new Response(null, { status: 413 }); }
  const signature = request.headers.get('x-a2z-intel-worker');
  if (!acceptsWorker(process.env.DASHBOARD_KEY, 'intel', body, signature)) return new Response(null, { status: 401 });
  try {
    const store = await openJarvisStore();
    if (await claimDelivery(store, 'intel', signature)) await createIntelWorker({ openStore: async () => store })(JSON.parse(body));
  }
  catch (error) { console.error(JSON.stringify({ event: 'intel_worker_failed', name: error.name })); }
  return new Response('', { status: 202 });
};
export const config = {};
