# ADR-0013 — Browser cloud uploads by default; opt-in Convex Drive execution

Browser uploads remain the default for Google Drive and Dropbox.
Users may explicitly select an experimental Google Drive relay through their own Convex deployment.
The relay is implemented, but real provider transfers and resource costs remain unverified.

## Browser execution

Cloud upload is default-off and independent of Direct, Fetched, and aria2 disk strategies.
With `saveToDisk: true`, browser cloud uploads run alongside the local save.
With `saveToDisk: false`, there is no disk Save Request, sidecar, or Clear-on-complete.
Admission and filename planning still apply.

The durable browser UploadJob ledger owns retries and outcomes for browser-executed jobs.
Its optional Convex mirror is best-effort metadata only.
Pausing a provider prevents new jobs; accepted jobs remain owned by their original executor.
Cloud-only Download History remains queued until provider completion, and a successful retry can repair failed history.

Browser OAuth uses PKCE through `chrome.identity.launchWebAuthFlow` in the background worker.
Google's Web application client also requires a client secret for exchange and refresh.
That user-supplied secret resides in extension storage and is sent to Google's token endpoint.
Dropbox does not require a client secret for this flow.
The extension bundle contains no provisioned private credentials.

Google Drive currently uses the full Drive scope; Dropbox uses app-folder access.
Files follow the planned filename's directory structure, not an inferred author folder.
Public distribution still requires evaluating provider verification and token-storage risks.
The experimental relay is not a public multi-user OAuth service.

## Experimental server execution

`convexDriveEnabled` defaults to false.
The extension requires deployment setup, backend authorization, and Drive Upload enabled.
The relay executes Google Drive only.
It can run with disk saving on, and next to an active Dropbox destination.
With the relay selected, Drive media goes to the server and never to the browser uploader.
Dropbox media always uses the browser uploader.
An unavailable experimental path fails visibly; it never silently falls back to browser upload or disk saving.
With disk saving on, the local save proceeds and only the relay submission fails.
Enabling the experiment turns disk saving off; the user can turn it back on.

One Media Item can therefore have two executors: the server for Drive and the browser for Dropbox.
Each executor reports its own Cloud-only history outcome.
The history row completes when either executor completes, and a later failure of the other does not change it.
Local daily usage is not charged for browser uploads while the experiment is on.

The browser submits only Media Item identity, source URL, planned path, content type, and originating device.
Size admission uses an authenticated backend HEAD probe rather than a browser source request.
The server accepts jobs idempotently by device and Media Item, rejecting conflicting source or target metadata.
Remote daily usage is charged atomically with new durable acceptance, keyed by originating device and local calendar day.
Remote admission combines that server tally with ordinary local usage, even after a lost acceptance response.
Ordinary downloads use retained local receipt accounting instead of querying Convex.
Every remote candidate requires a positive backend HEAD size, even when the user disables size filters.
Unknown sizes fail before submission; accepted byte charges also cap the job's maximum source size.
Changed or underestimated sources cannot upload beyond that reservation.
Retries and duplicate acceptance do not increment the tally; transfer telemetry separately records observed bytes.

Server UploadJobs live separately from the browser mirror.
Only authenticated submission authorizes execution; mirror updates cannot do so.
An extension receipt preserves execution ownership and the original deployment across settings changes and restarts.
It retains the original shared sync secret in local extension storage, never provider OAuth credentials.
Status and remote budget queries use each receipt's deployment and authentication, not the currently selected deployment.
Confirmed submission rejection releases the receipt; ambiguous acceptance remains fenced until retry or status confirms server ownership.
This conservative reservation prevents a lost acceptance response from creating a second browser transfer.
Accepted server jobs never enter the browser uploader or disk queue.
Download History reconciles queued, failed, retry, and completed states, including completion while the browser was closed.
Saved requires confirmed Drive completion, not durable queue acceptance.

Deployment-only OAuth credentials and the destination root are provisioned explicitly.
The worker never receives browser cookies or copies extension OAuth secrets.
Its source hosts and redirect policy are shared with the extension's public-media policy.
Private Drive session URLs, source validators, offsets, and leases stay in internal server state.
Authenticated public status excludes sessions and credentials.

## Transfer constraints

Each job holds its own fenced lease, so transfers run in parallel.
At most 256 leases are live at once, and one Node action runs up to 32 transfers.
A worker action claims a batch of due jobs, refills its free slots as transfers finish, and stops claiming after 90 seconds.
It shares one Drive access token and one batch of pre-generated file identities across its transfers.
Authorization checks and checkpoints from concurrent transfers are coalesced into batch calls.
Each transfer still checks its lease before every outbound request and at every checkpoint.
A fresh job opens its Drive session while the source downloads.
It skips the initial reconciliation read, because no creation was attempted under an identity allocated in the same run.
Drive's own completion reply confirms the file identity and size; a reply that lacks either falls back to the reconciliation read.
Chunk buffers share a 96 MiB budget per action, so twelve full 8 MiB chunks can be in memory at once.
The action keeps its 120-second local deadline; a transfer cut off by it is requeued without spending a retry.
The eleven-minute lease exceeds Convex's documented ten-minute action deadline.
A scheduled sweep reclaims expired leases; reclaiming raises the job's fencing token, which every checkpoint checks.

A Drive rate-limit reply (429, 503, or a rate-limit 403) is not a job failure.
The worker honors `Retry-After`, halves its transfer slots, and retries idempotent requests up to four times.
A rate-limited chunk upload re-reads Drive's confirmed offset before it sends more bytes.

The extension sizes a whole sweep through one `relayProbe:batch` action call per 200 sources.
It falls back to one probe call per source on a deployment that lacks that action.

Drive file and folder identities are allocated and persisted before creation.
The worker reconciles the stable file identity before retrying ambiguous creation or completion.
It probes the private resumable session before continuation and trusts only Drive-confirmed offsets.
Large sources require valid HTTP Range responses, a consistent total, and a matching strong ETag.
Every partial continuation also verifies the original resolved URL and strong validator, including small sources.
Small non-ranged sources can finish within one chunk; unsafe larger continuations fail explicitly.
Streaming reads enforce byte limits even without a trustworthy Content-Length.

Default limits are 512 MiB per source, one hour of total job lifetime, and three failures.
Job lifetime is not an action timeout.
Provider pause closes admission but drains accepted jobs.
Master disable suspends requests at a safe boundary; disconnect invalidates accepted authorization permanently.
Turning off the experiment alone retains accepted status and does not change job ownership.

## Trade-offs and evidence

Full buffering would exceed memory for some videos, but bounded streaming does not require full buffering.
Memory limits alone therefore do not establish whether Convex can relay a particular video.
Per-chunk actions and checkpoints add invocation and database costs, which require actual usage measurements.
No arbitrary file-size, duration, source-access, or cost guarantee is made.

Convex tests substitute HTTP responses at the external boundary and verify persisted outcomes and Drive identity reconciliation.
They do not replace the required small-image, increasing-video, integrity, browser-closed, and reopen experiments.
See [cloud setup](../cloud-upload-setup.md) and [measured experiment status](../experiments/convex-drive-relay.md).
