import { loadDirectory, resolveActor, slackAdmins } from './lib/users.mjs';
import { addressIn, deskRead, deskRequest, projectIn } from './lib/jose-desk-read.mjs';
import { dashboardAccess, marketplaceIdentity } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { askVoice, warmVoiceInstructions } from './lib/voice/brain.mjs';
import { createSpeechStream, isNoiseTranscript, readBody, reason, reasoningProviders, speechModes, synthesize, synthesizeStream, transcribe, ttsConfig, ttsStreaming } from './lib/voice/providers.mjs';
import { detectIntent, EXTRACT_INSTRUCTION, followUpIntent, joseDesk } from './lib/jose-desk.mjs';
import { charge, digest, fault, issueKey, limit, linkedIdentity, nonce, origin, safeEqual, signLaunch, stateStore, update } from './lib/voice/state.mjs';

const running = new Map();
const maxAudio = 44 + 16000 * 2 * 12;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const presets = ['today', 'wtd', 'mtd', '30d', 'ytd'];
const invalidSession = () => fault(401, 'Voice session expired or ended. Reconnect to continue.');

function launchIdentity(env, token) {
  const match = typeof token === 'string' && /^([\w-]{1,1024})\.([\w-]{43})$/.exec(token);
  if (!match || !env.SLACK_SIGNING_SECRET || !safeEqual(Buffer.from(match[2], 'base64url'), signLaunch(env, match[1]))) throw invalidSession();
  const launch = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  if (launch.expires <= Date.now() || !Number.isSafeInteger(launch.expires) || !/^[a-f0-9]{64}$/.test(launch.id)) throw invalidSession();
  const identity = linkedIdentity(env, launch.slackId);
  if (!identity) throw invalidSession();
  return { identity, slackId: launch.slackId, launchId: launch.id };
}

function assertSession(session, env) {
  if (!session || session.ended || session.expires <= Date.now()) throw invalidSession();
  if (session.slackId && linkedIdentity(env, session.slackId)?.userId !== session.userId) throw invalidSession();
  if (session.userId && !marketplaceIdentity(session, env)) throw invalidSession();
  if (session.dashboard && session.dashboard !== digest(env.DASHBOARD_KEY || '')) throw invalidSession();
  return session;
}

// Jose actions by voice: change orders, estimates and texts. The pending preview lives in the session.
export function voiceAccess(session, env, directory) {
  if (session.dashboard) return { admin: true, mailbox: true };
  const access = marketplaceIdentity(session, env);
  if (!access) return { admin: false, mailbox: false };
  // Only signed, still-linked Slack sessions may use the existing Slack admin allowlist.
  // Marketplace-only sessions retain their own permissions. Desk writes are further narrowed by resolveActor.
  const slackId = session.slackId;
  const linked = slackId && linkedIdentity(env, slackId)?.userId === session.userId;
  const slackAdmin = linked && slackAdmins(directory, env).includes(slackId.split(':')[1]);
  return { ...access, admin: Boolean(access.admin || slackAdmin) };
}
// Extraction only picks the job and the change out of the sentence, and Jose reads the result back before anything is written.
// A slow provider is not worth waiting for: past this budget Jose falls back to its pattern matching.
const voiceExtract = ctx => async text => {
  const quick = { ...ctx, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(limit(ctx.env, 'VOICE_EXTRACT_TIMEOUT_MS', 2500, 6000))]) };
  const { answer } = await reason(quick, [{ role: 'system', content: EXTRACT_INSTRUCTION }, { role: 'user', content: text }]);
  const raw = answer.replace(/^```(?:json)?\s*|\s*```$/g, '');
  return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
};

