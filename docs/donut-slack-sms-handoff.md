# Donut handoff: SMS for everyone, Slack as the person

Branch `local/mcp-multiuser-signin`. MCP side only. Donut changes are listed at the end.

## What changed on the MCP

- `sms_send`: every role holds `ops:sms:write`. All old rules stay (see Errors).
- `slack_post`, `slack_reply`: send as the signed-in person, with that person's own Slack user token. Never the bot, never a fallback to it.
- `whoami`: new field `slackLinked` (boolean).
- Sends stay hidden and refused until the server has `MCP_SEND=on`.

## whoami fields Donut must rely on

| Field | Meaning |
|---|---|
| `scopes` | List of scopes (or `["*"]` for shared keys). |
| `slackLinked` | `true` only when this person has a working Slack token now. `false` for `MCP_KEY`, `DONUT_KEY`, `MCP_TOKENS` callers, people with no Slack id, and when linking is not configured. Never a token. |
| `slackUserId` | The person's Slack id from the users list, or null. |

Slack Send button: enabled only when `slackLinked === true` and `scopes` contains `ops:slack:write` (or `"*"`). SMS Send button: enabled when `scopes` contains `ops:sms:write` (or `"*"`) and `tools/list` shows `sms_send`.

`tools/list` shows `sms_send`, `slack_post`, `slack_reply` only when `MCP_SEND=on`, the caller has the scope, and the source is configured. A missing tool means "sending is off for you". Do not treat it as an error.

## Roles

| Role | `ops:sms:write` | `ops:slack:write` |
|---|---|---|
| viewer | yes | no |
| dispatcher | yes | yes |
| estimator | yes | yes |
| comms | yes | yes |
| admin | yes | yes |

`ops:slack:write` alone does not let anyone post. The person must also be linked (`slackLinked`).

## Tool contract

| Tool | Scope | Args | Result |
|---|---|---|---|
| `slack_post` | `ops:slack:write` | `channel` (id or label on the allowlist), `text` (1 to 3000) | `{ ok: true, ts }` |
| `slack_reply` | `ops:slack:write` | `channel`, `thread_ts` (`1234567890.123456`), `text` | `{ ok: true, ts }` |
| `sms_send` | `ops:sms:write` | `to` (full 10 digit US number), `body` (1 to 640), `idempotencyKey` (8 to 100 of `A-Za-z0-9._:-`) | `{ ok, duplicate, sent, messageId, to: "***-***-1234" }`; a retry returns `duplicate: true`; with `outcomeUnknown: true` GHL never confirmed the first try, so check the conversation before you send with a new key and sends nothing |

No argument can name another person. Extra arguments are refused. One channel or number per call.

## Errors (the `text` of an `isError` result)

Slack:
- `Slack is not linked for <display>. Ask an admin to link it.` Show the "link Slack" hint.
- `Slack is not linked for <display>. The link was revoked. Ask an admin to link it again.`
- `Slack needs a signed-in person. Shared keys cannot post.` (`MCP_KEY` or `DONUT_KEY`.)
- `Slack is not configured (A2Z_SLACK_CHANNELS).`
- Channel not on the allowlist, or more than one channel: a validation message.
- `Channel-wide mentions (@channel, @here, @everyone) are not allowed`
- `Slack refused the message: <slack code>` (for example `not_in_channel`: the person must be a member).
- `Slack is unavailable.`
- Tool missing from `tools/list` or `Unknown tool`: `MCP_SEND` is off or the role lacks the scope.

SMS (unchanged):
- `Sending needs a named user.`
- `That number is on the STOP list. Nothing was sent.`
- `That contact opted out of texts (STOP / do not disturb). Nothing was sent.`
- `Quiet hours. ... Nothing was sent.` (21:00 to 07:00 Pacific by default.)
- `Rate limit: at most 6 texts a minute and 40 an hour per person. Nothing was sent.` The limit is per person. Counters and idempotency keys are per person.
- `No GHL contact has that number.` and `More than one GHL contact has that number.`
- `Sending is unavailable: ... Nothing was sent.`

Never show or log message text, numbers or tokens. The server audit line has only `event, ts, user, tool, ok` and a short hash.

## Admin side (not Donut)

`/api/slack-link` (admin session, same as `/api/keys`): `POST {action:'link', uid, token}`, `POST {action:'unlink', uid}`, `GET` lists linked people. The token is `xoxp-...` from that person's own Slack consent. The server checks it belongs to the person's `slackUserId`. The response never holds the token.

## Donut to do

1. Read `slackLinked` and `scopes` from `whoami`. Disable Slack Send when either fails. Say "Slack is not linked. Ask an admin."
2. Enable SMS Send for any signed-in person with `ops:sms:write`.
3. Keep the one-time token and Confirm dock. Do not store message text.
4. Map the error strings above to plain messages. Do not parse Slack codes beyond showing them.
5. Do not offer MCP_KEY or DONUT_KEY sessions a Slack Send button.
