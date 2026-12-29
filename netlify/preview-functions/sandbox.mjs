import { fixtureFetch } from '../../sandbox/fake-groq.mjs';
import alerts from '../functions/alerts.mjs';
import ask from '../functions/ask.mjs';
import behavior from '../functions/behavior.mjs';
import people from '../functions/people.mjs';
import diagnostics from '../functions/diagnostics.mjs';
import { createIntelHandler } from '../functions/intel.mjs';
import { createJarvisHandler } from '../functions/jarvis.mjs';
import jarvisDiagnostics from '../functions/jarvis-diagnostics.mjs';
import { createExecuteHandler } from '../functions/jarvis-execute.mjs';
import { createInstructionsHandler } from '../functions/jarvis-instructions.mjs';
import { createJarvisMemoryHandler } from '../functions/jarvis-memory.mjs';
import jose from '../functions/jose-runtime.mjs';
import joseReview from '../functions/jose-review.mjs';
import mail from '../functions/mail.mjs';
import mailFilters from '../functions/mail-filters.mjs';
import mailSummary from '../functions/mail-summary.mjs';
import metrics from '../functions/metrics.mjs';
import voice from '../functions/voice.mjs';
import { authorized, json } from '../functions/lib/http.mjs';
import { memoryAdapter } from '../functions/lib/jarvis-memory.mjs';
import { compact } from '../functions/lib/groq.mjs';
import { mailSample } from '../functions/lib/mail.mjs';
import { report } from '../functions/lib/report.mjs';
import { memoryStore as voiceMemory } from '../functions/lib/voice/state.mjs';

export const fixtureKey = 'a2z-local-sandbox-key';

export function createPreviewHandler(key = fixtureKey) {
  const env = Object.freeze({
    DATA_MODE: 'sample', DASHBOARD_KEY: key, GROQ_API_KEY: 'gsk_fake_fixture',
    INTEL_WEB: 'off', INTEL_EMBEDDINGS: 'off', MCP_KEY: 'a2z-preview-fixture-mcp-key',
    VOICE_ENABLED: '1', VOICE_APPROVED_REASONING: 'groq', VOICE_BROWSER_STT_APPROVED: '1',
  });
  const data = memoryAdapter();
  const openStore = async () => data;
  const voiceStore = voiceMemory();
  const alertSettingsStore = {
    async get(name) { return (await data.getWithMetadata(name))?.data ?? null; },
    setJSON: data.setJSON,
  };
  const options = { env, openStore, fetchImpl: fixtureFetch, alertSettingsStore };
  const reportFor = preset => report({ preset }, env);
  const readSystems = async preset => compact(await reportFor(preset));
  const voiceOptions = request => ({ ...options, voiceOrigin: new URL(request.url).origin, store: voiceStore });
  const alertOptions = { ...options, store: alertSettingsStore };
  const routes = new Map([
    ['metrics', request => metrics(request, options)],
    ['ask', request => ask(request, request.headers.has('x-a2z-voice') ? voiceOptions(request) : options)],
    ['voice', request => voice(request, voiceOptions(request))],
    ['voice-link', request => request.method === 'POST' ? json({ local: true }) : json({ error: 'POST required' }, 405)],
    ['alerts', request => alerts(request, { ...alertOptions, fetchImpl: async () => new Response(null, { status: 204 }) })],
    ['diagnostics', request => diagnostics(request, { ...alertOptions, historyStore: alertSettingsStore })],
    ['intel', createIntelHandler({ ...options, live: filters => readSystems(filters?.preset), dispatch: async () => {} })],
    ['jarvis', createJarvisHandler({ ...options, readSystems, readMail: async () => mailSample })],
    ['jarvis-diagnostics', request => jarvisDiagnostics(request, options)],
    ['jarvis-execute', createExecuteHandler({ ...options, readReport: reportFor })],
    ['jarvis-instructions', createInstructionsHandler(options)],
    ['jarvis-memory', createJarvisMemoryHandler(options)],
    ['jose-runtime', request => jose(request, options)],
    ['jose-review', request => joseReview(request, options)],
    ['people', request => people(request, options)],
    ['behavior', request => behavior(request, options)],
    ['mail', request => mail(request, options)],
    ['mail-filters', request => mailFilters(request, options)],
    ['mail-summary', request => mailSummary(request, options)],
  ]);
  return async request => {
    const url = new URL(request.url);
    const headers = { 'X-A2Z-Preview': key === fixtureKey ? 'fixture' : 'key' };
    const path = url.pathname.slice('/api/'.length);
    const handler = routes.get(path);
    if (!url.pathname.startsWith('/api/') || !handler) return json({ error: 'Unavailable in the preview sandbox.' }, 404, headers);
    const voiceToken = (path === 'voice' || path === 'ask') && request.headers.has('x-a2z-voice');
    if (!voiceToken && !authorized(request, key, 'x-a2z-key')) {
      return json({ error: 'Enter the preview sandbox access key.' }, 401, headers);
    }
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== url.origin) {
      return json({ error: 'Origin rejected.' }, 403, headers);
    }
    const response = await handler(request);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  };
}

export default createPreviewHandler(process.env.A2Z_PREVIEW_ACCESS_KEY?.trim() || fixtureKey);
export const config = { path: ['/api/:route', '/mcp'] };
