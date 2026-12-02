import { describe, it, expect, vi } from 'vitest'
import { Schema } from 'effect'
import { makeAdmissionGate, PROBE_CONCURRENCY } from './admission-gate'
import { makeRemoteUpload } from './remote-upload'
import { Settings, type MediaItem, type JsonValue } from '@/packages/schema'
import type { SavedIndex } from '@/packages/sync/saved-index'
import type { SizeProbePort } from '@/packages/download/size-probe'
import type { DurableStore } from '@/packages/kernel/durable-store'

const ProbeBatchCall = Schema.Struct({
  path: Schema.String,
  args: Schema.Struct({ sourceUrls: Schema.Array(Schema.String) }),
})

const baseSettings = (over: Partial<typeof Settings.Type>): typeof Settings.Type => ({
  ...Schema.decodeUnknownSync(Settings)({}),
  saveToDisk: true,
  ...over,
})

const item = (over: Partial<MediaItem> & Pick<MediaItem, 'id' | 'postId'>): MediaItem => ({
  platform: 'x',
  author: 'h',
  type: 'photo',
  url: `https://cdn/${over.id}`,
  ext: 'jpg',
  index: 0,
  ...over,
})

const savedIndexReturning = (subset: string[]): SavedIndex => ({
  seed: () => {},
  markSaved: () => {},
  known: () => subset,
  refresh: async () => [],
  resolve: async () => subset,
})

const queryConvexMedia = async () => []

