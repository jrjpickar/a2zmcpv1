import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createSlackWorker } from '../netlify/functions/lib/slack.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { dashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { createAdminSessionHandler } from '../netlify/functions/admin-session.mjs';
import { startSlackSocket } from '../server/slack-socket.mjs';

test('Slack admin links are DM-only, allowlisted, and single-use', async () => {
  const origin = 'https://ops.a2z.test';
  const env = { DASHBOARD_KEY: 'test-dashboard-key-at-least-24', A2Z_ADMIN_ORIGIN: origin,
    SLACK_ALLOWED_USERS: 'U123,U456', A2Z_SLACK_ADMIN_USERS: 'U123', SLACK_BOT_TOKEN: 'fixture', SLACK_SIGNING_SECRET: 'fixture-slack-secret' };
  const store = memoryAdapter();
  const openStore = async () => store;
  const sent = [];
  const worker = createSlackWorker({ env, openStore, fetchImpl: async (_, init) => {
    sent.push(JSON.parse(init.body)); return Response.json({ ok: true });
  } });
  await worker({ type: 'app_mention', user: 'U123', channel: 'C1', channel_type: 'channel', text: 'admin link' });
  assert.match(sent.at(-1).text, /in a DM/);
  await worker({ type: 'message', user: 'U456', channel: 'D1', channel_type: 'im', text: 'admin link' });
  assert.match(sent.at(-1).text, /unavailable/);
  await worker({ type: 'message', user: 'U123', channel: 'D1', channel_type: 'im', text: 'admin link' });
  const ticket = sent.at(-1).text.match(/#ticket=([^|]+)/)[1];
  assert.equal(sent.at(-1).unfurl_links, false);
  const handler = createAdminSessionHandler({ env, openStore });
  const redeem = () => handler(new Request(origin + '/api/admin-session', { method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'redeem', token: ticket }),
  }));
  const results = await Promise.all([redeem(), redeem()]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 403]);
  const cookie = results.find(response => response.ok).headers.get('set-cookie');
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict/);
  assert.equal(dashboardAccess(new Request(origin, { headers: { cookie: cookie.split(';')[0] } }), env).admin, true);
});

test('Slack Socket Mode acknowledges /call-a2z with a private launch link', async t => {
  const ready = new EventEmitter();
  let socket;
  class FakeSocket extends EventEmitter {
    constructor() { super(); socket = this; ready.emit('socket'); this.sent = []; }
    send(message) { this.sent.push(JSON.parse(message)); }
    terminate() {}
  }
  const env = { SLACK_APP_TOKEN: 'fixture', SLACK_SIGNING_SECRET: 'fixture-secret', VOICE_SLACK_APP_ID: 'A99',
    VOICE_ENABLED: '1', VOICE_ORIGIN: 'https://a2zmcpv1.netlify.app', VOICE_SLACK_LINKS: '{"T01:U01":"ghl-user"}',
    GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user',
    GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345' };
  const stop = startSlackSocket({ env, WebSocketImpl: FakeSocket,
    fetchImpl: async () => Response.json({ ok: true, url: 'wss://test.slack.com/fixture' }),
  });
  t.after(stop);
  await once(ready, 'socket');
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'slash_commands', envelope_id: 'e1',
    payload: { command: '/call-a2z', api_app_id: 'A99', team_id: 'T01', user_id: 'U01' } })));
  await new Promise(resolve => setTimeout(resolve, 20)); // the launch handler reads the user directory first
  assert.equal(socket.sent[0].payload.response_type, 'ephemeral');
  assert.match(socket.sent[0].payload.text, /https:\/\/a2z-mcp\.tail24a93f\.ts\.net\/voice\.html#launch=/);
  assert.match(socket.sent[0].payload.text, /Open Call Jose/);
});
