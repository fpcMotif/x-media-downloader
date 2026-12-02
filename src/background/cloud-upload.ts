import { CLOUD_PROVIDERS, type JsonObject, type JsonValue, type Settings } from '@/packages/schema'
import { setSettings } from '@/packages/settings'
import { hasLiveConvexDrive } from '@/packages/settings/coupling'
import { jsonStorageStore } from './json-store'
import { Effect, Layer, ManagedRuntime, Option, Result } from 'effect'
import { makeConvexHttpPort } from '@/packages/sync/convex'
import { clearFolderCache, makeCloudServicesLive } from '@/packages/cloud/cloud-services'
import {
  cloudHttpErrorToOutcome,
  DriveUploader,
  DriveUploaderLive,
  isCloudHttpError,
  type DriveArgs,
} from '@/packages/cloud/drive'
import { DropboxUploader, DropboxUploaderLive } from '@/packages/cloud/dropbox'
import {
  guessMime,
  type CloudProviderId,
  type OAuthConfig,
  type OAuthTokens,
  type UploadInput,
  type UploadOutcome,
  type UploadTarget,
} from '@/packages/cloud/types'
import {
  buildAuthUrl,
  computeCodeChallenge,
  exchangeCode,
  generateCodeVerifier,
  isTokenExpired,
  parseAuthRedirect,
  randomState,
  refreshAccessToken,
} from '@/packages/cloud/oauth'
import {
  capLedger,
  claim,
  cloudHistoryVerdict,
  decodeLedger,
  enqueue,
  idempotencyKeyFor,
  isTerminal,
  makeOutcomeApplier,
  MAX_ATTEMPTS,
  MAX_TERMINAL_JOBS,
  readyJobs,
  recordFailure,
  releaseClaim,
  retry as retryUploadJob,
  summarize,
  toWireUploadJob,
  type JobLedger,
  type UploadJob,
} from '@/packages/cloud/upload-job'
import { decodeUploadedKeys, rememberUploaded } from '@/packages/cloud/uploaded-set'
import { PROVIDERS, revokeViaRecipe } from '@/packages/cloud/provider'
import { classifyUploadError, type CloudUploadStatus } from '@/packages/cloud/status'
import { errorReason } from '@/packages/kernel/error'
import { makeSerialQueue, type SerialQueue } from '@/packages/kernel/serial-queue'
import { runSerializedRmw, type DurableStore } from '@/packages/kernel/durable-store'
import { withTotalTimeout } from '@/packages/kernel/fetch-timeout'
import { isSyncConfigured } from './sync-config'
import { makeRemoteUpload, type RemoteUploadPort, type RelaySetup } from './remote-upload'

import type { UploadCandidate, CloudHistoryNotice } from '@/packages/cloud/execution'
export type { UploadCandidate, CloudHistoryNotice } from '@/packages/cloud/execution'

/** A past download (from history) eligible for backfill. */
export interface BackfillRecord {
  readonly requestId: string
  readonly filename: string
  readonly media: { readonly url: string; readonly handle: string; readonly ext: string }
}

/** Durable UploadJob-ledger storage seam — the wxt `local:cloudUploadJobs` item in
 *  the SW, an in-memory box in tests. The stored payload is opaque (`decodeLedger`
 *  validates it on read), so this carries `unknown`. */
export type LedgerStore = DurableStore

/** Everything that executes on the ONE per-SW-life cloud runtime: the
 *  provider byte uploaders, Drive's root-folder resolve, the OAuth token grants, and
 *  the best-effort Convex mirror. Folding them behind one port keeps the single
 *  shared ManagedRuntime invariant (FetchService/SourceFetch/FolderCache) — and lets
 *  a test substitute a plain-async fake with no Effect/Layer ceremony.
 *
 * @see ADR-0017
 */
export interface CloudRuntimePort {
  readonly uploadDrive: (args: DriveArgs, input: UploadInput) => Promise<UploadOutcome>
  readonly uploadDropbox: (accessToken: string, input: UploadInput) => Promise<UploadOutcome>
  readonly resolveDriveRoot: (accessToken: string) => Promise<string>
  readonly exchangeCode: (input: {
    readonly cfg: OAuthConfig
    readonly clientId: string
    readonly clientSecret?: string
    readonly code: string
    readonly codeVerifier: string
    readonly redirectUri: string
    readonly now: number
  }) => Promise<OAuthTokens>
  readonly refreshAccessToken: (input: {
    readonly cfg: OAuthConfig
    readonly clientId: string
    readonly clientSecret?: string
    readonly refreshToken: string
    readonly now: number
  }) => Promise<{ readonly accessToken: string; readonly expiresAt: number }>
  readonly clearDriveFolderCache?: () => Promise<void>
  /** Run the control-plane mirror mutation. The gate + the best-effort swallow stay
   *  on the SHELL side (mirrorUploadJob), so a test injects a throwing mirror to
   *  prove the drain survives. The resolved value is never read — only whether
   *  the call succeeded or threw — so the contract is `void`, not the mutation's
   *  actual (unread) response body. */
  readonly mirror: (input: {
    readonly deploymentUrl: string
    readonly jobs: ReadonlyArray<ReturnType<typeof toWireUploadJob>>
    readonly secret: string
  }) => Promise<void>
}

/** Durable wake-up alarm seam (one backoff alarm; the entrypoint owns the listener). */
export interface AlarmPort {
  create(name: string, when: number): Promise<void>
  clear(name: string): Promise<void>
}

/** Toolbar badge seam (the dead-upload count). */
export interface BadgePort {
  set(text: string): Promise<void>
  setColor(color: string): Promise<void>
}

/** Interactive OAuth seam. `launchFlow` is genuinely browser-bound (the consent
 *  popup) and CANNOT be unit-tested end to end; a test fakes it to a canned redirect
 *  string (or undefined for cancel) to cover only the parse→exchange→persist tail. */
export interface AuthFlowPort {
  getRedirectUrl(): string
  launchFlow(url: string): Promise<string | undefined>
}

