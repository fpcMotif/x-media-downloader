import { convexTest } from 'convex-test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import schema from './schema'
import { api } from './_generated/api'

// Load every Convex module for the in-memory deployment (codegen-free runtime).
const modules = import.meta.glob('./**/*.ts')

const SECRET = 'test-shared-secret'

const media = (over: Record<string, unknown> = {}) => ({
  tweetId: '100',
  handle: 'alice',
  type: 'photo',
  url: 'https://pbs.twimg.com/media/AAA',
  ext: 'jpg',
  index: 0,
  ...over,
})

const evt = (over: Record<string, unknown> = {}) => ({
  eventId: 'dev-1/req-1/queued',
  kind: 'queued' as const,
  requestId: 'req-1',
  deviceId: 'dev-1',
  at: 1_000,
  media: media(),
  ...over,
})

beforeEach(() => {
  vi.stubEnv('SYNC_SHARED_SECRET', SECRET)
})

describe('sync:recordEvents', () => {
  it('inserts events and materializes media_state', async () => {
    const t = convexTest(schema, modules)
    const res = await t.mutation(api.sync.recordEvents, { events: [evt()], secret: SECRET })
    expect(res).toEqual({ received: 1, inserted: 1 })

    const stored = await t.run(async (ctx) => ({
      events: await ctx.db.query('sync_events').collect(),
      state: await ctx.db.query('media_state').collect(),
    }))
    expect(stored.events).toHaveLength(1)
    expect(stored.state).toHaveLength(1)
    expect(stored.state[0]).toMatchObject({
      requestId: 'req-1',
      deviceId: 'dev-1',
      lastKind: 'queued',
      at: 1_000,
    })
  })

  it('is idempotent: a re-sent eventId is skipped (at-least-once → exactly-once)', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, { events: [evt()], secret: SECRET })
    const again = await t.mutation(api.sync.recordEvents, { events: [evt()], secret: SECRET })
    expect(again).toEqual({ received: 1, inserted: 0 })

    const count = await t.run((ctx) => ctx.db.query('sync_events').collect())
    expect(count).toHaveLength(1)
  })

  it('materializes last-write-wins by `at` on media_state', async () => {
    const t = convexTest(schema, modules)
    // queued@1000 then completed@2000 for the same request: state advances.
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/req-1/queued', kind: 'queued', at: 1_000 }),
        evt({ eventId: 'dev-1/req-1/completed', kind: 'completed', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
    const state = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) => q.eq('deviceId', 'dev-1').eq('requestId', 'req-1'))
        .first(),
    )
    expect(state).toMatchObject({ lastKind: 'completed', at: 2_000 })
    // media from the queued event is retained (completed carried none).
    expect(state?.media).toMatchObject({ tweetId: '100' })
  })

  it('populates a top-level tweetId from queued media and indexes it (by_tweet)', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [evt({ media: media({ tweetId: 'T1' }) })],
      secret: SECRET,
    })
    const byIndex = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_tweet', (q) => q.eq('tweetId', 'T1'))
        .first(),
    )
    expect(byIndex).toMatchObject({ tweetId: 'T1', requestId: 'req-1', deviceId: 'dev-1' })
  })

  it('populates the generalized postId/platform from a new-model event (multi-platform)', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({
          media: { platform: 'instagram', postId: 'P1', author: 'bob', type: 'photo', url: 'u', ext: 'jpg', index: 0 },
        }),
      ],
      secret: SECRET,
    })
    const byIndex = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_post', (q) => q.eq('postId', 'P1'))
        .first(),
    )
    expect(byIndex).toMatchObject({ postId: 'P1', platform: 'instagram', requestId: 'req-1' })
  })

  it('defaults postId/tweetId to empty string for a fresh request whose queued event carries no media at all', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [evt({ media: undefined })],
      secret: SECRET,
    })
    const state = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) => q.eq('deviceId', 'dev-1').eq('requestId', 'req-1'))
        .first(),
    )
    expect(state).toMatchObject({ postId: '', tweetId: '', requestId: 'req-1' })
    expect(state?.platform).toBeUndefined()
  })

  it('preserves the top-level tweetId across an outcome event carrying no media', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/req-1/queued', kind: 'queued', at: 1_000, media: media({ tweetId: 'T1' }) }),
        evt({ eventId: 'dev-1/req-1/completed', kind: 'completed', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
    const state = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) => q.eq('deviceId', 'dev-1').eq('requestId', 'req-1'))
        .first(),
    )
    expect(state).toMatchObject({ tweetId: 'T1', lastKind: 'completed', at: 2_000 })
  })

  it('does NOT regress media_state on an out-of-order (older `at`) event', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [evt({ eventId: 'dev-1/req-1/completed', kind: 'completed', at: 5_000 })],
      secret: SECRET,
    })
    // A late-arriving older event must not overwrite the newer state.
    await t.mutation(api.sync.recordEvents, {
      events: [evt({ eventId: 'dev-1/req-1/queued', kind: 'queued', at: 1_000 })],
      secret: SECRET,
    })
    const state = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) => q.eq('deviceId', 'dev-1').eq('requestId', 'req-1'))
        .first(),
    )
    expect(state).toMatchObject({ lastKind: 'completed', at: 5_000 })
  })

  it('fails closed when the deployment has no SYNC_SHARED_SECRET configured', async () => {
    vi.stubEnv('SYNC_SHARED_SECRET', '')
    const t = convexTest(schema, modules)
    await expect(
      t.mutation(api.sync.recordEvents, { events: [evt()], secret: 'anything' }),
    ).rejects.toThrow(/no SYNC_SHARED_SECRET configured/)
  })

  it('rejects a bad/missing caller secret', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.mutation(api.sync.recordEvents, { events: [evt()], secret: 'WRONG' }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })

  it('accepts a batch and reports received vs inserted across a partial dup', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [evt({ eventId: 'dev-1/a/queued', requestId: 'a' })],
      secret: SECRET,
    })
    const res = await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/a/queued', requestId: 'a' }), // dup
        evt({ eventId: 'dev-1/b/queued', requestId: 'b' }), // new
      ],
      secret: SECRET,
    })
    expect(res).toEqual({ received: 2, inserted: 1 })
  })

  it('reconstructs omitted per-event deviceId and eventId from top-level deviceId and preserves idempotency', async () => {
    const t = convexTest(schema, modules)
    const res = await t.mutation(api.sync.recordEvents, {
      deviceId: 'dev-compact',
      events: [
        {
          kind: 'completed',
          requestId: 'req-c1',
          at: 3_000,
          media: {
            platform: 'x',
            postId: 'P99',
            author: 'carol',
            type: 'photo',
            url: 'https://pbs.twimg.com/media/C1',
            ext: 'jpg',
            index: 0,
          },
        },
      ],
      secret: SECRET,
    })
    expect(res).toEqual({ received: 1, inserted: 1 })

    const dup = await t.mutation(api.sync.recordEvents, {
      events: [
        evt({
          eventId: 'dev-compact/req-c1/completed',
          deviceId: 'dev-compact',
          kind: 'completed',
          requestId: 'req-c1',
          at: 3_000,
          media: undefined,
        }),
      ],
      secret: SECRET,
    })
    expect(dup).toEqual({ received: 1, inserted: 0 })

    const stored = await t.run(async (ctx) => ({
      events: await ctx.db.query('sync_events').collect(),
      state: await ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) =>
          q.eq('deviceId', 'dev-compact').eq('requestId', 'req-c1'),
        )
        .first(),
    }))
    expect(stored.events).toHaveLength(1)
    expect(stored.events[0]).toMatchObject({
      eventId: 'dev-compact/req-c1/completed',
      deviceId: 'dev-compact',
      kind: 'completed',
      requestId: 'req-c1',
      at: 3_000,
    })
    expect(stored.state).toMatchObject({
      lastKind: 'completed',
      postId: 'P99',
      tweetId: 'P99',
      platform: 'x',
    })
  })

  it('allows per-event deviceId to override top-level deviceId and rejects events missing both', async () => {
    const t = convexTest(schema, modules)
    const res = await t.mutation(api.sync.recordEvents, {
      deviceId: 'dev-top',
      events: [{ kind: 'queued', requestId: 'req-o1', deviceId: 'dev-override', at: 1_000 }],
      secret: SECRET,
    })
    expect(res).toEqual({ received: 1, inserted: 1 })
    const row = await t.run((ctx) =>
      ctx.db
        .query('sync_events')
        .withIndex('by_event_id', (q) => q.eq('eventId', 'dev-override/req-o1/queued'))
        .first(),
    )
    expect(row).toMatchObject({ deviceId: 'dev-override', requestId: 'req-o1' })

    await expect(
      t.mutation(api.sync.recordEvents, {
        events: [{ kind: 'queued', requestId: 'req-missing', at: 1_000 }],
        secret: SECRET,
      }),
    ).rejects.toThrow(/missing deviceId/)
  })
})

