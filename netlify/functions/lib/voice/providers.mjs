import { createHmac, randomBytes } from 'node:crypto';
import { BACKUP_MODEL, groqModelName, groqReasoningOptions } from '../groq.mjs';
import { fault, limit } from './state.mjs';

export async function readBody(request, maximum) {
  if (Number(request.headers.get('content-length')) > maximum) throw fault(413, 'Request too large.');
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maximum) {
        void reader.cancel().catch(() => {});
        throw fault(413, 'Request too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function speechModes(env) {
  const stt = [];
  if (env.VOICE_WHISPER_URL) stt.push('local');
  if (env.VOICE_GROQ_STT_APPROVED === '1' && env.GROQ_API_KEY) stt.push('groq');
  if (env.VOICE_BROWSER_STT_APPROVED === '1') stt.push('browser');
  return stt;
}

export { isNoiseTranscript } from '../../../../public/voice-noise.mjs';
import { shortPieces } from '../../../../public/kokoro-tts.mjs';
import { pageHosts, requestTailnetSpeech, speechSwitch } from './hosts.mjs';

// In-browser Kokoro voice (public/kokoro-tts.mjs). VOICE_KOKORO_VOICE, for example am_michael. Optional VOICE_KOKORO_DTYPE, VOICE_KOKORO_DEVICE.
export function kokoroConfig(env) {
  const voice = env.VOICE_KOKORO_VOICE?.trim();
  if (!voice || !/^[a-z]{2}_[a-z]+$/.test(voice)) return null;
  // GPU audio cleanup proved unreliable on the caller's device. Block that path, including
  // previously recommended webgpu/fp32 env settings, and retain the same Kokoro voice on CPU.
  const gpuRequested = ['webgpu', 'auto'].includes(env.VOICE_KOKORO_DEVICE);
  const dtype = gpuRequested ? 'q8' : ['fp32', 'fp16', 'q8', 'q4', 'q4f16'].includes(env.VOICE_KOKORO_DTYPE) ? env.VOICE_KOKORO_DTYPE : '';
  return { engine: 'kokoro', voice, dtype, device: 'wasm' };
}

// Server-side speech: VOICE_TTS_URL is the local text-to-speech service, VOICE_TTS_STREAM=1 turns on sentence-by-sentence
// audio events. Without the stream flag the voice page behaves exactly as before.
export const ttsStreaming = env => env.VOICE_TTS_STREAM === '1' && Boolean(env.VOICE_TTS_URL);
// The office Mac's Kokoro over Tailscale (public/voice-tailnet.mjs). The page calls it directly, so this server sends only
// its address and a pass that ends with the call. Kokoro in the browser is the fallback.
export function ttsConfig(env) {
  if (ttsStreaming(env)) return { engine: 'server', stream: true };
  const kokoro = kokoroConfig(env);
  const [main, ...backups] = pageHosts(env);
  return main ? { ...(kokoro || { engine: 'kokoro', voice: 'am_michael', dtype: '', device: 'wasm' }), tailnet: main.url, ...(backups.length ? { tailnetBackups: backups.map(host => host.url) } : {}) } : kokoro;
}
// One minute past the call, so the last answer can finish. It names no one. Each voice computer has its own secret, so each gets its own pass.
export function voicePass(env, expires) {
  const hosts = ttsStreaming(env) ? [] : pageHosts(env);
  if (!hosts.length) return {};
  const payload = (expires + 60000) + '.' + randomBytes(12).toString('base64url');
  const [ttsPass, ...ttsBackupPasses] = hosts.map(host => payload + '.' + createHmac('sha256', host.key).update('a2z-tailnet-voice-v1.' + payload).digest('base64url'));
  return { ttsPass, ...(ttsBackupPasses.length ? { ttsBackupPasses } : {}) };
}

export function reasoningProviders(env) {
  // Jose runs on openai/gpt-oss-120b and openai/gpt-oss-20b. VOICE_GROQ_MODEL picks the first one for Jose alone and is used as written,
  // so 20b can lead. GROQ_MODEL is shared with the mail and report summaries. Groq limits each model separately, so the second model
  // still answers when the first is limited. VOICE_GROQ_BACKUP_MODEL names another second model, or "off" for none.
  const groq = env.VOICE_GROQ_MODEL?.trim() || groqModelName(env.GROQ_MODEL);
  const second = env.VOICE_GROQ_BACKUP_MODEL?.trim() || (groq === BACKUP_MODEL ? groqModelName('') : BACKUP_MODEL);
  return [
    ...[groq, second].filter((model, i, list) => model !== 'off' && list.indexOf(model) === i)
      .map(model => ['groq', env.GROQ_API_KEY, model, 'https://api.groq.com/openai/v1/chat/completions', groqReasoningOptions(model)]),
    ['gemini', env.GEMINI_API_KEY, env.VOICE_GEMINI_MODEL, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {}],
    ['openrouter', env.OPENROUTER_API_KEY, env.VOICE_OPENROUTER_MODEL, 'https://openrouter.ai/api/v1/chat/completions', {}],
  ].filter(([name, key, model]) => key && model && env.VOICE_APPROVED_REASONING?.split(',').map(item => item.trim()).includes(name));
}

function adapterSignal(signal, env) {
  return AbortSignal.any([signal, AbortSignal.timeout(limit(env, 'VOICE_PROVIDER_TIMEOUT_MS', 8000, 12000))]);
}

// timeoutMs shortens the usual limit. limitMs replaces it: speech may take longer while earlier words are still playing.
async function requestProvider(ctx, url, options, { timeoutMs, limitMs, tailnet } = {}) {
  ctx.signal.throwIfAborted();
  const privateSpeech = String(url).startsWith('unix:');
  const signal = limitMs ? AbortSignal.any([ctx.signal, AbortSignal.timeout(limitMs)]) : privateSpeech ? AbortSignal.any([ctx.signal, AbortSignal.timeout(8000)]) : adapterSignal(ctx.signal, ctx.env);
  const init = { method: 'POST', redirect: 'error', ...options, signal: timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal };
  const response = await (privateSpeech ? requestUnixSpeech(url, init) : tailnet ? (ctx.tailnetImpl || requestTailnetSpeech)(url, init) : ctx.fetchImpl(url, init));
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    const wait = Number(response.headers.get('retry-after')) * 1000;
    // A long rate limit is reported at once. Waiting it out would hold the caller in silence.
    throw Object.assign(fault(response.status === 429 ? 429 : 502, 'Voice provider unavailable.'),
      { retryable: (response.status >= 500 || response.status === 429) && !(wait > 1500), retryMs: wait > 0 ? wait : 300, waitMs: wait > 0 ? wait : 0, httpStatus: response.status });
  }
  return response;
}

