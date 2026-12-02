import { describe, it, expect } from 'vitest'
import {
  DEFAULT_BATCH,
  DEFAULT_CAP,
  append,
  compactSyncBatch,
  decodeOutbox,
  emptyOutbox,
  isReady,
  markDrained,
  markFailed,
  takeBatch,
} from '../outbox'
import { outcomeEvent, queuedEvent, type SyncEvent } from '../events'

const ev = (n: number): SyncEvent => outcomeEvent(`r${n}`, 'completed', 'dev', n)

describe('append', () => {
  it('appends in order and dedupes by eventId (within and across calls)', () => {
    const s1 = append(emptyOutbox, [ev(1), ev(2), ev(2)])
    expect(s1.pending.map((e) => e.requestId)).toEqual(['r1', 'r2'])
    const s2 = append(s1, [ev(2), ev(3)])
    expect(s2.pending.map((e) => e.requestId)).toEqual(['r1', 'r2', 'r3'])
  })

  it('drops the oldest events beyond the cap', () => {
    const events = Array.from({ length: DEFAULT_CAP + 5 }, (_, i) => ev(i))
    const s = append(emptyOutbox, events)
    expect(s.pending).toHaveLength(DEFAULT_CAP)
    expect(s.pending[0]).toEqual(ev(5))
  })
})

describe('takeBatch', () => {
  it('takes FIFO up to the batch size and leaves state untouched', () => {
    const s = append(
      emptyOutbox,
      Array.from({ length: DEFAULT_BATCH + 10 }, (_, i) => ev(i)),
    )
    const batch = takeBatch(s)
    expect(batch).toHaveLength(DEFAULT_BATCH)
    expect(batch[0]).toEqual(ev(0))
    expect(s.pending).toHaveLength(DEFAULT_BATCH + 10)
  })
})

describe('markDrained', () => {
  it('removes the sent events and resets the backoff', () => {
    const failed = markFailed(append(emptyOutbox, [ev(1), ev(2), ev(3)]), 0)
    const s = markDrained(failed, [ev(1).eventId, ev(2).eventId])
    expect(s.pending.map((e) => e.requestId)).toEqual(['r3'])
    expect(s.consecutiveFailures).toBe(0)
    expect(isReady(s, 0)).toBe(true)
  })
})

describe('markFailed / isReady', () => {
  it('backs off exponentially from 5s and caps at 5 minutes', () => {
    let s = markFailed(emptyOutbox, 0)
    expect(s.nextAttemptAt).toBe(5_000)
    expect(isReady(s, 4_999)).toBe(false)
    expect(isReady(s, 5_000)).toBe(true)
    s = markFailed(s, 5_000)
    expect(s.nextAttemptAt).toBe(15_000)
    for (let i = 0; i < 10; i += 1) s = markFailed(s, 0)
    expect(s.nextAttemptAt).toBe(300_000)
  })

  it('reads consecutiveFailures 0-based, so a call sets the delay for the failure it records', () => {
    // Unlike the cloud ledger's 1-based `attempts`, the count is read BEFORE the
    // bump: failure n reads n-1 and waits 5s·2^(n-1).
    const at = (consecutiveFailures: number) =>
      markFailed({ ...emptyOutbox, consecutiveFailures }, 0).nextAttemptAt
    expect(at(0)).toBe(5_000)
    expect(at(1)).toBe(10_000)
    expect(at(2)).toBe(20_000)
    // The cap binds here and nowhere else: nothing bounds consecutiveFailures.
    expect(at(5)).toBe(160_000)
    expect(at(6)).toBe(300_000)
  })

  it('never shortens the delay below the base when storage yields a negative count', () => {
    // Schema.Finite admits negatives, so a hand-corrupted storage.local row can
    // reach the ladder. It must read as the base, not as a sub-base retry storm.
    expect(markFailed({ ...emptyOutbox, consecutiveFailures: -3 }, 0).nextAttemptAt).toBe(5_000)
  })
})

