/**
 * Guards for the decorator and the incremental sync, against a stub port —
 * no network, no credentials, no spend.
 *
 * What these actually pin down is the money claim. "Caching works" is not
 * checkable by eye: the only observable difference between a free answer and a
 * paid one is whether the port was called, so the stub counts calls and the
 * assertions are about that count.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheStore } from "./store.js";
import { CachedReader } from "./cached-reader.js";
import { syncTimeline } from "./incremental.js";
import type { ReadPort, SearchFilters } from "./read-port.js";

const A = "2098075137996452026";
const B = "2098050410334589003";
const QUOTED = "2097852566507810992";

function tweet(id: string, over: Record<string, unknown> = {}) {
  return {
    type: "tweet",
    id,
    text: "t" + id,
    createdAt: "Thu Sep 10 15:44:27 +0000 2026",
    likeCount: 1,
    viewCount: 2,
    isReply: false,
    conversationId: id,
    author: { type: "user", id: "u1", userName: "arc", name: "Arc", followers: 100, following: 1 },
    ...over,
  };
}

/** Records every call so the tests can assert on what was *not* bought. */
class StubReader implements ReadPort {
  calls: string[] = [];
  queries: string[] = [];
  tweetsById = new Map<string, unknown>();
  searchResults: unknown[][] = [];
  source = "socialdata:stub";
  fallback: unknown = undefined;

  private feed(tweets: unknown[]) {
    const out: Record<string, unknown> = {
      tweets,
      next_cursor: null,
      result_count: tweets.length,
      source: this.source,
    };
    if (this.fallback) out.fallback = this.fallback;
    return out;
  }

  async getTweets(ids: string[]): Promise<unknown> {
    this.calls.push("getTweets:" + ids.join(","));
    return this.feed(ids.map((id) => this.tweetsById.get(id)).filter((t) => t !== undefined));
  }

  async searchTweets(query: string, _queryType?: string, _filters?: SearchFilters): Promise<unknown> {
    this.calls.push("searchTweets");
    this.queries.push(query);
    return this.feed(this.searchResults.shift() ?? []);
  }

  async searchTweetsFullArchive(): Promise<unknown> {
    this.calls.push("searchTweetsFullArchive");
    return this.feed([]);
  }

  async getUserInfo(userName: string): Promise<unknown> {
    this.calls.push("getUserInfo:" + userName);
    return {
      author: { type: "user", id: "u1", userName, name: "Arc", followers: 100, following: 1, description: "d" },
      source: this.source,
    };
  }

  async getUserTimeline(userName: string, count: number): Promise<unknown> {
    this.calls.push("getUserTimeline:" + userName + ":" + count);
    return this.feed(this.searchResults.shift() ?? []);
  }

  async getUserFollowers(): Promise<unknown> {
    this.calls.push("getUserFollowers");
    return { followers: [], source: this.source };
  }
  async getUserFollowing(): Promise<unknown> {
    this.calls.push("getUserFollowing");
    return { followings: [], source: this.source };
  }
  async getUserMentions(): Promise<unknown> {
    this.calls.push("getUserMentions");
    return this.feed(this.searchResults.shift() ?? []);
  }
  async getTweetReplies(): Promise<unknown> {
    this.calls.push("getTweetReplies");
    return this.feed([]);
  }
  async getTweetQuotes(): Promise<unknown> {
    this.calls.push("getTweetQuotes");
    return this.feed([]);
  }
  async getTweetThread(): Promise<unknown> {
    this.calls.push("getTweetThread");
    return this.feed([]);
  }
  async getTrends(): Promise<unknown> {
    this.calls.push("getTrends");
    return { trends: [] };
  }
  async searchUsers(): Promise<unknown> {
    this.calls.push("searchUsers");
    return { users: [], source: this.source };
  }
  async getArticle(): Promise<unknown> {
    this.calls.push("getArticle");
    return {};
  }
  async getArticleMarkdown(): Promise<string> {
    this.calls.push("getArticleMarkdown");
    return "";
  }
  async getRetweeters(): Promise<unknown> {
    this.calls.push("getRetweeters");
    return { users: [], source: this.source };
  }
  async getVerifiedFollowers(): Promise<unknown> {
    this.calls.push("getVerifiedFollowers");
    return { users: [], source: this.source };
  }
  async batchUserInfo(): Promise<unknown> {
    this.calls.push("batchUserInfo");
    return { users: [], source: this.source };
  }
  async getUserAbout(): Promise<unknown> {
    this.calls.push("getUserAbout");
    return { data: {}, source: this.source };
  }
  async checkFollowRelationship(): Promise<unknown> {
    this.calls.push("checkFollowRelationship");
    return { data: {}, source: this.source };
  }
  async getTweetTimelineByUserId(): Promise<unknown> {
    this.calls.push("getTweetTimelineByUserId");
    return this.feed([]);
  }
  async getFollowerIds(): Promise<unknown> {
    this.calls.push("getFollowerIds");
    return { ids: [], source: this.source };
  }
}

