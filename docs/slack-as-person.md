# Slack messages as the signed-in person

Local branch `local/mcp-multiuser-signin`. Nothing pushed or deployed.

## Problem

`slack_post` and `slack_reply` used `SLACK_BOT_TOKEN`, so every message showed the bot. Jesse's decision: Slack is user specific. A message goes out as the person who signed in, never as a shared bot identity.

## Options

| | A. Per-person Slack user token | B. Bot with `chat:write.customize` |
|---|---|---|
| What Slack shows | The person's real name, avatar and account. Slack records the person as the author. | The bot, with a custom name and icon. Slack records the bot as the author. |
| Identity | Real. | Not real. Anyone with the bot token can write any name. This is a label, not the person. |
| Needs | Slack app: add user scope `chat:write`. Each person consents once (OAuth) and the token is stored for them. | Slack app: add bot scope `chat:write.customize`. No per-person step. |
| Revoke | Person or admin revokes in Slack, or admin unlinks here. Slack replies `token_revoked`. | Remove the bot scope. All people stop at once. |
| Risk | A stored user token is a credential. Encrypted at rest, one per person, bound to that person. | A single shared token can impersonate anyone by name. |
| Channel access | The person must be a member of the channel. | The bot must be a member. |

## Recommendation: A

A is the only version that is "as the person". B can only label a bot message and must say "sent by <name>" to be honest. Do not use B as a fallback. The MCP never falls back to the bot.

## What is built now (MCP side)

- Storage: `lib/slack-user-tokens.mjs`. AES-256-GCM, key `A2Z_SLACK_TOKEN_KEY` (32 bytes, 64 hex or base64). Stored in the JARVIS store at `config:slack-user-tokens`, one record per person uid. The uid and the directory Slack id are bound into the record, so a copied record, or a changed Slack id, does not decrypt.
- Link and unlink: `POST /api/slack-link` `{action:'link', uid, token}` or `{action:'unlink', uid}`, `GET` lists who is linked. Admin only, same rule as `/api/keys`. The token is accepted once and never returned or logged. At link time the MCP calls Slack `auth.test` with the token. The token's Slack user id must equal the person's `slackUserId` in the users list, so a token cannot be linked to the wrong person.
- `slack_post` / `slack_reply`: the person is the caller's directory record (`whoami`). They refuse, with no fallback, when:
  - the caller is `MCP_KEY` or `DONUT_KEY` (no person): "Slack needs a signed-in person."
  - the person has no Slack id, no token, no `A2Z_SLACK_TOKEN_KEY`, or Slack says the token is revoked: "Slack is not linked for <display>."
  - an `MCP_TOKENS` entry (no directory person, no Slack id): same "not linked" refusal.
- No argument names another person. Unknown arguments are refused. Kept: allowlisted channel only, one channel per call, no `@channel`/`@here`/`@everyone`, `MCP_SEND=on`, audit holds a short hash only.
- `whoami` returns `slackLinked: true|false`. It is true only when a token decrypts for that person now.
- Scope: `ops:slack:write` for dispatcher, estimator, comms, admin. Not viewer. Flagged for Jesse to confirm. A scope alone does nothing until that person is linked.

## Connect Slack page

`/connect-slack` (`netlify/functions/slack-connect.mjs`). Each person opens it once, presses Connect Slack, then Allow. The page is public: Slack proves who the person is. The server links only the active person in the users list with that Slack user ID, and only in the workspace of `SLACK_BOT_TOKEN`. It asks Slack for `chat:write` only.

One-time setup, in the Slack app that owns the A2Z bot:

1. OAuth & Permissions > User Token Scopes: add `chat:write`.
2. OAuth & Permissions > Redirect URLs: add `https://a2zmcpv1.netlify.app/connect-slack`.
3. Leave token rotation off. A rotating token is refused.
4. In Netlify, set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `A2Z_SLACK_TOKEN_KEY` (only if it is not set yet), then redeploy.

If a person cannot connect, the page says why:

| Page says | Fix |
|---|---|
| Slack shows "redirect_uri did not match" | Add exactly `https://a2zmcpv1.netlify.app/connect-slack` in step 2 |
| You are not on the A2Z user list | Put the member ID from the page in Admin > People |
| code: `invalid_team_for_non_distributed_app` | The person is not in the A2Z Slack workspace |
| Wrong Slack workspace | Choose A2Z on the Slack page. The page now asks Slack for A2Z by itself |

Each person: link their Slack account in Admin > People, then send them the page. Admin > People shows "Slack connected" and has Disconnect Slack. Disconnect deletes the token here; removing the app in Slack revokes it there. An admin can still link by hand with `/api/slack-link`.

`SLACK_BOT_TOKEN` is not used for sends. The Slack reads and the workspace check use it.
