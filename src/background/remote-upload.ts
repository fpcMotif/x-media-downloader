import { Effect, Option, Schema } from 'effect'
import type { JsonValue, Settings } from '@/packages/schema'
import { ConvexFunctionError, makeConvexHttpPort } from '@/packages/sync/convex'
import { makeFetchServiceLive } from '@/packages/kernel/fetch-service'
import { makeSerialQueue } from '@/packages/kernel/serial-queue'
import { errorReason } from '@/packages/kernel/error'
import { jsonStorageStore } from './json-store'
import type { DurableStore } from '@/packages/kernel/durable-store'
import { guessMime } from '@/packages/cloud/types'
import type { UploadSummary } from '@/packages/cloud/upload-job'
import { localDay } from '@/packages/download/daily-budget'
import type { CloudHistoryNotice, UploadCandidate } from '@/packages/cloud/execution'
import type { SizeProbePort } from '@/packages/download/size-probe'

const Receipt = Schema.Struct({
  mediaId: Schema.String,
  deviceId: Schema.String,
  deploymentUrl: Schema.String,
  syncSecret: Schema.optionalKey(Schema.String),
  budgetDay: Schema.optionalKey(Schema.String),
  sourceUrl: Schema.String,
  path: Schema.String,
  contentType: Schema.String,
  accepted: Schema.Boolean,
  estimatedBytes: Schema.optionalKey(Schema.Number),
  historyOutcome: Schema.optionalKey(Schema.Literals(['queued', 'completed', 'failed'])),
})
const Receipts = Schema.Array(Receipt)
type Receipt = typeof Receipt.Type
const Acceptance = Schema.Struct({ id: Schema.String, created: Schema.Boolean })
const BatchItemResult = Schema.Struct({
  mediaId: Schema.String,
  id: Schema.String,
  created: Schema.Boolean,
})
const BatchAcceptance = Schema.Array(BatchItemResult)
const ProbedSizes = Schema.Array(Schema.NullOr(Schema.Number))
const PROBE_BATCH = 200
const SUBMIT_BATCH = 200
const Setup = Schema.Struct({ available: Schema.Boolean, reason: Schema.NullOr(Schema.String) })
const Status = Schema.Array(
  Schema.Struct({
    mediaId: Schema.String,
    status: Schema.Literals(['queued', 'uploading', 'completed', 'failed']),
    at: Schema.Number,
  }),
)

export type RelaySetup = {
  readonly available: boolean
  readonly reason: string | null
}
export interface RemoteUploadPort {
  readonly record: (
    settings: Settings,
    items: ReadonlyArray<UploadCandidate>,
  ) => Promise<ReadonlyArray<string>>
  readonly owns: (mediaId: string) => Promise<boolean>
  readonly summary: () => Promise<UploadSummary>
  readonly budget: (day: string) => Promise<{ bytes: number; count: number }>
  readonly reconcile: () => Promise<void>
  readonly setup: () => Promise<RelaySetup>
  readonly probe: (url: string) => Promise<number | null>
  readonly probeMany: NonNullable<SizeProbePort['probeMany']>
  readonly control: (enabled: boolean, accepting: boolean, connected: boolean) => Promise<void>
  readonly disconnect: () => Promise<void>
  readonly retry: () => Promise<void>
}

function deploymentOrigin(raw: string): string {
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.convex.cloud') ||
    url.username ||
    url.password ||
    url.port
  )
    throw new Error('Configure a valid Convex deployment URL')
  return url.origin
}

