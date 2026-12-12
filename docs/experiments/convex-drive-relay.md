# Convex-to-Drive experiment evidence

## At a glance

Browser cloud uploads consume local bandwidth and stop when the browser closes.
The implemented default-off experiment submits metadata and runs bounded Drive transfers through the user's Convex deployment.
A live run on 2026-12-12 relayed 40 small images into Drive; larger files, integrity, and cost remain unmeasured.

## Live boundary

The inspected target is `dev:content-mongoose-243`, at `https://content-mongoose-243.convex.cloud`.
Inspection was read-only and emitted variable names and presence only.
`SYNC_SHARED_SECRET` is present.
`RELAY_ENABLED`, `RELAY_DRIVE_CLIENT_ID`, `RELAY_DRIVE_CLIENT_SECRET`, `RELAY_DRIVE_REFRESH_TOKEN`, and `RELAY_DRIVE_FOLDER_ID` are missing.
Optional byte, lifetime, and retry variables are also absent.

No backend deployment, Drive mutation, credential copy, or provider upload occurred during this implementation run.
The proposed isolated destination is `XMD issue-96 relay experiment`.
Deployment approval and explicit provisioning are prerequisites for the live experiment.

| Required observation | Result |
| --- | --- |
| Small image transferred into Drive | Not run: deployment credentials missing |
| Increasing video sizes | Not run |
| 512 MiB source, if cap permits | Not run; default cap permits exactly 512 MiB |
| Drive file ID and byte-length comparison | Not run |
| Source-versus-Drive content integrity | Not run |
| Browser closed after durable acceptance | Not run |
| History after reopening | Tested with substituted HTTP only; not observed live |
| Source-host server access | Not measured |
| Transfer elapsed time | Not measured |
| Actual bytes relayed | Not measured |
| Actual retries | Not measured |
| Convex usage and billing | Not measured |
| Peak Node memory | Not measured live |

The boundary above records the first implementation run.
By 2026-12-12 the deployment carried all five `RELAY_*` variables and had relayed jobs from a real device.

## Live throughput, 2026-12-12

The owner approved a before-and-after run on `dev:content-mongoose-243`, writing into the relay's current Drive folder.
Each run sized and relayed 20 public `pbs.twimg.com` images (5 to 19 kB, 219,950 bytes in total) under the device id `relay-bench`.
The first run used the deployed single-lease relay; the second ran after deploying the per-job-lease relay.

| Measure | Single global lease | Per-job leases |
| --- | --- | --- |
| Size probe, 20 sources | 3.1 s (8 parallel `probe` calls) | 0.9 s (one `probeBatch` call) |
| Submission to last confirmed status | 42.3 s | 3.0 s |
| Total | 45.4 s | 3.9 s |
| Completed / failed / retries | 20 / 0 / 0 | 20 / 0 / 0 |
| Distinct Drive file ids | 20 | 20 |

The live speedup at 20 files is 11.6 times, against about 117 times in the 200-file simulation.
Twenty files fill only 20 of the 64 transfer slots, so the run measures one parallel wave plus fixed start-up cost.

A 200-file sweep on the per-job-lease relay then took 20.1 seconds: 7.4 seconds to size the sources and 12.7 seconds from submission to the last confirmed status.
All 200 jobs completed with no failures or retries, under 200 distinct Drive file ids.
The single-lease relay was not re-run at 200 files; at its measured 2.1 seconds per file and 0.155 seconds per probe it extrapolates to about 454 seconds.
That puts the live speedup near 23 times overall and 33 times for the transfer phase alone.

The live figure falls short of the simulation because a transfer in a full parallel wave took about 4 seconds, against 2.1 seconds when it ran alone.
Sizing 200 sources took 3 to 5 seconds in repeat runs whether sent as one `probeBatch` call or split across twenty, so the limit sits beyond the action's own fan-out.
One of 1,200 repeat probes returned no size; `probeBatch` now tries a source twice before reporting it unknown.
A follow-up change raised the live-lease cap from 64 to 256 and moved the batched probe to `relayProbe:batch`, outside the Node runtime.
Sizing 200 sources then took 0.7 to 0.8 seconds in three repeat runs.
A second 200-file sweep took 8.2 seconds: 0.7 seconds to size the sources and 7.5 seconds from submission to the last confirmed status.
All 200 jobs completed with no failures or retries, under 200 distinct Drive file ids, and no Drive rate limit surfaced as a job retry.
Against the extrapolated 454 seconds this is about 56 times, still below the simulated figure.
The 7.5-second transfer phase includes 1.2 seconds for the submission call itself.
Each cap was measured once, with 5 to 19 kB images; larger files were not tested.