export interface CloudUpload {
  readonly remoteOwns: (mediaId: string) => Promise<boolean>
  readonly relayBudget: (day: string) => Promise<{ bytes: number; count: number }>
  readonly relayProbe: (url: string) => Promise<number | null>
  readonly relaySetup: () => Promise<RelaySetup>
  readonly setRelayControl: (
    enabled: boolean,
    accepting: boolean,
    connected: boolean,
  ) => Promise<void>
  /** The serialized upload chain — boot resume + alarm wake push onto it. */
  readonly uploadQueue: SerialQueue
  /** Drain ready upload jobs FIFO (claim → upload → record → mirror). */
  readonly drainUploadJobs: () => Promise<void>
  /** Persists eligible jobs and returns changed media IDs; rejects when persistence fails. */
  readonly recordCloudUploads: (
    settings: Settings,
    items: ReadonlyArray<UploadCandidate>,
  ) => Promise<ReadonlyArray<string>>
  /** PKCE OAuth connect in the SW; persists tokens. Popup-facing result. */
  readonly runOAuthConnect: (
    provider: CloudProviderId,
    clientIdArg: string,
    clientSecretArg?: string,
  ) => Promise<{ ok: boolean; detail: string; account?: string }>
  /** Revoke at provider, then wipe local tokens (gdrive-only folderId clear). */
  readonly disconnectProvider: (provider: CloudProviderId) => Promise<{ ok: boolean }>
  /** Ledger summary + last error for the popup. */
  readonly cloudUploadStatus: () => Promise<CloudUploadStatus>
  /** Re-arm dead/failed jobs and drain. */
  readonly retryDeadUploads: () => Promise<{ ok: boolean }>
  /** Resolve pending Cloud-only history verdicts (mixed results after a
   *  provider pause) and fire their notices once per media. */
  readonly reconcileCloudOnlyHistory: () => Promise<void>
  /** Enqueue cloud uploads for already-downloaded media from history. */
  readonly backfillCloudUploads: () => Promise<{ ok: boolean; queued: number; detail: string }>
  /** Compact a historically-grown ledger once and resume pending uploads on boot. */
  readonly resumeOnBoot: () => void
  /** Clear the upload-failure toolbar badge (Cloud upload switched off). */
  readonly clearUploadBadge: () => void
  /** The durable wake-up alarm name (the entrypoint registers the onAlarm listener). */
  readonly uploadAlarm: string
}

export interface CloudUploadDeps {
  readonly remote?: RemoteUploadPort
  /** Build the queue's error observer (traces through the background's chain). */
  readonly queueError: (label: string) => (err: Error) => void
  /** Read the current settings blob. */
  readonly getSettings: () => Promise<Settings>
  /** The fetch the provider/Convex ports use (bound for the MV3 SW; see fetch.ts).
   *  Only consumed to build the default cloud runtime; ignored when `runtime` is injected. */
  readonly fetchImpl: typeof fetch
  /** Past downloads eligible for backfill (from the durable history store). */
  readonly getBackfillRecords: () => Promise<ReadonlyArray<BackfillRecord>>
  // Injectable side-effect seams. Each defaults to its live binding, so the entrypoint
  // passes NONE of them; a test passes only the few ports its path exercises.
  /** The durable UploadJob ledger (default: the `local:cloudUploadJobs` wxt item). */
  readonly ledger?: LedgerStore
  readonly uploaded?: LedgerStore
  readonly folderCache?: LedgerStore
  /** The per-SW-life cloud runtime operations (default: a real ManagedRuntime). */
  readonly runtime?: CloudRuntimePort
  /** The backoff wake-up alarm (default: `browser.alarms`). */
  readonly alarms?: AlarmPort
  /** The dead-upload toolbar badge (default: `browser.action`). */
  readonly badge?: BadgePort
  /** The interactive OAuth flow (default: `browser.identity`). */
  readonly authFlow?: AuthFlowPort
  /** The settings writer (default: the core `setSettings`). Always re-serialized
   *  through the SW-side settingsQueue inside, so single-writer serialization holds.
   *
   * @see ADR-0005
   */
  readonly setSettings?: (patch: Partial<Settings>) => Promise<Settings>
  /** Applies history, Saved, and sync effects before acknowledging a cloud verdict.
   * Replayed after an interrupted acknowledgment; observers must be idempotent. */
  readonly onHistoryNotice?: (notice: CloudHistoryNotice) => void | Promise<void>
  /** The clock (default: `Date.now`). Injected so backoff/expiry assertions are deterministic. */
  readonly now?: () => number
  readonly random?: () => number
  /** Jobs drained per pass before yielding to a fresh serialized task (default
   *  {@link MAX_DRAIN_JOBS_PER_PASS}). Injected only so the re-kick is testable without
   *  seeding a thousand jobs. */
  readonly maxDrainPerPass?: number
}

const UPLOAD_ALARM = 'cloud-upload-drain'

// Safety cap on jobs drained in a single pass before yielding to a fresh
// serialized task (the `if (!ranOut)` re-kick below) — bounds one drain so a
// large ledger can't monopolize the SW.
const MAX_DRAIN_JOBS_PER_PASS = 1000
const CONTROL_FETCH_TIMEOUT_MS = 60_000
const MIRROR_BATCH_LIMIT = 64
const MIRROR_COALESCE_MS = 20
const AUTH_REVOKED = /invalid_grant/i

// Single source of truth for the provider enumeration (schema/index.ts).
const ALL_PROVIDERS: ReadonlyArray<CloudProviderId> = CLOUD_PROVIDERS

// The per-provider Settings-field layout lives on the Cloud Provider record
// (`provider.fields`); token reads/writes, connect, and disconnect read it from
// there instead of forking on the provider.

interface ProviderTokens {
  readonly clientId: string
  /** '' for a provider whose record declares no `clientSecret` field (Dropbox). */
  readonly clientSecret: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiry: number
  readonly account: string
}

