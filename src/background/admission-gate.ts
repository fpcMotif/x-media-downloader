import { Option } from 'effect'
import type { MediaItem, Settings } from '@/packages/schema'
import {
  type FilterSettings,
  type SkipReason,
  evaluateAdmission,
  freeReason,
} from '@/packages/download/admission'
import type { SizeProbePort } from '@/packages/download/size-probe'
import type { SavedIndex, QueryConvex } from '@/packages/sync/saved-index'

const MiB = 1024 * 1024

/** HEAD probes go to the media CDN (~250ms RTT each); a serial per-item await
 *  stalls a 30-item sweep ~7.5s before the first download starts. Probed in
 *  parallel, bounded so a bulk sweep never opens an unbounded connection fan-out. */
export const PROBE_CONCURRENCY = 8

export interface AdmissionResult {
  readonly admitted: MediaItem[]
  readonly skipped: ReadonlyArray<{ item: MediaItem; reason: SkipReason }>
  /** HEAD sizes already paid for by admission. Used by terminal-at-hand-off strategies. */
  readonly sizeById: ReadonlyMap<string, number | null>
}

export interface AdmissionGate {
  readonly admit: (items: ReadonlyArray<MediaItem>) => Promise<AdmissionResult>
}

export function makeAdmissionGate(deps: {
  getSettings: () => Promise<Settings>
  savedMediaIndex: SavedIndex
  queryConvexMedia: QueryConvex
  sizeProbe: SizeProbePort
  remoteSizeProbe?: SizeProbePort
  remoteOwns?: (mediaId: string) => Promise<boolean>
  readTodayBudget: () => Promise<{ bytes: number; count: number }>
}): AdmissionGate {
  const admit: AdmissionGate['admit'] = async (items) => {
    const settings = await deps.getSettings()
    const ownership = await Promise.all(
      items.map(async (item) => (await deps.remoteOwns?.(item.id)) ?? false),
    )
    const remoteOwned = new Set(items.filter((_, index) => ownership[index]).map((item) => item.id))
    const filter: FilterSettings = {
      preventDuplicateDownloads: settings.preventDuplicateDownloads,
      skipTypes: settings.skipTypes,
      minWidth: settings.minWidth,
      minHeight: settings.minHeight,
      maxFileSizeBytes: settings.maxFileSizeMB * MiB,
      dailyMaxBytes: settings.dailyMaxMB * MiB,
      dailyMaxCount: settings.dailyMaxCount,
    }

    const savedMediaIds = filter.preventDuplicateDownloads
      ? new Set(
          await deps.savedMediaIndex.resolve(
            [...new Set(items.map((i) => i.id))],
            deps.queryConvexMedia,
          ),
        )
      : new Set<string>()

    const remoteExecution = settings.convexDriveEnabled && !settings.saveToDisk
    const probeActive = remoteExecution || filter.maxFileSizeBytes > 0 || filter.dailyMaxBytes > 0
    const running =
      filter.dailyMaxBytes > 0 || filter.dailyMaxCount > 0
        ? { ...(await deps.readTodayBudget()) }
        : { bytes: 0, count: 0 }

    // Pre-probe phase: HEAD every item that passes the free gate, in parallel with a
    // bounded worker pool. `freeReason` runs here ONLY to gate the expensive probe — a
    // type-filtered or duplicate item must never reach the network — and the probes
    // carry no cross-item dependency (the budget fold below consumes their results
    // sequentially), so nothing about the verdicts changes; only the wall-clock does.
    const sizeById = new Map<string, number | null>()
    if (probeActive) {
      const targets = items.filter(
        (i) => !remoteOwned.has(i.id) && freeReason(i, filter, savedMediaIds) === null,
      )
      const remoteProbe = remoteExecution ? deps.remoteSizeProbe : undefined
      if (remoteProbe?.probeMany) {
        const sizes = await remoteProbe.probeMany(targets.map((target) => target.url))
        targets.forEach((target, index) => {
          const bytes = Option.getOrElse(sizes[index] ?? Option.none(), () => 0)
          if (!Number.isSafeInteger(bytes) || bytes <= 0)
            throw new Error('Remote source size is unavailable; no job was submitted')
          sizeById.set(target.id, bytes)
        })
      }
      let cursor = remoteProbe?.probeMany ? targets.length : 0
      await Promise.all(
        Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, async () => {
          // oxlint-disable no-await-in-loop -- each worker IS one lane of the parallel pool
          for (;;) {
            const target = targets[cursor++]
            if (target === undefined) return
            const probe =
              remoteExecution && deps.remoteSizeProbe ? deps.remoteSizeProbe : deps.sizeProbe
            if (!probe) throw new Error('Remote size admission is unavailable')
            const bytes = await probe.probe(target.url)
            if (
              remoteExecution &&
              deps.remoteSizeProbe &&
              (bytes === null || !Number.isSafeInteger(bytes) || bytes <= 0)
            )
              throw new Error('Remote source size is unavailable; no job was submitted')
            sizeById.set(target.id, bytes)
          }
          // oxlint-enable no-await-in-loop
        }),
      )
    }

    const admitted: MediaItem[] = []
    const skipped: { item: MediaItem; reason: SkipReason }[] = []

    for (const item of items) {
      if (remoteOwned.has(item.id)) {
        skipped.push({ item, reason: 'duplicate' })
        continue
      }
      // The admission verdict itself is the pure `evaluateAdmission`, which re-runs
      // `freeReason` (cheap, pure, idempotent), so the free → size → budget decision
      // lives in exactly one place; the probe result is read from the parallel phase.
      const free = freeReason(item, filter, savedMediaIds)
      const sizeBytes = free === null && probeActive ? (sizeById.get(item.id) ?? null) : null
      const decision = evaluateAdmission(item, {
        settings: filter,
        savedMediaIds,
        sizeBytes,
        running,
      })
      if (!decision.admit) {
        skipped.push({ item, reason: decision.reason })
        continue
      }
      admitted.push(item)
      running.bytes += sizeBytes ?? 0
      running.count += 1
    }

    return { admitted, skipped, sizeById }
  }

  return { admit }
}
