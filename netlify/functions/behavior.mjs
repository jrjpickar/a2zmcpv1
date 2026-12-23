import { accessDirectory } from './lib/dashboard-auth.mjs';
import { menuGuard, readBody } from './lib/jarvis-http.mjs';
import { resolveActor, sharedKeyAllowed, slackAdmins } from './lib/users.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { canOpenApp, parseUsers, initialUsers } from './lib/users.mjs';
import { behaviorHistory, configKeys, saveBehavior } from './lib/behavior.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env) } = {}) => {
  const { response, access } = await menuGuard(request, { env, openStore, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const store = await openStore();
    if (request.method === 'POST') {
      const { key, value, rollback, expectedVersion } = await readBody(request, 65000);
      let by = null;
      if (key === 'users') {
        // Onboarding, permission changes and offboarding need a named admin. The shared key only bootstraps an empty directory.
        const directory = await accessDirectory(env, openStore);
        const who = resolveActor(access, env, directory);
        if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
        // The owner key (DONUT_KEY) and a Slack admin count when they map to a named person, so the change is recorded against them.
        const slackAdmin = access.slackUserId && slackAdmins(directory, env).includes(access.slackUserId);
        if (!directory.empty && !access.userId && !((access.donut || slackAdmin) && who.uid) && !sharedKeyAllowed(directory, env)) {
          return json({ error: 'Changing users needs an individual admin sign-in, not the shared dashboard key.' }, 403);
        }
        by = who.uid || (access.userId ? 'ghl:' + access.userId : 'shared-key');
      }
      return json(await saveBehavior(store, key, value, rollback, env, by, key === 'users' && Number.isInteger(expectedVersion) ? expectedVersion : undefined));
    }
    const history = Object.fromEntries(await Promise.all(configKeys.map(async key => [key, await behaviorHistory(store, key)])));
    const stored = history.users.versions[0]?.value ? parseUsers(history.users.versions[0].value) : undefined;
    const directory = history.users.managed ? stored || [] : initialUsers(env, stored);
    const users = Object.fromEntries(directory.map(({ uid, ...user }) => [uid, user]));
    history.users.editorUsers = users;
    if (!history.users.version) history.users.initial = users;
    const legacyAdmin = new Set(String(env.GHL_MARKETPLACE_ADMIN_USERS || '').split(',').map(value => value.trim()));
    const legacyOpen = new Set(String(env.GHL_MARKETPLACE_ALLOWED_USERS || '').split(',').map(value => value.trim()));
    const legacyMail = new Set(String(env.GHL_MARKETPLACE_MAIL_USERS || '').split(',').map(value => value.trim()));
    history.users.permissions = Object.fromEntries(Object.entries(users).map(([uid, user]) => [uid, {
      admin: user.roles?.includes('admin') || (!user.accessManaged && legacyAdmin.has(user.ghlUserId)),
      dashboard: canOpenApp(user) || (!user.accessManaged && legacyOpen.has(user.ghlUserId)),
      mailbox: user.roles?.includes('mailbox') || (!user.accessManaged && legacyMail.has(user.ghlUserId)),
    }]));
    return json(history);
  } catch (error) {
    if (error.status === 409) return json({ error: error.message }, 409);
    return error instanceof RangeError || error instanceof SyntaxError
      ? json({ error: error.message }, 400)
      : json({ error: 'Configuration is unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/behavior' };
