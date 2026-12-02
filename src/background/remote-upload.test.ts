import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Schema } from 'effect'
import { Settings, type JsonValue, type MediaItem } from '@/packages/schema'
import type { DurableStore } from '@/packages/kernel/durable-store'
import { decideQueueStart } from '@/packages/download/queue-start'
import { localDay } from '@/packages/download/daily-budget'
import { applyQueueStartEffects } from './queue-start-applier'
import { makeRemoteUpload } from './remote-upload'
import type { CloudHistoryNotice } from './cloud-upload'

const settings = Schema.decodeUnknownSync(Settings)({
  cloudUploadEnabled: true,
  convexDriveEnabled: true,
  convexDriveConnected: true,
  saveToDisk: false,
  convexUrl: 'https://test.convex.cloud',
  convexSyncSecret: 'test-secret',
  cloudDeviceId: 'device',
})
const media = {
  id: 'm1',
  platform: 'x',
  postId: 'post',
  author: 'alice',
  type: 'photo',
  ext: 'jpg',
  index: 0,
  url: 'https://pbs.twimg.com/media/test.jpg',
} satisfies MediaItem
const item = {
  item: { ...media, handle: 'alice' },
  filename: 'twitter/test.jpg',
  estimatedBytes: 4,
}

const urlString = (input: RequestInfo | URL): string =>
  input instanceof URL ? input.href : input instanceof Request ? input.url : input
const isStringBody = (body: BodyInit | null | undefined): body is string => typeof body === 'string'
const bodyText = (init: RequestInit | undefined): string =>
  isStringBody(init?.body) ? init.body : ''

function memoryStore(): DurableStore {
  let value: JsonValue = null
  return {
    get: async () => value,
    set: async (next) => {
      value = next
    },
  }
}

const StatusCall = Schema.Struct({
  args: Schema.Struct({ mediaIds: Schema.Array(Schema.String) }),
})

function makeBatchReconcileFixture(
  onStatus: (mediaIds: ReadonlyArray<string>) => JsonValue,
  store: DurableStore = memoryStore(),
) {
  const candidates = Array.from({ length: 150 }, (_, index) => ({
    item: {
      ...item.item,
      id: `m${index}`,
      url: `https://pbs.twimg.com/media/m${index}.jpg`,
    },
    filename: `twitter/m${index}.jpg`,
    estimatedBytes: 4,
  }))
  const remote = makeRemoteUpload({
    getSettings: async () => settings,
    store,
    onHistoryNotice: () => {},
    fetchImpl: async (_url, init) => {
      const body = bodyText(init)
      if (body.includes('relay:status')) {
        const parsed = Schema.decodeUnknownSync(StatusCall)(JSON.parse(body))
        return Response.json({ status: 'success', value: onStatus(parsed.args.mediaIds) })
      }
      return Response.json({
        status: 'success',
        value: candidates.map((candidate) => ({
          mediaId: candidate.item.id,
          id: `job-${candidate.item.id}`,
          created: true,
        })),
      })
    },
  })
  return { candidates, remote }
}

beforeEach(() => vi.restoreAllMocks())

