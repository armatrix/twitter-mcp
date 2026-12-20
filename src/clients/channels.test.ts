/**
 * Channel layer guards: routing, failure classification, order resolution,
 * the SocialData mapping, the cookie budget. No network — global `fetch` is
 * replaced with one that throws, so a test that forgets to inject its fake
 * fails loudly instead of spending money.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { ChannelError, httpFailure, redact, type ChannelName, type ReadChannel } from "./channel.js";
import { ReaderClient, NoChannelError } from "./reader.js";
import { buildChannels, DEFAULT_ORDER, envSuffix, resolveCookieLimit, resolveOrder, resolveSocialDataKey } from "./channels.js";
import { SocialDataReader, mapTweet } from "./reader-socialdata.js";
import { CookieBudget, CookieReader, utcDay } from "./reader-cookie.js";
import { cookieFailure, parseSessionUser, type CookieClient } from "./cookie.js";
import { CacheStore } from "../cache/store.js";
import { CachedReader } from "../cache/cached-reader.js";
import { channelOf } from "../cache/cost.js";
import type { Config } from "../config.js";
import type { ReadOp } from "../cache/read-port.js";

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error("unexpected real network call in a unit test");
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xdata-channels-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// --- helpers ---------------------------------------------------------------

/** A channel built from plain functions; `classify` follows the real convention. */
function fakeChannel(name: ChannelName, methods: Partial<Record<ReadOp, (...a: any[]) => Promise<unknown>>>): ReadChannel & { calls: string[] } {
  const calls: string[] = [];
  const ch: any = {
    name,
    calls,
    classify: (err: unknown) => (err instanceof ChannelError ? err.kind : null),
    probe: async () => ({ state: "ok", detail: "" }),
  };
  for (const [op, fn] of Object.entries(methods)) {
    ch[op] = async (...a: any[]) => {
      calls.push(op);
      return fn!(...a);
    };
  }
  return ch;
}

function router(chs: ReadChannel[], order: Partial<Record<ReadOp, ChannelName[]>>, missing: Record<string, string> = {}) {
  const full = { ...DEFAULT_ORDER, ...order } as Record<ReadOp, ChannelName[]>;
  return new ReaderClient({
    channels: new Map(chs.map((c) => [c.name, c])),
    missing: new Map(Object.entries(missing)) as Map<ChannelName, string>,
    order: full,
  });
}

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

/** Scripted fetch: each request is matched against `routes` by path prefix. */
function fakeFetch(routes: Array<[string, number, unknown]>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined });
    const path = new URL(url).pathname;
    const hit = routes.find(([p]) => path.startsWith(p));
    if (!hit) return new Response(`{"status":"error","message":"no route ${path}"}`, { status: 404 });
    const [, status, body] = hit;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const SD_TWEET = {
  tweet_created_at: "2023-12-13T05:39:09.000000Z",
  id_str: "1734810168053956719",
  text: null,
  full_text: "@TeslaHype Pace of Progress",
  source: '<a href="http://twitter.com/download/iphone" rel="nofollow">Twitter for iPhone</a>',
  in_reply_to_status_id_str: "1734777084268920960",
  in_reply_to_user_id_str: "1311506622821400581",
  in_reply_to_screen_name: "TeslaHype",
  user: {
    id_str: "44196397",
    name: "Elon Musk",
    screen_name: "elonmusk",
    location: "",
    description: "",
    verified: false,
    followers_count: 166213349,
    friends_count: 506,
    created_at: "2009-06-02T20:12:29.000000Z",
    profile_image_url_https: "https://pbs.twimg.com/x.jpg",
  },
  quoted_status: null,
  retweeted_status: null,
  quote_count: 11,
  reply_count: 156,
  retweet_count: 78,
  favorite_count: 977,
  lang: "en",
  views_count: 32377,
  bookmark_count: 19,
};

const sdTweet = (id: string, likes = 1, over: Record<string, unknown> = {}) => ({
  ...SD_TWEET,
  id_str: id,
  favorite_count: likes,
  in_reply_to_status_id_str: null,
  ...over,
});

// --- failure classification -------------------------------------------------

