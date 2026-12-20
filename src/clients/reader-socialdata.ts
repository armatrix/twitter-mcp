import type { NormalizedFeed } from "../lib/v2-to-normalized.js";
import type { NormalizedAuthor, NormalizedTweet } from "../lib/normalize-tweet.js";
import type { SearchFilters, TimeWindow } from "../cache/read-port.js";
import {
  classifyDefault,
  httpFailure,
  probeFailure,
  type FailureKind,
  type ProbeResult,
  type ReadChannel,
} from "./channel.js";

const BASE_URL = "https://api.socialdata.tools";

/** Search, timeline and comment pages are ~20 records; the thread page is ~30. */
const PAGE = 20;
/** Hard ceiling on pages per call — a spend cap, not a correctness limit. */
const MAX_PAGES = 25;
/** Batch endpoints accept at most 100 ids per request. */
const BATCH = 100;

export interface SocialDataOptions {
  apiKey: string;
  /**
   * Handle → numeric id from somewhere free (the local store). Followers,
   * following and timeline are addressed by id, so without this every such call
   * pays one extra profile lookup.
   */
  lookupUserId?: (handle: string) => string | null;
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

/** SocialData's tweet object (Twitter v1.1-like, snake_case). */
interface SdTweet {
  id_str?: string;
  tweet_created_at?: string;
  text?: string | null;
  full_text?: string | null;
  source?: string;
  lang?: string;
  in_reply_to_status_id_str?: string | null;
  in_reply_to_user_id_str?: string | null;
  in_reply_to_screen_name?: string | null;
  conversation_id_str?: string | null;
  quote_count?: number;
  reply_count?: number;
  retweet_count?: number;
  favorite_count?: number;
  views_count?: number | null;
  bookmark_count?: number;
  user?: SdUser;
  quoted_status?: SdTweet | null;
  retweeted_status?: SdTweet | null;
}

interface SdUser {
  id_str?: string;
  name?: string;
  screen_name?: string;
  location?: string | null;
  description?: string | null;
  verified?: boolean;
  is_blue_verified?: boolean;
  followers_count?: number;
  friends_count?: number;
  created_at?: string;
  profile_image_url_https?: string;
}

interface SdTweets {
  next_cursor?: string | null;
  tweets?: SdTweet[];
}

interface SdUsers {
  next_cursor?: string | null;
  users?: SdUser[];
}

/** Profile in the xdata shape, plus the creation date the user table prints. */
export type SdAuthor = NormalizedAuthor & { createdAt?: string };

function cleanSource(raw: string | undefined): string {
  const s = raw ?? "";
  const m = s.match(/>([^<]+)<\/a>/);
  return m ? m[1]! : s;
}

export function mapUser(u: SdUser | undefined): SdAuthor {
  const handle = u?.screen_name ?? "";
  return {
    type: "user",
    id: u?.id_str ?? "",
    userName: handle,
    name: u?.name ?? "",
    url: handle ? `https://x.com/${handle}` : "",
    isVerified: u?.verified === true,
    isBlueVerified: u?.is_blue_verified ?? u?.verified === true,
    followers: u?.followers_count ?? 0,
    following: u?.friends_count ?? 0,
    description: u?.description ?? "",
    location: u?.location ?? "",
    profilePicture: u?.profile_image_url_https ?? "",
    createdAt: u?.created_at,
  };
}

/**
 * Map one SocialData tweet onto `NormalizedTweet`. Returns null for an object
 * with no id — a record that cannot be keyed must not enter the store.
 */
export function mapTweet(t: SdTweet | null | undefined): NormalizedTweet | null {
  const id = t?.id_str;
  if (!t || !id) return null;
  const author = mapUser(t.user);
  const inReplyToId = t.in_reply_to_status_id_str || null;
  const out: NormalizedTweet = {
    type: "tweet",
    id,
    url: author.userName ? `https://x.com/${author.userName}/status/${id}` : `https://x.com/i/web/status/${id}`,
    // `full_text` carries long posts in full; `text` is null on most payloads.
    text: t.full_text ?? t.text ?? "",
    source: cleanSource(t.source),
    createdAt: t.tweet_created_at ?? "",
    lang: t.lang ?? "",
    retweetCount: t.retweet_count ?? 0,
    replyCount: t.reply_count ?? 0,
    likeCount: t.favorite_count ?? 0,
    quoteCount: t.quote_count ?? 0,
    viewCount: t.views_count ?? 0,
    bookmarkCount: t.bookmark_count ?? 0,
    isReply: inReplyToId !== null,
    inReplyToId,
    inReplyToUserId: t.in_reply_to_user_id_str || null,
    inReplyToUsername: t.in_reply_to_screen_name || null,
    // Not in SocialData's documented schema. For a root post the id *is* the
    // conversation; for a reply it is unknown, and an empty string stores NULL
    // rather than a wrong id.
    conversationId: t.conversation_id_str || (inReplyToId === null ? id : ""),
    author,
  };
  const rt = mapTweet(t.retweeted_status);
  if (rt) out.retweetedTweet = rt;
  const qt = mapTweet(t.quoted_status);
  if (qt) out.quotedTweet = qt;
  return out;
}

function mapTweets(list: SdTweet[] | undefined): NormalizedTweet[] {
  return (list ?? []).map(mapTweet).filter((t): t is NormalizedTweet => t !== null);
}

const bare = (h: string) => h.replace(/^@/, "");

/**
 * SocialData adapter — the primary read channel since 26-12-20 (twitterapi.io
 * was discontinued 26-12-19).
 *
 * Why it is primary: $0.0002 per returned item, flat across tweets, profiles
 * and follower entries (~25x cheaper than the official $0.005/post), it honours
 * every x.com search operator (`min_faves:`, `since_time:`, `conversation_id:`),
 * and it covers article bodies, retweeters, verified followers and follow
 * checks that v2 lacks. It has no trends and no user search; those route to the
 * official API and the cookie session respectively.
 *
 * Shapes follow socialdata.tools/openapi.yaml (fetched 26-12-20). Not yet run
 * against the live API — Aaron has no key yet — so every mapping here is
 * pinned by a unit test against the documented example payloads.
 */
export class SocialDataReader implements ReadChannel {
  readonly name = "socialdata" as const;
  private apiKey: string;
  private lookupUserId?: (handle: string) => string | null;
  private doFetch: typeof fetch;
  private idCache = new Map<string, string>();

