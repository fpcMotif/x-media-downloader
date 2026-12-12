import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { coalesce, retrying } from './relayBatching'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it('retries a failing call with backoff and returns the first success', async () => {
  let calls = 0
  const result = retrying(
    async () => {
      calls++
      if (calls < 3) throw new Error('transient')
      return 'saved'
    },
    4,
    200,
  )
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toBe(2)
  await vi.advanceTimersByTimeAsync(400)
  await expect(result).resolves.toBe('saved')
  expect(calls).toBe(3)
})

it('gives up after the attempt budget and surfaces the last error', async () => {
  let calls = 0
  const result = retrying(
    async () => {
      calls++
      throw new Error(`failure ${calls}`)
    },
    3,
    100,
  )
  const settled = expect(result).rejects.toThrow('failure 3')
  await vi.advanceTimersByTimeAsync(300)
  await settled
  expect(calls).toBe(3)
})

it('keeps a coalesced batch alive when its flush succeeds on a retry', async () => {
  const flushes: number[][] = []
  const save = coalesce<number, number>((inputs) =>
    retrying(
      async () => {
        flushes.push(inputs)
        if (flushes.length === 1) throw new Error('transient')
        return inputs.map((input) => input * 2)
      },
      2,
      50,
    ),
  )
  const all = Promise.all([save(1), save(2), save(3)])
  await vi.advanceTimersByTimeAsync(50)
  await expect(all).resolves.toEqual([2, 4, 6])
  expect(flushes).toEqual([
    [1, 2, 3],
    [1, 2, 3],
  ])
})
