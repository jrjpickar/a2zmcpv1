# Jose: encrypted data

Setting names only. Never put a value in a chat, a ticket or the repo.

## What is encrypted

Everything below uses AES-256-GCM with a new random 12-byte IV for each write. HKDF derives one key per store. The record's store, name and key id are part of the check, so a record that is changed, or moved to another person, does not open.

| Place | Content | Encrypted |
| --- | --- | --- |
| `a2z-jarvis`: Supabase `a2z_jarvis_kv`, or Netlify Blobs, or `/data/jarvis` | Chats, memory, personal notes, people list, mail snapshot and drafts, pending actions, knowledge index, tasks, logs, sign-in grants | Yes |
| `/data/jarvis-outbox` on the VM | Queue and mirror while Supabase is down | Yes |
| `a2z-operations`: Netlify Blobs or `/data/operations` | Alert settings, history, last run | Yes |
| `a2z-voice`: Netlify Blobs | Call sessions, the last unanswered sentence, daily counts | Yes. On the VM they are in memory only |
| `/data/operations/report-snapshot.json` | Last operating report | Yes |
| `/data/metrics/*.jsonl` | Metric history when Supabase is not set | Yes, line by line |
| `/var/lib/a2z-jose/state.json` | Tasks of the separate JOSE runtime | Yes, when its `runtime.env` has the same settings |

Groq backup keys and Slack personal tokens keep their own encryption too.

### What stays readable, and why

| Place | Reason |
| --- | --- |
| Supabase `a2z_metric_snapshots` | Company numbers (leads, sales, cash runway). SQL functions in the database compare and average them, so the database must read them |
| Record names, times, sizes | Needed to find records. Names hold no person names, emails or phone numbers. They hold user ids (`u_...`), HighLevel user ids (`admin-link/...`), chat ids, dates and hashes. A hash of a known id can be guessed |
| `a2z-highlevel-installs` | A time and a hash of a used install code |
| Donut app files in Supabase Storage | A signed app installer, no personal data |
| `/data/dev` on the VM | Temporary copies of source code for the development runner |
| Cloudflare edge cache | Copies of HighLevel job lookups with an expiry time. A separate worker, not one of Jose's stores |
| A2Z core database | Owned by the core system. Jose only reads it |
| Docker and Netlify logs | Written without message text by the existing rules |
| Old backups and Supabase backups | They were made before this change. They stay readable until they expire or you delete them |
| API keys in the VM's `.env` | A separate, optional release (branch `local/jose-vm-settings`) |

Encryption protects against a leaked database, backup, Supabase key or disk copy. It does not protect against someone who controls the running app or has root on the VM: the app needs the key in memory.

## Settings

| Name | Where | Meaning |
| --- | --- | --- |
| `A2Z_DATA_KEY` | Netlify and VM, same value | 64 hex characters. Make it with `openssl rand -hex 32` |
| `A2Z_DATA_ENCRYPT` | Netlify and VM | Empty or `off`: save readable, open both forms. `on`: save encrypted, open both forms. `strict`: as `on`, and refuse readable records |
| `A2Z_DATA_KEYS_READ` | Netlify and VM | Extra keys that can only open records. Used only while changing the key |

`A2Z_DATA_KEY` is separate from `A2Z_VAULT_KEY` on purpose. If one leaks, the other still protects its data, and each can be changed without the other. The vault key can also be set on one side only, and this key must be on both.

**Key backup.** Save `A2Z_DATA_KEY` in the company password manager before you turn encryption on, and give a second person access. Without the key the data cannot be opened by anyone. A Supabase or VM backup is useless without the key that was in use at that time, so keep old keys as long as the backups.

## Go live without stopping anything

Installing this version turns nothing on. Without a new setting it saves the same records as the version before it. The only differences: `/health` shows two more words, and before some saves and deletes there is one small extra read. Encryption is a separate switch, used in step 5.

**Older version.** From step 5 (the first `on`) the version before this one must not run on either side. It takes an encrypted record for an empty one and can save over it. That includes the Netlify button that publishes an old deploy: with the normal setting (`FOLLOW=netlify`) the VM updater follows Netlify back by itself. It may be used again only after "Back to the older version" below. The updater's own rollback after a failed update is safe: it goes back one release only. So never put a release without this code after step 5.

### What a restart does

| Restart | Effect |
| --- | --- |
| Netlify release or redeploy | Calls that Netlify itself handles keep their session, because it is stored outside the function |
| VM container | **A call in progress on the VM ends.** Its session is only in memory. The page says that the session has expired, and the person starts a new call. Saved memory stays. A Slack question that Jose is working on at that second may get no answer: ask again. `/mcp`, the VM dashboard and Slack are away until the start is finished. The start took 1 to 2 seconds on a Mac. It was not measured on the small VM, so expect longer |

This plan restarts the VM container three times: steps 2, 4 and 5. The commands name only `a2z-mcp`, so the other containers on the VM (`lcp-mcp`, `lcp-searxng`, `searxng`) are not restarted.

