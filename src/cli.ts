#!/usr/bin/env bun
/**
 * xdata — CLI over the same read adapters the MCP server uses.
 *
 * Why a CLI in addition to the MCP server: the dominant cost of pulling X data
 * into an agent session is not the tool schema, it is the payload. One search
 * of 20 posts is tens of thousands of tokens of JSON if it lands in the
 * conversation. From a shell that same call can be filtered, aggregated, or
 * written straight to disk, with only a summary line coming back — so the
 * default output here is a compact table, raw JSON is opt-in, and `--out`
 * writes the full payload to a file and prints only what it wrote.
 *
 * Second reason: money. Every command prints an estimated cost, because the
 * paid channels bill per returned record and it is otherwise invisible until
 * the dashboard updates.
 *
 * Reads go through `ReaderClient`, which walks each operation's channel order
 * (default SocialData → official X API v2; see `clients/channels.ts`). `xdata
 * status` shows which channels are live and the order in force.
 */

import { loadConfig } from "./config.js";
import { ReaderClient } from "./clients/reader.js";
import { TwitterApiIoReader } from "./clients/reader-twitterapi.js";
import { CountsClient } from "./clients/counts.js";
import { buildChannels, READ_OPS, type ChannelSet } from "./clients/channels.js";
import { STATE_LABEL, CHANNEL_NAMES, type ChannelName, type ProbeResult } from "./clients/channel.js";
import { utcDay } from "./clients/reader-cookie.js";
import { CacheStore, defaultCachePath } from "./cache/store.js";
import { CachedReader, DEFAULT_FRESH_TWEETS, DEFAULT_FRESH_USERS, recordFeed } from "./cache/cached-reader.js";
import { syncMentions, syncTimeline, type SyncReport } from "./cache/incremental.js";
import { CREDITS_PER_USD, channelOf, creditsToUsd, priceOf, type PriceItem } from "./cache/cost.js";
import type { CacheInfo, ReadPort } from "./cache/read-port.js";
import { readFileSync, writeFileSync } from "fs";

const CONFIG_PATH = process.env.TWITTER_MCP_CONFIG ?? `${process.env.HOME}/.twitter-mcp/config.json`;

const CR = 1 / CREDITS_PER_USD;

/** Estimated USD for `count` units on whichever channel served `raw` (used when the cache did not account for it). */
function est(raw: unknown, item: PriceItem, count = 1): number {
  return creditsToUsd(priceOf(channelOf(raw), item, count));
}

/** `channel:source` plus a loud marker when an earlier channel in the order was skipped or failed. */
function srcOf(raw: any): string {
  const src = String(raw?.source ?? "?");
  const fb = raw?.fallback ? `  ⚠️FALLBACK(${raw.fallback.reason})` : "";
  return src + fb;
}

type Args = {
  cmd: string;
  positional: string[];
  flags: Record<string, string | boolean>;
};

function parseArgs(argv: string[]): Args {
  const [cmd = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=");
      if (inline !== undefined) flags[k!] = inline;
      else if (rest[i + 1] && !rest[i + 1]!.startsWith("-")) flags[k!] = rest[++i]!;
      else flags[k!] = true;
    } else if (/^-[a-zA-Z]$/.test(a)) {
      flags[a.slice(1)] = rest[i + 1] && !rest[i + 1]!.startsWith("-") ? rest[++i]! : true;
    } else positional.push(a);
  }
  return { cmd, positional, flags };
}

