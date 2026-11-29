import { Option } from 'effect'
import { TWEET_ARTICLE_SEL, ownsTweetElement } from '../../../packages/clear/clearer'
import { resolveTweetMedia, upgradePhotoUrl } from '../../../packages/resolver'
import type { JsonValue, MediaItem } from '@/packages/schema'
import {
  mediaKeyFromUrl,
  isGrabbablePhotoUrl,
  isGrabbableMediaPreviewUrl,
  extFromImgUrl,
  videoPosterUrl,
  STATUS_LINK_SEL,
  VIDEO_PLAYER_SEL,
} from './dom'
import { forEachTweetNode } from './walk'

export { forEachTweetNode, findAuthor, NESTED_TWEET_KEYS, type Author } from './walk'

/** Host-match patterns for X tabs — the single source of truth used by the
 *  manifest content-script globs and `browser.tabs.query`. */
export const X_HOST_MATCH = ['*://x.com/*', '*://twitter.com/*'] as const

/** Whether a URL is an x.com / twitter.com page. */
export const isXUrl = (url: string): boolean => /https?:\/\/(x|twitter)\.com\//.test(url)

/**
 * Extract MediaItems from a captured X GraphQL response by visiting every tweet
 * node via the shared {@link forEachTweetNode} traversal (one walk, one identity
 * authority) and resolving each node's `legacy.extended_entities.media`. Nodes
 * with no media or no id contribute nothing; tweetIds are de-duplicated.
 */
export function detectFromJson(json: JsonValue): MediaItem[] {
  const out: MediaItem[] = []
  const seen = new Set<string>()
  forEachTweetNode(json, ({ tweetId, handle, mediaRaw }) => {
    if (mediaRaw.length === 0 || tweetId === '' || seen.has(tweetId)) return
    seen.add(tweetId)
    out.push(...resolveTweetMedia({ tweetId, handle, media: mediaRaw }))
  })
  return out
}

/** X's internal permalinks `/i/web/status/{id}` and `/i/status/{id}` — no author. */
const I_STATUS_RE = /\/i\/(?:web\/)?status\/(\d+)(?:\/photo\/(\d+))?/
/** A real author permalink `/{handle}/status/{id}` (+ optional `/photo/{n}`). The
 *  handle charset (X's `\w{1,15}`) stops `/i/web/status/` capturing `web` as one. */
const STATUS_RE = /\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/photo\/(\d+))?/

interface TweetContext {
  readonly handle: string
  readonly tweetId: string
  /** 1-based `/photo/{n}` mapped to a 0-based index, when the path carries one. */
  readonly index?: number
}

function contextFromPath(path: string): TweetContext | null {
  const i = I_STATUS_RE.exec(path)
  if (i) {
    const base: TweetContext = { handle: '', tweetId: i[1]! }
    return i[2] ? { ...base, index: Math.max(0, Number(i[2]) - 1) } : base
  }
  const m = STATUS_RE.exec(path)
  if (!m) return null
  const base: TweetContext = { handle: m[1]!, tweetId: m[2]! }
  return m[3] ? { ...base, index: Math.max(0, Number(m[3]) - 1) } : base
}

const linkContext = (a: Element | null): TweetContext | null =>
  /* v8 ignore start -- `a` always matches `a[href*="/status/"]`, so getAttribute('href') is never null */
  a ? contextFromPath(a.getAttribute('href') ?? '') : null
/* v8 ignore stop */

/** First status link with a real author, else the first author-less (`/i/`) link. */
function contextFromArticle(article: Element): TweetContext | null {
  let fallback: TweetContext | null = null
  for (const a of article.querySelectorAll(STATUS_LINK_SEL)) {
    if (!ownsTweetElement(article, a)) continue
    /* v8 ignore next -- `a` matches `a[href*="/status/"]`, so getAttribute('href') is never null */
    const ctx = contextFromPath(a.getAttribute('href') ?? '')
    if (ctx?.handle) return ctx
    fallback ??= ctx
  }
  return fallback
}

/**
 * The tweetId of the tweet article containing `el`, via the same article-link
 * walk the hover resolver trusts. The keyboard (`d d`) counterpart to hover
 * resolution: X's j/k cursor names an article, not a media element, so the
 * whole-post hotkey anchors identity here. Null outside an article or when the
 * article carries no status link.
 */
export function tweetIdFromArticle(el: Element): string | null {
  const article = el.closest(TWEET_ARTICLE_SEL)
  return (article ? contextFromArticle(article)?.tweetId : null) ?? null
}

/**
 * The tweet article X's native j/k cursor currently points at, using the
 * recipe verified in the sibling Lasso extension: `[aria-activedescendant]` →
 * `getElementById` → closest (or descendant) article, then
 * `document.activeElement`'s article, then `article:focus-within`. Re-queries
 * on EVERY call and never caches nodes — X's timeline is virtualized and
 * recycles elements between reads.
 */
