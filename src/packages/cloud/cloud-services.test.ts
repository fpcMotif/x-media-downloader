import { describe, it, expect } from 'vitest'
import { Effect, Option } from 'effect'
import { clearFolderCache, makeCloudServicesLive } from './cloud-services'
import { FetchService } from '@/packages/kernel/fetch-service'
import type { DurableStore } from '@/packages/kernel/durable-store'
import type { JsonValue } from '@/packages/schema'
import { SourceFetch } from './lib/source-fetch'
import { FolderCache, makeFolderCacheLive } from './lib/folder-cache'
import { fetchStub } from './fetch-stub'

function memoryStore(initial: JsonValue = null): DurableStore & { value: JsonValue; sets: number } {
  const box = {
    value: initial,
    sets: 0,
    get: async () => box.value,
    set: async (value: JsonValue) => {
      box.sets += 1
      box.value = value
    },
  }
  return box
}

describe('makeCloudServicesLive', () => {
  it('builds one layer that provides FetchService, SourceFetch, and FolderCache', async () => {
    const fetchImpl = fetchStub(async () => new Response('ok'))
    // Provide the merged graph to an Effect that reads all three services from R —
    // the SW-life cloud runtime reads exactly these (ADR-0017).
    const present = await Effect.runPromise(
      Effect.gen(function* () {
        const fetchSvc = yield* FetchService
        const source = yield* SourceFetch
        const cache = yield* FolderCache
        return fetchSvc !== undefined && source !== undefined && cache !== undefined
      }).pipe(Effect.provide(makeCloudServicesLive(fetchImpl))),
    )
    expect(present).toBe(true)
  })

  it('persists FolderCache entries across rebuilds and clears them via clearFolderCache', async () => {
    const fetchImpl = fetchStub(async () => new Response('ok'))
    const store = memoryStore()

    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* FolderCache
        yield* cache.set('root-1/alice', 'folder-a')
        yield* cache.set('root-1/bob', 'folder-b')
        yield* cache.del('root-1/bob')
        yield* cache.del('root-1/missing')
      }).pipe(Effect.provide(makeCloudServicesLive(fetchImpl, { folderCacheStore: store }))),
    )

    const restored = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* FolderCache
        const alice = yield* cache.get('root-1/alice')
        const bob = yield* cache.get('root-1/bob')
        yield* clearFolderCache
        const afterClear = yield* cache.get('root-1/alice')
        return { alice, bob, afterClear }
      }).pipe(Effect.provide(makeCloudServicesLive(fetchImpl, { folderCacheStore: store }))),
    )

    expect(Option.getOrNull(restored.alice)).toBe('folder-a')
    expect(Option.isNone(restored.bob)).toBe(true)
    expect(Option.isNone(restored.afterClear)).toBe(true)
    expect(store.value).toBeNull()
  })

  it('supports in-memory del/clear and ignores corrupt or failing DurableStore', async () => {
    const inMemory = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* FolderCache
        yield* cache.set('k', 'v')
        yield* cache.del('k')
        yield* cache.clear()
        return yield* cache.get('k')
      }).pipe(Effect.provide(makeFolderCacheLive())),
    )
    expect(Option.isNone(inMemory)).toBe(true)

    const partial = memoryStore({ valid: 'id-1', bad: 42 })
    const decoded = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* FolderCache
        return {
          valid: yield* cache.get('valid'),
          bad: yield* cache.get('bad'),
        }
      }).pipe(Effect.provide(makeFolderCacheLive(partial))),
    )
    expect(Option.getOrNull(decoded.valid)).toBe('id-1')
    expect(Option.isNone(decoded.bad)).toBe(true)

    const failingStore: DurableStore = {
      get: async () => {
        throw new Error('read failed')
      },
      set: async () => {
        throw new Error('write failed')
      },
    }
    const afterFailure = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* FolderCache
        yield* cache.set('k1', 'v1')
        yield* cache.del('k1')
        yield* cache.clear()
        return yield* cache.get('k1')
      }).pipe(Effect.provide(makeFolderCacheLive(failingStore))),
    )
    expect(Option.isNone(afterFailure)).toBe(true)
  })
})
