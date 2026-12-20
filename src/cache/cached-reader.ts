/**
 * Caching decorator over any `ReadPort`.
 *
 * Decorator, not a patch to `ReaderClient`: the client is the port both the MCP
 * server and the CLI already hold, so caching has to be something you *wrap it
 * in*, not something you edit into it. Swap this out and every caller still
 * works — just more expensively.
 *
 * Three behaviours, in order of how much money they save:
 *
 * 1. **Serve from store.** `getTweets` / `getUserInfo` are keyed by id, so a
 *    fresh row means the API is never called for that record.
 * 2. **Write through.** Search, timeline, replies, quotes and mentions cannot
 *    be cached as *result sets* — the query itself is time-varying, and
 *    returning yesterday's search would be a wrong answer, not a cheap one.
 *    But every tweet and author inside those results is filed away, so the next
 *    keyed read hits. This is where most of the hit rate actually comes from.
 * 3. **Absorb what came free.** Retweeted and quoted tweets ride along inside
 *    the payload at no extra charge; they get stored too, and a later
 *    `getTweets` on them costs nothing.
 *
 * Every response carries a `cache` block. That is not decoration: without it a
 * caller cannot tell a 20-record answer that cost $0.003 from one that cost $0,
 * and an invisible saving is one nobody will trust or maintain.
 */

import type { CacheInfo, ReadPort, SearchFilters, TimeWindow } from "./read-port.js";
import { CacheStore } from "./store.js";
import { channelOf, creditsToUsd, followerCredits, priceOf, profileCredits, tweetCredits, type Channel, type PriceItem } from "./cost.js";

/**
 * Defaults, chosen from what actually changes in the data:
 *
 * - Tweet text is immutable; likes/views are not, and they move fastest in the
 *   first hours after posting. 6h keeps engagement numbers usable for
 *   day-scale analysis while still killing the repeat cost of a re-run.
 * - Profiles move slower (follower counts drift over days) and cost more per
 *   record (18 credits vs 15), so they hold for 24h.
 *
 * Anything that needs current numbers passes `--refresh`, which is an explicit
 * decision to spend rather than a silently stale read.
 */
export const DEFAULT_FRESH_TWEETS = 6 * 3600;
export const DEFAULT_FRESH_USERS = 24 * 3600;

/** A page from these endpoints is ~20 records and is billed as such. */
const PROVIDER_MIN_PAGE = 20;