test("410 and a shutdown body are 'gone'; a plain 404 is a request error", () => {
  const gone = httpFailure("twitterapi.io", "/x", 410, '{"code":"service_discontinued"}');
  expect(gone).toBeInstanceOf(ChannelError);
  expect((gone as ChannelError).kind).toBe("gone");

  // Same shutdown body behind another status still reads as gone.
  const gone404 = httpFailure("twitterapi.io", "/x", 404, "Our API service has been permanently discontinued");
  expect((gone404 as ChannelError).kind).toBe("gone");

  const notFound = httpFailure("socialdata", "/twitter/tweets/1", 404, '{"status":"error","message":"Tweet not found"}');
  expect(notFound).not.toBeInstanceOf(ChannelError);
});

test("402 and insufficient-balance bodies are 'quota'; 403 is auth only where the provider says so", () => {
  expect((httpFailure("socialdata", "/s", 402, "{}") as ChannelError).kind).toBe("quota");
  expect((httpFailure("socialdata", "/s", 400, '{"message":"Insufficient balance"}') as ChannelError).kind).toBe("quota");
  expect((httpFailure("x-api-v2", "/s", 403, "CreditsDepleted") as ChannelError).kind).toBe("quota");
  expect(httpFailure("x-api-v2", "/s", 403, "not authorized to see this post")).not.toBeInstanceOf(ChannelError);
  expect((httpFailure("socialdata", "/s", 403, "forbidden", { forbiddenIsAuth: true }) as ChannelError).kind).toBe("auth");
  expect((httpFailure("socialdata", "/s", 429, "") as ChannelError).kind).toBe("throttle");
  expect((httpFailure("socialdata", "/s", 503, "") as ChannelError).kind).toBe("down");
});

test("redact masks cookies, csrf and bearer tokens", () => {
  // Built at run time so the source holds nothing token-shaped for secret scanners.
  const tok = "fake".repeat(5);
  const bearer = "B".repeat(24);
  const out = redact(`cookie: auth_token=${tok}; ct0=zzz "authorization":"Bearer ${bearer}"`);
  expect(out).not.toContain(tok);
  expect(out).not.toContain("zzz");
  expect(out).not.toContain(bearer);
});

test("cookie session user is read off x.com/home; a page without one means logged out", () => {
  const html =
    'window.__INITIAL_STATE__={"entities":{"users":{"entities":{"123":{"id_str":"123","name":"N","screen_name":"defi88888888"}}}},' +
    '"session":{"communitiesActions":{"create":false},"country":"US","ssoInitTokens":{},"user_id":"123"}}';
  expect(parseSessionUser(html)).toEqual({ handle: "defi88888888", id: "123" });
  const out = (() => {
    try {
      parseSessionUser('window.__INITIAL_STATE__={"session":{"guestId":"v1%3A1"}}');
    } catch (e) {
      return e;
    }
  })();
  expect((out as ChannelError).kind).toBe("auth");
});

test("cookie: 401/403 and X auth codes mean re-login; 404 means the query id moved", () => {
  const e401 = cookieFailure("Bookmarks", 401, "");
  expect((e401 as ChannelError).kind).toBe("auth");
  expect(e401.message).toContain("需要重新登录");
  expect((cookieFailure("Bookmarks", 200, '{"errors":[{"code":32,"message":"Could not authenticate you"}]}') as ChannelError).kind).toBe("auth");
  expect((cookieFailure("Bookmarks", 404, "") as ChannelError).kind).toBe("down");
  expect((cookieFailure("Bookmarks", 429, "") as ChannelError).kind).toBe("throttle");
});

// --- router ------------------------------------------------------------------

test("a discontinued channel (410) falls over to the next one, labelled", async () => {
  const dead = fakeChannel("socialdata", {
    searchTweets: async () => {
      throw httpFailure("socialdata", "/twitter/search", 410, "service_discontinued");
    },
  });
  const official = fakeChannel("x-api-v2", { searchTweets: async () => ({ tweets: [], source: "x-api-v2:/tweets/search/recent" }) });
  const r: any = await router([dead, official], {}).searchTweets("q");
  expect(r.channel).toBe("x-api-v2");
  expect(r.fallback.from).toBe("socialdata");
  expect(r.fallback.reason).toContain("停服");
  expect(channelOf(r)).toBe("x-api-v2");
});

