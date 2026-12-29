#!/usr/bin/env node
import { createJoseWorker } from '../server/jose-worker.mjs';
import { loadTrustedJoseModule } from '../server/jose-integrations.mjs';
import { createJoseDonutWorkflows } from '../netlify/functions/lib/jose-donut-workflows.mjs';

const [command, id] = process.argv.slice(2);
const port = Number(process.env.JOSE_WORKER_PORT || 4317);
async function readInput() {
  let data = '', size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 131072) throw new Error('Input is too large.');
    data += chunk.toString('utf8');
  }
  return JSON.parse(data);
}
async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port.');
  if (command === 'serve') {
    let connection, donutWorkflows;
    if (process.env.JOSE_DONUT_WORKFLOWS_ENABLED === '1') {
      const scope = { organization: process.env.JOSE_WORKER_ORG, project: process.env.JOSE_WORKER_PROJECT,
        device: process.env.JOSE_WORKER_DEVICE };
      if (scope.organization !== 'a2z' || ![scope.project, scope.device].every(v =>
        typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(v))) throw new Error('Invalid scope.');
      const module = await loadTrustedJoseModule(process.env.JOSE_DONUT_CONNECTION_MODULE);
      connection = await module.createConnection({ scope });
      donutWorkflows = createJoseDonutWorkflows({ ...connection.workflows, scope });
    }
    const worker = createJoseWorker({ donutWorkflows });
    try { await worker.listen(port); }
    catch (error) { await worker.close(); await connection?.close?.(); throw error; }
    console.log('Jose execution worker listening on loopback port ' + port + '.');
    let closing = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await worker.close();
      await connection?.close?.();
    });
    return;
  }
  const paths = { capabilities: '/v1/capabilities', events: '/v1/events', submit: '/v1/jobs' };
  if (['get', 'stream', 'artifact', 'cancel', 'suspend', 'resume'].includes(command)) {
    if (!/^[a-f0-9-]{36}$/.test(id || '')) throw new Error('A job ID is required.');
    paths[command] = '/v1/jobs/' + id + (command === 'stream' ? '?stream=1' : command === 'get' ? '' : '/' + command);
  }
  if (!paths[command] || !process.env.JOSE_WORKER_TOKEN) throw new Error('Use serve, capabilities, events, submit, get, stream, cancel, suspend or resume.');
  const response = await fetch('http://127.0.0.1:' + port + paths[command], {
    method: ['submit', 'cancel', 'suspend', 'resume'].includes(command) ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + process.env.JOSE_WORKER_TOKEN, 'content-type': 'application/json' },
    ...(command === 'submit' ? { body: JSON.stringify(await readInput()) } : {}),
    redirect: 'error'
  });
  if (!response.ok) throw new Error('Worker returned HTTP ' + response.status + '.');
  if (command === 'stream' || command === 'artifact') {
    for await (const chunk of response.body) process.stdout.write(chunk);
  } else console.log(JSON.stringify(await response.json(), null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
