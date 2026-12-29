// Opt-in, scoped access to the same administrator diagnostics used by Jose MCP.
import { intelligenceActions } from '../netlify/functions/lib/jose-intel/index.mjs';
import { isWorking, systemCollector, systemCoverage, systemTests } from '../netlify/functions/lib/jose-intel/system-checks.mjs';
import { operatorFor } from '../netlify/functions/lib/jose-mcp.mjs';

const criteria = { working: { target: 'integration', text: 'The system answers with current data.', collector: 'system', check: 'isWorking' } };
const denied = () => Object.assign(new Error('Administrator access is required.'), { status: 403, noEffect: true });

export function createJoseWorkerIntelligence({ env, scope, local = false, readDiagnostics,
  authorize = async () => {
    if (!env.JOSE_WORKER_DESK_PERSON) return false;
    const operator = await operatorFor(env, { person: env.JOSE_WORKER_DESK_PERSON }, { write: true });
    return operator.person?.deskAdmin === true;
  } }) {
  if (env.JOSE_INTEL !== '1' || !env.JOSE_INTEL_PROJECT || scope.organization !== 'a2z' ||
      scope.project !== env.JOSE_INTEL_PROJECT || !env.JOSE_WORKER_DESK_PERSON ||
      env.JOSE_WORKER_DESK_PERSON !== env.JOSE_WORKER_ID) return {};
  const read = readDiagnostics || (async signal => (await import('../netlify/functions/lib/report.mjs')).diagnostics({ env }));
  const names = ['investigate', 'audit', ...(local ? ['investigate_local'] : [])];
  return Object.fromEntries(names.map(name => [name, {
    capability: { app: 'jose', action: name, kind: 'read' },
    reasoning: name === 'investigate_local' ? 'strictly-local' : 'zero-inference',
    retrySafe: true,
    async execute(input, context) {
      if (context.principal?.identityId !== env.JOSE_WORKER_ID ||
          !['organization', 'project', 'device'].every(k => context.principal?.scope?.[k] === scope[k]) ||
          !await authorize()) throw denied();
      context.signal?.throwIfAborted();
      const report = await read(context.signal);
      const live = report?.mode === 'live';
      const checks = Array.isArray(report?.checks) ? report.checks : [];
      const tests = live ? systemTests(checks) : [];
      const collector = live ? systemCollector(async () => checks) :
        async () => ({ value: null, observedAt: new Date().toISOString(), source: 'diagnostics' });
      return intelligenceActions({ tests, collectors: { system: collector }, checks: { isWorking },
        criteria, coverage: systemCoverage(live ? checks : []), local })[name].execute(input, context);
    }
  }]));
}
