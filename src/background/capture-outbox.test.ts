import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Schema } from 'effect'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { makeCaptureOutbox, type LedgerStorage } from './capture-outbox'
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  Settings as SettingsSchema,
  type Settings,
} from '@/packages/schema'
import { decodeLedger, readyJobs } from '@/packages/sync/captures'
import type { TweetRecord } from '@/packages/capture/record'

const baseSettings: Settings = Schema.decodeUnknownSync(SettingsSchema)({})

/** A fully configured + mirror-enabled Settings, with overrides for the gate tests. */
const cfg = (over: Partial<Settings> = {}): Settings => ({
  ...baseSettings,
  cloudSyncEnabled: true,
  convexUrl: 'https://x.convex.cloud',
  convexSyncSecret: 'sek',
  cloudDeviceId: 'dev-1',
  captureMirrorEnabled: true,
  ...over,
})

const mk = (tweetId: string): TweetRecord => ({
  tweetId,
  conversationId: tweetId,
  author: { handle: 'alice' },
  text: 'hi',
  rawText: 'hi',
  links: [],
  media: [],
  mentions: [],
  hashtags: [],
  source: 'timeline',
  sourceRank: 1,
  capturedAt: 1000,
})

function fakeLedger(
  initial: JsonValue = null,
  opts: { delay?: boolean } = {},
): LedgerStorage & { value: JsonValue } {
  const box = {
    value: initial,
    async get() {
      if (opts.delay) await tick()
      return box.value
    },
    async set(value: JsonValue) {
      if (opts.delay) await tick()
      box.value = value
    },
  }
  return box
}

/** Narrow one wire-sent capture (a `JsonValue`) to an object carrying a string
 *  `tweetId`, without asserting the whole shape away. */
function hasStringTweetId(value: JsonValue): value is JsonObject & { tweetId: string } {
  return isJsonObject(value) && typeof value.tweetId === 'string'
}

function captureTweetId(value: JsonValue): string {
  if (!hasStringTweetId(value)) throw new Error('expected a capture with a string tweetId')
  return value.tweetId
}

const tick = () => sleep(0)
const records = [mk('1'), mk('2')]