// A reverse SSH forward can expose the local Mac service as a private Unix socket on the VM.
// There is no public speech port or provider account, and the normal timeout/cancellation still applies.
async function requestUnixSpeech(url, options) {
  const target = new URL(url);
  const socketPath = decodeURIComponent(target.pathname);
  if (target.host || target.search || target.hash || !socketPath.startsWith('/') || !socketPath.endsWith('.sock') || socketPath.split('/').includes('..') || typeof options.body !== 'string') {
    throw new Error('Invalid private speech socket.');
  }
  const [{ request }, { Readable }] = await Promise.all([import('node:http'), import('node:stream')]);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/', method: 'POST', headers: options.headers, signal: options.signal }, response => {
      try { resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers })); }
      catch (error) { response.destroy(); reject(error); }
    });
    req.once('error', reject);
    req.end(options.body);
  });
}

async function tryProviders(ctx, adapters) {
  let rateLimited = false;
  for (const adapter of adapters) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await adapter();
      } catch (error) {
        ctx.signal.throwIfAborted();
        // Never replay or replace an answer that the caller has already started hearing.
        if (error.partialAnswer) throw fault(502, 'Voice response interrupted. Please try again.');
        rateLimited ||= error.status === 429;
        // With one provider there is nothing to fall back to, so a brief outage gets one more try. A timeout already used its time.
        if (attempt || adapters.length > 1 || !error.retryable) break;
        await new Promise(resolve => setTimeout(resolve, error.retryMs));
        ctx.signal.throwIfAborted();
      }
    }
  }
  throw fault(rateLimited ? 429 : 502, rateLimited ? 'Voice providers are rate limited. Try again shortly.' : 'Voice providers are unavailable.');
}