describe('sync:recordEvents fails closed', () => {
  it('rejects a bad secret', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.mutation(api.sync.recordEvents, { events: [evt()], secret: 'wrong' }),
    ).rejects.toThrow('bad or missing sync secret')
  })

  it('rejects when no secret is configured', async () => {
    vi.stubEnv('SYNC_SHARED_SECRET', '')
    const t = convexTest(schema, modules)
    await expect(
      t.mutation(api.sync.recordEvents, { events: [evt()], secret: 'anything' }),
    ).rejects.toThrow('no SYNC_SHARED_SECRET configured')
  })
})

describe('sync:recentEvents', () => {
  it('returns events newest-first, cursor-paginated', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/r1/queued', requestId: 'r1', at: 1_000 }),
        evt({ eventId: 'dev-1/r2/queued', requestId: 'r2', at: 3_000 }),
        evt({ eventId: 'dev-1/r3/queued', requestId: 'r3', at: 2_000 }),
      ],
      secret: SECRET,
    })
    const page = await t.query(api.sync.recentEvents, {
      paginationOpts: { numItems: 2, cursor: null },
      secret: SECRET,
    })
    expect(page.page.map((e) => e.at)).toEqual([3_000, 2_000]) // desc by `at`
    expect(page.isDone).toBe(false)

    const rest = await t.query(api.sync.recentEvents, {
      paginationOpts: { numItems: 2, cursor: page.continueCursor },
      secret: SECRET,
    })
    expect(rest.page.map((e) => e.at)).toEqual([1_000])
    expect(rest.isDone).toBe(true)
  })

  it('rejects an unauthenticated read (bad/missing secret)', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.query(api.sync.recentEvents, {
        paginationOpts: { numItems: 2, cursor: null },
        secret: 'x',
      }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })
})

