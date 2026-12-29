// Read-only bindings for a single server-configured Jose worker identity.
import { joseActions } from './jose-mcp.mjs';
import { validateArguments } from './mcp-runtime.mjs';
import { loadDirectory } from './users.mjs';

const NAMES = ['jose_desk_read', 'jose_find_jobs'];
const PIPELINES = ['demo', 'labor', 'containers', 'change_orders'];
const PERSON = /^[A-Za-z0-9_-]{6,64}$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
function denied() {
  throw Object.assign(new Error('This Jose worker is not authorized.'), { code: 'permission_denied', status: 403 });
}

function cleanInput(entry, input) {
  validateArguments(entry.inputSchema, input);
  const result = { ...input };
  if (Object.hasOwn(result, 'query')) {
    result.query = result.query.trim();
    if (!result.query) throw new RangeError('Query cannot be blank.');
  }
  if (entry.name === 'jose_desk_read') {
    if (result.jobId !== undefined && !JOB_ID.test(result.jobId)) throw new RangeError('Invalid job ID.');
    if (result.query && result.jobId) throw new RangeError('Use a query or job ID.');
    if (!result.query && !result.jobId && !result.view?.startsWith('list_'))
      throw new RangeError('Give a query or job ID.');
  } else {
    if (!result.query && result.won !== true) throw new RangeError('Give a query or set won.');
    if (result.pipelines !== undefined && (!Array.isArray(result.pipelines) || !result.pipelines.length ||
        result.pipelines.length > PIPELINES.length || new Set(result.pipelines).size !== result.pipelines.length ||
        result.pipelines.some(p => !PIPELINES.includes(p)))) throw new RangeError('Invalid pipelines.');
    if (result.pipelines) result.pipelines = [...result.pipelines];
  }
  return result;
}

// person and env are trusted host configuration. The authenticated principal's
// identityId must equal the configured GHL ID. Request fields never select it.
export function createJoseWorkerActions({ env, person, openStore, fetchImpl = fetch } = {}) {
  if (!env || typeof env !== 'object' || typeof person !== 'string' || !PERSON.test(person) ||
      typeof fetchImpl !== 'function') throw new TypeError('A configured Jose worker person and environment are required.');
  const config = Object.freeze({ ...env });
  const actions = {};
  for (const name of NAMES) {
    const entry = joseActions.find(action => action.name === name);
    if (!entry || entry.risk !== 'read') throw new Error('Read-only Jose action is unavailable.');
    if (!entry.enabled(config)) continue;
    actions[name] = {
      capability: { app: 'jose', action: name, kind: 'read' },
      reasoning: 'zero-inference', retrySafe: true,
      async execute(input, context = {}) {
        if (context.principal?.identityId !== person) denied();
        const args = cleanInput(entry, input);
        const signal = context.signal;
        if (signal) signal.throwIfAborted();
        // The existing MCP actions allow a legacy shared operator. Workers require
        // an active directory member and fail closed if directory lookup fails.
        const directory = await loadDirectory({ env: config, openStore, strict: true, fresh: true });
        if (!directory.userByGhl(person)) denied();
        if (signal) signal.throwIfAborted();
        const boundedFetch = (url, init = {}) => fetchImpl(url, {
          ...init, signal: signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal || init.signal
        });
        const result = await entry.run(args, { env: config, person, openStore, fetchImpl: boundedFetch });
        if (signal) signal.throwIfAborted();
        return result;
      }
    };
  }
  return actions;
}
