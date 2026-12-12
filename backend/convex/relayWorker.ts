'use node'

import { v, type Infer } from 'convex/values'
import { makeFunctionReference } from 'convex/server'
import { action, internalAction } from './_generated/server'
import { assertSecret } from './auth'
import { setupReason } from './relayModel'
import type { Doc, Id } from './_generated/dataModel'
import { CHUNK_BYTES, WORKER_SLOTS, relayProgress } from './relayModel'
import {
  fetchSource,
  validateSourceUrl,
  X_MEDIA_HOSTS,
  META_MEDIA_HOSTS,
  UnsafeSourceUrlError,
  SourceRedirectLimitError,
} from '../../src/packages/kernel/source-policy'

const progressValidator = v.object(relayProgress)
type Progress = Infer<typeof progressValidator>
interface Lease {
  id: Id<'relay_jobs'>
  fence: number
}
interface Checkpoint extends Lease {
  progress: Progress
  release: boolean
  completed: boolean
  error?: string
  permanent?: boolean
}
const claimBatch = makeFunctionReference<
  'mutation',
  { id?: Id<'relay_jobs'>; limit: number },
  { jobs: Doc<'relay_jobs'>[]; backlog: boolean }
>('relay:claimBatch')
const authorizedBatch = makeFunctionReference<'query', { leases: Lease[] }, boolean[]>(
  'relay:authorizedBatch',
)
const checkpointBatch = makeFunctionReference<'mutation', { entries: Checkpoint[] }, boolean[]>(
  'relay:checkpointBatch',
)
const kick = makeFunctionReference<'mutation', Record<string, never>, null>('relay:kick')
const admissionAllowed = makeFunctionReference<'query', Record<string, never>, boolean>(
  'relay:admissionAllowed',
)
const hosts = [...X_MEDIA_HOSTS, ...META_MEDIA_HOSTS]
const DRIVE = 'https://www.googleapis.com/drive/v3/files'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/
const CONFIRMED = /^bytes=0-(\d+)$/
const STRONG_ETAG = /^"[^"\r\n]*"$/
const HTTP_DATE = /^[A-Za-z]{3},\s\d{2}\s[A-Za-z]{3}\s\d{4}\s\d{2}:\d{2}:\d{2}\sGMT$/
const RATE_LIMITED = /ateLimitExceeded/
const MAX_IN_ACTION_MS = 90_000
const BUFFER_BUDGET_BYTES = 96 * 1024 * 1024
const REFILL_SLOTS = WORKER_SLOTS / 4
const ID_OVERASK = 4
const ID_BATCH_MAX = 128
const THROTTLE_RETRIES = 4
const THROTTLE_BASE_MS = 500
const THROTTLE_MAX_MS = 30_000
const THROTTLE_JITTER_MS = 250
const MAX_PROBE_URLS = 200
const PROBE_LANES = 100
const PROBE_ATTEMPTS = 2
const isValidValidator = (val: string): boolean => STRONG_ETAG.test(val) || HTTP_DATE.test(val)

class RelayStopped extends Error {}
class AdmissionClosed extends Error {}

class RelayFailure extends Error {
  constructor(
    message: string,
    readonly permanent = false,
  ) {
    super(message)
  }
}