A trial then ran transfers of files up to 2 MiB in an action outside the Node runtime, with 128 transfers per action.
It was not kept.
A 200-file sweep completed in 9.0 seconds, no faster than the Node workers, so Node start-up is not what bounds the transfer phase.
A 400-file sweep completed 357 files within 10 seconds and left 43 leased with an open Drive session and no recorded error; the cause was not found because the deployment logs for that window could not be retrieved.
After the trial was reverted and the Node relay redeployed, lease expiry reclaimed all 43 after 11 minutes, and the sweep ended with 400 completed jobs, no failures, and 400 distinct Drive file ids.
That is the only live observation of lease recovery, and it shows a stranded transfer waited the full lease, then 11 minutes, before it was retried.
The single-lease relay was later redeployed and measured at 200 files: 361.5 seconds in total, 8.7 seconds to size the sources and 352.8 seconds to transfer, with 200 completed jobs and no retries.
That is 1.81 seconds per file, so the 454-second extrapolation above was too high.
Against the measured baseline the 200-file speedup is about 18 times at the 64 cap and about 44 times at the 256 cap, not 23 and 56.

A 1,000-file sweep on the Node relay at the 256 cap took 77 seconds and did not complete: 912 jobs completed, the last after 44 seconds, and 88 failed permanently with `Drive resume probe failed`.
About 590 files completed in the first 17 seconds, roughly 35 files per second, before a 10-second gap consistent with Drive rate limiting; the failed jobs' response status was not recorded.
The failures follow from charging a rate limit that outlasted the in-action retries against each job's three attempts.
The relay now requeues such a job with a 15 to 30 second delay and no failure count, retries a failed checkpoint save up to four times, reports the resume probe's status, and holds a lease for 3 minutes instead of 11.
These changes pass the backend tests but have not been exercised live under a rate limit, so completeness above about 600 files in one burst is unproven.
Sustained throughput is bounded by Drive's per-user rate limit, not by the relay's parallelism.

All benchmark jobs ran under the device id `relay-bench`.
`relayBench:clean` moved their 2,152 Drive files to the trash and removed their job rows; the 88 failed jobs had no Drive file.
`bun run bench:relay 50`, run from `backend/`, repeats the measurement with a live progress line, compares against 1.81 seconds per file, and trashes its own files unless `--keep` is passed.
A 20-file run of that command took 5.9 seconds, against 3.9 seconds in the first 20-file run, so single runs vary by seconds.
In both 200-file runs the first file completed about 2.5 seconds after submission, which bounds what a single wave can gain.
Status polling every 200 ms bounds the timing resolution.
Completion was read from authenticated status, where each job's confirmed offset equals its total; Drive files were not re-downloaded or hashed.
Convex usage, billing, and Drive quota limits under sustained parallel transfers were not measured.

## Local evidence

Convex tests exercise authenticated submission through persisted public status and substituted Drive HTTP responses.
They verify stable identity after an ambiguous final response and recovery from a partially received 8 MiB chunk.
The recovered bytes match the fixture; no second Drive file identity is allocated.

Other tests cover duplicate and conflicting submissions, missing configuration, per-job fencing, the active-lease cap, lease expiry, and retry exhaustion.
They cover Drive rate limits on session creation and on a chunk upload, and batched size probes.
They cover provider pause, master disable, disconnect, oversized headers, oversized streams, expired sources, and unsafe redirects.
A regression test refuses partial recovery of a small source when its original strong validator is absent.
Extension tests cover metadata-only queue submission, absent disk requests, browser-upload exclusion, retained ownership, and offline history reconciliation.
Recovery regressions cover deployment disable, disconnect during completion, and confirmed submission rejection, including Convex HTTP 560 errors.
They also cover origin-bound status credentials, offline ordinary-download budgets, mandatory remote size admission, and reservation-bounded transfers.
Ambiguous submissions remain reserved; later authentication failure does not release their ownership.

Validation results for this implementation:

