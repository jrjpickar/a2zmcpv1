# Jose call follow-up — 2026-12-11

## Call identity and permissions

The live role check found the linked caller on the existing Slack admin allowlist, but not on the HighLevel Marketplace admin list. Voice calls previously checked only the Marketplace list.

Signed, still-linked Slack voice sessions now honor the same Slack admin permission used elsewhere in A2Z. This does not make every caller an admin: ordinary linked users and Marketplace-only sessions keep their existing access, mailbox permission is unchanged, and user-directory Desk-write restrictions still apply. Permissions are re-evaluated on each turn; removing the Slack admin permission removes voice admin access.

The screen, browser title, dashboard call button, launch-link label, and voice errors now say **Call Jose**. Conversation replies are labeled Jose. “Jose, can you hear me?” receives a direct confirmation without a model/report round trip, and the report prompt identifies the caller's messages as speech transcriptions or typed text.

## Remaining speech delay

When text arrives quickly but speech starts late, CPU Kokoro synthesis is the remaining bottleneck. The earlier Chrome measurements were approximately 6–16 seconds for a short phrase on this Mac. Text/model streaming cannot remove that CPU inference cost.

The call screen now has **Use fast local voice**. Enable it to speak the ready answer through the browser's built-in local English voice. This bypasses Kokoro and server synthesis, stops the Kokoro worker, and remembers the choice in this browser for future calls. It changes Jose's voice. An installed local English browser voice is required; if none is available, the page reports that condition. Uncheck it to load Kokoro again. Existing voice selection remains the default until the caller chooses fast local voice.

## Deployment

No new environment variables, credentials, dependencies, database changes, or services. The existing Slack admin configuration on the inspected VM already identifies the caller as an admin.

Upload the ZIP files at their repository-relative paths using the existing deployment process. Hard-refresh the call page and open a fresh `/call-a2z` link. Enable **Use fast local voice** to remove Kokoro's synthesis wait. Codex has not deployed this follow-up or created a real change order.

Regression tests cover linked Slack admins, ordinary/revoked/unlinked users, Marketplace-only sessions, Desk permission narrowing, signed Slack launch routing, the local voice path, saved voice preference, and connection checks.

Verification: 347 full-suite tests passed, zero failed. The final saved-preference/local-voice changes also passed the 23 affected tests. Repository function/sandbox validation passed.
