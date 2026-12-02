/**
 * Opt-in Convex mirror for the local tweet harvest (spec §9). Best-effort and
 * fire-and-forget: the IndexedDB store (capture-db.ts) stays the source of truth,
 * so every control-plane error is swallowed. Parallels the `mirrorUploadJob` flow
 * in cloud-upload.ts and the metadata outbox in sync-outbox.ts — a durable
 * `captureOutboxItem` ledger, drained FIFO through one serialized chain to the
 * `captures:recordCaptures` mutation over the shared Convex HTTP port. The
 * settings source, ledger storage, Convex transport, and clock are injected so the
 * gate and drain are testable without IndexedDB, wxt storage, or the network.
 */
import { Option } from 'effect'
import type { JsonValue, Settings } from '@/packages/schema'
import { getSettings } from '@/packages/settings'
import type { TweetRecord } from '@/packages/capture/record'
import {
  capLedger,
  captureEventFromRecord,
  claim,
  compactCaptureLinks,
  decodeLedger,
  decodeMirroredRanks,
  DEFAULT_MIRRORED_CAP,
  enqueue,
  mergeMirroredRanks,
  readyJobs,
  type MirroredRanks,
  type SyncCaptureEvent,
} from '@/packages/sync/captures'
import { makeConvexPromisePort } from '@/packages/sync/convex'
import { makeSerialQueue } from '@/packages/kernel/serial-queue'
import { runSerializedRmw, type DurableStore } from '@/packages/kernel/durable-store'
import { jsonStorageStore } from './json-store'
import { isSyncConfigured } from './sync-config'
import type { ConvexPort } from './convex-port'

const DEFAULT_COALESCE_MS = 20

interface PendingCapture {
  readonly record: TweetRecord
  readonly at: number
}

/** Storage seam for the durable mirror ledger (`local:captureOutbox` by default). */
export type LedgerStorage = DurableStore

export interface CaptureOutbox {
  /** Mirror an accepted harvest batch to the Convex control plane. Gated strictly
   *  on sync being configured AND `captureMirrorEnabled`; sends nothing otherwise.
   *  Fire-and-forget — the `CaptureTweets` reply never blocks on, or fails because
   *  of, the mirror. */
  mirrorCaptures(records: ReadonlyArray<TweetRecord>): void
  /** Drop every queued event. Ordered after any mirror already running, so an
   *  erased harvest is not sent by a later drain. */
  clear(): Promise<void>
}

