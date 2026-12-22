// Mondays 7:10 AM Pacific standard time: post Jose's weekly review to SLACK_REVIEW_CHANNEL. Counts and labels only, no call text.
// Off until SLACK_REVIEW_CHANNEL is set. A claim in the shared store keeps Netlify and the VM from both posting.
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { reviewCalls, reviewText } from './lib/jose-learning.mjs';
import { slackApi, slackSettings } from './lib/slack.mjs';

export async function postReview({ env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch, now = Date.now() } = {}) {
  const channel = env.SLACK_REVIEW_CHANNEL?.trim();
  const { token } = slackSettings(env);
  if (!token || !channel) return { skipped: true };
  const store = await openStore();
  const claim = 'jose/review-sent/' + new Date(now).toISOString().slice(0, 10);
  if (!(await store.setJSON(claim, { at: now }, { onlyIfNew: true }))?.modified) return { skipped: true };
  try {
    await slackApi(token, 'chat.postMessage', { channel, text: reviewText(await reviewCalls({ env, openStore }, { now })), unfurl_links: false }, fetchImpl);
    await store.delete('jose/review-sent/' + new Date(now - 7 * 86400000).toISOString().slice(0, 10));
  } catch (error) { await store.delete(claim).catch(() => {}); throw error; }
  return { posted: true };
}

export default async () => {
  try { console.log('Jose review', JSON.stringify(await postReview())); }
  catch { console.log('Jose review failed'); }
};
export const config = { schedule: '10 15 * * 1' };