function sessionUrl(raw: string): string {
  const url = new URL(raw)
  if (
    url.origin !== 'https://www.googleapis.com' ||
    !url.pathname.startsWith('/upload/drive/v3/files') ||
    url.username ||
    url.password
  )
    throw new RelayFailure('Invalid Drive session', true)
  return url.toString()
}
interface ProviderReply {
  access_token?: string
  ids?: string[]
  id?: string
  size?: string
  trashed?: boolean
  files?: { id: string }[]
}
async function jsonObject(response: Response): Promise<ProviderReply> {
  const value: unknown = await response.json()
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new RelayFailure('Invalid provider response')
  const reply: ProviderReply = {}
  if ('access_token' in value && typeof value.access_token === 'string')
    reply.access_token = value.access_token
  if ('id' in value && typeof value.id === 'string') reply.id = value.id
  if ('size' in value && typeof value.size === 'string') reply.size = value.size
  if ('trashed' in value && typeof value.trashed === 'boolean') reply.trashed = value.trashed
  if ('ids' in value && Array.isArray(value.ids) && value.ids.every((id) => typeof id === 'string'))
    reply.ids = value.ids
  if ('files' in value && Array.isArray(value.files)) {
    reply.files = []
    for (const entry of value.files) {
      const file: unknown = entry
      if (!file || typeof file !== 'object' || !('id' in file) || typeof file.id !== 'string')
        throw new RelayFailure('Invalid provider file response')
      reply.files.push({ id: file.id })
    }
  }
  return reply
}
function requiredString(value: string | undefined): string {
  if (typeof value !== 'string' || !value) throw new RelayFailure('Invalid provider response')
  return value
}
function confirmed(response: Response, ceiling: number): number {
  const header = response.headers.get('range')
  const match = header === null ? null : CONFIRMED.exec(header)
  if (header !== null && !match) throw new RelayFailure('Invalid Drive confirmed range', true)
  const offset = match ? Number(match[1]) + 1 : 0
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > ceiling)
    throw new RelayFailure('Invalid Drive confirmed offset', true)
  return offset
}
async function readChunk(response: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw new RelayFailure('Source has no readable body', true)
  const reader = response.body.getReader()
  const bytes = new Uint8Array(max)
  let used = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return bytes.subarray(0, used)
      if (used + part.value.byteLength > max)
        throw new RelayFailure('Source exceeded byte limit or ignored Range', true)
      bytes.set(part.value, used)
      used += part.value.byteLength
    }
  } finally {
    await reader.cancel()
  }
}
async function isThrottled(response: Response): Promise<boolean> {
  if (response.status === 429 || response.status === 503) return true
  if (response.status !== 403) return false
  return RATE_LIMITED.test(await response.clone().text())
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function coalesce<In, Out>(
  flush: (inputs: In[]) => Promise<Out[]>,
): (input: In) => Promise<Out> {
  interface Waiter {
    input: In
    resolve: (output: Out) => void
    reject: (error: Error) => void
  }
  let pending: Waiter[] = []
  let running = false
  const drain = async (): Promise<void> => {
    running = true
    await Promise.resolve()
    while (pending.length > 0) {
      const batch = pending
      pending = []
      try {
        const outputs = await flush(batch.map((waiter) => waiter.input))
        if (outputs.length !== batch.length) throw new Error('Coalesced reply length mismatch')
        batch.forEach((waiter, index) => waiter.resolve(outputs[index]!))
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error))
        for (const waiter of batch) waiter.reject(failure)
      }
    }
    running = false
  }
  return (input) =>
    new Promise((resolve, reject) => {
      pending.push({ input, resolve, reject })
      if (!running) void drain()
    })
}

function byteBudget(total: number) {
  let free = total
  const waiters: { bytes: number; resolve: () => void }[] = []
  return {
    acquire: async (bytes: number): Promise<void> => {
      if (waiters.length === 0 && free >= bytes) {
        free -= bytes
        return
      }
      await new Promise<void>((resolve) => waiters.push({ bytes, resolve }))
    },
    release: (bytes: number): void => {
      free += bytes
      for (let next = waiters[0]; next && free >= next.bytes; next = waiters[0]) {
        waiters.shift()
        free -= next.bytes
        next.resolve()
      }
    },
  }
}

async function sourceSize(
  sourceUrl: string,
  admitted: () => Promise<boolean>,
): Promise<number | null> {
  const response = await fetchSource(
    sourceUrl,
    { method: 'HEAD', signal: AbortSignal.timeout(25_000) },
    async (url, init) => {
      if (!(await admitted()))
        throw new AdmissionClosed('Relay admission is disabled, paused, or disconnected')
      return await fetch(url, init)
    },
    (url) => validateSourceUrl(url, hosts),
  )
  const length = Number(response.headers.get('content-length'))
  await response.body?.cancel()
  return response.ok && Number.isSafeInteger(length) && length > 0 ? length : null
}

