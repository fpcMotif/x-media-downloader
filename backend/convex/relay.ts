import { v, type Infer } from 'convex/values'
import { makeFunctionReference } from 'convex/server'
import {
  mutation,
  query,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import { assertSecret } from './auth'
import {
  DISABLED_POLL_MS,
  LEASE_MS,
  MAX_ACTIVE,
  WORKER_SLOTS,
  limits,
  publicJob,
  relayDoc,
  relayInput,
  type RelayInputItem,
  relayProgress,
  setupReason,
} from './relayModel'
import {
  META_MEDIA_HOSTS,
  X_MEDIA_HOSTS,
  validateSourceUrl,
} from '../../src/packages/kernel/source-policy'

const MAX_BATCH_ITEMS = 200
const MAX_REQUEUE_DELAY_MS = 5 * 60 * 1000
const worker = makeFunctionReference<'action', { id?: Id<'relay_jobs'> }, null>('relayWorker:run')
const wakeRef = makeFunctionReference<'mutation', { id: Id<'relay_jobs'> }, null>('relay:wake')
const kickRef = makeFunctionReference<'mutation', Record<string, never>, null>('relay:kick')
const MAX_WORKERS = Math.ceil(MAX_ACTIVE / WORKER_SLOTS)
const hosts = [...X_MEDIA_HOSTS, ...META_MEDIA_HOSTS]

function visible(job: Doc<'relay_jobs'>) {
  return {
    mediaId: job.mediaId,
    deviceId: job.deviceId,
    execution: job.execution,
    provider: job.provider,
    status: job.status,
    path: job.path,
    at: job.at,
    acceptedAt: job.acceptedAt,
    offset: job.offset,
    failures: job.failures,
    sourceBytes: job.sourceBytes,
    uploadedBytes: job.uploadedBytes,
    peakRss: job.peakRss,
    ...(job.total === undefined ? {} : { total: job.total }),
    ...(job.fileId === undefined ? {} : { fileId: job.fileId }),
    ...(job.error === undefined ? {} : { error: job.error }),
  }
}
async function controls(ctx: MutationCtx) {
  const existing = await ctx.db
    .query('relay_control')
    .withIndex('by_key', (q) => q.eq('key', 'drive'))
    .unique()
  if (existing) return existing
  const id = await ctx.db.insert('relay_control', {
    key: 'drive',
    enabled: false,
    accepting: false,
    connected: false,
    epoch: 0,
    fence: 0,
    leaseUntil: 0,
  })
  const created = await ctx.db.get(id)
  if (!created) throw new Error('Relay control persistence failed')
  return created
}

export const setup = query({
  args: { secret: v.string() },
  returns: v.object({
    available: v.boolean(),
    reason: v.union(v.string(), v.null()),
    chunkBytes: v.number(),
  }),
  handler: (_ctx, { secret }) => {
    assertSecret(secret)
    const reason = setupReason()
    return { available: reason === null, reason, chunkBytes: 8 * 1024 * 1024 }
  },
})

export const control = mutation({
  args: {
    secret: v.string(),
    enabled: v.boolean(),
    accepting: v.boolean(),
    connected: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    assertSecret(args.secret)
    const current = await controls(ctx)
    await ctx.db.patch(current._id, {
      enabled: args.enabled,
      accepting: args.accepting,
      connected: args.connected,
      epoch: current.epoch + (current.connected && !args.connected ? 1 : 0),
    })
    const queued = await ctx.db
      .query('relay_jobs')
      .withIndex('by_status_next', (q) => q.eq('status', 'queued'))
      .take(MAX_ACTIVE)
    await startWorkers(ctx, queued.length)
    return null
  },
})

async function startWorkers(ctx: MutationCtx, jobs: number): Promise<void> {
  const count = Math.min(MAX_WORKERS, Math.ceil(jobs / WORKER_SLOTS))
  await Promise.all(Array.from({ length: count }, () => ctx.scheduler.runAfter(0, worker, {})))
}

async function submitBatchCore(
  ctx: MutationCtx,
  secret: string,
  items: ReadonlyArray<RelayInputItem>,
) {
  assertSecret(secret)
  if (items.length === 0) return []
  if (items.length > MAX_BATCH_ITEMS) throw new Error('Batch exceeds 200 items limit')
  for (const input of items) {
    if (
      !input.deviceId ||
      input.deviceId.length > 200 ||
      !input.mediaId ||
      input.mediaId.length > 500 ||
      input.sourceUrl.length > 8192 ||
      input.path.length > 1000 ||
      input.contentType.length > 100
    )
      throw new Error('Invalid relay metadata')
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(input.budgetDay) ||
      !Number.isSafeInteger(input.estimatedBytes) ||
      input.estimatedBytes <= 0
    )
      throw new Error('Invalid acceptance budget metadata')
    validateSourceUrl(input.sourceUrl, hosts)
    if (
      input.path.split('/').length > 8 ||
      input.path
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))
    )
      throw new Error('Invalid planned path')
    if (!/^(image|video)\/[a-z0-9.+-]+$/.test(input.contentType))
      throw new Error('Unsupported media content type')
  }
  const deduped = new Map<string, RelayInputItem>()
  for (const input of items) {
    const key = `${input.deviceId}:${input.mediaId}`
    const seen = deduped.get(key)
    if (seen) {
      if (
        seen.sourceUrl !== input.sourceUrl ||
        seen.path !== input.path ||
        seen.contentType !== input.contentType
      )
        throw new Error('Relay idempotency conflict')
    } else {
      deduped.set(key, input)
    }
  }

  const resultMap = new Map<string, { mediaId: string; id: Id<'relay_jobs'>; created: boolean }>()
  const toInsert: RelayInputItem[] = []

  for (const input of deduped.values()) {
    const existing = await ctx.db
      .query('relay_jobs')
      .withIndex('by_device_media', (q) =>
        q.eq('deviceId', input.deviceId).eq('mediaId', input.mediaId),
      )
      .unique()

    const key = `${input.deviceId}:${input.mediaId}`
    if (existing) {
      if (
        existing.sourceUrl !== input.sourceUrl ||
        existing.path !== input.path ||
        existing.contentType !== input.contentType
      )
        throw new Error('Relay idempotency conflict')
      resultMap.set(key, { mediaId: input.mediaId, id: existing._id, created: false })
    } else {
      toInsert.push(input)
    }
  }

  if (toInsert.length === 0) {
    return items.map((input) => resultMap.get(`${input.deviceId}:${input.mediaId}`)!)
  }

  const reason = setupReason()
  if (reason) throw new Error(reason)
  const c = await controls(ctx)
  if (!c.enabled || !c.accepting || !c.connected)
    throw new Error('Relay destination is disabled, paused, or disconnected')

  const now = Date.now()
  const configuredLimits = limits()
  const folderId = process.env.RELAY_DRIVE_FOLDER_ID!

  const usageDeltas = new Map<
    string,
    { bytes: number; count: number; deviceId: string; day: string }
  >()

  for (const input of toInsert) {
    if (input.estimatedBytes > configuredLimits.maxBytes)
      throw new Error('Source exceeds deployment byte limit')

    const id = await ctx.db.insert('relay_jobs', {
      ...input,
      ...configuredLimits,
      maxBytes: input.estimatedBytes,
      execution: 'convex',
      provider: 'gdrive',
      status: 'queued',
      at: now,
      acceptedAt: now,
      epoch: c.epoch,
      fence: 0,
      leaseUntil: 0,
      failures: 0,
      nextAt: now,
      offset: 0,
      sourceBytes: 0,
      uploadedBytes: 0,
      peakRss: 0,
      folderId,
    })

    const usageKey = `${input.deviceId}:${input.budgetDay}`
    const delta = usageDeltas.get(usageKey) ?? {
      bytes: 0,
      count: 0,
      deviceId: input.deviceId,
      day: input.budgetDay,
    }
    delta.bytes += input.estimatedBytes
    delta.count += 1
    usageDeltas.set(usageKey, delta)

    resultMap.set(`${input.deviceId}:${input.mediaId}`, { mediaId: input.mediaId, id, created: true })
  }
  await startWorkers(ctx, toInsert.length)

  for (const delta of usageDeltas.values()) {
    const usage = await ctx.db
      .query('relay_usage')
      .withIndex('by_device_day', (q) => q.eq('deviceId', delta.deviceId).eq('day', delta.day))
      .unique()
    if (usage) {
      await ctx.db.patch(usage._id, {
        bytes: usage.bytes + delta.bytes,
        count: usage.count + delta.count,
      })
    } else {
      await ctx.db.insert('relay_usage', {
        deviceId: delta.deviceId,
        day: delta.day,
        bytes: delta.bytes,
        count: delta.count,
      })
    }
  }

  return items.map((input) => resultMap.get(`${input.deviceId}:${input.mediaId}`)!)
}

