// Codegen-free typed builders (this package must typecheck without a linked
// deployment): derive the DataModel straight from schema.ts — the same thing
// `convex codegen` would emit into `_generated/server`.
import {
  mutationGeneric,
  queryGeneric,
  paginationOptsValidator,
  type DataModelFromSchemaDefinition,
  type GenericMutationCtx,
  type MutationBuilder,
  type QueryBuilder,
} from 'convex/server'
import { v, type Infer } from 'convex/values'
import schema, { syncEventFields } from './schema'
import { assertSecret } from './auth'

type DataModel = DataModelFromSchemaDefinition<typeof schema>
type Ctx = GenericMutationCtx<DataModel>
const mutation = mutationGeneric as MutationBuilder<DataModel, 'public'>
const query = queryGeneric as QueryBuilder<DataModel, 'public'>

// The `sync_events` wire shape comes from schema.ts (single source of truth).
const event = v.object(syncEventFields)
type SyncEvent = Infer<typeof event>

const wireEvent = v.object({
  eventId: v.optional(syncEventFields.eventId),
  kind: syncEventFields.kind,
  requestId: syncEventFields.requestId,
  deviceId: v.optional(syncEventFields.deviceId),
  at: syncEventFields.at,
  media: syncEventFields.media,
})

// A stored `sync_events` row as returned by reads (the table doc plus Convex's
// system fields). Used for the `recentEvents` return validator.
const syncEventDoc = v.object({
  _id: v.id('sync_events'),
  _creationTime: v.number(),
  ...syncEventFields,
})

// Materialize the latest state per request (URL/state cache), last-write-wins
// by `at`. Media is only carried forward when the event supplies it.
async function materializeState(ctx: Ctx, e: SyncEvent): Promise<void> {
  const row = await ctx.db
    .query('media_state')
    .withIndex('by_device_request', (q) =>
      q.eq('deviceId', e.deviceId).eq('requestId', e.requestId),
    )
    .first()
  const patch = {
    lastKind: e.kind,
    at: e.at,
    ...(e.media !== undefined ? { media: e.media } : {}),
  }
  if (row === null) {
    await ctx.db.insert('media_state', {
      requestId: e.requestId,
      deviceId: e.deviceId,
      // Both generalized (`postId`/`platform`) and legacy (`tweetId`) columns are
      // seeded from whichever the incoming event carries — see the migration note
      // on `media` in schema.ts. New events only ever carry `postId`/`platform`.
      postId: e.media?.postId ?? e.media?.tweetId ?? '',
      tweetId: e.media?.tweetId ?? e.media?.postId ?? '',
      ...(e.media?.platform !== undefined ? { platform: e.media.platform } : {}),
      ...patch,
    })
  } else if (e.at >= row.at) {
    await ctx.db.patch(row._id, patch)
  }
}

/**
 * Idempotent batch ingest for the extension outbox (`POST /api/mutation`,
 * path `sync:recordEvents`). The outbox delivers at-least-once; skipping on a
 * seen `eventId` makes recording exactly-once. Batches are ≤64 events
 * (≤128 doc writes) — far below the 16 MiB / 16k-docs mutation limits.
 *
 * Writes fail closed (ADR-0009 hardening): the deployment MUST set
 * `SYNC_SHARED_SECRET` and the caller MUST present a matching `secret`. A
 * `*.convex.cloud` URL is discoverable and is NOT a write capability, so the
 * URL alone never authorizes an insert.
 */
export const recordEvents = mutation({
  args: {
    events: v.array(wireEvent),
    secret: v.string(),
    deviceId: v.optional(v.string()),
  },
  returns: v.object({ received: v.number(), inserted: v.number() }),
  handler: async (ctx, { events, secret, deviceId: batchDeviceId }) => {
    assertSecret(secret)
    let inserted = 0
    for (const raw of events) {
      const deviceId = raw.deviceId ?? batchDeviceId
      if (deviceId === undefined) {
        throw new Error('recordEvents: event missing deviceId')
      }
      const eventId = raw.eventId ?? `${deviceId}/${raw.requestId}/${raw.kind}`
      const e: SyncEvent = {
        eventId,
        kind: raw.kind,
        requestId: raw.requestId,
        deviceId,
        at: raw.at,
        ...(raw.media !== undefined ? { media: raw.media } : {}),
      }
      const seen = await ctx.db
        .query('sync_events')
        .withIndex('by_event_id', (q) => q.eq('eventId', e.eventId))
        .first()
      if (seen !== null) continue
      await ctx.db.insert('sync_events', e)
      inserted += 1
      await materializeState(ctx, e)
    }
    return { received: events.length, inserted }
  },
})

/**
 * Newest-first event ledger, cursor-paginated (never fetch 10k rows at once).
 * Reads fail closed on the same shared secret as the writes (ADR-0009 hardening):
 * a discoverable `*.convex.cloud` URL must NOT expose the sync ledger (media
 * urls/tweetIds/handles, device + request ids) to an unauthenticated caller.
 */
export const recentEvents = query({
  args: { paginationOpts: paginationOptsValidator, secret: v.string() },
  returns: v.object({
    page: v.array(syncEventDoc),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(v.literal('SplitRecommended'), v.literal('SplitRequired'), v.null()),
    ),
  }),
  handler: (ctx, { paginationOpts, secret }) => {
    assertSecret(secret)
    return ctx.db.query('sync_events').withIndex('by_at').order('desc').paginate(paginationOpts)
  },
})

