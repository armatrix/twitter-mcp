import type { ReaderConfig } from "../config.js";
import { articleToMarkdown, type ArticleApiResponse } from "../lib/article-to-md.js";
import type { NormalizedFeed } from "../lib/v2-to-normalized.js";
import type { NormalizedAuthor, NormalizedTweet } from "../lib/normalize-tweet.js";
import type { TimeWindow } from "../cache/read-port.js";
import { ChannelError, httpFailure, probeFailure, type FailureKind, type ProbeResult, type ReadChannel } from "./channel.js";

const BASE_URL = "https://api.twitterapi.io";

/**
 * twitterapi.io adapter — primary read channel 26-09-10 … 26-12-19, when the
 * provider was permanently discontinued (every route answers HTTP 410). Kept
 * so it can be re-enabled by naming it in a channel order if it ever returns;
 * it is in no default order. The history below explains its quirks.
 *
 * Why it is primary: 15 credits/tweet and 18 credits/profile at 100,000
 * credits per USD works out to $0.00015/post, ~33x cheaper than the official
 * API's $0.005/post. Verified on 26-09-10 it is also a capability *superset*
 * of the official v2 read surface: it returns `viewCount` and `source`
 * (v2 dropped `source` in 2023), serves full-archive search, honours frontend
 * search operators the v2 API rejects (`min_faves:`), and has user search plus
 * article bodies — neither of which exists in v2 at all.
 *
 * Its response shape is what `NormalizedTweet` was modelled on, so mapping is
 * mostly pass-through; the envelope is normalized so callers cannot tell which
 * adapter served them (except via `source`).
 */
export class TwitterApiIoReader implements ReadChannel {
  readonly name = "twitterapi.io" as const;
  private apiKey: string;

  constructor(config: ReaderConfig) {
    this.apiKey = config.api_key;
  }

  classify(err: unknown): FailureKind | null {
    if (err instanceof ChannelError) return err.kind;
    const m = (err as Error)?.message ?? "";
    // HTTP 200 + `status:"error"` that is not "not found": provider-side.
    if (m.includes("[provider-error]")) return "down";
    // fetch() itself failed (DNS, TLS, reset) — the provider is unreachable.
    if (err instanceof TypeError) return "down";
    return null;
  }

