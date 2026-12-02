// Codegen-free typed builders (this package must typecheck without a linked
// deployment), mirroring sync.ts.
import {
  mutationGeneric,
  queryGeneric,
  paginationOptsValidator,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
} from 'convex/server'
import { v } from 'convex/values'
import schema from './schema'
import { assertSecret } from './auth'

type DataModel = DataModelFromSchemaDefinition<typeof schema>
const mutation = mutationGeneric as MutationBuilder<DataModel, 'public'>
const query = queryGeneric as QueryBuilder<DataModel, 'public'>

const provider = v.union(v.literal('gdrive'), v.literal('dropbox'))
const status = v.union(
  v.literal('pending'),
  v.literal('uploading'),
  v.literal('succeeded'),
  v.literal('failed'),
  v.literal('dead'),
  v.literal('skipped'),
)

const job = v.object({
  jobId: v.optional(v.string()),
  deviceId: v.optional(v.string()),
  requestId: v.string(),
  provider,
  status,
  attempts: v.number(),
  at: v.number(),
  remotePath: v.optional(v.string()),
  bytes: v.optional(v.number()),
  error: v.optional(v.string()),
})

const uploadJobDoc = v.object({
  _id: v.id('upload_jobs'),
  _creationTime: v.number(),
  jobId: v.string(),
  deviceId: v.string(),
  requestId: v.string(),
  provider,
  status,
  attempts: v.number(),
  at: v.number(),
  remotePath: v.optional(v.string()),
  bytes: v.optional(v.number()),
  error: v.optional(v.string()),
})

/**
 * Best-effort mirror of the extension's local UploadJob ledger (ADR-0013).
 * Idempotent + last-write-wins by `at` on the `by_job` index: re-sent state is
 * harmless. These mirrored jobs execute in the browser, never on the server.
 * Cannot authorize relay execution. Fails closed on the shared secret, like recordEvents.
 *
 * Same-batch duplicates of one `jobId` collapse in memory under the same
 * last-write-wins rule BEFORE any read, so each `jobId` touches the DB exactly
 * once and the reads can run concurrently. `upserted` therefore counts distinct
 * rows written, not input array entries that would have written.
 */
export const recordUploadJobs = mutation({
  args: { jobs: v.array(job), secret: v.string(), deviceId: v.optional(v.string()) },
  returns: v.object({ received: v.number(), upserted: v.number() }),
  handler: async (ctx, { jobs, secret, deviceId }) => {
    assertSecret(secret)

    type NormalizedJob = Omit<(typeof jobs)[number], 'jobId' | 'deviceId'> & {
      jobId: string
      deviceId: string
    }
    const deduped = new Map<string, NormalizedJob>()
    for (const j of jobs) {
      const resolvedDeviceId = j.deviceId ?? deviceId
      if (resolvedDeviceId === undefined || resolvedDeviceId === '') {
        throw new Error('uploads:recordUploadJobs missing deviceId')
      }
      const resolvedJobId = j.jobId ?? `${resolvedDeviceId}/${j.requestId}/${j.provider}`
      const normalized: NormalizedJob = {
        ...j,
        jobId: resolvedJobId,
        deviceId: resolvedDeviceId,
      }
      const existing = deduped.get(resolvedJobId)
      if (!existing || normalized.at >= existing.at) {
        deduped.set(resolvedJobId, normalized)
      }
    }

    const results = await Promise.all(
      Array.from(deduped.values()).map(async (j) => {
        const row = await ctx.db
          .query('upload_jobs')
          .withIndex('by_job', (q) => q.eq('jobId', j.jobId))
          .first()
        if (row === null) {
          await ctx.db.insert('upload_jobs', j)
          return 1
        } else if (j.at >= row.at) {
          await ctx.db.patch(row._id, j)
          return 1
        }
        return 0
      })
    )

    const upserted = results.reduce<number>((acc, curr) => acc + curr, 0)

    return { received: jobs.length, upserted }
  },
})

/**
 * Newest-first upload-job ledger, cursor-paginated. Reads fail closed on the
 * shared secret (ADR-0009 hardening), like the write mutation: the control-plane
 * ledger (provider, status, remotePath, bytes, device ids) is not exposed to an
 * unauthenticated caller on the discoverable `*.convex.cloud` URL.
 */
export const recentUploadJobs = query({
  args: { paginationOpts: paginationOptsValidator, secret: v.string() },
  returns: v.object({
    page: v.array(uploadJobDoc),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(v.literal('SplitRecommended'), v.literal('SplitRequired'), v.null()),
    ),
  }),
  handler: (ctx, { paginationOpts, secret }) => {
    assertSecret(secret)
    return ctx.db.query('upload_jobs').withIndex('by_at').order('desc').paginate(paginationOpts)
  },
})