// Order: our own speech service (VOICE_WHISPER_URL, on the VM), then Groq if approved. The page falls back to the browser, then typing.
// Our service gets the audio and nothing else: no caller, session or mailbox detail. Its short time limit leaves room for Groq in the same turn.
function whisperHeaders(env) {
  const id = env.VOICE_WHISPER_ACCESS_CLIENT_ID?.trim(), secret = env.VOICE_WHISPER_ACCESS_CLIENT_SECRET?.trim();
  return id && secret && env.VOICE_WHISPER_URL.startsWith('https://') ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {};
}
export async function transcribe(ctx, wav, modes) {
  return tryProviders(ctx, modes.filter(mode => mode !== 'browser').map(mode => async () => {
    const local = mode === 'local';
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
    form.append('model', local ? ctx.env.VOICE_WHISPER_MODEL || 'whisper-1' : ctx.env.VOICE_GROQ_STT_MODEL || 'whisper-large-v3-turbo');
    form.append('response_format', 'json');
    const key = local ? ctx.env.VOICE_WHISPER_KEY : ctx.env.GROQ_API_KEY;
    const response = await requestProvider(ctx, local ? ctx.env.VOICE_WHISPER_URL : 'https://api.groq.com/openai/v1/audio/transcriptions', {
      headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(local ? whisperHeaders(ctx.env) : {}) }, body: form,
    }, local ? { timeoutMs: limit(ctx.env, 'VOICE_WHISPER_TIMEOUT_MS', 3500, 6000) } : {});
    const { text } = JSON.parse(await readBody(response, 32000));
    if (typeof text !== 'string') throw new Error('Invalid transcript');
    ctx.onProvider?.(local ? 'vm' : 'groq');
    return text.trim().slice(0, 1000);
  }));
}

// Read OpenAI-compatible SSE, including split UTF-8 characters and CRLF frames. Only complete
// sentences are released; decimals stay intact. A broken stream cannot trigger a second spoken answer.
async function streamedAnswer(response, onSentence, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '', answer = '', pending = '', bytes = 0, complete = false, usage = null;
  const send = async text => { if (text.trim()) await onSentence(text.trim()); };
  const frame = async value => {
    const payload = value.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!payload) return;
    if (payload === '[DONE]') { complete = true; return; }
    const data = JSON.parse(payload);
    if (data.error) throw new Error('Provider stream error');
    usage = data.usage || data.x_groq?.usage || usage;
    const choice = data.choices?.[0];
    const text = choice?.delta?.content;
    if (typeof text === 'string') {
      const part = text.slice(0, Math.max(0, 1600 - answer.length));
      answer += part;
      pending += part;
      // Wait for whitespace after sentence punctuation, rather than splitting token fragments or 0.12.
      let match;
      while ((match = /[.!?]["')\]]*\s+/.exec(pending))) {
        const end = match.index + match[0].length;
        await send(pending.slice(0, end));
        pending = pending.slice(end);
      }
    }
    if (choice?.finish_reason) complete = true;
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) { buffered += decoder.decode(); break; }
      bytes += value.byteLength;
      if (bytes > 128000) throw new Error('Provider stream too large');
      buffered += decoder.decode(value, { stream: true });
      buffered = buffered.replace(/\r\n/g, '\n');
      let at;
      while ((at = buffered.indexOf('\n\n')) >= 0) {
        await frame(buffered.slice(0, at));
        buffered = buffered.slice(at + 2);
      }
    }
    if (buffered.trim()) await frame(buffered.replace(/\r\n/g, '\n'));
    signal.throwIfAborted();
    if (!complete || !answer.trim()) throw new Error('Incomplete provider stream');
    await send(pending);
    return { answer: answer.trim(), usage };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// A limited model rests until the provider said it may be asked again, so later turns go straight to one that can answer.
// Per process and per configuration.
const resting = new WeakMap();
const restsOf = env => { if (!resting.has(env)) resting.set(env, new Map()); return resting.get(env); };
const MAX_WAIT_MS = 6000; // a short limit is waited out inside the turn, a longer one is reported with its time
const count = value => (Number.isFinite(value) ? value : 0);
// Numbers only: no prompt, answer, caller or key.
function logModel(provider, model, status, usage, response) {
  const left = response?.headers?.get('x-ratelimit-remaining-tokens');
  const tokens = usage && { in: count(usage.prompt_tokens), cached: count(usage.prompt_tokens_details?.cached_tokens), out: count(usage.completion_tokens) };
  console.info(JSON.stringify({ event: 'jose_model', provider, model, status, ...tokens, ...(left && { tokensLeft: Number(left) }) }));
  return tokens || null;
}
function limitFault(ms) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return Object.assign(fault(429, 'Jose reached the AI usage limit. Try again in ' + (seconds > 90 ? 'about ' + Math.ceil(seconds / 60) + ' minutes.' : seconds + (seconds === 1 ? ' second.' : ' seconds.'))), { retryAfter: seconds });
}