export function makeCaptureOutbox(
  deps: {
    getSettings?: () => Promise<Settings>
    ledger?: LedgerStorage
    mirrored?: DurableStore
    connect?: (settings: Settings) => ConvexPort
    fetchImpl?: typeof fetch
    now?: () => number
    coalesceMs?: number
    mirroredCap?: number
  } = {},
): CaptureOutbox {
  const readSettings = deps.getSettings ?? getSettings
  const ledger = deps.ledger ?? defaultLedger()
  const mirrored = deps.mirrored ?? defaultMirroredStore()
  const connect = deps.connect ?? defaultConnect(deps.fetchImpl ?? fetch)
  const now = deps.now ?? (() => Date.now())
  const coalesceMs = deps.coalesceMs ?? DEFAULT_COALESCE_MS
  const mirroredCap = deps.mirroredCap ?? DEFAULT_MIRRORED_CAP

  // Read-modify-writes are serialized through one chain: SW message handlers
  // interleave, and a lost update could drop a drained event. Re-sent events are
  // harmless — `captureId` makes the recordCaptures upsert idempotent server-side.
  const queue = makeSerialQueue()
  const storeQueue = makeSerialQueue()
  const mirroredQueue = makeSerialQueue()
  const readLedger = () => storeQueue.run(async () => decodeLedger(await ledger.get()))

  const mirroredRanks = new Map<string, number>()
  let mirroredLoaded = false
  const pending = new Map<string, PendingCapture>()
  let timer: Option.Option<ReturnType<typeof setTimeout>> = Option.none()

  const cancelTimer = (): void => {
    if (Option.isSome(timer)) {
      clearTimeout(timer.value)
      timer = Option.none()
    }
  }

  const ensureMirroredLoaded = async (): Promise<void> => {
    if (mirroredLoaded) return
    await mirroredQueue.run(async () => {
      if (mirroredLoaded) return
      let entries: MirroredRanks = []
      try {
        entries = decodeMirroredRanks(await mirrored.get())
      } catch {
        entries = []
      }
      for (const [tweetId, rank] of mergeMirroredRanks([], entries, mirroredCap)) {
        mirroredRanks.set(tweetId, rank)
      }
      mirroredLoaded = true
    })
  }

  const updateMirrored = async (batch: ReadonlyArray<SyncCaptureEvent>): Promise<void> => {
    const updates: Array<readonly [string, number]> = batch.map((e) => [e.tweetId, e.sourceRank])
    const nextEntries = mergeMirroredRanks([...mirroredRanks.entries()], updates, mirroredCap)
    mirroredRanks.clear()
    for (const [tweetId, rank] of nextEntries) {
      mirroredRanks.set(tweetId, rank)
    }
    mirroredLoaded = true
    try {
      await runSerializedRmw(mirroredQueue, mirrored, decodeMirroredRanks, (current) =>
        mergeMirroredRanks(current, updates, mirroredCap),
      )
    } catch {
      return
    }
  }

  const clearMirrored = async (): Promise<void> => {
    mirroredRanks.clear()
    mirroredLoaded = true
    try {
      await mirroredQueue.run(() => mirrored.set([]))
    } catch {
      return
    }
  }

  /** Drain ready capture events FIFO: send to `captures:recordCaptures` over the
   *  shared port, then drop the drained events. Control-plane errors are swallowed
   *  (best-effort; the local harvest remains authoritative) and stop the pass. */
  const drain = async (settings: Settings): Promise<void> => {
    const port = connect(settings)
    // oxlint-disable no-await-in-loop -- FIFO: each batch depends on the previous outcome
    for (;;) {
      const at = now()
      const decoded = await readLedger()
      const batch = readyJobs(decoded, at)
      if (batch.length === 0) return
      try {
        await port.mutation('captures:recordCaptures', {
          captures: batch.map(toWireCapture),
          deviceId: settings.cloudDeviceId,
          secret: settings.convexSyncSecret,
        })
      } catch {
        /* control-plane mirror is best-effort; the local IndexedDB harvest is the source of truth */
        return
      }
      await runSerializedRmw(storeQueue, ledger, decodeLedger, (current) => {
        let next = current
        for (const e of batch) next = claim(next, e.eventId, at)
        return capLedger(next)
      })
      await updateMirrored(batch)
    }
    // oxlint-enable no-await-in-loop
  }

  const queueFlush = (): void => {
    const batch = [...pending.values()]
    pending.clear()
    // Read settings and gate on the serialized chain (the contract takes no
    // Settings arg) so the gate, enqueue, and drain are ordered against each other.
    queue.push(async () => {
      const settings = await readSettings()
      if (
        !isSyncConfigured(settings) ||
        settings.cloudDeviceId === '' ||
        !settings.captureMirrorEnabled
      )
        return
      await ensureMirroredLoaded()
      const fresh = batch.filter(({ record }) => {
        const seenRank = mirroredRanks.get(record.tweetId)
        return seenRank === undefined || record.sourceRank > seenRank
      })
      if (fresh.length > 0) {
        await runSerializedRmw(storeQueue, ledger, decodeLedger, (current) => {
          let next = current
          for (const entry of fresh)
            next = enqueue(
              next,
              captureEventFromRecord(entry.record, settings.cloudDeviceId, entry.at),
            )
          return next
        })
      }
      await drain(settings)
    })
  }

  return {
    mirrorCaptures(records) {
      const arrivalAt = now()
      for (const record of records) {
        const existing = pending.get(record.tweetId)
        if (existing === undefined || shouldReplacePending(existing, record, arrivalAt)) {
          pending.set(record.tweetId, { record, at: arrivalAt })
        }
      }
      if (coalesceMs <= 0) {
        queueFlush()
        return
      }
      if (Option.isNone(timer)) {
        timer = Option.some(
          setTimeout(() => {
            timer = Option.none()
            queueFlush()
          }, coalesceMs),
        )
      }
    },
    clear: () => {
      cancelTimer()
      pending.clear()
      return queue.run(async () => {
        await runSerializedRmw(storeQueue, ledger, decodeLedger, () => [])
        await clearMirrored()
      })
    },
  }
}

function shouldReplacePending(
  existing: PendingCapture,
  incoming: TweetRecord,
  at: number,
): boolean {
  if (incoming.sourceRank > existing.record.sourceRank) return true
  if (incoming.sourceRank < existing.record.sourceRank) return false
  if (at > existing.at) return true
  if (at < existing.at) return false
  return incoming.capturedAt >= existing.record.capturedAt
}

/** The wire row `captures:recordCaptures` expects: the queued event re-keyed to
 *  `captureId` with `deviceId` folded in (the ledger event carries neither). */
const toWireCapture = (event: SyncCaptureEvent): Omit<SyncCaptureEvent, 'eventId'> => {
  const { eventId: _omitted, links, ...rest } = event
  return links === undefined ? rest : { ...rest, links: compactCaptureLinks(links) }
}

/** Default ledger: the durable `local:captureOutbox` key, capped on the reducer so
 *  a prolonged offline can't grow it without bound. */
function defaultLedger(): LedgerStorage {
  return jsonStorageStore('local:captureOutbox')
}

function inMemoryStore(): DurableStore {
  let value: JsonValue = []
  return {
    get: async () => value,
    set: async (next) => {
      value = next
    },
  }
}

function defaultMirroredStore(): DurableStore {
  try {
    if (browser?.storage?.local !== undefined) {
      return jsonStorageStore('local:captureMirroredRanks')
    }
  } catch {
    return inMemoryStore()
  }
  return inMemoryStore()
}

/** Default transport: the shared Promise airlock (core/sync/convex.ts) over the bound
 *  fetch (an unbound fetch is rejected as an illegal invocation in the MV3 SW; see
 *  fetch.ts). */
const defaultConnect =
  (fetchImpl: typeof fetch) =>
  (settings: Settings): ConvexPort =>
    makeConvexPromisePort({ deploymentUrl: settings.convexUrl }, fetchImpl)
