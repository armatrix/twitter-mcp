import OAuth from "oauth-1.0a";
import crypto from "crypto";
import type { WriterConfig } from "../config.js";
import {
  normalizeV2Feed,
  normalizeV2User,
  type NormalizedFeed,
  type V2Envelope,
  type V2User,
} from "../lib/v2-to-normalized.js";
import type { NormalizedAuthor } from "../lib/normalize-tweet.js";
import type { TimeWindow } from "../cache/read-port.js";

const BASE_URL = "https://api.x.com/2";

/** Field sets requested on every read so the normalized shape is always complete. */
const TWEET_FIELDS =
  "public_metrics,created_at,author_id,conversation_id,in_reply_to_user_id,lang,referenced_tweets";
const USER_FIELDS =
  "public_metrics,description,location,profile_image_url,verified,verified_type";

/** v2 caps most timeline/search pages at 100 items. */
const PAGE_MAX = 100;
/**
 * v2 also enforces a *minimum* max_results per endpoint and answers 400
 * otherwise (verified 26-09-10: search/recent and search/all reject 5).
 */
const PAGE_MIN_SEARCH = 10;
const PAGE_MIN_TIMELINE = 5;

type Params = Record<string, string | number | undefined>;

/**
 * Official X API v2 adapter (OAuth 1.0a user context). Since 26-09-10 this is
 * the **fallback** channel: it is ~33x more expensive per record than
 * twitterapi.io ($0.005/post vs $0.00015), so `ReaderClient` only routes here
 * when the primary provider is out of credits or down. It stays wired up on
 * purpose — the whole reason the read path died on 26-07-20 was that a single
 * provider going dark left no second channel.
 *
 * Reads from the official X API v2 using the same OAuth 1.0a user-context
 * credentials as the writer (config.writer). The previous implementation went
 * through twitterapi.io, which was retired on 26-07-20; only the base URL and
 * auth changed — every public method keeps its signature so the MCP tools and
 * the skills that call them are untouched.
 *
 * Endpoints verified against the live API on 26-09-10 (rate limit per window):
 *   search/recent 300 · search/all 300 · tweets 5000 · users/:id/tweets 900
 *   followers 1e6 · following 1e6 · mentions 300 · quote_tweets 75
 *   personalized_trends 10
 * Not available with OAuth 1.0a user context: trends/by/woeid, usage/tweets
 * (both require OAuth 2.0 App-Only). Not available in v2 at all: user search,
 * long-form article bodies.
 */
export class OfficialReader {
  private oauth: OAuth;
  private token: { key: string; secret: string };
  private userIdCache = new Map<string, string>();

  constructor(config: WriterConfig) {
    this.oauth = new OAuth({
      consumer: { key: config.api_key, secret: config.api_secret_key },
      signature_method: "HMAC-SHA1",
      hash_function(baseString: string, key: string) {
        return crypto.createHmac("sha1", key).update(baseString).digest("base64");
      },
    });
    this.token = { key: config.access_token, secret: config.access_token_secret };
  }

  /**
   * OAuth 1.0a requires query parameters to be part of the signature base
   * string, so they are passed as `data` and appended to the URL separately.
   */
  private async get<T>(path: string, params: Params = {}): Promise<T> {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") clean[k] = String(v);
    }

    const url = `${BASE_URL}${path}`;
    const authHeader = this.oauth.toHeader(
      this.oauth.authorize({ url, method: "GET", data: clean }, this.token)
    ).Authorization;

    const qs = new URLSearchParams(clean).toString();
    const res = await fetch(qs ? `${url}?${qs}` : url, {
      headers: { Authorization: authHeader },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`X API v2 GET ${path} failed: ${res.status} ${body}`);
    }