export const probe = action({
  args: { secret: v.string(), sourceUrl: v.string() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { secret, sourceUrl }) => {
    assertSecret(secret)
    const reason = setupReason()
    if (reason) throw new Error(reason)
    return await sourceSize(sourceUrl, () => ctx.runQuery(admissionAllowed, {}))
  },
})

export const probeBatch = action({
  args: { secret: v.string(), sourceUrls: v.array(v.string()) },
  returns: v.array(v.union(v.number(), v.null())),
  handler: async (ctx, { secret, sourceUrls }) => {
    assertSecret(secret)
    const reason = setupReason()
    if (reason) throw new Error(reason)
    if (sourceUrls.length > MAX_PROBE_URLS) throw new Error('At most 200 probe requests')
    const admitted = coalesce<null, boolean>(async (waiters) => {
      const open = await ctx.runQuery(admissionAllowed, {})
      return waiters.map(() => open)
    })
    const sizes: (number | null)[] = sourceUrls.map(() => null)
    let cursor = 0
    const lane = async (): Promise<void> => {
      for (let index = cursor++; index < sourceUrls.length; index = cursor++) {
        for (let attempt = 0; attempt < PROBE_ATTEMPTS && sizes[index] === null; attempt++) {
          try {
            sizes[index] = await sourceSize(sourceUrls[index]!, () => admitted(null))
          } catch (error) {
            if (error instanceof AdmissionClosed) throw error
            if (error instanceof UnsafeSourceUrlError) break
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PROBE_LANES, sourceUrls.length) }, lane))
    return sizes
  },
})