test("'tweet does not exist' is the answer, not a reason to pay the next channel", async () => {
  const sd = fakeChannel("socialdata", {
    getTweets: async () => {
      throw httpFailure("socialdata", "/twitter/tweets-by-ids", 404, "Tweet not found");
    },
  });
  const official = fakeChannel("x-api-v2", { getTweets: async () => ({ tweets: [] }) });
  await expect(router([sd, official], {}).getTweets(["1"])).rejects.toThrow(/404/);
  expect(official.calls).toEqual([]);
});

test("a channel without a key is skipped without a request, and the answer says so", async () => {
  const official = fakeChannel("x-api-v2", { getUserInfo: async () => ({ author: { id: "1" }, source: "x-api-v2:/users" }) });
  const r: any = await router([official], {}, { socialdata: "无 key" }).getUserInfo("arc");
  expect(r.channel).toBe("x-api-v2");
  expect(r.fallback.reason).toContain("socialdata");
});

test("a channel that lacks the method is skipped: cookie can never serve a search", async () => {
  const cookie = fakeChannel("cookie", { searchUsers: async () => ({ users: [] }) });
  const rc = router([cookie], { searchTweets: ["cookie"] });
  const err: any = await rc.searchTweets("q").catch((e) => e);
  expect(err).toBeInstanceOf(NoChannelError);
  expect(err.message).toContain("不支持此操作");
  expect(cookie.calls).toEqual([]);
});

test("when every channel fails, each one's reason is reported", async () => {
  const sd = fakeChannel("socialdata", {
    searchTweets: async () => {
      throw new ChannelError("socialdata", "quota", "402 Insufficient balance");
    },
  });
  const official = fakeChannel("x-api-v2", {
    searchTweets: async () => {
      throw new ChannelError("x-api-v2", "throttle", "429");
    },
  });
  const err: any = await router([sd, official], {}).searchTweets("q").catch((e) => e);
  expect(err).toBeInstanceOf(NoChannelError);
  expect(err.message).toContain("socialdata: 额度耗尽");
  expect(err.message).toContain("x-api-v2: 限流");
});

test("the first-choice channel's answer carries its name and no fallback label", async () => {
  const sd = fakeChannel("socialdata", { getTweets: async () => ({ tweets: [], source: "socialdata:/x" }) });
  const r: any = await router([sd], {}).getTweets(["1"]);
  expect(r.channel).toBe("socialdata");
  expect(r.fallback).toBeUndefined();
});

// --- order + config ------------------------------------------------------------

test("default order: bulk reads SocialData → official; article, usersearch and trends differ", () => {
  const o = resolveOrder({}, {});
  expect(o.searchTweets).toEqual(["socialdata", "x-api-v2"]);
  expect(o.getUserFollowers).toEqual(["socialdata", "x-api-v2"]);
  expect(o.getArticle).toEqual(["socialdata", "cookie"]);
  expect(o.searchUsers).toEqual(["cookie"]);
  expect(o.getTrends).toEqual(["x-api-v2", "cookie"]);
  for (const chain of Object.values(o)) expect(chain).not.toContain("twitterapi.io");
});

test("env per-op beats config per-op beats the bulk default; default leaves special ops alone", () => {
  const cfg = { channels: { order: { default: ["x-api-v2"], getTweets: ["socialdata"] } } };
  const o = resolveOrder(cfg, { XDATA_CHANNELS_GET_TWEETS: "x-api-v2,socialdata", XDATA_CHANNELS: "socialdata" });
  expect(o.getTweets).toEqual(["x-api-v2", "socialdata"]);
  expect(o.searchTweets).toEqual(["socialdata"]); // env default > config default
  expect(o.searchUsers).toEqual(["cookie"]); // not a bulk op
  expect(envSuffix("searchTweetsFullArchive")).toBe("SEARCH_TWEETS_FULL_ARCHIVE");
});