// The overlay sweep keeps ~30 articles mounted; the cap is generous headroom and a
// guard against an unbounded point-lookup fan-out from a malformed caller.
const DOWNLOADED_AMONG_CAP = 128

/**
 * Membership query for the timeline "Saved" status: of the given tweetIds, which
 * have at least one `completed` `media_state` row — on ANY device (the `by_tweet`
 * index ignores `deviceId`, so a post saved on a phone shows as saved on a laptop).
 * Reads fail closed on the same shared secret as the rest of the ledger.
 */
export const downloadedAmong = query({
  args: { secret: v.string(), tweetIds: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (ctx, { secret, tweetIds }) => {
    assertSecret(secret)
    if (tweetIds.length > DOWNLOADED_AMONG_CAP) {
      throw new Error(`downloadedAmong: batch too large (${tweetIds.length} > ${DOWNLOADED_AMONG_CAP})`)
    }
    const out: string[] = []
    for (const tweetId of new Set(tweetIds)) {
      const completed = await ctx.db
        .query('media_state')
        .withIndex('by_tweet', (q) => q.eq('tweetId', tweetId))
        .filter((q) => q.eq(q.field('lastKind'), 'completed'))
        .first()
      if (completed !== null) out.push(tweetId)
    }
    return out
  },
})

/**
 * Membership query for per-item duplicate detection: of the given requestIds
 * (== the extension's MediaItem.id), which have at least one `completed`
 * `media_state` row — on ANY device. Parallel to `downloadedAmong`, which
 * answers the coarser POST-level "Saved" badge question and must not be
 * reused here (different id domain, different semantics). Not currently
 * called by the extension (v1 keeps per-item dedup local-only) — available
 * for a future cross-device backstop without further backend changes.
 */
export const downloadedMediaIdsAmong = query({
  args: { secret: v.string(), mediaIds: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (ctx, { secret, mediaIds }) => {
    assertSecret(secret)
    if (mediaIds.length > DOWNLOADED_AMONG_CAP) {
      throw new Error(
        `downloadedMediaIdsAmong: batch too large (${mediaIds.length} > ${DOWNLOADED_AMONG_CAP})`,
      )
    }
    const out: string[] = []
    for (const mediaId of new Set(mediaIds)) {
      const completed = await ctx.db
        .query('media_state')
        .withIndex('by_request_id', (q) => q.eq('requestId', mediaId))
        .filter((q) => q.eq(q.field('lastKind'), 'completed'))
        .first()
      if (completed !== null) out.push(mediaId)
    }
    return out
  },
})

/**
 * One-off migration: fill the top-level `tweetId` on `media_state` rows written
 * before the column existed, deriving it from the nested `media.tweetId`. Idempotent
 * (only patches rows whose `tweetId` is still empty). Secret-gated like every write.
 */
export const backfillTweetId = mutation({
  args: { secret: v.string() },
  returns: v.object({ patched: v.number() }),
  handler: async (ctx, { secret }) => {
    assertSecret(secret)
    let patched = 0
    const rows = await ctx.db.query('media_state').collect()
    for (const row of rows) {
      const fromMedia = row.media?.tweetId
      if (row.tweetId === '' && fromMedia !== undefined && fromMedia !== '') {
        await ctx.db.patch(row._id, { tweetId: fromMedia })
        patched += 1
      }
    }
    return { patched }
  },
})

/**
 * Multi-platform migration, deploy 1 of 2 (see the `media`/`media_state`
 * comments in schema.ts): fill `postId`/`platform`/`author` on `media_state`
 * rows written before those columns existed, deriving `platform: 'x'` (every
 * pre-migration row is X-only by construction — Instagram/Threads didn't
 * exist yet) and `postId` from the legacy `tweetId`/`media.tweetId`.
 * Idempotent (only patches rows missing `postId`). Secret-gated like every
 * write. Run this, then `platformBackfillRemaining` to verify 100% coverage,
 * BEFORE a follow-up change drops `tweetId`/`handle` and makes the new
 * columns required (deploy 2 of 2).
 */
export const backfillPlatformFields = mutation({
  args: { secret: v.string() },
  returns: v.object({ patched: v.number() }),
  handler: async (ctx, { secret }) => {
    assertSecret(secret)
    let patched = 0
    const rows = await ctx.db.query('media_state').collect()
    for (const row of rows) {
      if (row.postId !== undefined) continue
      const postId = row.tweetId ?? row.media?.tweetId ?? ''
      const patch: Record<string, unknown> = { postId, platform: 'x' }
      if (row.media !== undefined && row.media.postId === undefined) {
        patch['media'] = { ...row.media, postId: row.media.tweetId, author: row.media.handle, platform: 'x' }
      }
      await ctx.db.patch(row._id, patch)
      patched += 1
    }
    return { patched }
  },
})

/**
 * Verification query for the migration above: how many `media_state` rows
 * still lack `postId`. The deploy-2 schema push (dropping `tweetId`/`handle`,
 * requiring `postId`/`author`/`platform`) is only safe once this returns 0.
 */
export const platformBackfillRemaining = query({
  args: { secret: v.string() },
  returns: v.number(),
  handler: async (ctx, { secret }) => {
    assertSecret(secret)
    const rows = await ctx.db.query('media_state').collect()
    return rows.filter((r) => r.postId === undefined).length
  },
})
