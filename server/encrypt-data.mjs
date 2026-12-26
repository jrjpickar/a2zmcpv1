// Change records that are already saved to the form the settings ask for. Dry run by default: it writes nothing.
//   node server/encrypt-data.mjs                   count what would change
//   node server/encrypt-data.mjs --apply           encrypt old readable records, or records with an older key
//   node server/encrypt-data.mjs --decrypt         count what would be made readable (needs A2Z_DATA_ENCRYPT off, key still set)
//   node server/encrypt-data.mjs --decrypt --apply make everything readable again, before going back to an older version
//   --store jarvis | operations | voice            jarvis (default) is chats, memory and settings.
// Jose may keep running. Safe to stop and run again. Prints counts only. Guide: docs/DATA-ENCRYPTION.md
// jarvis uses Supabase (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY). Netlify Blobs stores need NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN.
// VM: sudo docker compose run --rm --no-deps a2z-mcp node --max-old-space-size=96 server/encrypt-data.mjs   (the VM's own files are changed when the server starts)
import { blobNames, convertStore, supabaseNames } from '../netlify/functions/lib/data-convert.mjs';
import { dataSettings, isLocked, sealedStore } from '../netlify/functions/lib/data-seal.mjs';
import { STORE_NAME, supabaseStore } from '../netlify/functions/lib/jarvis-store.mjs';

const stop = (message, code = 2) => { console.error(message); process.exit(code); };
const args = process.argv.slice(2);
const at = args.indexOf('--store');
const name = at < 0 ? 'jarvis' : args.splice(at, 2)[1];
const store = { jarvis: STORE_NAME, operations: 'a2z-operations', voice: 'a2z-voice' }[name];
if (!store) stop('--store must be jarvis, operations or voice.');
const flags = new Set(args);
for (const flag of flags) if (!['--apply', '--decrypt'].includes(flag)) stop('Unknown option. Use --apply, --decrypt or --store.');
const apply = flags.has('--apply'), decrypt = flags.has('--decrypt');

try {
  const env = process.env;
  const settings = dataSettings(env);
  if (decrypt && settings.sealing) stop('Set A2Z_DATA_ENCRYPT to off on Netlify and the VM first. Otherwise new records are encrypted again.');
  if (!decrypt && !settings.sealing) stop('A2Z_DATA_ENCRYPT is not on. Turn it on first, or use --decrypt.');
  if (decrypt && !settings.ring.length) stop('A2Z_DATA_KEY is missing. It is needed to open the records.');
  const url = env.SUPABASE_URL?.trim(), key = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY)?.trim();
  let raw, names;
  const shared = name === 'jarvis' && url && key;
  if (shared) { raw = supabaseStore({ url, key }); names = supabaseNames(raw); }
  else {
    const siteID = env.NETLIFY_SITE_ID?.trim(), token = env.NETLIFY_AUTH_TOKEN?.trim();
    if (!siteID || !token) stop('This store is in Netlify Blobs. Set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN, then run again.');
    const { getStore } = await import('@netlify/blobs');
    raw = getStore({ name: store, consistency: 'strong', siteID, token });
    names = blobNames(raw);
  }
  // Stops here when this key is not the one the running servers use. A dry run only reads.
  if (apply && settings.sealing && name !== 'voice') await sealedStore(raw, { store, env }).verifyKey();
  const counts = await convertStore(raw, names, { env, store, apply, keepEtag: Boolean(shared) });
  const word = decrypt ? 'readable' : 'encrypted';
  console.log(name + ' (' + (apply ? 'applied' : 'dry run, nothing written') + '): ' + counts.total + ' records');
  console.log('  already ' + word + ': ' + counts.same);
  console.log('  ' + (apply ? 'made ' : 'to be made ') + word + ': ' + counts.changed);
  console.log('  in use, try again: ' + counts.busy);
  console.log('  locked, left alone: ' + counts.locked);
  console.log('  damaged, left alone: ' + counts.damaged);
  if (counts.busy || counts.locked || counts.damaged) stop('Not finished. Nothing was lost. Run it again; if locked is not 0, a key is missing.', 1);
} catch (error) {
  stop(isLocked(error) ? error.message : 'Stopped: storage did not answer (' + (/HTTP \d+/.exec(error?.message)?.[0] || error?.name || 'error') + '). Run it again to continue.', 1);
}
