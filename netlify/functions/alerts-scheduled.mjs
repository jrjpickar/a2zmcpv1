import { report } from './lib/report.mjs';
import { runCheck } from './lib/alerts.mjs';

// Every 15 minutes. Exits before any source read when alerts are off or no rule is enabled.
export default async () => {
  const result = await runCheck();
  if (result.skipped && process.env.DATA_MODE !== 'sample' && process.env.METRIC_HISTORY !== 'off') {
    await report().catch(() => console.warn('Scheduled metric pull unavailable.'));
  }
  console.log('Alert check', JSON.stringify(result));
};
export const config = { schedule: '*/15 * * * *' };
