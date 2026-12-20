# twitter-mcp + xdata

X (Twitter) data access for Claude Code, split across two front ends over one set of adapters:

- **`xdata` CLI** — all content reads. This is the entry point you want.
- **MCP server** — writes, post-volume counts, and usage only.

Zero compilation — edit and run instantly with Bun.

## Why reads live in the CLI, not in MCP

The paid read channels bill **per returned record**, and an MCP tool result lands in the model's
context *in full*. One 20-post search is 20–40k tokens of JSON. From a shell the same call can be
trimmed, piped through `jq`, or written straight to disk with only a summary coming back.

Measured, not estimated:

| | tools | schema in context | a 20-post search in context |
|---|---|---|---|
before (reads in MCP) | 21 | ~1,898 tok | 20,000–40,000 tok |
now (reads in CLI) | 9 | ~986 tok | ~600 tok (`--out`: ~30 tok) |

The 900-token schema saving is the small half. The point is that large payloads no longer have a
path into the conversation at all.

## Architecture

```
┌───────────────────────────┐   ┌──────────────────────────────────────┐
│  xdata CLI                │   │  MCP server (twitter-mcp v2.0)       │
│  all content reads        │   │  writes · counts · usage · feeds     │
└─────────────┬─────────────┘   └──────────────┬───────────────────────┘
              │                                │
              ▼                                ▼
   ┌────────────────────────────┐   ┌────────────────────┐
   │ CachedReader (local store) │   │ WriterClient       │  OAuth 1.0a
   │ ReaderClient (router)      │   │ CookieClient       │  ct0 + auth_token
   ├────────────────────────────┤   │ CountsClient       │  OAuth2 app-only
   │ per-operation channel order│   └────────────────────┘
   │  socialdata  $0.0002/item  │
   │     │ no key → skipped (no request)
   │     │ 410 gone · 401/403 auth · 402 quota · 429 · 5xx → next channel
   │     │ 404 "no such tweet" / 422 → answer, NOT retried elsewhere
   │     ▼                      │
   │  x-api-v2    $0.005/post   │   every fallback is tagged in the response
   │  cookie      article ·     │   (`channel`, `fallback`) — a silent switch
   │              usersearch ·  │   would hide a 25x price jump
   │              trends only   │
   └────────────────────────────┘
```

### Channels