export interface CacheOptions {
  freshWithinTweets: number;
  freshWithinUsers: number;
  /** Ignore stored rows, re-fetch, and overwrite. */
  refresh: boolean;
  /**
   * Which channel a re-fetch would go to. Savings are valued at *this* channel's
   * price, because that is the money a hit actually avoids spending.
   */
  refetchChannel: Channel;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function idOf(v: unknown): string | null {
  const o = asObj(v);
  const id = o?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * A user record is only stored if it is complete enough to answer a later
 * `getUserInfo` without lying by omission. Follower-list payloads occasionally
 * carry trimmed profiles; filing those under the same key as a real profile
 * lookup would turn a cache hit into a subtly wrong answer.
 */
function isCompleteUser(v: unknown): boolean {
  const u = asObj(v);
  if (!u) return false;
  return typeof u.id === "string" && typeof u.userName === "string" && typeof u.followers === "number";
}

/** Retweets and quotes arrive nested and already paid for — store them too. */
function flattenTweets(tweets: unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  const walk = (t: unknown) => {
    const id = idOf(t);
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(t);
    const o = asObj(t);
    if (o?.retweetedTweet) walk(o.retweetedTweet);
    if (o?.quotedTweet) walk(o.quotedTweet);
  };
  for (const t of tweets) walk(t);
  return out;
}

function collectAuthors(tweets: unknown[]): unknown[] {
  const byId = new Map<string, unknown>();
  for (const t of tweets) {
    const author = asObj(t)?.author;
    const id = idOf(author);
    if (id && isCompleteUser(author) && !byId.has(id)) byId.set(id, author);
  }
  return [...byId.values()];
}

function sourceOf(result: unknown): string {
  const s = asObj(result)?.source;
  return typeof s === "string" ? s : "unknown";
}

/** Store a batch of tweets plus their authors and nested (already-paid) tweets. */
function absorbTweets(
  store: CacheStore,
  tweets: unknown[],
  source: string,
): { stored: number; stored_new: number; skipped: number } {
  const flat = flattenTweets(tweets);
  const ids = flat.map(idOf).filter((id): id is string => id !== null);
  const before = store.existingIds(ids);
  const up = store.upsertTweets(flat, source);
  const users = store.upsertUsers(collectAuthors(flat), source);
  return {
    stored: up.written,
    stored_new: ids.filter((id) => !before.has(id)).length,
    skipped: up.skipped + users.skipped,
  };
}

/**
 * Write-through for feeds that do not come through a `ReadPort` — the cookie
 * session's account-private reads (bookmarks). Same filing as `CachedReader`'s
 * result-set reads: every tweet, nested tweet and complete author lands in the
 * store, the call is logged, and the response gains a `cache` block. The result
 * set itself is not served from cache: it is account state that changes.
 */
export function recordFeed(
  store: CacheStore,
  op: string,
  params: unknown,
  result: { tweets: unknown[]; source: string },
  freshWithinTweets = DEFAULT_FRESH_TWEETS,
): Record<string, unknown> & { cache: CacheInfo } {
  const channel = channelOf(result);
  const credits = tweetCredits(channel, result.tweets.length);
  const written = absorbTweets(store, result.tweets, result.source);
  store.logFetch({ op, params, records: result.tweets.length, credits, channel, kind: "api" });

  const cache: CacheInfo = {
    hits: 0,
    misses: result.tweets.length,
    saved_usd: 0,
    spent_usd: creditsToUsd(credits),
    fresh_within: freshWithinTweets,
    stored: written.stored,
    stored_new: written.stored_new,
  };
  if (written.skipped > 0) cache.skipped = written.skipped;
  return { ...result, cache };
}

export class CachedReader implements ReadPort {
  private inner: ReadPort;
  private store: CacheStore;
  private opts: CacheOptions;

  constructor(inner: ReadPort, store: CacheStore, opts: Partial<CacheOptions> = {}) {
    this.inner = inner;
    this.store = store;
    this.opts = {
      freshWithinTweets: opts.freshWithinTweets ?? DEFAULT_FRESH_TWEETS,
      freshWithinUsers: opts.freshWithinUsers ?? DEFAULT_FRESH_USERS,
      refresh: opts.refresh ?? false,
      refetchChannel: opts.refetchChannel ?? "socialdata",
    };
  }

  // --- keyed reads: these can be served without paying --------------------

  /**
   * The one call where caching is unambiguously correct: a tweet id resolves to
   * one tweet, so a fresh row *is* the answer. Only the misses are bought, and
   * the response says which is which.
   */
  async getTweets(tweetIds: string[]): Promise<unknown> {
    const ids = [...new Set(tweetIds.map((id) => id.trim()).filter((id) => id !== ""))];
    if (ids.length === 0) throw new Error("getTweets: no tweet ids given");

    const lookup = this.opts.refresh
      ? { hits: [], needFetch: ids }
      : this.store.lookupTweets(ids, this.opts.freshWithinTweets);

    const byId = new Map<string, unknown>();
    let oldestHitAge: number | null = null;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const hit of lookup.hits) {
      byId.set(hit.id, hit.value);
      const age = nowSec - hit.fetched_at;
      if (oldestHitAge === null || age > oldestHitAge) oldestHitAge = age;
    }

    let spentCredits = 0;
    let channel: Channel = "cache";
    let fetchedCount = 0;
    let stored = 0;
    let storedNew = 0;
    let skipped = 0;
    let source = "cache";

    if (lookup.needFetch.length > 0) {
      const result = await this.inner.getTweets(lookup.needFetch);
      const feed = asObj(result);
      const fetched = Array.isArray(feed?.tweets) ? (feed.tweets as unknown[]) : [];
      fetchedCount = fetched.length;
      channel = channelOf(result);
      source = sourceOf(result);
      spentCredits = tweetCredits(channel, fetchedCount);

      const written = this.absorb(fetched, sourceOf(result));
      stored = written.stored;
      storedNew = written.stored_new;
      skipped = written.skipped;

      for (const t of fetched) {
        const id = idOf(t);
        if (id) byId.set(id, t);
      }

      this.store.logFetch({
        op: "getTweets",
        params: { ids: lookup.needFetch },
        records: fetchedCount,
        credits: spentCredits,
        channel,
        kind: "api",
      });
    }

    const hitCount = lookup.hits.length;
    const savedCredits = hitCount * this.tweetUnit();
    if (hitCount > 0) {
      this.store.logFetch({
        op: "getTweets",
        params: { ids: lookup.hits.map((h) => h.id) },
        records: hitCount,
        credits: savedCredits,
        channel: "cache",
        kind: "cache_hit",
      });
    }

    // Requested order is preserved; ids nobody could produce are named rather
    // than dropped, so a partial answer cannot pass for a complete one.
    const tweets = ids.map((id) => byId.get(id)).filter((t) => t !== undefined);
    const missing = ids.filter((id) => !byId.has(id));

    const cache: CacheInfo = {
      hits: hitCount,
      misses: fetchedCount,
      saved_usd: creditsToUsd(savedCredits),
      spent_usd: creditsToUsd(spentCredits),
      fresh_within: this.opts.freshWithinTweets,
      stored,
      stored_new: storedNew,
    };
    if (skipped > 0) cache.skipped = skipped;
    if (missing.length > 0) cache.missing_ids = missing;
    if (oldestHitAge !== null) cache.oldest_hit_age = oldestHitAge;

    return {
      tweets,
      next_cursor: null,
      result_count: tweets.length,
      source: hitCount > 0 && fetchedCount > 0 ? "cache+" + source : hitCount > 0 ? "cache" : source,
      cache,
    };
  }

  async getUserInfo(userName: string): Promise<unknown> {
    const handle = userName.replace(/^@/, "");
    const hit = this.opts.refresh ? null : this.store.lookupUser(handle, this.opts.freshWithinUsers);

    if (hit) {
      const savedCredits = this.profileUnit();
      this.store.logFetch({
        op: "getUserInfo",
        params: { handle: handle.toLowerCase() },
        records: 1,
        credits: savedCredits,
        channel: "cache",
        kind: "cache_hit",
      });
      const cache: CacheInfo = {
        hits: 1,
        misses: 0,
        saved_usd: creditsToUsd(savedCredits),
        spent_usd: 0,
        fresh_within: this.opts.freshWithinUsers,
        oldest_hit_age: Math.floor(Date.now() / 1000) - hit.fetched_at,
      };
      return { author: hit.value, source: "cache:users", cache };
    }

    const result = await this.inner.getUserInfo(handle);
    const author = asObj(result)?.author;
    const channel = channelOf(result);
    const spentCredits = profileCredits(channel, author ? 1 : 0);
    const written = this.store.upsertUsers(author ? [author] : [], sourceOf(result));

    this.store.logFetch({
      op: "getUserInfo",
      params: { handle: handle.toLowerCase() },
      records: author ? 1 : 0,
      credits: spentCredits,
      channel,
      kind: "api",
    });

    const cache: CacheInfo = {
      hits: 0,
      misses: author ? 1 : 0,
      saved_usd: 0,
      spent_usd: creditsToUsd(spentCredits),
      fresh_within: this.opts.freshWithinUsers,
      stored: written.written,
      stored_new: written.written,
    };
    if (written.skipped > 0) cache.skipped = written.skipped;

    return { ...(asObj(result) ?? {}), cache };
  }

  // --- write-through: result sets are not cacheable, their records are -----

  /**
   * `min_likes` / `min_followers` / `max_results` / `exclude_replies` are applied
   * *after* the response arrives, so when any of them is set the visible row
   * count is smaller than the page that was paid for. Billing is then floored at
   * a page and flagged as an upper bound — under-reporting spend is how spend
   * creeps unnoticed, so the error is taken in the safe direction.
   */
  async searchTweets(query: string, queryType = "Latest", filters?: SearchFilters): Promise<unknown> {
    const result = await this.inner.searchTweets(query, queryType, filters);
    const localFilter =
      filters !== undefined &&
      (filters.max_results !== undefined ||
        filters.min_likes !== undefined ||
        filters.min_followers !== undefined ||
        filters.exclude_replies === true);
    return this.absorbFeed(
      "searchTweets",
      { query, queryType, filters },
      result,
      localFilter ? PROVIDER_MIN_PAGE : 0
    );
  }

  async searchTweetsFullArchive(query: string, maxResults = 20): Promise<unknown> {
    const result = await this.inner.searchTweetsFullArchive(query, maxResults);
    return this.absorbFeed("searchTweetsFullArchive", { query, maxResults }, result, PROVIDER_MIN_PAGE);
  }

  /**
   * Billed as a full page even when the caller asked for fewer: the provider
   * enforces a ~20-record minimum and the adapter slices locally, so the money
   * has already been spent by the time we see 5 rows. Reporting the slice size
   * would under-state spend, and under-stating spend is how it creeps.
   */
  async getUserTimeline(userName: string, count: number): Promise<unknown> {
    const result = await this.inner.getUserTimeline(userName, count);
    return this.absorbFeed("getUserTimeline", { userName, count }, result, PROVIDER_MIN_PAGE);
  }

  async getUserMentions(userName: string, cursor?: string, window?: TimeWindow): Promise<unknown> {
    const result = await this.inner.getUserMentions(userName, cursor, window);
    return this.absorbFeed("getUserMentions", { userName, cursor, window }, result);
  }

  async getTweetReplies(tweetId: string, cursor?: string): Promise<unknown> {
    const result = await this.inner.getTweetReplies(tweetId, cursor);
    return this.absorbFeed("getTweetReplies", { tweetId, cursor }, result);
  }

  async getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow): Promise<unknown> {
    const result = await this.inner.getTweetQuotes(tweetId, cursor, window);
    return this.absorbFeed("getTweetQuotes", { tweetId, cursor, window }, result);
  }