  constructor(opts: SocialDataOptions) {
    this.apiKey = opts.apiKey;
    this.lookupUserId = opts.lookupUserId;
    this.doFetch = opts.fetch ?? fetch;
  }

  classify(err: unknown): FailureKind | null {
    return classifyDefault(err);
  }

  /** `GET /user/balance` — account endpoint, returns no X data, so nothing to bill. */
  async probe(): Promise<ProbeResult> {
    try {
      const r = await this.request<{ balance_usd?: number | string }>("GET", "/user/balance");
      const usd = Number(r.balance_usd ?? 0);
      if (!(usd > 0)) return { state: "quota", detail: `balance $${usd.toFixed(4)}` };
      return { state: "ok", detail: `balance $${usd.toFixed(4)}` };
    } catch (err) {
      return probeFailure(this, err);
    }
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    params: Record<string, string | number | undefined> = {},
    body?: unknown
  ): Promise<T> {
    const url = new URL(`${BASE_URL}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const res = await this.doFetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      // 401 bad key · 402 balance empty · 403 key lacks permission · 429 throttle
      // · 5xx upstream. 404 (no such tweet/user) and 422 (bad parameter) stay
      // request errors: the next channel would answer the same.
      throw httpFailure("socialdata", `${method} ${path}`, res.status, await res.text(), { forbiddenIsAuth: true });
    }
    return (await res.json()) as T;
  }

  private src(endpoint: string): string {
    return `socialdata:${endpoint}`;
  }

  /** Follow `next_cursor` until `limit` records or the pages run out. */
  private async pageTweets(
    path: string,
    params: Record<string, string | number | undefined>,
    limit: number,
    cursor?: string
  ): Promise<{ tweets: NormalizedTweet[]; next_cursor: string | null }> {
    const tweets: NormalizedTweet[] = [];
    let next: string | null | undefined = cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r: SdTweets = await this.request<SdTweets>("GET", path, { ...params, cursor: next ?? undefined });
      const got = mapTweets(r.tweets);
      tweets.push(...got);
      next = r.next_cursor || null;
      if (!next || got.length === 0 || tweets.length >= limit) break;
    }
    return { tweets, next_cursor: next ?? null };
  }

  private async pageUsers(
    path: string,
    limit: number,
    cursor?: string
  ): Promise<{ users: SdAuthor[]; next_cursor: string | null }> {
    const users: SdAuthor[] = [];
    let next: string | null | undefined = cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r: SdUsers = await this.request<SdUsers>("GET", path, { cursor: next ?? undefined });
      const got = (r.users ?? []).map(mapUser).filter((u: SdAuthor) => u.id !== "");
      users.push(...got);
      next = r.next_cursor || null;
      if (!next || got.length === 0 || users.length >= limit) break;
    }
    return { users, next_cursor: next ?? null };
  }

  private feed(tweets: NormalizedTweet[], next: string | null, endpoint: string): NormalizedFeed {
    return { tweets, next_cursor: next, result_count: tweets.length, source: this.src(endpoint) };
  }

  /** Followers / following / timeline take a numeric id; a handle costs one profile read unless the store knows it. */
  private async userId(handleOrId: string): Promise<string> {
    const key = bare(handleOrId);
    if (/^\d+$/.test(key)) return key;
    const lower = key.toLowerCase();
    const known = this.idCache.get(lower) ?? this.lookupUserId?.(lower) ?? null;
    if (known) return known;
    const id = (await this.getUserInfo(key)).author.id;
    if (!id) throw new Error(`socialdata: user @${key} not found`);
    return id;
  }

  // --- ReadPort ------------------------------------------------------------

  async searchTweets(query: string, queryType = "Latest", filters?: SearchFilters): Promise<NormalizedFeed> {
    const limit = filters?.max_results ?? PAGE;
    const type = queryType === "Top" ? "Top" : "Latest";
    const page = await this.pageTweets("/twitter/search", { query, type }, limit);

    const fetched = page.tweets;
    let tweets = fetched;
    if (filters?.exclude_replies) tweets = tweets.filter((t) => !t.isReply);
    if (filters?.min_likes !== undefined) tweets = tweets.filter((t) => t.likeCount >= filters.min_likes!);
    if (filters?.min_followers !== undefined) tweets = tweets.filter((t) => t.author.followers >= filters.min_followers!);
    tweets = tweets.slice(0, limit);

    const out = this.feed(tweets, page.next_cursor, `/twitter/search?type=${type}`);
    // Every fetched row was billed; hand the dropped ones to the cache.
    if (tweets.length !== fetched.length) out.billed_tweets = fetched;
    return out;
  }

  /** SocialData search is already full-archive; history is reached with `since:` / `until:` in the query. */
  async searchTweetsFullArchive(query: string, maxResults = PAGE): Promise<NormalizedFeed> {
    return this.searchTweets(query, "Latest", { max_results: maxResults });
  }

  /** `POST /twitter/tweets-by-ids`, 100 ids per request; unknown ids are simply absent. */
  async getTweets(tweetIds: string[]): Promise<NormalizedFeed> {
    const tweets: NormalizedTweet[] = [];
    for (let i = 0; i < tweetIds.length; i += BATCH) {
      const ids = tweetIds.slice(i, i + BATCH);
      const r = await this.request<SdTweet[] | SdTweets>("POST", "/twitter/tweets-by-ids", {}, { ids });
      tweets.push(...mapTweets(Array.isArray(r) ? r : r.tweets));
    }
    return this.feed(tweets, null, "/twitter/tweets-by-ids");
  }

  async getUserInfo(userName: string): Promise<{ author: SdAuthor; source: string }> {
    const key = bare(userName);
    const u = await this.request<SdUser>("GET", `/twitter/user/${encodeURIComponent(key)}`);
    const author = mapUser(u);
    if (!author.id) throw new Error(`socialdata: user @${key} not found`);
    this.idCache.set(key.toLowerCase(), author.id);
    return { author, source: this.src("/twitter/user") };
  }

  async getUserTimeline(userName: string, count: number): Promise<NormalizedFeed> {
    const id = await this.userId(userName);
    const page = await this.pageTweets(`/twitter/user/${id}/tweets`, {}, count);
    return this.feed(page.tweets.slice(0, count), page.next_cursor, "/twitter/user/{id}/tweets");
  }

  async getTweetTimelineByUserId(
    userId: string,
    opts?: { cursor?: string; includeReplies?: boolean }
  ): Promise<NormalizedFeed> {
    const tail = opts?.includeReplies ? "tweets-and-replies" : "tweets";
    const page = await this.pageTweets(`/twitter/user/${bare(userId)}/${tail}`, {}, PAGE, opts?.cursor);
    return this.feed(page.tweets, page.next_cursor, `/twitter/user/{id}/${tail}`);
  }

  async getUserFollowers(userName: string, pageSize: number) {
    const id = await this.userId(userName);
    const r = await this.pageUsers(`/twitter/user/${id}/followers`, pageSize);
    return { users: r.users.slice(0, pageSize), next_cursor: r.next_cursor, source: this.src("/twitter/user/{id}/followers") };
  }

  async getUserFollowing(userName: string, count: number) {
    const id = await this.userId(userName);
    const r = await this.pageUsers(`/twitter/user/${id}/following`, count);
    return { users: r.users.slice(0, count), next_cursor: r.next_cursor, source: this.src("/twitter/user/{id}/following") };
  }

  /**
   * The mentions endpoint takes no time bounds. With a window, the same set is
   * asked of search instead (`@user -from:user since_time: until_time:`), which
   * the docs give as the equivalent query — filtering server-side is the point,
   * because every returned row is billed.
   */
  async getUserMentions(userName: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    const h = bare(userName);
    if (window?.sinceTime || window?.untilTime) {
      const q = [`@${h}`, `-from:${h}`];
      if (window.sinceTime) q.push(`since_time:${window.sinceTime}`);
      if (window.untilTime) q.push(`until_time:${window.untilTime}`);
      const page = await this.pageTweets("/twitter/search", { query: q.join(" "), type: "Latest" }, PAGE, cursor);
      return this.feed(page.tweets, page.next_cursor, "/twitter/search (mentions window)");
    }
    const r = await this.request<SdTweets>("GET", `/twitter/user/${encodeURIComponent(h)}/mentions`, { cursor });
    return this.feed(mapTweets(r.tweets), r.next_cursor || null, "/twitter/user/{username}/mentions");
  }

  async getTweetReplies(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const r = await this.request<SdTweets>("GET", `/twitter/tweets/${tweetId}/comments`, { cursor });
    return this.feed(mapTweets(r.tweets), r.next_cursor || null, "/twitter/tweets/{id}/comments");
  }

  /** Same window trick as mentions: `quoted_tweet_id:` search when bounds are given. */
  async getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow): Promise<NormalizedFeed> {
    if (window?.sinceTime || window?.untilTime) {
      const q = [`quoted_tweet_id:${tweetId}`];
      if (window.sinceTime) q.push(`since_time:${window.sinceTime}`);
      if (window.untilTime) q.push(`until_time:${window.untilTime}`);
      const page = await this.pageTweets("/twitter/search", { query: q.join(" "), type: "Latest" }, PAGE, cursor);
      return this.feed(page.tweets, page.next_cursor, "/twitter/search (quotes window)");
    }
    const r = await this.request<SdTweets>("GET", `/twitter/tweets/${tweetId}/quotes`, { cursor });
    return this.feed(mapTweets(r.tweets), r.next_cursor || null, "/twitter/tweets/{id}/quotes");
  }

  async getTweetThread(tweetId: string, cursor?: string): Promise<NormalizedFeed> {
    const r = await this.request<SdTweets>("GET", `/twitter/thread/${tweetId}`, { cursor });
    return this.feed(mapTweets(r.tweets), r.next_cursor || null, "/twitter/thread/{id}");
  }

  /**
   * `GET /v2/twitter/article/{id}` returns the article already rendered as
   * Markdown. An id that is an ordinary long post still answers 200 with
   * `markdown_source: "tweet_text"` and `article: null`; that is passed on
   * as-is rather than dressed up as an article.
   */
  async getArticle(tweetId: string): Promise<unknown> {
    const r = await this.request<
      SdTweet & {
        markdown?: string;
        markdown_source?: string;
        article?: { id_str?: string; title?: string; preview_text?: string; cover_url?: string | null; published_at?: string } | null;
      }
    >("GET", `/v2/twitter/article/${tweetId}`);
    const tweet = mapTweet(r);
    const title = r.article?.title;
    let markdown = r.markdown ?? "";
    if (title && !markdown.trimStart().startsWith("#")) markdown = `# ${title}\n\n${markdown}`;
    return {
      id: tweetId,
      is_article: r.markdown_source === "article",
      markdown_source: r.markdown_source ?? null,
      title: title ?? null,
      article: r.article ?? null,
      markdown,
      tweet,
      source: this.src("/v2/twitter/article"),
    };
  }

  async getArticleMarkdown(tweetId: string): Promise<string> {
    return ((await this.getArticle(tweetId)) as { markdown: string }).markdown;
  }

  async getRetweeters(tweetId: string, cursor?: string) {
    const r = await this.request<SdUsers>("GET", `/twitter/tweets/${tweetId}/retweeted_by`, { cursor });
    return { users: (r.users ?? []).map(mapUser), next_cursor: r.next_cursor || null, source: this.src("/twitter/tweets/{id}/retweeted_by") };
  }

  async getVerifiedFollowers(userIdOrName: string, cursor?: string) {
    const id = await this.userId(userIdOrName);
    const r = await this.request<SdUsers>("GET", `/twitter/user/${id}/verified-followers`, { cursor });
    return { users: (r.users ?? []).map(mapUser), next_cursor: r.next_cursor || null, source: this.src("/twitter/user/{id}/verified-followers") };
  }

  async batchUserInfo(userIds: string[]) {
    const users: SdAuthor[] = [];
    for (let i = 0; i < userIds.length; i += BATCH) {
      const ids = userIds.slice(i, i + BATCH);
      const r = await this.request<SdUsers>("POST", "/twitter/users-by-ids", {}, { ids });
      users.push(...(r.users ?? []).map(mapUser));
    }
    return { users, source: this.src("/twitter/users-by-ids") };
  }

  /** Extended bio ($0.001/request). Answers `{}` when the user has none. */
  async getUserAbout(userName: string) {
    const r = await this.request<Record<string, unknown>>("GET", `/twitter/user/${encodeURIComponent(bare(userName))}/extended-bio`);
    return { data: r, source: this.src("/twitter/user/{username}/extended-bio") };
  }

  /** $0.004/request plus up to two id lookups — for a targeted pair, never a loop. */
  async checkFollowRelationship(sourceUserName: string, targetUserName: string) {
    const s = await this.userId(sourceUserName);
    const t = await this.userId(targetUserName);
    const r = await this.request<Record<string, unknown>>("GET", `/twitter/user/${s}/following/${t}`);
    return { data: r, source: this.src("/twitter/user/{source}/following/{target}") };
  }

  /**
   * SocialData has no ids-only endpoint: the follower list is fetched in full
   * ($0.0002 per follower) and the ids read off it. The profiles are returned
   * too so the store can keep what was paid for.
   */
  async getFollowerIds(userName: string, opts?: { count?: number; cursor?: string }) {
    const id = await this.userId(userName);
    const r = await this.pageUsers(`/twitter/user/${id}/followers`, opts?.count ?? PAGE, opts?.cursor);
    const users = r.users.slice(0, opts?.count ?? r.users.length);
    return {
      ids: users.map((u) => u.id),
      users,
      next_cursor: r.next_cursor,
      note: "socialdata has no ids-only endpoint; billed as full follower entries",
      source: this.src("/twitter/user/{id}/followers (ids)"),
    };
  }
}