// While Jose works (Desk calls take a second or two), the caller hears a short acknowledgement instead of silence.
// Only said when the work really is slow: not for a refusal, an explainer or a cancel.
// Several ways to say each acknowledgement, so Jose does not repeat himself. rotating() never says the same line twice
// in a row. ackFor takes the picker as an option and defaults to the first line, which keeps it deterministic.
const ACKS = {
  pull: ['Let me pull that up.', 'One sec, pulling that up.', 'Pulling that up now.', 'Give me a second.', 'Let me take a look.'],
  check: ['Let me check.', 'Checking now.', 'One moment, checking.', 'Let me look into that.'],
  go: ['On it.', 'Doing that now.', 'Got it, working on it.', 'Sure, one sec.'],
};
const lastAck = new Map();
export function rotating(lines) {
  const last = lastAck.get(lines);
  const options = lines.filter(line => line !== last);
  const line = options[Math.floor(Math.random() * options.length)] ?? lines[0];
  lastAck.set(lines, line);
  return line;
}
const CONFIRM = /^\s*(?:confirm|yes[, ]+confirm)[.!]?\s*$/i;
export function ackFor(text, { lookup = null, pending = null, context = null, now = Date.now(), pick = lines => lines[0] } = {}) {
  if (lookup) return lookup.flow || lookup.unsupported || lookup.choicesPending ? '' : pick(ACKS.check);
  if (pending && pending.expires > now && CONFIRM.test(text)) return pick(ACKS.go);
  const intent = detectIntent(text) || followUpIntent(text, context, now);
  if (!intent || intent === 'send') return '';
  return intent === 'lookup' || intent === 'texts' ? pick(ACKS.check) : pick(ACKS.go);
}

function validateWav(wav) {
  if (wav.length < 44 + 3200 || wav.length % 2 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== 16000 || wav.readUInt32LE(28) !== 32000 || wav.readUInt16LE(32) !== 2 ||
      wav.readUInt16LE(34) !== 16 || wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) {
    throw fault(400, 'Expected 16 kHz mono PCM audio.');
  }
}

async function begin(request, body, env, store, openStore) {
  const launch = body.launch ? launchIdentity(env, body.launch) : null;
  const identity = launch?.identity || dashboardAccess(request, env);
  if (!identity) throw fault(401, 'Dashboard sign-in required.');
  if (!reasoningProviders(env).length || (env.MCP_KEY || '').length < 16) throw fault(503, 'Voice reasoning or MCP is not configured.');
  if (launch) {
    const claim = await store.setJSON('redeemed/' + launch.launchId, { at: Date.now() }, { onlyIfNew: true });
    if (!claim.modified) throw fault(409, 'This Slack link has already been used. Run /call-a2z again.');
  }
  await charge(store, env, 'session');
  const expires = Date.now() + limit(env, 'VOICE_SESSION_MINUTES', 10, 15) * 60000;
  const session = { expires, turns: [], active: null };
  if (identity.userId) {
    const { userId, companyId, activeLocation } = identity;
    Object.assign(session, { userId, companyId, activeLocation, slackId: launch?.slackId });
  } else {
    session.dashboard = digest(env.DASHBOARD_KEY);
  }
  const token = nonce();
  const saved = await store.setJSON('session/' + digest(token), session, { onlyIfNew: true });
  if (!saved.modified) throw fault(503, 'Unable to create voice session.');
  // Load the user directory now, so the first spoken turn does not pay for it.
  void loadDirectory({ env, openStore }).catch(() => {});
  void warmVoiceInstructions(env, openStore);
  return json({ token, expires, stt: speechModes(env), tts: ttsConfig(env) });
}