describe('sync:downloadedAmong', () => {
  // Seed media_state rows for three tweets: T1 completed, T2 queued, T3 failed.
  const seedStates = async (t: ReturnType<typeof convexTest>) => {
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/t1/queued', requestId: 't1', media: media({ tweetId: 'T1' }), at: 1_000 }),
        evt({ eventId: 'dev-1/t1/completed', kind: 'completed', requestId: 't1', at: 2_000, media: undefined }),
        evt({ eventId: 'dev-1/t2/queued', requestId: 't2', media: media({ tweetId: 'T2' }), at: 1_000 }),
        evt({ eventId: 'dev-1/t3/queued', requestId: 't3', media: media({ tweetId: 'T3' }), at: 1_000 }),
        evt({ eventId: 'dev-1/t3/failed', kind: 'failed', requestId: 't3', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
  }

  it('returns only the tweetIds with a completed row', async () => {
    const t = convexTest(schema, modules)
    await seedStates(t)
    const out = await t.query(api.sync.downloadedAmong, {
      secret: SECRET,
      tweetIds: ['T1', 'T2', 'T3', 'T4'],
    })
    expect(out).toEqual(['T1'])
  })

  it('matches a completed row regardless of which device saved it (cross-device)', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-A/t5/queued', requestId: 't5', deviceId: 'dev-A', media: media({ tweetId: 'T5' }), at: 1_000 }),
        evt({ eventId: 'dev-A/t5/completed', kind: 'completed', requestId: 't5', deviceId: 'dev-A', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
    const out = await t.query(api.sync.downloadedAmong, { secret: SECRET, tweetIds: ['T5'] })
    expect(out).toEqual(['T5'])
  })

  it('rejects an unauthenticated read (bad/missing secret)', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.query(api.sync.downloadedAmong, { secret: 'WRONG', tweetIds: ['T1'] }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })

  it('rejects an oversized batch', async () => {
    const t = convexTest(schema, modules)
    const tweetIds = Array.from({ length: 129 }, (_, i) => `t${i}`)
    await expect(
      t.query(api.sync.downloadedAmong, { secret: SECRET, tweetIds }),
    ).rejects.toThrow(/batch too large/)
  })
})

describe('sync:downloadedMediaIdsAmong', () => {
  // Seed media_state rows for three requests (media ids): m1 completed, m2
  // queued, m3 failed — parallel to the downloadedAmong fixture, but the
  // lookup key is `requestId` (== the extension's MediaItem.id), not `tweetId`.
  const seedStates = async (t: ReturnType<typeof convexTest>) => {
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-1/m1/queued', requestId: 'm1', media: media({ tweetId: 'T1' }), at: 1_000 }),
        evt({ eventId: 'dev-1/m1/completed', kind: 'completed', requestId: 'm1', at: 2_000, media: undefined }),
        evt({ eventId: 'dev-1/m2/queued', requestId: 'm2', media: media({ tweetId: 'T1' }), at: 1_000 }),
        evt({ eventId: 'dev-1/m3/queued', requestId: 'm3', media: media({ tweetId: 'T2' }), at: 1_000 }),
        evt({ eventId: 'dev-1/m3/failed', kind: 'failed', requestId: 'm3', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
  }

  it('returns only the requestIds with a completed row', async () => {
    const t = convexTest(schema, modules)
    await seedStates(t)
    const out = await t.query(api.sync.downloadedMediaIdsAmong, {
      secret: SECRET,
      mediaIds: ['m1', 'm2', 'm3', 'm4'],
    })
    expect(out).toEqual(['m1'])
  })

  it('matches a completed row regardless of which device saved it (cross-device)', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.sync.recordEvents, {
      events: [
        evt({ eventId: 'dev-A/m5/queued', requestId: 'm5', deviceId: 'dev-A', media: media({ tweetId: 'T5' }), at: 1_000 }),
        evt({ eventId: 'dev-A/m5/completed', kind: 'completed', requestId: 'm5', deviceId: 'dev-A', at: 2_000, media: undefined }),
      ],
      secret: SECRET,
    })
    const out = await t.query(api.sync.downloadedMediaIdsAmong, { secret: SECRET, mediaIds: ['m5'] })
    expect(out).toEqual(['m5'])
  })

  it('rejects an unauthenticated read (bad/missing secret)', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.query(api.sync.downloadedMediaIdsAmong, { secret: 'WRONG', mediaIds: ['m1'] }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })

  it('rejects an oversized batch', async () => {
    const t = convexTest(schema, modules)
    const mediaIds = Array.from({ length: 129 }, (_, i) => `m${i}`)
    await expect(
      t.query(api.sync.downloadedMediaIdsAmong, { secret: SECRET, mediaIds }),
    ).rejects.toThrow(/batch too large/)
  })
})

describe('sync:backfillTweetId', () => {
  it('fills a missing top-level tweetId from the nested media', async () => {
    const t = convexTest(schema, modules)
    // A legacy row written before the tweetId column existed: empty tweetId,
    // but the provenance media still carries it.
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-old',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        tweetId: '',
        media: media({ tweetId: 'T6' }),
      })
    })
    const res = await t.mutation(api.sync.backfillTweetId, { secret: SECRET })
    expect(res).toEqual({ patched: 1 })

    const row = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_tweet', (q) => q.eq('tweetId', 'T6'))
        .first(),
    )
    expect(row).toMatchObject({ tweetId: 'T6', requestId: 'r-old' })
  })

  it('rejects an unauthenticated caller', async () => {
    const t = convexTest(schema, modules)
    await expect(t.mutation(api.sync.backfillTweetId, { secret: 'WRONG' })).rejects.toThrow(
      /bad or missing sync secret/,
    )
  })
})