/** The live cloud runtime: one ManagedRuntime per SW life wiring FetchService
 *  (binds fetch once), SourceFetch (the SSRF-guarded twimg fetch), and a Ref FolderCache
 *  (handle → subfolder id) that persists across uploads. `provideMerge` keeps FetchService
 *  in the runtime's context so the Convex/OAuth ports (which read FetchService) run on it.
 *
 * @see ADR-0017
 */
const defaultRuntimePort = (
  fetchImpl: typeof fetch,
  folderCacheStore: DurableStore,
): CloudRuntimePort => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(DriveUploaderLive, DropboxUploaderLive).pipe(
      Layer.provideMerge(makeCloudServicesLive(fetchImpl, { folderCacheStore })),
    ),
  )
  return {
    uploadDrive: (args, input) =>
      runtime.runPromise(Effect.flatMap(DriveUploader, (u) => u.upload(args, input))),
    uploadDropbox: (accessToken, input) =>
      runtime.runPromise(Effect.flatMap(DropboxUploader, (u) => u.upload({ accessToken }, input))),
    resolveDriveRoot: async (accessToken) => {
      const result = await runtime.runPromise(
        Effect.result(Effect.flatMap(DriveUploader, (u) => u.ensureRoot(accessToken))),
      )
      if (Result.isFailure(result)) throw result.failure
      return result.success
    },
    exchangeCode: (input) => runtime.runPromise(exchangeCode(input)),
    refreshAccessToken: (input) => runtime.runPromise(refreshAccessToken(input)),
    clearDriveFolderCache: () => runtime.runPromise(clearFolderCache),
    mirror: ({ deploymentUrl, jobs, secret }) => {
      if (jobs.length === 0) return Promise.resolve()
      const firstDeviceId = jobs[0]?.deviceId
      const sharedDeviceId =
        firstDeviceId !== undefined && jobs.every((j) => j.deviceId === firstDeviceId)
          ? firstDeviceId
          : undefined
      const compactJobs: JsonValue[] = jobs.map((j) => {
        const derivableJobId = j.jobId === `${j.deviceId}/${j.requestId}/${j.provider}`
        return {
          ...(!derivableJobId && { jobId: j.jobId }),
          ...(sharedDeviceId === undefined && { deviceId: j.deviceId }),
          requestId: j.requestId,
          provider: j.provider,
          status: j.status,
          attempts: j.attempts,
          at: j.at,
          remotePath: j.remotePath,
          ...(j.bytes !== undefined && { bytes: j.bytes }),
          ...(j.error !== undefined && { error: j.error }),
        }
      })
      const args: JsonObject = {
        jobs: compactJobs,
        secret,
        ...(sharedDeviceId !== undefined && { deviceId: sharedDeviceId }),
      }
      const port = makeConvexHttpPort({ deploymentUrl })
      return runtime
        .runPromise(port.mutation('uploads:recordUploadJobs', args))
        .then(() => undefined)
    },
  }
}

/** The live backoff wake-up alarm (`browser.alarms`). */
const defaultAlarmPort = (): AlarmPort => ({
  create: async (name, when) => {
    await browser.alarms.create(name, { when })
  },
  clear: async (name) => {
    await browser.alarms.clear(name)
  },
})

/** The live dead-upload toolbar badge (`browser.action`). */
const defaultBadgePort = (): BadgePort => ({
  set: async (text) => {
    await browser.action.setBadgeText({ text })
  },
  setColor: async (color) => {
    await browser.action.setBadgeBackgroundColor({ color })
  },
})

/** The live interactive OAuth flow (`browser.identity`). */
const defaultAuthFlowPort = (): AuthFlowPort => ({
  getRedirectUrl: () => browser.identity.getRedirectURL(),
  launchFlow: (url) => browser.identity.launchWebAuthFlow({ url, interactive: true }),
})

// The cloud destination MIRRORS the local plan: the folder is the directory of the
// rendered filename (e.g. `twitter` from `twitter/123_0.jpg`), so a media item lands
// in the SAME platform folder locally and in the cloud — no per-handle subfolder.
// renderFilename already sanitized every segment, so there's nothing to re-clean.
// Narrowed to the structural subset it reads so both the live queue (MediaItem) and
// the backfill (a history record) share one constructor.
const cloudTargetFor = (m: { readonly ext: string }, filename: string): UploadTarget => {
  const slash = filename.lastIndexOf('/')
  return {
    path: filename,
    folder: slash >= 0 ? filename.slice(0, slash) : '',
    filename: slash >= 0 ? filename.slice(slash + 1) : filename,
    contentType: guessMime(m.ext),
  }
}

/** True when a Settings field value is one `settingsField` can hand back — the
 *  string/number half of the property-value union `s[key]` types as once `key`
 *  is a computed `keyof Settings`. A real type predicate (not a cast), so the
 *  narrowing below is sound rather than asserted. */
const isStringOrNumberField = (v: Settings[keyof Settings]): v is string | number =>
  typeof v === 'string' || typeof v === 'number'

/** Read one provider-token field off `s` at a `provider.ts`-supplied key, narrowed
 *  to `kind`. `ProviderFields` types every entry as plain `keyof Settings` (a
 *  computed key), so `s[key]` itself types as the UNION of every Settings field's
 *  value type; each `PROVIDERS[p].fields` entry is wired (in provider.ts) to a
 *  specific string/number Settings key, so the actual runtime value always matches
 *  the `kind` requested at each call site below even though the static type can't
 *  narrow through a computed key. Overloaded (not generic) so each call site's
 *  result type comes from `kind` alone, with no per-call-site assertion. */
function settingsField(s: Settings, key: keyof Settings, kind: 'string'): string
function settingsField(s: Settings, key: keyof Settings, kind: 'number'): number
function settingsField(
  s: Settings,
  key: keyof Settings,
  _kind: 'string' | 'number',
): string | number {
  const value = s[key]
  if (isStringOrNumberField(value)) return value
  // SAFETY: every call site resolves `key` from a `provider.ts` ProviderFields
  // entry, which only ever points at a string/number Settings field (clientId/
  // accessToken/refreshToken/expiry/account) — this branch is unreachable in
  // practice; it exists only so the predicate narrowing above is total.
  throw new TypeError(`settingsField: ${key} is not a string or number field`)
}

