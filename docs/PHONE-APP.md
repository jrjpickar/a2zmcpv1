# Jose as a phone app

## Install

Each person needs their own `a2z_` key (Admin > Keys) and "Company numbers" on in Admin > People. The key they already use in Donut works. Tailscale is not needed.

1. Open `https://a2z-mcp.tail24a93f.ts.net` in Chrome on the phone.
2. iPhone: tap Share, then Add to Home Screen, and open Jose from there. Do this before signing in: an iPhone keeps a Home Screen app apart from the browser. Android: Chrome menu, Install app.
3. Copy the key, tap "Paste key". That signs in for 30 days.
4. Press Call Jose. The phone asks for the microphone the first time: tap Allow. After that the mic comes on with every call.

Hold the icon on Android for "Call Jose" and "Chat with Jose".

## Stay signed in

A personal key is sent once and traded for a signed, HttpOnly cookie for 30 days. The key is not kept on the phone, except in the phone's own password manager if the person saves it there. Every request checks the key and the person again.

- The phone gets the access set in Admin > People, and never more than the key has: without the admin role on the key there is no admin on the phone. The Admin menu still belongs to the owner only.
- To sign one phone out: Sign out on that phone, or revoke that key in Admin > Keys. An expired key, or turning off the person or their "Company numbers", does the same. A call that is already open can run to its own end (10 minutes) after only the key is revoked. Turning the person off ends it on the next turn.
- People sign in again after 30 days, or with a new key when the old one expires.

The shared `DASHBOARD_KEY` and the owner key `DONUT_KEY` still open the page: 8 hours, or 30 days with the box ticked. Changing one of them signs out every device that used it. The shared key cannot call Jose.

## What Jose remembers, and for whom

- Personal: chats with Jose and with every other agent, "remember:" notes, saved contacts, routines, rated answers and everything Jose learns from them. The same person has the same memory on the phone, in HighLevel, in Slack and on calls.
- Shared: company memory ("remember for all agents:"), team items, and the rules an admin teaches an agent.
- Chats with the other agents from before 2026-12-24 have no recorded owner. Administrators still see them, marked "older, shared by admins". Jose's old shared copy of rated answers stays stored but is no longer used for signed-in people; its playbook and taught rules are.

There is no offline mode: Jose needs a connection, and saved business data on a phone would be a risk.
