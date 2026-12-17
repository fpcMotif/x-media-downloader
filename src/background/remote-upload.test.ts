import { setTimeout as delay } from 'node:timers/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Option, Schema } from 'effect'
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

const SubmitCall = Schema.Struct({
  path: Schema.String,
  args: Schema.Struct({
    secret: Schema.String,
    mediaId: Schema.optionalKey(Schema.String),
    items: Schema.optionalKey(Schema.Array(Schema.Struct({ mediaId: Schema.String }))),
  }),
})

describe('submit target', () => {
  it('sends an old-server receipt and new items each to their own server and secret', async () => {
    const store = memoryStore()
    await store.set([
      {
        mediaId: 'old',
        deviceId: 'device',
        deploymentUrl: 'https://old.convex.cloud',
        syncSecret: 'old-secret',
        sourceUrl: 'https://pbs.twimg.com/media/old.jpg',
        path: 'twitter/old.jpg',
        contentType: 'image/jpeg',
        accepted: false,
      },
    ])
    const sent: { origin: string; path: string; secret: string; ids: string[] }[] = []
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (url, init) => {
        const call = Schema.decodeUnknownSync(SubmitCall)(JSON.parse(bodyText(init)))
        const ids = call.args.items?.map((entry) => entry.mediaId) ?? [call.args.mediaId ?? '']
        sent.push({
          origin: new URL(urlString(url)).origin,
          path: call.path,
          secret: call.args.secret,
          ids,
        })
        const value =
          call.path === 'relay:submitBatch'
            ? ids.map((mediaId) => ({ mediaId, id: `job-${mediaId}`, created: true }))
            : { id: 'job-old', created: true }
        return Response.json({ status: 'success', value })
      },
    })
    const candidate = (id: string) => ({
      item: { ...item.item, id, url: `https://pbs.twimg.com/media/${id}.jpg` },
      filename: `twitter/${id}.jpg`,
      estimatedBytes: 4,
    })
    await remote.record(settings, [candidate('old'), candidate('n1'), candidate('n2')])
    const byOrigin = (origin: string) => sent.filter((entry) => entry.origin === origin)
    expect(byOrigin('https://old.convex.cloud').map((entry) => [entry.secret, entry.ids])).toEqual([
      ['old-secret', ['old']],
    ])
    expect(byOrigin('https://test.convex.cloud').map((entry) => [entry.secret, entry.ids])).toEqual(
      [['test-secret', ['n1', 'n2']]],
    )
    expect(sent).toHaveLength(2)
  })
})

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
      fetchImpl: (async (_url, init) =>
        Response.json({
          status: 'success',
          value: bodyText(init).includes('relay:status')
            ? [{ mediaId: 'm1', status: completed ? 'completed' : 'failed', at: 100 }]
            : { id: 'server-job', created: true },
        })) satisfies typeof fetch,
    }
    await makeRemoteUpload(deps).record(settings, [item])
    await makeRemoteUpload(deps).reconcile()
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

  it('chunks submitBatch requests to 200 items when recording 205 candidates', async () => {
    const SubmitBatchCall = Schema.Struct({
      path: Schema.String,
      args: Schema.Struct({
        items: Schema.Array(Schema.Struct({ mediaId: Schema.String })),
      }),
    })
    const batchSizes: number[] = []
    const store = memoryStore()
    const candidates = Array.from({ length: 205 }, (_, index) => ({
      ...item,
      item: {
        ...item.item,
        id: `m${index}`,
        url: `https://pbs.twimg.com/media/m${index}.jpg`,
      },
      filename: `twitter/m${index}.jpg`,
    }))
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const parsed = Schema.decodeUnknownSync(SubmitBatchCall)(JSON.parse(bodyText(init)))
        batchSizes.push(parsed.args.items.length)
        if (parsed.args.items.length > 200) {
          return Response.json({ status: 'error', errorMessage: 'Batch exceeds 200 items limit' })
        }
        return Response.json({
          status: 'success',
          value: parsed.args.items.map((entry) => ({
            mediaId: entry.mediaId,
            id: `job-${entry.mediaId}`,
            created: true,
          })),
        })
      },
    })
    const accepted = await remote.record(settings, candidates)
    expect(batchSizes).toEqual([200, 5])
    expect(accepted).toHaveLength(205)
    expect(accepted).toEqual(candidates.map((candidate) => candidate.item.id))
    expect((await remote.summary()).pending).toBe(205)
  })

  it('recovers 200 uncertain submissions in one round trip when all are new', async () => {
    const store = memoryStore()
    const rows = Array.from({ length: 200 }, (_, index) => ({
      mediaId: `m${index}`,
      deviceId: 'device',
      deploymentUrl: settings.convexUrl,
      sourceUrl: media.url,
      path: 'twitter/image.jpg',
      contentType: 'image/jpeg',
      estimatedBytes: 4,
      accepted: false,
    }))
    await store.set(rows)
    const calls: string[] = []
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const body = bodyText(init)
        calls.push(body)
        await delay(5)
        if (body.includes('relay:submitBatch'))
          return Response.json({
            status: 'success',
            value: rows.map(({ mediaId }) => ({ mediaId, id: mediaId, created: true })),
          })
        return Response.json({ status: 'success', value: { id: 'job', created: true } })
      },
    })
    await remote.retry()
    expect(calls).toHaveLength(1)
    expect(await store.get()).toEqual(rows.map((row) => Object.assign({}, row, { accepted: true })))
  })

  it('retries existing failures in bounded batches on their original deployment', async () => {
    const store = memoryStore()
    const rows = Array.from({ length: 202 }, (_, index) => ({
      mediaId: `m${index}`,
      deviceId: 'device',
      deploymentUrl: 'https://old.convex.cloud',
      syncSecret: 'old-secret',
      sourceUrl: media.url,
      path: 'twitter/image.jpg',
      contentType: 'image/jpeg',
      accepted: true,
      historyOutcome: 'failed',
    }))
    await store.set(rows)
    const sizes: number[] = []
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (url, init) => {
        const body = bodyText(init)
        expect(urlString(url)).toMatch(/^https:\/\/old\.convex\.cloud\//)
        expect(body).toContain('old-secret')
        expect(body).toContain('relay:retryBatch')
        const { args } = Schema.decodeUnknownSync(StatusCall)(JSON.parse(body))
        sizes.push(args.mediaIds.length)
        return Response.json({ status: 'success', value: args.mediaIds.length })
      },
    })
    await remote.retry()
    expect(sizes).toEqual([200, 2])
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

  it('reconcile writes the store once for all batches', async () => {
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
    expect(sets).toBe(1)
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
})

describe('batched remote size probe', () => {
  const urls = Array.from(
    { length: 250 },
    (_, index) => `https://pbs.twimg.com/media/p${index}.jpg`,
  )
  const ProbeCall = Schema.Struct({
    path: Schema.String,
    args: Schema.Struct({
      sourceUrls: Schema.optionalKey(Schema.Array(Schema.String)),
      sourceUrl: Schema.optionalKey(Schema.String),
    }),
  })
  const makeProbeRemote = (batchSupported: boolean) => {
    const paths: string[] = []
    const remote = makeRemoteUpload({
      getSettings: async () => settings,
      store: memoryStore(),
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const call = Schema.decodeUnknownSync(ProbeCall)(JSON.parse(bodyText(init)))
        paths.push(call.path)
        if (call.path === 'relayWorker:probe') return Response.json({ status: 'success', value: 9 })
        if (!batchSupported)
          return Response.json({
            status: 'error',
            errorMessage: "Could not find public function for 'relayProbe:batch'",
          })
        return Response.json({
          status: 'success',
          value: (call.args.sourceUrls ?? []).map((url) => (url.endsWith('p3.jpg') ? null : 5)),
        })
      },
    })
    return { paths, remote }
  }

  it('sizes 250 sources in two action calls, preserving order and unknown sizes', async () => {
    const { paths, remote } = makeProbeRemote(true)
    const sizes = await remote.probeMany(urls)
    expect(sizes).toHaveLength(250)
    expect(sizes[3]).toEqual(Option.none())
    expect(sizes.filter((size) => Option.contains(size, 5))).toHaveLength(249)
    expect(paths).toEqual(['relayProbe:batch', 'relayProbe:batch'])
  })

  it('falls back to per-source probes on a deployment without the batch action', async () => {
    const { paths, remote } = makeProbeRemote(false)
    expect(await remote.probeMany(urls.slice(0, 3))).toEqual(
      [9, 9, 9].map((size) => Option.some(size)),
    )
    expect(paths.filter((path) => path === 'relayWorker:probe')).toHaveLength(3)
  })
})