export function focusedTweetArticle(doc: Document): Element | null {
  const activeId = doc
    .querySelector('[aria-activedescendant]')
    ?.getAttribute('aria-activedescendant')
  if (activeId) {
    const node = doc.getElementById(activeId)
    const tweet = node?.closest(TWEET_ARTICLE_SEL) ?? node?.querySelector(TWEET_ARTICLE_SEL) ?? null
    if (tweet) return tweet
  }
  const fromActive = doc.activeElement?.closest(TWEET_ARTICLE_SEL)
  if (fromActive) return fromActive
  return doc.querySelector(
    TWEET_ARTICLE_SEL.split(',')
      .map((selector) => `${selector.trim()}:focus-within`)
      .join(','),
  )
}

/**
 * Three-tier tweet context for a hovered photo `<img>`: its OWN
 * `/status/.../photo/{n}` anchor (most specific, carries the exact index), else
 * the enclosing article's permalink, else the page `pathname`. Returns null for a
 * photo inside X's anchor-less quote preview card (`div[role="link"]` scoped to
 * the article): that media belongs to the quoted tweet, whose id appears nowhere
 * in the subtree, so the caller falls through to the media-key identity rather
 * than mis-attribute it to the outer tweet or the page permalink.
 */
function resolveTweetContext(
  img: HTMLImageElement,
  article: Element | null,
  pathname: string,
): TweetContext | null {
  const own = linkContext(Option.getOrNull(photoAnchor(img, Option.fromNullishOr(article))))
  if (own) return own
  const quoteCard = article ? img.closest('div[role="link"]') : null
  const quote = quoteCard && article!.contains(quoteCard) ? quoteCard : null
  if (quote && quote !== article) return null
  return (article ? contextFromArticle(article) : null) ?? contextFromPath(pathname)
}

function photoAnchor(
  img: HTMLImageElement,
  article: Option.Option<Element>,
): Option.Option<Element> {
  const closest = img.closest(STATUS_LINK_SEL)
  if (closest) return Option.some(closest)
  if (Option.isNone(article)) return Option.none()
  // x-web renders the photo `<img>` as a sibling of its `/photo/{n}` anchor, not
  // inside it: climb to the smallest container holding exactly one of each.
  let container = img.parentElement
  while (container && container !== article.value) {
    const photos = container.querySelectorAll('img[src*="pbs.twimg.com/media/"]')
    const anchors = container.querySelectorAll('a[href*="/photo/"]')
    if (photos.length === 1 && anchors.length === 1) return Option.fromNullishOr(anchors[0])
    container = container.parentElement
  }
  return Option.none()
}
/** Position of `img` among the article's grabbable photos sharing `tweetId`
 *  (or 0). The DOM-order fallback index when no `/photo/{n}` ordinal is known. */
function photoIndexInArticle(
  article: Element,
  img: HTMLImageElement,
  tweetId: string | undefined,
): number {
  const photos = Array.from(article.querySelectorAll('img')).filter((el) => {
    if (!isGrabbablePhotoUrl(el.currentSrc || el.src)) return false
    if (!ownsTweetElement(article, el)) return false
    const elCtx = linkContext(Option.getOrNull(photoAnchor(el, Option.some(article))))
    return (elCtx?.tweetId ?? tweetId) === tweetId
  })
  const pos = photos.indexOf(img)
  /* v8 ignore next -- the hovered img always passes the same filter, so it is always found (pos >= 0) */
  return pos >= 0 ? pos : 0
}

/**
 * Resolve one hovered `<img>` into a single Original-quality photo Media Item —
 * the Quick Grab unit — or `null` if it isn't a grabbable X photo.
 *
 * Quality reuses {@link upgradePhotoUrl} (forces `name=orig`). Tweet context for
 * the filename comes from {@link resolveTweetContext} (own anchor, else article,
 * else page `pathname`); failing that, the media key stands in as the tweetId so
 * `renderFilename` still yields a valid relative path. `index` is the photo's
 * position among the tweet's grabbable images, or the `/photo/{n}` ordinal when
 * the path provides one.
 */
export function resolveImageElement(img: HTMLImageElement, pathname = ''): MediaItem | null {
  const src = img.currentSrc || img.src
  if (!isGrabbablePhotoUrl(src)) return null
  const key = mediaKeyFromUrl(src)
  if (!key) return null

  const article = img.closest(TWEET_ARTICLE_SEL)
  const ctx = resolveTweetContext(img, article, pathname)
  const index = ctx?.index ?? (article ? photoIndexInArticle(article, img, ctx?.tweetId) : 0)

  const tweetId = ctx?.tweetId ?? key
  // Ext follows the UPGRADED url: `upgradePhotoUrl` rewrites webp renditions to
  // jpg originals, and the saved file's extension must match what's fetched.
  const url = upgradePhotoUrl(src)
  return {
    // Identity is the media key, so this photo is the SAME item whether the tee,
    // syndication, or this DOM resolver surfaced it (ADR-0016). `postId`/`index`
    // still drive the filename.
    id: key,
    platform: 'x',
    postId: tweetId,
    author: ctx?.handle ?? '',
    type: 'photo',
    url,
    ext: extFromImgUrl(url),
    index,
  }
}