type Feed = { tweets: unknown[]; cache: { hits: number; misses: number; saved_usd: number; spent_usd: number; missing_ids?: string[]; billed?: number } };

let dir: string;
let store: CacheStore;
let stub: StubReader;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xdata-reader-"));
  store = CacheStore.open(join(dir, "cache.sqlite"));
  stub = new StubReader();
  stub.tweetsById.set(A, tweet(A));
  stub.tweetsById.set(B, tweet(B));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the second identical read does not call the API at all", async () => {
  const reader = new CachedReader(stub, store);

  const first = (await reader.getTweets([A, B])) as Feed;
  expect(first.cache).toMatchObject({ hits: 0, misses: 2, saved_usd: 0 });
  expect(first.cache.spent_usd).toBeCloseTo(0.0004, 10);
  expect(stub.calls).toEqual(["getTweets:" + A + "," + B]);

  const second = (await reader.getTweets([A, B])) as Feed;
  expect(second.cache).toMatchObject({ hits: 2, misses: 0, spent_usd: 0 });
  expect(second.cache.saved_usd).toBeCloseTo(0.0004, 10);
  // The assertion that matters: no new call, therefore no new charge.
  expect(stub.calls).toHaveLength(1);
  expect(second.tweets).toHaveLength(2);
});

test("only the misses are bought when a request is half-cached", async () => {
  const reader = new CachedReader(stub, store);
  await reader.getTweets([A]);
  stub.calls = [];

  const mixed = (await reader.getTweets([A, B])) as Feed;
  expect(mixed.cache).toMatchObject({ hits: 1, misses: 1 });
  expect(stub.calls).toEqual(["getTweets:" + B]);
  // Requested order is preserved regardless of which side served each record.
  expect((mixed.tweets as Array<{ id: string }>).map((t) => t.id)).toEqual([A, B]);
});

test("--refresh re-buys even when the store is fresh", async () => {
  await new CachedReader(stub, store).getTweets([A]);
  stub.calls = [];
  const again = (await new CachedReader(stub, store, { refresh: true }).getTweets([A])) as Feed;
  expect(again.cache).toMatchObject({ hits: 0, misses: 1 });
  expect(stub.calls).toEqual(["getTweets:" + A]);
});

test("an id nobody can resolve is named, not quietly dropped", async () => {
  const reader = new CachedReader(stub, store);
  const res = (await reader.getTweets([A, "999999999999999999"])) as Feed;
  expect(res.tweets).toHaveLength(1);
  expect(res.cache.missing_ids).toEqual(["999999999999999999"]);
});

