# Jose execution and private voice

## Scope and ownership

The local Donut coordination manifest, schema version 1 and revision 1, assigns
Jose runtime to Jose Codex and Jose intelligence to Jose Claude. Donut owns
orchestration, workforce, scheduling, permissions and organizational memory.
This package adds a Jose-local execution queue and a worker registry adapter.
It does not provide a global scheduler. The Donut checkout was read only.

## Execution contract v1

The loopback worker is opt-in. Use Node 24 and run
`node scripts/jose-execution.mjs serve` after configuring the following
machine-local environment variables through the approved credential store.

| Variable | Purpose |
| --- | --- |
| JOSE_WORKER_TOKEN | Unique random bearer credential, at least 32 characters |
| JOSE_WORKER_ID | Authenticated principal ID |
| JOSE_WORKER_ORG | Must be a2z |
| JOSE_WORKER_PROJECT | Authorized project ID |
| JOSE_WORKER_DEVICE | Authorized device ID |
| JOSE_WORKER_HOME | Absolute path to a private local directory, mode 0700 |
| JOSE_WORKER_PORT | Loopback port, default 4317 |
| JOSE_WORKER_DESK_PERSON | Optional GHL user ID, must match worker ID |
| JOSE_WORKER_OLLAMA_MODEL | Optional installed local model name |
| JOSE_WORKER_OLLAMA_URL | Optional numeric loopback HTTP origin |
| JOSE_WORKER_ALLOW_DEEP | Set to 1 to permit explicit deep requests |

Desk reads require the existing configured integrations and an active user
in the live directory. No write action is registered by the host. Local
inference is optional. No external reasoning provider is configured.
Deep mode requires explicit server enablement and still uses local inference.
A zero-inference request cannot run an inference action. All modes enforce
bounded budgets. The host does not provide a paid fallback.

The listener binds only to 127.0.0.1 and rejects browser origins. Configure an
approved authenticated private transport separately if Donut runs on another
device. Never expose this listener publicly or forward its token to a browser.

The bearer credential identifies the configured principal and fixed scope.
Requests cannot supply grants or identity. Use distinct credentials and
worker instances for distinct principals and scopes.

| Method and path | Operation |
| --- | --- |
| GET /v1/capabilities | Version and authorized action descriptions |
| POST /v1/jobs | Submit a structured request |
| GET /v1/jobs/{id} | Read the caller's job |
| GET /v1/jobs/{id}/artifact | Download a completed JSON result |
| GET /v1/jobs/{id}/artifact?metadata=1 | Read its digest and size |
| GET /v1/jobs/{id}?stream=1 | Stream status as newline-delimited JSON |
| POST /v1/jobs/{id}/cancel | Request cancellation |
| POST /v1/jobs/{id}/suspend | Suspend at a checkpoint |
| POST /v1/jobs/{id}/resume | Resume a suspended job |
| GET /v1/events | Bounded operational Agent Flow events |

A submission contains action, input, idempotencyKey, objective,
acceptanceCriteria, mode and an optional budget with tokens, calls and
milliseconds. Reusing the key with different content is rejected. The queue
uses SQLite transactions and leases. An interrupted non-retry-safe operation
becomes uncertain and requires operator review. Do not repeat it blindly.
Cancellation is cooperative for handlers. A watchdog bounds the wait.

The CLI supports capabilities, events, submit (JSON on stdin), get, stream,
artifact, cancel, suspend and resume. Its client reads the same local token from the
environment. Example synthetic input

```json
{"action":"verify","input":{"expected":1,"actual":1},"idempotencyKey":"example-1","objective":"Verify the result","acceptanceCriteria":["Values match"],"mode":"zero-inference"}
```

## Donut worker registry

`createJoseWorkerRegistry` accepts the trusted Donut coordinator, its worker
credential, a coordinator lifetime ID, a scoped Jose delegation instance and credential, an exact
organization/project/device scope, and an action allowlist. Call `runOnce`
from the host's bounded polling loop. Registration, heartbeat, lease renewal
and completion use the Donut coordinator's fenced methods. The v1 job payload
contains version, scope, action, input, objective, acceptanceCriteria, mode
and optional budget. A stable key links a coordinator job to its durable Jose
job. A lost lease cannot acknowledge a result. The host must keep the same
private Jose queue across restarts and run its worker loop. Coordinator
credentials and the delegated principal must be bound to the same scope.
The host must implement resolveDelegationScope using authenticated policy.
Change the coordinator lifetime ID when the in-memory coordinator restarts.

The local adapter supports the coordinator interface in
`daemon/worker-coordination.mjs`. The shared manifest remains owned by Donut.
Remote transport and deployment require separate acceptance. Agent Flow events
contain operational names and IDs only. Request contents are excluded.

## Private voice v1

