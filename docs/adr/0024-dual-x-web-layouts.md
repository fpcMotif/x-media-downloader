# ADR-0024 — Run the legacy X web app and x-web side by side

- **Status:** Accepted (2026-12-02)
- **Amends:** ADR-0001 (Passive-first extraction), ADR-0011 (DOM-click removal),
  ADR-0015 (where the tee finds video variants).

## Context

X is rolling out a rebuilt web app ("x-web": React with Relay/TanStack, Tailwind,
no `data-testid`) as a partial rollout. The same browser can serve the legacy
react-native-web app in one tab and x-web in another, so the layout cannot be
chosen per install, per account, or per build. Everything the extension reads
from X changed shape:

- **Network.** GraphQL moved from `x.com/i/api/graphql/<id>/<Op>` to
  `api.x.com/graphql/<id>/<Op>`. Media-bearing reads have new operation names
  (`BookmarkTimeline`, `likesQuery`, `HomeLatestTimelineQuery`,
  `SearchByRawQuery`, `tweetMediaQuery`, …). Release mutations use Relay names
  (`BookmarkAdd`, `BookmarkDelete`, `likeButtonControlUnfavoriteMutation`) and can
  carry their variables in the URL of a GET.
- **First page.** x-web server-renders the first page of bookmarks, likes,
  tweet detail, search and similar views. Those results are streamed into inline
  `<script>`s as Relay records (`{kind:0,…,name:"<Op>"}` then
  `{kind:1,…,result:{kind:"Result.Ok",value:"<JSON string>"}}`) and never cross
  the network, so the passive tee alone misses them.
- **Payload.** A tweet node's `legacy` no longer holds `full_text`,
  `extended_entities`, or user `screen_name`. Media sits in `media_entities2`,
  text in `details`, entities in `url_entities` / `mention_entities` /
  `details.hashtag_entities`, the author in `core.user_results.result.core`, and
  quotes in `quoted_tweet_results`.
- **DOM.** Posts are plain `<article>`s; a timeline row is `li[data-index]`
  wrapping a `div[role="link"]` around the article, so `div[role="link"]` no
  longer marks only a quote card. Like and bookmark state is a button's
  `aria-pressed` inside `[data-engagement-action]`. Photos sit beside their
  `/photo/{n}` anchor instead of inside it. Video players have no testid.

## Decision

Support both layouts at runtime, with no flag, by accepting either shape at
every boundary.

1. **Network matching** reads the GraphQL operation from the URL pathname's
   last segment, exactly, on either the legacy or the `api.x.com` host. Other
   hosts and near-miss names never match. The media and mutation predicates stay
   disjoint, as ADR-0001 and spec #59 require.
2. **Release mutations** map the Relay names onto the four existing canonical
   ops, so the diagnostics vocabulary and `ReleaseMutationOp` do not fork. The
   tweet id is read from `tweet_id` or `tweetId`, from the request body or from
   the URL's `variables`. It still has to pass `isClearableTweetId`.
3. **Server-rendered data** is replayed passively. The inline-data replay
   already used for Instagram/Threads now also runs on X: it extracts Relay
   results from script text with fixed patterns (it never evaluates them), keeps
   only media-bearing operations, and dispatches them through the same
   `xmd:media-response` path as a teed response. It runs at startup and once more
   on `load`, because the stream may still be incomplete at startup. This is
   still passive capture in ADR-0001's sense: it reads what X already sent and
   issues no request.
4. **Payload parsing** checks the x-web fields first and falls back to the
   legacy fields. Nested-tweet keys for both layouts are pruned when attributing
   an author.
5. **DOM selectors** are unions of the legacy testid selector and an x-web
   selector scoped under `html[data-app-version]`, the attribute only x-web sets.
   Scoping keeps the broad x-web selectors (a bare `article`, `li[data-index]`)
   from matching anything on a legacy tab. Element ownership is decided by
   `ownsTweetElement` (the nearest article, and not inside a nested quote frame),
   not by the presence of any `div[role="link"]` ancestor.
6. **Release state** on x-web treats `aria-pressed="true"` as member and
   `"false"` as cleared. It keeps ADR-0011's fail-safe rule: a missing control
   is ambiguous, never cleared.

## Consequences

- A rollout flip in either direction needs no release, and mixed tabs work.
- x-web selectors depend on `:has()` and on `data-app-version` staying present.
  If X drops that attribute, x-web pages stop matching (fail-safe: nothing
  is clicked or misattributed), not legacy pages.
- happy-dom only partly supports `:has()` and ancestor-scoped selectors inside
  `Element.querySelector`/`closest`. Code that must pass under tests uses
  `Element.matches` per candidate or a document-level query.
- Not yet verified on live x-web: the sensitive-content reveal control, the
  "Not interested" menu item and its feedback stub, and the exact request body
  of like/bookmark mutations. Each degrades to "not acted on", never to a wrong
  action.

## Alternatives considered

- **Detect the layout once and swap adapters.** Rejected: one browser serves
  both layouts at once, and a per-tab adapter would duplicate the whole X
  pipeline for a difference that lives only at the edges.
- **Replay x-web's GraphQL to fetch the first page.** Rejected by ADR-0001's
  no-replay posture, and unnecessary because the data is already in the page.
- **Substring op matching (the old `url.includes('/<op>')`).** Rejected: with new
  names such as `TweetDetail…` variants on a new host, an exact last-segment match
  is the only test that keeps media and mutation channels disjoint.
