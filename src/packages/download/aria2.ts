import { Cause, Effect, Layer, Option } from 'effect'
import { FetchService } from '@/packages/kernel/fetch-service'
import { DownloadError, Aria2RpcError } from './lib/errors'
import { errorReason } from '@/packages/kernel/error'
import type { DownloadStrategy, SaveRequest } from './strategy'
import { type JsonObject, type JsonValue, isJsonObject } from '@/packages/schema'

/** Narrow one field of a parsed JSON-RPC response to a string/number.
 *  `| undefined` because every property read off a `JsonObject` index
 *  signature can be absent (`noUncheckedIndexedAccess`) — a missing key is
 *  exactly as untrustworthy as a present-but-wrong-shaped one. */
const isJsonString = (value: JsonValue | undefined): value is string => typeof value === 'string'
const isJsonNumber = (value: JsonValue | undefined): value is number => typeof value === 'number'

export interface Aria2BatchItem {
  readonly urls: ReadonlyArray<string>
  readonly options: Record<string, string>
}

/** Minimal port over aria2's JSON-RPC `aria2.addUri`; resolves to the new gid.
 *  Reads the shared `FetchService` from `R` — no `fetchImpl` thread.
 *
 * @see ADR-0017
 */
export interface Aria2RpcPort {
  readonly addUri: (
    urls: ReadonlyArray<string>,
    options: Record<string, string>,
  ) => Effect.Effect<string, Aria2RpcError, FetchService>
  readonly addUris?: (
    items: ReadonlyArray<Aria2BatchItem>,
  ) => Effect.Effect<ReadonlyArray<string>, Aria2RpcError, FetchService>
}

/** Tunables for the aria2 backend. `split` drives parallel connections per file. */
export interface Aria2Options {
  readonly dir?: string
  readonly split: number
}

/**
 * Chrome match-pattern for an aria2 RPC URL's origin, suitable for a runtime
 * `permissions.request({ origins })` call. Host-only — match patterns omit the
 * port (`http://localhost:6800/jsonrpc` → `http://localhost/*`). None if the URL
 * is unparseable.
 */
export function aria2OriginPattern(rpcUrl: string): Option.Option<string> {
  try {
    const u = new URL(rpcUrl)
    return Option.some(`${u.protocol}//${u.hostname}/*`)
  } catch {
    return Option.none()
  }
}

/** The literal `addUri` options this module ever sends. A `type` alias — not an
 *  `interface` — so it satisfies {@link Aria2RpcPort}'s `Record<string, string>`
 *  parameter structurally, the same way a fresh object literal would. */
export type Aria2AddUriOptions = {
  readonly out: string
  readonly split: string
  readonly 'max-connection-per-server': string
  readonly dir?: string
}

/**
 * Translate a SaveRequest into aria2 options. `out` is the path relative to
 * `dir`, so subfolders in `req.filename` are preserved. `dir` is omitted when
 * empty so aria2 falls back to its configured default download directory.
 */
export function buildAria2Options(req: SaveRequest, opts: Aria2Options): Aria2AddUriOptions {
  return {
    out: req.filename,
    split: String(opts.split),
    'max-connection-per-server': String(opts.split),
    ...(opts.dir && { dir: opts.dir }),
  }
}

/** The JSON-RPC 2.0 envelope {@link buildJsonRpcBody} assembles. */
export type Aria2JsonRpcBody = {
  readonly jsonrpc: '2.0'
  readonly id: string
  readonly method: string
  readonly params: ReadonlyArray<unknown>
}

/**
 * Assemble a JSON-RPC 2.0 request envelope. The `token:<secret>` auth param is
 * prepended only when a secret is configured (aria2 omits it when unguarded).
 */
export function buildJsonRpcBody(
  method: string,
  params: ReadonlyArray<unknown>,
  secret: string,
  id = 'xmd',
): Aria2JsonRpcBody {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: secret ? ['token:' + secret, ...params] : [...params],
  }
}

/**
 * aria2 strategy (opt-in): hand the URL to a running aria2c daemon over
 * JSON-RPC. The port reads `FetchService` from `R`; this strategy provides it
 * once at construction (the composition edge), so `save` stays `R = never` and
 * satisfies {@link DownloadStrategy} like the other strategies.
 */