test("unknown channel or operation names are rejected, not ignored", () => {
  expect(() => resolveOrder({}, { XDATA_CHANNELS: "socialdata,twitterapi" })).toThrow(/unknown channel "twitterapi"/);
  expect(() => resolveOrder({ channels: { order: { serch: ["socialdata"] } } }, {})).toThrow(/unknown operation "serch"/);
});

test("cookie daily limit: default 100, env beats config, garbage is rejected", () => {
  expect(resolveCookieLimit({}, {})).toBe(100);
  expect(resolveCookieLimit({ channels: { cookie_daily_limit: 30 } }, {})).toBe(30);
  expect(resolveCookieLimit({ channels: { cookie_daily_limit: 30 } }, { XDATA_COOKIE_DAILY_LIMIT: "5" })).toBe(5);
  expect(() => resolveCookieLimit({}, { XDATA_COOKIE_DAILY_LIMIT: "-1" })).toThrow();
});

test("SocialData key: config, then env, then cred; none means the channel is skipped", () => {
  const cred = (s: string, k: string) => (s === "socialdata" && k === "SOCIALDATA_API_KEY" ? "from-cred" : null);
  expect(resolveSocialDataKey({ socialdata: { api_key: "cfg" } }, { SOCIALDATA_API_KEY: "env" }, cred)?.from).toContain("config");
  expect(resolveSocialDataKey({}, { SOCIALDATA_API_KEY: "env" }, cred)?.from).toContain("env");
  expect(resolveSocialDataKey({}, {}, cred)?.key).toBe("from-cred");
  expect(resolveSocialDataKey({}, {}, () => null)).toBeNull();
});

test("buildChannels sends nothing and leaves twitterapi.io disabled unless ordered", () => {
  const store = CacheStore.open(join(dir, "c.sqlite"));
  const cfg = {
    reader: { provider: "twitterapi.io", api_key: "k" },
    writer: { provider: "twitter-official", api_key: "a", api_secret_key: "b", access_token: "c", access_token_secret: "d" },
    cookie: { ct0: "x", auth_token: "y" },
    defaults: { timeline_count: 20, search_count: 20 },
  } as Config;
  const set = buildChannels(cfg, { env: {}, cred: () => null, budgetStore: store });
  expect([...set.channels.keys()].sort()).toEqual(["cookie", "x-api-v2"]);
  expect(set.missing.get("socialdata")).toContain("无 key");
  expect(set.missing.get("twitterapi.io")).toContain("未启用");

  const on = buildChannels(cfg, { env: { XDATA_CHANNELS_GET_TWEETS: "twitterapi.io" }, cred: () => null, budgetStore: store });
  expect(on.channels.has("twitterapi.io")).toBe(true);
  store.close();
});

// --- SocialData mapping ----------------------------------------------------------

test("SocialData tweet maps onto the normalized shape", () => {
  const t = mapTweet(SD_TWEET)!;
  expect(t.id).toBe("1734810168053956719");
  expect(t.text).toBe("@TeslaHype Pace of Progress");
  expect(t.source).toBe("Twitter for iPhone");
  expect(t.likeCount).toBe(977);
  expect(t.viewCount).toBe(32377);
  expect(t.isReply).toBe(true);
  expect(t.inReplyToId).toBe("1734777084268920960");
  expect(t.author.userName).toBe("elonmusk");
  expect(t.author.followers).toBe(166213349);
  expect(t.url).toBe("https://x.com/elonmusk/status/1734810168053956719");
  expect(mapTweet({ full_text: "no id" } as any)).toBeNull();
});

test("SocialData search: Bearer auth, operators passed through, local filters keep billed rows", async () => {
  const { f, calls } = fakeFetch([
    ["/twitter/search", 200, { next_cursor: "c1", tweets: [sdTweet("10", 5), sdTweet("11", 500), sdTweet("12", 50)] }],
  ]);
  const sd = new SocialDataReader({ apiKey: "KEY", fetch: f });
  const r = await sd.searchTweets("from:arc min_faves:3", "Top", { max_results: 3, min_likes: 40 });
  expect(calls).toHaveLength(1);
  const u = new URL(calls[0]!.url);
  expect(u.searchParams.get("query")).toBe("from:arc min_faves:3");
  expect(u.searchParams.get("type")).toBe("Top");
  expect(calls[0]!.headers.Authorization).toBe("Bearer KEY");
  expect(r.tweets.map((t) => t.id)).toEqual(["11", "12"]);
  expect(r.billed_tweets?.length).toBe(3);
  expect(r.source.startsWith("socialdata:")).toBe(true);
});