test("search is not cached as a result set, but its records are", async () => {
  stub.searchResults = [[tweet(A), tweet(B)]];
  const reader = new CachedReader(stub, store);

  await reader.searchTweets("from:arc");
  stub.calls = [];

  // The same search must go out again — a stale search result is a wrong
  // answer, not a cheap one.
  stub.searchResults = [[tweet(A)]];
  await reader.searchTweets("from:arc");
  expect(stub.calls).toEqual(["searchTweets"]);

  // But the records it returned are now free.
  stub.calls = [];
  const keyed = (await reader.getTweets([A, B])) as Feed;
  expect(keyed.cache).toMatchObject({ hits: 2, misses: 0 });
  expect(stub.calls).toEqual([]);
});

test("quoted and retweeted tweets ride along free and are stored too", async () => {
  stub.searchResults = [[tweet(A, { quotedTweet: tweet(QUOTED) })]];
  const reader = new CachedReader(stub, store);
  await reader.searchTweets("from:arc");

  stub.calls = [];
  const keyed = (await reader.getTweets([QUOTED])) as Feed;
  expect(keyed.cache).toMatchObject({ hits: 1, misses: 0 });
  expect(stub.calls).toEqual([]);
});

test("a locally filtered search reports the page it was billed for, not the rows shown", async () => {
  stub.searchResults = [[tweet(A)]];
  const reader = new CachedReader(stub, store);
  const res = (await reader.searchTweets("from:arc", "Latest", { max_results: 1 })) as Feed;
  // One row on screen, a full page paid for.
  expect(res.cache.misses).toBe(1);
  expect(res.cache.billed).toBe(20);
  expect(res.cache.spent_usd).toBeCloseTo(0.004, 10);
});

test("a fallback read is priced at the official channel's 25x rate", async () => {
  stub.fallback = { from: "twitterapi.io", to: "x-api-v2", reason: "402" };
  const reader = new CachedReader(stub, store);
  const res = (await reader.getTweets([A])) as Feed;
  expect(res.cache.spent_usd).toBeCloseTo(0.005, 10);
});

test("profiles are cached under their handle, case-insensitively", async () => {
  const reader = new CachedReader(stub, store);
  await reader.getUserInfo("@Arc");
  stub.calls = [];
  const hit = (await reader.getUserInfo("arc")) as { source: string; cache: { hits: number; saved_usd: number } };
  expect(hit.cache.hits).toBe(1);
  expect(hit.cache.saved_usd).toBeCloseTo(0.0002, 10);
  expect(hit.source).toBe("cache:users");
  expect(stub.calls).toEqual([]);
});

test("incremental sync puts the watermark in the query, not in a local filter", async () => {
  const reader = new CachedReader(stub, store);

  // First run: no watermark, so one timeline page.
  stub.searchResults = [[tweet(A, { createdAt: "Thu Sep 10 15:44:27 +0000 2026" })]];
  const first = await syncTimeline(reader, store, "arc");
  expect(first.mode).toBe("bootstrap");
  expect(first.new_tweets).toBe(1);
  expect(stub.calls.some((c) => c.startsWith("getUserTimeline"))).toBe(true);

  // Second run: the window is a `since_time:` operator, so a quiet account
  // returns zero records and therefore costs zero.
  stub.calls = [];
  stub.searchResults = [[]];
  const second = await syncTimeline(reader, store, "arc");
  expect(second.mode).toBe("incremental");
  expect(stub.queries.at(-1)).toContain("since_time:");
  expect(stub.queries.at(-1)).toContain("from:arc");
  expect(second.fetched).toBe(0);
  expect(second.new_tweets).toBe(0);
  expect(second.spent_usd).toBe(0);
});

test("sync stops paging when a page is short instead of walking the archive", async () => {
  const reader = new CachedReader(stub, store);
  store.upsertTweets([tweet(A, { createdAt: "Mon Sep 07 10:00:00 +0000 2026" })], "seed");

  // A short page means the window is exhausted — one call, no cursor chasing.
  stub.searchResults = [[tweet(B, { createdAt: "Thu Sep 10 15:44:27 +0000 2026" })]];
  const r = await syncTimeline(reader, store, "arc");
  expect(r.pages).toBe(1);
  expect(stub.calls.filter((c) => c === "searchTweets")).toHaveLength(1);
});
