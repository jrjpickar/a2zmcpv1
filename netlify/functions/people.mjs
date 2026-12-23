// Admin, for Settings > People.
// GET /api/people            -> the Slack workspace's people, to pick from instead of typing member IDs
// GET /api/people?uid=u_...  -> one person's Jose preferences and private notes
// POST { uid, about?, style?, enabled?, removeNotes? } -> save them
// Preferences are personal, so they need the same named admin as editing users. Slack emails are never read or returned.
import { accessDirectory } from './lib/dashboard-auth.mjs';
import { menuGuard, readBody } from './lib/jarvis-http.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { PREF_LIMITS, readPrefs, savePrefs } from './lib/person-prefs.mjs';
import { resolveActor, sharedKeyAllowed, slackAdmins } from './lib/users.mjs';

const text = value => (typeof value === 'string' ? value.trim().slice(0, 80) : '');

// Returns { people } or { error }. A failure is always an error, never an empty list that looks like "nobody".
export async function slackPeople(env, fetchImpl = fetch) {
  const token = env.SLACK_BOT_TOKEN?.trim();
  if (!token) return { error: 'Slack is not connected (SLACK_BOT_TOKEN).' };
  const people = [];
  let cursor = '';
  const signal = AbortSignal.timeout(12000);
  try {
    for (let page = 0; page < 10; page++) {
      const response = await fetchImpl('https://slack.com/api/users.list?' + new URLSearchParams({ limit: '200', ...(cursor && { cursor }) }),
        { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal });
      const data = await response.json();
      if (data?.error === 'missing_scope') return { error: 'Slack needs one more permission to list people. Add users:read to the Slack app and reinstall it.' };
      if (!data?.ok || !Array.isArray(data.members)) return { error: 'Slack did not return its people' + (/^[a-z_]{2,40}$/.test(data?.error || '') ? ' (' + data.error + ')' : '') + '.' };
      for (const member of data.members) {
        if (member.deleted || member.is_bot || member.id === 'USLACKBOT' || !/^[UW][A-Z0-9]{2,20}$/.test(member.id || '')) continue;
        people.push({ id: member.id, name: text(member.profile?.real_name) || text(member.real_name) || text(member.name) || member.id,
          handle: text(member.profile?.display_name) || text(member.name), title: text(member.profile?.title), guest: Boolean(member.is_restricted || member.is_ultra_restricted) });
      }
      cursor = data.response_metadata?.next_cursor || '';
      if (!cursor) return { people: people.sort((a, b) => a.name.localeCompare(b.name)) };
    }
    return { error: 'The Slack workspace is too large to list here. Enter the member ID by hand.' };
  } catch { return { error: 'Slack is not answering right now.' }; }
}

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch } = {}) => {
  const { response, access } = await menuGuard(request, { env, openStore, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const directory = await accessDirectory(env, openStore);
    const who = resolveActor(access, env, directory);
    if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
    const slackAdmin = access.slackUserId && slackAdmins(directory, env).includes(access.slackUserId);
    if (!directory.empty && !access.userId && !((access.donut || slackAdmin) && who.uid) && !sharedKeyAllowed(directory, env)) {
      return json({ error: 'This needs an individual admin sign-in, not the shared dashboard key.' }, 403);
    }
    const url = new URL(request.url);
    if (request.method === 'GET' && !url.searchParams.has('uid')) return json({ slack: await slackPeople(env, fetchImpl) });
    const body = request.method === 'POST' ? await readBody(request, 16000) : null;
    const uid = body ? body.uid : url.searchParams.get('uid');
    if (!directory.users.some(user => user.uid === uid)) return json({ error: 'Save this person first.' }, 404);
    const store = await openStore();
    const prefs = body ? await savePrefs(store, uid, body, who.uid || (access.userId ? 'ghl:' + access.userId : 'shared-key')) : await readPrefs(store, uid);
    return json({ uid, prefs, limits: PREF_LIMITS });
  } catch (error) {
    if (error.status === 413) return json({ error: error.message }, 413);
    return error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError
      ? json({ error: error.message }, 400)
      : json({ error: error.agentStatus === 409 ? 'Someone else just changed this. Refresh and try again.' : 'Personal settings are unavailable.' }, error.agentStatus || 503);
  }
};
export const config = { path: '/api/people' };
