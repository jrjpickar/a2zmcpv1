# Jose reliability pass: listening, tasks, lookups

Local only. Nothing pushed, deployed, or run against the live Desk, Make, Slack, mailbox or a real call.

## Root causes found

| Symptom | Cause | Fix |
|---|---|---|
| Jose answered "Hey Jose, I need you to draft..." | The mic worklet ends a turn after 0.36 s of quiet, and every ended utterance was a turn. Chrome recognition sent every final result at once. | `public/voice-endpoint.mjs`: a sentence that stops on a dangling word ("draft", "to", "and") is held. Audio path: the server transcribes, returns `held:true`, refunds the turn. Page path: `createTurnJoiner`. The page sends `force` after 2.5 s so a caller who really stopped is answered. Worklet quiet 0.36 s to 0.5 s. |
| "to Art Jr." not understood | No task state across short turns. | `jose-task.mjs` `emailTurn`: action, recipient, address, body, what Jose asked. Names matched with Jr/Junior folding and one misheard word allowed (asks "Did you mean...?"). |
| Estimating Desk no-match loop | `deskRequest` treated any short phrase as a job name (`clarifyingName`) and reused the last failed `state.query` for every later turn. | New requests drop carried state. A miss sets `missing`, which stops query reuse. Failed queries are remembered 5 min (`guardCheck`/`guardRecord`). |
| "Look on the dispatch board" hit the Desk | No source routing. | `sourceFor`/`isDispatchQuestion`. Dispatch goes to the operating report (`dispatchToday`), never the Desk. |
| 707 East Vermont Avenue vs 707 E VERMONT AVE, ANAHEIM | Literal search. | `normalizeAddress`, two bounded query forms, then one job search fallback, matched with `sameAddress`. |
| Late result overwrote the current task | Check-then-write was not atomic. | State writes happen inside the store update and check `active === turn id`. |

## Behavior now

- **Most recent** = a job's last update date (`updatedAt`), a change order's created date. Jose says which. No dates or a tie: he asks.
- **Failures are told apart:** no results, denied, unsupported, upstream. An empty result is never worded as an error, and an upstream failure is never worded as "does not exist".
- **Capabilities** come from configured tools and the caller's access (`capabilities()`), one answer for the same question. Jose never sends email or messages and cannot read Slack.
- **Typed vs external:** words in the call are "received". Text is claimed only after an unread-texts read. Slack and email are stated as not read.
- **Email:** preview, exact `confirm`, saved as a Drafts entry with a fixed draft ID (a retry cannot make a second draft). Bound to the signed-in user, 5 minute expiry, hash checked. Never sent.
- **Held previews:** a new request about something else marks a held Desk preview `suspended`, so a later "confirm" refuses with an explanation.
- **Retrieval:** `lookup-cache.mjs`. Key = user + scope + source + query. Freshness: job 30 s, list 60 s, texts 15 s, dispatch 60 s, contacts 5 min. Concurrent identical reads share one request. "refresh" bypasses. A write clears that user's entries. Source down: copy under 5 min old is returned and labeled stale. At most 4 in flight. No background polling was added.

## Measured (fixtures, fake clock)

| Utterance | Added wait before reply |
|---|---|
| finished question or command | 0 ms |
| "I need you to draft an email" (usually a name to come) | 700 ms |
| "I need you to draft" / "to" / "and" / greeting only | 1800 ms, then answered; never more than 4000 ms total |
| continuation arrives 1 s later | no extra delay once the sentence completes |

Tool calls, replayed Lacy scenario: 1 job search for the contractor, 1 Desk preview, 1 write. Two identical list questions: 1 job search. Same failed query twice: 1 search.

## Diagnostics and feedback (`jose-diagnostics.mjs`)

Events are kinds, source, reason, latency bucket and a daily hash of the user. No transcripts, names, addresses, record IDs or audio. 14 day in memory retention, per instance. `forgetUser()` deletes one person's events. Voice action `feedback` accepts `cut_me_off`, `wrong_name`, `wrong_job`, `wrong_system`, `too_slow`, `other` plus an optional typed note. Nothing goes to personal memory. Nothing changes prompts, models, code or permissions automatically: `summary()` lists recurring kinds, and a person turns one into a regression test and a reviewed change.