const num = (v: unknown, d?: number) => (v === undefined ? d : Number(v));
const money = (n: number) => (n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(2)}`);
/** The accounting screen shows full precision — rounding $0.0102 to "$0.01" on a running total hides drift. */
const moneyExact = (n: number) => `$${n.toFixed(5)}`;

/** Truncate to a column width without letting CJK double-width wreck alignment. */
function pad(s: string, w: number): string {
  const str = (s ?? "").replace(/[\n\r\t]+/g, " ");
  let width = 0;
  let out = "";
  for (const ch of str) {
    const cw = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/.test(ch) ? 2 : 1;
    if (width + cw > w) break;
    out += ch;
    width += cw;
  }
  return out + " ".repeat(Math.max(0, w - width));
}

/**
 * When the response came through the cache decorator it carries exact
 * accounting; that always beats the caller's estimate, so it wins.
 */
function cacheInfoOf(raw: unknown): CacheInfo | null {
  const c = raw && typeof raw === "object" ? (raw as { cache?: unknown }).cache : null;
  if (!c || typeof c !== "object") return null;
  const info = c as CacheInfo;
  return typeof info.spent_usd === "number" ? info : null;
}

function cacheSummary(c: CacheInfo | null): string {
  if (!c) return "";
  let s = `   cache=${c.hits}h/${c.misses}m saved≈${money(c.saved_usd)}`;
  if (c.stored_new !== undefined) s += ` new=${c.stored_new}`;
  // The charge can exceed the rows on screen — local filters discard records
  // the provider already billed for. Say so rather than showing the cheap number.
  if (c.billed !== undefined) s += ` billed≤${c.billed}`;
  // Absent ids are named on the summary line because a short answer that looks
  // complete is the failure this whole layer is supposed to prevent.
  if (c.missing_ids?.length) s += `   ⚠️missing=${c.missing_ids.length}`;
  if (c.skipped) s += `   ⚠️unstored=${c.skipped}`;
  return s;
}

function emit(rows: unknown[], raw: unknown, args: Args, costUsd: number, source: string, renderer: (r: any) => string) {
  const c = cacheInfoOf(raw);
  const cost = c ? c.spent_usd : costUsd;
  const extra = cacheSummary(c);
  const out = args.flags.out as string | undefined;
  if (out) {
    writeFileSync(out, JSON.stringify(raw, null, 2));
    console.log(`wrote ${rows.length} records -> ${out}   cost≈${money(cost)}   src=${source}${extra}`);
    return;
  }
  if (args.flags.json) {
    console.log(JSON.stringify(raw, null, 2));
    return;
  }
  if (args.flags.jsonl) {
    for (const r of rows) console.log(JSON.stringify(r));
    return;
  }
  if (!args.flags.quiet && !args.flags.q) {
    console.log(`n=${rows.length}   cost≈${money(cost)}   src=${source}${extra}`);
  }
  for (const r of rows) console.log(renderer(r));
}

const tweetRow = (t: any) =>
  [
    pad("@" + (t.author?.userName ?? "?"), 18),
    pad(String(t.author?.followers ?? "-"), 8),
    pad(String(t.likeCount ?? 0), 6),
    pad(String(t.viewCount ?? 0), 8),
    pad((t.createdAt ?? "").slice(0, 16), 17),
    pad(t.text ?? "", Number(args_.flags.w ?? 90)),
  ].join(" ");

const userRow = (u: any) =>
  [
    pad("@" + (u.userName ?? u.screen_name ?? "?"), 20),
    pad(String(u.followers ?? u.followers_count ?? "-"), 9),
    pad(String(u.createdAt ?? "").slice(0, 10), 11),
    pad(u.description ?? "", Number(args_.flags.w ?? 80)),
  ].join(" ");

const args_ = parseArgs(process.argv.slice(2));

const HELP = `xdata — X data CLI over ordered read channels

