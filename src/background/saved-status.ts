/**
 * Background coordinator for the cross-device "Saved" status (B+C). Bridges
 * `SavedStatusRequest` messages from the overlay to the local-first `SavedIndex`
 * and feeds it every local completion. The index seed (from the durable download
 * history) and the `queryConvex` binding (gated on sync config) are owned by the
 * background entrypoint and injected here, so this stays a pure, testable shell.
 *
 * The reply is INSTANT: it carries only the locally-known subset and never waits
 * on (or fails because of) the ~300ms Convex round-trip — measured against the
 * live deployment, the RTT dwarfs the query's execution, so blocking the reply
 * on it delayed every chip by the network. The backstop refresh runs behind the
 * reply; late cross-device hits are pushed through `notifyFresh` (broadcast to
 * the overlays as `SavedStatusUpdate`), so they still land without re-sweeping.
 */
import { Option } from 'effect'
import { isJsonObject, type SavedStatusRequest, type SavedStatusResponse } from '@/packages/schema'
import type { SavedIndex, QueryConvex } from '@/packages/sync/saved-index'
import type { DurableStore } from '@/packages/kernel/durable-store'
import { makeSerialQueue } from '@/packages/kernel/serial-queue'
import { jsonStorageStore } from './json-store'

export interface SavedStatusCoordinator {
  /** Answer an overlay sweep: which of these tweetIds are already downloaded. */
  readonly handle: (req: SavedStatusRequest) => Promise<SavedStatusResponse>
  /** A local download for `tweetId` completed — light it up immediately. */
  readonly onCompleted: (tweetId: string) => void
}

const DEFAULT_COALESCE_MS = 20

const defaultMissesStore = (): DurableStore => {
  const store = jsonStorageStore('local:savedStatusMisses')
  return {
    get: async () => {
      try {
        return await store.get()
      } catch {
        return null
      }
    },
    set: async (value) => {
      try {
        await store.set(value)
      } catch {
        return
      }
    },
  }
}

export function makeSavedStatusCoordinator(deps: {
  readonly index: SavedIndex
  readonly queryConvex: QueryConvex
  /** Push late cross-device hits to the overlays (fire-and-forget). */
  readonly notifyFresh?: (saved: ReadonlyArray<string>) => void
  readonly coalesceMs?: number
  readonly missesStore?: DurableStore
}): SavedStatusCoordinator {
  const coalesceMs = deps.coalesceMs ?? DEFAULT_COALESCE_MS
  const missesStore = deps.missesStore ?? defaultMissesStore()
  const persistQueue = makeSerialQueue()
  const pendingIds = new Set<string>()
  let pendingTimer = Option.none<ReturnType<typeof setTimeout>>()
  let hadPersistedMisses = false

  const hydrated: Promise<void> = (async () => {
    try {
      const raw = await missesStore.get()
      if (isJsonObject(raw) && Object.keys(raw).length > 0) hadPersistedMisses = true
      deps.index.importMisses?.(raw)
    } catch {
      return
    }
  })()

  const persistMisses = (): void => {
    const exportMisses = deps.index.exportMisses
    if (exportMisses === undefined) return
    persistQueue.push(async () => {
      await hydrated
      const exported = exportMisses()
      const hasMisses = Object.keys(exported).length > 0
      if (!hasMisses && !hadPersistedMisses) return
      hadPersistedMisses = hasMisses
      try {
        await missesStore.set(exported)
      } catch {
        return
      }
    })
  }

  const flushPending = async (): Promise<void> => {
    pendingTimer = Option.none()
    if (pendingIds.size === 0) return
    const ids = [...pendingIds]
    pendingIds.clear()
    await hydrated
    let learned = false
    const fresh = await deps.index.refresh(ids, async (batch) => {
      const hits = await deps.queryConvex(batch)
      learned = true
      return hits
    })
    if (fresh.length > 0) deps.notifyFresh?.(fresh)
    if (learned) persistMisses()
  }

  return {
    handle: async (req) => {
      const ids = [...req.tweetIds]
      const known = deps.index.known(ids)
      const knownSet = new Set(known)
      for (const id of ids) {
        if (!knownSet.has(id)) pendingIds.add(id)
      }
      if (pendingIds.size > 0) {
        if (coalesceMs <= 0) {
          void flushPending()
        } else if (Option.isNone(pendingTimer)) {
          pendingTimer = Option.some(
            setTimeout(() => {
              void flushPending()
            }, coalesceMs),
          )
        }
      }
      return { _tag: 'SavedStatusResponse', saved: known }
    },
    onCompleted: (tweetId) => {
      deps.index.markSaved(tweetId)
      if (hadPersistedMisses) persistMisses()
    },
  }
}
