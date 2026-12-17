import { createHmac } from 'node:crypto';
import { json } from './lib/http.mjs';
import { digest, linkedIdentity, origin, safeEqual, signLaunch } from './lib/voice/state.mjs';
import { readBody } from './lib/voice/providers.mjs';
import { loadDirectory } from './lib/users.mjs';

const reply = text => json({ response_type: 'ephemeral', text, unfurl_links: false, unfurl_media: false });

// Shared by the Netlify slash command endpoint and Slack Socket Mode on the VM (server/slack-socket.mjs).
// fields: Slack slash command fields (command, api_app_id, team_id, user_id). id: unique per invocation (64 hex).
export function voiceLaunchText(env, fields, { expires, id, now = Date.now(), directory = null }) {
  if (env.VOICE_ENABLED !== '1' || !env.SLACK_SIGNING_SECRET || !env.VOICE_SLACK_APP_ID) return 'Call Jose is not enabled on this server.';
  const slackId = fields.team_id + ':' + fields.user_id;
  if (fields.command !== '/call-a2z' || fields.api_app_id !== env.VOICE_SLACK_APP_ID ||
      !/^T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(slackId) || !linkedIdentity(env, slackId, directory)) {
    return 'This Slack account is not linked to an authorized A2Z account.';
  }
  if (expires <= now) return 'This command expired. Run /call-a2z again.';
  // A replay produces the same token. Only one redemption can create its session.
  const payload = Buffer.from(JSON.stringify({ slackId, expires, id })).toString('base64url');
  const token = payload + '.' + signLaunch(env, payload).toString('base64url');
  return '<' + origin(env) + '/voice.html#launch=' + token + '|Open Call Jose> · Expires in up to 2 minutes.';
}

export default async (request, { env = process.env, now = Date.now(), openStore } = {}) => {
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  if (env.VOICE_ENABLED !== '1' || !env.SLACK_SIGNING_SECRET || !env.VOICE_SLACK_APP_ID) return json({ error: 'Unavailable' }, 503);
  const timestamp = request.headers.get('x-slack-request-timestamp') || '';
  const signature = request.headers.get('x-slack-signature') || '';
  if (!/^\d{10}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300 || !/^v0=[a-f0-9]{64}$/.test(signature)) {
    return json({ error: 'Invalid Slack signature' }, 401);
  }
  try {
    const body = await readBody(request, 8192);
    const expected = createHmac('sha256', env.SLACK_SIGNING_SECRET).update('v0:' + timestamp + ':').update(body).digest();
    if (!safeEqual(Buffer.from(signature.slice(3), 'hex'), expected)) return json({ error: 'Invalid Slack signature' }, 401);
    const params = new URLSearchParams(body.toString('utf8'));
    return reply(voiceLaunchText(env, Object.fromEntries(params), { expires: Number(timestamp) * 1000 + 120000, id: digest(signature), now,
      directory: await loadDirectory({ env, openStore }).catch(() => null) }));
  } catch (error) {
    return json({ error: 'Slack voice unavailable' }, error.status || 503);
  }
};
export const config = { path: '/api/slack/voice' };
