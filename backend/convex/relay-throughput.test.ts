import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import schema from './schema'

const modules = import.meta.glob('./**/*.ts')
const submitBatch = makeFunctionReference<'mutation'>('relay:submitBatch')
const status = makeFunctionReference<'query'>('relay:status')
const control = makeFunctionReference<'mutation'>('relay:control')
const usage = makeFunctionReference<'query'>('relay:budget')
const probeBatch = makeFunctionReference<
  'action',
  { secret: string; sourceUrls: string[] },
  (number | null)[]
>('relayWorker:probeBatch')
const FORMER_PROBE_CONCURRENCY = 8
const secret = 'throughput-secret'
const JOBS = 200
const HTTP_LATENCY_MS = 100
const STEP_MS = 10
const MAX_STEPS = 100_000
const SETTLE_TICKS = 4
const realSetTimeout = globalThis.setTimeout
const settle = async (): Promise<void> => {
  for (let tick = 0; tick < SETTLE_TICKS; tick++)
    await new Promise((resolve) => realSetTimeout(resolve, 0))
}
const SERIAL_REQUESTS_PER_JOB = 7

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('SYNC_SHARED_SECRET', secret)
  vi.stubEnv('RELAY_ENABLED', 'true')
  vi.stubEnv('RELAY_DRIVE_CLIENT_ID', 'client')
  vi.stubEnv('RELAY_DRIVE_CLIENT_SECRET', 'secret')
  vi.stubEnv('RELAY_DRIVE_REFRESH_TOKEN', 'refresh')
  vi.stubEnv('RELAY_DRIVE_FOLDER_ID', 'folder')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const latency = () => new Promise((resolve) => setTimeout(resolve, HTTP_LATENCY_MS))

it('relays a 200-item sweep completely, once each, far faster than one serial lease', async () => {
  const t = convexTest(schema, modules)
  const uploaded = new Map<string, number>()
  const sessions = new Map<string, number>()
  let requests = 0
  let probes = 0
  let allocated = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    await latency()
    if (init.method === 'HEAD') {
      probes++
      return new Response(null, { headers: { 'Content-Length': '4' } })
    }
    requests++
    if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'access' })
    if (url.includes('generateIds')) {
      const count = Number(new URL(url).searchParams.get('count'))
      return Response.json({ ids: Array.from({ length: count }, () => `file-${allocated++}`) })
    }
    if (url.includes('pbs.twimg.com'))
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: { 'Content-Length': '4', ETag: '"v1"' },
      })
    if (url.includes('/upload/drive/v3/files') && init.method === 'POST') {
      const body: { id: string } = JSON.parse(String(init.body))
      sessions.set(body.id, (sessions.get(body.id) ?? 0) + 1)
      return new Response(null, {
        headers: {
          Location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${body.id}`,
        },
      })
    }
    if (init.method === 'PUT' && init.body instanceof Uint8Array) {
      const id = new URL(url).searchParams.get('upload_id') ?? ''
      uploaded.set(id, (uploaded.get(id) ?? 0) + 1)
      return Response.json({ id, size: String(init.body.byteLength) })
    }
    const inspected = /\/drive\/v3\/files\/([^?]+)/.exec(url)?.[1] ?? ''
    return uploaded.has(inspected)
      ? Response.json({ id: inspected, size: '4', trashed: false })
      : new Response(null, { status: 404 })
  })
  await t.mutation(control, { secret, enabled: true, accepting: true, connected: true })
  const sourceUrls = Array.from(
    { length: JOBS },
    (_, index) => `https://pbs.twimg.com/media/img-${index}.jpg`,
  )
  const startedAt = Date.now()
  let sizes: (number | null)[] = []
  const probing = t.action(probeBatch, { secret, sourceUrls }).then((probed) => {
    sizes = probed
  })
  for (let step = 0; step < MAX_STEPS && sizes.length === 0; step++) {
    await vi.advanceTimersByTimeAsync(STEP_MS)
    await settle()
  }
  await probing
  const probeMs = Date.now() - startedAt
  const items = sourceUrls.map((sourceUrl, index) => ({
    deviceId: 'device',
    mediaId: `media-${index}`,
    sourceUrl,
    path: `twitter/img-${index}.jpg`,
    contentType: 'image/jpeg',
    budgetDay: '2026-12-11',
    estimatedBytes: sizes[index] ?? 0,
  }))
  await t.mutation(submitBatch, { secret, items })
  const mediaIds = items.map((item) => item.mediaId)
  const completed = async (): Promise<number> => {
    const pages = await Promise.all([
      t.query(status, { secret, deviceId: 'device', mediaIds: mediaIds.slice(0, 100) }),
      t.query(status, { secret, deviceId: 'device', mediaIds: mediaIds.slice(100) }),
    ])
    return pages.flat().filter((job: { status: string }) => job.status === 'completed').length
  }
  let done = 0
  for (let step = 0; step < MAX_STEPS && done < JOBS; step++) {
    await vi.advanceTimersByTimeAsync(STEP_MS)
    await settle()
    if (uploaded.size === JOBS) done = await completed()
  }
  const elapsedMs = Date.now() - startedAt
  const serialMs =
    JOBS * SERIAL_REQUESTS_PER_JOB * HTTP_LATENCY_MS +
    Math.ceil(JOBS / FORMER_PROBE_CONCURRENCY) * HTTP_LATENCY_MS
  const budget = await t.query(usage, { secret, deviceId: 'device', day: '2026-12-11' })
  console.info(
    `relay throughput: jobs=${JOBS} done=${done} virtualMs=${elapsedMs} probeMs=${probeMs} requests=${requests} requestsPerJob=${(requests / JOBS).toFixed(2)} speedupVsSerial=${(serialMs / elapsedMs).toFixed(1)}`,
  )
  expect(probes).toBe(JOBS)
  expect(budget).toEqual({ bytes: JOBS * 4, count: JOBS })
  expect(done).toBe(JOBS)
  expect([...uploaded.values()].every((count) => count === 1)).toBe(true)
  expect([...sessions.values()].every((count) => count === 1)).toBe(true)
  expect(uploaded.size).toBe(JOBS)
  expect(requests).toBeLessThanOrEqual(JOBS * 3 + 40)
  expect(elapsedMs * 100).toBeLessThanOrEqual(serialMs)
})