/** Resolve rendered X photo images already present in a timeline/list DOM. */
export function detectRenderedImageElements(root: ParentNode, pathname = ''): MediaItem[] {
  const out: MediaItem[] = []
  const seen = new Set<string>()
  for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
    const item = resolveImageElement(img, pathname)
    /* v8 ignore next -- item.url is always a grabbable /media/ photo with a valid key, so the `?? item.id` arm is dead */
    const key = item ? (mediaKeyFromUrl(item.url) ?? item.id) : null
    if (!item || !key || seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * Resolve one hovered media element into its Media Item for the Overlay fast paths
 * (Quick Grab / per-item badge). The tee-detected map (media-key → item, populated
 * from captured GraphQL) is authoritative: a hovered `<video>` has no DOM-derivable
 * URL, so it resolves ONLY through the tee, and even a photo prefers the tee item
 * (richer provenance) over DOM resolution. When the key is unknown, an `<img>`
 * falls back to {@link resolveImageElement} (Original-quality photo) and anything
 * else yields `null`.
 */
export function resolveHoverItem(
  element: Element,
  key: string,
  detected: ReadonlyMap<string, MediaItem>,
  pathname = '',
): MediaItem | null {
  const teed = detected.get(key)
  if (teed !== undefined) return teed
  if (element instanceof HTMLImageElement) return resolveImageElement(element, pathname)
  return null
}

/**
 * Whether {@link resolveHoverItem} would yield an item — the cheap predicate the
 * overlay gates badge/Quick-Grab rendering on (it runs on every hover), so a badge
 * never flashes on hover then vanishes on click. True when the tee knows the key,
 * or the element is a grabbable photo `<img>`. Mirrors {@link resolveImageElement}'s
 * own URL gate rather than calling it: a full resolve (article walk + photo-index
 * scan) is wasted work on a mousemove hot path when only the yes/no is needed.
 */
export function canResolveHoverItem(
  element: Element,
  key: string,
  detected: ReadonlyMap<string, MediaItem>,
): boolean {
  if (detected.has(key)) return true
  return (
    element instanceof HTMLImageElement && isGrabbablePhotoUrl(element.currentSrc || element.src)
  )
}

/** The grabbable poster url for a rendered X video player — via its hidden
 *  `<video>` if present, else the `…_video_thumb…` `<img>` X paints in the same
 *  container before the player mounts. Null when neither yields a twimg preview. */
function playerPosterUrl(player: Element): string | null {
  const video = player.querySelector('video')
  if (video) return videoPosterUrl(video)
  const img = player.querySelector<HTMLImageElement>(
    'img[src*="_video_thumb"], img[srcset*="_video_thumb"]',
  )
  const src = img ? img.currentSrc || img.src : ''
  return isGrabbableMediaPreviewUrl(src) ? src : null
}

/**
 * Tweet ids on the page whose video/GIF the passive tee never captured: a
 * rendered X video player whose poster media-key is absent from the already
 * detected keys. These are exactly the tweets the syndication fallback should
 * fetch — the DOM surfaces the player but never the MP4, so without recovery the
 * video stays uncounted and un-downloadable (a "video + N photos" tweet reads as
 * N). A teed video already contributes its poster key (its MediaItem's
 * `previewUrl`), so it is correctly skipped. De-duplicated by tweet id.
 */
export function videoTweetsNeedingRecovery(
  root: ParentNode,
  detectedKeys: ReadonlySet<string>,
  attemptedTweetIds: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const player of root.querySelectorAll(VIDEO_PLAYER_SEL)) {
    // Resolve the tweet id FIRST: an already-attempted (or unidentifiable)
    // tweet skips the poster/key work entirely — scrolling must not redo it.
    const article = player.closest(TWEET_ARTICLE_SEL)
    const tweetId = article ? contextFromArticle(article)?.tweetId : undefined
    if (!tweetId || seen.has(tweetId) || attemptedTweetIds.has(tweetId)) continue
    const poster = playerPosterUrl(player)
    if (!poster) continue
    const key = mediaKeyFromUrl(poster)
    if (!key || detectedKeys.has(key)) continue
    // Mark seen only on acceptance: a second player for the same tweet may
    // still qualify when the first had no usable poster.
    seen.add(tweetId)
    out.push(tweetId)
  }
  return out
}