// light: a small job such as picking an address out of a sentence. It prefers the small model, which leaves the large one's limit
// for answers, and it never waits for a limit because its caller has a fallback.
export async function reason(ctx, messages, { onSentence, maxTokens = 256, light = false } = {}) {
  if (ctx.localReason) {
    const result = await ctx.localReason({ messages, maxTokens, signal: ctx.signal });
    const answer = typeof result?.text === 'string' ? result.text.trim().slice(0, 1600) : '';
    if (!answer) throw fault(503, 'Local reasoning is unavailable.');
    if (onSentence) await onSentence(answer);
    return { provider: 'local', model: 'local', answer };
  }
  const providers = reasoningProviders(ctx.env);
  if (!providers.length) throw fault(503, 'Configure an approved voice reasoning provider.');
  if (light) providers.sort((a, b) => Number(b[2] === BACKUP_MODEL) - Number(a[2] === BACKUP_MODEL));
  const rests = restsOf(ctx.env);
  const waitFor = ([name, , model]) => Math.max(0, (rests.get(name + '|' + model) || 0) - Date.now());
  for (let waited = false; ; waited = true) {
    const awake = providers.filter(item => !waitFor(item));
    if (awake.length) {
      try { return await reasonOnce(ctx, messages, awake, rests, { onSentence, maxTokens }); }
      catch (error) { if (error.status !== 429) throw error; }
    }
    const ms = Math.min(...providers.map(waitFor));
    if (waited || light || ms > MAX_WAIT_MS) throw limitFault(ms);
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); ctx.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms + 50);
      ctx.signal.addEventListener('abort', done, { once: true });
    });
    ctx.signal.throwIfAborted();
  }
}

async function reasonOnce(ctx, messages, providers, rests, { onSentence, maxTokens }) {
  return tryProviders(ctx, providers.map(([provider, key, model, url, options]) => async () => {
    let delivered = false;
    const send = async text => { delivered = true; await onSentence(text); };
    try {
      const response = await requestProvider(ctx, url, {
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, messages, temperature: 0.2, ...options,
          ...(onSentence ? { stream: true } : {}),
          // Reasoning models share this budget with hidden thinking. Preserve their existing floor
          // so a short spoken answer is not cut off before its first visible token.
          [provider === 'groq' ? 'max_completion_tokens' : 'max_tokens']: limit(ctx.env, 'VOICE_MAX_OUTPUT_TOKENS', options.reasoning_effort ? Math.max(512, maxTokens) : maxTokens, 1024),
        }),
      });
      if (onSentence && response.headers.get('content-type')?.includes('text/event-stream')) {
        const { answer, usage } = await streamedAnswer(response, send, ctx.signal);
        return { provider, model, answer, usage: logModel(provider, model, 200, usage, response) };
      }
      const data = JSON.parse(await readBody(response, 128000));
      const answer = data.choices?.[0]?.message?.content?.trim();
      if (!answer) throw new Error('Empty response');
      const bounded = answer.slice(0, 1600);
      if (onSentence) await send(bounded);
      return { provider, model, answer: bounded, usage: logModel(provider, model, 200, data.usage, response) };
    } catch (error) {
      if (error.httpStatus) logModel(provider, model, error.httpStatus);
      if (error.status === 429) rests.set(provider + '|' + model, Date.now() + Math.min(600000, error.waitMs || 2000));
      if (delivered) error.partialAnswer = true;
      throw error;
    }
  }));
}