  async getTweetThread(tweetId: string, cursor?: string): Promise<unknown> {
    const result = await this.inner.getTweetThread(tweetId, cursor);
    return this.absorbFeed("getTweetThread", { tweetId, cursor }, result);
  }

  async getUserFollowers(userName: string, pageSize: number): Promise<unknown> {
    const result = await this.inner.getUserFollowers(userName, pageSize);
    return this.absorbUserList("getUserFollowers", { userName, pageSize }, result);
  }

  async getUserFollowing(userName: string, count: number): Promise<unknown> {
    const result = await this.inner.getUserFollowing(userName, count);
    return this.absorbUserList("getUserFollowing", { userName, count }, result);
  }

  async searchUsers(query: string, cursor?: string): Promise<unknown> {
    const result = await this.inner.searchUsers(query, cursor);
    return this.absorbUserList("searchUsers", { query, cursor }, result);
  }

  // Ops routed through the port since 26-12-20 (they were twitterapi.io-only).

  async getTweetTimelineByUserId(userId: string, opts?: { cursor?: string; includeReplies?: boolean }): Promise<unknown> {
    const result = await this.inner.getTweetTimelineByUserId(userId, opts);
    return this.absorbFeed("getTweetTimelineByUserId", { userId, opts }, result);
  }

  async getRetweeters(tweetId: string, cursor?: string): Promise<unknown> {
    const result = await this.inner.getRetweeters(tweetId, cursor);
    return this.absorbUserList("getRetweeters", { tweetId, cursor }, result);
  }

