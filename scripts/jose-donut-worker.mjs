// Opt-in host process. The local connection module supplies the authorized
// Donut coordinator transport and its machine-local worker credential.
import { createJoseWorker } from '../server/jose-worker.mjs';
import { createJoseDonutWorkflows } from '../netlify/functions/lib/jose-donut-workflows.mjs';
import { loadTrustedJoseModule, startJoseDonutIntegration } from '../server/jose-integrations.mjs';

async function main() {
  if (process.env.JOSE_DONUT_WORKER_ENABLED !== '1') throw new Error('Disabled.');
  const connection = await loadTrustedJoseModule(process.env.JOSE_DONUT_CONNECTION_MODULE);
  if (typeof connection.createConnection !== 'function') throw new Error('Invalid connection.');
  const scope = { organization: process.env.JOSE_WORKER_ORG, project: process.env.JOSE_WORKER_PROJECT,
    device: process.env.JOSE_WORKER_DEVICE };
  if (scope.organization !== 'a2z' || ![scope.project, scope.device].every(v =>
    typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(v))) throw new Error('Invalid scope.');
  const config = await connection.createConnection({ scope });
  const donutWorkflows = config.workflows ? createJoseDonutWorkflows({ ...config.workflows, scope }) : undefined;
  const worker = createJoseWorker({ managed: true, donutWorkflows });
  let host;
  try {
    host = await startJoseDonutIntegration({ ...config, scope: worker.scope, delegation: worker.delegation,
      delegationCredential: process.env.JOSE_WORKER_TOKEN, resolveDelegationScope: worker.resolveDelegationScope });
  } catch (error) { await worker.close(); throw error; }
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await host.close();
    await worker.close();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    void stop().catch(() => { process.exitCode = 1; });
  });
  await host.done;
}
main().catch(() => {
  console.error('Jose Donut worker could not start. Check the local configuration.');
  process.exitCode = 1;
});