- Extension suite: 147 files and 2,383 tests passed.
- Backend suite: five files and 75 tests passed, including 19 relay tests.
- Backend TypeScript check passed.
- Production extension build passed; output size was 841.97 kB.
- Package boundaries passed across 345 modules and 1,171 dependencies.
- Environment reference audit and sensitive-value scan passed.
- `bun run check` passed formatting, lint, environment audit, and WXT preparation, then failed at TypeScript.
- Its 250 TypeScript diagnostics exactly match baseline `00616277` after normalizing source positions.

The existing `/virtual:stylex.css` build warning remains.
Browser visual inspection was not performed during this implementation run.

These are controlled tests, not live provider measurements.
Passing tests cannot establish Convex outbound-streaming behavior, Google authorization, real source access, or billing suitability.

## Measurement procedure after provisioning

1. Obtain approval for the exact development deployment, schema/function diff, isolated Drive folder, and approved source URLs.
2. Start with one small image from an allowed public media host and record its byte length and SHA-256.
3. Submit through the extension and record durable acceptance before closing the browser.
4. Observe authenticated server status independently until terminal completion or explicit failure.
5. Retrieve the resulting Drive file using its returned ID, not an action's success response alone.
6. Compare Drive byte length and downloaded SHA-256 against the source.
7. Reopen the browser and verify Download History and Saved state reconcile without disk or browser transfer.
8. Repeat with progressively larger approved videos; include 512 MiB only when both source and configured cap permit it.
9. Record source host, elapsed time, chunk count, failures, confirmed offsets, peak RSS, and observed deployment usage.
10. Stop on unexplained duplication, integrity mismatch, unsafe source behavior, or approaching account quotas.

Use only approved source URLs; do not widen the source allowlist to make a fixture convenient.
Do not record private session URLs, OAuth values, shared secrets, or credential-bearing command output.

## Limits and interpretation

The chunk target is 8 MiB.
Each job holds its own fenced lease; at most 256 are live at once, with up to 32 transfers per action.
Each action has a 120-second local deadline, below the documented ten-minute Convex action limit.
The eleven-minute fencing lease prevents replacement execution before that platform deadline expires.

A simulated 200-image sweep, at 100 ms per outbound request, ran from size probe to confirmed status in 1.2 seconds.
The earlier single global lease needed 142.7 seconds for the same sweep, about 117 times longer.
Each file took 3.02 outbound transfer requests against 7, and every file completed exactly once.
`backend/convex/relay-throughput.test.ts` reproduces the figure; it is a simulation, not a provider measurement.
Real throughput is bounded by Drive's per-user request quota, which the simulation does not model.
The worker backs off and halves its concurrency on a Drive rate-limit reply, so quota pressure slows transfers and does not fail them.
The default 512 MiB byte cap, one-hour job lifetime, and three-failure limit are configuration, not proven throughput limits.
Remote admission requires a positive backend HEAD size; unavailable sizes fail before acceptance.
The accepted size caps the job's source bytes, preventing an underestimated source from exceeding its daily reservation.
Retransmission bandwidth remains separate from accepted-byte accounting.
Ordinary downloads use local receipt accounting without depending on a reachable deployment.
Retained shared sync secrets remain sensitive local storage and require the same protection as existing sync settings.

Public status records source bytes read, acknowledged upload-call bytes, failure count, accepted time, update time, and sampled peak RSS.
Transport failures can make acknowledged-call counters undercount actual transmitted bytes.
A peak RSS sample is not a continuous peak-memory trace.
Dashboard invocation and bandwidth measurements must therefore accompany application counters.

A 512 MiB file needs at least 64 chunks: this is an estimate, excluding partial retries and metadata requests.
Each chunk incurs authorization checks and a transactional checkpoint, batched with those of other transfers in the same action.
One action carries as many chunks as fit in its 90-second claim window.
Do not infer actual billing from file size alone.

Current platform references were fetched during implementation:

- [Convex actions](https://docs.convex.dev/functions/actions): external fetch support and action timeout.
- [Convex limits](https://docs.convex.dev/production/state/limits): runtime and usage limits depend on the deployment plan.
- [Drive uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads): resumable sessions and confirmed Range semantics.

Drive documents 256 KiB chunk multiples, expiring resumable sessions, and pre-generated IDs for idempotent creation.
HTTP action response limits alone do not establish Node outbound-transfer feasibility.
Full-file memory estimates likewise do not prove streaming video impossible.

## Recommendation

Keep the feature default-off and label it experimental.
Do not claim live success, arbitrary video support, or a cost advantage until the measurement procedure completes.
Reassess the per-chunk scheduling and checkpoint cost using actual deployment usage before broadening the experiment.
