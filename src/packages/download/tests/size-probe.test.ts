import { describe, it, expect } from 'vitest'
import { makeSizeProbe, type ProbeFetch, type ProbeResponse } from '../size-probe'

const response = (ok: boolean, status: number, contentLength: string | null): ProbeResponse => ({
  ok,
  status,
  headers: { get: (name) => (name.toLowerCase() === 'content-length' ? contentLength : null) },
})

const fakeFetch =
  (res: ProbeResponse): ProbeFetch =>
  async () =>
    res

describe('makeSizeProbe', () => {
  it('returns the parsed content-length on success', async () => {
    const probe = makeSizeProbe({ fetch: fakeFetch(response(true, 200, '1048576')) })
    await expect(probe.probe('https://pbs.twimg.com/a.jpg')).resolves.toBe(1048576)
  })

  it('issues a HEAD request to the given url', async () => {
    let seenUrl: string | undefined
    let seenMethod: string | undefined
    const probe = makeSizeProbe({
      fetch: async (url, init) => {
        seenUrl = url
        seenMethod = init.method
        return response(true, 200, '42')
      },
    })
    await probe.probe('https://pbs.twimg.com/b.jpg')
    expect(seenUrl).toBe('https://pbs.twimg.com/b.jpg')
    expect(seenMethod).toBe('HEAD')
  })

  it('fails open to null on a missing content-length header', async () => {
    const probe = makeSizeProbe({ fetch: fakeFetch(response(true, 200, null)) })
    await expect(probe.probe('https://pbs.twimg.com/a.jpg')).resolves.toBeNull()
  })

  it('fails open to null on a non-numeric content-length header', async () => {
    const probe = makeSizeProbe({ fetch: fakeFetch(response(true, 200, 'not-a-number')) })
    await expect(probe.probe('https://pbs.twimg.com/a.jpg')).resolves.toBeNull()
  })

  it('fails open to null on a non-ok status', async () => {
    const probe = makeSizeProbe({ fetch: fakeFetch(response(false, 401, '1048576')) })
    await expect(probe.probe('https://pbs.twimg.com/a.jpg')).resolves.toBeNull()
  })

  it('fails open to null when fetch rejects (never throws)', async () => {
    const probe = makeSizeProbe({
      fetch: async () => {
        throw new Error('network down')
      },
    })
    await expect(probe.probe('https://pbs.twimg.com/a.jpg')).resolves.toBeNull()
  })

  it('caches positive sizes within ttlMs and expires after ttlMs', async () => {
    let clock = 1_000
    let calls = 0
    const probe = makeSizeProbe({
      ttlMs: 5_000,
      now: () => clock,
      fetch: async () => {
        calls += 1
        return response(true, 200, String(calls * 100))
      },
    })

    await expect(probe.probe('https://pbs.twimg.com/c.jpg')).resolves.toBe(100)
    await expect(probe.probe('https://pbs.twimg.com/c.jpg')).resolves.toBe(100)
    expect(calls).toBe(1)

    clock = 5_999
    await expect(probe.probe('https://pbs.twimg.com/c.jpg')).resolves.toBe(100)
    expect(calls).toBe(1)

    clock = 6_000
    await expect(probe.probe('https://pbs.twimg.com/c.jpg')).resolves.toBe(200)
    expect(calls).toBe(2)
  })

  it('deduplicates concurrent in-flight probes for the same url', async () => {
    let calls = 0
    let release!: (res: ProbeResponse) => void
    const probe = makeSizeProbe({
      fetch: async () => {
        calls += 1
        return new Promise<ProbeResponse>((resolve) => {
          release = resolve
        })
      },
    })

    const p1 = probe.probe('https://pbs.twimg.com/d.jpg')
    const p2 = probe.probe('https://pbs.twimg.com/d.jpg')
    const p3 = probe.probe('https://pbs.twimg.com/d.jpg')
    expect(calls).toBe(1)

    release(response(true, 200, '2048'))
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([2048, 2048, 2048])
    expect(calls).toBe(1)
  })

  it('does not cache null/failed results so transient failures retry', async () => {
    let calls = 0
    const probe = makeSizeProbe({
      fetch: async () => {
        calls += 1
        if (calls === 1) return response(false, 503, null)
        return response(true, 200, '4096')
      },
    })

    await expect(probe.probe('https://pbs.twimg.com/e.jpg')).resolves.toBeNull()
    await expect(probe.probe('https://pbs.twimg.com/e.jpg')).resolves.toBe(4096)
    expect(calls).toBe(2)
  })

  it('disables caching when ttlMs is 0', async () => {
    let calls = 0
    const probe = makeSizeProbe({
      ttlMs: 0,
      fetch: async () => {
        calls += 1
        return response(true, 200, '512')
      },
    })

    await expect(probe.probe('https://pbs.twimg.com/f.jpg')).resolves.toBe(512)
    await expect(probe.probe('https://pbs.twimg.com/f.jpg')).resolves.toBe(512)
    expect(calls).toBe(2)
  })

  it('evicts the oldest entry when exceeding 500 cached entries', async () => {
    let calls = 0
    const probe = makeSizeProbe({
      fetch: async () => {
        calls += 1
        return response(true, 200, '1024')
      },
    })

    for (let i = 0; i < 501; i += 1) {
      await probe.probe(`https://pbs.twimg.com/${i}.jpg`)
    }
    expect(calls).toBe(501)

    await probe.probe('https://pbs.twimg.com/500.jpg')
    expect(calls).toBe(501)

    await probe.probe('https://pbs.twimg.com/0.jpg')
    expect(calls).toBe(502)
  })
})