test("SocialData batch tweets POST ids and accept a bare array", async () => {
  const { f, calls } = fakeFetch([["/twitter/tweets-by-ids", 200, [sdTweet("1"), sdTweet("2")]]]);
  const r = await new SocialDataReader({ apiKey: "K", fetch: f }).getTweets(["1", "2", "3"]);
  expect(calls[0]!.method).toBe("POST");
  expect(JSON.parse(calls[0]!.body!)).toEqual({ ids: ["1", "2", "3"] });
  expect(r.tweets.map((t) => t.id)).toEqual(["1", "2"]);
});

test("SocialData followers use a stored user id instead of paying for a profile lookup", async () => {
  const { f, calls } = fakeFetch([
    ["/twitter/user/44196397/followers", 200, { next_cursor: null, users: [SD_TWEET.user] }],
  ]);
  const sd = new SocialDataReader({ apiKey: "K", fetch: f, lookupUserId: (h) => (h === "elonmusk" ? "44196397" : null) });
  const r = await sd.getUserFollowers("@ElonMusk", 20);
  expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/twitter/user/44196397/followers"]);
  expect(r.users[0]!.userName).toBe("elonmusk");
});

test("SocialData timeline resolves an unknown handle once, then pages by id", async () => {
  const { f, calls } = fakeFetch([
    ["/twitter/user/44196397/tweets", 200, { next_cursor: null, tweets: [sdTweet("1"), sdTweet("2")] }],
    ["/twitter/user/elonmusk", 200, SD_TWEET.user],
  ]);
  const r = await new SocialDataReader({ apiKey: "K", fetch: f }).getUserTimeline("elonmusk", 5);
  expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/twitter/user/elonmusk", "/twitter/user/44196397/tweets"]);
  expect(r.tweets).toHaveLength(2);
});

test("SocialData mentions with a time window go through search, filtered server-side", async () => {
  const { f, calls } = fakeFetch([["/twitter/search", 200, { tweets: [] }]]);
  await new SocialDataReader({ apiKey: "K", fetch: f }).getUserMentions("arc", undefined, { sinceTime: 100, untilTime: 200 });
  expect(new URL(calls[0]!.url).searchParams.get("query")).toBe("@arc -from:arc since_time:100 until_time:200");
});

test("SocialData article returns Markdown with a title and says whether it was an article", async () => {
  const { f } = fakeFetch([
    ["/v2/twitter/article/99", 200, { ...sdTweet("99"), markdown: "Body text", markdown_source: "article", article: { id_str: "5", title: "Title" } }],
  ]);
  const r: any = await new SocialDataReader({ apiKey: "K", fetch: f }).getArticle("99");
  expect(r.is_article).toBe(true);
  expect(r.markdown).toBe("# Title\n\nBody text");
  expect(r.tweet.id).toBe("99");
});

test("SocialData 402 is quota (fall over); 404 is a request error (stop)", async () => {
  const { f } = fakeFetch([
    ["/twitter/search", 402, { status: "error", message: "Insufficient balance" }],
    ["/twitter/tweets/", 404, { status: "error", message: "Tweet not found" }],
  ]);
  const sd = new SocialDataReader({ apiKey: "K", fetch: f });
  const e402 = await sd.searchTweets("q").catch((e) => e);
  expect(sd.classify(e402)).toBe("quota");
  const e404 = await sd.getTweetThread("1").catch((e) => e);
  expect(e404.message).toContain("404");
});

