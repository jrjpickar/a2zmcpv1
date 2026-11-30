import { rollupMetrics } from './lib/metric-history.mjs';
import { claimRun, netlifyShouldSkip } from './lib/schedules.mjs';

export async function runMetricRollup({ env = process.env, openStore, by = 'netlify', now = Date.now() } = {}) {
  if (env.DATA_MODE === 'sample' || env.METRIC_HISTORY === 'off') return;
  if (await claimRun('metric-rollup', { env, openStore, by, now })) await rollupMetrics({ env, openStore, now });
}

export default async () => {
  if (!netlifyShouldSkip('metric-rollup')) await runMetricRollup();
};
export const config = { schedule: '15 3 * * *' };
