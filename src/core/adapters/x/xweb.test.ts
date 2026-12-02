import { afterEach, describe, expect, it } from 'vitest'
import { Option } from 'effect'
import timeline from '@/test/fixtures/xweb-timeline.json'
import { harvestTweets } from '@/packages/capture/harvest'
import {
  alreadyCleared,
  caretControl,
  cellOf,
  clearControl,
  collapseClearedStubs,
  findArticle,
  flipConfirmed,
  isMember,
  tweetIdOfArticle,
  CLEARED_STUB_ATTR,
  CLEARED_STUB_CSS,
} from '@/packages/clear/clearer'
import {
  detectFromJson,
  resolveImageElement,
  tweetIdFromArticle,
  videoTweetsNeedingRecovery,
} from './index'
import { timelineTweetIds } from './walk'
import { isGraphqlMediaUrl } from './tracked-response'
import {
  matchReleaseMutationOp,
  mutationRequestBodyFromUrl,
  tweetIdFromMutationRequestBody,
} from './tracked-mutation'
import { xInlineDataPayloads } from './inline-data'
import { findSensitiveRevealControls } from './reveal'
import { videoAnchorAt, staleWhy } from '../hover-resolve'

afterEach(() => {
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-app-version')
})

function mountPost(): HTMLElement {
  document.documentElement.dataset['appVersion'] = 'example'
  document.body.innerHTML = `
    <ul><li data-index="0"><div role="link" data-href="/outer_example/status/1900000000000000001">
      <a aria-hidden="true" href="/outer_example/status/1900000000000000001"></a>
      <article id="outer">
        <a href="/outer_example/status/1900000000000000001">1h</a>
        <div role="link" data-slot="embedded-tweet-frame" data-href="/quoted_example/status/1900000000000000002">
          <a aria-hidden="true" href="/quoted_example/status/1900000000000000002"></a>
          <article id="quote">
            <a href="/quoted_example/status/1900000000000000002">2h</a>
            <img id="quote-photo" src="https://pbs.twimg.com/media/QuoteExample.jpg">
            <div data-engagement-action="like"><button aria-pressed="true"></button></div>
            <button aria-label="More" data-slot="xds-menu-trigger" aria-haspopup="menu"></button>
          </article>
        </div>
        <div inert><div data-slot="xds-context-menu-trigger"><img id="own-photo" src="https://pbs.twimg.com/media/OuterExample.jpg"></div><a href="/outer_example/status/1900000000000000001/photo/2"></a></div>
        <div data-press-control><video poster="https://pbs.twimg.com/amplify_video_thumb/303/img/VideoExample.jpg"></video><button id="poster" data-media-press="poster">Show</button></div>
        <div data-engagement-action="like"><button id="like" aria-pressed="true"></button></div>
        <div data-engagement-action="bookmark"><button id="bookmark" aria-pressed="false"></button></div>
        <button id="more" aria-label="More" data-slot="xds-menu-trigger" aria-haspopup="menu"></button>
        <button id="reveal">Show</button>
      </article>
    </div></li></ul>`
  const article = document.getElementById('outer')
  if (!article) throw new Error('missing fixture article')
  return article
}

function image(id: string): HTMLImageElement {
  const img = document.getElementById(id)
  if (!(img instanceof HTMLImageElement)) throw new Error('missing fixture photo')
  return img
}