test("SocialData probe reads the balance; zero balance is reported as quota", async () => {
  const ok = await new SocialDataReader({ apiKey: "K", fetch: fakeFetch([["/user/balance", 200, { balance_usd: 4.5 }]]).f }).probe();
  expect(ok.state).toBe("ok");
  const empty = await new SocialDataReader({ apiKey: "K", fetch: fakeFetch([["/user/balance", 200, { balance_usd: 0 }]]).f }).probe();
  expect(empty.state).toBe("quota");
  const bad = await new SocialDataReader({ apiKey: "K", fetch: fakeFetch([["/user/balance", 401, "{}"]]).f }).probe();
  expect(bad.state).toBe("auth");
});

// --- cookie budget + channel -------------------------------------------------------

test("cookie budget: counts per UTC day, refuses at the limit, survives a reopen", () => {
  const path = join(dir, "b.sqlite");
  let now = new Date("2026-12-20T10:00:00Z");
  let store = CacheStore.open(path);
  const budget = new CookieBudget(store, 2, () => now);
  budget.guard("a");
  budget.guard("b");
  let err: unknown;
  try {
    budget.guard("c");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ChannelError);
  expect((err as ChannelError).kind).toBe("quota");
  expect((err as Error).message).toContain("2/2");
  expect(budget.used()).toBe(2); // the refused request was not counted
  store.close();

  store = CacheStore.open(path);
  expect(new CookieBudget(store, 2, () => now).used()).toBe(2);
  now = new Date("2026-12-21T00:00:01Z");
  const next = new CookieBudget(store, 2, () => now);
  expect(next.used()).toBe(0);
  next.guard("d");
  expect(next.used()).toBe(1);
  store.close();
});

test("an existing v1 store upgrades in place and keeps its rows", () => {
  const path = join(dir, "v1.sqlite");
  const s = CacheStore.open(path);
  s.upsertTweets([{ id: "1", text: "x" }], "t");
  s.close();
  const raw = new Database(path);
  raw.run("DROP TABLE cookie_budget");
  raw.run("PRAGMA user_version = 1");
  raw.close();
  const re = CacheStore.open(path);
  expect(re.existingIds(["1"]).has("1")).toBe(true);
  expect(re.consumeCookieBudget(utcDay(), 1).ok).toBe(true);
  re.close();
});

/** A CookieClient stand-in: records calls, passes each through the installed guard. */
function fakeCookieClient(answers: { tweet?: unknown; people?: unknown; trends?: unknown; whoami?: unknown }) {
  const calls: string[] = [];
  let guard: ((w: string) => void) | null = null;
  const hit = (what: string) => {
    guard?.(what);
    calls.push(what);
  };
  const client = {
    setGuard: (g: (w: string) => void) => {
      guard = g;
    },
    whoami: async () => (hit("whoami"), answers.whoami),
    fetchTweetResult: async () => (hit("tweet"), answers.tweet),
    searchPeople: async () => (hit("people"), answers.people),
    fetchTrends: async () => (hit("trends"), answers.trends),
  } as unknown as CookieClient;
  return { client, calls };
}

test("cookie probe sends nothing once the day's budget is spent", async () => {
  const store = CacheStore.open(join(dir, "p.sqlite"));
  const budget = new CookieBudget(store, 1);
  budget.guard("earlier");
  const { client, calls } = fakeCookieClient({ whoami: { handle: "me", id: "1" } });
  const r = await new CookieReader(client, budget).probe();
  expect(r.state).toBe("quota");
  expect(calls).toEqual([]);
  store.close();
});

test("cookie article: TweetResultByRestId → Markdown, post filed as a tweet", async () => {
  const store = CacheStore.open(join(dir, "a.sqlite"));
  const tweet = {
    __typename: "Tweet",
    rest_id: "77",
    core: { user_results: { result: { rest_id: "9", legacy: { screen_name: "author", name: "A", followers_count: 3 } } } },
    legacy: { full_text: "https://t.co/x", created_at: "Sat Dec 20 10:00:00 +0000 2026", favorite_count: 4 },
    article: { article_results: { result: { rest_id: "5", title: "Deep Dive", plain_text: "Para one.\n\nPara two." } } },
  };
  const { client } = fakeCookieClient({ tweet: { data: { tweetResult: { result: tweet } } } });
  const r: any = await new CookieReader(client, new CookieBudget(store, 10)).getArticle("77");
  expect(r.is_article).toBe(true);
  expect(r.markdown).toBe("# Deep Dive\n\nPara one.\n\nPara two.\n");
  expect(r.tweet.id).toBe("77");
  expect(r.source).toBe("cookie:TweetResultByRestId");
  store.close();
});