export const run = internalAction({
  args: { id: v.optional(v.id('relay_jobs')) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const startedAt = Date.now()
    const deadline = AbortSignal.timeout(120_000)
    const outOfTime = () => deadline.aborted || Date.now() - startedAt > MAX_IN_ACTION_MS
    const authorize = coalesce<Lease, boolean>((leases) =>
      ctx.runQuery(authorizedBatch, { leases }),
    )
    const save = coalesce<Checkpoint, boolean>((entries) =>
      ctx.runMutation(checkpointBatch, { entries }),
    )
    const buffers = byteBudget(BUFFER_BUDGET_BYTES)
    const identities: string[] = []
    let identityDemand = 0
    let identityFlight: Promise<void> | undefined
    let tokenFlight: Promise<string> | undefined
    let pausedUntil = 0
    let slots = WORKER_SLOTS
    let requeued = false

    const pause = async (): Promise<void> => {
      const wait = pausedUntil - Date.now()
      if (wait > 0) await sleep(wait + Math.random() * THROTTLE_JITTER_MS)
    }
    const backOff = (response: Response, attempt: number): void => {
      const seconds = Number(response.headers.get('retry-after'))
      const wait =
        Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : THROTTLE_BASE_MS * 2 ** attempt
      pausedUntil = Math.max(pausedUntil, Date.now() + Math.min(wait, THROTTLE_MAX_MS))
      slots = Math.max(1, slots >> 1)
    }

    const transfer = async (job: Doc<'relay_jobs'>): Promise<void> => {
      const lease: Lease = { id: job._id, fence: job.fence }
      const resumed = job.fileId !== undefined
      const progress: Progress = {
        offset: job.offset,
        sourceBytes: job.sourceBytes,
        uploadedBytes: job.uploadedBytes,
        peakRss: job.peakRss,
        ...(job.fileId ? { fileId: job.fileId } : {}),
        ...(job.session ? { session: job.session } : {}),
        ...(job.total === undefined ? {} : { total: job.total }),
        ...(job.etag ? { etag: job.etag } : {}),
        ...(job.resolvedUrl ? { resolvedUrl: job.resolvedUrl } : {}),
        ...(job.folderIds ? { folderIds: job.folderIds } : {}),
      }
      let throttles = 0
      const allowed = async () => {
        if (Date.now() - job.acceptedAt >= job.maxElapsedMs)
          throw new RelayFailure('Elapsed-time limit reached', true)
        if (deadline.aborted) throw new RelayStopped('Relay stopped at the action deadline')
        if (!(await authorize(lease)))
          throw new RelayStopped('Relay stopped at request boundary')
      }
      const request = async (url: string, init: RequestInit = {}) => {
        await allowed()
        return await fetch(url, {
          ...init,
          redirect: 'manual',
          signal: AbortSignal.any([deadline, AbortSignal.timeout(25_000)]),
        })
      }
      const checkpoint = (release: boolean, completed: boolean) => {
        progress.peakRss = Math.max(progress.peakRss, process.memoryUsage().rss)
        if (release && !completed) requeued = true
        return { ...lease, progress: { ...progress }, release, completed }
      }
      const persist = async (release = false, completed = false) => {
        if (!(await save(checkpoint(release, completed))))
          throw new RelayFailure('Worker lease was superseded', true)
      }
      try {
        tokenFlight ??= (async () => {
          const response = await request('https://oauth2.googleapis.com/token', {
            method: 'POST',
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: process.env.RELAY_DRIVE_CLIENT_ID ?? '',
              client_secret: process.env.RELAY_DRIVE_CLIENT_SECRET ?? '',
              refresh_token: process.env.RELAY_DRIVE_REFRESH_TOKEN ?? '',
            }),
          })
          if (!response.ok) throw new RelayFailure('Backend Drive authorization failed', true)
          return requiredString((await jsonObject(response)).access_token)
        })().catch((error: Error) => {
          tokenFlight = undefined
          throw error
        })
        const token = await tokenFlight
        const send = async (url: string, init: RequestInit = {}) => {
          const headers = new Headers(init.headers)
          headers.set('Authorization', `Bearer ${token}`)
          await pause()
          return await request(url, { ...init, headers })
        }
        const drive = async (url: string, init: RequestInit = {}) => {
          for (let attempt = 0; ; attempt++) {
            const response = await send(url, init)
            if (attempt >= THROTTLE_RETRIES || !(await isThrottled(response))) return response
            await response.body?.cancel()
            backOff(response, attempt)
          }
        }
        const filename = job.path.split('/').pop()!
        while (!progress.fileId) {
          const ready = identities.pop()
          if (ready) {
            progress.fileId = ready
            await persist()
            break
          }
          identityDemand++
          identityFlight ??= (async () => {
            await Promise.resolve()
            const count = Math.min(identityDemand * ID_OVERASK, ID_BATCH_MAX)
            identityDemand = 0
            const response = await drive(
              `${DRIVE}/generateIds?count=${count}&space=drive&type=files`,
            )
            if (!response.ok) throw new RelayFailure('Drive identity allocation failed')
            const ids = (await jsonObject(response)).ids
            if (!Array.isArray(ids) || ids.length < 1) throw new RelayFailure('Invalid Drive identities')
            identities.push(...ids)
          })().finally(() => {
            identityFlight = undefined
          })
          await identityFlight
        }
        const inspect = async () => {
          const response = await drive(
            `${DRIVE}/${encodeURIComponent(progress.fileId!)}?fields=id,size,trashed`,
          )
          if (response.status === 404) return false
          if (!response.ok) throw new RelayFailure('Drive reconciliation failed')
          const file = await jsonObject(response)
          if (
            file.trashed ||
            file.id !== progress.fileId ||
            progress.total === undefined ||
            Number(file.size) !== progress.total
          )
            throw new RelayFailure('Drive file identity or size mismatch', true)
          progress.offset = progress.total
          await persist(true, true)
          return true
        }
        const resume = async (pending: string): Promise<boolean> => {
          const response = await drive(sessionUrl(progress.session!), {
            method: 'PUT',
            headers: { 'Content-Range': `bytes */${progress.total ?? '*'}`, 'Content-Length': '0' },
          })
          if (response.ok) {
            if (!(await inspect())) throw new RelayFailure(pending)
            return true
          }
          if (response.status === 404 || response.status === 410) {
            delete progress.session
            progress.offset = 0
            await persist()
          } else if (response.status === 308) {
            progress.offset = confirmed(response, progress.total ?? job.maxBytes)
            await persist()
          } else throw new RelayFailure('Drive resume probe failed')
          return false
        }
        const openSession = async (): Promise<string | null> => {
          const response = await drive(`${UPLOAD}?uploadType=resumable&fields=id,size`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Upload-Content-Type': job.contentType,
              ...(progress.total === undefined
                ? {}
                : { 'X-Upload-Content-Length': String(progress.total) }),
            },
            body: JSON.stringify({
              id: progress.fileId,
              name: filename,
              parents: [job.folderId],
              mimeType: job.contentType,
            }),
          })
          if (response.status === 409) return null
          if (!response.ok) throw new RelayFailure('Drive session creation failed')
          return sessionUrl(response.headers.get('location') ?? '')
        }
        const step = async (start: number, opening: Promise<string | null> | undefined) => {
          const headers = new Headers({
            Range: `bytes=${start}-${Math.min(start + CHUNK_BYTES, job.maxBytes) - 1}`,
            'Accept-Encoding': 'identity',
          })
          if (progress.etag) headers.set('If-Range', progress.etag)
          const response = await fetchSource(job.sourceUrl, { headers }, request, (url) =>
            validateSourceUrl(url, hosts),
          )
          if (response.status !== 200 && response.status !== 206)
            throw new RelayFailure(
              response.status === 403 || response.status === 404
                ? 'Source expired or rejected server access'
                : 'Source request failed',
              response.status < 500,
            )
          if (
            response.headers.get('content-encoding') &&
            response.headers.get('content-encoding') !== 'identity'
          ) {
            await response.body?.cancel()
            throw new RelayFailure('Encoded source cannot resume safely', true)
          }
          const range = RANGE.exec(response.headers.get('content-range') ?? '')
          const total = range
            ? Number(range[3])
            : Number(response.headers.get('content-length')) || undefined
          const etag = response.headers.get('etag') ?? response.headers.get('last-modified')
          const resolvedUrl = response.url || job.sourceUrl
          const ranged = response.status === 206
          if (
            (ranged &&
              (!range ||
                Number(range[1]) !== start ||
                Number(range[2]) !== Math.min(start + CHUNK_BYTES, total ?? 0) - 1)) ||
            (start > 0 && !ranged) ||
            (total !== undefined &&
              (!Number.isSafeInteger(total) || total <= 0 || total > job.maxBytes)) ||
            (progress.total !== undefined && total !== progress.total) ||
            (progress.etag && etag !== progress.etag) ||
            (progress.resolvedUrl && resolvedUrl !== progress.resolvedUrl) ||
            (start > 0 && (!progress.etag || !progress.resolvedUrl)) ||
            ((start > 0 || (total ?? 0) > CHUNK_BYTES) && (!etag || !isValidValidator(etag)))
          ) {
            await response.body?.cancel()
            throw new RelayFailure('Source size, identity, or Range validation failed', true)
          }
          const bytes = await readChunk(response, Math.min(CHUNK_BYTES, job.maxBytes - start))
          progress.sourceBytes += bytes.byteLength
          if (
            bytes.byteLength === 0 ||
            (total !== undefined && bytes.byteLength !== Math.min(CHUNK_BYTES, total - start))
          )
            throw new RelayFailure('Source length mismatch', true)
          const identified =
            progress.total === undefined || !progress.resolvedUrl || (!!etag && !progress.etag)
          progress.total = total ?? bytes.byteLength
          progress.resolvedUrl = resolvedUrl
          if (etag) progress.etag = etag
          if (opening) {
            const session = await opening
            if (session === null) {
              if (!(await inspect())) throw new RelayFailure('Drive conflict awaits reconciliation')
              return true
            }
            progress.session = session
          }
          if (opening || identified) await persist()
          const uploaded = await send(sessionUrl(progress.session!), {
            method: 'PUT',
            headers: {
              'Content-Type': job.contentType,
              'Content-Length': String(bytes.byteLength),
              'Content-Range': `bytes ${start}-${start + bytes.byteLength - 1}/${progress.total}`,
            },
            body: bytes,
          })
          progress.uploadedBytes += bytes.byteLength
          if (uploaded.ok) {
            const file = await jsonObject(uploaded).catch((): ProviderReply => ({}))
            if (file.id === progress.fileId && Number(file.size) === progress.total) {
              progress.offset = progress.total
              await persist(true, true)
              return true
            }
            if (!(await inspect())) throw new RelayFailure('Drive completion awaits reconciliation')
            return true
          }
          if (await isThrottled(uploaded)) {
            await uploaded.body?.cancel()
            if (throttles >= THROTTLE_RETRIES) throw new RelayFailure('Drive rate limit persisted')
            backOff(uploaded, throttles++)
            return await resume('Drive completion awaits reconciliation')
          }
          if (uploaded.status !== 308)
            throw new RelayFailure('Drive chunk response requires reconciliation')
          const offset = confirmed(uploaded, start + bytes.byteLength)
          if (offset <= start) throw new RelayFailure('Drive made no confirmed progress')
          progress.offset = offset
          if (progress.total !== undefined && progress.offset >= progress.total) {
            if (!(await inspect())) throw new RelayFailure('Drive completion awaits reconciliation')
            return true
          }
          await persist(false)
          return false
        }
        if (resumed && (await inspect())) return
        if (progress.session && (await resume('Drive completion not yet visible'))) return
        while (progress.total === undefined || progress.offset < progress.total) {
          if (outOfTime()) {
            await persist(true)
            return
          }
          const start = progress.offset
          const reserved = Math.max(1, Math.min(CHUNK_BYTES, job.maxBytes - start))
          await buffers.acquire(reserved)
          const opening = progress.session ? undefined : openSession()
          opening?.catch(() => undefined)
          try {
            if (await step(start, opening)) return
          } finally {
            buffers.release(reserved)
            await opening?.catch(() => undefined)
          }
        }
      } catch (error) {
        if (error instanceof RelayStopped || (deadline.aborted && !(error instanceof RelayFailure))) {
          await save(checkpoint(true, false))
        } else {
          let safe = new RelayFailure('Transfer interrupted; retrying from confirmed Drive progress')
          if (error instanceof RelayFailure) safe = error
          else if (error instanceof UnsafeSourceUrlError || error instanceof SourceRedirectLimitError)
            safe = new RelayFailure('Unsafe source redirect refused', true)
          await save({ ...checkpoint(true, false), error: safe.message, permanent: safe.permanent })
        }
      }
    }

    const inflight = new Set<Promise<void>>()
    let hint = args.id
    let drained = false
    for (;;) {
      const free = slots - inflight.size
      if (!drained && !outOfTime() && free > 0 && (inflight.size === 0 || free >= REFILL_SLOTS)) {
        const { jobs, backlog } = await ctx.runMutation(claimBatch, {
          ...(hint ? { id: hint } : {}),
          limit: free,
        })
        hint = undefined
        drained = !backlog
        for (const job of jobs) {
          const running: Promise<void> = transfer(job)
            .catch(() => undefined)
            .finally(() => {
              inflight.delete(running)
              if (pausedUntil <= job.at) slots = Math.min(WORKER_SLOTS, slots + 1)
            })
          inflight.add(running)
        }
      }
      if (inflight.size === 0) break
      await Promise.race(inflight)
    }
    if (outOfTime() && !requeued) await ctx.runMutation(kick, {})
    return null
  },
})
