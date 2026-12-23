# Calls and read marks

## Calls

1. `ops_call_preview {to, from?}` checks everything and calls nobody. It returns the name, the A2Z number, the last digits of the staff phone, warnings, and a `confirmToken` (one use, one person, 2 minutes).
2. Donut shows this and waits for a press. Every call needs its own press.
3. `ops_call_start {confirmToken}` rings the staff member's own phone. After they press 1, Twilio calls the contact.

The server refuses: a shared key, a viewer, a number that is not a HighLevel contact, a number outside the US (also Canada and the Caribbean) or a premium number, a contact with calls on do not disturb, a second use of a token, and more than 3 calls a minute or 30 an hour. Calls are not recorded. The server keeps one record per person: the next call replaces it, and the phone numbers leave it when the call connects.

An MCP client other than Donut can run both steps itself. The server cannot see whether it asked. It still rings the staff member first, and only their key press calls the contact.

Needed:

- `MCP_SEND=on`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `GHL_PIT_TOKEN`.
- A public address: Netlify sets `URL`. On the VM set `A2Z_PUBLIC_URL`; it must be the VM's own address, because the call record is in that server's store.
- Optional: `A2Z_CALL_FROM`, the usual number when the account has more than one.
- In Twilio, Voice > Settings > Geo permissions: allow the United States only.
- The From number must be in that Twilio account. A number bought inside HighLevel (LC Phone) is in HighLevel's account, so it cannot be used here.
- Each staff member's own phone number in their HighLevel profile.

## Read marks

`ops_conversation_mark {id, read}` sets the unread count of one HighLevel conversation to 0 or 1. It needs `MCP_SEND=on`, the HighLevel scope `conversations.write`, and a role that reads the texts. Everyone who shares the inbox sees the change.