describe('decodeOutbox', () => {
  it('round-trips a persisted state', () => {
    const s = markFailed(append(emptyOutbox, [ev(1)]), 7)
    expect(decodeOutbox(JSON.parse(JSON.stringify(s)))).toEqual(s)
  })

  it('falls back to empty on corrupt or missing data', () => {
    expect(decodeOutbox(null)).toEqual(emptyOutbox)
    expect(decodeOutbox({ pending: 'nope' })).toEqual(emptyOutbox)
  })

  it('does not wedge sync forever when storage.local poisons nextAttemptAt with NaN/Infinity', () => {
    // A corrupted storage.local value: type-valid Number, but non-finite. With the
    // raw Schema.Number this survives decode and isReady() returns false on every
    // tick (NaN/Infinity comparisons), so drainOutbox early-returns forever.
    const poisoned = (nextAttemptAt: number) => ({
      pending: [JSON.parse(JSON.stringify(ev(1)))],
      consecutiveFailures: 0,
      nextAttemptAt,
    })

    const fromNaN = decodeOutbox(poisoned(Number.NaN))
    const fromInf = decodeOutbox(poisoned(Number.POSITIVE_INFINITY))

    expect(Number.isFinite(fromNaN.nextAttemptAt)).toBe(true)
    expect(Number.isFinite(fromInf.nextAttemptAt)).toBe(true)
    // Sync must be able to drain again at a sane wall clock instead of freezing.
    expect(isReady(fromNaN, Date.now())).toBe(true)
    expect(isReady(fromInf, Date.now())).toBe(true)
  })

  it('treats a non-finite consecutiveFailures as corrupt instead of carrying it forward', () => {
    const s = decodeOutbox({
      pending: [],
      consecutiveFailures: Number.POSITIVE_INFINITY,
      nextAttemptAt: 0,
    })
    expect(Number.isFinite(s.consecutiveFailures)).toBe(true)
    // markFailed must compute a finite, capped backoff off the recovered state.
    expect(markFailed(s, 0).nextAttemptAt).toBeLessThanOrEqual(300_000)
  })
})

const mediaItem = (id: string) => ({
  id,
  platform: 'x' as const,
  postId: `post-${id}`,
  author: 'alice',
  type: 'photo' as const,
  url: `https://pbs.twimg.com/media/${id}`,
  ext: 'jpg',
  index: 0,
})

describe('compactSyncBatch', () => {
  it('folds queued media onto a terminal completed or failed event and drops queued', () => {
    const q1 = queuedEvent(mediaItem('r1'), 'dev-1', 1_000)
    const c1 = outcomeEvent('r1', 'completed', 'dev-1', 2_000)
    const q2 = queuedEvent(mediaItem('r2'), 'dev-1', 1_500)
    const f2 = outcomeEvent('r2', 'failed', 'dev-1', 2_500)

    const compacted = compactSyncBatch([q1, c1, q2, f2])

    expect(compacted.supersededIds).toEqual([q1.eventId, q2.eventId])
    expect(compacted.events).toEqual([
      { ...c1, media: q1.media },
      { ...f2, media: q2.media },
    ])
  })

  it('folds queued media even when the terminal event appears before queued in the batch', () => {
    const q = queuedEvent(mediaItem('r1'), 'dev-1', 1_000)
    const c = outcomeEvent('r1', 'completed', 'dev-1', 2_000)

    const compacted = compactSyncBatch([c, q])

    expect(compacted.supersededIds).toEqual([q.eventId])
    expect(compacted.events).toEqual([{ ...c, media: q.media }])
  })

  it('drops queued without adding an undefined media key when neither carries media', () => {
    const q: SyncEvent = {
      eventId: 'dev-1/r1/queued',
      kind: 'queued',
      requestId: 'r1',
      deviceId: 'dev-1',
      at: 1_000,
    }
    const c = outcomeEvent('r1', 'completed', 'dev-1', 2_000)

    const compacted = compactSyncBatch([q, c])

    expect(compacted.supersededIds).toEqual([q.eventId])
    expect(compacted.events).toEqual([c])
    expect('media' in compacted.events[0]!).toBe(false)
  })

  it('keeps terminal media if the terminal event already carries media', () => {
    const q = queuedEvent(mediaItem('r1'), 'dev-1', 1_000)
    const altMedia = { ...q.media!, ext: 'png' }
    const c: SyncEvent = {
      ...outcomeEvent('r1', 'completed', 'dev-1', 2_000),
      media: altMedia,
    }

    const compacted = compactSyncBatch([q, c])

    expect(compacted.supersededIds).toEqual([q.eventId])
    expect(compacted.events).toEqual([c])
  })

  it('leaves standalone queued, standalone terminal, and cross-device events unmerged', () => {
    const standaloneQueued = queuedEvent(mediaItem('q-only'), 'dev-1', 1_000)
    const standaloneDone = outcomeEvent('c-only', 'completed', 'dev-1', 2_000)
    const qDev1 = queuedEvent(mediaItem('shared'), 'dev-1', 1_000)
    const cDev2 = outcomeEvent('shared', 'completed', 'dev-2', 2_000)

    const compacted = compactSyncBatch([standaloneQueued, standaloneDone, qDev1, cDev2])

    expect(compacted.supersededIds).toEqual([])
    expect(compacted.events).toEqual([standaloneQueued, standaloneDone, qDev1, cDev2])
    expect(compactSyncBatch([])).toEqual({ events: [], supersededIds: [] })
  })
})