| Channel | What it is | Price | Role |
|---|---|---|---|
| `socialdata` | [SocialData](https://socialdata.tools) API | **$0.0002 per item** (tweet, profile, follower entry); article $0.002, follow check $0.004, extended bio $0.001 | primary for every bulk read |
| `x-api-v2` | official X API v2, OAuth 1.0a (`writer.*`) | $0.005/post, $0.010/user, trends $0.010/request | fallback; first for trends (location trends need `official.bearer`) |
| `cookie` | logged-in x.com web session (`cookie.*`) — **Aaron's main account** | free | only bookmarks, article, usersearch, trends. **Daily cap, default 100 requests per UTC day**, counted in the local store |
| `twitterapi.io` | twitterapi.io | — | **discontinued 26-12-19** (HTTP 410 on every route). Disabled; kept so it can be named in an order again |

The cookie channel is narrow on purpose: it has no search / timeline / followers methods at all, so
no configuration can route a bulk read onto the main account (cookie-scraping accounts were banned in
waves from 26-11-21, twscrape #384). Over the daily cap it refuses before sending and the router moves
on; a dead session (401/403, or a logged-out home page) reports "需要重新登录" and also moves on.

### Default order

| Operations | Order |
|---|---|
| search, search full-archive, tweets, user, timeline, timeline-id, mentions, replies, quotes, thread, retweeters, followers, followings, follower-ids, verified-followers, batch-users, about, follows | `socialdata → x-api-v2` |
| article | `socialdata → cookie` |
| usersearch | `cookie` (no paid channel has user search) |
| trends | `x-api-v2 → cookie` (SocialData has no trends) |

A channel that lacks an operation is skipped without a request (e.g. v2 has no article, follow check,
extended bio or verified followers; SocialData has no ids-only follower endpoint, so `follower-ids` is
served from the follower list and billed as such).

### Changing the order

Most specific wins: env per-op > config per-op > env `XDATA_CHANNELS` > config `default` > built-in.
`default` / `XDATA_CHANNELS` only rewrite the bulk group, never article / usersearch / trends.

```bash
XDATA_CHANNELS=x-api-v2,socialdata xdata search 'foo'        # bulk group, this run
XDATA_CHANNELS_GET_ARTICLE=cookie xdata article 123           # one operation (method name, UPPER_SNAKE)
XDATA_COOKIE_DAILY_LIMIT=30 xdata bookmarks                   # cookie cap for this run
```

```json
"channels": {
  "order": { "default": ["socialdata", "x-api-v2"], "getArticle": ["cookie", "socialdata"] },
  "cookie_daily_limit": 100
}
```

Operation names are the read-port methods (`searchTweets`, `getTweets`, `getUserTimeline`,
`getArticle`, `searchUsers`, `getTrends`, …); `xdata status` lists them all with their current order.
Unknown channel or operation names are rejected at start-up rather than ignored.

`xdata status` probes each channel once (at most one request each; a channel with no key sends
nothing; `--only cookie` to probe one; `--offline` to send nothing) and prints 可用 / 停服 / 无 key /
未登录 / 额度耗尽, the cookie channel's requests today vs its cap, and the order in force.

### Which channel for what

| Need | Channel | Cost shape |
|---|---|---|
Content (search, timelines, replies, profiles, graph) | socialdata | **$0.0002/item** |
Same, when SocialData has no key, no balance, or is down | official v2 (auto, tagged) | $0.005/post, $0.010/user — 25x |
**Volume over time** (trends, ranking, spotting peaks) | official `counts` | **$0.005 per _request_** — any match volume, and it does not consume the post-read cap |
Article bodies | socialdata, else cookie | $0.002 / free (counts against the cookie cap) |
User search, account trends, bookmarks | cookie | free, capped per day |
Writes (post/like/retweet/delete) | official OAuth 1.0a | $0.015/post ($0.20 with a link) |
Replies the Free tier blocks (403) | cookie GraphQL | free |

**The cheap pattern is two-stage**: `counts` first to find which query and which window matter
(effectively free), then pull posts for only that window. Large blind searches are the expensive
mistake.

## Setup

```bash
git clone https://github.com/armatrix/twitter-mcp.git && cd twitter-mcp && bun install
mkdir -p ~/.twitter-mcp && cp config.example.json ~/.twitter-mcp/config.json && chmod 600 ~/.twitter-mcp/config.json
```

`~/.twitter-mcp/config.json` is the single source of truth for every credential:

```json
{
  "socialdata": { "api_key": "..." },
  "writer":   { "provider": "twitter-official", "api_key": "...", "api_secret_key": "...",
                "access_token": "...", "access_token_secret": "..." },
  "official": { "bearer": "AAAA..." },
  "cookie":   { "ct0": "...", "auth_token": "..." },
  "channels": { "cookie_daily_limit": 100 },
  "defaults": { "timeline_count": 20, "search_count": 20 }
}
```

- SocialData key — [socialdata.tools](https://socialdata.tools) dashboard. Looked up in this order:
  `socialdata.api_key` in config.json → env `SOCIALDATA_API_KEY` →
  `cred get socialdata SOCIALDATA_API_KEY` (the local credential store; the value is never printed).
  Optional: without it the channel is skipped and bulk reads go to the official API, tagged
  (25x the price).
- `reader.api_key` — twitterapi.io, discontinued 26-12-19. Only used if `twitterapi.io` is named in
  `channels.order`.
- `writer.*` — X Developer Portal → your App → Keys and Tokens.
- `official.bearer` — **derive it, don't go hunting for it.** OAuth 1.0a is rejected by `counts`,
  location trends, `usage` and filtered stream; an app-only bearer is one call away from the
  consumer key/secret you already have:

  ```bash
  curl -s -u "<consumer_key>:<consumer_secret>" \
       -d 'grant_type=client_credentials' https://api.x.com/oauth2/token
  ```

- `cookie.*` — DevTools → Application → Cookies → `x.com` → copy `ct0` and `auth_token`.
  Powers the cookie read channel (bookmarks, article, usersearch, trends — capped per day) and the
  reply fallback. When `xdata status` shows cookie 未登录, copy fresh values from the browser.

Install the CLI and register the MCP server:

```bash
ln -sf "$PWD/bin/xdata" ~/.local/bin/xdata     # or point a wrapper at src/cli.ts
claude mcp add twitter -- bun run "$PWD/src/index.ts" -config ~/.twitter-mcp/config.json
```

## CLI

```
xdata status [--only CH] [--offline]           # channels: 可用/停服/无 key/未登录/额度耗尽 + order
xdata usage                                    # SocialData balance, official usage, cookie today
xdata counts '<query>' --day|--hour [--all]    # per-request billing → trends & ranking
xdata search '<q> min_faves:30' --top -n 20    # x.com operators pass through on SocialData
xdata user|about|timeline|mentions <handle>
xdata timeline-id <userId> [--replies]
xdata replies|quotes|thread|retweeters <tweetId>
xdata tweets <id,id,...>                       # batch by id (100 per request)
xdata batch-users <id,id,...>                  # bulk profiles
xdata followers|followings <handle>
xdata follower-ids <handle>                    # from the follower list (no ids-only endpoint)
xdata verified-followers <handle>
xdata usersearch <query>                       # cookie only
xdata follows <a> <b>                          # follow check ($0.004)
xdata article <tweetId> [--md]                 # long-form body as Markdown
xdata trends [woeid]
xdata bookmarks -n 20 [--cursor C]             # cookie, counts against the daily cap
```

Output control — this is where the token savings are:

```
--out FILE   full JSON to disk, one summary line to stdout
--json       raw          --jsonl   one record per line (pipe to jq)
-n N         max records  -w N      text column width      -q  no summary line
```

Every command prints `cost≈` and `src=` (the channel that served it, with `⚠️FALLBACK(reason)` when an
earlier channel was skipped or failed), because the paid channels bill per record and it is otherwise
invisible until the dashboard catches up. Every call is also logged to the local store's `fetch_log`
with its channel and price (`xdata cache stats`).

## MCP tools (9)

| Tool | Channel | Notes |
|---|---|---|
`post_tweet` | OAuth 1.0a → cookie | Up to 4 images; auto-falls back to cookie auth on a reply 403 |
`like_tweet` `unlike_tweet` `retweet` `delete_tweet` | OAuth 1.0a | |
`get_tweet_counts` | official app-only | Per-request billing; counts only (no text/authors) |
`get_api_usage` | official app-only | Post reads against the monthly cap + estimated spend |
`get_for_you_feed` `get_following_feed` | cookie | The authenticated account's own timelines |

There are deliberately **no content-read tools here**. The server says so on startup.

### Reply fallback

```
post_tweet(text, reply_to_tweet_id) → OAuth 1.0a POST /2/tweets
  ├─ 200 → done (method: "oauth")
  └─ 403 (Free tier reply restriction) → cookie GraphQL CreateTweet (method: "cookie")
                                       → or an error if no cookie is configured
```

## Endpoint index

`docs/endpoint-index.md` — 264 endpoints across both providers, generated from their machine-readable
specs (`api.x.com/2/openapi.json` v2.168 / 157 paths + twitterapi.io / 76 paths), grouped by function
with auth requirements and billing per row. Consult it before assuming a capability is missing.

⚠️ **A spec is a lead, not a fact.** `/twitter/user/tweet_timeline` is documented with a top-level
`tweets` array but actually answers `data.tweets`; the adapter accepts both, because reading only one
shape yields an empty array indistinguishable from "no results".

## Known limitations

| Issue | Reality |
|---|---|
twitterapi.io answers 410 everywhere | Discontinued 26-12-19. Routed around: 410 / `service_discontinued` is a channel failure, so reads move on |
SocialData pages are ~20 records, billed per record | `-n` above 20 pages on with the cursor (capped at 25 pages per call); local filters (`--min-likes`) still pay for the whole page |
SocialData followers / timeline take a numeric id | A handle costs one $0.0002 profile lookup unless the local store already knows the id |
`/2/users/me` answers 200 with credits depleted | So the official probe reads one post (`/2/tweets?ids=20`) instead — it has to hit what a read hits |
Cookie trends ignore woeid | They are what X shows the logged-in account, labelled `degraded` |
Official `counts`/`trends`/`usage`/stream return 403 | They reject OAuth 1.0a. Use `official.bearer` |
Official v2 has no user search, and no long-form article body | Article: SocialData or cookie; user search: cookie |
`firehose` / `sample` streams | 403 — Enterprise tier |
Filtered stream billing | Not in the pricing page; rule slots are visible (`cap_per_client_app: 5`, `cap_per_project: 15`) but per-delivery cost is **unverified** |
Free-tier OAuth blocks replies to non-interacted posts | Cookie fallback handles it |
`ct0` rotates every few hours | Re-copy from the browser when cookie auth starts failing |

## Project structure

```
src/
├── cli.ts                      # xdata — all content reads
├── index.ts                    # MCP server — writes, counts, usage, feeds
├── config.ts
├── clients/
│   ├── channel.ts              # channel interface, failure kinds, HTTP classifier, redaction
│   ├── channels.ts             # composition root: which channels exist, order per operation
│   ├── reader.ts               # router over the ordered channels (tags every fallback)
│   ├── reader-socialdata.ts    # primary channel
│   ├── reader-official.ts      # fallback channel (X API v2, OAuth 1.0a)
│   ├── reader-cookie.ts        # cookie channel (article/usersearch/trends) + daily budget
│   ├── reader-twitterapi.ts    # discontinued 26-12-19, disabled
│   ├── counts.ts               # app-only bearer: counts / trends / usage
│   ├── writer.ts               # OAuth 1.0a writes + media upload
│   └── cookie.ts               # GraphQL via browser session (every request through the budget guard)
├── lib/
│   ├── normalize-tweet.ts      # GraphQL → NormalizedTweet
│   └── v2-to-normalized.ts     # X API v2 → NormalizedTweet
└── tools/
    ├── discovery.ts            # get_tweet_counts, get_api_usage, cookie feeds
    └── write.ts                # post/like/unlike/retweet/delete
docs/
├── endpoint-index.md           # official v2 + twitterapi.io, generated from specs
├── cache-layer.md              # local store design
PATCH-reader-dual-channel.md    # why it is built this way + what was learned the hard way
```

## Development

No build step. Edit and restart the server (**stdio servers do not hot-reload — `/mcp` reconnect
after changing anything the server loads**).

```bash
bun run src/index.ts -config ~/.twitter-mcp/config.json
bunx tsc --noEmit
```

## Tech stack

Bun · [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) ·
[oauth-1.0a](https://github.com/nicobytes/oauth-1.0a) · `bun:sqlite` · X internal GraphQL (no deps)

## License

MIT
