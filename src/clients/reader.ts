import type { Config } from "../config.js";
import { TwitterApiIoReader } from "./reader-twitterapi.js";
import { OfficialReader } from "./reader-official.js";
import type { TimeWindow } from "../cache/read-port.js";

/**
 * Read port with two adapters behind it.
 *
 * Primary  = twitterapi.io  ($0.00015/post, capability superset, full archive)
 * Fallback = official X API v2 ($0.005/post, ~33x more expensive)
 *
 * Why a fallback exists at all: on 26-07-20 twitterapi.io ran out of credits,
 * the key was cleared, and because there was exactly one read adapter the
 * conclusion drawn was "reads are dead" — which then poisoned downstream work
 * for weeks (a 26-09-09 report concluded a topic had no discussion when in
 * fact the channel was simply misconfigured). One provider going dark must
 * degrade cost, not capability.
 *
 * Every fallback is **labelled** in the response (`fallback` field). A silent
 * switch would be worse than the outage: the caller would keep believing it is
 * paying $0.00015/post while actually paying $0.005.
 */

/**
 * Failures worth retrying on the other provider.
 *
 * Two kinds: transport status codes, and `[provider-error]` — an HTTP 200 whose
 * body says `status: "error"`. The second kind matters more, because it is the
 * one that would otherwise surface as an empty-but-successful result.
 *
 * Deliberately NOT included: 400/404. Those mean the request itself is wrong,
 * so the other provider would fail identically and the retry would just cost money.
 */
function isProviderOutage(err: unknown): boolean {
  const m = (err as Error)?.message ?? "";
  // 401 bad/rotated key · 402 out of credits · 429 throttle · 5xx down
  return /\b(401|402|429|5\d\d)\b/.test(m) || m.includes("[provider-error]");
}

type Outcome = { value: unknown; fallback?: { from: string; to: string; reason: string } };

export class ReaderClient {
  private primary: TwitterApiIoReader | null;
  private official: OfficialReader;

  constructor(config: Config) {
    this.primary = config.reader?.api_key ? new TwitterApiIoReader(config.reader) : null;
    this.official = new OfficialReader(config.writer);
  }

  /**
   * Run `pick(primary)`; on a provider outage run `pick(official)` and tag the
   * result. `officialSupports=false` means the official API has no equivalent
   * endpoint, so the primary error is the real answer and must propagate.
   */
  private async route<T>(
    op: string,
    onPrimary: (c: TwitterApiIoReader) => Promise<T>,
    onOfficial: ((c: OfficialReader) => Promise<T>) | null
  ): Promise<T> {
    if (this.primary) {
      try {
        return await onPrimary(this.primary);
      } catch (err) {
        if (!onOfficial || !isProviderOutage(err)) throw err;
        const reason = (err as Error).message.slice(0, 200);
        const out = await onOfficial(this.official);
        return tag(out, {
          from: "twitterapi.io",
          to: "x-api-v2 (OAuth 1.0a)",
          reason: `${op}: ${reason}`,
        });
      }
    }
    if (!onOfficial) {
      throw new Error(
        `${op} is only available via twitterapi.io, and reader.api_key is not configured in config.json.`
      );
    }
    const out = await onOfficial(this.official);
    return tag(out, {
      from: "twitterapi.io",
      to: "x-api-v2 (OAuth 1.0a)",
      reason: `${op}: no reader.api_key configured`,
    });
  }

  searchTweets(
    query: string,
    queryType = "Latest",
    filters?: { min_likes?: number; min_followers?: number; max_results?: number; exclude_replies?: boolean }
  ) {
    return this.route(
      "searchTweets",
      (c) => c.searchTweets(query, queryType, filters),
      (c) => c.searchTweets(query, queryType, filters)
    );
  }

  searchTweetsFullArchive(query: string, maxResults = 20) {
    return this.route(
      "searchTweetsFullArchive",
      (c) => c.searchTweetsFullArchive(query, maxResults),
      (c) => c.searchTweetsFullArchive(query, maxResults)
    );
  }

  getTweets(tweetIds: string[]) {
    return this.route("getTweets", (c) => c.getTweets(tweetIds), (c) => c.getTweets(tweetIds));
  }

  getUserInfo(userName: string) {
    return this.route("getUserInfo", (c) => c.getUserInfo(userName), (c) => c.getUserInfo(userName));
  }

  getUserTimeline(userName: string, count: number) {
    return this.route(
      "getUserTimeline",
      (c) => c.getUserTimeline(userName, count),
      (c) => c.getUserTimeline(userName, count)
    );
  }

  getUserFollowers(userName: string, pageSize: number) {
    return this.route(
      "getUserFollowers",
      (c) => c.getUserFollowers(userName, pageSize),
      (c) => c.getUserFollowers(userName, pageSize)
    );
  }

  getUserFollowing(userName: string, count: number) {
    return this.route(
      "getUserFollowing",
      (c) => c.getUserFollowing(userName, count),
      (c) => c.getUserFollowing(userName, count)
    );
  }

  getUserMentions(userName: string, cursor?: string, window?: TimeWindow) {
    return this.route(
      "getUserMentions",
      (c) => c.getUserMentions(userName, cursor, window),
      (c) => c.getUserMentions(userName, cursor, window)
    );
  }

  getTweetReplies(tweetId: string, cursor?: string) {
    return this.route(
      "getTweetReplies",
      (c) => c.getTweetReplies(tweetId, cursor),
      (c) => c.getTweetReplies(tweetId, cursor)
    );
  }

  getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow) {
    return this.route(
      "getTweetQuotes",
      (c) => c.getTweetQuotes(tweetId, cursor, window),
      (c) => c.getTweetQuotes(tweetId, cursor, window)
    );
  }

  getTweetThread(tweetId: string, cursor?: string) {
    return this.route(
      "getTweetThread",
      (c) => c.getTweetThread(tweetId, cursor),
      (c) => c.getTweetThread(tweetId, cursor)
    );
  }

  getTrends(woeid: string) {
    return this.route("getTrends", (c) => c.getTrends(woeid), (c) => c.getTrends(woeid));
  }

  // --- primary-only: X API v2 has no equivalent endpoint, so no fallback ---

  /** v2 has no user-search endpoint. */
  searchUsers(query: string, cursor?: string) {
    return this.route("searchUsers", (c) => c.searchUsers(query, cursor), null);
  }

  /** v2 cannot read long-form article bodies. */
  getArticle(tweetId: string) {
    return this.route("getArticle", (c) => c.getArticle(tweetId), null);
  }

  getArticleMarkdown(tweetId: string) {
    return this.route("getArticleMarkdown", (c) => c.getArticleMarkdown(tweetId), null);
  }
}

/** Attach provenance without changing the payload's shape for existing callers. */
function tag<T>(value: T, fallback: { from: string; to: string; reason: string }): T {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as object), fallback } as T;
  }
  return value;
}
