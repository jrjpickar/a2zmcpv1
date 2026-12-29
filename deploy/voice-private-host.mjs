import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createPrivateVoiceWorker } from '../netlify/functions/lib/voice/private-worker.mjs';
import { createLocalSpeechAdapters } from '../netlify/functions/lib/voice/local-speech-adapters.mjs';
import { validId } from '../netlify/functions/lib/voice/private-wire.mjs';

/** Parse an explicit local allowlist. Each entry grants one device to one org. */
export function devicePolicy(value) {
  let entries;
  try { entries = JSON.parse(value); } catch { throw new TypeError('Invalid device policy.'); }
  if (!Array.isArray(entries) || !entries.length || entries.length > 1000 ||
      entries.some(e => e?.orgId !== 'a2z' || !validId(e?.deviceId))) throw new TypeError('Invalid device policy.');
  const allowed = new Set(entries.map(e => JSON.stringify([e.orgId, e.deviceId])));
  return scope => scope?.dataClass === 'a2z' && allowed.has(JSON.stringify([scope.orgId, scope.deviceId]));
}

export async function startPrivateVoiceHost(env = process.env) {
  if (env.JOSE_PRIVATE_VOICE_ENABLED !== '1') throw new Error('Private voice host is disabled.');
  const authorize = devicePolicy(env.JOSE_PRIVATE_VOICE_DEVICES);
  const adapters = createLocalSpeechAdapters({ whisperUrl: env.JOSE_LOCAL_WHISPER_URL,
    kokoroUrl: env.JOSE_LOCAL_KOKORO_URL, whisperKey: env.JOSE_LOCAL_WHISPER_KEY || undefined,
    kokoroKey: env.JOSE_LOCAL_KOKORO_KEY || undefined,
    model: env.JOSE_LOCAL_WHISPER_MODEL || undefined, voice: env.JOSE_LOCAL_KOKORO_VOICE || undefined });
  let tls;
  if (env.JOSE_PRIVATE_VOICE_TLS_KEY || env.JOSE_PRIVATE_VOICE_TLS_CERT) {
    if (!env.JOSE_PRIVATE_VOICE_TLS_KEY || !env.JOSE_PRIVATE_VOICE_TLS_CERT) throw new Error('Incomplete TLS configuration.');
    const [key, cert] = await Promise.all([readFile(env.JOSE_PRIVATE_VOICE_TLS_KEY), readFile(env.JOSE_PRIVATE_VOICE_TLS_CERT)]);
    tls = { key, cert };
  }
  const portText = env.JOSE_PRIVATE_VOICE_PORT || '8891';
  if (!/^\d{1,5}$/.test(portText) || Number(portText) > 65535) throw new Error('Invalid port.');
  const worker = createPrivateVoiceWorker({ host: env.JOSE_PRIVATE_VOICE_HOST || '127.0.0.1',
    secret: env.JOSE_PRIVATE_VOICE_TOKEN, authorize, ...adapters, tls });
  await worker.start(Number(portText));
  return worker;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const worker = await startPrivateVoiceHost();
    process.stdout.write('Private voice worker ready.\n');
    const stop = () => { void worker.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch {
    // Configuration errors can include secret paths. Do not print their values.
    process.stderr.write('Private voice worker could not start. Check local configuration.\n');
    process.exitCode = 1;
  }
}
