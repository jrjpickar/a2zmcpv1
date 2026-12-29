import { acceptsWorker, signWorker } from './worker-auth.mjs';
import { markSlackRequest } from './slack-request-capability.mjs';
import { issueAdminLink } from './admin-session.mjs';
import { loadDirectory, slackAdmins, slackAllowed, UNLINKED_SLACK } from './users.mjs';
import { readPrefs, savePrefs } from './person-prefs.mjs';
// JARVIS in Slack: one bot user ("JARVIS") you can DM or @mention. Everything runs through the same JARVIS
// handlers as the dashboard, so lessons, company memory, bots, delegation, Gemini and plans are shared.
// Env: SLACK_BOT_TOKEN (xoxb-), SLACK_SIGNING_SECRET, SLACK_ALLOWED_USERS (comma list of Slack member IDs; optional once the
// user directory in lib/users.mjs lists Slack IDs, then env-only users are read only and unlinked),
// SLACK_BRIEFING_CHANNEL (optional channel ID for the weekday briefing). DASHBOARD_KEY must be set (internal calls use it).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createJarvisHandler } from '../jarvis.mjs';
import { createJarvisMemoryHandler } from '../jarvis-memory.mjs';
import { createExecuteHandler } from '../jarvis-execute.mjs';
import { openJarvisStore } from './jarvis-store.mjs';

const fail = message => Object.assign(new Error(message), { slack: true });
const safeEqual = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function slackSettings(env = process.env) {
  const token = env.SLACK_BOT_TOKEN?.trim(), secret = env.SLACK_SIGNING_SECRET?.trim();
  const allowed = (env.SLACK_ALLOWED_USERS || '').split(/[\s,]+/).map(id => id.trim()).filter(id => /^[UW][A-Z0-9]{2,20}$/.test(id));
  return { token, secret, allowed, briefingChannel: env.SLACK_BRIEFING_CHANNEL?.trim() || '', ready: Boolean(token && secret && allowed.length) };
}

// Slack request signing v0. Rejects requests older than 5 minutes (replay protection).
export function verifySlack(headers, body, secret, now = Date.now()) {
  const stamp = headers.get('x-slack-request-timestamp') || '', signature = headers.get('x-slack-signature') || '';
  if (!secret || !/^\d+$/.test(stamp) || Math.abs(now / 1000 - Number(stamp)) > 300) return false;
  const expected = 'v0=' + createHmac('sha256', secret).update('v0:' + stamp + ':' + body).digest('hex');
  return safeEqual(expected, signature);
}
// The events endpoint hands work to the background worker with this signature (no extra secret to manage). It holds the time and lasts 5 minutes.
export const workerSignature = (secret, body, now) => signWorker(secret, 'slack', body, now);
export const verifyWorker = (secret, body, signature, now) => acceptsWorker(secret, 'slack', body, signature, now);

export async function slackApi(token, method, payload, fetchImpl = fetch) {
  const response = await fetchImpl('https://slack.com/api/' + method, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.ok && !['already_reacted', 'no_reaction'].includes(data.error)) throw fail('Slack ' + method + ' failed: ' + (data.error || response.status));
  return data;
}

// Markdown from the agents to Slack mrkdwn.
export function toSlack(text) {
  return String(text || '').replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,6}\s+(.+)$/gm, '*$1*').replace(/^\s*[-*]\s+/gm, '• ').slice(0, 3900);
}

const AGENT_PREFIX = { research: 'research', jarvis: 'main', jose: 'main', main: 'main', email: 'email', mail: 'email', systems: 'systems', kpi: 'systems', kpis: 'systems',
  dev: 'build', development: 'build', build: 'build', qc: 'qc', gemini: 'gemini', cloudflare: 'cloudflare', workers: 'cloudflare', 'workers ai': 'cloudflare', llama: 'cloudflare' };
export const HELP = [
  '*JARVIS in Slack*',
  '• Just ask. JARVIS hands it to the right agent.',
  '• Talk to one agent: `email:`, `systems:`, `dev:`, `qc:`, `gemini:`, `workers:` or a bot name, then your message.',
  '• `remember: ...` saves a note just for you. Admins: `remember for all agents: ...` (company memory).',
  '• Make me yours, in a DM: `about me: ...`, `my style: ...`, `my settings`.',
  '• React :+1: or :-1: on a reply to rate it. JARVIS learns from it.',
  '• `run plan` runs the last Development plan in the sandbox. Nothing touches production.',
  '• DM `admin link` for a temporary A2Z dashboard session if enabled for your Slack account.',
  '• `new chat` starts fresh. `help` shows this.',
].join('\n');

