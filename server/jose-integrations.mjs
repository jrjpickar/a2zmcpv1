// Trusted host integration. Nothing is enabled until the host supplies policy.
import { createHash } from 'node:crypto';
import { createJoseWorkerRegistry } from '../netlify/functions/lib/jose-worker-registry.mjs';
import { createPrivateVoiceFailover } from '../netlify/functions/lib/voice/private-failover.mjs';
import { validScope } from '../netlify/functions/lib/voice/private-wire.mjs';
import { createLocalInference } from '../netlify/functions/lib/jose-execution/local-inference.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const denied = () => Object.assign(new Error('Private voice is unavailable.'), { code: 'DENIED' });

export function createJoseVoiceIntegration({ workers, resolveScope, reason, ...limits } = {}) {
  if (typeof resolveScope !== 'function') throw new TypeError('A trusted voice policy is required.');
  const grants = new Map();
  const controller = createPrivateVoiceFailover({ ...limits, enabled: true, workers,
    authorize: meta => {
      const grant = grants.get(meta.id);
      if (!grant || grant.operation !== meta.operation || grant.orgId !== meta.orgId ||
          grant.deviceId !== meta.deviceId) throw denied();
      return { allowed: true, ...grant };
    } });
  async function route(operation, { session, directory, turnId, payload, signal }) {
    signal?.throwIfAborted();
    if (typeof turnId !== 'string' || !turnId) throw denied();
    // This policy must establish identity, device and classification from trusted
    // context and the actual payload. A client-supplied class is never a grant.
    const deadline = AbortSignal.timeout(3000);
    const policySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let onAbort;
    const stopped = new Promise((_, reject) => {
      onAbort = () => reject(denied());
      policySignal.addEventListener('abort', onAbort, { once: true });
      if (policySignal.aborted) onAbort();
    });
    let scope;
    try {
      scope = await Promise.race([Promise.resolve().then(() => {
        policySignal.throwIfAborted();
        return resolveScope({ session, directory, operation, payload, signal: policySignal });
      }), stopped]);
    } finally { policySignal.removeEventListener('abort', onAbort); }
    signal?.throwIfAborted();
    if (scope?.allowed !== true || !validScope(scope)) throw denied();
    const id = digest(JSON.stringify(['jose-voice-turn-v1', turnId, operation]));
    if (grants.has(id) || grants.size >= 128) throw denied();
    grants.set(id, { orgId: scope.orgId, deviceId: scope.deviceId, dataClass: scope.dataClass, operation });
    try {
      const request = { id, orgId: scope.orgId, deviceId: scope.deviceId, dataClass: scope.dataClass,
        [operation === 'stt' ? 'wav' : 'text']: payload };
      return await (operation === 'stt' ? controller.transcribe(request, { signal }) :
        controller.synthesize(request, { signal }));
    } finally { grants.delete(id); }
  }
  return {
    reason,
    transcribe: input => route('stt', input),
    synthesize: input => route('tts', input)
  };
}

// The host owns the coordinator, delegation service and their credentials.
// Start only after both services have been authenticated and scoped.
export async function startJoseDonutIntegration(config, { signal } = {}) {
  if (typeof config?.delegation?.runNext !== 'function') throw new TypeError('A Jose execution worker is required.');
  const registry = await createJoseWorkerRegistry(config);
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const delay = Math.max(100, Math.min(30000, config.pollMs ?? 1000));
  const done = (async () => {
    while (!combined.aborted) {
      let finished = false;
      const claim = registry.runOnce({ signal: combined }).finally(() => { finished = true; });
      // The host runs the same durable delegation queue used by the registry.
      while (!finished && !combined.aborted) {
        try { await config.delegation.runNext('jose-registry'); } catch { /* Lease recovery remains durable. */ }
        if (!finished) await new Promise(resolve => setTimeout(resolve, 100));
      }
      await claim;
      if (combined.aborted) break;
      await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); combined.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, delay);
        combined.addEventListener('abort', finish, { once: true });
        if (combined.aborted) finish();
      });
    }
  })();
  return { registry, async close() { controller.abort(); await done; }, done };
}

// The private configuration and policy module are operator-managed files.
// The policy module is trusted executable code and must not be writable by others.
export async function loadJoseVoiceIntegration(env = process.env) {
  if (env.JOSE_PRIVATE_VOICE_ROUTING !== '1') return undefined;
  const { lstat, readFile } = await import('node:fs/promises');
  const { isAbsolute } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  async function privateFile(file) {
    if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('Invalid private configuration.');
    const st = await lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077)) ||
        (process.getuid && st.uid !== process.getuid())) throw new Error('Invalid private configuration.');
    return file;
  }
  const config = JSON.parse(await readFile(await privateFile(env.JOSE_PRIVATE_VOICE_CONFIG), 'utf8'));
  const policy = await import(pathToFileURL(await privateFile(config.policyModule)).href);
  return createJoseVoiceIntegration({ workers: config.workers, resolveScope: policy.resolveScope,
    reason: createLocalInference({ model: config.localModel, origin: config.localOrigin, training: env.JOSE_TRAINING === '1' }) });
}

// Load a local operator-owned module. No network URLs or shared-writable files.
export async function loadTrustedJoseModule(file) {
  const { lstat } = await import('node:fs/promises');
  const { isAbsolute } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('Invalid local module.');
  const st = await lstat(file);
  if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077)) ||
      (process.getuid && st.uid !== process.getuid())) throw new Error('Invalid local module.');
  return import(pathToFileURL(file).href);
}
