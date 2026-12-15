import { MAX_TEE_BODY_BYTES, utf8ByteLengthAtMost } from '@/packages/kernel/tee-limits'
import type { JsonValue } from '@/packages/schema'
import { isJsonObject, isJsonString } from '../json-predicates'
import { isGraphqlMediaUrl } from './tracked-response'

const REQUEST_RE =
  /kind:\s*0,\s*requestId:\s*(\d+),\s*key:\s*"(?:[^"\\]|\\.)*",\s*name:\s*"([^"]+)"/g
const RESULT_RE =
  /kind:\s*1,\s*requestId:\s*(\d+),\s*key:\s*"(?:[^"\\]|\\.)*",\s*result:\s*\$R\[\d+\]\s*=\s*\{\s*kind:\s*"Result\.Ok",\s*value:\s*("(?:[^"\\]|\\.)*")/g

/**
 * Extracts the Relay results x-web streams into its server-rendered scripts, for
 * media-bearing operations only. Each `path` is a synthetic
 * `/graphql/inline/<operation>` that the tracked-response matcher accepts, and
 * each `body` is deduplicated, size-capped, and parses to a JSON object.
 *
 * @see ADR-0024
 */
export function xInlineDataPayloads(
  scripts: ArrayLike<Pick<HTMLScriptElement, 'textContent'>>,
): { path: string; body: string }[] {
  const operations = new Map<string, string>()
  for (const script of Array.from(scripts)) {
    for (const match of (script.textContent ?? '').matchAll(REQUEST_RE)) {
      if (match[1] && match[2]) operations.set(match[1], match[2])
    }
  }
  const out: { path: string; body: string }[] = []
  const seen = new Set<string>()
  for (const script of Array.from(scripts)) {
    for (const match of (script.textContent ?? '').matchAll(RESULT_RE)) {
      const operation = operations.get(match[1] ?? '')
      const path = `/graphql/inline/${operation ?? ''}`
      if (!isGraphqlMediaUrl(path) || !match[2]) continue
      try {
        const body: JsonValue = JSON.parse(match[2])
        if (
          !isJsonString(body) ||
          seen.has(body) ||
          !utf8ByteLengthAtMost(body, MAX_TEE_BODY_BYTES)
        )
          continue
        const parsed: JsonValue = JSON.parse(body)
        if (!isJsonObject(parsed)) continue
        seen.add(body)
        out.push({ path, body })
      } catch {
        // A result still streaming at replay time is cut mid-string; the load-time replay sees it whole.
      }
    }
  }
  return out
}