// "systems: how are wins?" -> { role: 'systems', prompt: 'how are wins?' }. Leaves "remember:" alone.
export function parseMessage(text, bots = []) {
  const clean = String(text || '').replace(/<@[A-Z0-9]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
  const lower = clean.toLowerCase();
  if (/^(?:admin link|(?:send me |give me )?(?:an? |the )?(?:full perms|full permissions|admin|connections) link)[.!?]*$/.test(lower)) return { command: 'admin-link' };
  if (/^(help|\?)$/.test(lower)) return { command: 'help' };
  if (/^(?:show )?my settings[.!?]*$/.test(lower)) return { command: 'my-settings' };
  if (/^clear my settings[.!]*$/.test(lower)) return { command: 'clear-settings' };
  const forget = /^forget (?:note )?#?(\d{1,2})[.!]*$/.exec(lower);
  if (forget) return { command: 'forget-note', number: Number(forget[1]) };
  const mine = /^(about me|my style)\s*:\s*([\s\S]*)$/i.exec(clean);
  if (mine) return { command: 'set-preference', field: mine[1].toLowerCase() === 'about me' ? 'about' : 'style', text: mine[2].trim() };
  if (/^(new chat|reset|start over)$/.test(lower)) return { command: 'new' };
  if (/^run (the )?plan$/.test(lower)) return { command: 'run' };
  const match = /^([a-z][a-z0-9 -]{1,40}?)\s*:\s*([\s\S]+)$/i.exec(clean);
  if (match) {
    const key = match[1].trim().toLowerCase();
    if (AGENT_PREFIX[key]) return { role: AGENT_PREFIX[key], prompt: match[2].trim() };
    const bot = bots.find(item => item.name.toLowerCase() === key || item.id === key);
    if (bot) return { role: bot.id, prompt: match[2].trim() };
  }
  return { role: 'main', prompt: clean };
}

// Internal calls into the JARVIS handlers, authenticated with the dashboard key like the dashboard itself.
// slackUser names the sender so JARVIS resolves them to their universal user ID.
function internal(env, path, body, method = 'POST', slackUser = '') {
  const origin = 'https://jarvis.internal';
  const headers = { origin, 'content-type': 'application/json', 'x-a2z-key': env.DASHBOARD_KEY || '', ...(slackUser ? { 'x-a2z-slack-user': slackUser } : {}) };
  const request = new Request(origin + path, { method, headers, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  return markSlackRequest(request, slackUser);
}
async function callHandler(handler, request) {
  const response = await handler(request);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw fail(data.error || 'JARVIS request failed (HTTP ' + response.status + ').');
  return data;
}

export function createSlackWorker({ env = process.env, fetchImpl = fetch, openStore = () => openJarvisStore(env),
  jarvis = createJarvisHandler({ env, fetchImpl, openStore }), memory = createJarvisMemoryHandler({ env, fetchImpl, openStore }), execute = createExecuteHandler({ env, openStore }) } = {}) {
  const { token } = slackSettings(env);
  const api = (method, payload) => slackApi(token, method, payload, fetchImpl);
  const keyFor = (...parts) => 'slack/' + createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 32);
  const readJSON = async (store, key, fallback) => (await store.getWithMetadata(key))?.data ?? fallback;

  // "my settings", "about me: ...", "my style: ...", "forget 2": each person edits only their own record.
  async function personalSettings(store, slackUser, request) {
    const person = (await loadDirectory({ env, openStore, strict: true })).userBySlack(slackUser);
    if (!person) return UNLINKED_SLACK;
    try {
      if (request.command === 'set-preference') {
        await savePrefs(store, person.uid, { [request.field]: request.text });
        const label = request.field === 'about' ? 'what you told me about you' : 'how you like answers';
        return (request.text ? 'Saved ' : 'Cleared ') + label + '. DM `my settings` to see everything.';
      }
      const prefs = await readPrefs(store, person.uid);
      if (request.command === 'clear-settings') {
        await savePrefs(store, person.uid, { about: '', style: '', removeNotes: prefs.notes.map(note => note.id) });
        return 'Cleared. I kept nothing personal except your name.';
      }
      if (request.command === 'forget-note') {
        const note = prefs.notes[request.number - 1];
        if (!note) return 'There is no note ' + request.number + '. DM `my settings` to see the numbers.';
        await savePrefs(store, person.uid, { removeNotes: [note.id] });
        return 'Forgotten: ' + note.text;
      }
      return ['*Your Jose settings, ' + person.name + '*' + (prefs.enabled === false ? ' (turned off by an admin)' : ''),
        '*About you:* ' + (prefs.about || 'nothing yet. Try `about me: I run the demo crews in Orange County`'),
        '*How you like answers:* ' + (prefs.style || 'nothing yet. Try `my style: short, in Spanish`'),
        prefs.notes.length ? '*Notes*\n' + prefs.notes.map((note, index) => (index + 1) + '. ' + note.text).join('\n') + '\nRemove one with `forget 1`.' : '*Notes:* none yet. Try `remember: my yard is in Costa Mesa`',
        '_Only your answers use these. The A2Z admin can see and change them. `clear my settings` removes them all._'].join('\n').slice(0, 3800);
    } catch (error) {
      return error instanceof RangeError ? error.message.replace('"about"', '`about me`').replace('"style"', '`my style`') : 'I could not reach your settings. Try again in a minute.';
    }
  }

  async function handleMessage(event) {
    const store = await openStore();
    const dm = event.channel_type === 'im';
    // Replies always land in a Slack thread under the message, DMs included. A DM keeps one JARVIS chat across its
    // Slack threads, so a new top-level message still has the job, pending draft and confirm from the last one.
    const thread = event.thread_ts || event.ts;
    const convKey = keyFor('conv', event.user, event.channel, dm ? 'dm' : thread);
    const conv = await readJSON(store, convKey, { threads: {}, plan: null });
    const say = text => api('chat.postMessage', { channel: event.channel, text: toSlack(text), ...(thread ? { thread_ts: thread } : {}), unfurl_links: false, unfurl_media: false });
    if (parseMessage(event.text).command === 'admin-link') {
      if (!dm) return say('Request the admin link in a DM.');
      if (!slackAdmins(await loadDirectory({ env, openStore, strict: true }), env).includes(event.user)) return say('Admin links are unavailable for this Slack account.');
      const { link, error } = await issueAdminLink(store, env, event.user);
      return say(error || '<' + link + '|Open JARVIS Admin> · One use, expires in five minutes.');
    }
    const personal = parseMessage(event.text);
    if (['my-settings', 'clear-settings', 'forget-note', 'set-preference'].includes(personal.command)) {
      if (!dm) return say('Your settings are private. Send me that in a DM.');
      return say(await personalSettings(store, event.user, personal));
    }
    // Personal chat, memory, bots and plans can contain private information.
    if (!dm) return say(personal.command === 'help' ? HELP : 'Send me a DM to use your personal Jose chat.');
    let bots = [];
    try { bots = (await callHandler(memory, internal(env, '/api/jarvis-memory?role=main', null, 'GET', event.user))).bots || []; } catch { /* bots are optional */ }
    const parsed = parseMessage(event.text, bots);
    if (parsed.command === 'help' || (!parsed.command && !parsed.prompt)) return say(HELP);
    if (parsed.command === 'new') { await store.setJSON(convKey, { threads: {}, plan: null }); return say('Fresh start. Ask me anything.'); }
    if (parsed.command === 'run') {
      const directory = await loadDirectory({ env, openStore, strict: true });
      if (!slackAdmins(directory, env).includes(event.user)) return say('Administrator access is required to run a plan.');
      if (!conv.plan) return say('No plan to run yet. Ask `dev:` for a change first.');
      const result = await callHandler(execute, internal(env, '/api/jarvis-execute', { action: 'run', plan: conv.plan.plan, planHash: conv.plan.planHash, preset: 'mtd' }));
      const checks = result.checks || [];
      return say('*Sandbox ' + result.outcome + '.* ' + checks.filter(c => c.ok).length + ' of ' + checks.length + ' checks passed. Applied to production: no.'
        + (result.error ? '\n' + result.error : '') + checks.filter(c => !c.ok).map(c => '\n• ' + c.check + ': ' + c.detail).join(''));
    }
    await api('reactions.add', { channel: event.channel, timestamp: event.ts, name: 'eyes' }).catch(() => {});
    const body = { role: parsed.role, prompt: parsed.prompt.slice(0, 1000), preset: 'mtd' };
    const threadId = conv.threads[parsed.role];
    if (threadId) body.threadId = threadId; else body.newThread = true;
    let data;
    try {
      try { data = await callHandler(jarvis, internal(env, '/api/jarvis', body, 'POST', event.user)); }
      catch (error) {
        if (!threadId || !/Chat not found/.test(error.message)) throw error;
        delete body.threadId; body.newThread = true;
        data = await callHandler(jarvis, internal(env, '/api/jarvis', body, 'POST', event.user));
      }
    } catch (error) {
      await api('reactions.remove', { channel: event.channel, timestamp: event.ts, name: 'eyes' }).catch(() => {});
      return say(':warning: ' + error.message);
    }
    if (data.threadId) conv.threads[parsed.role] = data.threadId;
    if (data.plan && data.planHash) conv.plan = { plan: data.plan, planHash: data.planHash };
    await store.setJSON(convKey, conv);
    const via = (data.trace || []).filter(id => id !== parsed.role && id !== 'execute');
    const names = { main: 'JARVIS', email: 'Email', systems: 'Systems', build: 'Development', qc: 'QC', gemini: 'Gemini', cloudflare: 'Workers AI' };
    const footer = [via.length ? '_via ' + via.map(id => names[id] || bots.find(b => b.id === id)?.name || id).join(' > ') + '_' : '',
      data.plan && data.planHash ? '_Plan ready. QC ' + (data.approved ? 'approved' : 'did not approve') + ' it. Reply `run plan` to test it in the sandbox._' : ''].filter(Boolean).join('\n');
    // Everyone in a channel can read the reply, so an answer from the sender's own mailbox is given only in a DM.
    const posted = await say(!dm && data.privateMail ? 'That answer comes from your own mailbox, so I only give it in a DM. For another topic here, start with `new chat`.' : (data.answer || 'No answer.') + (footer ? '\n\n' + footer : ''));
    await api('reactions.remove', { channel: event.channel, timestamp: event.ts, name: 'eyes' }).catch(() => {});
    if (posted?.ts && data.messageId && data.threadId) {
      await store.setJSON(keyFor('msg', event.channel, posted.ts), { role: data.agent && parsed.role === 'main' ? parsed.role : parsed.role, threadId: data.threadId, messageId: data.messageId });
    }
  }

  async function handleReaction(event) {
    const rating = /^(\+1|thumbsup)(::skin-tone-\d)?$/.test(event.reaction) ? 1 : /^(-1|thumbsdown)(::skin-tone-\d)?$/.test(event.reaction) ? -1 : 0;
    if (!rating || event.item?.type !== 'message') return;
    const store = await openStore();
    const link = await readJSON(store, keyFor('msg', event.item.channel, event.item.ts), null);
    if (!link) return;
    await callHandler(memory, internal(env, '/api/jarvis-memory', { role: link.role, action: 'feedback', threadId: link.threadId, messageId: link.messageId, rating }, 'POST', event.user));
    await api('reactions.add', { channel: event.item.channel, timestamp: event.item.ts, name: rating > 0 ? 'brain' : 'memo' }).catch(() => {});
  }

  return async function work(event) {
    if (!token || !event) return;
    // Only directory users with a Slack ID, or people in SLACK_ALLOWED_USERS, can use JARVIS.
    if (!slackAllowed(await loadDirectory({ env, openStore, strict: true }), env).includes(event.user)) return;
    if (event.type === 'reaction_added') return handleReaction(event);
    if (event.type === 'app_mention' || (event.type === 'message' && event.channel_type === 'im' && !event.subtype && !event.bot_id)) return handleMessage(event);
  };
}

// Weekday briefing into SLACK_BRIEFING_CHANNEL.
export async function postBriefing({ env = process.env, fetchImpl = fetch, jarvis = createJarvisHandler({ env, fetchImpl }) } = {}) {
  const { token, briefingChannel } = slackSettings(env);
  if (!token || !briefingChannel) return { skipped: true };
  const data = await callHandler(jarvis, internal(env, '/api/jarvis', { role: 'systems', preset: 'mtd',
    prompt: 'Morning briefing for Slack. One short line each for: headline, leads, proposals, wins, pipelines, labor, workforce, runway, system health. Then the top 3 actions for today. Use numbers.' }));
  await slackApi(token, 'chat.postMessage', { channel: briefingChannel, text: toSlack(':sunrise: *A2Z morning briefing*\n' + (data.answer || '')), unfurl_links: false }, fetchImpl);
  return { posted: true };
}