**Quiet moment.** A call lasts 10 minutes at most, or 15 if `VOICE_SESSION_MINUTES` was raised. Run this right before a restart. No output means that no call is open:

```bash
sudo docker logs --since 15m a2z-mcp 2>&1 | grep -E "/api/(voice|ask) "
```

The VM updater restarts by itself soon after a release. So check the quiet moment before the release too.

### Steps

VM restart, used below:

```bash
sudo docker compose up -d --no-deps --force-recreate a2z-mcp
```

| Step | Do | Check | Way back |
| --- | --- | --- | --- |
| 1 | Make a Supabase backup. Write down the commit that runs now | The backup is listed | Nothing changed |
| 2 | Release this version to Netlify. The VM updater follows by itself some minutes later. The order does not matter. **No new setting** | `/health` on both shows `"encryption":"off"`. If the word is missing, that side is still the old version: wait. If the VM stays old, its update failed and it went back by itself: stop here | Release the old version again |
| 3 | Make a key. Save it in the password manager | A second person can open it there | Nothing changed |
| 4 | Add `A2Z_DATA_KEY`, the same on both sides, in any order. Netlify: Environment variables, Functions, Production, secret, then redeploy. VM: `.env`, then VM restart. Nothing is encrypted yet | `/health` on both shows `"encryption":"ready"` and the **same** `encryptionKey`. Different ids mean different keys: fix that first | Remove the setting and restart. The old version still works |
| 5 | Add `A2Z_DATA_ENCRYPT` = `on` on the VM, then VM restart. Check. Then the same on Netlify, then redeploy | `/health` shows `"encryption":"on"`. Ask Jose something, make a short call, open the Admin menu | Set it to `off` and restart. **Keep the key.** This version can still open everything |
| 6 | Count the old records (first command below), then encrypt them (second command). Jose keeps running | Count again: `to be made encrypted: 0`, and the last three lines are 0 | Stop at any time, and run it again to go on. To undo it: "Back to the older version", points 1 and 2 |
| 7 | Open Alerts and press Save once | The settings are still there | Same as step 5 |

```bash
sudo docker compose run --rm --no-deps a2z-mcp node --max-old-space-size=96 server/encrypt-data.mjs
```

```bash
sudo docker compose run --rm --no-deps a2z-mcp node --max-old-space-size=96 server/encrypt-data.mjs --apply
```

These run in a container of their own, which goes away at the end. The script used up to about 150 MB in a test. In its own container it does not use up Jose's memory limit, but the VM is small, so use a quiet moment. It saves a record only if nobody changed it since it was read. If somebody did, it reads the record again.

Notes:

- Between steps 5 and 6 the VM may keep readable copies of old records on its own disk. The next normal restart encrypts them. No extra restart is needed.
- Alert history follows at the next check. Old call sessions on Netlify can be changed with `--store voice`, and alert records with `--store operations`. Both need `NETLIFY_SITE_ID` and `NETLIFY_AUTH_TOKEN` for that one run.
- If the separate JOSE task service is in use, do its part before step 5: run `sudo bash deploy/install-jose.sh` (it installs files and does not restart), add `A2Z_DATA_KEY` to `/etc/a2z-jose/runtime.env`, and restart `a2z-jose.service`. It saves its open tasks and goes on with them. After step 5, add `A2Z_DATA_ENCRYPT` there too.
- Optional, some weeks later: when all counts are 0, set `A2Z_DATA_ENCRYPT` to `strict` on both sides. Then nobody can slip a readable record into the database.

### If only one side is changed

| State | Result |
| --- | --- |
| One side new, the other old, no new setting | Fine, for as long as you like |
| Both new, the key on one side only, nobody `on` | Fine |
| Both new with the key, only one side `on` | Fine. The other side saves readable records, and they are encrypted at the next save or script run |
| One side `on`, the other new but with no key or a different key | The other side says "Saved data is locked" and changes nothing, so Jose does not work there. The VM's `/health` shows `locked` with status 503. Give it the right key |
| One side `on`, the other still the **old version** | **Data can be lost.** This is why the check in step 2 comes first |

### Back to the older version

Needed only if this version itself has to go after step 5.

1. Set `A2Z_DATA_ENCRYPT` to `off` on both sides and restart both. Keep `A2Z_DATA_KEY`. Check: `/health` on both shows `ready`. The VM makes its own files readable at that start.
2. Run the script with `--decrypt`, then with `--decrypt --apply`. Check: run `--decrypt` again. It shows `to be made readable: 0`, and the last three lines are 0. Then open Alerts and press Save.
3. Release the older version on both sides. Then remove the settings.

### Change the key

1. Make a new key and save it. Put it in `A2Z_DATA_KEYS_READ` on both sides. Restart both.
2. Swap on both sides: the new key in `A2Z_DATA_KEY`, the old key in `A2Z_DATA_KEYS_READ`. Restart both.
3. Run the script with `--apply` (also for `operations` and `voice` if used). It re-encrypts records that have the old key.
4. When the counts show 0 left, wait one day so the metric files and alert history follow too. Then remove `A2Z_DATA_KEYS_READ` on both sides. Keep the old key with the old backups.