describe('sync:backfillPlatformFields', () => {
  it('fills postId/platform (and media.postId/author/platform) on a legacy row', async () => {
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-legacy',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        tweetId: 'T7',
        media: media({ tweetId: 'T7', handle: 'bob' }),
      })
    })
    const res = await t.mutation(api.sync.backfillPlatformFields, { secret: SECRET })
    expect(res).toEqual({ patched: 1 })

    const row = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_post', (q) => q.eq('postId', 'T7'))
        .first(),
    )
    expect(row).toMatchObject({
      postId: 'T7',
      platform: 'x',
      requestId: 'r-legacy',
      media: { postId: 'T7', author: 'bob', platform: 'x' },
    })
  })

  it('derives postId from the nested media when the row has no top-level tweetId either', async () => {
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-no-top-level',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        // No top-level tweetId at all (pre-backfillTweetId row) — only the media carries it.
        media: media({ tweetId: 'T11' }),
      })
    })
    const res = await t.mutation(api.sync.backfillPlatformFields, { secret: SECRET })
    expect(res).toEqual({ patched: 1 })
    const row = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_post', (q) => q.eq('postId', 'T11'))
        .first(),
    )
    expect(row).toMatchObject({ postId: 'T11', platform: 'x' })
  })

  it('defaults postId to empty string for a row with neither a top-level tweetId nor any media', async () => {
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-bare',
        deviceId: 'dev-1',
        lastKind: 'queued',
        at: 1_000,
      })
    })
    const res = await t.mutation(api.sync.backfillPlatformFields, { secret: SECRET })
    expect(res).toEqual({ patched: 1 })
    const row = await t.run((ctx) =>
      ctx.db
        .query('media_state')
        .withIndex('by_device_request', (q) => q.eq('deviceId', 'dev-1').eq('requestId', 'r-bare'))
        .first(),
    )
    expect(row).toMatchObject({ postId: '', platform: 'x' })
  })

  it('is idempotent — a row that already has postId is left alone', async () => {
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-new',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        postId: 'T8',
        platform: 'x',
        media: {
          platform: 'x',
          postId: 'T8',
          author: 'carol',
          type: 'photo',
          url: 'u',
          ext: 'jpg',
          index: 0,
        },
      })
    })
    const res = await t.mutation(api.sync.backfillPlatformFields, { secret: SECRET })
    expect(res).toEqual({ patched: 0 })
  })

  it('rejects an unauthenticated caller', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.mutation(api.sync.backfillPlatformFields, { secret: 'WRONG' }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })
})

describe('sync:platformBackfillRemaining', () => {
  it('counts rows still missing postId', async () => {
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      await ctx.db.insert('media_state', {
        requestId: 'r-old',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        tweetId: 'T9',
        media: media({ tweetId: 'T9' }),
      })
      await ctx.db.insert('media_state', {
        requestId: 'r-migrated',
        deviceId: 'dev-1',
        lastKind: 'completed',
        at: 1_000,
        postId: 'T10',
        platform: 'x',
      })
    })
    expect(await t.query(api.sync.platformBackfillRemaining, { secret: SECRET })).toBe(1)
  })

  it('rejects an unauthenticated caller', async () => {
    const t = convexTest(schema, modules)
    await expect(
      t.query(api.sync.platformBackfillRemaining, { secret: 'WRONG' }),
    ).rejects.toThrow(/bad or missing sync secret/)
  })
})