beforeEach(() => {
  fakeBrowser.reset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('makeCaptureOutbox — ADR-0018 gate (default OFF, separate from media sync)', () => {
  it('sends nothing when the capture mirror is disabled', async () => {
    const ledger = fakeLedger()
    const getSettings = vi.fn<() => Promise<Settings>>(async () =>
      cfg({ captureMirrorEnabled: false }),
    )
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings,
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures(records)
    await vi.waitFor(() => expect(getSettings).toHaveBeenCalled())
    await tick()

    expect(mutation).not.toHaveBeenCalled()
    expect(ledger.value).toBeNull()
  })

  it('sends nothing when Cloud Sync is not configured', async () => {
    const ledger = fakeLedger()
    const getSettings = vi.fn<() => Promise<Settings>>(async () => cfg({ cloudSyncEnabled: false }))
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings,
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures(records)
    await vi.waitFor(() => expect(getSettings).toHaveBeenCalled())
    await tick()

    expect(mutation).not.toHaveBeenCalled()
    expect(ledger.value).toBeNull()
  })

  it('sends nothing for an empty batch even when fully enabled', async () => {
    const ledger = fakeLedger()
    const getSettings = vi.fn<() => Promise<Settings>>(async () => cfg())
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings,
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures([])
    await vi.waitFor(() => expect(getSettings).toHaveBeenCalled())
    await tick()

    expect(mutation).not.toHaveBeenCalled()
    expect(ledger.value).toBeNull()
  })
})

describe('makeCaptureOutbox — drain', () => {
  it('enqueues and sends the batch once to captures:recordCaptures, then stops', async () => {
    const ledger = fakeLedger()
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures(records)
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    expect(mutation).toHaveBeenCalledTimes(1)
    const [name, args] = mutation.mock.calls[0]!
    expect(name).toBe('captures:recordCaptures')
    expect(args.secret).toBe('sek')
    expect(args.deviceId).toBe('dev-1')
    expect(args.captures).toHaveLength(2)
    if (!Array.isArray(args.captures)) throw new Error('expected captures to be an array')
    for (const item of args.captures) {
      if (!isJsonObject(item)) throw new Error('expected capture object')
      expect('captureId' in item).toBe(false)
      expect('deviceId' in item).toBe(false)
    }
    // Drained events are claimed, so a re-drain at the same instant finds nothing.
    expect(readyJobs(decodeLedger(ledger.value), 1000)).toHaveLength(0)
  })

  it('best-effort: a control-plane error is swallowed and events stay for retry', async () => {
    const ledger = fakeLedger()
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => {
      throw new Error('503')
    })
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures(records)
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    // The mirror failed, but the enqueued events remain ready — nothing was lost.
    expect(readyJobs(decodeLedger(ledger.value), 1000)).toHaveLength(2)
  })

  it('clear drops queued events so an erased Tweet is never mirrored later', async () => {
    const ledger = fakeLedger()
    let online = false
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => {
      if (!online) throw new Error('503')
      return {}
    })
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
    })
    outbox.mirrorCaptures(records)
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    await outbox.clear()
    online = true
    outbox.mirrorCaptures([mk('3')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))

    const { captures } = mutation.mock.calls[1]![1]
    if (!Array.isArray(captures)) throw new Error('expected captures to be an array')
    expect(captures.map(captureTweetId)).toEqual(['3'])
  })

  it('serializes interleaved mirror batches so neither capture is lost', async () => {
    const ledger = fakeLedger(null, { delay: true })
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger,
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([mk('1')])
    outbox.mirrorCaptures([mk('2')])

    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
    const sent = mutation.mock.calls.flatMap(([, args]) => {
      const { captures } = args
      if (!Array.isArray(captures)) throw new Error('expected captures to be an array')
      return captures
    })
    expect(sent.map(captureTweetId)).toEqual(['1', '2'])
  })

  it('caps each Convex wire batch at 64 captures', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      connect: () => ({ mutation }),
      now: () => 1000,
    })

    outbox.mirrorCaptures(Array.from({ length: 65 }, (_, i) => mk(String(i))))

    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
    expect(mutation.mock.calls[0]![1].captures).toHaveLength(64)
    expect(mutation.mock.calls[1]![1].captures).toHaveLength(1)
  })
})

