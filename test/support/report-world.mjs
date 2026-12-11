// Stub sources for report cache tests and scripts/report-latency-sim.mjs. No network. Cold delays follow the
// timings seen on the VM (ms): ghl 8144, deploy checks 5345, dispatch 2546, others 1000 to 1600.
export const cold = { ghl: 8144, netlify: 5345, dispatch: 2546, ledger: 1600, estimating: 1000, twilio: 1200 };

export function makeWorld(tag, extra = {}, delays = cold) {
  const env = {
    TAG: tag,
    ESTIMATING_URL: 'https://estimating.test', ESTIMATING_EXPORT_KEY: 'estimating-test-key',
    DISPATCH_URL: 'https://dispatch.test', DISPATCH_EXPORT_KEY: 'dispatch-example-key',
    LEDGER_URL: 'https://ledger.test', LEDGER_EXPORT_KEY: 'ledger-test-key', MONTHLY_CASH_BURN_USD: '3000',
    GHL_PIT_TOKEN: 'ghl-test-' + tag, TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'twilio-example-token',
    ESTIMATING_NETLIFY_SITE_ID: 'demo-est', DISPATCH_NETLIFY_SITE_ID: 'demo-dis', LEDGER_NETLIFY_SITE_ID: 'demo-led', NETLIFY_ACCESS_TOKEN: 'netlify-example-token',
    ...extra,
  };
  const calls = { estimating: 0, dispatch: 0, ledger: 0, ghl: 0, twilio: 0, netlify: 0 };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const stamp = new Date().toISOString();
  async function fetchStub(raw) {
    const url = new URL(raw);
    const host = url.hostname;
    if (host === 'estimating.test') { calls.estimating++; await wait(delays.estimating); return Response.json({ version: 1, mainPipelineId: 'p', pipelines: [{ id: 'p', stages: [] }], opportunities: [] }); }
    if (host === 'dispatch.test') { calls.dispatch++; await wait(delays.dispatch); return Response.json({ version: 1, jobs: [], bookings: [] }); }
    if (host === 'ledger.test') { calls.ledger++; await wait(delays.ledger); return Response.json({ version: 1, bills: [], cashBalance: { status: 'ok', balance: 9000, currency: 'USD', asOf: stamp } }); }
    if (host === 'services.leadconnectorhq.com') {
      if (url.pathname === '/opportunities/pipelines') return Response.json({ pipelines: [{ id: 'main', name: 'Demolition' }] });
      calls.ghl++; await wait(delays.ghl);
      return Response.json({ opportunities: [{ id: '1', pipelineId: 'main', status: 'won', lastStatusChangeAt: stamp.slice(0, 10), monetaryValue: 1500 }], meta: { total: 1 } });
    }
    if (host === 'api.twilio.com') { calls.twilio++; await wait(delays.twilio); return Response.json({ balance: '10', currency: 'USD' }); }
    if (host === 'api.netlify.com') {
      if (url.pathname.endsWith('/deploys')) calls.netlify++;
      await wait(delays.netlify);
      return Response.json(url.pathname.endsWith('/deploys') ? [{ context: 'production', state: 'ready' }] : { id: 'demo', published_deploy: { state: 'ready' } });
    }
    throw new Error('Unexpected host');
  }
  return { env, calls, fetchStub };
}