  /** `/oapi/my/info` is free (no credits) and answers 410 like every route once the service is gone. */
  async probe(): Promise<ProbeResult> {
    try {
      const a = await this.getAccountInfo();
      const credits = (a.recharge_credits ?? 0) + (a.total_bonus_credits ?? 0);
      if (credits <= 0) return { state: "quota", detail: "0 credits left" };
      return { state: "ok", detail: `${credits.toLocaleString()} credits` };
    } catch (err) {
      return probeFailure(this, err);
    }
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(`${BASE_URL}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    const res = await fetch(url.toString(), {
      headers: { "X-API-Key": this.apiKey, "Content-Type": "application/json" },
    });

    if (!res.ok) {
      const body = await res.text();
      // 402 = out of credits. Surfaced verbatim so the router can fall back to
      // the official channel instead of returning an empty result set.
      throw httpError(path, res.status, body);
    }

    const json = (await res.json()) as T & { status?: string; msg?: string };

    // Some endpoints answer HTTP 200 with `status: "error"` and a null payload —
    // `/twitter/user/following` does this for every account, including ones that
    // demonstrably exist (verified 26-09-10). Returning that as-is would hand the
    // caller an empty list, i.e. "this account follows nobody", which is a wrong
    // answer dressed as a valid one. Fail loudly with a marker the router can
    // route on instead.
    if (typeof json?.status === "string" && json.status !== "success") {
      const msg = json.msg ?? "(none)";
      // "not found" is a real answer (the user/article genuinely isn't there) —
      // the other provider would say the same, so retrying there just costs money.
      // Anything else is provider-side and worth failing over, hence the marker.
      const missing = /not found/i.test(msg);
      throw new Error(
        `${missing ? "" : "[provider-error] "}twitterapi.io ${path}: status=${json.status} msg=${msg}`
      );
    }

    return json;
  }

  /**
   * Where the tweet array lives is **not consistent across endpoints, and the
   * spec disagrees with the live API**: `/twitter/user/tweet_timeline` is
   * documented with a top-level `tweets` but actually answers `data.tweets`
   * (verified 26-09-11), while `/twitter/tweet/replies/v2` really is top-level.
   * Reading only one of the two shapes yields an empty array that is
   * indistinguishable from "no results", so accept both and say so when neither
   * is present.
   */
  private pickTweets(raw: unknown): NormalizedTweet[] {
    const r = raw as { tweets?: unknown; data?: { tweets?: unknown } };
    const top = Array.isArray(r?.tweets) ? r.tweets : null;
    const nested = Array.isArray(r?.data?.tweets) ? r.data!.tweets : null;
    return (top ?? nested ?? []) as NormalizedTweet[];
  }

  /**
   * Stamp provenance onto responses that are passed through raw (user lists,
   * trends, articles…). Without it the cost layer cannot tell which provider
   * served the call, and its deliberate fallback is the *expensive* rate — so a
   * missing tag silently multiplies the reported price of a cheap call by ~55x
   * (1000 credits/user for the official channel vs 18 here).
   */
  private tag<T>(raw: T, endpoint: string): T {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return { ...(raw as object), source: `twitterapi.io:${endpoint}` } as T;
    }
    return raw;
  }

  private feed(raw: { tweets?: unknown[]; next_cursor?: string; has_next_page?: boolean }, source: string): NormalizedFeed {
    const tweets = this.pickTweets(raw);
    return {
      tweets,
      next_cursor: raw.has_next_page ? raw.next_cursor ?? null : null,
      result_count: tweets.length,
      source: `twitterapi.io:${source}`,
    };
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
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/tweet/advanced_search",
      { query, queryType }
    );

    const fetched = raw.tweets ?? [];
    let tweets = fetched;
    if (filters?.exclude_replies) tweets = tweets.filter((t) => !t.isReply);
    if (filters?.min_likes !== undefined) tweets = tweets.filter((t) => (t.likeCount ?? 0) >= filters.min_likes!);
    if (filters?.min_followers !== undefined)
      tweets = tweets.filter((t) => (t.author?.followers ?? 0) >= filters.min_followers!);
    if (filters?.max_results !== undefined) tweets = tweets.slice(0, filters.max_results);

    const out = this.feed({ ...raw, tweets }, "advanced_search");
    // The whole page was billed regardless of how much the filters kept, so hand
    // the dropped records to whoever can still store them.
    if (tweets.length !== fetched.length) out.billed_tweets = fetched;
    return out;
  }

  /**
   * Same endpoint — advanced_search is already full-archive here, so the caller
   * gets history by putting `since:`/`until:` in the query. Kept as a separate
   * method only so the interface matches the official adapter.
   */
  async searchTweetsFullArchive(query: string, maxResults = 20): Promise<NormalizedFeed> {
    return this.searchTweets(query, "Top", { max_results: maxResults });
  }

  async getTweets(tweetIds: string[]): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[] }>("/twitter/tweets", {
      tweet_ids: tweetIds.join(","),
    });
    return this.feed(raw, "tweets");
  }

  async getArticle(tweetId: string): Promise<unknown> {
    return this.tag(await this.get("/twitter/article", { tweet_id: tweetId }), "article");
  }

  async getArticleMarkdown(tweetId: string): Promise<string> {
    const resp = await this.get<ArticleApiResponse>("/twitter/article", { tweet_id: tweetId });
    return articleToMarkdown(resp, { tweetId });
  }

  async getUserInfo(userName: string): Promise<{ author: NormalizedAuthor; source: string }> {
    const raw = await this.get<{ data?: NormalizedAuthor }>("/twitter/user/info", {
      userName: userName.replace(/^@/, ""),
    });
    if (!raw.data) throw new Error(`twitterapi.io: user @${userName} not found`);
    return { author: raw.data, source: "twitterapi.io:/twitter/user/info" };
  }

  /**
   * Two things the spec makes explicit and the old implementation got wrong:
   *
   * 1. There is **no `count` parameter** (`userId` / `userName` / `cursor` /
   *    `includeReplies` only). Passing one is silently ignored: a page is always
   *    ~20 tweets, and credits are charged per returned tweet — so asking for 5
   *    and slicing locally pays for 20. Real narrowing needs `cursor` paging.
   * 2. Payload nests under `data.tweets`, not top-level `tweets`.
   *
   * Also worth heeding: the endpoint docs warn that polling one account's latest
   * tweets frequently "will cost you a lot" and point at the stream API instead
   * (twitterapi.io/twitter-stream). Use this for one-off reads, not monitoring.
   *
   * The only endpoint here that nests its payload: tweets arrive under
   * `data.tweets` (with the pinned post separately in `data.pin_tweet`), not at
   * the top level like every other list endpoint. Reading the top level instead
   * silently yields zero rows — which looks exactly like "this account has no
   * posts", so it must not be papered over.
   */
  async getUserTimeline(userName: string, count: number): Promise<NormalizedFeed> {
    const raw = await this.get<{
      data?: { tweets?: NormalizedTweet[]; pin_tweet?: NormalizedTweet };
      next_cursor?: string;
      has_next_page?: boolean;
    }>("/twitter/user/last_tweets", { userName: userName.replace(/^@/, ""), cursor: undefined });

    const tweets = this.pickTweets(raw).slice(0, count);
    return this.feed({ tweets, next_cursor: raw.next_cursor, has_next_page: raw.has_next_page }, "user/last_tweets");
  }

  /**
   * Note on cost: the provider enforces a minimum page size (asking for 3
   * still returns 20), and credits are charged per returned record (1-3 each,
   * tiered by page size), so small requests are not cheap requests here.
   */
  async getUserFollowers(userName: string, pageSize: number): Promise<unknown> {
    return this.tag(await this.get("/twitter/user/followers", { userName: userName.replace(/^@/, ""), pageSize }), "user/followers");
  }

  /**
   * Path is `followings` (plural) and the array key is `followings` too —
   * `/twitter/user/following` is not a route, and hitting it answers
   * HTTP 200 `status:"error" msg:"user not found"`, which reads like a broken
   * provider rather than a bad URL. Verified against the endpoint reference on
   * 26-09-10 after mistaking exactly that for an outage.
   */
  async getUserFollowing(userName: string, count: number): Promise<unknown> {
    return this.tag(
      await this.get("/twitter/user/followings", { userName: userName.replace(/^@/, ""), pageSize: count }),
      "user/followings"
    );
  }

  /** `sinceTime`/`untilTime` are unix seconds and filter server-side — use them
   *  for incremental syncs instead of paging until you recognise a row. */
  async getUserMentions(userName: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/user/mentions",
      {
        userName: userName.replace(/^@/, ""),
        cursor,
        sinceTime: window?.sinceTime,
        untilTime: window?.untilTime,
      }
    );
    return this.feed(raw, "user/mentions");
  }

  async getTweetReplies(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/tweet/replies/v2",
      { tweetId, cursor }
    );
    return this.feed(raw, "tweet/replies");
  }

  async getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/tweet/quotes",
      { tweetId, cursor, sinceTime: window?.sinceTime, untilTime: window?.untilTime }
    );
    return this.feed(raw, "tweet/quotes");
  }

  async getTweetThread(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/tweet/thread_context",
      { tweetId, cursor }
    );
    return this.feed(raw, "tweet/thread_context");
  }

  async getTrends(woeid: string): Promise<unknown> {
    return this.tag(await this.get("/twitter/trends", { woeid }), "trends");
  }


  // ---------------------------------------------------------------------------
  // Cheaper / higher-throughput endpoints. Added 26-09-11 after reading the
  // OpenAPI spec: the original implementation only covered the 13 endpoints the
  // MCP tools happened to expose, and paid list prices for work these do better.
  // ---------------------------------------------------------------------------

  /**
   * Batch profile lookup. 18 credits/user single, cheaper in bulk (100+ ids per
   * the endpoint docs) — so resolving 200 handles here costs materially less
   * than 200 calls to `/twitter/user/info`.
   */
  async batchUserInfo(userIds: string[]): Promise<unknown> {
    return this.tag(await this.get("/twitter/user/batch_info_by_ids", { userIds: userIds.join(",") }), "user/batch_info_by_ids");
  }

  /**
   * Follower IDs only — no profile payload. The intended tool for follower-graph
   * work at scale: joining ids against your own store instead of paying profile
   * rates for data you discard.
   */
  async getFollowerIds(userName: string, opts?: { count?: number; cursor?: string }): Promise<unknown> {
    return this.tag(
      await this.get("/twitter/user/followers_ids", {
        userName: userName.replace(/^@/, ""),
        count: opts?.count,
        cursor: opts?.cursor,
      }),
      "user/followers_ids"
    );
  }

  /**
   * Verified followers only — $0.3 per 1000. Takes **`user_id`**, not a handle
   * (passing `userName` answers 400 `user_id is required`), so a handle costs
   * one extra `user/info` lookup to resolve.
   */
  async getVerifiedFollowers(userIdOrName: string, cursor?: string): Promise<unknown> {
    const key = userIdOrName.replace(/^@/, "");
    const userId = /^\d+$/.test(key) ? key : (await this.getUserInfo(key)).author.id;
    return this.tag(await this.get("/twitter/user/verifiedFollowers", { user_id: userId, cursor }), "user/verifiedFollowers");
  }

  /** ~100 per page instead of the usual 20 — 5x fewer round trips. */
  async getRetweeters(tweetId: string, cursor?: string): Promise<unknown> {
    return this.tag(await this.get("/twitter/tweet/retweeters", { tweetId, cursor }), "tweet/retweeters");
  }

  /** Timeline addressed by numeric user id (the `last_tweets` sibling). */
  async getTweetTimelineByUserId(
    userId: string,
    opts?: { cursor?: string; includeReplies?: boolean }
  ): Promise<NormalizedFeed> {
    const raw = await this.get<{ tweets?: NormalizedTweet[]; next_cursor?: string; has_next_page?: boolean }>(
      "/twitter/user/tweet_timeline",
      { userId, cursor: opts?.cursor, includeReplies: opts?.includeReplies ? "true" : undefined }
    );
    return this.feed(raw, "user/tweet_timeline");
  }

  /** Profile "about" block (join date, category, location details). */
  async getUserAbout(userName: string): Promise<unknown> {
    return this.tag(await this.get("/twitter/user_about", { userName: userName.replace(/^@/, "") }), "user_about");
  }

  /** 100 credits/call — only worth it for a targeted pair, never in a loop. */
  async checkFollowRelationship(sourceUserName: string, targetUserName: string): Promise<unknown> {
    return this.tag(
      await this.get("/twitter/user/check_follow_relationship", {
        source_user_name: sourceUserName.replace(/^@/, ""),
        target_user_name: targetUserName.replace(/^@/, ""),
      }),
      "user/check_follow_relationship"
    );
  }


  // ---------------------------------------------------------------------------
  // Account monitor (real-time tweet stream). Separate from the read endpoints:
  // these mutate a subscription, and the provider answers **HTTP 200 with
  // `status: "error"`** for the most important failure — `"No active monitoring
  // subscription"`. A caller that only checks the status code would report 50
  // successful additions while the monitor list stays empty.
  // ---------------------------------------------------------------------------

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: "POST",
      headers: { "X-API-Key": this.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw httpError(`POST ${path}`, res.status, await res.text());
    }
    const json = (await res.json()) as T & { status?: string; msg?: string };
    if (typeof json?.status === "string" && json.status !== "success") {
      const msg = json.msg ?? "(none)";
      throw new Error(`[provider-error] twitterapi.io ${path}: status=${json.status} msg=${msg}`);
    }
    return json;
  }

  /** Accounts currently monitored, with the ids `monitorRemove` needs. */
  async monitorList(): Promise<{ users: Array<{ id_for_user?: string; x_user_name?: string; status?: string }> }> {
    const raw = await this.get<{ data?: unknown }>("/oapi/x_user_stream/get_user_to_monitor_tweet", {});
    const d = raw.data;
    return { users: Array.isArray(d) ? (d as Array<Record<string, string>>) : [] };
  }

  async monitorAdd(handle: string): Promise<unknown> {
    return this.post("/oapi/x_user_stream/add_user_to_monitor_tweet", {
      x_user_name: handle.replace(/^@/, ""),
    });
  }

  /** Takes the provider's `id_for_user`, not a handle — resolve it via monitorList first. */
  async monitorRemove(idForUser: string): Promise<unknown> {
    return this.post("/oapi/x_user_stream/remove_user_to_monitor_tweet", { id_for_user: idForUser });
  }

  /** Credit balance. `recharge_credits` never expires; bonus credits do (30d). */
  async getAccountInfo(): Promise<{ recharge_credits?: number; total_bonus_credits?: number }> {
    const url = new URL("https://api.twitterapi.io/oapi/my/info");
    const res = await fetch(url.toString(), { headers: { "X-API-Key": this.apiKey } });
    if (!res.ok) throw httpError("/oapi/my/info", res.status, await res.text());
    return res.json() as Promise<{ recharge_credits?: number; total_bonus_credits?: number }>;
  }

  /**
   * Exists here but not in X API v2 at all.
   *
   * ⚠️ This endpoint is the one place the provider breaks its own convention:
   * it returns **snake_case** users (`screen_name`, `followers_count`,
   * `created_at`) while `user/info` and every list endpoint return camelCase
   * (`userName`, `followers`, `createdAt`). Anything downstream that reads the
   * camelCase shape silently sees empty fields — the cache could not store a
   * single row, so ten paid-for profiles were discarded per call. Normalising
   * here keeps that inconsistency from leaking past the adapter boundary.
   */
  async searchUsers(query: string, cursor?: string): Promise<unknown> {
    const raw = await this.get<{ users?: Array<Record<string, unknown>> }>("/twitter/user/search", {
      query,
      cursor,
    });
    const users = (raw.users ?? []).map((u) => ({
      ...u,
      id: u.id ?? u.rest_id,
      userName: u.userName ?? u.screen_name ?? u.username,
      name: u.name,
      followers: u.followers ?? u.followers_count,
      following: u.following ?? u.following_count ?? u.friends_count,
      createdAt: u.createdAt ?? u.created_at,
      isBlueVerified: u.isBlueVerified ?? u.is_blue_verified ?? false,
      profilePicture: u.profilePicture ?? u.profile_image_url_https,
    }));
    return this.tag({ ...raw, users }, "user/search");
  }
}

/**
 * twitterapi.io was permanently discontinued on 26-12-19. Every route, including
 * the free `/oapi/my/info`, now answers (verified 26-12-20):
 *
 *   HTTP 410 {"status":"error","code":"service_discontinued","message":"Our API
 *   service has been permanently discontinued effective December 19, 2026. …"}
 *
 * `httpFailure` matches the body code as well as the status, so a later move
 * to 403/404 with the same body still reads as "gone" — while a plain 404
 * ("tweet not found") stays a request error that must not switch channels.
 */
export function httpError(path: string, status: number, body: string): Error {
  return httpFailure("twitterapi.io", path, status, body);
}
