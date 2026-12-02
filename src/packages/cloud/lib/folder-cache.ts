import { Context, Effect, Layer, Option, Ref, Semaphore } from 'effect'
import type { DurableStore } from '@/packages/kernel/durable-store'
import { isJsonObject, type JsonValue } from '@/packages/schema'

const isString = (value: JsonValue): value is string => typeof value === 'string'

const decodeFolderMap = (raw: JsonValue) => {
  if (!isJsonObject(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (isString(v)) out[k] = v
  }
  return out
}

/**
 * folder name → Drive folder id. The `Ref` is created ONCE when the layer is built,
 * so it lives as long as the runtime that owns it (the SW-life cloud runtime).
 * An SW recycle rebuilds the runtime → a fresh cache, matching the prior `Map`.
 */
export class FolderCache extends Context.Service<
  FolderCache,
  {
    readonly get: (folder: string) => Effect.Effect<Option.Option<string>>
    readonly set: (folder: string, id: string) => Effect.Effect<void>
    readonly del: (folder: string) => Effect.Effect<void>
    readonly clear: () => Effect.Effect<void>
  }
>()('cloud/FolderCache') {}

export const makeFolderCacheLive = (store?: DurableStore): Layer.Layer<FolderCache> =>
  Layer.effect(
    FolderCache,
    Effect.gen(function* () {
      const initial = store
        ? yield* Effect.promise(() => store.get().then(decodeFolderMap, () => ({})))
        : {}
      const ref = yield* Ref.make<Record<string, string>>(initial)
      const sem = yield* Semaphore.make(1)
      const persist = (next: JsonValue): Effect.Effect<void> =>
        store ? Effect.promise(() => store.set(next).catch(() => {})) : Effect.void
      return {
        get: (k) => Ref.get(ref).pipe(Effect.map((r) => Option.fromUndefinedOr(r[k]))),
        set: (k, id) =>
          sem.withPermits(1)(
            Effect.gen(function* () {
              const next = yield* Ref.updateAndGet(ref, (r) => ({ ...r, [k]: id }))
              yield* persist(next)
            }),
          ),
        del: (k) =>
          sem.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(ref)
              if (!Object.hasOwn(current, k)) return
              const next = Object.fromEntries(Object.entries(current).filter(([key]) => key !== k))
              yield* Ref.set(ref, next)
              yield* persist(next)
            }),
          ),
        clear: () =>
          sem.withPermits(1)(
            Effect.gen(function* () {
              yield* Ref.set(ref, {})
              yield* persist(null)
            }),
          ),
      }
    }),
  )

export const FolderCacheLive = makeFolderCacheLive()