## Not done / limits

- **No UI button for feedback.** The action exists. Another session is rebuilding the call screen in `public/voice.js` and `admin-link.*`, so I made only the endpointing hook there.
- **Dashboard vs Tailscale call:** both mount the same `mountVoice` and call `/api/voice`. They differ only in auth (dashboard key vs signed Slack launch link). I did not change auth or `server/index.mjs`. Not traced end to end on the live VM.
- Held-sentence timing is verified with a fake clock and a fake STT, not with a real microphone. The 0.5 s worklet value and the 2.5 s wait need a real call to tune.
- `EDGE` list mode (`list: true` with `won: true`) is new in `edge/src/index.mjs` and must be deployed with the worker. It lists the first 50 GHL rows, newest first, then filters to won, so a very large pipeline may be incomplete (Jose says "may be incomplete" at the cap).
- Email contacts come from `JOSE_EMAIL_CONTACTS`, recent senders of the readable mailbox, and staff names (no address, Jose asks for one). No other contact source was added.
- The Desk's own address matching was not changed (Desk repo out of scope). Jose works around it with two query forms and a job search fallback.
- Browser flow not inspected.

## Checks

`deno test -A --no-check --no-lock test/` : 392 passed, 7 failed. The 7 are `test/report-cache.test.mjs` (node:test MockTimers is not supported by deno), in files this work did not touch. Run `npm test` with Node 22 to confirm.
New tests: `voice-endpoint`, `jose-task`, `jose-replay`, `jose-diagnostics`, edge list.

## Call review loop (2026-12-21)

Code: `lib/jose-learning.mjs`, `jose-review.mjs`, `jose-review-scheduled.mjs`, `public/jose-review.mjs`.

1. **Catch.** A miss is recorded when Jose repeats a question, the caller repeats a request, a call ends with a task open, or the caller taps "Jose got that wrong".
2. **Keep.** Only misses keep text: the last few turns, masked (names, addresses, phone numbers, money, message text). Good calls add to counts only. Days older than 14 are removed when a later day is written. No audio.
3. **Review.** The Jose tab shows this week and the week before, for admins only. "Mark handled" removes a miss. Set `SLACK_REVIEW_CHANNEL` for a Monday post; it holds counts, no call text.
4. **Fix and lock.** Add the call to `test/fixtures/jose-calls.json` with sample names. `test/jose-learning.test.mjs` replays every entry, so a fixed miss cannot come back unnoticed.

Jose never edits his own rules or code. After a draft he may offer to remember an address, and saves it only on a yes. "Forget Art's address" removes it.

Masking is pattern based. An unusual name in lower case can get through, so treat the review as internal.

### Timeouts

- The three A2Z exports (Estimating, Dispatch, Ledger) get one parallel copy after 3.5 s. GoHighLevel, Twilio, Make and Netlify are never doubled.
- On Netlify a warm instance keeps one source's last good value for 15 minutes when that source times out. It is marked stale.
- With one voice provider, a 429 or 5xx is tried once more.

## Who is calling, and what Jose remembers (2026-12-30)

- "Who am I", "what is my role" and "what can I access" are answered from the verified sign-in (`lib/voice/identity.mjs`). No model, report or Desk call. A shared key gets no name and no private memory, even though it acts as the operator in the Desk.
- "What do you remember about me" lists notes saved with Jose and facts saved in Donut, as one list.
- "Forget that ...", "forget my note about ..." and "change my note about X to Y" work on the caller's own items only. If several items match, Jose reads them and changes nothing. A change is read back with the old and new text.
- A short change swaps the words inside the note. "To say ..." or a longer text replaces the whole note.
- The same words are saved once.
- Not covered: memory from earlier calls ("what did we talk about last time"), and conflicting notes, which both stay until one is changed or forgotten.