describe('makeCaptureOutbox — wire compaction, coalescing, and watermark dedup', () => {
  it('omits redundant link.domain on the wire while keeping distinct domains', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([
      {
        ...mk('10'),
        links: [
          { expandedUrl: 'https://www.example.com/post', title: 'Ex', domain: 'example.com' },
          { expandedUrl: 'https://bit.ly/x', title: 'NYT', domain: 'nytimes.com' },
        ],
      },
    ])

    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    const [, args] = mutation.mock.calls[0]!
    expect(args.deviceId).toBe('dev-1')
    if (!Array.isArray(args.captures)) throw new Error('expected captures array')
    const item = args.captures[0]
    if (!isJsonObject(item) || !Array.isArray(item.links)) throw new Error('expected links array')
    expect(item.links).toEqual([
      { expandedUrl: 'https://www.example.com/post', title: 'Ex' },
      { expandedUrl: 'https://bit.ly/x', title: 'NYT', domain: 'nytimes.com' },
    ])
  })

  it('skips tweets already mirrored at same or higher sourceRank and allows upgrades', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const mirrored = fakeLedger()
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored,
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([mk('1'), mk('2')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    outbox.mirrorCaptures([mk('1'), { ...mk('2'), sourceRank: 1 }])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(1)

    outbox.mirrorCaptures([{ ...mk('1'), sourceRank: 2, text: 'rich' }])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
    await tick()

    outbox.mirrorCaptures([{ ...mk('1'), sourceRank: 1, text: 'thin-again' }])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(2)
  })

  it('persists watermarks across simulated SW restarts sharing fakeBrowser.storage.local', async () => {
    const mutation1 = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(
      async () => ({}),
    )
    const outbox1 = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      connect: () => ({ mutation: mutation1 }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox1.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation1).toHaveBeenCalledTimes(1))
    await tick()

    const mutation2 = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(
      async () => ({}),
    )
    const outbox2 = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      connect: () => ({ mutation: mutation2 }),
      now: () => 2000,
      coalesceMs: 0,
    })

    outbox2.mirrorCaptures([mk('1')])
    await sleep(20)
    expect(mutation2).not.toHaveBeenCalled()

    outbox2.mirrorCaptures([mk('2'), { ...mk('1'), sourceRank: 2, text: 'rich' }])
    await vi.waitFor(() => expect(mutation2).toHaveBeenCalledTimes(1))
    const captures = mutation2.mock.calls[0]![1].captures
    if (!Array.isArray(captures)) throw new Error('expected captures array')
    expect(captures.map(captureTweetId)).toEqual(['2', '1'])
  })

  it('updates watermarks only after captures:recordCaptures succeeds', async () => {
    let online = false
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => {
      if (!online) throw new Error('503')
      return {}
    })
    const mirrored = fakeLedger()
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored,
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()
    expect(mirrored.value).toBeNull()

    online = true
    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
    await tick()
    expect(mirrored.value).toEqual([['1', 1]])

    outbox.mirrorCaptures([mk('1')])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(2)
  })

  it('clear wipes persisted watermarks and cancels pending coalesced batches', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const mirrored = fakeLedger()
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored,
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 25,
    })

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    outbox.mirrorCaptures([mk('9')])
    await outbox.clear()
    await sleep(40)
    expect(mutation).toHaveBeenCalledTimes(1)
    expect(mirrored.value).toEqual([])

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
  })

  it('coalesces rapid mirrorCaptures bursts into one request keeping higher sourceRank and newer at', async () => {
    let clock = 1000
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored: fakeLedger(),
      connect: () => ({ mutation }),
      now: () => clock,
      coalesceMs: 25,
    })

    outbox.mirrorCaptures([
      { ...mk('1'), sourceRank: 1, text: 'thin' },
      { ...mk('2'), capturedAt: 100, text: 'v1' },
    ])
    clock = 1005
    outbox.mirrorCaptures([
      { ...mk('1'), sourceRank: 2, text: 'rich' },
      { ...mk('2'), capturedAt: 200, text: 'v2' },
    ])
    clock = 1010
    outbox.mirrorCaptures([
      { ...mk('1'), sourceRank: 1, text: 'late-thin' },
      { ...mk('3'), text: 'three' },
    ])
    clock = 1030

    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    const captures = mutation.mock.calls[0]![1].captures
    if (!Array.isArray(captures)) throw new Error('expected captures array')
    expect(captures.map(captureTweetId)).toEqual(['1', '2', '3'])
    const first = captures[0]
    const second = captures[1]
    if (!isJsonObject(first) || !isJsonObject(second)) throw new Error('expected objects')
    expect(first.sourceRank).toBe(2)
    expect(first.text).toBe('rich')
    expect(second.text).toBe('v2')
    expect(second.at).toBe(1005)
  })

  it('degrades gracefully to in-memory watermark dedup when mirrored storage fails', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const brokenMirrored: LedgerStorage = {
      get: async () => {
        throw new Error('storage read failed')
      },
      set: async () => {
        throw new Error('storage write failed')
      },
    }
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored: brokenMirrored,
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    outbox.mirrorCaptures([mk('1')])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(1)
  })

  it('falls back cleanly when browser.storage.local is unavailable', async () => {
    vi.stubGlobal('browser', undefined)
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
    })

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    outbox.mirrorCaptures([mk('1')])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(1)
  })

  it('evicts oldest watermarks when mirroredCap is exceeded', async () => {
    const mutation = vi.fn<(name: string, args: JsonObject) => Promise<JsonValue>>(async () => ({}))
    const outbox = makeCaptureOutbox({
      getSettings: async () => cfg(),
      ledger: fakeLedger(),
      mirrored: fakeLedger(),
      connect: () => ({ mutation }),
      now: () => 1000,
      coalesceMs: 0,
      mirroredCap: 2,
    })

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(1))
    await tick()

    outbox.mirrorCaptures([mk('2')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(2))
    await tick()

    outbox.mirrorCaptures([mk('3')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(3))
    await tick()

    outbox.mirrorCaptures([mk('3')])
    await sleep(20)
    expect(mutation).toHaveBeenCalledTimes(3)

    outbox.mirrorCaptures([mk('1')])
    await vi.waitFor(() => expect(mutation).toHaveBeenCalledTimes(4))
  })
})
