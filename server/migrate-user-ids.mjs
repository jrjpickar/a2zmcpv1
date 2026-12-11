// Move chat history to universal user IDs. Dry run by default.
//   node server/migrate-user-ids.mjs            report only, writes nothing
//   node server/migrate-user-ids.mjs --apply    copy and verify (old keys stay)
//   node server/migrate-user-ids.mjs --cleanup  delete old keys 30+ days after a verified copy
// Needs the same SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY as the app (VM: docker compose exec a2z-mcp node server/migrate-user-ids.mjs).
// Prints uids and counts only.
import { openJarvisStore } from '../netlify/functions/lib/jarvis-store.mjs';
import { loadDirectory } from '../netlify/functions/lib/users.mjs';
import { cleanupUsers, migrateUsers } from '../netlify/functions/lib/users-migrate.mjs';

// The VM .env may name the key SUPABASE_KEY, as server/index.mjs allows.
if (!process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_KEY) process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_KEY;
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply'), cleanup = args.has('--cleanup');
if (apply && cleanup) { console.error('Use --apply or --cleanup, not both.'); process.exit(2); }
const openStore = () => openJarvisStore(process.env);
const directory = await loadDirectory({ env: process.env, openStore });
if (directory.empty) { console.error('No users in config:users or A2Z_USERS.'); process.exit(1); }
const store = await openStore();
const rows = cleanup ? await cleanupUsers(store, directory.users) : await migrateUsers(store, directory.users, { apply });
console.log((cleanup ? 'Cleanup' : apply ? 'Applied' : 'Dry run') + ':');
for (const row of rows) console.log(JSON.stringify(row));
if (rows.some(row => row.missing > 0)) { console.error('Some chats did not verify. Old keys are untouched. Run --apply again.'); process.exit(1); }
