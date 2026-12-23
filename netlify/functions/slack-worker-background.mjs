// Netlify background function (up to 15 minutes). Runs the JARVIS work for one Slack event.
// Only accepts work signed by slack-events with SLACK_SIGNING_SECRET in the last 5 minutes, and runs each Slack event once.
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { createSlackWorker, slackSettings, verifyWorker } from './lib/slack.mjs';
import { claimDelivery } from './lib/worker-auth.mjs';

export function createSlackWorkerHandler({ env = process.env, openStore = () => openJarvisStore(env), run = event => createSlackWorker({ env, openStore })(event) } = {}) {
  return async request => {
    const { secret } = slackSettings(env);
    const body = await request.text();
    if (!verifyWorker(secret, body, request.headers.get('x-a2z-slack-worker'))) return new Response('', { status: 401 });
    try {
      const { id, event } = JSON.parse(body);
      // Storage trouble must not stop Slack answers. The signature and its time limit still hold then.
      const first = typeof id !== 'string' || !id || await openStore().then(store => claimDelivery(store, 'slack', id)).catch(error => { console.log('Slack event claim failed', error.name); return true; });
      if (first) await run(event);
    } catch (error) {
      console.log('Slack worker failed', error.message);
    }
    return new Response('', { status: 202 });
  };
}
export default createSlackWorkerHandler();
export const config = {};
