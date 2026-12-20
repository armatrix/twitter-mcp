/**
 * The read surface the cache layer consumes, declared here rather than in
 * `clients/` on purpose: the interface belongs to the consumer, so the cache can
 * wrap anything that reads X data (`ReaderClient` today) without either side
 * importing the other's concrete type.
 *
 * Everything returns `unknown`. The payload shapes live in `lib/normalize-tweet.ts`
 * and `lib/v2-to-normalized.ts`; the cache only needs to find `tweets[]` /
 * `author` inside them, and narrowing at that one point is cheaper than
 * restating twelve response types that the adapters already own.
 */

export interface SearchFilters {
  min_likes?: number;
  min_followers?: number;
  max_results?: number;
  exclude_replies?: boolean;
}

export interface ReadPort {
  searchTweets(query: string, queryType?: string, filters?: SearchFilters): Promise<unknown>;
  searchTweetsFullArchive(query: string, maxResults?: number): Promise<unknown>;
  getTweets(tweetIds: string[]): Promise<unknown>;
  getUserInfo(userName: string): Promise<unknown>;
  getUserTimeline(userName: string, count: number): Promise<unknown>;
  getUserFollowers(userName: string, pageSize: number): Promise<unknown>;
  getUserFollowing(userName: string, count: number): Promise<unknown>;
  getUserMentions(userName: string, cursor?: string, window?: TimeWindow): Promise<unknown>;
  getTweetReplies(tweetId: string, cursor?: string): Promise<unknown>;
  getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow): Promise<unknown>;
  getTweetThread(tweetId: string, cursor?: string): Promise<unknown>;
  getTrends(woeid: string): Promise<unknown>;
  searchUsers(query: string, cursor?: string): Promise<unknown>;
  getArticle(tweetId: string): Promise<unknown>;
  getArticleMarkdown(tweetId: string): Promise<string>;

  // Added 26-12-20 with the channel router: these used to be twitterapi.io-only
  // methods the CLI called on the concrete adapter, which is why they died with
  // it. Routing them through the port gives them fallbacks and cache filing.
  getRetweeters(tweetId: string, cursor?: string): Promise<unknown>;
  getVerifiedFollowers(userIdOrName: string, cursor?: string): Promise<unknown>;
  batchUserInfo(userIds: string[]): Promise<unknown>;
  getUserAbout(userName: string): Promise<unknown>;
  checkFollowRelationship(sourceUserName: string, targetUserName: string): Promise<unknown>;
  getTweetTimelineByUserId(userId: string, opts?: { cursor?: string; includeReplies?: boolean }): Promise<unknown>;
  getFollowerIds(userName: string, opts?: { count?: number; cursor?: string }): Promise<unknown>;
}

/** Every routable read operation — the keys a channel order is configured by. */
export type ReadOp = keyof ReadPort;

/**
 * Server-side time window. Unix **seconds** on twitterapi.io (`sinceTime` /
 * `untilTime`); the official adapter converts to RFC3339 where the endpoint
 * supports it. Narrowing on the server is the whole point — both providers bill
 * per returned record, so filtering after the fact pays for rows you throw away.
 */
export interface TimeWindow {
  sinceTime?: number;
  untilTime?: number;
}

/** What the cache reports back on every response it touches. */
export interface CacheInfo {
  /** Records served from SQLite — money not spent. */
  hits: number;
  /** Records that had to be bought. */
  misses: number;
  saved_usd: number;
  spent_usd: number;
  /**
   * Records actually charged for, which can exceed `misses`: the provider bills
   * the page it returned, while `min_likes` / `max_results` style filters are
   * applied locally afterwards. Set only when it differs from `misses`.
   */
  billed?: number;
  /** True when `billed` is a page-size upper bound rather than an observed count. */
  billed_upper_bound?: boolean;
  /** Freshness window in force for this call, so a caller can judge staleness. */
  fresh_within: number;
  /** Records written to the store by this call (write-through). */
  stored?: number;
  /** Of those, how many were ids never seen before. */
  stored_new?: number;
  /**
   * Ids that neither the cache nor the API returned. Present so an incomplete
   * answer can never read as a complete one.
   */
  missing_ids?: string[];
  /** Records the store refused (no usable id) — surfaced, not swallowed. */
  skipped?: number;
  /**
   * Records absorbed into the store beyond what this response returned: the
   * adapter paid for a whole page, local filters kept fewer, and the remainder
   * was banked instead of discarded. Free rows — the page was already billed.
   */
  absorbed_beyond_result?: number;
  /** Age of the oldest cache hit in this response, seconds. */
  oldest_hit_age?: number;
}