function turnInput(body) {
  if (!Array.isArray(body.history) || body.history.length > 6 || body.history.length % 2 ||
      body.history.some((item, i) => !item || item.role !== (i % 2 ? 'assistant' : 'user') ||
        typeof item.content !== 'string' || item.content.length > 1600)) throw fault(400, 'Invalid conversation history.');
  const history = body.history.map(({ role, content }) => ({ role, content }));
  if ((typeof body.text === 'string') === (typeof body.audio === 'string')) throw fault(400, 'Supply text or audio.');
  if (typeof body.text === 'string') {
    if (!body.text.trim() || body.text.length > 1000) throw fault(400, 'Invalid question.');
    return { text: body.text.trim(), history };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body.audio)) throw fault(400, 'Invalid audio.');
  const wav = Buffer.from(body.audio, 'base64');
  if (wav.length > maxAudio) throw fault(413, 'Audio is too long.');
  validateWav(wav);
  return { wav, history };
}

async function turn(request, body, env, store, key, fetchImpl, openStore, emit = null) {
  const { text, wav, history } = turnInput(body);
  const modes = speechModes(env);
  if (wav && !modes.some(mode => mode !== 'browser')) throw fault(503, 'Server transcription is unavailable.');
  const session = await update(store, key, current => {
    assertSession(current, env);
    if (current.turns.includes(body.id)) throw fault(409, 'This turn was already accepted. Send a new turn to continue.');
    if (current.turns.length >= limit(env, 'VOICE_SESSION_TURNS', 20, 60)) throw fault(429, 'Session turn limit reached.');
    return { ...current, turns: [...current.turns, body.id], active: body.id };
  });
  const controller = new AbortController();
  const runKey = key + '/' + body.id;
  running.set(runKey, controller);
  const remainingMs = Math.max(0, session.expires - Date.now());
  const signal = AbortSignal.any([controller.signal, request.signal, AbortSignal.timeout(Math.min(25000, remainingMs))]);
  const ctx = { env, signal, fetchImpl, openStore };
  async function currentTurn() {
    signal.throwIfAborted();
    const current = assertSession((await store.getWithMetadata(key, { type: 'json' }))?.data, env);
    if (current.active !== body.id) throw fault(409, 'Voice turn interrupted.');
  }
  // Spoken reply. With audioStream the pieces go out as events while the rest is made; otherwise one blob as before.
  const streamAudio = emit && body.speak === true && body.audioStream === true && ttsStreaming(env);
  let sentenceAudio = null;
  async function audioOut(answer) {
    if (body.speak !== true) return { audio: null };
    if (!streamAudio) return { audio: await synthesize(ctx, answer) };
    const started = performance.now();
    let firstMs = null;
    const { sent, complete } = await synthesizeStream(ctx, answer, chunk => {
      firstMs ??= Math.round(performance.now() - started);
      emit({ type: 'audio', kind: 'answer', ...chunk });
    }, { before: currentTurn });
    return { audio: null, audioChunks: sent, audioComplete: complete, ttsFirstMs: firstMs };
  }
  try {
    await charge(store, env, 'turn');
    await currentTurn();
    const started = performance.now();
    const transcriptionSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const transcript = text ?? await transcribe({ ...ctx, signal: transcriptionSignal }, wav, modes).catch(error => {
      signal.throwIfAborted();
      if (transcriptionSignal.aborted) throw fault(504, 'Speech transcription timed out. Try again.');
      throw fault(error.status || 502, 'Speech transcription failed. ' + (error.status === 429 ? 'Try again shortly.' : 'Try again or use text.'));
    });
    const sttMs = wav ? Math.round(performance.now() - started) : 0;
    if (!transcript || (wav && isNoiseTranscript(transcript))) return json({ transcript: '', answer: '', timings: { sttMs } });
    if (wav) emit?.({ type: 'transcript', text: transcript });
    await currentTurn();
    if (/^(?:hey[, ]+)?(?:jose[,!:.]?\s+)?can you hear me[?!.]*$/i.test(transcript)) {
      const answer = 'Yes, I received your words. What do you need?';
      if (streamAudio) emit({ type: 'answer', answer });
      const ttsStart = performance.now();
      const { audio, ...spoken } = await audioOut(answer);
      await currentTurn();
      return json({ answer, transcript, provider: 'jose', preset: presets.includes(body.preset) ? body.preset : 'mtd', audio, ...spoken,
        timings: { sttMs, mcpMs: 0, reasoningMs: 0, ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null } });
    }
    const directory = await loadDirectory({ env, openStore: ctx.openStore });
    const access = voiceAccess(session, env, directory);
    const who = resolveActor(access, env, directory);
    const operator = who.deskActor;
    const context = session.deskActor === operator ? session.deskContext : null;
    const lookup = operator && access.admin ? deskRequest(transcript, '', context) : null;
    const ack = emit ? ackFor(transcript, { pick: rotating, lookup, pending: session.deskActor === operator ? session.pending : null, context }) : '';
    if (ack) {
      emit({ type: 'ack', text: ack });
    }
    const deskStarted = performance.now();
    const read = options => deskRead(options, { env, fetchImpl, signal, actor: operator });
    const desk = lookup ? await read(lookup) : await joseDesk(transcript, (session.deskActor ?? null) === operator ? session.pending : null, {
      env, fetchImpl, signal, voice: true, actor: operator || 'dashboard key', actorName: 'Jose voice',
      access: who.deskAccess, extract: voiceExtract(ctx), scoped: Boolean(operator), lastState: context,
      resolveJob: operator ? (text, job) => {
        const query = addressIn(text) || job || projectIn(text);
        return read({ view: 'status', ...(query ? { query } : context?.jobId ? { jobId: context.jobId } : {}) });
      } : null,
    });
    if (desk) {
      await currentTurn();
      const deskMs = Math.round(performance.now() - deskStarted);
      const lookupMs = lookup ? deskMs : null;
      const storageStarted = performance.now();
      await update(store, key, current => ({ ...assertSession(current, env),
        pending: lookup && session.deskActor === operator ? current.pending : desk.pending || null,
        deskActor: operator,
        deskContext: lookup || desk.state ? desk.state : context,
      }));
      const storageMs = Math.round(performance.now() - storageStarted);
      if (streamAudio) emit({ type: 'answer', answer: desk.answer, deskLinks: desk.links });
      const ttsStart = performance.now();
      const { audio, ...spoken } = await audioOut(desk.answer);
      await currentTurn();
      return json({ answer: desk.answer, provider: 'jose', preset: presets.includes(body.preset) ? body.preset : 'mtd', transcript, audio, ...spoken,
        deskLinks: desk.links,
        timings: { sttMs, ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null,
          ...(lookup ? { lookupMs, modelMs: 0, storageMs } : { deskMs, storageMs }) } });
    }
    emit?.({ type: 'ack', text: rotating(ACKS.pull) });
    // Opt-in only: old clients and server TTS retain their existing response format.
    const textStream = emit && body.textStream === true && ttsConfig(env)?.engine === 'kokoro';
    if (streamAudio) sentenceAudio = createSpeechStream(ctx, chunk => emit({ type: 'audio', kind: 'answer', ...chunk }), { before: currentTurn });
    const result = await askVoice({ ...ctx, beforeReasoning: currentTurn,
      ...(textStream || sentenceAudio ? { onSentence: async text => {
        await currentTurn();
        if (sentenceAudio) sentenceAudio.push(text);
        else emit({ type: 'sentence', text });
      } } : {}),
    }, transcript, history, presets.includes(body.preset) ? body.preset : 'mtd');
    await currentTurn();
    if (sentenceAudio) {
      emit({ type: 'answer', answer: result.answer });
      const { ttsMs, ...spoken } = await sentenceAudio.finish();
      await currentTurn();
      return json({ ...result, transcript, ...spoken, timings: { ...result.timings, sttMs, ttsMs } });
    }
    const ttsStart = performance.now();
    const { audio, ...spoken } = await audioOut(result.answer);
    await currentTurn();
    return json({ ...result, transcript, audio, ...spoken, timings: { ...result.timings, sttMs, ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null } });
  } catch (error) {
    if (controller.signal.aborted || request.signal.aborted) throw fault(409, 'Voice turn interrupted.');
    if (signal.aborted && !error.status) throw fault(504, 'Voice turn timed out.');
    throw error;
  } finally {
    sentenceAudio?.cancel();
    running.delete(runKey);
  }
}

