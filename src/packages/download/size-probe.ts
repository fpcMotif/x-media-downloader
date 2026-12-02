export interface ProbeResponse {
  readonly ok: boolean
  readonly status: number
  readonly headers: { get(name: string): string | null }
}

export type ProbeFetch = (url: string, init: { method: 'HEAD' }) => Promise<ProbeResponse>

export interface SizeProbePort {
  /** Probed byte size from content-length, or null when unknown/unavailable (never throws). */
  readonly probe: (url: string) => Promise<number | null>
}

const DEFAULT_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 500

export function makeSizeProbe(deps: {
  readonly fetch: ProbeFetch
  readonly ttlMs?: number
  readonly now?: () => number
}): SizeProbePort {
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
  const now = deps.now ?? Date.now
  const cache = new Map<string, { readonly size: number; readonly expiresAt: number }>()

  const fetchSize = async (url: string) => {
    try {
      const res = await deps.fetch(url, { method: 'HEAD' })
      if (!res.ok) return null
      const raw = res.headers.get('content-length')
      if (raw === null) return null
      const size = Number(raw)
      if (!Number.isFinite(size) || size <= 0) return null
      if (ttlMs > 0) {
        cache.delete(url)
        if (cache.size >= MAX_CACHE_ENTRIES) {
          for (const oldest of cache.keys()) {
            cache.delete(oldest)
            break
          }
        }
        cache.set(url, { size, expiresAt: now() + ttlMs })
      }
      return size
    } catch {
      return null
    }
  }

  const inFlight = new Map<string, ReturnType<typeof fetchSize>>()

  return {
    probe: async (url) => {
      const cached = cache.get(url)
      if (cached !== undefined) {
        if (now() < cached.expiresAt) {
          cache.delete(url)
          cache.set(url, cached)
          return cached.size
        }
        cache.delete(url)
      }
      const existing = inFlight.get(url)
      if (existing !== undefined) return existing
      const pending = fetchSize(url).finally(() => {
        inFlight.delete(url)
      })
      inFlight.set(url, pending)
      return pending
    },
  }
}
