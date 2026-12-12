import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import schema from './schema'
import { BENCH_DEVICE } from './relayModel'

const modules = import.meta.glob('./**/*.ts')
const submitBatch = makeFunctionReference<'mutation'>('relay:submitBatch')
const control = makeFunctionReference<'mutation'>('relay:control')
const clean = makeFunctionReference<
  'action',
  Record<string, never>,
  { trashed: number; missing: number; failed: number }
>('relayBench:clean')
const secret = 'relay-bench-secret'
const base = {
  sourceUrl: 'https://pbs.twimg.com/media/image.jpg',
  path: 'relay-bench/image.jpg',
  contentType: 'image/jpeg',
  budgetDay: '2026-09-20',
  estimatedBytes: 4,
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('SYNC_SHARED_SECRET', secret)
  vi.stubEnv('RELAY_ENABLED', 'true')
  vi.stubEnv('RELAY_DRIVE_CLIENT_ID', 'test-client')
  vi.stubEnv('RELAY_DRIVE_CLIENT_SECRET', 'test-secret')
  vi.stubEnv('RELAY_DRIVE_REFRESH_TOKEN', 'test-refresh')
  vi.stubEnv('RELAY_DRIVE_FOLDER_ID', 'test-folder')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('trashes only benchmark files, keeps real jobs, and keeps rows whose trash call failed', async () => {
  const t = convexTest(schema, modules)
  await t.mutation(control, { secret, enabled: true, accepting: true, connected: true })
  await t.mutation(submitBatch, {
    secret,
    items: [
      { ...base, deviceId: BENCH_DEVICE, mediaId: 'done' },
      { ...base, deviceId: BENCH_DEVICE, mediaId: 'gone' },
      { ...base, deviceId: BENCH_DEVICE, mediaId: 'stuck' },
      { ...base, deviceId: BENCH_DEVICE, mediaId: 'running' },
      { ...base, deviceId: 'real-device', mediaId: 'keep' },
    ],
  })
  const files: Record<string, string> = {
    done: 'file-done',
    gone: 'file-gone',
    stuck: 'file-stuck',
    running: 'file-running',
    keep: 'file-keep',
  }
  await t.run(async (ctx) => {
    for (const job of await ctx.db.query('relay_jobs').collect())
      await ctx.db.patch(job._id, {
        fileId: files[job.mediaId],
        status: job.mediaId === 'running' ? 'uploading' : 'completed',
      })
  })
  const patched: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'access' })
    if (init.method !== 'PATCH' || init.body !== JSON.stringify({ trashed: true }))
      throw new Error('Unexpected HTTP request')
    const fileId = new URL(url).pathname.split('/').pop() ?? ''
    patched.push(fileId)
    if (fileId === 'file-gone') return new Response(null, { status: 404 })
    if (fileId === 'file-stuck') return new Response(null, { status: 500 })
    return Response.json({ id: fileId })
  })

  expect(await t.action(clean, {})).toEqual({ trashed: 1, missing: 1, failed: 1 })
  expect(patched.toSorted()).toEqual(['file-done', 'file-gone', 'file-stuck'])
  const left = await t.run(async (ctx) => await ctx.db.query('relay_jobs').collect())
  expect(left.map((job) => job.mediaId).toSorted()).toEqual(['keep', 'running', 'stuck'])
})

it('does nothing and requests no token when there are no benchmark jobs', async () => {
  const t = convexTest(schema, modules)
  const fetched = vi.fn()
  vi.stubGlobal('fetch', fetched)
  expect(await t.action(clean, {})).toEqual({ trashed: 0, missing: 0, failed: 0 })
  expect(fetched).not.toHaveBeenCalled()
})