export function makeRemoteUpload(deps: {
  readonly getSettings: () => Promise<Settings>
  readonly fetchImpl: typeof fetch
  readonly onHistoryNotice: (notice: CloudHistoryNotice) => void | Promise<void>
  readonly store?: DurableStore
}): RemoteUploadPort {
  const store = deps.store ?? jsonStorageStore('local:convexDriveReceipts')
  const queue = makeSerialQueue(() => {})
  let ownershipRead: Option.Option<Promise<ReadonlyArray<Receipt>>> = Option.none()
  const read = async (): Promise<ReadonlyArray<Receipt>> => {
    const raw = await store.get()
    return raw === null ? [] : Schema.decodeUnknownSync(Receipts)(raw)
  }
  const readForOwnership = (): Promise<ReadonlyArray<Receipt>> => {
    if (Option.isSome(ownershipRead)) return ownershipRead.value
    const pending = (async () => {
      try {
        return await read()
      } finally {
        ownershipRead = Option.none()
      }
    })()
    ownershipRead = Option.some(pending)
    return pending
  }
  const patchReceipts = async (patches: ReadonlyMap<string, Partial<Receipt>>): Promise<void> => {
    if (patches.size === 0) return
    const rows = await read()
    const byMediaId = new Set(rows.map((row) => row.mediaId))
    for (const mediaId of patches.keys()) {
      if (!byMediaId.has(mediaId)) throw new Error('Missing durable server receipt')
    }
    await store.set(
      rows.map((row) => {
        const patch = patches.get(row.mediaId)
        return patch ? Object.assign(row, patch) : row
      }),
    )
  }
  const patchReceipt = async (mediaId: string, patch: Partial<Receipt>): Promise<void> =>
    patchReceipts(new Map([[mediaId, patch]]))
  const http = makeFetchServiceLive(deps.fetchImpl)
  const call = async (
    settings: Settings,
    endpoint: 'mutation' | 'query' | 'action',
    path: string,
    args: Readonly<Record<string, JsonValue>>,
    target: { readonly deploymentUrl: string; readonly syncSecret?: string | undefined } = {
      deploymentUrl: settings.convexUrl,
    },
  ) => {
    const syncSecret = target.syncSecret ?? settings.convexSyncSecret
    const origin = deploymentOrigin(target.deploymentUrl)
    const currentOrigin = URL.canParse(settings.convexUrl)
      ? new URL(settings.convexUrl).origin
      : null
    const secret = currentOrigin === origin ? settings.convexSyncSecret : syncSecret
    if (!secret) throw new Error('Configure the Convex sync secret')
    const port = makeConvexHttpPort({ deploymentUrl: origin })
    return await Effect.runPromise(
      port[endpoint](path, { ...args, secret }).pipe(Effect.provide(http)),
    )
  }
  const setup = async (): Promise<RelaySetup> => {
    const settings = await deps.getSettings()
    if (!settings.convexUrl || !settings.convexSyncSecret)
      return { available: false, reason: 'Configure the Convex deployment and sync secret first.' }
    try {
      return Schema.decodeUnknownSync(Setup)(await call(settings, 'query', 'relay:setup', {}))
    } catch {
      return {
        available: false,
        reason: 'Relay setup is unavailable. Check deployment, permission, and sync secret.',
      }
    }
  }
  const control = async (
    enabled: boolean,
    accepting: boolean,
    connected: boolean,
  ): Promise<void> => {
    const settings = await deps.getSettings()
    if (connected && !settings.convexDriveConnected) {
      const readiness = await setup()
      if (!readiness.available) throw new Error(readiness.reason ?? 'Relay unavailable')
    }
    await call(settings, 'mutation', 'relay:control', { enabled, accepting, connected })
  }
  const submit = async (
    settings: Settings,
    receipt: Receipt,
    releaseOnRejection = false,
  ): Promise<boolean> => {
    try {
      const result = Schema.decodeUnknownSync(Acceptance)(
        await call(
          settings,
          'mutation',
          'relay:submit',
          {
            mediaId: receipt.mediaId,
            deviceId: receipt.deviceId,
            sourceUrl: receipt.sourceUrl,
            path: receipt.path,
            contentType: receipt.contentType,
            budgetDay: receipt.budgetDay ?? localDay(Date.now()),
            estimatedBytes: receipt.estimatedBytes ?? 0,
          },
          receipt,
        ),
      )
      if (!result.id) throw new Error('Missing durable acceptance identity')
      await patchReceipt(receipt.mediaId, { accepted: true })
      return result.created
    } catch (error) {
      if (releaseOnRejection && error instanceof ConvexFunctionError)
        await store.set((await read()).filter((row) => row.mediaId !== receipt.mediaId))
      throw error
    }
  }
  const submitChunk = async (
    settings: Settings,
    receipts: ReadonlyArray<Receipt>,
    isNewByMediaId: ReadonlyMap<string, boolean>,
  ): Promise<ReadonlyArray<string>> => {
    if (receipts.length === 0) return []
    if (receipts.length === 1) {
      const single = receipts[0]!
      const created = await submit(settings, single, isNewByMediaId.get(single.mediaId) ?? false)
      return created ? [single.mediaId] : []
    }
    const origin = deploymentOrigin(receipts[0]!.deploymentUrl)
    const wireItems = receipts.map((r) => ({
      mediaId: r.mediaId,
      deviceId: r.deviceId,
      sourceUrl: r.sourceUrl,
      path: r.path,
      contentType: r.contentType,
      budgetDay: r.budgetDay ?? localDay(Date.now()),
      estimatedBytes: r.estimatedBytes ?? 0,
    }))
    try {
      const raw = await call(
        settings,
        'mutation',
        'relay:submitBatch',
        { items: wireItems },
        { deploymentUrl: origin, syncSecret: receipts[0]!.syncSecret },
      )
      const results = Schema.decodeUnknownSync(BatchAcceptance)(raw)
      const acceptedMediaIds = new Set<string>()
      const createdMediaIds: string[] = []
      for (const res of results) {
        if (!res.id) throw new Error('Missing durable acceptance identity')
        acceptedMediaIds.add(res.mediaId)
        if (res.created) createdMediaIds.push(res.mediaId)
      }
      const rows = await read()
      const nextRows = rows.map((r) =>
        acceptedMediaIds.has(r.mediaId) ? Object.assign({}, r, { accepted: true }) : r,
      )
      await store.set(nextRows)
      return createdMediaIds
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('submitBatch') || error.message.includes('Expected object'))
      ) {
        const created: string[] = []
        const submitSequential = async (idx: number): Promise<void> => {
          const receipt = receipts[idx]
          if (!receipt) return
          if (await submit(settings, receipt, isNewByMediaId.get(receipt.mediaId) ?? false)) {
            created.push(receipt.mediaId)
          }
          await submitSequential(idx + 1)
        }
        await submitSequential(0)
        return created
      }
      if (error instanceof ConvexFunctionError) {
        const newIds = new Set(
          receipts.filter((r) => isNewByMediaId.get(r.mediaId)).map((r) => r.mediaId),
        )
        if (newIds.size > 0) {
          await store.set((await read()).filter((row) => !newIds.has(row.mediaId)))
        }
      }
      throw error
    }
  }
  const submitBatch = async (
    settings: Settings,
    receipts: ReadonlyArray<Receipt>,
    isNewByMediaId: ReadonlyMap<string, boolean>,
  ): Promise<ReadonlyArray<string>> => {
    if (receipts.length === 0) return []
    if (receipts.length <= SUBMIT_BATCH)
      return await submitChunk(settings, receipts, isNewByMediaId)
    const chunks = Array.from({ length: Math.ceil(receipts.length / SUBMIT_BATCH) }, (_, index) =>
      receipts.slice(index * SUBMIT_BATCH, (index + 1) * SUBMIT_BATCH),
    )
    const created: string[] = []
    const runChunk = async (index: number): Promise<void> => {
      const chunk = chunks[index]
      if (!chunk) return
      created.push(...(await submitChunk(settings, chunk, isNewByMediaId)))
      await runChunk(index + 1)
    }
    await runChunk(0)
    return created
  }
  const record = (settings: Settings, items: ReadonlyArray<UploadCandidate>) =>
    queue.run(async () => {
      if (items.length === 0) return []
      if (!settings.convexDriveEnabled)
        throw new Error('Convex uploads require Convex Drive to be enabled')
      if (
        !settings.cloudUploadEnabled ||
        !settings.gdriveUploadEnabled ||
        !settings.convexDriveConnected
      )
        throw new Error('The backend Drive destination is disabled, paused, or disconnected')
      if (!settings.cloudDeviceId)
        throw new Error('Configure a device identity before submitting remote jobs')
      const origin = deploymentOrigin(settings.convexUrl)
      if (!settings.convexSyncSecret) throw new Error('Configure the Convex sync secret')

      for (const candidate of items) {
        if (
          !candidate.estimatedBytes ||
          !Number.isSafeInteger(candidate.estimatedBytes) ||
          candidate.estimatedBytes <= 0
        )
          throw new Error('Remote source size is unavailable; no job was submitted')
      }

      const rows = await read()
      const existingMap = new Map(rows.map((row) => [row.mediaId, row]))
      const isNewByMediaId = new Map<string, boolean>()
      const candidateReceipts: Receipt[] = []
      const newReceipts: Receipt[] = []

      for (const candidate of items) {
        const existing = existingMap.get(candidate.item.id)
        if (existing) {
          isNewByMediaId.set(candidate.item.id, false)
          candidateReceipts.push(existing)
        } else {
          const receipt: Receipt = {
            mediaId: candidate.item.id,
            deviceId: settings.cloudDeviceId,
            deploymentUrl: origin,
            syncSecret: settings.convexSyncSecret,
            budgetDay: localDay(Date.now()),
            sourceUrl: candidate.item.url,
            path: candidate.filename,
            contentType: guessMime(candidate.item.ext),
            accepted: false,
            ...(candidate.estimatedBytes !== undefined && {
              estimatedBytes: candidate.estimatedBytes,
            }),
          }
          isNewByMediaId.set(candidate.item.id, true)
          candidateReceipts.push(receipt)
          newReceipts.push(receipt)
        }
      }

      if (newReceipts.length > 0) {
        await store.set([...rows, ...newReceipts])
      }

      const unaccepted = candidateReceipts.filter((r) => !r.accepted)
      return await submitBatch(settings, unaccepted, isNewByMediaId)
    })
  const STATUS_BATCH = 100
  const applyStatuses = async (
    batch: ReadonlyArray<Receipt>,
    statuses: typeof Status.Type,
  ): Promise<void> => {
    const byMediaId = new Map(statuses.map((entry) => [entry.mediaId, entry]))
    const changed = batch.flatMap((row) => {
      const status = byMediaId.get(row.mediaId)
      const kind = status?.status === 'uploading' ? 'queued' : status?.status
      if (!status || !kind || row.historyOutcome === kind) return []
      return [{ mediaId: row.mediaId, kind, at: status.at }]
    })
    await Promise.all(changed.map(async (entry) => deps.onHistoryNotice(entry)))
    await patchReceipts(
      new Map(
        changed.map((entry) => [entry.mediaId, { accepted: true, historyOutcome: entry.kind }]),
      ),
    )
  }
  const reconcile = () =>
    queue.run(async () => {
      const settings = await deps.getSettings()
      const rows = (await read()).filter((row) => row.historyOutcome !== 'completed')
      const groups = Map.groupBy(rows, (row) => `${row.deploymentUrl}\n${row.deviceId}`)
      const batches = [...groups.values()].flatMap((group) =>
        Array.from({ length: Math.ceil(group.length / STATUS_BATCH) }, (_, index) =>
          group.slice(index * STATUS_BATCH, (index + 1) * STATUS_BATCH),
        ),
      )
      const failures: Array<string> = []
      const answered = await Promise.all(
        batches.map(async (batch) => {
          const first = batch[0]
          if (!first) return { batch, statuses: [] }
          try {
            const statuses = Schema.decodeUnknownSync(Status)(
              await call(
                settings,
                'query',
                'relay:status',
                { deviceId: first.deviceId, mediaIds: batch.map((row) => row.mediaId) },
                first,
              ),
            )
            return { batch, statuses }
          } catch (error) {
            failures.push(errorReason(error instanceof Error ? error : String(error)))
            return { batch: [], statuses: [] }
          }
        }),
      )
      await applyStatuses(
        answered.flatMap((entry) => entry.batch),
        answered.flatMap((entry) => entry.statuses),
      )
      if (failures.length > 0)
        throw new Error(
          `Relay reconcile failed for ${failures.length} of ${batches.length} batches: ${failures[0]}`,
        )
    })
  const disconnect = async (): Promise<void> => {
    const settings = await deps.getSettings()
    if (!settings.convexDriveConnected) return
    await call(settings, 'mutation', 'relay:control', {
      enabled: false,
      accepting: false,
      connected: false,
    })
  }
  const retryChunk = async (settings: Settings, rows: Receipt[]): Promise<void> => {
    const first = rows[0]
    if (!first) return
    const { deviceId } = first
    if (rows.length > 1) {
      try {
        await call(
          settings,
          'mutation',
          'relay:retryBatch',
          { deviceId, mediaIds: rows.map((row) => row.mediaId) },
          first,
        )
        return
      } catch (error) {
        if (
          !(error instanceof ConvexFunctionError) ||
          !error.message.includes('Could not find public function') ||
          !error.message.includes('relay:retryBatch')
        )
          throw error
      }
    }
    await Promise.all(
      rows.map((row) =>
        call(settings, 'mutation', 'relay:retry', { deviceId, mediaId: row.mediaId }, row),
      ),
    )
  }
  const retry = () =>
    queue.run(async () => {
      const settings = await deps.getSettings()
      const rows = (await read()).filter((row) => !row.accepted || row.historyOutcome === 'failed')
      const groups = Map.groupBy(rows, (row) =>
        JSON.stringify([row.deploymentUrl, row.deviceId, row.syncSecret]),
      )
      const batches = [...groups.values()].flatMap((group) =>
        Array.from({ length: Math.ceil(group.length / SUBMIT_BATCH) }, (_, index) =>
          group.slice(index * SUBMIT_BATCH, (index + 1) * SUBMIT_BATCH),
        ),
      )
      const pending: Receipt[][] = []
      const recover = async (index: number): Promise<void> => {
        const batch = batches[index]
        if (!batch) return
        const uncertain = batch.filter((row) => !row.accepted)
        const created = new Set(await submitChunk(settings, uncertain, new Map()))
        pending.push(batch.filter((row) => !created.has(row.mediaId)))
        await recover(index + 1)
      }
      await recover(0)
      await Promise.all(pending.map(async (batch) => retryChunk(settings, batch)))
    })
  const summary = async (): Promise<UploadSummary> => {
    const rows = await read()
    return {
      succeeded: rows.filter((row) => row.historyOutcome === 'completed').length,
      dead: rows.filter((row) => row.historyOutcome === 'failed').length,
      failed: rows.filter((row) => !row.accepted && row.historyOutcome !== 'failed').length,
      pending: rows.filter(
        (row) =>
          row.accepted && (row.historyOutcome === undefined || row.historyOutcome === 'queued'),
      ).length,
      uploading: 0,
      skipped: 0,
    }
  }
  const budget = async (day: string): Promise<{ bytes: number; count: number }> => {
    const settings = await deps.getSettings()
    const rows = await read()
    if (!settings.convexDriveEnabled || settings.saveToDisk)
      return rows
        .filter((row) => row.budgetDay === day)
        .reduce(
          (total, row) => ({
            bytes: total.bytes + (row.estimatedBytes ?? 0),
            count: total.count + 1,
          }),
          { bytes: 0, count: 0 },
        )
    const origins = new Map<
      string,
      { deploymentUrl: string; deviceId: string; syncSecret: string }
    >()
    for (const row of rows)
      origins.set(`${row.deploymentUrl}:${row.deviceId}`, {
        deploymentUrl: row.deploymentUrl,
        deviceId: row.deviceId,
        syncSecret: row.syncSecret ?? settings.convexSyncSecret,
      })
    if (settings.convexDriveConnected) {
      const origin = deploymentOrigin(settings.convexUrl)
      origins.set(`${origin}:${settings.cloudDeviceId}`, {
        deploymentUrl: origin,
        deviceId: settings.cloudDeviceId,
        syncSecret: settings.convexSyncSecret,
      })
    }
    const totals = await Promise.all(
      [...origins.values()].map(async ({ deviceId, deploymentUrl, syncSecret }) => {
        const result = await call(
          settings,
          'query',
          'relay:budget',
          { deviceId, day },
          { deploymentUrl, syncSecret },
        )
        return Schema.decodeUnknownSync(
          Schema.Struct({ bytes: Schema.Number, count: Schema.Number }),
        )(result)
      }),
    )
    return totals.reduce(
      (total, current) => ({
        bytes: total.bytes + current.bytes,
        count: total.count + current.count,
      }),
      { bytes: 0, count: 0 },
    )
  }
  const probe = async (url: string): Promise<number | null> => {
    const settings = await deps.getSettings()
    const result = await call(settings, 'action', 'relayWorker:probe', { sourceUrl: url })
    return Schema.decodeUnknownSync(Schema.NullOr(Schema.Number))(result)
  }
  const probeMany: RemoteUploadPort['probeMany'] = async (urls) => {
    if (urls.length === 0) return []
    const settings = await deps.getSettings()
    const pages = Array.from({ length: Math.ceil(urls.length / PROBE_BATCH) }, (_, index) =>
      urls.slice(index * PROBE_BATCH, (index + 1) * PROBE_BATCH),
    )
    try {
      const sizes = await Promise.all(
        pages.map(async (sourceUrls) => {
          const page = Schema.decodeUnknownSync(ProbedSizes)(
            await call(settings, 'action', 'relayProbe:batch', { sourceUrls }),
          )
          if (page.length !== sourceUrls.length) throw new Error('Relay probe reply was incomplete')
          return page
        }),
      )
      return sizes.flat().map((size) => Option.fromNullOr(size))
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('relayProbe:batch')) throw error
      return await Promise.all(urls.map(async (url) => Option.fromNullOr(await probe(url))))
    }
  }
  return {
    budget,
    summary,
    probe,
    probeMany,
    control,
    record,
    owns: async (mediaId) => (await readForOwnership()).some((row) => row.mediaId === mediaId),
    reconcile,
    setup,
    disconnect,
    retry,
  }
}
