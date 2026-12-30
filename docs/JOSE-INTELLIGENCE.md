# Jose: intelligence, verification and conversation

Jose solves unfamiliar problems, checks difficult conclusions, and hands what was proved to Donut. Donut owns organizational memory, workflow registration, scheduling and permissions. Jose adds no second store, scheduler or worker registry.

## Ownership (base commit `405a7d3`)

| Part | Owner | Files |
|---|---|---|
| Contracts, wiring, docs | Jose Claude, coordinator | `lib/jose-intel/contracts.mjs`, `lib/jose-intel/{index,system-checks}.mjs`, `lib/jose-mcp.mjs`, `test/jose-intel-{contracts,actions}.test.mjs`, this file |
| A: intelligence and research | Jose Claude, session A | `lib/jose-intel/{policy,investigate,strategies}.mjs`, `test/jose-intel-{policy,investigate}.test.mjs` |
| B: auditor and transfer | Jose Claude, session B | `lib/jose-intel/{auditor,checks,transfer}.mjs`, `test/jose-intel-{auditor,transfer}.test.mjs` |
| C: conversation and voice | Jose Claude, session C | `public/voice.js`, `public/voice-*.mjs`, `public/voice.css`, `netlify/functions/voice.mjs`, `test/voice-*.test.mjs` for what it changes |
| Runtime, delegation, voice workers, install | Jose Codex | `lib/jose-delegation.mjs`, `lib/jose-execution/`, `lib/voice/worker-router.mjs`, `lib/voice/private-*.mjs` |

`lib/` is `netlify/functions/lib/`. No one edits another owner's files.

## Contract, version 1

`contracts.mjs` is the source. It is strict: an unknown field is an error.

- **Package**: `validatePackage(value, { scope })`. A `verified` or `refuted` claim must cite evidence that Jose gathered (`independent: true`) and that is not earlier knowledge. Use `verifiedClaims(pack)` for the only claims that may be stored as facts. A workflow is always `suggested`.
- **Finding**: `validateFinding(value)`. `confirmed` and `cleared` need independent evidence. `confirmed` also needs steps to reproduce, a remedy and acceptance criteria.
- **Scope**: `assertScope(value, callerScope)` refuses another company or project.
- **Events**: `createTelemetry({ sessionId, emit })` sends the Agent Flow names Donut and `jose-delegation.mjs` already use. Metadata only. A count that was not measured is absent, not zero.
- **Voice**: `primary`, `backup`, `reconnecting`, `unavailable`.

## Joining Codex's runtime

`intelligenceActions(deps)` in `index.mjs` returns actions for `createJoseDelegation({ actions })`. All are reads and safe to retry. The host merges them into its action map and grants them.

| Action | Reasoning | Input |
|---|---|---|
| `investigate` | `zero-inference` | `{ problem }` |
| `audit` | `zero-inference` | `{ subject: { kind, ref }, criteria: [ids], claims }` |
| `investigate_local`, only with `local: true` | `strictly-local` | `{ problem }` |

- The host registers audit criteria by id: `criteria: { id: { target, text, collector, check, options, maxAgeMs } }`. A caller names ids only, so its words never become a fact.
- A result proves a claim only with a real time, no older than the test's `maxAgeMs` (15 minutes by default).
- The host supplies `tests`, `collectors`, `checks`, `criteria`, and optionally `coverage`, `knowledge`, `workflows`, `outbox`, `emit`. `system-checks.mjs` makes tests and a collector from Jose's diagnostics.
- Company, project and caller come from `context.principal`. Input that names a scope or a mode is refused.
- The actions call only what the host registered. They cannot delegate, so a request cannot come back in a circle.
- A model is used only through `context.infer`, which charges Codex's budget. No action uses an external provider.
- With an `outbox`, a retried job queues one package. `acknowledge(scope, id, receipt)` needs the scope.
- Execution and package ids stay under 40 characters. The host's secret guard rejects longer unbroken text.

## Chat tools (off by default)

`jose_investigate` and `jose_verify` appear only with `JOSE_INTEL=1` and `JOSE_INTEL_PROJECT=<Donut project id>`. They are for the owner key or an active Desk admin with their own key. The shared key is always refused. They read the same diagnostics as the Diagnostics page and call no model. Remove `JOSE_INTEL` to turn them off.

- The answer uses diagnostics that can be up to about 90 seconds old. Each item shows its time.
- Groq is not judged, because its default check only shows that a key is present.
- `unresolved`, `unknown` and `blocked` mean not checked. They never mean fine.
- Reusing a known check skips the others, and the result says how many.
- The tools return the package. They do not store it or send it to Donut.

## Desk writes on a call

- A confirmed write is claimed once, at the moment it is sent. Voice, text and click share that claim.
- After the claim, a cancel, a new message or a closed page does not stop the write. Its outcome is kept and told on the next turn.
- If the outcome is unknown, Jose says to check the Desk, and warns before the same request can be confirmed again.
- Merging with Codex's `0638b7c` conflicts in four places, all in `voice.mjs`. Keep `answerTurn` and pass `privateVoice` through it and `turn`. Keep both `fetchImpl: deskWrites` and `localOnly: Boolean(privateVoice)`. Without `deskWrites` the once-only guard is gone.
- An outcome that is cut off is told on the next turn, unless the page reports that its answer was shown and had started to sound (`told` on `cancel` and on the next `turn`). A lost connection before that means it is told again.
- Known limits: the repeat warning needs the same details. Outcomes live only in the call.

## What Donut does with a package

Agreed with the Donut Claude session on 2026-12-29. Donut's side is being built and is not ready.

- `importPackage(scope, pack)` in `daemon/ext/intelligence.mjs` takes the package unchanged. Donut keeps its own copy of the validator and of `problemSignature`, so tell the Donut owner before changing either.
- A `verified` claim arrives as a hypothesis that Jose attested, with higher confidence. It becomes a Donut fact only after Donut's own evidence or the owner's action, because no authenticated Jose channel exists there yet.
- `organization` is exactly `a2z` or `lcp`. Jose here sends `a2z` only. `project` is the Donut project id. Donut takes the person from its own sign-in. `restricted` is refused.
- `proposeWorkflow(user, { name, steps, source })` in `daemon/ext/workforce-app.mjs` always makes a draft. Donut can run only `system.status` and `text.summary` today; other actions are kept as not runnable.
- Nothing delivers Jose's events to Donut's feed yet. That link belongs to the two Codex sessions.