export const submitBatch = mutation({
  args: { secret: v.string(), items: v.array(v.object(relayInput)) },
  returns: v.array(
    v.object({ mediaId: v.string(), id: v.id('relay_jobs'), created: v.boolean() }),
  ),
  handler: async (ctx, { secret, items }) => {
    return await submitBatchCore(ctx, secret, items)
  },
})

export const submit = mutation({
  args: { secret: v.string(), ...relayInput },
  returns: v.object({ id: v.id('relay_jobs'), created: v.boolean() }),
  handler: async (ctx, { secret, ...input }) => {
    const results = await submitBatchCore(ctx, secret, [input])
    const result = results[0]
    if (!result) throw new Error('Submission failed')
    return { id: result.id, created: result.created }
  },
})

export const budget = query({
  args: { secret: v.string(), deviceId: v.string(), day: v.string() },
  returns: v.object({ bytes: v.number(), count: v.number() }),
  handler: async (ctx, { secret, deviceId, day }) => {
    assertSecret(secret)
    const usage = await ctx.db
      .query('relay_usage')
      .withIndex('by_device_day', (q) => q.eq('deviceId', deviceId).eq('day', day))
      .unique()
    return { bytes: usage?.bytes ?? 0, count: usage?.count ?? 0 }
  },
})

