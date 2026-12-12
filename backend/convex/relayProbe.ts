import { v } from 'convex/values'
import { makeFunctionReference } from 'convex/server'
import { action } from './_generated/server'
import { assertSecret } from './auth'
import { coalesce } from './relayBatching'
import { setupReason } from './relayModel'
import {
  fetchSource,
  validateSourceUrl,
  X_MEDIA_HOSTS,
  META_MEDIA_HOSTS,
  UnsafeSourceUrlError,
} from '../../src/packages/kernel/source-policy'

const admissionAllowed = makeFunctionReference<'query', Record<string, never>, boolean>(
  'relay:admissionAllowed',
)
const hosts = [...X_MEDIA_HOSTS, ...META_MEDIA_HOSTS]
const MAX_PROBE_URLS = 200
const PROBE_LANES = 100
const PROBE_ATTEMPTS = 2
const PROBE_TIMEOUT_MS = 25_000

class AdmissionClosed extends Error {}

export async function sourceSize(
  sourceUrl: string,
  admitted: () => Promise<boolean>,
): Promise<number | null> {
  const response = await fetchSource(
    sourceUrl,
    { method: 'HEAD', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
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

export const batch = action({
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