The existing voice path remains unchanged. The optional private worker exposes
health, STT and TTS over authenticated HTTP on loopback or HTTPS on a private
address. Use the host `deploy/voice-private-host.mjs` only after configuring
`JOSE_PRIVATE_VOICE_ENABLED=1`, a unique local token, an explicit
`JOSE_PRIVATE_VOICE_DEVICES` JSON allowlist, and numeric loopback
`JOSE_LOCAL_WHISPER_URL` and `JOSE_LOCAL_KOKORO_URL` endpoints. The host
defaults to 127.0.0.1:8891. Non-loopback binding requires TLS certificate and
key files. Configure service credentials locally where required.

The host supports whisper.cpp /inference and compatible
/v1/audio/transcriptions, and the existing Kokoro POST / contract. Verify
provider logging and retention independently. The host holds audio in bounded
memory. It does not install models or alter existing voice services.

`createPrivateVoiceFailover` requires an explicit trusted authorization
callback and configured primary-first clients. It rejects non-A2Z classes.
The callback must independently establish device membership and data
classification from authenticated context. Never trust a caller's class label
alone. Failover occurs after a failed health probe. An ambiguous dispatch is
never replayed. Cooldown permits failback. Its duplicate claims are
process-local. Multi-process deployment requires a shared atomic claim store
before use. Session continuity and streaming require host integration.
No LCP or private content may be routed to EstimatorPC.

## Deployment and rollback

The new services are opt-in. No public endpoint or automatic startup is
enabled by this change. Before installation, confirm the installed version,
back up the installed application and affected local state, verify restoration,
and complete the Windows locked-desktop, restart and isolation checks.
Reboot requires office authorization. Use the prior verified application
backup to roll back. Stop the new worker before restoring its matching state.
Do not restore a queue while a worker owns a lease.

## Optional host wiring

The local server enables private voice only when
`JOSE_PRIVATE_VOICE_ROUTING=1`. Set `JOSE_PRIVATE_VOICE_CONFIG` to an absolute
path to an owner-only JSON file. Its `workers` array contains primary-first
objects with id, origin and secret. Set `localModel` to an installed local
GGUF model and optionally `localOrigin` to a numeric loopback Ollama origin.
Private voice reasoning uses the same local model verification and never
falls back to an external provider. Its `policyModule` is an absolute path to
an owner-only local JavaScript module exporting `resolveScope`. The policy
receives the authenticated session, directory, operation, payload and abort
signal. It must return an explicit authorized A2Z scope only when the actual
payload is approved for that device. Unknown, personal and LCP content must
be denied. A misconfigured opt-in path fails closed. Use a trusted gateway
credential and restrict worker ingress to that gateway with tailnet ACLs.
Do not give the gateway bearer to end devices.

Private mode disables browser speech fallback. Private audio is returned as
one WAV response. The existing streaming path remains available when private
routing is off. A private TTS provider may impose a shorter text limit.

To run the Donut registry adapter, set `JOSE_DONUT_WORKER_ENABLED=1` and
`JOSE_DONUT_CONNECTION_MODULE` to an absolute owner-only local module path.
The module exports `createConnection({scope})` and returns the trusted
coordinator adapter, coordinatorId, workerId, workerCredential and actions.
The adapter must authenticate the Donut authority and bind the credential
to the same scope. Run `node scripts/jose-donut-worker.mjs`. The connection
module and Donut transport require owner acceptance before use. No remote
transport is created by default.

## Windows and WSL startup

The service unit and registration script are templates. Verify the actual
WSL distribution, Node path, application path, service account, local speech
endpoints and TLS configuration first. Install the unit in the authorized
distribution and enable it with systemd only after approval. Store the
environment file under /etc/jose with owner-only permissions. The Windows
startup task must run as the Windows account that owns the distribution.
It starts the systemd service and waits for it, allowing Task Scheduler to
restart the WSL process if it exits. Run the registration script with
`-WhatIf` first. A credential is required for unattended startup.

After authorized installation, verify locked-desktop STT/TTS, worker restart,
primary failure and recovery, and denied cross-company requests using
synthetic samples. Reboot only with office authorization. To roll back,
disable the task, stop the service, restore the verified previous application
and matching state, and remove the new task and unit only after review.

## Jose requests to Donut

The optional `createJoseDonutWorkflows` client uses the Donut platform-service
request contract for the deterministic `system.status` workflow only. The
trusted connection module can return `workflows` with `authorize` and
`request` functions. Bind both to the same authenticated A2Z principal and
scope. The host grants only depth-zero requests. The `donut_status` Jose
action submits with a stable idempotency key and polls for a bounded period.
Set `JOSE_DONUT_WORKFLOWS_ENABLED=1` for direct Jose requests to expose
`donut_status`. The same connection module must return `workflows` for
either launcher. Cancellation after receiving a job ID is best effort.
Cancellation during initial submission is ambiguous until Donut returns an ID.
A pending result retains the Donut job ID.
The client accepts only references it created. After restart, resubmit the
same key to recover ownership. No remote transport is enabled by default.