// ctx.speechHost: the voice computer to ask. Without it, the main one.
export async function synthesize(ctx, text) {
  const { env, speechHost } = ctx;
  const url = speechHost?.url || env.VOICE_TTS_URL || (env.VOICE_EXTERNAL_TTS_APPROVED === '1' && env.VOICE_EXTERNAL_TTS_URL);
  if (!url) return null;
  const key = speechHost ? speechHost.key : env.VOICE_TTS_URL ? env.VOICE_TTS_KEY : env.VOICE_EXTERNAL_TTS_KEY;
  try {
    const response = await requestProvider(ctx, url, {
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ text, ...(env.VOICE_TTS_URL && env.VOICE_TTS_VOICE ? { voice: env.VOICE_TTS_VOICE } : {}) }),
    }, { limitMs: ctx.speechLimitMs, tailnet: speechHost?.tailnet });
    const type = response.headers.get('content-type')?.split(';')[0];
    if (!['audio/mpeg', 'audio/wav', 'audio/mp4'].includes(type)) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    return { type, base64: (await readBody(response, 750000)).toString('base64') };
  } catch (error) {
    ctx.onSpeechError?.(error);
    ctx.signal.throwIfAborted();
    return null; // Browser speech is the configured playback fallback.
  }
}

// The voice service makes one piece at a time and turns extra callers away with 503. So ask for one piece at a time, and when it is
// busy or its link is reconnecting, ask again for a moment. A timeout is not retried: it already used the caller's patience.
// Patience is silence, not work: while earlier pieces still play, the next one may take that much longer.
const SPEECH_RETRY_MS = 400, SPEECH_TRIES = 4, SPEECH_WAIT_MS = 8000, SLOW_WAIT_MS = 4000, SLOW_FOR_MS = 60000;
const MAX_PIECE_MS = 25000; // the page gives a turn up after 30 seconds with no event
const HEDGE_MS = 3000; // with a second voice computer: how long one may work in silence before the next is asked too
const SLOW_AFTER = 2; // one miss is a busy moment; from the second in a row the caller waits less before the backup voice
// 24 kHz mono 16-bit WAV: 48 bytes a millisecond after the 44 byte header. Other formats count as no time.
const playMs = audio => (audio.type === 'audio/wav' ? Math.max(0, (audio.base64.length * 0.75 - 44) / 48) : 0);
const brief = error => error.httpStatus === 503 || ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code);
const missedSpeech = new WeakMap(); // env -> { count, until }: misses in a row, forgotten after a minute
async function speakPiece(ctx, text) {
  // ctx.speechUntil: when the server must stop speaking and leave the rest to the page.
  const missed = missedSpeech.get(ctx.env);
  const misses = missed?.until > Date.now() ? missed.count : 0;
  const playing = Math.max(0, (ctx.speech?.playsUntil || 0) - Date.now());
  const wait = Math.floor(Math.min((misses >= SLOW_AFTER ? SLOW_WAIT_MS : SPEECH_WAIT_MS) + playing, MAX_PIECE_MS, (ctx.speechUntil ?? Infinity) - Date.now())); // AbortSignal.timeout takes whole numbers only
  if (wait <= 0) return null;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(wait)]);
  const { hosts, first } = speechSwitch(ctx.env);
  let reason = 'failed';
  for (let attempt = 1; attempt <= SPEECH_TRIES; attempt++) {
    let failure = null;
    const make = async (url, stop) => {
      let error;
      const sound = await synthesize({ ...ctx, signal: stop, speechHost: hosts.get(url), speechLimitMs: wait, onSpeechError: e => { error = e; } }, text);
      if (!sound) throw Object.assign(error || new Error('No sound.'), { busy: error?.httpStatus === 503 });
      return { sound, playMs: playMs(sound) };
    };
    const audio = await first(make, { signal, hedgeMs: Math.max(HEDGE_MS, playing) }).then(result => result.sound, error => { failure = error; return null; });
    ctx.signal.throwIfAborted();
    if (audio) { missedSpeech.delete(ctx.env); return audio; }
    if (signal.aborted) { reason = 'timeout'; break; }
    if (!failure || !brief(failure)) break;
    reason = failure.httpStatus === 503 ? 'busy' : 'unreachable';
    if (attempt < SPEECH_TRIES) await new Promise(resolve => setTimeout(resolve, SPEECH_RETRY_MS));
    ctx.signal.throwIfAborted();
  }
  missedSpeech.set(ctx.env, { count: misses + 1, until: Date.now() + SLOW_FOR_MS });
  console.error(JSON.stringify({ event: 'jose_speech', status: 'failed', reason })); // no words, no caller
  return null;
}

