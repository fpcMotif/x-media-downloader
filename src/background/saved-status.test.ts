import { beforeEach, describe, it, expect, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { makeSavedStatusCoordinator } from './saved-status'
import { makeSavedIndex } from '@/packages/sync/saved-index'
import type { DurableStore } from '@/packages/kernel/durable-store'
import type { JsonValue } from '@/packages/schema'

const noopMisses: DurableStore = {
  get: async () => null,
  set: async () => {},
}

describe('makeSavedStatusCoordinator', () => {
  beforeEach(() => {
    fakeBrowser.reset()
  })

  it('answers instantly from the local index and still queries the backstop for unknowns', async () => {
    const index = makeSavedIndex()
    index.seed(['T1'])
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const coord = makeSavedStatusCoordinator({ index, queryConvex, missesStore: noopMisses })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })

    expect(res).toEqual({ _tag: 'SavedStatusResponse', saved: ['T1'] })
    await vi.waitFor(() => expect(queryConvex).toHaveBeenCalledWith(['T2']))
  })

  it('the reply never waits on the Convex round-trip — a hanging backstop cannot delay it', async () => {
    const index = makeSavedIndex()
    index.seed(['T1'])
    // A backstop that NEVER resolves: with the old blocking design this hangs the reply.
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(
      () => new Promise<string[]>(() => {}),
    )
    const coord = makeSavedStatusCoordinator({ index, queryConvex, missesStore: noopMisses })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })

    expect(res.saved).toEqual(['T1'])
    await vi.waitFor(() => expect(queryConvex).toHaveBeenCalledWith(['T2']))
  })

  it('pushes LATE cross-device hits through notifyFresh once the backstop answers', async () => {
    const index = makeSavedIndex()
    let release: ((hits: string[]) => void) | undefined
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(
      () =>
        new Promise<string[]>((r) => {
          release = r
        }),
    )
    const notifyFresh = vi.fn<(saved: ReadonlyArray<string>) => void>()
    const coord = makeSavedStatusCoordinator({
      index,
      queryConvex,
      notifyFresh,
      missesStore: noopMisses,
    })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })
    expect(res.saved).toEqual([]) // nothing known locally yet
    expect(notifyFresh).not.toHaveBeenCalled()

    await vi.waitFor(() => expect(release).toBeDefined())
    release!(['T2'])
    await vi.waitFor(() => expect(notifyFresh).toHaveBeenCalledWith(['T2']))
    // And the hit is cached: the next sweep answers it in the instant reply.
    const again = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T2'] })
    expect(again.saved).toEqual(['T2'])
  })

  it('does not push when the backstop returns nothing fresh', async () => {
    const index = makeSavedIndex()
    index.seed(['T1'])
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const notifyFresh = vi.fn<(saved: ReadonlyArray<string>) => void>()
    const coord = makeSavedStatusCoordinator({
      index,
      queryConvex,
      notifyFresh,
      missesStore: noopMisses,
    })

    await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T9'] })
    await vi.waitFor(() => expect(queryConvex).toHaveBeenCalledWith(['T9']))
    await Promise.resolve()

    expect(notifyFresh).not.toHaveBeenCalled()
  })

  it('onCompleted marks the index — a later resolve returns it without querying', async () => {
    const index = makeSavedIndex()
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const coord = makeSavedStatusCoordinator({ index, queryConvex, missesStore: noopMisses })

    coord.onCompleted('T7')
    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T7'] })

    expect(res.saved).toEqual(['T7'])
    expect(queryConvex).not.toHaveBeenCalled()
  })

  it('runs C-only when queryConvex is the sync-off no-op — answers from local seed only', async () => {
    const index = makeSavedIndex()
    index.seed(['T1'])
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => []) // sync unconfigured → no-op
    const coord = makeSavedStatusCoordinator({
      index,
      queryConvex,
      coalesceMs: 0,
      missesStore: noopMisses,
    })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T9'] })

    expect(res.saved).toEqual(['T1'])
    await vi.waitFor(() => expect(queryConvex).toHaveBeenCalledWith(['T9']))
  })

  it('skips scheduling any timer or query when all requested ids are already known', async () => {
    const index = makeSavedIndex()
    index.seed(['T1', 'T2'])
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const coord = makeSavedStatusCoordinator({
      index,
      queryConvex,
      coalesceMs: 0,
      missesStore: noopMisses,
    })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })

    expect(res).toEqual({ _tag: 'SavedStatusResponse', saved: ['T1', 'T2'] })
    await Promise.resolve()
    expect(queryConvex).not.toHaveBeenCalled()
  })

  it('coalesces rapid scroll sweeps into one query while replying immediately', async () => {
    vi.useFakeTimers()
    try {
      const index = makeSavedIndex()
      index.seed(['T1'])
      const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => ['T3'])
      const notifyFresh = vi.fn<(saved: ReadonlyArray<string>) => void>()
      const coord = makeSavedStatusCoordinator({
        index,
        queryConvex,
        notifyFresh,
        missesStore: noopMisses,
      })

      const r1 = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })
      await vi.advanceTimersByTimeAsync(5)
      const r2 = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T2', 'T3'] })

      expect(r1).toEqual({ _tag: 'SavedStatusResponse', saved: ['T1'] })
      expect(r2).toEqual({ _tag: 'SavedStatusResponse', saved: [] })
      expect(queryConvex).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(15)
      expect(queryConvex).toHaveBeenCalledTimes(1)
      expect(queryConvex).toHaveBeenCalledWith(['T2', 'T3'])
      await vi.waitFor(() => expect(notifyFresh).toHaveBeenCalledWith(['T3']))
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists misses and hydrates them across coordinator restarts to avoid repeat queries', async () => {
    let clock = 1_000
    const queryFirst = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const first = makeSavedStatusCoordinator({
      index: makeSavedIndex({ now: () => clock }),
      queryConvex: queryFirst,
      coalesceMs: 0,
    })

    await first.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T-miss'] })
    await vi.waitFor(() => expect(queryFirst).toHaveBeenCalledWith(['T-miss']))
    await vi.waitFor(async () => {
      const stored = await fakeBrowser.storage.local.get('savedStatusMisses')
      expect(stored.savedStatusMisses).toEqual({ 'T-miss': 1_000 })
    })

    clock += 5_000
    const querySecond = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const second = makeSavedStatusCoordinator({
      index: makeSavedIndex({ now: () => clock }),
      queryConvex: querySecond,
      coalesceMs: 0,
    })

    await second.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T-miss', 'T-new'] })
    await vi.waitFor(() => expect(querySecond).toHaveBeenCalledWith(['T-new']))
    expect(querySecond).toHaveBeenCalledTimes(1)

    second.onCompleted('T-miss')
    await vi.waitFor(async () => {
      const stored = await fakeBrowser.storage.local.get('savedStatusMisses')
      expect(stored.savedStatusMisses).toEqual({ 'T-new': 6_000 })
    })
  })

  it('gracefully ignores failing missesStore get/set calls', async () => {
    const failingStore: DurableStore = {
      get: async () => {
        throw new Error('storage read failed')
      },
      set: async (_value: JsonValue) => {
        throw new Error('storage write failed')
      },
    }
    const index = makeSavedIndex()
    index.seed(['T1'])
    const queryConvex = vi.fn<(tweetIds: string[]) => Promise<string[]>>(async () => [])
    const coord = makeSavedStatusCoordinator({
      index,
      queryConvex,
      coalesceMs: 0,
      missesStore: failingStore,
    })

    const res = await coord.handle({ _tag: 'SavedStatusRequest', tweetIds: ['T1', 'T2'] })
    expect(res).toEqual({ _tag: 'SavedStatusResponse', saved: ['T1'] })
    await vi.waitFor(() => expect(queryConvex).toHaveBeenCalledWith(['T2']))
  })
})