    return res.json() as Promise<T>;
  }

  /** v2 addresses users by numeric id; tools still pass screen names. */
  private async resolveUserId(userName: string): Promise<string> {
    const key = userName.replace(/^@/, "").toLowerCase();
    const cached = this.userIdCache.get(key);
    if (cached) return cached;

    const env = await this.get<{ data?: V2User }>(`/users/by/username/${key}`, {
      "user.fields": USER_FIELDS,
    });
    if (!env.data?.id) {
      throw new Error(`X API v2: user @${key} not found`);
    }
    this.userIdCache.set(key, env.data.id);
    return env.data.id;
  }

  /** Follow `next_token` until `limit` items are collected or pages run out. */
  private async paginate(
    path: string,
    params: Params,
    limit: number,
    source: string,
    minPage: number = PAGE_MIN_SEARCH
  ): Promise<NormalizedFeed> {
    const feed: NormalizedFeed = { tweets: [], next_cursor: null, result_count: 0, source };
    let token: string | undefined = params.pagination_token as string | undefined;

    while (feed.tweets.length < limit) {
      const remaining = limit - feed.tweets.length;
      const env = await this.get<V2Envelope>(path, {
        ...params,
        max_results: Math.min(Math.max(remaining, minPage), PAGE_MAX),
        pagination_token: token,
      });
      const page = normalizeV2Feed(env, source);
      feed.tweets.push(...page.tweets);
      token = page.next_cursor ?? undefined;
      if (!token || page.tweets.length === 0) break;
    }

    feed.tweets = feed.tweets.slice(0, limit);
    feed.result_count = feed.tweets.length;
    feed.next_cursor = token ?? null;
    return feed;
  }

  async searchTweets(
    query: string,
    queryType = "Latest",
    filters?: {
      min_likes?: number;
      min_followers?: number;
      max_results?: number;
      exclude_replies?: boolean;
    }
  ): Promise<NormalizedFeed> {
    // "Top" has no direct v2 equivalent; relevancy ordering is the closest.
    const sort_order = queryType === "Top" ? "relevancy" : "recency";
    const limit = filters?.max_results ?? PAGE_MAX;

    const feed = await this.paginate(
      "/tweets/search/recent",
      {
        query,
        sort_order,
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
      },
      // Client-side filters drop rows, so over-fetch when they are present.
      filters?.min_likes !== undefined || filters?.min_followers !== undefined
        ? Math.min(limit * 5, 500)
        : limit,
      `x-api-v2:/tweets/search/recent?sort_order=${sort_order}`
    );

    const fetched = feed.tweets;
    let tweets = fetched;
    if (filters?.exclude_replies) tweets = tweets.filter((t) => !t.isReply);
    if (filters?.min_likes !== undefined)
      tweets = tweets.filter((t) => t.likeCount >= filters.min_likes!);
    if (filters?.min_followers !== undefined)
      tweets = tweets.filter((t) => t.author.followers >= filters.min_followers!);

    const kept = tweets.slice(0, limit);
    return {
      ...feed,
      tweets: kept,
      result_count: kept.length,
      // Over-fetching to survive the filters means even more paid-for records get
      // dropped here than on the primary channel; keep them for the cache.
      ...(kept.length !== fetched.length ? { billed_tweets: fetched } : {}),
    };
  }

  /** Full-archive search (beyond the 7-day recent window). */
  async searchTweetsFullArchive(query: string, maxResults = PAGE_MAX): Promise<NormalizedFeed> {
    return this.paginate(
      "/tweets/search/all",
      {
        query,
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
      },
      maxResults,
      "x-api-v2:/tweets/search/all"
    );
  }

  async getTweets(tweetIds: string[]): Promise<NormalizedFeed> {
    const env = await this.get<V2Envelope>("/tweets", {
      ids: tweetIds.join(","),
      "tweet.fields": TWEET_FIELDS,
      "user.fields": USER_FIELDS,
      expansions: "author_id",
    });
    return normalizeV2Feed(env, "x-api-v2:/tweets");
  }

  async getArticle(_tweetId: string): Promise<never> {
    throw new Error(
      "X API v2 exposes no long-form article endpoint. This tool was served by " +
        "twitterapi.io (retired 26-07-20) and has no official replacement. " +
        "Use get_tweet for the post itself, or the official hosted MCP (api.x.com/mcp) " +
        "which has article draft/publish tools."
    );
  }

  async getArticleMarkdown(_tweetId: string): Promise<never> {
    return this.getArticle(_tweetId);
  }

  async getUserInfo(userName: string): Promise<{ author: NormalizedAuthor; source: string }> {
    const key = userName.replace(/^@/, "");
    const env = await this.get<{ data?: V2User }>(`/users/by/username/${key}`, {
      "user.fields": USER_FIELDS,
    });
    if (!env.data) throw new Error(`X API v2: user @${key} not found`);
    this.userIdCache.set(key.toLowerCase(), env.data.id);
    return {
      author: normalizeV2User(env.data),
      source: "x-api-v2:/users/by/username",
    };
  }

  async getUserTimeline(userName: string, count: number): Promise<NormalizedFeed> {
    const id = await this.resolveUserId(userName);
    return this.paginate(
      `/users/${id}/tweets`,
      {
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
      },
      count,
      `x-api-v2:/users/${id}/tweets`,
      PAGE_MIN_TIMELINE
    );
  }

  private async getUserList(
    userName: string,
    kind: "followers" | "following",
    count: number
  ): Promise<{ users: NormalizedAuthor[]; next_cursor: string | null; source: string }> {
    const id = await this.resolveUserId(userName);
    const users: NormalizedAuthor[] = [];
    let token: string | undefined;

    while (users.length < count) {
      const env = await this.get<{ data?: V2User[]; meta?: { next_token?: string } }>(
        `/users/${id}/${kind}`,
        {
          "user.fields": USER_FIELDS,
          max_results: Math.min(Math.max(count - users.length, 1), 1000),
          pagination_token: token,
        }
      );
      const page = env.data ?? [];
      users.push(...page.map(normalizeV2User));
      token = env.meta?.next_token;
      if (!token || page.length === 0) break;
    }

    return {
      users: users.slice(0, count),
      next_cursor: token ?? null,
      source: `x-api-v2:/users/${id}/${kind}`,
    };
  }

  async getUserFollowers(userName: string, pageSize: number) {
    return this.getUserList(userName, "followers", pageSize);
  }

  async getUserFollowing(userName: string, count: number) {
    return this.getUserList(userName, "following", count);
  }

  async getUserMentions(userName: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    const id = await this.resolveUserId(userName);
    return this.paginate(
      `/users/${id}/mentions`,
      {
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
        pagination_token: cursor,
        // v2 takes RFC3339 here, not the unix seconds the other provider wants.
        start_time: window?.sinceTime ? new Date(window.sinceTime * 1000).toISOString() : undefined,
        end_time: window?.untilTime ? new Date(window.untilTime * 1000).toISOString() : undefined,
      },
      PAGE_MAX,
      `x-api-v2:/users/${id}/mentions`,
      PAGE_MIN_TIMELINE
    );
  }

  /**
   * v2 has no replies endpoint; replies are recovered by searching the
   * conversation. Consequence to keep visible: the recent-search window is
   * 7 days, so replies to older posts are not retrievable this way.
   */
  async getTweetReplies(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const feed = await this.paginate(
      "/tweets/search/recent",
      {
        query: `conversation_id:${tweetId} is:reply`,
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
        pagination_token: cursor,
      },
      PAGE_MAX,
      "x-api-v2:/tweets/search/recent?conversation_id (replies)"
    );
    feed.unavailable_fields = ["replies older than the 7-day recent-search window"];
    return feed;
  }

  async getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    const feed = await this.paginate(
      `/tweets/${tweetId}/quote_tweets`,
      {
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
        pagination_token: cursor,
      },
      PAGE_MAX,
      `x-api-v2:/tweets/${tweetId}/quote_tweets`
    );
    // v2's quote_tweets takes no time bounds. Silently ignoring a window the
    // caller asked for would make an unfiltered answer look filtered, so say it.
    if (window?.sinceTime || window?.untilTime) {
      feed.unavailable_fields = [
        ...(feed.unavailable_fields ?? []),
        "time window (sinceTime/untilTime) — /2/tweets/:id/quote_tweets accepts no time bounds; results are unfiltered",
      ];
    }
    return feed;
  }

  /** Root post plus every reachable post in its conversation. */
  async getTweetThread(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const root = await this.getTweets([tweetId]);
    const rest = await this.paginate(
      "/tweets/search/recent",
      {
        query: `conversation_id:${tweetId}`,
        "tweet.fields": TWEET_FIELDS,
        "user.fields": USER_FIELDS,
        expansions: "author_id",
        pagination_token: cursor,
      },
      PAGE_MAX,
      "x-api-v2:/tweets/search/recent?conversation_id (thread)"
    );

    const seen = new Set<string>();
    const tweets = [...root.tweets, ...rest.tweets].filter((t) =>
      seen.has(t.id) ? false : (seen.add(t.id), true)
    );

    return {
      tweets,
      next_cursor: rest.next_cursor,
      result_count: tweets.length,
      source: "x-api-v2:/tweets + /tweets/search/recent?conversation_id",
      unavailable_fields: ["thread posts older than the 7-day recent-search window"],
    };
  }

  /**
   * Location trends (`/2/trends/by/woeid/:id`) reject OAuth 1.0a user context
   * (verified 26-09-10: HTTP 403 "Supported authentication types are
   * [OAuth 2.0 Application-Only]"). The personalized-trends endpoint does work,
   * so it is returned instead — labelled, never passed off as the requested
   * location.
   */
  async getTrends(woeid: string): Promise<{
    trends: unknown;
    source: string;
    requested_woeid: string;
    degraded: true;
    note: string;
  }> {
    const env = await this.get<{ data?: unknown }>("/users/personalized_trends");
    return {
      trends: env.data ?? [],
      source: "x-api-v2:/users/personalized_trends",
      requested_woeid: woeid,
      degraded: true,
      note:
        "Location-based trends require OAuth 2.0 App-Only auth, which this client " +
        "does not hold; these are the authenticated account's personalized trends, " +
        "NOT trends for the requested location.",
    };
  }

  async searchUsers(_query: string, _cursor?: string): Promise<never> {
    throw new Error(
      "X API v2 has no user-search endpoint. This tool was served by twitterapi.io " +
        "(retired 26-07-20). Use get_user for a known handle, or search_tweets and " +
        "read the authors off the results."
    );
  }
}