// Speak a reply in short pieces, in order, so audio starts quickly. A failed piece ends the server's speech there. The words that
// were not spoken come back as "unspoken", so the page can finish the reply with the device's own voice.
// Returns { sent, complete, unspoken }.
// The next piece is asked for as soon as one is ready, so the voice computer does not wait for "before".
export async function synthesizeStream(ctx, text, onChunk, { before } = {}) {
  const pieces = shortPieces(text);
  const speech = ctx.speech ||= { playsUntil: 0 }; // shared by all sentences of one reply
  const leave = new AbortController();
  const make = i => {
    const job = speakPiece({ ...ctx, speech, signal: AbortSignal.any([ctx.signal, leave.signal]) }, pieces[i]);
    job.catch(() => {}); // awaited below, or no longer wanted
    return job;
  };
  try {
    let job = pieces.length ? make(0) : null;
    for (let i = 0; i < pieces.length; i++) {
      const audio = await job;
      ctx.signal.throwIfAborted();
      if (audio) {
        speech.playsUntil = Math.max(Date.now(), speech.playsUntil) + playMs(audio);
        if (i + 1 < pieces.length) job = make(i + 1);
      }
      await before?.();
      if (!audio) return { sent: i, complete: false, unspoken: pieces.slice(i).join(' ') };
      onChunk({ seq: i, text: pieces[i], audio });
    }
    return { sent: pieces.length, complete: true, unspoken: '' };
  } finally { leave.abort(); }
}

// Feed model sentences into speech as they arrive. One piece reaches the service at a time; later sentences cannot overtake it
// or create an unbounded service queue.
export function createSpeechStream(ctx, onChunk, { before } = {}) {
  const controller = new AbortController();
  const speechCtx = { ...ctx, get speechUntil() { return ctx.speechUntil; }, signal: AbortSignal.any([ctx.signal, controller.signal]) };
  let chain = Promise.resolve(), sent = 0, complete = true, unspoken = '', failure = null, stopped = false;
  let started = null, firstMs = null;
  return {
    push(text) {
      if (stopped) return;
      started ??= performance.now();
      chain = chain.then(async () => {
        if (stopped) return;
        if (!complete) { unspoken += ' ' + text; return; }
        const result = await synthesizeStream(speechCtx, text, chunk => {
          if (stopped) return;
          firstMs ??= Math.round(performance.now() - started);
          onChunk({ ...chunk, seq: sent++ });
        }, { before });
        complete = result.complete;
        unspoken = result.unspoken;
      }).catch(error => { failure = error; complete = false; });
    },
    async finish() {
      await chain;
      if (failure) throw failure;
      return { audio: null, audioChunks: sent, audioComplete: complete, ...(unspoken && { unspoken: unspoken.trim() }), ttsFirstMs: firstMs,
        ttsMs: started == null ? null : Math.round(performance.now() - started) };
    },
    cancel() { stopped = true; controller.abort(); },
  };
}