describe('metadata-only queue acceptance', () => {
  it('submits only metadata and reads usage charged by durable server acceptance', async () => {
    const calls: { url: string; body: string }[] = []
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: urlString(url), body: bodyText(init) })
      const value = bodyText(init).includes('relay:budget')
        ? { bytes: 4, count: 1 }
        : { id: 'server-job', created: true }
      return Response.json({ status: 'success', value })
    }
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      fetchImpl,
      store: memoryStore(),
      onHistoryNotice: () => {},
    })
    const effects = decideQueueStart({
      metrics: null,
      requests: [{ id: media.id, url: media.url, filename: item.filename }],
      mediaById: new Map([[media.id, media]]),
      settings,
      startedAt: 1,
    })
    let accepted: ReadonlyArray<string> = []
    await applyQueueStartEffects(effects, 1, {
      setMetrics: () => {},
      persistSnapshot: async () => {},
      recordSync: () => {},
      recordHistory: () => {},
      seedClear: async () => {},
      recordUploads: async () => {
        accepted = await remote.record(settings, [item])
      },
    })
    expect(accepted).toEqual(['m1'])
    expect(await remote.budget('2026-09-20')).toEqual({ bytes: 4, count: 1 })
    expect(await remote.record(settings, [item])).toEqual([])
    expect(effects.diskRequests).toEqual([])
    expect(effects.clearSeed).toMatchObject({ decision: 'skip', reason: 'cloud-only' })
    expect(calls.every((call) => call.url.startsWith(settings.convexUrl))).toBe(true)
    expect(calls.find((call) => call.body.includes('relay:submit'))?.body).not.toMatch(
      /accessToken|refreshToken|clientSecret|bytes|blob/,
    )
  })

  it.each([200, 560])(
    'charges neither rejection nor duplicate acceptance (HTTP %s)',
    async (status) => {
      const duplicate = makeRemoteUpload({
        getSettings: async () => settings,
        store: memoryStore(),
        onHistoryNotice: () => {},
        fetchImpl: async () =>
          Response.json({ status: 'success', value: { id: 'existing', created: false } }),
      })
      expect(await duplicate.record(settings, [item])).toEqual([])
      const rejected = makeRemoteUpload({
        getSettings: async () => settings,
        store: memoryStore(),
        onHistoryNotice: () => {},
        fetchImpl: async () =>
          Response.json({ status: 'error', errorMessage: 'rejected' }, { status }),
      })
      await expect(rejected.record(settings, [item])).rejects.toThrow('rejected')
      expect(await rejected.owns('m1')).toBe(false)
    },
  )

  it('keeps ambiguous acceptance fenced until the original deployment confirms it', async () => {
    const store = memoryStore()
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async () => {
        throw new Error('lost acceptance response')
      },
    })
    await expect(remote.record(settings, [item])).rejects.toThrow(/lost acceptance response/)
    expect(await remote.owns('m1')).toBe(true)
  })

  it('does not release ambiguous ownership when a later retry is unauthorized', async () => {
    let lost = true
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store: memoryStore(),
      onHistoryNotice: () => {},
      fetchImpl: async () => {
        if (lost) throw new Error('lost acceptance response')
        return Response.json({ status: 'error', errorMessage: 'unauthorized' }, { status: 560 })
      },
    })
    await expect(remote.record(settings, [item])).rejects.toThrow(/lost acceptance response/)
    lost = false
    await expect(remote.retry()).rejects.toThrow(/unauthorized/)
    expect(await remote.owns('m1')).toBe(true)
  })

  it('does not reserve ownership when size admission is missing', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      fetchImpl,
      store: memoryStore(),
      onHistoryNotice: () => {},
    })
    await expect(remote.record(settings, [{ ...item, estimatedBytes: 0 }])).rejects.toThrow(/size/)
    expect(await remote.owns('m1')).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('uses original deployment credentials for status and budget after settings change', async () => {
    let current = settings
    const calls: { url: string; body: string }[] = []
    const store = memoryStore()
    const deps = {
      getSettings: async () => current,
      store,
      onHistoryNotice: () => {},
      fetchImpl: (async (url, init) => {
        const body = bodyText(init)
        calls.push({ url: urlString(url), body })
        const value = body.includes('relay:status')
          ? [{ mediaId: 'm1', status: 'completed', at: 100 }]
          : body.includes('relay:budget')
            ? { bytes: 4, count: 1 }
            : { id: 'server-job', created: true }
        return Response.json({ status: 'success', value })
      }) satisfies typeof fetch,
    }
    await makeRemoteUpload(deps).record(settings, [item])
    current = {
      ...settings,
      convexUrl: 'https://other.convex.cloud',
      convexSyncSecret: 'other-secret',
      convexDriveConnected: false,
    }
    const restarted = makeRemoteUpload(deps)
    await restarted.reconcile()
    expect(await restarted.budget('2026-09-20')).toEqual({ bytes: 4, count: 1 })
    expect(calls.every((call) => call.url.startsWith(settings.convexUrl))).toBe(true)
    expect(calls.every((call) => call.body.includes('test-secret'))).toBe(true)
  })

  it('uses retained local acceptance accounting for ordinary downloads without contacting Convex', async () => {
    let current = settings
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'success', value: { id: 'server-job', created: true } }),
    )
    const remote = makeRemoteUpload({
      getSettings: async () => current,
      fetchImpl,
      store: memoryStore(),
      onHistoryNotice: () => {},
    })
    await remote.record(settings, [item])
    current = { ...settings, convexDriveEnabled: false, saveToDisk: true, convexUrl: '' }
    fetchImpl.mockClear()
    expect(await remote.budget(localDay(Date.now()))).toEqual({ bytes: 4, count: 1 })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reconciles offline completion after restart with the experiment disabled, once', async () => {
    const store = memoryStore()
    const notices: CloudHistoryNotice[] = []
    let completed = false
    let current = settings
    const deps = {
      getSettings: async () => current,
      store,
      onHistoryNotice: (notice: CloudHistoryNotice) => {
        notices.push(notice)
      },
      fetchImpl: (async (_url, init) => {
        const body = bodyText(init)
        if (body.includes('relay:retryBatch')) {
          return Response.json({ status: 'success', value: ['m1'] })
        }
        return Response.json({
          status: 'success',
          value: body.includes('relay:status')
            ? [{ mediaId: 'm1', status: completed ? 'completed' : 'failed', at: 100 }]
            : { id: 'server-job', created: true },
        })
      }) satisfies typeof fetch,
    }
    await makeRemoteUpload(deps).record(settings, [item])
    await makeRemoteUpload(deps).reconcile()
    await makeRemoteUpload(deps).retry()
    completed = true
    current = { ...settings, convexDriveEnabled: false, saveToDisk: true }
    const reopened = makeRemoteUpload(deps)
    await reopened.reconcile()
    await reopened.reconcile()
    expect(notices.map((notice) => notice.kind)).toEqual(['failed', 'completed'])
    expect(await reopened.owns('m1')).toBe(true)
  })

  it('submits multiple candidates in a single batch request to relay:submitBatch', async () => {
    const calls: { url: string; body: string }[] = []
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: urlString(url), body: bodyText(init) })
      return Response.json({
        status: 'success',
        value: [
          { mediaId: 'm1', id: 'job-1', created: true },
          { mediaId: 'm2', id: 'job-2', created: true },
        ],
      })
    }
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      fetchImpl,
      store: memoryStore(),
      onHistoryNotice: () => {},
    })
    const item2 = {
      ...item,
      item: { ...item.item, id: 'm2', url: 'https://pbs.twimg.com/media/m2.jpg' },
      filename: 'twitter/m2.jpg',
    }
    const accepted = await remote.record(settings, [item, item2])
    expect(accepted).toEqual(['m1', 'm2'])
    expect(calls.filter((c) => c.body.includes('relay:submitBatch'))).toHaveLength(1)
  })

  it('reconcile continues past a failing deployment', async () => {
    const store = memoryStore()
    const notices: CloudHistoryNotice[] = []
    const firstSettings = { ...settings, convexUrl: 'https://first.convex.cloud' }
    const secondSettings = { ...settings, convexUrl: 'https://second.convex.cloud' }
    const secondItem = {
      ...item,
      item: { ...item.item, id: 'm2', url: 'https://pbs.twimg.com/media/m2.jpg' },
      filename: 'twitter/m2.jpg',
    }
    const remote = makeRemoteUpload({
      getSettings: async () => secondSettings,
      store,
      onHistoryNotice: (notice) => {
        notices.push(notice)
      },
      fetchImpl: async (url, init) => {
        const body = bodyText(init)
        if (!body.includes('relay:status')) {
          return Response.json({ status: 'success', value: { id: 'server-job', created: true } })
        }
        if (urlString(url).startsWith(firstSettings.convexUrl)) {
          throw new Error('first deployment offline')
        }
        return Response.json({
          status: 'success',
          value: [{ mediaId: 'm2', status: 'completed', at: 200 }],
        })
      },
    })
    await remote.record(firstSettings, [item])
    await remote.record(secondSettings, [secondItem])
    await expect(remote.reconcile()).rejects.toThrow(/first deployment offline/)
    expect(notices).toEqual([{ mediaId: 'm2', kind: 'completed', at: 200 }])
    expect(await store.get()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mediaId: 'm2', historyOutcome: 'completed' }),
      ]),
    )
  })

  it('reconcile batches status queries', async () => {
    const batches: Array<ReadonlyArray<string>> = []
    const { candidates, remote } = makeBatchReconcileFixture((mediaIds) => {
      batches.push(mediaIds)
      return []
    })
    await remote.record(settings, candidates)
    await remote.reconcile()
    expect(batches).toHaveLength(2)
    expect(batches[0]).toHaveLength(100)
    expect(batches[1]).toHaveLength(50)
  })

  it('reconcile writes the store once per batch', async () => {
    const baseStore = memoryStore()
    let sets = 0
    const store: DurableStore = {
      get: () => baseStore.get(),
      set: async (next) => {
        sets += 1
        await baseStore.set(next)
      },
    }
    const { candidates, remote } = makeBatchReconcileFixture(
      (mediaIds) => mediaIds.map((mediaId) => ({ mediaId, status: 'completed', at: 300 })),
      store,
    )
    await remote.record(settings, candidates)
    sets = 0
    await remote.reconcile()
    expect(sets).toBe(2)
    expect((await remote.summary()).succeeded).toBe(150)
  })

  it('reads the receipts once for a burst of ownership checks', async () => {
    const baseStore = memoryStore()
    await baseStore.set([
      {
        mediaId: 'm1',
        deviceId: 'device',
        deploymentUrl: 'https://test.convex.cloud',
        sourceUrl: 'https://pbs.twimg.com/media/m1.jpg',
        path: 'twitter/m1.jpg',
        contentType: 'image/jpeg',
        accepted: true,
      },
    ])
    const get = vi.fn<() => Promise<JsonValue>>(() => baseStore.get())
    const store: DurableStore = {
      get,
      set: (next) => baseStore.set(next),
    }
    const fetchImpl = vi.fn<typeof fetch>()
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      fetchImpl,
      store,
      onHistoryNotice: () => {},
    })

    const owned = await Promise.all([remote.owns('m1'), remote.owns('m2'), remote.owns('m3')])

    expect(owned).toEqual([true, false, false])
    expect(get).toHaveBeenCalledTimes(1)

    await remote.owns('m1')
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('polls relay:statusCompact, skips failed rows until retry(), and falls back on missing statusCompact', async () => {
    const store = memoryStore()
    const calls: string[] = []
    let failFallback = false
    let serverStatus: 'failed' | 'completed' = 'failed'
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const body = bodyText(init)
        calls.push(body)
        if (body.includes('relay:statusCompact')) {
          if (failFallback) {
            return Response.json(
              {
                status: 'error',
                errorMessage: "Could not find public function for 'relay:statusCompact'",
              },
              { status: 560 },
            )
          }
          return Response.json({
            status: 'success',
            value: [{ mediaId: 'm1', status: serverStatus, at: 100 }],
          })
        }
        if (body.includes('relay:status')) {
          return Response.json({
            status: 'success',
            value: [{ mediaId: 'm1', status: serverStatus, at: 200 }],
          })
        }
        if (body.includes('relay:retryBatch')) {
          return Response.json({ status: 'success', value: ['m1'] })
        }
        return Response.json({ status: 'success', value: { id: 'job-1', created: true } })
      },
    })

    await remote.record(settings, [item])
    await remote.reconcile()
    expect(calls.filter((c) => c.includes('relay:statusCompact'))).toHaveLength(1)
    expect((await remote.summary()).dead).toBe(1)

    await remote.reconcile()
    expect(calls.filter((c) => c.includes('relay:statusCompact'))).toHaveLength(1)

    await remote.retry()
    expect((await remote.summary()).dead).toBe(0)
    expect((await remote.summary()).pending).toBe(1)

    failFallback = true
    serverStatus = 'completed'
    await remote.reconcile()
    expect(calls.filter((c) => c.includes('relay:statusCompact'))).toHaveLength(2)
    expect(calls.filter((c) => c.includes('"path":"relay:status"'))).toHaveLength(1)
    expect((await remote.summary()).succeeded).toBe(1)
  })

  it('batches retry by deployment and device via relay:retryBatch and falls back to relay:retry', async () => {
    const store = memoryStore()
    await store.set([
      {
        mediaId: 'm1',
        deviceId: 'device',
        deploymentUrl: 'https://test.convex.cloud',
        sourceUrl: 'https://pbs.twimg.com/media/m1.jpg',
        path: 'twitter/m1.jpg',
        contentType: 'image/jpeg',
        accepted: true,
        historyOutcome: 'failed',
      },
      {
        mediaId: 'm2',
        deviceId: 'device',
        deploymentUrl: 'https://test.convex.cloud',
        sourceUrl: 'https://pbs.twimg.com/media/m2.jpg',
        path: 'twitter/m2.jpg',
        contentType: 'image/jpeg',
        accepted: true,
        historyOutcome: 'failed',
      },
    ])
    const paths: string[] = []
    const retryBatchMediaIds: Array<ReadonlyArray<string>> = []
    let useLegacy = false
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(bodyText(init))
        paths.push(parsed.path)
        if (parsed.path === 'relay:retryBatch') {
          retryBatchMediaIds.push(parsed.args.mediaIds)
          if (useLegacy) {
            return Response.json(
              {
                status: 'error',
                errorMessage: "Could not find public function for 'relay:retryBatch'",
              },
              { status: 560 },
            )
          }
          return Response.json({ status: 'success', value: ['m1'] })
        }
        if (parsed.path === 'relay:retry') {
          return Response.json({ status: 'success', value: parsed.args.mediaId === 'm2' })
        }
        return Response.json({ status: 'success', value: null })
      },
    })

    await remote.retry()
    expect(paths).toEqual(['relay:retryBatch'])
    expect(retryBatchMediaIds[0]).toEqual(['m1', 'm2'])
    const afterBatch = await remote.summary()
    expect(afterBatch.pending).toBe(1)
    expect(afterBatch.dead).toBe(1)

    useLegacy = true
    await remote.retry()
    expect(paths).toEqual(['relay:retryBatch', 'relay:retryBatch', 'relay:retry'])
    const afterFallback = await remote.summary()
    expect(afterFallback.pending).toBe(2)
    expect(afterFallback.dead).toBe(0)
  })

  it('caches relay:budget for 5s and invalidates on record, retry, control, and disconnect', async () => {
    vi.useFakeTimers()
    try {
      let budgetCalls = 0
      const store = memoryStore()
      const remote = makeRemoteUpload({
        getSettings: async () => settings,
        store,
        onHistoryNotice: () => {},
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(bodyText(init))
          if (parsed.path === 'relay:budget') {
            budgetCalls += 1
            return Response.json({
              status: 'success',
              value: { bytes: budgetCalls * 10, count: budgetCalls },
            })
          }
          if (parsed.path === 'relay:retryBatch')
            return Response.json({ status: 'success', value: ['m1'] })
          return Response.json({ status: 'success', value: { id: 'job-1', created: true } })
        },
      })

      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 10, count: 1 })
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 10, count: 1 })
      expect(budgetCalls).toBe(1)

      vi.advanceTimersByTime(5000)
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 20, count: 2 })
      expect(budgetCalls).toBe(2)

      await remote.record(settings, [item])
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 30, count: 3 })

      await remote.control(true, true, true)
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 40, count: 4 })

      await remote.disconnect()
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 50, count: 5 })

      await store.set([
        {
          mediaId: 'm1',
          deviceId: 'device',
          deploymentUrl: 'https://test.convex.cloud',
          sourceUrl: 'https://pbs.twimg.com/media/m1.jpg',
          path: 'twitter/m1.jpg',
          contentType: 'image/jpeg',
          accepted: true,
          historyOutcome: 'failed',
        },
      ])
      await remote.retry()
      expect(await remote.budget('2026-09-20')).toEqual({ bytes: 60, count: 6 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces concurrent probe() calls into relayWorker:probeBatch and falls back to probe', async () => {
    const requests: Array<{ path: string; args: Record<string, JsonValue> }> = []
    let legacy = false
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store: memoryStore(),
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(bodyText(init))
        requests.push({ path: parsed.path, args: parsed.args })
        if (parsed.path === 'relayWorker:probeBatch') {
          if (legacy) {
            return Response.json(
              {
                status: 'error',
                errorMessage: "Could not find public function for 'relayWorker:probeBatch'",
              },
              { status: 560 },
            )
          }
          return Response.json({ status: 'success', value: [111, null] })
        }
        return Response.json({
          status: 'success',
          value: parsed.args.sourceUrl === 'https://pbs.twimg.com/a.jpg' ? 222 : null,
        })
      },
    })

    const batchSizes = await Promise.all([
      remote.probe('https://pbs.twimg.com/a.jpg'),
      remote.probe('https://pbs.twimg.com/b.jpg'),
      remote.probe('https://pbs.twimg.com/a.jpg'),
    ])
    expect(batchSizes).toEqual([111, null, 111])
    expect(requests).toHaveLength(1)
    expect(requests[0]?.path).toBe('relayWorker:probeBatch')
    expect(requests[0]?.args.sourceUrls).toEqual([
      'https://pbs.twimg.com/a.jpg',
      'https://pbs.twimg.com/b.jpg',
    ])

    legacy = true
    const fallbackSizes = await Promise.all([
      remote.probe('https://pbs.twimg.com/a.jpg'),
      remote.probe('https://pbs.twimg.com/b.jpg'),
    ])
    expect(fallbackSizes).toEqual([222, null])
    expect(requests.filter((r) => r.path === 'relayWorker:probe')).toHaveLength(2)
  })

  it('sends top-level deviceId in relay:submitBatch and retries legacy per-item schema on validation error', async () => {
    const calls: Array<{ args: Record<string, JsonValue> }> = []
    let rejectTopLevel = true
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store: memoryStore(),
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(bodyText(init))
        calls.push({ args: parsed.args })
        if (rejectTopLevel) {
          rejectTopLevel = false
          return Response.json(
            {
              status: 'error',
              errorMessage: 'ArgumentValidationError: Object contains extra field `deviceId`',
            },
            { status: 560 },
          )
        }
        return Response.json({
          status: 'success',
          value: [
            { mediaId: 'm1', id: 'job-1', created: true },
            { mediaId: 'm2', id: 'job-2', created: true },
          ],
        })
      },
    })
    const item2 = {
      ...item,
      item: { ...item.item, id: 'm2', url: 'https://pbs.twimg.com/media/m2.jpg' },
      filename: 'twitter/m2.jpg',
    }
    const accepted = await remote.record(settings, [item, item2])
    expect(accepted).toEqual(['m1', 'm2'])
    expect(calls).toHaveLength(2)
    expect(calls[0]?.args.deviceId).toBe('device')
    expect(calls[1]?.args.deviceId).toBeUndefined()
  })
})