  async getVerifiedFollowers(userIdOrName: string, cursor?: string): Promise<unknown> {
    const result = await this.inner.getVerifiedFollowers(userIdOrName, cursor);
    return this.absorbUserList("getVerifiedFollowers", { userIdOrName, cursor }, result);
  }

  async batchUserInfo(userIds: string[]): Promise<unknown> {
    const result = await this.inner.batchUserInfo(userIds);
    return this.absorbUserList("batchUserInfo", { userIds }, result);
  }

  /** Ids are the answer; any profiles that came with them (SocialData) are filed. */
  async getFollowerIds(userName: string, opts?: { count?: number; cursor?: string }): Promise<unknown> {
    const result = await this.inner.getFollowerIds(userName, opts);
    return this.absorbUserList("getFollowerIds", { userName, opts }, result);
  }

  // --- pass-through: nothing here is keyed, but every call is still logged ---
  // with its channel and price, so `cache stats` sees all spend, not just feeds.

  async getTrends(woeid: string): Promise<unknown> {
    return this.passThrough("getTrends", { woeid }, await this.inner.getTrends(woeid), "trendsRequest");
  }

  async getUserAbout(userName: string): Promise<unknown> {
    return this.passThrough("getUserAbout", { userName }, await this.inner.getUserAbout(userName), "aboutRequest");
  }

  async checkFollowRelationship(sourceUserName: string, targetUserName: string): Promise<unknown> {
    const result = await this.inner.checkFollowRelationship(sourceUserName, targetUserName);
    return this.passThrough("checkFollowRelationship", { sourceUserName, targetUserName }, result, "relationshipRequest");
  }

  /** The post that carries the article rides along and is filed like any other tweet. */
  async getArticle(tweetId: string): Promise<unknown> {
    const result = await this.inner.getArticle(tweetId);
    const tweet = asObj(result)?.tweet;
    if (tweet && idOf(tweet)) this.absorb([tweet], sourceOf(result));
    return this.passThrough("getArticle", { tweetId }, result, "articleRequest");
  }

