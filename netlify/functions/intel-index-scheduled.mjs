import { createIntelWorker } from './intel-worker-background.mjs';
import { claimRun } from './lib/schedules.mjs';

export async function reindexIntel({ env = process.env, openStore, by = 'netlify' } = {}) {
  const repos = (env.INTEL_REPOS || '').split(',').map(repo => repo.trim()).filter(Boolean);
  if (!repos.length || !(await claimRun('intel-index', { env, openStore, by }))) return;
  const worker = createIntelWorker({ env, openStore });
  for (const repo of repos) {
    await worker({ sync: { repo } }).catch(() => console.error('Intel repository sync failed.'));
  }
}

export default async () => {
  if (process.env.INTEL_WORKER_ON !== 'vm') await reindexIntel();
};
export const config = { schedule: '30 3 * * *' };
