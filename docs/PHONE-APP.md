# Jose as a phone app

## Install

1. Turn on Tailscale on the phone, then open `https://a2z-mcp.tail24a93f.ts.net` in Chrome. Calls stay inside the app at this address. The Netlify address also installs, but a call opens in a separate tab there and still needs Tailscale.
2. Sign in and tick "Stay signed in on this device for 30 days".
3. Android: Chrome menu, Install app (or Add to Home screen). iPhone: Share, Add to Home Screen.

Hold the icon on Android for "Call Jose" and "Chat with Jose".

## Stay signed in

The choice makes a signed, HttpOnly cookie for 30 days. The key is not kept on the phone. Without the choice a session is as before: 8 hours on the private server, until the tab closes with a key on Netlify, 30 minutes from a Slack admin link.

To end it: Sign out on that phone. Lost phone: change `DASHBOARD_KEY` (or `DONUT_KEY` for the owner key), which signs every device out. A session from a Slack admin link also ends when that person is removed.

There is no offline mode: Jose needs a connection, and saved business data on a phone would be a risk.
