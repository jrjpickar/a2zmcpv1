# Booking jobs and contract uploads (MCP)

## Who books what
- **Hourly labor jobs**: booked here, on the Dispatch board, with `dispatch_book_preview` then `dispatch_book_confirm`.
- **Contract (Demo) jobs**: never booked here. The board refuses them. They come from the Estimating Desk and GHL (won stage). Follow them with `contract_job_status`.
- **Estimating Desk opportunities**: unchanged (`a2z_create_opportunity`, `jose_desk_*` preview and confirm).

## Contract job order on the Dispatch board
1. Job arrives (Desk / GHL / Make).
2. Project details saved.
3. First report times locked.
4. **Project Schedule saved (after the times are locked).** The board no longer needs the schedule before the first lock.
5. Contract uploaded (portal below).
Because the schedule is now owed after the lock, `scheduleSavedAt: null` on a locked job means "schedule still owed".

## dispatch_book_preview (scope `ops:dispatch:write`, read only)
Args: `firstName, lastName, clientPhone, jobAddress, reportDate, reportTime, reportEndTime, paymentTerms (net-1|7|30|45|60), crewSize 1-30` required; `monetaryValue` (dollars, 0 or more) is required too; `reportEndDate, scopeOfWork, assignedUserId` optional (`assignedUserId` defaults to the signed-in person's GHL user).
Result: `{ ok, written: false, kind: "labor", booking (phone masked), warnings: [{confirm, message}], confirmToken, sendReady, next }`.
Warnings the board will stop on: value 0 or 10000+ (`confirmValue`), date in the past or over 4 months out (`confirmDate`). A duplicate job at the same address and date is found by the board at confirm time (`confirmDuplicate`).

## dispatch_book_confirm (scope `ops:dispatch:write`, write)
Hidden and refused unless `MCP_SEND=on`, `DISPATCH_URL` and `DISPATCH_WRITE_TOKEN` are set.
Args: the same details, `confirmToken` from the preview, and `confirmValue|confirmDate|confirmDuplicate` only for warnings the person saw.
Posts to the board's `POST /api/job-action` with `Authorization: Bearer DISPATCH_WRITE_TOKEN`. The request id is derived from the person and the details, so a retry cannot book twice. `confirmToken` binds the confirm to the previewed details; it is not a secret or an approval. The board's error text (a duplicate-address message can name the existing job) is passed to the caller.
Result: `{ ok, written: true, kind: "labor", jobId|null, duplicate, ownerAssignment|null, next }`. Name, phone and address are not returned or audited.

## contract_job_status (scope `ops:contract:read`)
`{ asOf, source, stale, jobId, onBoard, isContract|null, steps: [{key, label, done: true|false|null}], next: {key, label, unknown}|null, times: {projectConfiguredAt, timesFirstLockedAt, scheduleSavedAt}, documentCount|null, documentsError|null }`.
`null` = not known (board export older than the lifecycle fields, or the Desk list failed). It is never shown as `false` or 0.
`scheduleSavedAt` is the time of the latest valid schedule save (start date and one enabled phase), so it can move later on a re-save.

## contract_documents / contract_document_link (scope `ops:contract:read`)
- `contract_documents {jobId}` -> `{ jobId, documents: [{ id, fileName, size, contentType, uploadedAt, uploadedBy }] }`. No links.
- `contract_document_link {jobId, uploadId}` -> `{ jobId, document, url, expiresAt, note }`. The URL lasts about 10 minutes.

## Upload portal
- Page: `/contracts.html`. API: `POST /api/contracts` (`begin | complete | list | link`, body has `jobId`).
- Sign-in: admin session only (the Slack admin link). Origin must equal `A2Z_ADMIN_ORIGIN`. The browser never holds the Desk key.
- Storage is the Estimating Desk's: `contract-docs` function, Backblaze B2 presigned PUT, metadata in Blobs store `a2z-contract-docs`. PDF and .docx only, 1 byte to 50 MB.
- Upload only stores and links the file. Nothing is sent to the client or attached in GHL or on the Desk job.
- The page's CSP allows `connect-src https://*.backblazeb2.com`. The B2 bucket needs a CORS rule that allows `PUT` from the MCP site origin.

## Schedule a won contract job
Same order as the board: project details, then times, then Project Schedule. The job already exists in GHL, so nothing here creates an opportunity.
- `ops_won_jobs` (scope `ops:read`): won contract jobs (newest 50), with `done: { details, times, schedule }` and the `next` step.
- `dispatch_won_job { jobId }` (scope `ops:dispatch:write`, read only): the saved details, times and schedule, plus `jobVersion` and `scheduleVersion`.
- `dispatch_schedule_preview` then `dispatch_schedule_confirm` (scope `ops:dispatch:write`): one `step` at a time. `version` is `jobVersion` for `details` and `times`, `scheduleVersion` for `schedule`. An old version is refused (409). `send: true` on the `schedule` step also sends the PDF to Slack.
- Needs `MCP_SEND=on`, `DISPATCH_WRITE_TOKEN`, `DISPATCH_EXPORT_KEY` and the core database. The `estimator` role does not hold `ops:dispatch:write`.
- Hourly booking also takes optional `toolsRequired` (list) and `nightWork` (true or false).