const failureOf = error => ({ status: error instanceof SyntaxError ? 400 : error.status || 503,
  error: error instanceof SyntaxError ? 'Invalid JSON.' : error.status ? error.message : 'Voice temporarily unavailable.' });

// Same turn, sent as newline-delimited JSON events as it goes: transcript, ack, then the result (or an error).
// The caller opts in with { stream: true }. Without it nothing changes.
function streamTurn(request, body, env, store, key, fetchImpl, openStore) {
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      const emit = event => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')); } catch { closed = true; }
      };
      try {
        const response = await turn(request, body, env, store, key, fetchImpl, openStore, emit);
        emit({ type: 'result', ...(await response.json()) });
      } catch (error) {
        emit({ type: 'error', ...failureOf(error) });
      } finally {
        closed = true;
        try { controller.close(); } catch { /* the caller already left */ }
      }
    },
    cancel() { closed = true; },
  });
  return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
}

export async function voice(request, { env = process.env, store, fetchImpl = fetch, voiceOrigin, openStore } = {}, isAsk = false) {
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  if (env.VOICE_ENABLED !== '1') return json({ error: 'Call Jose is disabled.' }, 503);
  try {
    if (request.headers.get('origin') !== (voiceOrigin ?? origin(env))) throw fault(403, 'Unapproved voice origin.');
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw fault(415, 'Expected JSON.');
    const body = JSON.parse(await readBody(request, isAsk ? 550000 : 4096));
    if (!body || typeof body !== 'object') throw fault(400, 'Invalid request.');
    if (isAsk ? body.action !== 'turn' : !['prepare', 'start', 'resume', 'end', 'cancel'].includes(body.action)) throw fault(400, 'Invalid voice action.');
    // Authenticate configuration discovery without redeeming the Slack link, opening a session,
    // reading business data, or charging quotas. This lets the browser warm speech before Start.
    if (body.action === 'prepare') {
      if (!(body.launch ? launchIdentity(env, body.launch)?.identity : dashboardAccess(request, env))) throw fault(401, 'Dashboard sign-in required.');
      return json({ tts: ttsConfig(env) });
    }
    store ||= stateStore(env);
    if (body.action === 'start') return await begin(request, body, env, store, openStore);
    const token = request.headers.get('x-a2z-voice') || '';
    if (!issueKey.test(token)) throw invalidSession();
    const key = 'session/' + digest(token);
    if (body.action === 'resume') {
      const { expires } = assertSession((await store.getWithMetadata(key, { type: 'json' }))?.data, env);
      return json({ expires, stt: speechModes(env), tts: ttsConfig(env) });
    }
    if (body.action !== 'end' && !uuid.test(body.id || '')) throw fault(400, 'Invalid turn ID.');
    if (body.action === 'turn') return body.stream === true ? streamTurn(request, body, env, store, key, fetchImpl, openStore) : await turn(request, body, env, store, key, fetchImpl, openStore);
    await update(store, key, session => {
      assertSession(session, env);
      if (body.action === 'end') return { ...session, ended: true, active: null };
      return session.active === body.id ? { ...session, active: null } : session;
    });
    if (body.action === 'cancel') running.get(key + '/' + body.id)?.abort();
    else for (const [id, controller] of running) {
      if (id.startsWith(key + '/')) controller.abort();
    }
    return json({ ok: true });
  } catch (error) {
    const failure = failureOf(error);
    return json({ error: failure.error }, failure.status);
  }
}

export default (request, context) => voice(request, context);
export const config = { path: '/api/voice' };
