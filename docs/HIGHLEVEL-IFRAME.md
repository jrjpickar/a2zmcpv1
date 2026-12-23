# Run A2Z Operations inside HighLevel

A private Marketplace app with one Custom Page. HighLevel tells us who the user is, and the server gives that browser a 15 minute cookie.

## What you need

1. One stable HTTPS address for the dashboard. A `trycloudflare.com` address changes, so it will not work.
2. A HighLevel Marketplace developer login with rights to install in the A2Z sub-account.
3. The agency (company) ID, the sub-account (location) ID, and the HighLevel user ID of each person to let in.
4. Your white-label domain, if staff open HighLevel on one. See "White label" below.

## Marketplace app

1. Create a **Private** app that targets a **Sub-account**.
2. Add a **Custom Page**: `https://<dashboard>/?highlevel=1`.
3. Add the redirect URL: `https://<dashboard>/api/highlevel/install`.
4. In Advanced Settings, make a client key pair and a **Shared Secret**.
5. Scopes: none are used by the page. If the installer asks for one, pick `locations.readonly`.
6. Copy the install (authorize) URL.

HighLevel limits a private app to 5 agencies. A2Z uses one.

## Server settings

| Variable | Value |
| --- | --- |
| `GHL_APP_SHARED_SECRET` | The app's Shared Secret |
| `GHL_SESSION_SECRET` | New random value: `openssl rand -hex 32` |
| `GHL_MARKETPLACE_CLIENT_ID`, `GHL_MARKETPLACE_CLIENT_SECRET` | The client key pair |
| `GHL_MARKETPLACE_INSTALL_URL` | The install URL, with the redirect URL above in it |
| `GHL_MARKETPLACE_COMPANY_ID`, `GHL_LOCATION_ID` | Agency ID and sub-account ID |
| `GHL_MARKETPLACE_ALLOWED_USERS` | User IDs who may open it. Not used once the A2Z user directory is managed |
| `GHL_MARKETPLACE_ADMIN_USERS`, `GHL_MARKETPLACE_MAIL_USERS` | User IDs with admin or mailbox access. Same note |
| `VOICE_ORIGIN` | Private VM `https://a2z-mcp.tail24a93f.ts.net`; the signed call link opens on Tailscale |

Then deploy, open `https://<dashboard>/api/highlevel/install` in a normal tab, pick the A2Z sub-account, and open the page from the HighLevel menu.

## The cookie

`__Host-a2z-ghl`: `HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=900`.

- Partitioned cookies belong to one parent site, so they work where third-party cookies are blocked.
- The server accepts the cookie only with the page's own `x-a2z-session: cookie` header. Another site cannot send that header.
- Roles are checked on every request. Removing a person ends their access at once.
- If a browser refuses the cookie, the page keeps the same 15 minute token in memory.
- HighLevel's user data has no documented timestamp. Treat the Shared Secret as a password, and replace it if it leaks.

## Microphone

HighLevel's docs do not say if a Custom Page may use the microphone. When it may not, Call Jose shows **Open call in a new tab**: a single use link, good for two minutes, for that person only. Typing works in the frame either way.

## White label

The frame is allowed on `https://app.gohighlevel.com` and `https://app.leadconnectorhq.com`. For another domain, add its exact origin in three files: `netlify.toml` and `server/index.mjs` (`frame-ancestors`), and `public/app.js` (`highlevelOrigins`).
