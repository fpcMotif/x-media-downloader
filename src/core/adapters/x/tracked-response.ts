/**
 * Media-bearing X GraphQL operations the passive tee should capture. Scoped to
 * tweet/thread + the timelines that carry tweet media.
 *
 * @see ADR-0001
 */
const MEDIA_OPS = [
  'TweetDetail',
  'TweetResultByRestId',
  'TweetResultsByRestIds',
  'UserTweets',
  'UserMedia',
  'HomeTimeline',
  'HomeLatestTimeline',
  'SearchTimeline',
  'ListLatestTweetsTimeline',
  'ListTweetsTimeline',
  'Likes',
  'Bookmarks',
  'HomeLatestTimelineQuery',
  'BookmarkTimeline',
  'likesQuery',
  'UserVideoTimeline',
  'UserOriginalsTimeline',
  'SearchByRawQuery',
  'tweetMediaQuery',
  'tweetMediaViewerQuery',
  'listTweetsQuery',
  'bookmarkSearchQuery',
  'bookmarkFolderPagesQuery',
] as const

export function graphqlOperation(url: string): string {
  try {
    const parsed = new URL(url, 'https://x.com')
    const legacy =
      (parsed.hostname === 'x.com' || parsed.hostname === 'twitter.com') &&
      parsed.pathname.startsWith('/i/api/graphql/')
    const current =
      (parsed.hostname === 'api.x.com' || url.startsWith('/graphql/')) &&
      parsed.pathname.startsWith('/graphql/')
    if (!legacy && !current) return ''
    return parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1)
  } catch {
    return ''
  }
}

/**
 * True for an X GraphQL request whose response may contain tweet media. The
 * `PlatformAdapter.isTrackedResponseUrl` implementation for X — the second
 * (`requestHeaders`) parameter is accepted for interface conformance but
 * unused: X's filter is URL-string-only, unlike Instagram/Threads (which lean
 * on request headers like `x-fb-friendly-name`; see the multi-platform design
 * spec, docs/superpowers/specs/2026-07-04-multi-platform-adapter-design.md).
 */
export function isGraphqlMediaUrl(
  url: string,
  requestHeaders?: Readonly<Record<string, string>>,
): boolean {
  void requestHeaders
  const operation = graphqlOperation(url)
  return MEDIA_OPS.some((op) => op === operation)
}
