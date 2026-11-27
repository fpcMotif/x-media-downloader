import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { canClaim, createEntry, reduce, type LedgerEntry } from '../ledger'

const MEDIA = ['a', 'b', 'c'] as const
type MediaId = (typeof MEDIA)[number]

type Step =
  | { readonly kind: 'issue'; readonly ids: ReadonlyArray<MediaId> }
  | { readonly kind: 'start'; readonly id: MediaId }
  | { readonly kind: 'complete'; readonly pick: number }
  | { readonly kind: 'verify'; readonly pick: number; readonly landed: boolean }
  | { readonly kind: 'fail'; readonly id: MediaId }

const mediaArb = fc.constantFrom(...MEDIA)
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('issue' as const),
    ids: fc.uniqueArray(mediaArb, { minLength: 1, maxLength: 3 }),
  }),
  fc.record({ kind: fc.constant('start' as const), id: mediaArb }),
  fc.record({ kind: fc.constant('complete' as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant('verify' as const), pick: fc.nat(), landed: fc.boolean() }),
  fc.record({ kind: fc.constant('fail' as const), id: mediaArb }),
)

interface Download {
  readonly downloadId: number
  readonly id: MediaId
  completed: boolean
}

interface MediaTruth {
  latestComplete: number | 'none'
  verified: boolean
  failed: boolean
}

const freshTruth = (): MediaTruth => ({ latestComplete: 'none', verified: false, failed: false })

const releasable = (expected: ReadonlySet<MediaId>, truth: Map<MediaId, MediaTruth>): boolean =>
  expected.size > 0 &&
  [...expected].every((id) => {
    const t = truth.get(id)
    return t !== undefined && !t.failed && t.verified
  })

const run = (initial: ReadonlyArray<MediaId>, steps: ReadonlyArray<Step>): string => {
  let entry: LedgerEntry = createEntry({
    tweetId: '1',
    scopes: ['bookmark'],
    origin: 'hook',
    strategy: 'browser',
    expected: [...initial],
  })
  const expected = new Set<MediaId>(initial)
  const truth = new Map<MediaId, MediaTruth>(initial.map((id) => [id, freshTruth()]))
  const downloads: Download[] = []
  let nextDownloadId = 1

  for (const [index, step] of steps.entries()) {
    switch (step.kind) {
      case 'issue':
        entry = reduce(entry, { type: 'Extend', ids: [...step.ids] })
        for (const id of step.ids) {
          expected.add(id)
          truth.set(id, freshTruth())
        }
        break
      case 'start':
        downloads.push({ downloadId: nextDownloadId++, id: step.id, completed: false })
        break
      case 'complete': {
        const pending = downloads.filter((d) => !d.completed)
        const d = pending[step.pick % Math.max(pending.length, 1)]
        if (d === undefined) break
        d.completed = true
        entry = reduce(entry, { type: 'Complete', mediaId: d.id, downloadId: d.downloadId })
        const t = truth.get(d.id)
        if (t !== undefined && !t.failed) {
          t.latestComplete = d.downloadId
          t.verified = false
        }
        break
      }
      case 'verify': {
        const completed = downloads.filter((d) => d.completed)
        const d = completed[step.pick % Math.max(completed.length, 1)]
        if (d === undefined) break
        entry = reduce(
          entry,
          step.landed
            ? { type: 'Settle', mediaId: d.id, downloadId: d.downloadId }
            : { type: 'LateInterrupt', mediaId: d.id, downloadId: d.downloadId },
        )
        const t = truth.get(d.id)
        if (t !== undefined && t.latestComplete === d.downloadId) {
          if (step.landed) t.verified = true
          else t.failed = true
        }
        break
      }
      case 'fail': {
        entry = reduce(entry, { type: 'Fail', mediaId: step.id })
        const t = truth.get(step.id)
        if (t !== undefined) t.failed = true
        break
      }
    }
    const want = releasable(expected, truth)
    const got = canClaim(entry, 'bookmark')
    if (want !== got) return `step ${index} (${step.kind}): ledger canClaim=${got}, truth=${want}`
  }
  return 'ok'
}

describe('Completion Ledger against a per-download truth model', () => {
  it('allows a Clear exactly when every expected media id has its latest download verified', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(mediaArb, { minLength: 1, maxLength: 3 }),
        fc.array(stepArb, { maxLength: 30 }),
        (initial, steps) => run(initial, steps) === 'ok',
      ),
      { numRuns: 5000 },
    )
  })

  it('ignores a stale verification of an earlier download after a re-download', () => {
    const verdict = run(
      ['a'],
      [
        { kind: 'start', id: 'a' },
        { kind: 'complete', pick: 0 },
        { kind: 'issue', ids: ['a'] },
        { kind: 'start', id: 'a' },
        { kind: 'complete', pick: 0 },
        { kind: 'verify', pick: 0, landed: false },
        { kind: 'verify', pick: 1, landed: true },
      ],
    )
    expect(verdict).toBe('ok')
  })
})
