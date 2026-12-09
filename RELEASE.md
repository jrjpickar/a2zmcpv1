# Jose + Desk update (local only, nothing deployed)

Both folders hold only the changed files, same paths as the repos.

## Desk (a2zestimatingdesk, Netlify)
- Price from chat: `generate_proposal` accepts `total` (dollars). One scope line takes it as total_price and scope_total1. More than one scope line is refused. A change order with no saved proposal is built from its request text plus the price. Preview shows `priceSet` and `previousTotal`.
- Draft Email replaces Send Proposal on proposals (change orders keep Send Change Order). A small "Mark as Sent" stays so the stage can still move to Proposal Sent after you send the email yourself.
- Draft Email is open to every signed-in user (was senior admins only). Uses `/proposal-pdf`, saves the draft and PDF in Inbox Drafts, never moves a stage.
- The proposal email box (To, Subject, Message) is editable on the job. Edits are saved with the job draft (`emailEdit` in proposal-draft) and carry into the email draft. "Reset to template" clears them. Changing the template keeps only the To edit.
- Tests: `npm test` exit 0 (Node 24). New: tests/email-draft.cjs, two price tests in tests/jose-desk-steps.cjs.

- Draft Email goes to the signed-in user's own Inbox mailbox (their session email). Senior admins get a "Save in" picker beside Draft Email to save it in a teammate's mailbox instead. Others are refused (403) if they try. If the Inbox is not updated, the Desk reports a mismatch instead of claiming success.

## Inbox (a2zemails, separate deploy, branch local/inbox-draft-mailbox in work/inbox-wt)
- Why: the Inbox saved every proposal draft to the one mailbox in MCP_IONOS_EMAIL. Draft Email for everyone would have put all drafts in that one box. Now `proposal-draft` honors header `X-A2Z-Draft-Mailbox`, only if that mailbox is in IONOS_ALLOWED_MAILBOXES and has its own entry in GHL_IONOS_MAILBOX_PASSWORDS. The response echoes `mailbox`.
- Each teammate who will draft needs both entries. Without them the Desk says that mailbox is not set up.
- Tests: full suite 120 pass (Node 24).

## Jose (a2zmcpv1, VM)
- Slack DM replies go in a thread.
- Fixes: "for me" read as a job, "#1" read as part of an address, "Write it as ..." fell to the model and invented a client and price.
- Held draft takes new wording; "yes/yeah/do it/go ahead/looks good" confirm it.
- Price: "generate it at 3k" sends `total` to the Desk. A price said while the draft is held is remembered for the generate step.
- Tests: full suite 309 pass on Node 24 (Node 22.23 cancels 10 old tests in test/jose-lead-co.test.mjs, same on the untouched zip).

## Deploy order (when you say go)
0. Inbox first (it must ignore nothing it does not know yet: the new header is optional, so deploying it early is safe).
1. Desk next. Jose sends `total`, and an old Desk answers 400 to it.
2. Netlify env: MCP_MAIL_DRAFT_TOKEN (32+ chars, same token the Inbox accepts) must exist in production or Draft Email answers 503.
3. Jose second (merge to main reaches the VM, shared with LCP). TTS branch left out.
Rollback: redeploy the previous Netlify deploy; revert the Jose merge commit.
