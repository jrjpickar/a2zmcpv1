# Mail read-state integration

The MCP tool `a2z_mail_set_read` is disabled until both the existing
`MCP_MAIL_TOKEN` and a separate `MCP_MAIL_FLAGS_TOKEN` are configured. It
requires a person with the `mail:flags` scope and a linked HighLevel user.
Person keys receive the scope only while their Mailbox switch is on. Shared
keys cannot use the tool. Mailbox addresses are resolved server-side.

## Inbox work requiring approval

The current read and draft connections do not establish write authorization.
Before enabling the tool, approve and implement the following contract in the
A2Z Email Inbox, then provision a dedicated, least-privilege flags credential
in the MCP server's secret store. Do not reuse the read or draft key.

* `GET /api/mcp/mail/flags/capabilities` authenticates that credential,
  validates the delegated `X-A2Z-Person-ID` and `X-A2Z-Mailbox` against an
  independently maintained authorization mapping, and returns
  `{personId, capabilities: ["mail:set-read"]}` with the confirmed
  `X-A2Z-Mailbox` response header. Deny missing or mismatched mappings.
* `POST /api/mcp/mail/flags` repeats the same authorization for every
  request, accepts only `{id, read}`, and uses the mailbox's existing
  update operation with action `read` or `unread`. Confirm the mailbox
  in the response header. Reject unsupported actions and invalid IDs.
  The server must trust the person assertion only from the dedicated
  authenticated delegation credential and enforce the person's mailbox
  permissions before opening or changing a mailbox.
* The existing `GET /api/mcp/mail/message?id=...` must confirm the mailbox
  and return the requested message ID and its `flags` or `unread` state.
  The MCP checks this before and after a write. A lost reply triggers a
  readback without repeating the write.

The MCP integration has been tested against a fake Inbox. The upstream
endpoints and authorization mapping above require implementation and live
verification before activation.
