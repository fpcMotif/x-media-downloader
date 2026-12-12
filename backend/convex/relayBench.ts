import { v } from 'convex/values'
import { makeFunctionReference } from 'convex/server'
import { internalAction, internalMutation, internalQuery } from './_generated/server'
import type { Id } from './_generated/dataModel'
import { BENCH_DEVICE } from './relayModel'

const DRIVE = 'https://www.googleapis.com/drive/v3/files'
const PAGE = 200
const LANES = 8
const ATTEMPTS = 5
const BACKOFF_MS = 500
const RATE_LIMITED = /ateLimitExceeded/

interface BenchFile {
  id: Id<'relay_jobs'>
  fileId?: string
}
type Outcome = 'trashed' | 'missing' | 'failed'

const pageRef = makeFunctionReference<'query', Record<string, never>, BenchFile[]>(
  'relayBench:page',
)
const forgetRef = makeFunctionReference<'mutation', { ids: Id<'relay_jobs'>[] }, null>(
  'relayBench:forget',
)

export const page = internalQuery({
  args: {},
  returns: v.array(v.object({ id: v.id('relay_jobs'), fileId: v.optional(v.string()) })),
  handler: async (ctx) => {
    const jobs = await ctx.db
      .query('relay_jobs')
      .withIndex('by_device_media', (q) => q.eq('deviceId', BENCH_DEVICE))
      .take(PAGE)
    return jobs
      .filter((job) => job.status === 'completed' || job.status === 'failed')
      .map((job) => ({ id: job._id, ...(job.fileId ? { fileId: job.fileId } : {}) }))
  },
})

export const forget = internalMutation({
  args: { ids: v.array(v.id('relay_jobs')) },
  returns: v.null(),
  handler: async (ctx, { ids }) => {
    for (const id of ids) {
      const job = await ctx.db.get(id)
      if (job?.deviceId === BENCH_DEVICE) await ctx.db.delete(id)
    }
    return null
  },
})

async function accessToken(): Promise<string> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.RELAY_DRIVE_CLIENT_ID ?? '',
      client_secret: process.env.RELAY_DRIVE_CLIENT_SECRET ?? '',
      refresh_token: process.env.RELAY_DRIVE_REFRESH_TOKEN ?? '',
    }),
  })
  const reply: unknown = await response.json()
  if (
    !response.ok ||
    !reply ||
    typeof reply !== 'object' ||
    !('access_token' in reply) ||
    typeof reply.access_token !== 'string'
  )
    throw new Error('Backend Drive authorization failed')
  return reply.access_token
}

async function trash(token: string, fileId: string): Promise<Outcome> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${DRIVE}/${encodeURIComponent(fileId)}?fields=id`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    })
    if (response.ok) {
      await response.body?.cancel()
      return 'trashed'
    }
    if (response.status === 404) {
      await response.body?.cancel()
      return 'missing'
    }
    const limited =
      response.status === 429 ||
      response.status === 503 ||
      (response.status === 403 && RATE_LIMITED.test(await response.text()))
    if (!limited || attempt >= ATTEMPTS) return 'failed'
    await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS * 2 ** attempt))
  }
}

export const clean = internalAction({
  args: {},
  returns: v.object({ trashed: v.number(), missing: v.number(), failed: v.number() }),
  handler: async (ctx) => {
    const counts = { trashed: 0, missing: 0, failed: 0 }
    const jobs = await ctx.runQuery(pageRef, {})
    if (jobs.length === 0) return counts
    const token = await accessToken()
    const settled: Id<'relay_jobs'>[] = []
    let cursor = 0
    const lane = async (): Promise<void> => {
      for (let index = cursor++; index < jobs.length; index = cursor++) {
        const job = jobs[index]!
        const outcome = job.fileId ? await trash(token, job.fileId) : 'missing'
        counts[outcome]++
        if (outcome !== 'failed') settled.push(job.id)
      }
    }
    await Promise.all(Array.from({ length: Math.min(LANES, jobs.length) }, lane))
    await ctx.runMutation(forgetRef, { ids: settled })
    return counts
  },
})