export const status = query({
  args: { secret: v.string(), deviceId: v.string(), mediaIds: v.array(v.string()) },
  returns: v.array(publicJob),
  handler: async (ctx, { secret, deviceId, mediaIds }) => {
    assertSecret(secret)
    if (mediaIds.length > 100) throw new Error('At most 100 status requests')
    const rows = await Promise.all(
      mediaIds.map((mediaId) =>
        ctx.db
          .query('relay_jobs')
          .withIndex('by_device_media', (q) => q.eq('deviceId', deviceId).eq('mediaId', mediaId))
          .unique(),
      ),
    )
    return rows.flatMap((row) => (row ? [visible(row)] : []))
  },
})

async function retryJobs(ctx: MutationCtx, deviceId: string, mediaIds: string[]) {
  if (mediaIds.length > MAX_BATCH_ITEMS) throw new Error('Batch exceeds 200 items limit')
  const c = await controls(ctx)
  if (!c.connected || !c.enabled) return 0
  const now = Date.now()
  const jobs = await Promise.all(
    [...new Set(mediaIds)].map((mediaId) =>
      ctx.db
        .query('relay_jobs')
        .withIndex('by_device_media', (q) => q.eq('deviceId', deviceId).eq('mediaId', mediaId))
        .unique(),
    ),
  )
  const patches = []
  for (const job of jobs) {
    if (!job || job.status !== 'failed' || job.epoch !== c.epoch) continue
    if (now - job.acceptedAt >= job.maxElapsedMs || job.failures >= job.maxRetries) continue
    patches.push(ctx.db.patch(job._id, { status: 'queued', error: undefined, nextAt: now }))
  }
  await Promise.all(patches)
  await startWorkers(ctx, patches.length)
  return patches.length
}

export const retryBatch = mutation({
  args: { secret: v.string(), deviceId: v.string(), mediaIds: v.array(v.string()) },
  returns: v.number(),
  handler: async (ctx, { secret, deviceId, mediaIds }) => {
    assertSecret(secret)
    return await retryJobs(ctx, deviceId, mediaIds)
  },
})

export const retry = mutation({
  args: { secret: v.string(), deviceId: v.string(), mediaId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { secret, deviceId, mediaId }) => {
    assertSecret(secret)
    return (await retryJobs(ctx, deviceId, [mediaId])) > 0
  },
})

interface ClaimRequest {
  readonly id?: Id<'relay_jobs'>
  readonly limit: number
  readonly fill: boolean
}