CHANNELS (each read tries its channels in order; see \`xdata status\`)
  socialdata     primary. $0.0002/item. key: config socialdata.api_key | env SOCIALDATA_API_KEY
                 | cred get socialdata SOCIALDATA_API_KEY  (no key → skipped, no request)
  x-api-v2       official fallback. $0.005/post, $0.010/user — only when the channel before it fails
  cookie         logged-in web session (Aaron's main account). Only: bookmarks, article, usersearch,
                 trends. Daily cap (default 100) requests (UTC day), counted in the local store.
                 Never used for search / timeline / followers.
  twitterapi.io  discontinued 26-12-19 (HTTP 410). Disabled; re-enable by naming it in an order.

  Default order — bulk reads (search, tweets, timeline, mentions, replies, quotes, thread, user,
  batch-users, followers, followings, follower-ids, verified-followers, retweeters, about, follows):
    socialdata → x-api-v2
  article: socialdata → cookie    usersearch: cookie    trends: x-api-v2 → cookie

  Change the order (comma-separated channel names; most specific wins):
    XDATA_CHANNELS=x-api-v2,socialdata          bulk group
    XDATA_CHANNELS_SEARCH_TWEETS=socialdata     one operation (method name in UPPER_SNAKE)
    config.json "channels": { "order": { "default": [...], "getArticle": [...] },
                              "cookie_daily_limit": 100 }
    XDATA_COOKIE_DAILY_LIMIT=N                  cookie requests per UTC day

  status                    probe every channel once (no key → no request) and print the order
  status --offline          print configuration only, send nothing
  status --only cookie      probe just the named channel(s), comma-separated

READ
  search <query>            --top --min-likes N --min-followers N -n N --no-replies
  tweets <id,id,...>
  timeline <handle>         -n N
  timeline-id <userId>      --replies
  mentions <handle>
  replies <tweetId>         quotes <tweetId>   thread <tweetId>   retweeters <tweetId>
  user <handle>             about <handle>     usersearch <query>
  batch-users <id,id,...>   (bulk profiles)
  followers <handle>        followings <handle>   -n N
  follower-ids <handle>     -n N   (SocialData has no ids-only endpoint: billed as followers)
  verified-followers <handle|userId>
  follows <source> <target> ($0.004 on SocialData)
  article <tweetId>         (Markdown in the payload; --md prints it)
  trends [woeid]

ACCOUNT (cookie session — counts against the daily cap)
  bookmarks                 -n N (1..100, default 20)   --cursor C (next_cursor from a previous run)
                            next_cursor is printed to stderr and saved in --out / --json output

MONITOR (twitterapi.io stream — discontinued 26-12-19; kept for reference, every call answers 410)
  monitor list | add <handle,...> | add --from-file F [--levels L0,L1] | remove <handle,...> | sync --from-file F

AGGREGATE (official, billed PER REQUEST, does not touch the post-read cap)
  counts <query>            --hour --day --minute --all --from ISO --to ISO
  usage                     SocialData balance, official post-read usage, cookie requests today

LOCAL STORE (on by default — repeat reads of the same record are free)
  sync timeline <handle>    pull only posts newer than last run (server-side window)
  sync mentions <handle>    pull new mentions (cursor-paged, stops at known records)
  --pages N                 page cap per sync run = spend cap (default 5, 20/page)
  cache stats               what is stored, what it cost (per channel), what it saved
  cache gc --older-than N   drop records older than N seconds (spend ledger kept)
  --no-cache                bypass cached records (the store still holds the cookie budget)
  --db PATH                 use another store file (default $TWITTER_MCP_CACHE
                            or cache.sqlite beside config.json)
  --refresh                 re-fetch and overwrite even if fresh
  --fresh-within N          seconds a record stays servable (default ${DEFAULT_FRESH_TWEETS}s
                            for posts, ${DEFAULT_FRESH_USERS}s for profiles)

OUTPUT
  --out FILE   write full JSON to file, print only a summary  (keeps payloads out of context)
  --json       raw JSON        --jsonl  one record per line (pipe to jq)
  -n N         max records     -w N     text column width
  -q           suppress the summary line
`;

async function main() {
  const args = args_;
  if (args.cmd === "help" || args.flags.help || args.flags.h) return console.log(HELP);

  // `cache` needs no credentials — it only reads the local store, and having to
  // hold an API key just to ask "what did I already pay for" would be absurd.
  if (args.cmd === "cache") return cacheCommand(args);

  const cfg = loadConfig(CONFIG_PATH);

  // The store holds two things: cached records (skippable with --no-cache) and
  // the cookie channel's daily request count (never skippable — without it the
  // cap would reset on every run).
  const bypass = Boolean(args.flags["no-cache"]);
  const db = CacheStore.open(args.flags.db as string | undefined);
  // Close on the way out so SQLite checkpoints the WAL: otherwise the store
  // file on its own is not a complete database, and anyone who copies or backs
  // it up gets one that reads as empty.
  process.on("exit", () => db.close());
  const store = bypass ? null : db;

  const set = buildChannels(cfg, { budgetStore: db, lookupUserId: (h) => db.userIdFor(h) });
  if (args.cmd === "status") return statusCommand(cfg, set, args);

  const live = new ReaderClient(set);
  const counts = cfg.official?.bearer ? new CountsClient(cfg.official) : null;

  const freshOverride = args.flags["fresh-within"] !== undefined ? Number(args.flags["fresh-within"]) : undefined;
  if (freshOverride !== undefined && !Number.isFinite(freshOverride)) {
    throw new Error("--fresh-within expects a number of seconds");
  }
  const reader: ReadPort = store
    ? new CachedReader(live, store, {
        refresh: Boolean(args.flags.refresh),
        freshWithinTweets: freshOverride,
        freshWithinUsers: freshOverride,
        // A hit avoids the cost of the channel that would serve the retry.
        refetchChannel: live.firstAvailable("getTweets") ?? "x-api-v2",
      })
    : live;

  const p = args.positional;
  const n = num(args.flags.n ?? args.flags.limit, 20)!;

  /** twitterapi.io, for the monitor subcommands only (the provider is discontinued). */
  const needDirect = () => {
    if (!cfg.reader?.api_key) throw new Error("monitor needs reader.api_key (twitterapi.io, discontinued 26-12-19)");
    return new TwitterApiIoReader(cfg.reader);
  };
  const needCounts = () => {
    if (!counts) throw new Error("this command needs official.bearer in config.json");
    return counts;
  };
  const arg = (i: number, what: string) => {
    if (!p[i]) throw new Error(`missing argument: ${what}`);
    return p[i]!;
  };

  switch (args.cmd) {
    case "search": {
      const q = p.join(" ");
      if (!q) throw new Error("missing query");
      const r: any = await reader.searchTweets(q, args.flags.top ? "Top" : "Latest", {
        max_results: n,
        min_likes: num(args.flags["min-likes"]),
        min_followers: num(args.flags["min-followers"]),
        exclude_replies: Boolean(args.flags["no-replies"]),
      });
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "tweets": {
      const r: any = await reader.getTweets(arg(0, "tweet ids").split(","));
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "timeline": {
      const r: any = await reader.getUserTimeline(arg(0, "handle"), n);
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "timeline-id": {
      const r: any = await reader.getTweetTimelineByUserId(arg(0, "userId"), { includeReplies: Boolean(args.flags.replies) });
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "mentions": {
      const r: any = await reader.getUserMentions(arg(0, "handle"));
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "replies": {
      const r: any = await reader.getTweetReplies(arg(0, "tweetId"));
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "quotes": {
      const r: any = await reader.getTweetQuotes(arg(0, "tweetId"));
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "thread": {
      const r: any = await reader.getTweetThread(arg(0, "tweetId"));
      return emit(r.tweets, r, args, est(r, "tweet", r.tweets.length), srcOf(r), tweetRow);
    }
    case "retweeters": {
      const r: any = await reader.getRetweeters(arg(0, "tweetId"));
      const users = r.users ?? [];
      return emit(users, r, args, est(r, "followerItem", users.length), srcOf(r), userRow);
    }
    case "user": {
      const r: any = await reader.getUserInfo(arg(0, "handle"));
      return emit([r.author], r, args, est(r, "profile"), srcOf(r), userRow);
    }
    case "about": {
      const r: any = await reader.getUserAbout(arg(0, "handle"));
      return emit([r.data ?? r], r, args, est(r, "aboutRequest"), srcOf(r), (x) => JSON.stringify(x));
    }
    case "batch-users": {
      const ids = arg(0, "user ids").split(",");
      const r: any = await reader.batchUserInfo(ids);
      const users = r.users ?? [];
      return emit(users, r, args, est(r, "profile", users.length), srcOf(r), userRow);
    }
    case "usersearch": {
      const q = p.join(" ");
      if (!q) throw new Error("missing query");
      const r: any = await reader.searchUsers(q);
      const users = r.users ?? [];
      return emit(users, r, args, est(r, "profile", users.length), srcOf(r), userRow);
    }
    case "followers":
    case "followings": {
      const h = arg(0, "handle");
      const r: any = args.cmd === "followers" ? await reader.getUserFollowers(h, n) : await reader.getUserFollowing(h, n);
      const users = r.users ?? r.followers ?? r.followings ?? r.data ?? [];
      return emit(users, r, args, est(r, "followerItem", users.length), srcOf(r), userRow);
    }
    case "follower-ids": {
      const r: any = await reader.getFollowerIds(arg(0, "handle"), { count: n });
      const ids = r.ids ?? [];
      return emit(ids, r, args, est(r, "followerItem", ids.length), srcOf(r), (x) => String(x));
    }
    case "verified-followers": {
      const r: any = await reader.getVerifiedFollowers(arg(0, "handle or userId"));
      const users = r.users ?? r.followers ?? [];
      return emit(users, r, args, est(r, "followerItem", users.length), srcOf(r), userRow);
    }
    case "follows": {
      const r: any = await reader.checkFollowRelationship(arg(0, "source"), arg(1, "target"));
      return emit([r.data ?? r], r, args, est(r, "relationshipRequest"), srcOf(r), (x) => JSON.stringify(x));
    }
    case "article": {
      const r: any = await reader.getArticle(arg(0, "tweetId"));
      if (args.flags.md && !args.flags.out) return console.log(r.markdown ?? "");
      const head = (x: any) =>
        `${x.is_article ? "article" : "post (no article)"}  ${x.title ?? ""}  ${String(x.markdown ?? "").length} chars\n` +
        String(x.markdown ?? "").slice(0, 400);
      return emit([r], r, args, est(r, "articleRequest"), srcOf(r), head);
    }
    case "bookmarks": {
      if (!set.cookieClient) throw new Error(`bookmarks needs the cookie channel: ${set.missing.get("cookie")}`);
      const cursor = typeof args.flags.cursor === "string" ? args.flags.cursor : undefined;
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("bookmarks: -n expects 1..100");
      const page = await set.cookieClient.fetchBookmarks({ count: n, cursor });
      // Account state, not a keyed record: never served from the store, but
      // every tweet and author it carries is filed like any other read.
      const r = store ? recordFeed(store, "getBookmarks", { count: n, cursor }, page) : page;
      emit(page.tweets, r, args, 0, page.source, tweetRow);
      if (!args.flags.quiet && !args.flags.q) {
        console.error(`next_cursor=${page.next_cursor ?? "-"}   cookie today=${set.cookieBudget!.used()}/${set.cookieBudget!.limit}`);
      }
      return;
    }
    case "trends": {
      const r: any = await reader.getTrends(p[0] ?? "1");
      const t = r.trends ?? r.data ?? [];
      if (r.degraded && !args.flags.quiet && !args.flags.q) console.error(`note: ${r.note}`);
      return emit(t, r, args, est(r, "trendsRequest"), srcOf(r), (x) =>
        typeof x === "string" ? x : (x.trend_name ?? x.name ?? JSON.stringify(x))
      );
    }
    case "counts": {
      const q = p.join(" ");
      if (!q) throw new Error("missing query");
      const granularity = args.flags.minute ? "minute" : args.flags.hour ? "hour" : "day";
      const r = await needCounts().getCounts({
        query: q,
        granularity: granularity as "minute" | "hour" | "day",
        archive: args.flags.all ? "all" : "recent",
        start_time: args.flags.from as string | undefined,
        end_time: args.flags.to as string | undefined,
      });
      if (!args.flags.quiet && !args.flags.q) {
        console.log(
          `total=${r.total_tweet_count}  buckets=${r.buckets.length}  cost≈${money(args.flags.all ? 0.01 : 0.005)} (per request)  next=${r.next_token ?? "-"}`
        );
      }
      return emit(r.buckets, r, args, args.flags.all ? 0.01 : 0.005, r.source, (b: any) => `${b.start.slice(0, granularity === "day" ? 10 : 16)}  ${String(b.tweet_count).padStart(7)}`);
    }
    case "monitor": {
      const d = needDirect();
      const sub = p[0] ?? "list";

      /** Handles from the fenced code blocks of the requested `## Lx` sections. */
      const fromFile = (): string[] => {
        const path = args.flags["from-file"] as string | undefined;
        if (!path) return [];
        const levels = String(args.flags.levels ?? "L0,L1,L2,L3")
          .split(",")
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean);
        const text = readFileSync(path, "utf-8");
        const out: string[] = [];
        // Split on headings rather than one regex doing both jobs: with the `m`
        // flag `$` matches every line end, so a `(?=^## |$)` lookahead closes
        // each section immediately and every capture comes back empty.
        for (const part of text.split(/^## /m).slice(1)) {
          const lvl = part.match(/^(L\d)/)?.[1];
          if (!lvl || !levels.includes(lvl.toUpperCase())) continue;
          for (const blk of part.matchAll(/```\n([\s\S]*?)```/g)) {
            for (const line of blk[1]!.split("\n")) {
              const h = line.trim().replace(/^@/, "");
              if (/^[A-Za-z0-9_]{1,15}$/.test(h)) out.push(h);
            }
          }
        }
        return [...new Set(out)];
      };

      const current = async () => {
        const r = await d.monitorList();
        return r.users.map((u) => ({ id: u.id_for_user ?? "", handle: (u.x_user_name ?? "").replace(/^@/, ""), status: u.status ?? "" }));
      };

      if (sub === "list") {
        const rows = await current();
        console.log(`monitored=${rows.length}`);
        for (const r of rows) console.log(`  ${pad("@" + r.handle, 24)}${pad(r.status, 14)}${r.id}`);
        return;
      }

      if (sub === "add" || sub === "sync") {
        const wanted = args.flags["from-file"] ? fromFile() : (p[1] ?? "").split(",").map((x) => x.trim().replace(/^@/, "")).filter(Boolean);
        if (wanted.length === 0) throw new Error("nothing to add — pass handles or --from-file");
        const have = new Set((await current()).map((r) => r.handle.toLowerCase()));
        const todo = wanted.filter((h) => !have.has(h.toLowerCase()));
        console.log(`wanted=${wanted.length}  already=${wanted.length - todo.length}  to add=${todo.length}`);
        let ok = 0;
        const failed: Array<[string, string]> = [];
        for (const h of todo) {
          try {
            await d.monitorAdd(h);
            ok++;
            console.log(`  ✅ @${h}`);
          } catch (e) {
            const msg = (e as Error).message;
            failed.push([h, msg.slice(0, 120)]);
            console.log(`  ❌ @${h}  ${msg.slice(0, 100)}`);
            // A missing subscription fails every single call — stop instead of
            // hammering the API 50 times with the same error.
            if (msg.includes("No active monitoring subscription")) {
              console.log("\n  ⛔ 没有有效的监控订阅，后续全部会同样失败，已中止。先开通订阅再重跑。");
              break;
            }
          }
        }
        const after = await current();
        console.log(`\nadded=${ok}  failed=${failed.length}  monitored now=${after.length}`);
        if (sub === "sync") {
          const extra = after.filter((r) => !wanted.some((w) => w.toLowerCase() === r.handle.toLowerCase()));
          if (extra.length) console.log(`extra (in monitor but not in the list): ${extra.map((e) => "@" + e.handle).join(", ")}`);
        }
        if (failed.length) process.exitCode = 1;
        return;
      }

      if (sub === "remove") {
        const targets = (p[1] ?? "").split(",").map((x) => x.trim().replace(/^@/, "").toLowerCase()).filter(Boolean);
        if (targets.length === 0) throw new Error("pass handles to remove");
        const rows = await current();
        let ok = 0;
        for (const r of rows) {
          if (!targets.includes(r.handle.toLowerCase())) continue;
          if (!r.id) {
            console.log(`  ⚠️ @${r.handle} 没有 id_for_user，跳过`);
            continue;
          }
          await d.monitorRemove(r.id);
          ok++;
          console.log(`  🗑  @${r.handle}`);
        }
        console.log(`removed=${ok}  monitored now=${(await current()).length}`);
        return;
      }
      throw new Error(`unknown monitor subcommand: ${sub} (list|add|sync|remove)`);
    }

    case "usage": {
      const lines: string[] = [];
      const sd = set.channels.get("socialdata");
      if (sd) {
        // GET /user/balance — an account endpoint, no X data, not billed.
        const b = await sd.probe();
        lines.push(`socialdata     ${STATE_LABEL[b.state]}  ${b.detail}`);
      } else {
        lines.push(`socialdata     ${set.missing.get("socialdata")}`);
      }
      if (counts) {
        const u = await counts.getUsage();
        lines.push(
          `x-api-v2       post_reads=${u.used.toLocaleString()}/${u.cap.toLocaleString()} (${u.pct_used}%)  spend≈${money(u.estimated_spend_usd)}  cap resets day ${u.cap_reset_day}` +
            `\n               (counts/trends requests are NOT counted here; user reads are billed but do not fill the cap)`
        );
      }
      if (set.cookieBudget) {
        lines.push(`cookie         today ${set.cookieBudget.used()}/${set.cookieBudget.limit} requests (UTC ${utcDay()})`);
      }
      return console.log(lines.join("\n"));
    }
    case "sync": {
      if (!store) throw new Error("sync needs the local store — drop --no-cache");
      const what = arg(0, "sync target (timeline|mentions)");
      const handle = arg(1, "handle");
      const opts = { maxPages: num(args.flags.pages, 5)!, bootstrapCount: n };
      let report: SyncReport;
      if (what === "timeline") report = await syncTimeline(reader, store, handle, opts);
      else if (what === "mentions") report = await syncMentions(reader, store, handle, opts);
      else throw new Error(`unknown sync target: ${what} (expected timeline|mentions)`);

      if (args.flags.json) return console.log(JSON.stringify(report, null, 2));
      console.log(
        `sync ${report.key}   mode=${report.mode}   since=${report.since ?? "-"}\n` +
          `  pages=${report.pages}  fetched=${report.fetched}  new=${report.new_tweets}  cost≈${money(report.spent_usd)}\n` +
          `  watermark=${report.newest_id ?? "-"} @ ${report.newest_at ?? "-"}`
      );
      for (const note of report.notes) console.log(`  note: ${note}`);
      return;
    }
    default:
      console.error(`unknown command: ${args.cmd}\n`);
      console.log(HELP);
      process.exit(2);
  }
}

/**
 * `status` — one row per channel.
 *
 * Each built channel gets exactly one probe (`probe()` sends at most one
 * request); a channel with no key sends nothing. twitterapi.io is probed only
 * if a key exists, through its free `/oapi/my/info`, so a revived provider
 * would show up here before anyone re-enables it.
 */
async function statusCommand(cfg: ReturnType<typeof loadConfig>, set: ChannelSet, args: Args): Promise<void> {
  const offline = Boolean(args.flags.offline);
  const rows: Array<{ name: ChannelName; result: ProbeResult; note?: string }> = [];

  const only = typeof args.flags.only === "string" ? args.flags.only.split(",").map((s) => s.trim()) : null;
  for (const name of CHANNEL_NAMES) {
    if (only && !only.includes(name)) continue;
    const ch = set.channels.get(name);
    let result: ProbeResult;
    if (ch) {
      result = offline ? { state: "ok", detail: "(offline: not probed)" } : await ch.probe();
    } else if (name === "twitterapi.io" && cfg.reader?.api_key) {
      result = offline
        ? { state: "disabled", detail: "(offline: not probed)" }
        : await new TwitterApiIoReader(cfg.reader).probe();
      rows.push({ name, result, note: "未启用：不在任何通道顺序里" });
      continue;
    } else {
      const why = set.missing.get(name) ?? "";
      const state = name === "cookie" && /未登录/.test(why) ? "auth" : "unconfigured";
      result = { state, detail: why };
    }
    rows.push({ name, result });
  }

  const cookieLine = set.cookieBudget
    ? `cookie 今日已用 ${set.cookieBudget.used()}/${set.cookieBudget.limit}（UTC ${utcDay()}${!offline && rows.some((r) => r.name === "cookie") ? "，含本次探测" : ""}）`
    : "cookie 通道未构建";

  if (args.flags.json) {
    console.log(JSON.stringify({ channels: rows, cookie: set.cookieBudget ? { used: set.cookieBudget.used(), limit: set.cookieBudget.limit, day: utcDay() } : null, order: set.order }, null, 2));
    return;
  }

  console.log(`${pad("channel", 15)}${pad("state", 18)}detail`);
  for (const r of rows) {
    const label = (offline && set.channels.has(r.name) ? "已配置（未探测）" : STATE_LABEL[r.result.state]) + (r.note ? "*" : "");
    console.log(`${pad(r.name, 15)}${pad(label, 18)}${r.result.detail}${r.note ? `   (* ${r.note})` : ""}`);
  }
  console.log(cookieLine);

  // Group operations that share an order so the table stays short.
  const groups = new Map<string, string[]>();
  for (const op of READ_OPS) {
    const key = set.order[op].join(" → ") || "(none)";
    groups.set(key, [...(groups.get(key) ?? []), op]);
  }
  console.log("\norder:");
  for (const [chain, ops] of groups) {
    const live = chain
      .split(" → ")
      .map((c) => (set.channels.has(c as ChannelName) ? c : `(${c})`))
      .join(" → ");
    console.log(`  ${live}\n      ${ops.join(", ")}`);
  }
  console.log("  (括号 = 该通道当前不可用，会被跳过)");
}

/**
 * `cache stats` / `cache gc` — the visible half of the store.
 *
 * The savings figure is the only reason this layer exists, so it is reported
 * from the append-only fetch_log rather than recomputed: money spent and money
 * avoided are both rows, and `gc` never touches them.
 */
function cacheCommand(args: Args): void {
  const sub = args.positional[0] ?? "stats";
  const path = (args.flags.db as string | undefined) ?? undefined;

  if (sub === "path") return console.log(path ?? defaultCachePath());

  const store = CacheStore.open(path);

  if (sub === "gc") {
    const olderThan = num(args.flags["older-than"], 7 * 86400)!;
    if (!Number.isFinite(olderThan)) throw new Error("--older-than expects a number of seconds");
    const gone = store.gc(olderThan);
    console.log(
      `gc: dropped ${gone.tweets} tweets, ${gone.users} users older than ${olderThan}s from ${store.path}\n` +
        `    fetch_log kept (it is the spend ledger — pruning it would zero the savings figure)`
    );
    return;
  }

  if (sub !== "stats") throw new Error(`unknown cache subcommand: ${sub} (expected stats|gc|path)`);

  const s = store.stats();
  const seen = s.api_records + s.cache_records;
  const hitRate = seen > 0 ? ((s.cache_records / seen) * 100).toFixed(1) + "%" : "n/a";
  const when = (t: number | null) => (t === null ? "-" : new Date(t * 1000).toISOString().slice(0, 16) + "Z");

  if (args.flags.json) {
    return console.log(
      JSON.stringify(
        {
          ...s,
          api_spend_usd: creditsToUsd(s.api_credits),
          saved_usd: creditsToUsd(s.saved_credits),
          hit_rate: hitRate,
          sync: store.listSyncState(),
        },
        null,
        2
      )
    );
  }

  console.log(`store   ${s.path}   ${(s.size_bytes / 1024).toFixed(0)} KB`);
  console.log(`records tweets=${s.tweets}  users=${s.users}   fetched ${when(s.oldest_fetch)} … ${when(s.newest_fetch)}`);
  console.log(`api     calls=${s.api_calls}  records=${s.api_records}  spend≈${moneyExact(creditsToUsd(s.api_credits))}`);
  console.log(
    `cache   hits=${s.cache_hits}  records=${s.cache_records}  saved≈${moneyExact(creditsToUsd(s.saved_credits))}  hit-rate=${hitRate}`
  );
  for (const st of store.listSyncState()) {
    console.log(
      `sync    ${pad(st.key, 28)} runs=${st.runs}  newest=${st.newest_id ?? "-"} @ ${when(st.newest_at)}`
    );
  }
  if (s.by_op.length > 0) {
    console.log(`by op:`);
    for (const r of s.by_op) {
      console.log(
        `  ${pad(r.op, 24)} ${pad(r.kind, 10)} calls=${String(r.calls).padStart(4)}  rec=${String(r.records).padStart(5)}  ${moneyExact(creditsToUsd(r.credits))}`
      );
    }
  }
}

main().catch((e) => {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
});