export function makeAria2Strategy(
  port: Aria2RpcPort,
  opts: Aria2Options,
  fetch: Layer.Layer<FetchService>,
): DownloadStrategy {
  return {
    save: (req) =>
      port.addUri([req.url], buildAria2Options(req, opts)).pipe(
        Effect.map((gid) => ({ kind: 'aria2' as const, gid })),
        Effect.catchCause((cause) => {
          const squashed = Cause.squash(cause)
          const reason = squashed instanceof Error ? squashed : String(squashed)
          return new DownloadError({ id: req.id, reason: errorReason(reason) })
        }),
        Effect.provide(fetch),
      ),
  }
}

const MALFORMED_JSON_RPC = 'aria2: malformed JSON-RPC response'

const rpcErrorFrom = (error: JsonObject): Aria2RpcError => {
  const { message, code } = error
  return new Aria2RpcError({
    message: isJsonString(message) ? message : `aria2 error ${isJsonNumber(code) ? code : '?'}`,
    ...(isJsonNumber(code) && { code }),
  })
}

const readRpcResult = (body: JsonObject): Effect.Effect<string, Aria2RpcError> => {
  if (body.error !== undefined && isJsonObject(body.error)) {
    return Effect.fail(rpcErrorFrom(body.error))
  }
  if (!isJsonString(body.result)) {
    return Effect.fail(new Aria2RpcError({ message: MALFORMED_JSON_RPC }))
  }
  return Effect.succeed(body.result)
}

/** Build an Aria2RpcPort backed by HTTP JSON-RPC against a running aria2c. */
export function makeAria2RpcPort(cfg: {
  readonly rpcUrl: string
  readonly secret: string
}): Required<Aria2RpcPort> {
  const postRpc = (payload: string): Effect.Effect<JsonValue, Aria2RpcError, FetchService> =>
    Effect.gen(function* () {
      const http = yield* FetchService
      const res = yield* http
        .fetch(cfg.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        })
        .pipe(Effect.catchTag('FetchError', (e) => new Aria2RpcError({ message: e.message })))
      return yield* Effect.tryPromise({
        try: (): Promise<JsonValue> => res.json(),
        catch: () => new Aria2RpcError({ message: MALFORMED_JSON_RPC }),
      })
    })

  const addUri: Aria2RpcPort['addUri'] = (urls, options) =>
    Effect.gen(function* () {
      const body = yield* postRpc(
        JSON.stringify(buildJsonRpcBody('aria2.addUri', [urls, options], cfg.secret)),
      )
      if (!isJsonObject(body)) return yield* new Aria2RpcError({ message: MALFORMED_JSON_RPC })
      return yield* readRpcResult(body)
    })

  const addUris: NonNullable<Aria2RpcPort['addUris']> = (items) =>
    Effect.gen(function* () {
      if (items.length === 0) return []
      if (items.length === 1) {
        const only = items[0]!
        const gid = yield* addUri(only.urls, only.options)
        return [gid]
      }
      const requests = items.map((item, idx) =>
        buildJsonRpcBody('aria2.addUri', [item.urls, item.options], cfg.secret, `xmd-${idx}`),
      )
      const body = yield* postRpc(JSON.stringify(requests))
      if (!Array.isArray(body)) {
        if (isJsonObject(body) && body.error !== undefined && isJsonObject(body.error)) {
          return yield* rpcErrorFrom(body.error)
        }
        return yield* new Aria2RpcError({ message: MALFORMED_JSON_RPC })
      }
      const byId = new Map<string, string>()
      for (const entry of body) {
        if (!isJsonObject(entry)) return yield* new Aria2RpcError({ message: MALFORMED_JSON_RPC })
        const gid = yield* readRpcResult(entry)
        if (!isJsonString(entry.id))
          return yield* new Aria2RpcError({ message: MALFORMED_JSON_RPC })
        byId.set(entry.id, gid)
      }
      const gids: string[] = []
      for (let i = 0; i < items.length; i += 1) {
        const gid = byId.get(`xmd-${i}`)
        if (gid === undefined) return yield* new Aria2RpcError({ message: MALFORMED_JSON_RPC })
        gids.push(gid)
      }
      return gids
    })

  return { addUri, addUris }
}
