/**
 * Guards for the store's three load-bearing claims. All network-free.
 *
 * Each of these was a real failure mode, not a hypothetical:
 * - snowflake ids lose precision the moment they touch a JS number;
 * - a corrupt row must not read as "no such tweet";
 * - re-writing a tweet must update it, not duplicate or reject it.
 *
 * The negative cases are the point. A test suite that only proves the happy
 * path would let the "never silently empty" rule rot without anything going red.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheStore } from "./store.js";
import { CREDITS, creditsToUsd, channelOf, tweetCredits } from "./cost.js";

const SNOWFLAKE = "2098075137996452026";

let dir: string;
let dbPath: string;

function tweet(id: string, over: Record<string, unknown> = {}) {
  return {
    type: "tweet",
    id,
    text: "hello",
    createdAt: "Thu Sep 10 15:44:27 +0000 2026",
    likeCount: 10,
    viewCount: 100,
    isReply: false,
    conversationId: id,
    author: {
      type: "user",
      id: "1953277675533107200",
      userName: "arc",
      name: "Arc",
      followers: 138_358,
      following: 12,
      description: "d",
      isVerified: false,
      isBlueVerified: true,
    },
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xdata-cache-"));
  dbPath = join(dir, "cache.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("snowflake ids survive a round trip exactly", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets([tweet(SNOWFLAKE)], "test");
  const { hits, needFetch } = store.lookupTweets([SNOWFLAKE], 3600);
  expect(needFetch).toEqual([]);
  expect(hits[0]!.id).toBe(SNOWFLAKE);
  // The trap: 2098075137996452026 as a JS number is 2098075137996452000.
  expect(Number(SNOWFLAKE).toString()).not.toBe(SNOWFLAKE);
  store.close();
});

test("upsert is idempotent and refreshes moving metrics", () => {
  const store = CacheStore.open(dbPath);
  expect(store.upsertTweets([tweet(SNOWFLAKE)], "test")).toEqual({ written: 1, skipped: 0 });
  expect(store.upsertTweets([tweet(SNOWFLAKE, { likeCount: 999 })], "test")).toEqual({ written: 1, skipped: 0 });

  const hits = store.lookupTweets([SNOWFLAKE], 3600).hits;
  expect(hits).toHaveLength(1);
  expect((hits[0]!.value as { likeCount: number }).likeCount).toBe(999);
  store.close();
});

test("records without a usable id are reported, not silently dropped", () => {
  const store = CacheStore.open(dbPath);
  const res = store.upsertTweets([tweet(SNOWFLAKE), { text: "no id here" }, null], "test");
  expect(res).toEqual({ written: 1, skipped: 2 });
  store.close();
});

test("a stale row is re-fetchable, a fresh one is not", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets([tweet(SNOWFLAKE)], "test");
  // freshWithin = -1 puts the cutoff in the future, i.e. everything is stale.
  expect(store.lookupTweets([SNOWFLAKE], -1).needFetch).toEqual([SNOWFLAKE]);
  expect(store.lookupTweets([SNOWFLAKE], 3600).needFetch).toEqual([]);
  store.close();
});

test("a corrupt row throws instead of reading as a missing tweet", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets([tweet(SNOWFLAKE)], "test");
  store.close();

  const raw = new Database(dbPath);
  raw.run("UPDATE tweets SET json = ? WHERE id = ?", ["{not-json", SNOWFLAKE]);
  raw.close();

  const reopened = CacheStore.open(dbPath);
  expect(() => reopened.lookupTweets([SNOWFLAKE], 3600)).toThrow(/corrupt/);
  reopened.close();
});

test("a file that is not a database throws on open", () => {
  const bogus = join(dir, "garbage.sqlite");
  writeFileSync(bogus, "definitely not sqlite");
  expect(() => CacheStore.open(bogus)).toThrow(/not a usable SQLite database/);
});

test("a newer schema version is refused rather than half-read", () => {
  const store = CacheStore.open(dbPath);
  store.close();
  const raw = new Database(dbPath);
  raw.run("PRAGMA user_version = 99");
  raw.close();
  expect(() => CacheStore.open(dbPath)).toThrow(/schema version 99/);
});

test("author watermark tracks the newest post for that handle only", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets(
    [
      tweet("1", { createdAt: "Wed Sep 09 10:00:00 +0000 2026" }),
      tweet("2", { createdAt: "Thu Sep 10 10:00:00 +0000 2026" }),
      tweet("3", {
        createdAt: "Fri Sep 11 10:00:00 +0000 2026",
        author: { type: "user", id: "999", userName: "someoneElse", followers: 1 },
      }),
    ],
    "test"
  );
  expect(store.newestForAuthor("@ARC")?.id).toBe("2");
  expect(store.countTweetsForAuthor("arc")).toBe(2);
  store.close();
});

test("an unparseable timestamp stores NULL, so it cannot pose as 1970", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets([tweet("7", { createdAt: "not a date" })], "test");
  // The only tweet has no usable timestamp, so there is no watermark at all —
  // as opposed to a watermark of epoch 0, which would make every later post
  // look new forever.
  expect(store.newestForAuthor("arc")).toBeNull();
  store.close();
});

test("spend and savings accumulate as integer credits", () => {
  const store = CacheStore.open(dbPath);
  for (let i = 0; i < 1000; i++) {
    store.logFetch({ op: "getTweets", params: { i }, records: 1, credits: CREDITS.tweet, channel: "twitterapi.io", kind: "api" });
    store.logFetch({ op: "getTweets", params: { i }, records: 1, credits: CREDITS.tweet, channel: "cache", kind: "cache_hit" });
  }
  const s = store.stats();
  expect(s.api_credits).toBe(15_000);
  expect(s.saved_credits).toBe(15_000);
  // The float equivalent of the same sum does not land on 0.15.
  expect(creditsToUsd(s.api_credits)).toBe(0.15);
  store.close();
});

test("gc drops records but keeps the spend ledger", () => {
  const store = CacheStore.open(dbPath);
  store.upsertTweets([tweet(SNOWFLAKE)], "test");
  store.logFetch({ op: "getTweets", params: {}, records: 1, credits: 15, channel: "twitterapi.io", kind: "api" });
  expect(store.gc(0)).toEqual({ tweets: 1, users: 0 });
  const s = store.stats();
  expect(s.tweets).toBe(0);
  expect(s.api_credits).toBe(15);
  store.close();
});

test("an unknown provenance is charged at the dearer rate, never the cheaper one", () => {
  expect(channelOf({ source: "twitterapi.io:tweets" })).toBe("twitterapi.io");
  expect(channelOf({ source: "twitterapi.io:tweets", fallback: { from: "a", to: "b" } })).toBe("x-api-v2");
  expect(channelOf({})).toBe("x-api-v2");
  expect(tweetCredits("x-api-v2", 20)).toBe(10_000);
  expect(tweetCredits("twitterapi.io", 20)).toBe(300);
  expect(tweetCredits("cache", 20)).toBe(0);
});

test("sync state round-trips and counts runs", () => {
  const store = CacheStore.open(dbPath);
  store.setSyncState("timeline:arc", { newest_id: SNOWFLAKE, newest_at: 1_789_055_067 });
  store.setSyncState("timeline:arc", { newest_id: SNOWFLAKE, newest_at: 1_789_055_067 });
  const st = store.getSyncState("timeline:arc");
  expect(st?.runs).toBe(2);
  expect(st?.newest_id).toBe(SNOWFLAKE);
  // A patch that omits a field must not wipe it.
  store.setSyncState("timeline:arc", { cursor: "abc" });
  expect(store.getSyncState("timeline:arc")?.newest_id).toBe(SNOWFLAKE);
  store.close();
});
