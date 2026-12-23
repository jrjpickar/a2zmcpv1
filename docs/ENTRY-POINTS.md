# Ways in

Every HTTP entry point in this repo, who may enter, and how that is checked. Checked in code and with fakes on 2026-12-23, not on the live site.
A route whose secret is not set refuses. Keys are compared in constant time. No route sends a wildcard CORS header. Logs hold paths, never query strings, keys or bodies.

"Dashboard sign-in" below means one of: a HighLevel page session (15 minutes, signed), the admin link from Slack (single use, 5 minutes, then a 30 minute signed cookie), or `DASHBOARD_KEY` / `DONUT_KEY` in the `x-a2z-key` header.

| Route | Who may enter | Check |
|---|---|---|
| `/mcp` | personal key, `MCP_TOKENS` entry, `MCP_KEY`, `DONUT_KEY` | Bearer; each tool needs its right; writes need `MCP_SEND=on`; foreign Origin refused |
| `/api/donut/release` | download: personal or owner key; the rest: owner key | Bearer |
| `/api/admin-session` | a Slack admin link, or an admin key | single use ticket; same origin |
| `/api/contracts` | admin cookie | signature, same origin, and the person is still an admin |
| `/api/jarvis`, `-confirm`, `-execute`, `-instructions`, `-memory`, `-diagnostics`, `/api/jose-review`, `/api/intel` | administrators | dashboard sign-in; writes need same origin and JSON |
| `/api/jose-runtime`, `/api/diagnostics` | administrators | dashboard sign-in |
| `/api/people`, `/api/keys`, `/api/users/import`, `/api/slack-link`, `/api/behavior`, `/api/mail-filters` | the owner (every administrator while `A2Z_OWNER_GHL_USER_ID` is not set) | dashboard sign-in, admin menu rule |
| `/api/groq-keys` | the owner, through HighLevel | dashboard sign-in, owner check |
| `/api/alerts` | read: administrators; change: the owner | dashboard sign-in |
| `/api/metrics`, `/api/ask` | anyone with a dashboard sign-in | dashboard sign-in |
| `/api/mail`, `/api/mail-summary` | people with Mailbox on, their own mailbox | dashboard sign-in, Mailbox switch |
| `/api/voice`, `/api/ask` with a call | Slack or HighLevel launch link, or a dashboard sign-in | signed link (2 minutes, single use), then a random call key checked against the people list on every turn |
| `/api/slack/events`, `/api/slack/voice` | Slack | Slack signature, 5 minute window |
| `slack-worker-background` | `/api/slack/events` only | signature with a 5 minute limit; each event once |
| `intel-worker-background` | `/api/intel` only | signature with a 5 minute limit; each delivery once |
| `/api/highlevel/session` | the HighLevel page | context encrypted with the app's shared secret, company and location match, person is allowed |
| `/api/highlevel/install` | the install flow | signed state cookie, single use, company and location match |
| `/connect-slack` | anyone may start; only a person on the user list is linked | OAuth state cookie, workspace match |
| `/api/calls/bridge` | Twilio only, during a call started by `ops_call_start` | Twilio signature (account auth token) and a one-use call token, 2 minutes |
| `/health`, `/ready` | anyone | status only |
| Scheduled functions | Netlify's scheduler | no public address |
| Deploy previews (`netlify/preview-functions`) | the preview key | made-up data only; no real secret is read |
| VM `server/index.mjs` | the same routes, plus `/login` and `/live` | will not start without `MCP_AUTH_TOKEN`; login 20 tries a minute; `/live` needs the session cookie and the same origin |
| VM `/mcp/<key>` | `MCP_AUTH_TOKEN` in the address | only with `MCP_URL_TOKEN=on` (off by default); the server's log masks it, but a proxy or browser history can keep it |
| VM Slack socket | Slack | outgoing connection with `SLACK_APP_TOKEN` |
| `edge/` worker | Jose | `EDGE_KEY` bearer; reads only |
| `jose/runtime.mjs` | the dashboard relay | `JOSE_TOKEN` bearer (32+), listens on localhost |
| `deploy/stt` | the MCP server | `STT_KEY` bearer (32+), will not start without it |
| `deploy/tts` | the MCP server, the call page, paired Donut computers | `TTS_KEY`, a signed pass, or a device key. Tailscale Funnel (public internet) is refused. With no access set, forwarded requests are refused, but **a direct request is let in** |
| `deploy/dev-sandbox.py` | the dev runner | local socket, no network port |

HighLevel sends no webhooks to this repo, so its December 2026 webhook key change does not apply here.

## Limits

- 30 different wrong keys from one address in a minute close `/mcp`, `/api/donut/release`, the admin unlock and every `x-a2z-key` check for that address until the minute ends (`lib/auth-limit.mjs`). The count is per running instance.
- A revoked or expired personal key, or the key of a person who is turned off, is refused at the next call. Dashboard sessions of a person who is turned off can last up to 5 seconds more on another instance.
- An `MCP_TOKENS` entry is a service credential. It does not follow the People list: turning a person off does not stop it. Revoke or remove the entry.