async function claimJobs(
  ctx: MutationCtx,
  request: ClaimRequest,
): Promise<{ jobs: Doc<'relay_jobs'>[]; backlog: boolean }> {
  const c = await controls(ctx)
  const now = Date.now()
  const disabled = !c.enabled || process.env.RELAY_ENABLED !== 'true'
  const uploading = await ctx.db
    .query('relay_jobs')
    .withIndex('by_status_next', (q) => q.eq('status', 'uploading'))
    .take(MAX_ACTIVE * 2)
  const live = uploading.filter((job) => job.leaseUntil > now).length
  let room = Math.max(0, Math.min(request.limit, MAX_ACTIVE - live))
  const hint = request.id ? await ctx.db.get(request.id) : null
  const expired = request.fill ? uploading.filter((job) => job.leaseUntil <= now) : []
  const due =
    request.fill && !disabled
      ? await ctx.db
          .query('relay_jobs')
          .withIndex('by_status_next', (q) => q.eq('status', 'queued').lte('nextAt', now))
          .take(room + 1)
      : []
  const candidates = new Map<Id<'relay_jobs'>, Doc<'relay_jobs'>>()
  for (const job of [...(hint ? [hint] : []), ...expired, ...due]) candidates.set(job._id, job)

  const jobs: Doc<'relay_jobs'>[] = []
  let backlog = false
  let waiting = false
  for (const job of candidates.values()) {
    if (job.status === 'completed' || job.status === 'failed') continue
    const revoked = !c.connected || c.epoch !== job.epoch
    if (revoked || now - job.acceptedAt >= job.maxElapsedMs) {
      await ctx.db.patch(job._id, {
        status: 'failed',
        error: revoked ? 'Backend Drive authorization revoked' : 'Elapsed-time limit reached',
        at: now,
      })
      continue
    }
    if (disabled) {
      waiting = true
      continue
    }
    if (job.status === 'uploading' && job.leaseUntil > now) continue
    if (job.nextAt > now) {
      await ctx.scheduler.runAfter(job.nextAt - now, wakeRef, { id: job._id })
      continue
    }
    if (room <= 0) {
      backlog = true
      continue
    }
    const leased: Doc<'relay_jobs'> = {
      ...job,
      fence: job.fence + 1,
      leaseUntil: now + LEASE_MS,
      status: 'uploading',
      at: now,
    }
    await ctx.db.replace(job._id, leased)
    jobs.push(leased)
    room--
  }
  if (jobs.length > 0) await ctx.scheduler.runAfter(LEASE_MS + 1000, kickRef, {})
  if (disabled && request.fill) {
    const queued =
      waiting ||
      (await ctx.db
        .query('relay_jobs')
        .withIndex('by_status_next', (q) => q.eq('status', 'queued'))
        .first()) !== null
    if (queued) await ctx.scheduler.runAfter(DISABLED_POLL_MS, worker, {})
  } else if (disabled && waiting && request.id) {
    await ctx.scheduler.runAfter(DISABLED_POLL_MS, wakeRef, { id: request.id })
  }
  return { jobs, backlog }
}

export const claim = internalMutation({
  args: { id: v.id('relay_jobs') },
  returns: v.union(relayDoc, v.null()),
  handler: async (ctx, { id }) => {
    const { jobs } = await claimJobs(ctx, { id, limit: 1, fill: false })
    return jobs[0] ?? null
  },
})

export const claimBatch = internalMutation({
  args: { id: v.optional(v.id('relay_jobs')), limit: v.number() },
  returns: v.object({ jobs: v.array(relayDoc), backlog: v.boolean() }),
  handler: async (ctx, { id, limit }) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > WORKER_SLOTS)
      throw new Error('Invalid claim limit')
    return await claimJobs(ctx, { ...(id ? { id } : {}), limit, fill: true })
  },
})

export const kick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now()
    const uploading = await ctx.db
      .query('relay_jobs')
      .withIndex('by_status_next', (q) => q.eq('status', 'uploading'))
      .take(MAX_ACTIVE * 2)
    if (uploading.some((job) => job.leaseUntil <= now)) {
      await ctx.scheduler.runAfter(0, worker, {})
      return null
    }
    const next = await ctx.db
      .query('relay_jobs')
      .withIndex('by_status_next', (q) => q.eq('status', 'queued'))
      .first()
    if (next) await ctx.scheduler.runAfter(Math.max(0, next.nextAt - now), worker, {})
    return null
  },
})

export const wake = internalMutation({
  args: { id: v.id('relay_jobs') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const job = await ctx.db.get(id)
    if (job && job.status !== 'completed' && job.status !== 'failed')
      await ctx.scheduler.runAfter(0, worker, { id })
    return null
  },
})

