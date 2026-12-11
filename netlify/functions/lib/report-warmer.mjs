import { refreshReport } from './report.mjs';

const pacificClock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function msToPacificMidnight(now) {
  const part = type => Number(pacificClock.formatToParts(now).find(p => p.type === type).value);
  return 86_400_000 - ((part('hour') * 60 + part('minute')) * 60 + part('second')) * 1000 - (now.getTime() % 1000);
}

// Keeps the report cache warm on the long-running server so a voice turn never waits on a cold read. One read at
// boot, then every REPORT_WARM_MS (default 60000; 0 turns it off). An extra wake-up just after Pacific midnight
// loads the new day's data, which the cache will not serve from the day before. Errors are counted, never thrown.
export function startReportWarmer(env = process.env, { refresh = refreshReport, clock = () => new Date() } = {}) {
  const set = Number(env.REPORT_WARM_MS);
  const interval = env.REPORT_WARM_MS !== undefined && env.REPORT_WARM_MS !== '' && Number.isFinite(set) && set >= 0 ? set : 60_000;
  const stats = { runs: 0, errors: 0 };
  if (!interval || env.DATA_MODE === 'sample') return Object.assign(() => {}, { stats });
  let timer = null, stopped = false;
  const tick = async () => {
    timer = null;
    stats.runs++;
    try { await refresh(env, clock()); } catch { stats.errors++; console.warn('Report warm read failed (' + stats.errors + ' so far).'); }
    if (stopped) return;
    const now = clock();
    timer = setTimeout(tick, Math.max(1000, Math.min(interval, msToPacificMidnight(now) + 1500)));
    timer.unref();
  };
  void tick();
  const stop = () => { stopped = true; if (timer) clearTimeout(timer); };
  stop.stats = stats;
  return stop;
}