  /** Same request as getArticle (both channels return the Markdown in it), so it is logged once. */
  async getArticleMarkdown(tweetId: string): Promise<string> {
    const r = asObj(await this.getArticle(tweetId));
    if (typeof r?.markdown === "string") return r.markdown;
    return this.inner.getArticleMarkdown(tweetId);
  }

  // --- internals -----------------------------------------------------------

  private tweetUnit(): number {
    return priceOf(this.opts.refetchChannel, "tweet");
  }

  private profileUnit(): number {
    return priceOf(this.opts.refetchChannel, "profile");
  }

  private passThrough(op: string, params: unknown, result: unknown, item: PriceItem): unknown {
    const channel = channelOf(result);
    const credits = priceOf(channel, item, 1);
    this.store.logFetch({ op, params, records: 1, credits, channel, kind: "api" });
    const r = asObj(result);
    if (!r) return result;
    const cache: CacheInfo = { hits: 0, misses: 1, saved_usd: 0, spent_usd: creditsToUsd(credits), fresh_within: 0 };
    return { ...r, cache };
  }

  private absorb(tweets: unknown[], source: string): { stored: number; stored_new: number; skipped: number } {
    return absorbTweets(this.store, tweets, source);
  }

  private absorbFeed(op: string, params: unknown, result: unknown, billedFloor = 0): unknown {
    const feed = asObj(result);
    const tweets = Array.isArray(feed?.tweets) ? (feed.tweets as unknown[]) : [];
    // Records the adapter paid for but filtered out locally. Storing these is free
    // — the money is already spent — and it is the single biggest lever on hit
    // rate: a `-n 3` search bills a ~20-record page, so absorbing only the 3 kept
    // rows discards 17 paid-for tweets that later lookups would have to re-buy.
    const billedRows = Array.isArray(feed?.billed_tweets) ? (feed.billed_tweets as unknown[]) : null;
    const absorbed = billedRows ?? tweets;
    const channel = channelOf(result);
    const billed = Math.max(absorbed.length, absorbed.length > 0 ? billedFloor : 0);
    const credits = tweetCredits(channel, billed);
    const written = this.absorb(absorbed, sourceOf(result));

    this.store.logFetch({ op, params, records: billed, credits, channel, kind: "api" });

    const cache: CacheInfo = {
      hits: 0,
      misses: tweets.length,
      saved_usd: 0,
      spent_usd: creditsToUsd(credits),
      fresh_within: this.opts.freshWithinTweets,
      stored: written.stored,
      stored_new: written.stored_new,
    };
    if (billed !== tweets.length) {
      cache.billed = billed;
      cache.billed_upper_bound = true;
    }
    if (written.skipped > 0) cache.skipped = written.skipped;
    if (billedRows) cache.absorbed_beyond_result = billedRows.length - tweets.length;
    // `billed_tweets` is an internal hand-off, not part of the answer: leaving it
    // in would double every payload the caller prints or pipes.
    const { billed_tweets: _dropped, ...rest } = (feed ?? {}) as Record<string, unknown>;
    return { ...rest, cache };
  }

  private absorbUserList(op: string, params: unknown, result: unknown): unknown {
    const r = asObj(result);
    const list = ["followers", "followings", "users", "data"]
      .map((k) => r?.[k])
      .find((v) => Array.isArray(v)) as unknown[] | undefined;
    const users = (list ?? []).filter(isCompleteUser);
    const channel = channelOf(result);
    // Profile lookups (search, batch) are billed at the profile rate, list
    // entries (followers, following, retweeters) at the list-item rate — the
    // two differ on some channels.
    const credits =
      op === "searchUsers" || op === "batchUserInfo"
        ? profileCredits(channel, list?.length ?? 0)
        : followerCredits(channel, list?.length ?? 0);
    const written = this.store.upsertUsers(users, sourceOf(result) || op);

    this.store.logFetch({ op, params, records: list?.length ?? 0, credits, channel, kind: "api" });

    const cache: CacheInfo = {
      hits: 0,
      misses: list?.length ?? 0,
      saved_usd: 0,
      spent_usd: creditsToUsd(credits),
      fresh_within: this.opts.freshWithinUsers,
      stored: written.written,
      stored_new: written.written,
    };
    // A trimmed profile that was deliberately not stored is worth saying out
    // loud: it explains why a later getUserInfo still costs money.
    const notStored = (list?.length ?? 0) - users.length;
    if (notStored > 0 || written.skipped > 0) cache.skipped = notStored + written.skipped;
    return { ...(r ?? {}), cache };
  }
}