export const admissionAllowed = internalQuery({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    const c = await ctx.db
      .query('relay_control')
      .withIndex('by_key', (q) => q.eq('key', 'drive'))
      .unique()
    return !!(c?.enabled && c.connected && c.accepting && setupReason() === null)
  },
})

function holdsLease(
  job: Doc<'relay_jobs'> | null,
  c: Doc<'relay_control'> | null,
  fence: number,
  now: number,
): job is Doc<'relay_jobs'> {
  return !!(
    job &&
    c &&
    c.connected &&
    c.epoch === job.epoch &&
    job.fence === fence &&
    job.leaseUntil > now &&
    job.status === 'uploading'
  )
}

const leaseRef = { id: v.id('relay_jobs'), fence: v.number() }

export const authorized = internalQuery({
  args: leaseRef,
  returns: v.boolean(),
  handler: async (ctx, { id, fence }) => {
    const c = await ctx.db
      .query('relay_control')
      .withIndex('by_key', (q) => q.eq('key', 'drive'))
      .unique()
    return (
      !!c?.enabled &&
      process.env.RELAY_ENABLED === 'true' &&
      holdsLease(await ctx.db.get(id), c, fence, Date.now())
    )
  },
})

export const authorizedBatch = internalQuery({
  args: { leases: v.array(v.object(leaseRef)) },
  returns: v.array(v.boolean()),
  handler: async (ctx, { leases }) => {
    const c = await ctx.db
      .query('relay_control')
      .withIndex('by_key', (q) => q.eq('key', 'drive'))
      .unique()
    const now = Date.now()
    const open = !!c?.enabled && process.env.RELAY_ENABLED === 'true'
    const jobs = await Promise.all(leases.map((lease) => ctx.db.get(lease.id)))
    return leases.map((lease, index) => open && holdsLease(jobs[index] ?? null, c, lease.fence, now))
  },
})

const checkpointEntry = {
  ...leaseRef,
  progress: v.object(relayProgress),
  release: v.boolean(),
  completed: v.boolean(),
  error: v.optional(v.string()),
  permanent: v.optional(v.boolean()),
  delayMs: v.optional(v.number()),
}
const checkpointValidator = v.object(checkpointEntry)

async function applyCheckpoint(
  ctx: MutationCtx,
  c: Doc<'relay_control'>,
  now: number,
  args: Infer<typeof checkpointValidator>,
): Promise<{ accepted: boolean; requeueIn: number | null }> {
  const job = await ctx.db.get(args.id)
  if (!holdsLease(job, c, args.fence, now)) return { accepted: false, requeueIn: null }
  const failures = job.failures + (args.error ? 1 : 0)
  const failed = args.error && (args.permanent || failures >= job.maxRetries)
  let status: Doc<'relay_jobs'>['status'] = 'uploading'
  if (args.completed) status = 'completed'
  else if (failed) status = 'failed'
  else if (args.release) status = 'queued'
  const wait = Math.min(Math.max(args.delayMs ?? 0, 0), MAX_REQUEUE_DELAY_MS)
  const nextAt = now + (args.error ? 2 ** failures * 1000 : wait)
  await ctx.db.patch(job._id, {
    ...args.progress,
    status,
    failures,
    nextAt,
    at: now,
    error: args.error,
  })
  return { accepted: true, requeueIn: status === 'queued' ? Math.max(0, nextAt - now) : null }
}

async function applyCheckpoints(
  ctx: MutationCtx,
  entries: ReadonlyArray<Infer<typeof checkpointValidator>>,
): Promise<boolean[]> {
  const c = await controls(ctx)
  const now = Date.now()
  const accepted: boolean[] = []
  const delays = new Set<number>()
  for (const entry of entries) {
    const result = await applyCheckpoint(ctx, c, now, entry)
    accepted.push(result.accepted)
    if (result.requeueIn !== null) delays.add(result.requeueIn)
  }
  await Promise.all([...delays].map((delay) => ctx.scheduler.runAfter(delay, worker, {})))
  return accepted
}

export const checkpoint = internalMutation({
  args: checkpointEntry,
  returns: v.boolean(),
  handler: async (ctx, args) => (await applyCheckpoints(ctx, [args]))[0] ?? false,
})

export const checkpointBatch = internalMutation({
  args: { entries: v.array(checkpointValidator) },
  returns: v.array(v.boolean()),
  handler: async (ctx, { entries }) => await applyCheckpoints(ctx, entries),
})
