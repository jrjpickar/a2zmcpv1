# Donut live reads (MCP, read only)

Every result is `{ asOf, source, stale, fetchedAt, ...data }`. A failed source is an MCP error, never an empty list. Unknown values are `null`, never `0` or `""`.
All tools carry `readOnlyHint: true`. Writes (`slack_post`, `slack_reply`, `sms_send`) are unchanged and stay behind `MCP_SEND=on`.

## ops_conversations (scope `ops:conv:read`, needs `GHL_PIT_TOKEN`)
Input `{ limit?, assignedTo? }`. `assignedTo` is a GHL user id (from `ops_users`), `me` (the signed-in person) or `unassigned`. Left out: every thread, as before.
`{ assigneesResolved, threads: [{ id, assignedTo?: { id, display|null } | null, name|null, phone|null, unread: true|false|null, events: [Event] }] }`
`Event = { id|null, kind: "call"|"msg", dir: "in"|"out"|null, status|null, outcome|null, durationSec|null, body|null, ts|null, line|null }`
- `assignedTo`: `null` means nobody is assigned. The field is left out when GHL did not say. `display` is `null` when the name could not be read; `assigneesResolved: false` means the GHL user list was refused or down. `me` from a sign-in with no GHL user is an error, never everyone's threads.
- GHL scopes: `conversations.readonly` (search and `assignedTo`), `conversations/message.readonly` (messages), `users.readonly` (names only). A refusal names the one that failed.
- `Unknown tool` means the key has no comms role (or admin), or the server has no `GHL_PIT_TOKEN`. `whoami.access.conversations` says which.
- `outcome` (calls only): `answered`, `missed` (inbound, nobody answered), `no_answer` (outbound), `voicemail`, else `null` (unknown status, never guessed).
- `line`: the A2Z business number (`from` when outbound, `to` when inbound), `null` when GHL does not send it. Not verified against a live GHL response.
- `durationSec`: GHL `meta.call.duration`, `null` when absent. Email and other message types are skipped.
- Phone is returned in full (it is the contact's own number, needed to text back). Limit 1 to 15 threads, 20 messages each.

## ops_conversation_lines (scope `ops:conv:read`)
`{ lines: [{ name|null, number }] }` from GHL phone-system numbers. Donut joins `event.line` to `number` to name the line.

## ops_slack_channels (scope `ops:slack:read`, new)
`{ channels: [{ id, label|null }] }` from `A2Z_SLACK_CHANNELS`. Config only, no Slack call. Hidden unless `SLACK_BOT_TOKEN` and `A2Z_SLACK_CHANNELS` are set.

## ops_slack_feed (scope `ops:slack:read`)
`{ mentionsResolved, items: [{ id, kind: "msg"|"mention", channel, channelId, threadTs|null, replyCount|null, authorId|null, bot, by|null, ts|null, text, unread: null }] }`
- `id` = `channelId:ts`. `threadTs` is the parent ts when the message is in a thread (use it with `slack_reply`).
- `mention` only when the text holds `<@slackUserId>` of the signed-in person.
- Not produced, by design: `todo` and `alert` kinds (Slack has no such field; a bot message is flagged `bot: true`), and `unread` (the bot's read marker is not the person's).
- Only channels in `A2Z_SLACK_CHANNELS`. Tokens never returned.

## ops_users (scope `ops:read`)
`{ users: [{ id, display|null, ghlUserId }] }`. Needs the GHL private integration scope `users.readonly`.

## ops_dispatch_jobs (scope `ops:read`)
`{ date, jobs: [{ id, name, time, crew, stage, site: { area|null, lat, lng } | null }], unmapped, noSite, skipped }`
- `site` is `null` when the Dispatch export has no usable lat/lng (0,0 counts as missing). `noSite` counts those jobs.
- `unmapped` is only jobs whose stage text is unknown (they are left out of `jobs`).
- No geocoder exists in this repo. Coordinates come only from the Dispatch export (`lat`/`lng`, or `site.lat`/`site.lng`). The board looks addresses up and adds them a few at a time. `area` falls back to the city in the address. `stage` is 2 (on site) for today's jobs when the export says someone is clocked in.
- Map tiles are Donut's side. A hosted tile service needs a network call and usually an API key; that is Jesse's decision.

## GHL 401 on ops_users / ops_conversation_lines
GHL private integration tokens are scoped. A token can read conversations (`/conversations/search`) and still get 401 on
`GET /users/?locationId=` (needs `users.readonly`) and `GET /phone-system/numbers/location/{id}` (needs `phonenumbers.read`).
The error now says which scope to check. Editing scopes on the existing integration needs no redeploy. Creating a new token does (set `GHL_PIT_TOKEN`, redeploy).
`jose_read_texts` is a different path (Jose edge worker, `MCP_MAIL_TOKEN`, chat only). Donut uses `ops_conversations` instead.

## Contacts and tasks (HighLevel, needs `GHL_PIT_TOKEN`)

| Tool | Right | Input | Result |
|---|---|---|---|
| `ops_contacts_search` | `ops:contacts:read` | `{ query, limit? 1-20 }` | `{ asOf, source, contacts: [{ id, name, firstName, lastName, phone, email, address, companyName, assignedTo }] }` |
| `ops_contact` | `ops:contacts:read` | `{ id }` | `{ contact: { ...same, tags, notes, opportunities, tasks }, failed: [] }` |
| `ops_tasks_list` | `ops:tasks:read` | `{ assignedTo?, contactId?, status?, limit? }` | `{ tasks: [{ id, contactId, contactName, title, body, dueDate, completed, assignedTo }], truncated }` |
| `ops_task_save` | `ops:tasks:write` | `{ taskId?, contactId, title, body?, dueDate, assignedTo?, idempotencyKey }` | `{ ok, written, task }` |
| `ops_task_complete` | `ops:tasks:write` | `{ taskId, contactId, completed }` | `{ ok, written, task }` |

- Dispatcher, estimator, comms and admin keys have the three rights. Viewer has none. Existing keys get them with no reissue.
- A person may create a task for anyone, and change a task that is theirs or that nobody is assigned to. A task assigned to someone else needs `ops:tasks:any` (administrators and the owner).
- Both writes are hidden unless `MCP_SEND=on`. There is no delete tool. Show the person the change and wait for their yes.
- `failed` can hold `notes`, `tasks`, `opportunities` (that part is null), `stage_names` or `assignee_names` (those names are null).
- `status` is `open` when left out. A `dueDate` with no time is 5 PM Pacific.
- `written: false` means nothing had to change, or the same `idempotencyKey` was already saved (`duplicate: true`).
- When HighLevel does not answer a write, the error says the task may or may not be saved, and that key is not sent again.