const providerTokens = (s: Settings, p: CloudProviderId): ProviderTokens => {
  const f = PROVIDERS[p].fields
  return {
    clientId: settingsField(s, f.clientId, 'string'),
    clientSecret: f.clientSecret === undefined ? '' : settingsField(s, f.clientSecret, 'string'),
    accessToken: settingsField(s, f.accessToken, 'string'),
    refreshToken: settingsField(s, f.refreshToken, 'string'),
    expiry: settingsField(s, f.expiry, 'number'),
    account: settingsField(s, f.account, 'string'),
  }
}

const isProviderConnected = (s: Settings, p: CloudProviderId): boolean => {
  const t = providerTokens(s, p)
  return t.clientId !== '' && t.refreshToken !== ''
}
const isProviderUploadEnabled = (s: Settings, p: CloudProviderId): boolean =>
  s[PROVIDERS[p].fields.uploadEnabled] === true
const connectedUploadEnabledProviders = (s: Settings): CloudProviderId[] =>
  ALL_PROVIDERS.filter((p) => isProviderConnected(s, p) && isProviderUploadEnabled(s, p))

export const makeCloudUpload = (deps: CloudUploadDeps): CloudUpload => {
  const { getSettings, fetchImpl } = deps
  const controlFetch = withTotalTimeout(fetchImpl, CONTROL_FETCH_TIMEOUT_MS)
  // Resolve each side-effect seam to its live binding unless a test injected one.
  // Internal names avoid colliding with the `ledger`/`now` locals in the drain loop.
  const nowFn = deps.now ?? (() => Date.now())
  const applyUploadOutcome = makeOutcomeApplier(deps.random ?? Math.random)
  const authPaused = new Set<CloudProviderId>()
  const writeSettingsImpl = deps.setSettings ?? setSettings
  const store = deps.ledger ?? jsonStorageStore('local:cloudUploadJobs')
  const folderCacheStore = deps.folderCache ?? jsonStorageStore('local:gdriveFolderCache')
  const rt = deps.runtime ?? defaultRuntimePort(fetchImpl, folderCacheStore)
  const alarms = deps.alarms ?? defaultAlarmPort()
  const badge = deps.badge ?? defaultBadgePort()
  const authFlow = deps.authFlow ?? defaultAuthFlowPort()
  const maxDrainPerPass = deps.maxDrainPerPass ?? MAX_DRAIN_JOBS_PER_PASS

  // Durable local UploadJob ledger (the source of truth) — drained FIFO through a
  // serialized chain like the metadata outbox. Bytes go extension → provider
  // (Drive/Dropbox) directly; nothing here transits Convex. `makeSerialQueue`
  // itself normalizes a rejection to a real `Error` before calling `onError`, so
  // `deps.queueError`'s own `(err: Error) => void` contract needs no wrapper here.
  const uploadQueue = makeSerialQueue(deps.queueError('upload'))
  const storeQueue = makeSerialQueue(deps.queueError('uploadStore'))
  const readLedger = (): Promise<JobLedger> =>
    storeQueue.run(async () => decodeLedger(await store.get()))
  const updateLedger = (update: (ledger: JobLedger) => JobLedger | Promise<JobLedger>) =>
    runSerializedRmw(storeQueue, store, decodeLedger, update)
  const uploadedStore = deps.uploaded ?? jsonStorageStore('local:cloudUploadedKeys')
  let uploadedKeys: ReadonlySet<string> | null = null
  const loadUploaded = async (): Promise<ReadonlySet<string>> => {
    if (uploadedKeys === null)
      uploadedKeys = new Set(
        await storeQueue.run(async () => decodeUploadedKeys(await uploadedStore.get())),
      )
    return uploadedKeys
  }
  const rememberKeys = async (keys: ReadonlyArray<string>): Promise<void> => {
    if (keys.length === 0) return
    const next = await runSerializedRmw(storeQueue, uploadedStore, decodeUploadedKeys, (current) =>
      rememberUploaded(current, keys),
    )
    uploadedKeys = new Set(next)
  }
  const capJobs = (ledger: JobLedger): JobLedger =>
    capLedger(ledger, MAX_TERMINAL_JOBS, uploadedKeys ?? new Set())
  // Last non-skip failure, for the popup's status line (diagnostic; resets on recycle).
  let lastUploadError: string | null = null

  const notifyCloudHistory = deps.onHistoryNotice ?? (() => {})
  const remote =
    deps.remote ??
    makeRemoteUpload({
      getSettings,
      fetchImpl: controlFetch,
      onHistoryNotice: notifyCloudHistory,
    })

  // Acknowledgments survive worker restarts; failed verdicts can recover on retry.
  const notifyCloudHistoryOnce = async (
    settings: Settings,
    ledger: JobLedger,
    mediaId: string,
  ): Promise<void> => {
    const jobs = ledger.filter((job) => job.mediaId === mediaId)
    if (!jobs.some((job) => job.cloudOnly)) return
    const providers = connectedUploadEnabledProviders(settings).filter((provider) =>
      jobs.some((job) => job.provider === provider),
    )
    const verdict = cloudHistoryVerdict(ledger, mediaId, providers)
    if (verdict === null) return
    if (
      jobs.some((job) => job.historyOutcome === 'completed') ||
      jobs.every((job) => job.historyOutcome === verdict)
    )
      return
    await notifyCloudHistory({ mediaId, kind: verdict, at: nowFn() })
    await updateLedger((current) =>
      current.map((job) => (job.mediaId === mediaId ? { ...job, historyOutcome: verdict } : job)),
    )
  }

  // Serialize ALL SW-side cloud settings writes (token refresh / connect /
  // disconnect / folder-id) on one chain so they can't lost-update each other's
  // fields during a concurrent drain (the popup no longer writes token/clientId
  // fields — those flow through messages — so this closes the SW-side races).
  const settingsQueue = makeSerialQueue(deps.queueError('cloudSettings'))
  const writeCloudSettings = (patch: Partial<Settings>): Promise<Settings> =>
    settingsQueue.run(() => writeSettingsImpl(patch))

  const persistAccessToken = (
    p: CloudProviderId,
    accessToken: string,
    expiresAt: number,
  ): Promise<Settings> => {
    const f = PROVIDERS[p].fields
    return writeCloudSettings({ [f.accessToken]: accessToken, [f.expiry]: expiresAt })
  }

  /** A fresh access token for the provider; refresh + persist if near expiry. */
  const ensureAccessToken = async (
    s: Settings,
    p: CloudProviderId,
    nowMs: number,
  ): Promise<string> => {
    const t = providerTokens(s, p)
    if (t.accessToken !== '' && !isTokenExpired(t.expiry, nowMs)) return t.accessToken
    const refreshed = await rt.refreshAccessToken({
      cfg: PROVIDERS[p].oauth,
      clientId: t.clientId,
      clientSecret: t.clientSecret,
      refreshToken: t.refreshToken,
      now: nowMs,
    })
    await persistAccessToken(p, refreshed.accessToken, refreshed.expiresAt)
    return refreshed.accessToken
  }

  /** Persists eligible jobs and returns media IDs whose ledger entries changed before starting uploads. */
  const recordCloudUploads = async (
    settings: Settings,
    items: ReadonlyArray<UploadCandidate>,
  ): Promise<ReadonlyArray<string>> => {
    if (items.length === 0) return []
    let serverAccepted: ReadonlyArray<string> = []
    let serverAttempted = false
    if (hasLiveConvexDrive(settings)) {
      const existing = await readLedger()
      if (items.some(({ item }) => existing.some((job) => job.mediaId === item.id)))
        throw new Error('This media already belongs to the browser upload queue')
      serverAttempted = true
      serverAccepted = await remote.record(settings, items)
    }
    if (!settings.cloudUploadEnabled) return serverAccepted
    const owned = await Promise.all(items.map(({ item }) => remote.owns(item.id)))
    const providers = connectedUploadEnabledProviders(settings)
    if (providers.length === 0) return serverAccepted
    const uploaded = await loadUploaded()
    const now = nowFn()
    const accepted = new Set<string>(serverAccepted)
    await updateLedger((current) => {
      let next = current
      for (let i = 0; i < items.length; i++) {
        const { item, filename } = items[i]!
        const serverOwned = serverAttempted || owned[i]
        const target = cloudTargetFor(item, filename)
        for (const p of providers) {
          if (settings.saveToDisk && uploaded.has(idempotencyKeyFor(item.id, p))) continue
          if (p === 'gdrive' && serverOwned) continue
          const updated = enqueue(
            next,
            {
              mediaId: item.id,
              provider: p,
              url: item.url,
              target,
              cloudOnly: !settings.saveToDisk,
            },
            now,
          )
          if (updated !== next) accepted.add(item.id)
          next = updated
        }
      }
      return next
    })
    uploadQueue.push(() => drainUploadJobs())
    return [...accepted]
  }

  /** Dispatch one job to its provider uploader on the cloud runtime. Drive resolves
   *  (and persists) its app root folder once; Dropbox needs only the access token. */
  const dispatchToProvider = async (
    job: UploadJob,
    accessToken: string,
    settings: Settings,
  ): Promise<UploadOutcome> => {
    const input: UploadInput = { url: job.url, target: job.target }
    if (job.provider === 'gdrive') {
      let rootId = settings.gdriveFolderId
      if (rootId === '') {
        rootId = await rt.resolveDriveRoot(accessToken)
        await writeCloudSettings({ gdriveFolderId: rootId })
      }
      return rt.uploadDrive({ accessToken, rootFolderId: rootId }, input)
    }
    return rt.uploadDropbox(accessToken, input)
  }

  type WireJob = ReturnType<typeof toWireUploadJob>
  interface MirrorBucket {
    readonly deploymentUrl: string
    readonly secret: string
    readonly jobs: Map<string, WireJob>
  }
  const mirrorQueue = makeSerialQueue(deps.queueError('uploadMirror'))
  const pendingMirrors = new Map<string, MirrorBucket>()
  let mirrorTimer: Option.Option<ReturnType<typeof setTimeout>> = Option.none()

  const clearMirrorTimer = (): void => {
    if (Option.isSome(mirrorTimer)) {
      clearTimeout(mirrorTimer.value)
      mirrorTimer = Option.none()
    }
  }

  const flushMirrorBuffer = (): Promise<void> =>
    mirrorQueue.run(async () => {
      clearMirrorTimer()
      if (pendingMirrors.size === 0) return
      const snapshot = [...pendingMirrors.values()]
      pendingMirrors.clear()
      const chunks: Array<{
        readonly deploymentUrl: string
        readonly secret: string
        readonly jobs: ReadonlyArray<WireJob>
      }> = []
      for (const bucket of snapshot) {
        const allJobs = [...bucket.jobs.values()]
        for (let i = 0; i < allJobs.length; i += MIRROR_BATCH_LIMIT) {
          chunks.push({
            deploymentUrl: bucket.deploymentUrl,
            secret: bucket.secret,
            jobs: allJobs.slice(i, i + MIRROR_BATCH_LIMIT),
          })
        }
      }
      await Promise.all(
        chunks.map(async (chunk) => {
          try {
            await rt.mirror(chunk)
          } catch {}
        }),
      )
    })

  /** Best-effort mirror of a job's state to the Convex control plane.
   *  Gated on Cloud Sync config; the local ledger remains authoritative.
   *
   * @see ADR-0013
   */
  const mirrorUploadJob = async (settings: Settings, job: UploadJob): Promise<void> => {
    if (!isSyncConfigured(settings) || settings.cloudDeviceId === '') return
    const wire = toWireUploadJob(job, settings.cloudDeviceId, nowFn())
    const bucketKey = `${settings.convexUrl}\0${settings.convexSyncSecret}`
    let bucket = pendingMirrors.get(bucketKey)
    if (bucket === undefined) {
      bucket = {
        deploymentUrl: settings.convexUrl,
        secret: settings.convexSyncSecret,
        jobs: new Map(),
      }
      pendingMirrors.set(bucketKey, bucket)
    }
    const existing = bucket.jobs.get(wire.jobId)
    if (existing === undefined || wire.at >= existing.at) {
      bucket.jobs.set(wire.jobId, wire)
    }
    if (bucket.jobs.size >= MIRROR_BATCH_LIMIT) {
      await flushMirrorBuffer()
      return
    }
    if (Option.isNone(mirrorTimer)) {
      mirrorTimer = Option.some(
        setTimeout(() => {
          mirrorTimer = Option.none()
          void flushMirrorBuffer()
        }, MIRROR_COALESCE_MS),
      )
    }
  }

  /** Mirror a job the drain moved to a new status without an upload attempt,
   *  and feed a terminal one to the Cloud-only history verdict. */
  const publishMovedJob = async (
    settings: Settings,
    ledger: JobLedger,
    before: UploadJob,
  ): Promise<void> => {
    const moved = ledger.find((j) => j.jobId === before.jobId)
    if (moved === undefined || moved.status === before.status) return
    await mirrorUploadJob(settings, moved)
    if (isTerminal(moved)) await notifyCloudHistoryOnce(await getSettings(), ledger, moved.mediaId)
  }

  /** Arm a durable wake-up at the soonest backoff deadline so failed jobs retry
   *  autonomously even after the SW suspends (setTimeout would not survive). */
  const scheduleUploadWake = async (): Promise<void> => {
    const ledger = await readLedger()
    const now = nowFn()
    const due = ledger
      .filter((j) => !isTerminal(j) && j.attempts < MAX_ATTEMPTS && !authPaused.has(j.provider))
      .map((j) => j.nextAttemptAt)
      .filter((t) => t > now)
    if (due.length > 0) await alarms.create(UPLOAD_ALARM, Math.min(...due))
    else await alarms.clear(UPLOAD_ALARM)
  }

  const failDisconnectedJob = async (
    job: UploadJob,
    settings: Settings,
    now: number,
  ): Promise<void> => {
    const afterFailure = await updateLedger((current) => {
      const c = claim(current, job.jobId, now)
      const failed =
        c.claimed && c.token !== undefined
          ? recordFailure(c.ledger, job.jobId, c.token, now, `${job.provider} disconnected`).ledger
          : c.ledger
      return capJobs(failed)
    })
    lastUploadError = `${PROVIDERS[job.provider].label} is not connected.`
    await publishMovedJob(settings, afterFailure, job)
  }

  const claimJob = async (
    job: UploadJob,
    settings: Settings,
    now: number,
  ): Promise<number | undefined> => {
    let leaseToken: number | undefined
    const afterClaim = await updateLedger((current) => {
      const c = claim(current, job.jobId, now)
      leaseToken = c.claimed ? c.token : undefined
      return capJobs(c.ledger)
    })
    if (leaseToken === undefined) await publishMovedJob(settings, afterClaim, job)
    return leaseToken
  }

  const runClaimedJob = async (
    job: UploadJob,
    leaseToken: number,
    currentSettings: Settings,
    now: number,
  ): Promise<{ readonly settings: Settings; readonly outcome: UploadOutcome } | null> => {
    let accessToken = ''
    let tokenFailure: string | null = null
    try {
      accessToken = await ensureAccessToken(currentSettings, job.provider, now)
    } catch (err) {
      const reason = errorReason(err instanceof Error ? err : String(err))
      if (AUTH_REVOKED.test(reason)) {
        authPaused.add(job.provider)
        await updateLedger(
          (current) => releaseClaim(current, job.jobId, leaseToken, nowFn(), reason).ledger,
        )
        lastUploadError = classifyUploadError(reason)
        return null
      }
      tokenFailure = reason
    }

    let nextSettings = currentSettings
    let outcome: UploadOutcome
    if (tokenFailure !== null) {
      outcome = { kind: 'failure', reason: tokenFailure }
    } else {
      try {
        nextSettings = await getSettings() // re-read after a possible token write
        outcome = await dispatchToProvider(job, accessToken, nextSettings)
      } catch (err) {
        const narrowed = err instanceof Error ? err : String(err)
        outcome = isCloudHttpError(narrowed)
          ? cloudHttpErrorToOutcome(narrowed)
          : { kind: 'failure', reason: errorReason(narrowed) }
      }
    }

    if (outcome.kind === 'failure' && outcome.status === 401) {
      await persistAccessToken(job.provider, '', 0)
      nextSettings = await getSettings()
      outcome = { ...outcome, transient: true }
    }

    return { settings: nextSettings, outcome }
  }

  const settleClaimedJob = async (
    job: UploadJob,
    leaseToken: number,
    currentSettings: Settings,
    outcome: UploadOutcome,
  ): Promise<void> => {
    const tnow = nowFn()
    let settled: UploadJob | undefined
    const settledLedger = await updateLedger((current) => {
      const applied = applyUploadOutcome(current, job.jobId, leaseToken, tnow, outcome)
      settled = applied.settled
      return capJobs(applied.ledger)
    })
    if (settled !== undefined && settled.status === 'succeeded')
      await rememberKeys([settled.idempotencyKey])
    if (outcome.kind === 'failure') {
      lastUploadError = classifyUploadError(outcome.reason, outcome.status)
    }
    if (settled !== undefined) await mirrorUploadJob(currentSettings, settled)
    // Cloud-only: a terminal settle is a Download History terminal.
    if (settled !== undefined && isTerminal(settled))
      await notifyCloudHistoryOnce(await getSettings(), settledLedger, settled.mediaId)
  }

  /** Drain ready upload jobs FIFO: claim (persist the lease) → upload → record the
   *  outcome → persist (capped) → mirror. Each job has independent backoff, so one
   *  failure never stops the others. On guard exhaustion it re-kicks itself; on a
   *  natural drain it arms a backoff alarm so retries fire without a new download. */
  const drainUploadJobs = async (): Promise<void> => {
    let settings = await getSettings()
    if (!settings.cloudUploadEnabled) return
    await loadUploaded()
    let ranOut = false
    try {
      // oxlint-disable no-await-in-loop -- FIFO: each job is processed sequentially
      for (let guard = 0; guard < maxDrainPerPass; guard += 1) {
        const now = nowFn()
        const ledger = await readLedger()
        const job = readyJobs(ledger, now).find((candidate) => !authPaused.has(candidate.provider))
        if (job === undefined) {
          if (capJobs(ledger) !== ledger) await updateLedger((current) => capJobs(current))
          ranOut = true
          break
        }

        // Provider disconnected mid-flight: fail the job so it backs off → dies,
        // rather than spinning forever as perpetually-ready.
        if (!isProviderConnected(settings, job.provider)) {
          await failDisconnectedJob(job, settings, now)
          continue
        }

        const leaseToken = await claimJob(job, settings, now)
        if (leaseToken === undefined) continue

        const executed = await runClaimedJob(job, leaseToken, settings, now)
        if (executed === null) continue
        settings = executed.settings
        await settleClaimedJob(job, leaseToken, settings, executed.outcome)
      }
      // oxlint-enable no-await-in-loop
    } finally {
      await flushMirrorBuffer()
    }

    if (!ranOut) {
      // Guard hit with work likely remaining — continue on a fresh serialized task.
      uploadQueue.push(() => drainUploadJobs())
      return
    }
    // Nothing ready now: arm a wake-up for the soonest backoff deadline (if any),
    // and reflect any permanently-failed uploads on the toolbar badge.
    await scheduleUploadWake()
    await refreshUploadBadge()
  }

  /** Run the PKCE OAuth flow for a provider in the SW (survives the popup closing),
   *  then persist the tokens. Returns a popup-facing result. */
  const runOAuthConnect = async (
    provider: CloudProviderId,
    clientIdArg: string,
    clientSecretArg?: string,
  ): Promise<{ ok: boolean; detail: string; account?: string }> => {
    const settings = await getSettings()
    // The panel sends the typed credentials with the request (it never writes the
    // settings blob itself — single-writer, ADR-0005); fall back to stored ones.
    const stored = providerTokens(settings, provider)
    const clientId = clientIdArg !== '' ? clientIdArg : stored.clientId
    // Empty for Dropbox: its record declares no `clientSecret` field, so `stored`
    // reads '' and `withClientSecret` drops the param entirely.
    const clientSecret =
      clientSecretArg !== undefined && clientSecretArg !== ''
        ? clientSecretArg
        : stored.clientSecret
    if (clientId === '')
      return { ok: false, detail: `Enter the ${PROVIDERS[provider].label} client ID first.` }
    try {
      const cfg = PROVIDERS[provider].oauth
      const redirectUri = authFlow.getRedirectUrl()
      const verifier = generateCodeVerifier()
      const challenge = await computeCodeChallenge(verifier)
      const state = randomState()
      const authUrl = buildAuthUrl(cfg, { clientId, redirectUri, codeChallenge: challenge, state })
      const redirect = await authFlow.launchFlow(authUrl)
      if (redirect === undefined || redirect === '')
        return { ok: false, detail: 'Authorization was cancelled.' }
      const { code } = parseAuthRedirect(redirect, state)
      const tokens = await rt.exchangeCode({
        cfg,
        clientId,
        clientSecret,
        code,
        codeVerifier: verifier,
        redirectUri,
        now: nowFn(),
      })
      const f = PROVIDERS[provider].fields
      await writeCloudSettings({
        [f.clientId]: clientId,
        // Persisted so the token REFRESH an hour later still has it — Google
        // demands the secret on every grant, not only the first.
        ...(f.clientSecret !== undefined && { [f.clientSecret]: clientSecret }),
        [f.accessToken]: tokens.accessToken,
        [f.refreshToken]: tokens.refreshToken,
        [f.expiry]: tokens.expiresAt,
        [f.account]: tokens.account ?? '',
      })
      authPaused.delete(provider)
      uploadQueue.push(() => drainUploadJobs())
      return {
        ok: true,
        detail: `Connected ${PROVIDERS[provider].label}.`,
        ...(tokens.account !== undefined && { account: tokens.account }),
      }
    } catch (err) {
      return {
        ok: false,
        detail: classifyUploadError(err instanceof Error ? err.message : String(err)),
      }
    }
  }

  const disconnectProvider = async (provider: CloudProviderId): Promise<{ ok: boolean }> => {
    if (provider === 'gdrive' && (await getSettings()).convexDriveConnected) {
      await remote.disconnect()
      await writeCloudSettings({ convexDriveConnected: false })
    }
    // Best-effort revoke the grant at the provider BEFORE clearing local tokens, so
    // disconnect actually withdraws access (not just a local wipe). Never blocks.
    const t = providerTokens(await getSettings(), provider)
    await revokeViaRecipe(
      PROVIDERS[provider].revoke,
      { accessToken: t.accessToken, refreshToken: t.refreshToken },
      controlFetch,
    )
    const f = PROVIDERS[provider].fields
    // gdrive-ONLY: clearing folderId forces a fresh root-folder resolution on the
    // next connect. Dropbox has no such field, so `f.folderId` is undefined for it
    // and the spread contributes nothing — Dropbox must NOT clear folderId.
    await writeCloudSettings({
      [f.accessToken]: '',
      [f.refreshToken]: '',
      [f.expiry]: 0,
      [f.account]: '',
      ...('folderId' in f && { [f.folderId]: '' }),
    })
    if (provider === 'gdrive') {
      if (rt.clearDriveFolderCache) await rt.clearDriveFolderCache()
      else await folderCacheStore.set(null)
    }
    return { ok: true }
  }

  const cloudUploadStatus = async (): Promise<CloudUploadStatus> => {
    let relayError: string | null = null
    try {
      await remote.reconcile()
    } catch {
      relayError =
        'Accepted server status is unavailable. Check the original deployment, permission, and shared secret.'
    }
    const ledger = await readLedger()
    const local = summarize(ledger)
    const server = await remote.summary()
    return {
      summary: {
        pending: local.pending + server.pending,
        uploading: local.uploading + server.uploading,
        succeeded: local.succeeded + server.succeeded,
        failed: local.failed + server.failed,
        dead: local.dead + server.dead,
        skipped: local.skipped + server.skipped,
      },
      lastError: relayError ?? lastUploadError,
    }
  }

  const retryDeadUploads = async (): Promise<{ ok: boolean }> => {
    await remote.retry()
    uploadQueue.push(async () => {
      const now = nowFn()
      await updateLedger((current) => {
        let next = current
        for (const j of next) {
          if (j.status === 'dead' || j.status === 'failed')
            next = retryUploadJob(next, j.jobId, now).ledger
        }
        return next
      })
      await drainUploadJobs()
    })
    return { ok: true }
  }

  const reconcileCloudOnlyHistory = (): Promise<void> =>
    uploadQueue.run(async () => {
      let relayFailure: Error | null = null
      try {
        await remote.reconcile()
      } catch (error) {
        relayFailure = error instanceof Error ? error : new Error(String(error))
      }
      const settings = await getSettings()
      const ledger = await readLedger()
      const mediaIds = [
        ...new Set(
          ledger.filter((job) => job.cloudOnly && isTerminal(job)).map((job) => job.mediaId),
        ),
      ]
      await Promise.all(
        mediaIds.map((mediaId) => notifyCloudHistoryOnce(settings, ledger, mediaId)),
      )
      if (relayFailure !== null) throw relayFailure
    })

  /** Reflect permanently-failed (dead) uploads on the toolbar badge so the user
   *  notices without opening the popup — restrained, no notifications permission. */
  const refreshUploadBadge = async (): Promise<void> => {
    const dead = (await readLedger()).reduce((n, j) => (j.status === 'dead' ? n + 1 : n), 0)
    try {
      await badge.set(dead > 0 ? String(dead) : '')
      if (dead > 0) await badge.setColor('#dc2626')
    } catch {
      /* the action API may be unavailable in some contexts */
    }
  }

  /** Enqueue cloud uploads for already-downloaded media, from the durable history
   *  store — the "sync my existing library" path. Reports the count immediately;
   *  the drain runs in the background so the popup gets a fast reply. */
  const backfillCloudUploads = async (): Promise<{
    ok: boolean
    queued: number
    detail: string
  }> => {
    const settings = await getSettings()
    if (settings.convexDriveConnected)
      return { ok: false, queued: 0, detail: 'Backfill is unavailable in the Convex experiment.' }
    if (!settings.cloudUploadEnabled)
      return { ok: false, queued: 0, detail: 'Turn on Cloud upload first.' }
    const providers = connectedUploadEnabledProviders(settings)
    if (providers.length === 0)
      return { ok: false, queued: 0, detail: 'Connect Google Drive or Dropbox first.' }
    const candidates = (await deps.getBackfillRecords()).filter((r) => r.media.url !== '')
    const remoteOwned = await Promise.all(candidates.map((record) => remote.owns(record.requestId)))
    const records = candidates.filter((_, index) => !remoteOwned[index])
    if (records.length === 0)
      return {
        ok: false,
        queued: 0,
        detail: 'No past downloads on record — turn on Download history to capture them.',
      }
    // Enqueue on the serial chain and await just that step; the queue already
    // orders the work, so no hand-rolled Promise is needed. `.catch(() => 0)`
    // preserves never-reject behavior (an enqueue failure is surfaced via the
    // queue's onError observer), so the reply still lands.
    const uploaded = await loadUploaded()
    const now = nowFn()
    let queued = 0
    try {
      await updateLedger((current) => {
        let next = current
        for (const r of records) {
          const target = cloudTargetFor(r.media, r.filename)
          for (const p of providers) {
            if (uploaded.has(idempotencyKeyFor(r.requestId, p))) continue
            next = enqueue(
              next,
              { mediaId: r.requestId, provider: p, url: r.media.url, target },
              now,
            )
          }
        }
        queued = next.length - current.length
        return next
      })
    } catch {
      queued = 0
    }
    uploadQueue.push(() => drainUploadJobs()) // drain in the background; don't block the reply
    return {
      ok: true,
      queued,
      detail:
        queued > 0
          ? `Queued ${queued} upload${queued === 1 ? '' : 's'} from past downloads.`
          : 'Past downloads are already uploaded or queued.',
    }
  }

  const resumeOnBoot = (): void => {
    uploadQueue.push(async () => {
      await loadUploaded()
      const ledger = await readLedger()
      await rememberKeys(
        ledger.filter((job) => job.status === 'succeeded').map((job) => job.idempotencyKey),
      )
      await updateLedger((current) => capJobs(current))
      await drainUploadJobs()
    })
  }

  const clearUploadBadge = (): void => {
    void badge.set('').catch(() => {})
  }

  return {
    relayBudget: remote.budget,
    remoteOwns: remote.owns,
    relayProbe: remote.probe,
    relaySetup: remote.setup,
    setRelayControl: remote.control,
    uploadQueue,
    drainUploadJobs,
    recordCloudUploads,
    runOAuthConnect,
    disconnectProvider,
    cloudUploadStatus,
    retryDeadUploads,
    reconcileCloudOnlyHistory,
    backfillCloudUploads,
    resumeOnBoot,
    clearUploadBadge,
    uploadAlarm: UPLOAD_ALARM,
  }
}
