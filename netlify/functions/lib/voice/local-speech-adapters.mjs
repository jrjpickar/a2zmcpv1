import { AUDIO_MAX, TEXT_MAX, loopback, validSecret, validWav, voiceError } from './private-wire.mjs';

function endpoint(value, paths) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid local speech endpoint.'); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!loopback(host) || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || !paths.includes(url.pathname)) {
    throw new TypeError('Invalid local speech endpoint.');
  }
  return url;
}
async function bytes(response, max) {
  if (!response.ok || Number(response.headers.get('content-length')) > max || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw voiceError('UNAVAILABLE');
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > max) { void reader.cancel().catch(() => {}); throw voiceError('UNAVAILABLE'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

/**
 * Local whisper.cpp /inference or A2Z OpenAI-compatible STT, and A2Z Kokoro
 * POST / speech. URLs are numeric loopback addresses only. Redirects are denied.
 * Keys, when configured, are local service credentials. Adapters never log or
 * persist audio. The processes behind these endpoints need their own controls.
 */
export function createLocalSpeechAdapters({ whisperUrl, kokoroUrl, whisperKey, kokoroKey,
  model = 'whisper-1', voice = 'am_michael', fetchImpl = fetch } = {}) {
  const stt = endpoint(whisperUrl, ['/inference', '/v1/audio/transcriptions']);
  const tts = endpoint(kokoroUrl, ['/']);
  if ((whisperKey !== undefined && !validSecret(whisperKey)) ||
      (kokoroKey !== undefined && !validSecret(kokoroKey)) ||
      !/^[a-zA-Z0-9_.-]{1,80}$/.test(model) || !/^[a-z]{2}_[a-z]+$/.test(voice) ||
      typeof fetchImpl !== 'function') throw new TypeError('Invalid local speech configuration.');
  const headers = key => key ? { authorization: 'Bearer ' + key } : {};
  const request = (url, init) => fetchImpl(url.href, { ...init, redirect: 'error' });
  return {
    async ready({ signal }) {
      try {
        const results = await Promise.all([stt, tts].map(async url => {
          // whisper.cpp serves its web page at / after model initialization.
          // The A2Z STT and Kokoro services expose /health.
          const health = new URL(url);
          health.pathname = url === stt && stt.pathname === '/inference' ? '/' : '/health';
          const response = await request(health, { signal });
          void response.body?.cancel().catch(() => {});
          return response.ok;
        }));
        return results.every(Boolean);
      } catch { return false; }
    },
    async transcribe(wav, { signal }) {
      if (!validWav(wav) || wav.length > AUDIO_MAX) throw voiceError('INVALID_INPUT');
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
      if (stt.pathname !== '/inference') form.append('model', model);
      form.append('response_format', 'json');
      const response = await request(stt, { method: 'POST', headers: headers(whisperKey), body: form, signal });
      let result;
      try { result = JSON.parse((await bytes(response, TEXT_MAX * 4 + 100)).toString('utf8')); }
      catch { throw voiceError('UNAVAILABLE'); }
      if (typeof result?.text !== 'string' || result.text.length > TEXT_MAX) throw voiceError('UNAVAILABLE');
      return result.text.trim();
    },
    async synthesize(text, { signal }) {
      // The A2Z Kokoro service accepts up to 1200 characters per request.
      if (typeof text !== 'string' || !text.trim() || text.length > 1200) throw voiceError('INVALID_INPUT');
      const response = await request(tts, { method: 'POST', headers: { ...headers(kokoroKey),
        'content-type': 'application/json' }, body: JSON.stringify({ text, voice }), signal });
      if (response.headers.get('content-type')?.split(';')[0] !== 'audio/wav') {
        void response.body?.cancel().catch(() => {});
        throw voiceError('UNAVAILABLE');
      }
      const audio = await bytes(response, AUDIO_MAX);
      if (!validWav(audio)) throw voiceError('UNAVAILABLE');
      return audio;
    },
  };
}
