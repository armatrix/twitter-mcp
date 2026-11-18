/**
 * Bookmarks parsing and paging against a synthetic fixture — no network, no
 * account data. The fixture mirrors the 26-11-18 x.com web response shape:
 * new-style user objects (`core.screen_name`, `relationship_counts`), a
 * `TweetWithVisibilityResults` wrapper with an old-style user, a long post in
 * `note_tweet`, a tombstone, and Top/Bottom cursors.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBookmarks, parseBookmarksPage, type BookmarksPage } from "./bookmarks-timeline.js";
import type { NormalizedTweet } from "./normalize-tweet.js";
import { CacheStore } from "../cache/store.js";
import { recordFeed } from "../cache/cached-reader.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "__fixtures__", "bookmarks-page.json"), "utf-8"));

test("parses tweets in order and the Bottom cursor", () => {
  const page = parseBookmarksPage(fixture);
  expect(page.tweets.map((t) => t.id)).toEqual(["1000000000000000001", "1000000000000000002"]);
  expect(page.next_cursor).toBe("BOTTOM_CURSOR_1");
});

test("new-style user object normalizes to the feed shape", () => {
  const [a] = parseBookmarksPage(fixture).tweets;
  expect(a!.author).toEqual({
    type: "user",
    id: "900000000000000001",
    userName: "alice_ex",
    name: "Alice Example",
    url: "https://x.com/alice_ex",
    isVerified: false,
    isBlueVerified: true,
    followers: 12345,
    following: 67,
    description: "builder",
    location: "Somewhere",
    profilePicture: "https://pbs.twimg.com/profile_images/1/alice_normal.jpg",
  });
  expect(a!.url).toBe("https://x.com/alice_ex/status/1000000000000000001");
  expect(a!.text).toBe("First bookmarked post, quoting another one");
  expect(a!.likeCount).toBe(120);
  expect(a!.viewCount).toBe(4567);
  expect(a!.bookmarkCount).toBe(9);
  expect(a!.source).toBe("Twitter Web App");
  expect(a!.quotedTweet?.id).toBe("1000000000000000099");
  expect(a!.quotedTweet?.author.userName).toBe("quoted_p");
});

test("visibility wrapper, old-style user and note_tweet body", () => {
  const b = parseBookmarksPage(fixture).tweets[1]!;
  expect(b.author.userName).toBe("bob_legacy");
  expect(b.author.followers).toBe(500);
  expect(b.text).toBe("A long post whose full body only lives in note_tweet, well past the preview cut.");
  expect(b.isReply).toBe(true);
  expect(b.inReplyToUsername).toBe("carol");
});

test("missing timeline is an error, not an empty page", () => {
  expect(() => parseBookmarksPage({ data: {} })).toThrow(/bookmark_timeline_v2/);
});

// --- paging ---------------------------------------------------------------

function fakeTweet(id: string): NormalizedTweet {
  return parseBookmarksPage({
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: "TimelineAddEntries",
              entries: [{ content: { itemContent: { tweet_results: { result: { rest_id: id, legacy: {} } } } } }],
            },
          ],
        },
      },
    },
  }).tweets[0]!;
}

/** Pages of `sizes[i]` tweets; cursor `c<i+1>` after each; asked-for counts recorded. */
function pager(sizes: number[]) {
  const asked: Array<[number, string | undefined]> = [];
  let next = 0;
  const fetchPage = async (count: number, cursor: string | undefined): Promise<BookmarksPage> => {
    asked.push([count, cursor]);
    const i = cursor ? Number(cursor.slice(1)) : 0;
    const size = sizes[i] ?? 0;
    const tweets = Array.from({ length: size }, () => fakeTweet(String(++next)));
    return { tweets, next_cursor: `c${i + 1}` };
  };
  return { fetchPage, asked };
}

test("pages until count is reached and returns the cursor to resume from", async () => {
  const { fetchPage, asked } = pager([3, 3, 3]);
  const r = await collectBookmarks(fetchPage, 5, undefined, 10);
  expect(r.tweets.length).toBe(6); // second page overshoots; kept whole, not trimmed
  expect(r.next_cursor).toBe("c2");
  expect(asked).toEqual([
    [5, undefined],
    [2, "c1"],
  ]);
});

test("an empty page ends the list even though X still sends a Bottom cursor", async () => {
  const { fetchPage } = pager([2, 0]);
  const r = await collectBookmarks(fetchPage, 20, undefined, 10);
  expect(r.tweets.length).toBe(2);
  expect(r.next_cursor).toBeNull();
});

test("resumes from a given cursor and stops at maxPages with a cursor in hand", async () => {
  const { fetchPage, asked } = pager([1, 1, 1, 1, 1]);
  const r = await collectBookmarks(fetchPage, 100, "c1", 2);
  expect(asked.map(([, c]) => c)).toEqual(["c1", "c2"]);
  expect(r.tweets.length).toBe(2);
  expect(r.next_cursor).toBe("c3");
});

// --- store write-through ----------------------------------------------------

let dir: string;
let store: CacheStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bookmarks-test-"));
  store = CacheStore.open(join(dir, "cache.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("recordFeed files tweets, nested quotes and authors at zero cost", () => {
  const page = parseBookmarksPage(fixture);
  const r = recordFeed(store, "getBookmarks", { count: 20 }, { ...page, source: "cookie:bookmarks" });
  expect(r.cache.spent_usd).toBe(0);
  expect(r.cache.misses).toBe(2);
  expect(r.cache.stored).toBe(3); // 2 bookmarks + 1 quoted tweet
  expect(r.cache.stored_new).toBe(3);
  expect(r.next_cursor).toBe("BOTTOM_CURSOR_1");

  const hits = store.lookupTweets(["1000000000000000001", "1000000000000000099"], 3600);
  expect(hits.needFetch).toEqual([]);
  expect(store.lookupUser("alice_ex", 3600)).not.toBeNull();

  const s = store.stats();
  expect(s.api_credits).toBe(0);
  expect(s.by_op.find((o) => o.op === "getBookmarks")?.records).toBe(2);
});