describe('makeAdmissionGate', () => {
  it('runs experimental size admission on the server and preserves the size rejection', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 1) }
    const remoteSizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 2 * 1024 * 1024) }
    const gate = makeAdmissionGate({
      getSettings: async () =>
        baseSettings({ convexDriveEnabled: true, saveToDisk: false, maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      remoteSizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    const media = item({ id: 'remote', postId: 'post' })
    expect((await gate.admit([media])).skipped).toEqual([{ item: media, reason: 'too-big' }])
    expect(sizeProbe.probe).not.toHaveBeenCalled()
    expect(remoteSizeProbe.probe).toHaveBeenCalledWith(media.url)
  })

  it('probes remote bytes with default size settings', async () => {
    const remoteSizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 4) }
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 1) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ convexDriveEnabled: true, saveToDisk: false }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      remoteSizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    const media = item({ id: 'remote', postId: 'post' })
    expect((await gate.admit([media])).sizeById.get(media.id)).toBe(4)
    expect(remoteSizeProbe.probe).toHaveBeenCalledWith(media.url)
    expect(sizeProbe.probe).not.toHaveBeenCalled()
  })

  it('refuses an unknown remote size before submission', async () => {
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ convexDriveEnabled: true, saveToDisk: false }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe: { probe: async () => 1 },
      remoteSizeProbe: { probe: async () => null },
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    await expect(gate.admit([item({ id: 'remote', postId: 'post' })])).rejects.toThrow(/size/)
  })

  it('does not re-admit server-owned media into a local save after switching settings', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 1) }
    const gate = makeAdmissionGate({
      getSettings: async () =>
        baseSettings({ convexDriveEnabled: false, saveToDisk: true, maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      remoteOwns: async () => true,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    const media = item({ id: 'remote', postId: 'post' })
    expect((await gate.admit([media])).skipped).toEqual([{ item: media, reason: 'duplicate' }])
    expect(sizeProbe.probe).not.toHaveBeenCalled()
  })
  it('runs cheap filters before any probe — type-filtered item never reaches the probe', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ skipTypes: ['video'], maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const it1 = item({ id: 'a', postId: 'T1', type: 'video' })
    const res = await gate.admit([it1])

    expect(res.admitted).toEqual([])
    expect(res.skipped).toEqual([{ item: it1, reason: 'filtered-type' }])
    expect(sizeProbe.probe).not.toHaveBeenCalled()
  })

  it('does not probe when neither size cap nor byte budget is active (count budget on)', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ maxFileSizeMB: 0, dailyMaxMB: 0, dailyMaxCount: 5 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const it1 = item({ id: 'a', postId: 'T1' })
    const it2 = item({ id: 'b', postId: 'T2' })
    const res = await gate.admit([it1, it2])

    expect(res.admitted).toEqual([it1, it2])
    expect(sizeProbe.probe).not.toHaveBeenCalled()
  })

  it('drops a duplicate item via the saved-media set', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ preventDuplicateDownloads: true }),
      savedMediaIndex: savedIndexReturning(['a']),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const a = item({ id: 'a', postId: 'T1', index: 0 })
    const b = item({ id: 'b', postId: 'T1', index: 1 })
    const c = item({ id: 'c', postId: 'T2' })
    const res = await gate.admit([a, b, c])

    expect(res.admitted).toEqual([b, c])
    expect(res.skipped).toEqual([{ item: a, reason: 'duplicate' }])
  })

  it('grabbing one item from a post does not block a different item from the same post', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ preventDuplicateDownloads: true }),
      savedMediaIndex: savedIndexReturning(['a']),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const a = item({ id: 'a', postId: 'shared-post', index: 0 })
    const b = item({ id: 'b', postId: 'shared-post', index: 1 })
    const res = await gate.admit([a, b])

    expect(res.admitted).toEqual([b])
    expect(res.skipped).toEqual([{ item: a, reason: 'duplicate' }])
  })

  it('a genuine re-request of the exact same item id is still blocked', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ preventDuplicateDownloads: true }),
      savedMediaIndex: savedIndexReturning(['a']),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const again = item({ id: 'a', postId: 'shared-post', index: 0 })
    const res = await gate.admit([again])

    expect(res.admitted).toEqual([])
    expect(res.skipped).toEqual([{ item: again, reason: 'duplicate' }])
  })

  it('size cap skips an over-cap file and fails open on an unknown size', async () => {
    const sizeProbe = {
      probe: vi.fn<SizeProbePort['probe']>(async (url: string) =>
        url.endsWith('big') ? 5 * 1024 * 1024 : null,
      ),
    }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const over = item({ id: 'big', postId: 'T1' })
    const unknown = item({ id: 'unk', postId: 'T2' })
    const res = await gate.admit([over, unknown])

    expect(res.admitted).toEqual([unknown])
    expect(res.skipped).toEqual([{ item: over, reason: 'too-big' }])
    expect(res.sizeById.get('unk')).toBeNull()
  })

  it('returns the admitted HEAD size for terminal-at-hand-off budget accounting', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 1234) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ dailyMaxMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    const admitted = item({ id: 'sized', postId: 'T1' })

    const res = await gate.admit([admitted])

    expect(res.sizeById.get('sized')).toBe(1234)
  })

  it('locks the daily budget once the projection would exceed dailyMaxCount', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 0) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ dailyMaxCount: 3 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 2 }),
    })

    const a = item({ id: 'a', postId: 'T1' })
    const b = item({ id: 'b', postId: 'T2' })
    const c = item({ id: 'c', postId: 'T3' })
    const res = await gate.admit([a, b, c])

    expect(res.admitted).toEqual([a])
    expect(res.skipped).toEqual([
      { item: b, reason: 'daily-budget' },
      { item: c, reason: 'daily-budget' },
    ])
  })

  it('degrades gracefully when the backstop is unavailable — resolve returns only the local subset, never throws', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 10) }
    // Convex unreachable: resolve yields only the locally-known saved subset.
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ preventDuplicateDownloads: true }),
      savedMediaIndex: savedIndexReturning(['a']),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const local = item({ id: 'a', postId: 'T_local' })
    const other = item({ id: 'b', postId: 'T_other' })
    const res = await gate.admit([local, other])

    expect(res.admitted).toEqual([other])
    expect(res.skipped).toEqual([{ item: local, reason: 'duplicate' }])
  })

  it('HEAD-probes run in parallel, not one serial await per item (~250ms RTT each)', async () => {
    let active = 0
    const resolvers: Array<() => void> = []
    const sizeProbe: SizeProbePort = {
      probe: () => {
        active += 1
        return new Promise((resolve) => {
          resolvers.push(() => {
            active -= 1
            resolve(10)
          })
        })
      },
    }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const items = ['a', 'b', 'c', 'd'].map((id, i) => item({ id, postId: `T${i}` }))
    const admitP = gate.admit(items)
    // Flush microtasks until the probes have had every chance to start. A serial
    // implementation holds at 1 in-flight probe here; the parallel one opens all 4.
    // oxlint-disable-next-line no-await-in-loop -- deliberate sequential microtask flushes
    for (let i = 0; i < 20 && resolvers.length < items.length; i++) await Promise.resolve()
    expect(resolvers.length).toBe(items.length)
    expect(active).toBe(items.length)
    for (const release of resolvers) release()
    const res = await admitP
    expect(res.admitted).toEqual(items)
  })

  it('probe parallelism is bounded — at most PROBE_CONCURRENCY in flight', async () => {
    const resolvers: Array<() => void> = []
    const sizeProbe: SizeProbePort = {
      probe: () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve(10))
        }),
    }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ maxFileSizeMB: 1 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })

    const items = Array.from({ length: PROBE_CONCURRENCY + 2 }, (_, i) =>
      item({ id: `i${i}`, postId: `T${i}` }),
    )
    const admitP = gate.admit(items)
    // oxlint-disable no-await-in-loop -- deliberate sequential microtask flushes
    for (let i = 0; i < 20 && resolvers.length < PROBE_CONCURRENCY; i++) await Promise.resolve()
    // The pool opens exactly the cap, never more, while none have resolved.
    expect(resolvers.length).toBe(PROBE_CONCURRENCY)
    resolvers.shift()!()
    for (let i = 0; i < 20 && resolvers.length < PROBE_CONCURRENCY; i++) await Promise.resolve()
    // Releasing one slot admits exactly the next probe.
    expect(resolvers.length).toBe(PROBE_CONCURRENCY)
    while (resolvers.length > 0) {
      resolvers.shift()!()
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
    // oxlint-enable no-await-in-loop
    const res = await admitP
    expect(res.admitted).toEqual(items)
  })

  it('result shape: admitted is MediaItem[] and skipped preserves input order', async () => {
    const sizeProbe = { probe: vi.fn<SizeProbePort['probe']>(async () => 0) }
    const gate = makeAdmissionGate({
      getSettings: async () => baseSettings({ skipTypes: ['gif'], dailyMaxCount: 2 }),
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe,
      readTodayBudget: async () => ({ bytes: 0, count: 1 }),
    })

    const ok = item({ id: 'a', postId: 'T1' })
    const filtered = item({ id: 'b', postId: 'T2', type: 'gif' })
    const overBudget = item({ id: 'c', postId: 'T3' })
    const res = await gate.admit([ok, filtered, overBudget])

    expect(res.admitted).toEqual([ok])
    expect(res.skipped).toEqual([
      { item: filtered, reason: 'filtered-type' },
      { item: overBudget, reason: 'daily-budget' },
    ])
  })

  it('starts all remote probes concurrently so makeRemoteUpload coalesces >8 items into one probeBatch call', async () => {
    const requests: Array<{ path: string; urls: ReadonlyArray<string> }> = []
    let stored: JsonValue = null
    const store: DurableStore = {
      get: async () => stored,
      set: async (next) => {
        stored = next
      },
    }
    const remoteSettings = baseSettings({
      cloudUploadEnabled: true,
      convexDriveEnabled: true,
      convexDriveConnected: true,
      saveToDisk: false,
      convexUrl: 'https://test.convex.cloud',
      convexSyncSecret: 'test-secret',
      cloudDeviceId: 'device',
    })
    const remote = makeRemoteUpload({
      getSettings: async () => remoteSettings,
      store,
      onHistoryNotice: () => {},
      fetchImpl: async (_url, init) => {
        const parsed = Schema.decodeUnknownSync(ProbeBatchCall)(
          JSON.parse(Schema.decodeUnknownSync(Schema.String)(init?.body)),
        )
        requests.push({ path: parsed.path, urls: parsed.args.sourceUrls })
        return Response.json({
          status: 'success',
          value: parsed.args.sourceUrls.map((_u, idx) => 100 + idx),
        })
      },
    })
    const gate = makeAdmissionGate({
      getSettings: async () => remoteSettings,
      savedMediaIndex: savedIndexReturning([]),
      queryConvexMedia,
      sizeProbe: { probe: async () => 1 },
      remoteSizeProbe: { probe: remote.probe },
      readTodayBudget: async () => ({ bytes: 0, count: 0 }),
    })
    const count = PROBE_CONCURRENCY + 4
    const items = Array.from({ length: count }, (_, i) => item({ id: `r${i}`, postId: `P${i}` }))
    const res = await gate.admit(items)
    expect(res.admitted).toHaveLength(count)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.path).toBe('relayWorker:probeBatch')
    expect(requests[0]?.urls).toHaveLength(count)
  })
})