test("cookie usersearch reads users and the bottom cursor out of the timeline", async () => {
  const store = CacheStore.open(join(dir, "u.sqlite"));
  const user = (id: string, h: string) => ({
    content: { itemContent: { user_results: { result: { __typename: "User", rest_id: id, legacy: { screen_name: h, followers_count: 10 } } } } },
  });
  const body = {
    data: {
      search_by_raw_query: {
        search_timeline: {
          timeline: {
            instructions: [{ entries: [user("1", "alpha"), user("2", "beta"), user("1", "alpha"), { content: { cursorType: "Bottom", value: "CUR" } }] }],
          },
        },
      },
    },
  };
  const { client } = fakeCookieClient({ people: body });
  const r: any = await new CookieReader(client, new CookieBudget(store, 10)).searchUsers("al");
  expect(r.users.map((u: any) => u.userName)).toEqual(["alpha", "beta"]);
  expect(r.next_cursor).toBe("CUR");
  store.close();
});

test("cookie trends: an unrecognised layout is a channel failure, not 'nothing trending'", async () => {
  const store = CacheStore.open(join(dir, "t.sqlite"));
  const ok = fakeCookieClient({ trends: { timeline: { x: [{ trendMetadata: { trendName: "#bun" } }, { trend: { name: "AI" } }] } } });
  const r: any = await new CookieReader(ok.client, new CookieBudget(store, 10)).getTrends("1");
  expect(r.trends.map((t: any) => t.name)).toEqual(["#bun", "AI"]);
  expect(r.degraded).toBe(true);
  const empty = fakeCookieClient({ trends: { timeline: {} } });
  const err = await new CookieReader(empty.client, new CookieBudget(store, 10)).getTrends("1").catch((e) => e);
  expect((err as ChannelError).kind).toBe("down");
  store.close();
});

test("an exhausted cookie budget makes the router move on to the next channel", async () => {
  const store = CacheStore.open(join(dir, "r.sqlite"));
  const budget = new CookieBudget(store, 0);
  const { client, calls } = fakeCookieClient({ trends: {} });
  const cookie = new CookieReader(client, budget);
  const official = fakeChannel("x-api-v2", { getTrends: async () => ({ trends: [{ name: "x" }], source: "x-api-v2:/trends" }) });
  const r: any = await router([cookie, official], { getTrends: ["cookie", "x-api-v2"] }).getTrends("1");
  expect(r.channel).toBe("x-api-v2");
  expect(r.fallback.reason).toContain("cookie: 额度耗尽");
  expect(calls).toEqual([]);
  store.close();
});

// --- accounting ---------------------------------------------------------------

test("fetch_log records the serving channel and its price for routed reads", async () => {
  const store = CacheStore.open(join(dir, "l.sqlite"));
  const { f } = fakeFetch([
    ["/twitter/search", 200, { tweets: [sdTweet("1"), sdTweet("2")] }],
    ["/v2/twitter/article/5", 200, { ...sdTweet("5"), markdown: "m", markdown_source: "article", article: { title: "T" } }],
  ]);
  const sd = new SocialDataReader({ apiKey: "K", fetch: f });
  const cached = new CachedReader(router([sd], {}), store);
  await cached.searchTweets("q");
  await cached.getArticle("5");
  store.close();

  const db = new Database(join(dir, "l.sqlite"));
  const rows = db.query("SELECT op, channel, records, credits FROM fetch_log ORDER BY id").all() as any[];
  db.close();
  expect(rows).toEqual([
    { op: "searchTweets", channel: "socialdata", records: 2, credits: 40 },
    { op: "getArticle", channel: "socialdata", records: 1, credits: 200 },
  ]);
});
