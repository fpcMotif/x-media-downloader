import { Option, Schema } from 'effect'
import type { TweetRecord } from '@/packages/capture/record'
import type { JsonValue } from '@/packages/schema'

/** Beyond this many queued capture events the oldest are dropped (prolonged offline). */
export const DEFAULT_CAP = 2000
/** Keep one capture mirror mutation small and bounded. */
export const DEFAULT_BATCH = 64
export const DEFAULT_MIRRORED_CAP = 5000

const CaptureLinkSchema = Schema.Struct({
  expandedUrl: Schema.String,
  title: Schema.optionalKey(Schema.String),
  domain: Schema.optionalKey(Schema.String),
})
export type CaptureLink = typeof CaptureLinkSchema.Type

/**
 * One tweet's mirror-eligible fields, the client-side control-plane payload for the
 * opt-in Convex capture mirror (spec §9). Carries expanded `text` + `links` only
 * (no `rawText`, §15.3); `sourceRank`/`at` ride along so the §6.4 merge rule applies
 * identically cloud-side. `eventId = captureEventId(deviceId, tweetId)` makes the
 * at-least-once enqueue exactly-once.
 */
export const SyncCaptureEvent = Schema.Struct({
  eventId: Schema.String,
  tweetId: Schema.String,
  conversationId: Schema.String,
  inReplyToTweetId: Schema.optionalKey(Schema.String),
  handle: Schema.String,
  text: Schema.String,
  createdAt: Schema.optionalKey(Schema.Number),
  links: Schema.optionalKey(Schema.Array(CaptureLinkSchema)),
  sourceRank: Schema.Number,
  at: Schema.Number,
})
export type SyncCaptureEvent = typeof SyncCaptureEvent.Type

const LedgerSchema = Schema.Array(SyncCaptureEvent)
export type CaptureLedger = ReadonlyArray<SyncCaptureEvent>

const MirroredRankEntry = Schema.Tuple([Schema.String, Schema.Number])
const MirroredRanksSchema = Schema.Array(MirroredRankEntry)
export type MirroredRanks = typeof MirroredRanksSchema.Type

const optionalEntry = <K extends string, V>(key: K, v: V | undefined): Record<K, V> | object =>
  v !== undefined ? { [key]: v } : {}

/** Deterministic idempotency key `${deviceId}/${tweetId}` — makes at-least-once exactly-once. */
export function captureEventId(deviceId: string, tweetId: string): string {
  return `${deviceId}/${tweetId}`
}

/** Project a {@link TweetRecord} into its mirror event; `deviceId`/`at` injected. */
export function captureEventFromRecord(
  record: TweetRecord,
  deviceId: string,
  at: number,
): SyncCaptureEvent {
  return {
    eventId: captureEventId(deviceId, record.tweetId),
    tweetId: record.tweetId,
    conversationId: record.conversationId,
    ...optionalEntry('inReplyToTweetId', record.inReplyToTweetId),
    handle: record.author.handle,
    text: record.text,
    ...optionalEntry('createdAt', record.createdAt),
    ...optionalEntry(
      'links',
      record.links.length > 0
        ? record.links.map((l) => ({
            expandedUrl: l.expandedUrl,
            ...optionalEntry('title', l.title),
            ...optionalEntry('domain', l.domain),
          }))
        : undefined,
    ),
    sourceRank: record.sourceRank,
    at,
  }
}

/** Append or replace the queued event for the same `tweetId` (newer wins), then cap. */
export function enqueue(
  ledger: CaptureLedger,
  event: SyncCaptureEvent,
  cap: number = DEFAULT_CAP,
): CaptureLedger {
  const existing = ledger.find((e) => e.tweetId === event.tweetId)
  if (
    existing !== undefined &&
    (existing.sourceRank > event.sourceRank ||
      (existing.sourceRank === event.sourceRank && existing.at > event.at))
  ) {
    return ledger
  }
  const without = ledger.filter((e) => e.tweetId !== event.tweetId)
  return capLedger([...without, event], cap)
}

/** Events drainable at `now` (queued at/before now). */
export function readyJobs(
  ledger: CaptureLedger,
  now: number,
  max: number = DEFAULT_BATCH,
): ReadonlyArray<SyncCaptureEvent> {
  return ledger.filter((e) => e.at <= now).slice(0, max)
}

/** Drop a drained event by `eventId`; same reference when it is absent or not yet due. */
export function claim(
  ledger: CaptureLedger,
  eventId: string,
  now: number,
  _leaseMs?: number,
): CaptureLedger {
  const next = ledger.filter((e) => !(e.eventId === eventId && e.at <= now))
  return next.length === ledger.length ? ledger : next
}

/** Bound the ledger at `cap`, dropping the oldest; same reference when nothing drops. */
export function capLedger(ledger: CaptureLedger, cap: number = DEFAULT_CAP): CaptureLedger {
  return ledger.length > cap ? ledger.slice(ledger.length - cap) : ledger
}

/** Decode a persisted ledger; fall back to empty on corrupt data (outbox idiom). */
export function decodeLedger(raw: JsonValue | undefined): CaptureLedger {
  try {
    return Schema.decodeUnknownSync(LedgerSchema)(raw ?? [])
  } catch {
    return []
  }
}

export function decodeMirroredRanks(raw?: JsonValue): MirroredRanks {
  try {
    return Schema.decodeUnknownSync(MirroredRanksSchema)(raw ?? [])
  } catch {
    return []
  }
}

export function mergeMirroredRanks(
  entries: MirroredRanks,
  updates: MirroredRanks,
  cap: number = DEFAULT_MIRRORED_CAP,
): MirroredRanks {
  if (cap <= 0) return entries.length === 0 ? entries : []
  const map = new Map<string, number>(entries)
  let changed = false
  for (const [tweetId, rank] of updates) {
    const prev = map.get(tweetId)
    if (prev === undefined || rank > prev) {
      if (prev !== undefined) map.delete(tweetId)
      map.set(tweetId, rank)
      changed = true
    }
  }
  if (!changed && map.size <= cap) return entries
  const next = [...map.entries()]
  return next.length > cap ? next.slice(next.length - cap) : next
}

export function deriveLinkDomain(expandedUrl: string): Option.Option<string> {
  try {
    const host = new URL(expandedUrl).hostname.replace(/^www\./, '')
    return host === '' ? Option.none() : Option.some(host)
  } catch {
    return Option.none()
  }
}

export function compactCaptureLinks(links: ReadonlyArray<CaptureLink>): ReadonlyArray<CaptureLink> {
  return links.map((link) => {
    if (link.domain === undefined) return link
    const derived = deriveLinkDomain(link.expandedUrl)
    if (Option.isSome(derived) && link.domain === derived.value) {
      const { domain: _omitted, ...rest } = link
      return rest
    }
    return link
  })
}