describe('x-web compatibility', () => {
  it('detects new and legacy GraphQL operations without near misses or foreign hosts', () => {
    for (const op of [
      'HomeTimeline',
      'HomeLatestTimelineQuery',
      'BookmarkTimeline',
      'likesQuery',
      'UserVideoTimeline',
      'SearchByRawQuery',
      'TweetDetail',
      'TweetResultByRestId',
      'tweetMediaQuery',
      'tweetMediaViewerQuery',
      'listTweetsQuery',
      'bookmarkSearchQuery',
      'bookmarkFolderPagesQuery',
    ]) {
      expect(isGraphqlMediaUrl(`https://api.x.com/graphql/query/${op}?variables={}`)).toBe(true)
    }
    expect(isGraphqlMediaUrl('https://x.com/i/api/graphql/query/Bookmarks')).toBe(true)
    expect(isGraphqlMediaUrl('https://api.x.com/graphql/query/TweetDetailExtra')).toBe(false)
    expect(isGraphqlMediaUrl('https://example.com/graphql/query/TweetDetail')).toBe(false)
    expect(isGraphqlMediaUrl('https://api.x.com/graphql/query/BookmarkAdd')).toBe(false)
  })

  it('normalizes Relay mutations and GET variables without weakening id validation', () => {
    expect(matchReleaseMutationOp('https://api.x.com/graphql/q/BookmarkAdd')).toBe('CreateBookmark')
    expect(matchReleaseMutationOp('https://api.x.com/graphql/q/BookmarkDelete')).toBe(
      'DeleteBookmark',
    )
    expect(
      matchReleaseMutationOp('https://api.x.com/graphql/q/likeButtonControlUnfavoriteMutation'),
    ).toBe('UnfavoriteTweet')
    expect(matchReleaseMutationOp('/graphql/q/FavoriteTweet')).toBe('FavoriteTweet')
    expect(matchReleaseMutationOp('/graphql/q/BookmarkDeleteBatch')).toBeNull()
    const url = `https://api.x.com/graphql/q/BookmarkDelete?variables=${encodeURIComponent(JSON.stringify({ tweetId: '1900000000000000001' }))}`
    expect(tweetIdFromMutationRequestBody(mutationRequestBodyFromUrl(url))).toBe(
      '1900000000000000001',
    )
    expect(tweetIdFromMutationRequestBody('{"variables":{"tweetId":"bad"}}')).toBeUndefined()
    expect(
      mutationRequestBodyFromUrl('https://api.x.com/graphql/q/BookmarkDelete?variables=bad'),
    ).toBe('')
  })

  it('reads media, text, author, reply and quote from a Relay timeline', () => {
    const media = detectFromJson(timeline)
    expect(media).toHaveLength(3)
    expect(media.find((m) => m.id === 'OuterExample')).toMatchObject({
      author: 'outer_example',
      postId: '1900000000000000001',
      width: 1600,
      height: 900,
    })
    expect(media.find((m) => m.type === 'video')?.url).toBe('https://video.twimg.com/high.mp4')
    expect(media.find((m) => m.id === 'QuoteExample')?.author).toBe('quoted_example')
    expect([...timelineTweetIds(timeline)]).toEqual(['1900000000000000001', '1900000000000000002'])
    const records = harvestTweets(timeline, {
      source: 'tweetDetail',
      includeTextOnly: true,
      capturedAt: 1700000002000,
    })
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({
      author: { handle: 'outer_example', name: 'Outer Example', userId: '101' },
      text: 'Example https://example.com/article',
      rawText: 'Example https://t.co/example',
      createdAt: 1700000001000,
      conversationId: '1900000000000000000',
      inReplyToTweetId: '1900000000000000000',
      inReplyToHandle: 'reply_example',
      quotedTweetId: '1900000000000000002',
      hashtags: ['example'],
      mentions: ['mentioned'],
      links: [{ expandedUrl: 'https://example.com/article', displayUrl: 'example.com/article' }],
    })
    expect(records[1]?.rawText).toBe('Quoted text')
  })

  it('replays double-encoded SSR data with operation identity, without executing scripts', () => {
    const body = JSON.stringify(timeline)
    const metadata = {
      textContent: '$R[1]={kind:0,requestId:4,key:"key",name:"BookmarkTimeline"};',
    }
    const result = {
      textContent: `$R[2]={kind:1,requestId:4,key:"key",result:$R[3]={kind:"Result.Ok",value:${JSON.stringify(body)}}};`,
    }
    expect(xInlineDataPayloads([result, metadata, result])).toEqual([
      { path: '/graphql/inline/BookmarkTimeline', body },
    ])
    expect(xInlineDataPayloads([{ textContent: 'alert("not executed")' }])).toEqual([])
    expect(
      xInlineDataPayloads([
        metadata,
        {
          textContent:
            '$R[2]={kind:1,requestId:4,key:"key",result:$R[3]={kind:"Result.Ok",value:"bad"}}',
        },
      ]),
    ).toEqual([])
    expect(
      xInlineDataPayloads([
        { textContent: metadata.textContent.replace('BookmarkTimeline', 'BookmarkDelete') },
        result,
      ]),
    ).toEqual([])
  })

  it('keeps the timeline wrapper out of quote detection and resolves sibling photo ordinals', () => {
    const outer = mountPost()
    expect(tweetIdFromArticle(outer)).toBe('1900000000000000001')
    expect(resolveImageElement(image('own-photo'))).toMatchObject({
      postId: '1900000000000000001',
      author: 'outer_example',
      index: 1,
    })
    expect(resolveImageElement(image('quote-photo'))).toMatchObject({
      postId: '1900000000000000002',
      author: 'quoted_example',
    })
    expect(Option.getOrNull(tweetIdOfArticle(outer))).toBe('1900000000000000001')
    expect(Option.getOrNull(findArticle(document, '1900000000000000002'))?.id).toBe('quote')
  })

  it('clears only the owning action bar and confirms aria-pressed state changes', () => {
    const outer = mountPost()
    expect(clearControl(outer, 'like')?.id).toBe('like')
    expect(caretControl(outer)?.id).toBe('more')
    expect(isMember(outer, 'bookmark')).toBe(false)
    expect(alreadyCleared(outer, 'bookmark')).toBe(true)
    expect(flipConfirmed(outer, 'like')).toBe(false)
    document.getElementById('like')?.setAttribute('aria-pressed', 'false')
    expect(flipConfirmed(outer, 'like')).toBe(true)
    expect(alreadyCleared(outer, 'like')).toBe(true)
    document.getElementById('like')?.remove()
    expect(clearControl(outer, 'like')).toBeNull()
    expect(alreadyCleared(outer, 'like')).toBe(false)
    expect(cellOf(outer)?.tagName).toBe('LI')
  })

  it('recovers and hovers videos while excluding playback from sensitive reveal', () => {
    mountPost()
    expect(videoTweetsNeedingRecovery(document, new Set())).toEqual(['1900000000000000001'])
    expect(videoTweetsNeedingRecovery(document, new Set(['VideoExample']))).toEqual([])
    const poster = document.getElementById('poster')
    const video = videoAnchorAt(poster, poster ? [poster] : [])
    expect(video?.getAttribute('poster')).toContain('VideoExample')
    if (!video || !poster) throw new Error('missing video fixture')
    expect(staleWhy(video, [poster], 0, 0)).toBeNull()
    expect(findSensitiveRevealControls(document).map((el) => el.id)).toEqual(['reveal'])
  })

  it('collapses only new-layout feedback stubs and restores recycled cells', () => {
    mountPost()
    const stub = document.createElement('li')
    stub.dataset['index'] = '1'
    stub.innerHTML =
      '<article>Thanks. X will use this to make your timeline better<button>Undo</button></article>'
    document.querySelector('ul')?.append(stub)
    expect(collapseClearedStubs(document)).toBe(1)
    expect(stub.hasAttribute(CLEARED_STUB_ATTR)).toBe(true)
    expect(CLEARED_STUB_CSS).toContain(`li[data-index][${CLEARED_STUB_ATTR}] > *`)
    stub.innerHTML = '<article><a href="/example/status/123">now</a><button>Undo</button></article>'
    expect(collapseClearedStubs(document)).toBe(0)
    expect(stub.hasAttribute(CLEARED_STUB_ATTR)).toBe(false)
  })
})
