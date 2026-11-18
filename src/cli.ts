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
 * Second reason: money. Every command prints an estimated cost, because both
 * providers bill per returned record and it is otherwise invisible until the
 * dashboard updates.
 */

import { loadConfig } from "./config.js";
import { ReaderClient } from "./clients/reader.js";
import { TwitterApiIoReader } from "./clients/reader-twitterapi.js";
import { CountsClient } from "./clients/counts.js";
import { CacheStore, defaultCachePath } from "./cache/store.js";
import { CachedReader, DEFAULT_FRESH_TWEETS, DEFAULT_FRESH_USERS, recordFeed } from "./cache/cached-reader.js";
import { CookieClient } from "./clients/cookie.js";
import { syncMentions, syncTimeline, type SyncReport } from "./cache/incremental.js";
import { CREDITS, CREDITS_PER_USD, creditsToUsd } from "./cache/cost.js";
import type { CacheInfo, ReadPort } from "./cache/read-port.js";
import { readFileSync, writeFileSync } from "fs";

const CONFIG_PATH = process.env.TWITTER_MCP_CONFIG ?? `${process.env.HOME}/.twitter-mcp/config.json`;

// twitterapi.io: 1 USD = 100,000 credits. Prices live in cache/cost.ts as
// integer credits (the only form that sums without drift); these are the
// display-side conversions for commands the cache does not account for itself.
const CR = 1 / CREDITS_PER_USD;
const COST = {
  tweet: creditsToUsd(CREDITS.tweet), // $0.00015
  profile: creditsToUsd(CREDITS.profile), // $0.00018
  followerItem: creditsToUsd(CREDITS.followerItem), // 1-3 credits, tiered by page size
  article: creditsToUsd(CREDITS.article),
  relationship: creditsToUsd(CREDITS.relationship),
};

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

const HELP = `xdata — X data CLI (twitterapi.io primary, official X API v2 fallback + counts)

READ (cheap channel, ~$0.00015/post)
  search <query>            --top --min-likes N --min-followers N -n N
  tweets <id,id,...>
  timeline <handle>         -n N
  timeline-id <userId>
  mentions <handle>
  replies <tweetId>         quotes <tweetId>   thread <tweetId>   retweeters <tweetId>
  user <handle>             about <handle>     usersearch <query>
  batch-users <id,id,...>   (bulk profiles, cheaper per user)
  followers <handle>        followings <handle>   -n N
  follower-ids <handle>     -n N   (IDs only — cheapest graph pull)
  verified-followers <handle|userId>
  follows <source> <target> (100 credits)
  article <tweetId>         (100 credits)
  trends [woeid]

ACCOUNT (logged-in cookie session from config.json — free, read-only)
  bookmarks                 -n N (1..100, default 20)   --cursor C (next_cursor from a previous run)
                            next_cursor is printed to stderr and saved in --out / --json output

MONITOR (real-time stream — needs an active monitoring subscription)
  monitor list                          current monitored accounts
  monitor add <handle,...>              add accounts (idempotent: skips ones already there)
  monitor add --from-file F [--levels L0,L1]   pull handles out of a markdown list file
  monitor remove <handle,...>
  monitor sync --from-file F [--levels ...]    add what's missing, report what's extra

AGGREGATE (official, billed PER REQUEST, does not touch the 3M post-read cap)
  counts <query>            --hour --day --minute --all --from ISO --to ISO
  usage                     both providers' balance + spend

LOCAL STORE (on by default — repeat reads of the same record are free)
  sync timeline <handle>    pull only posts newer than last run (server-side window)
  sync mentions <handle>    pull new mentions (cursor-paged, stops at known records)
  --pages N                 page cap per sync run = spend cap (default 5, 20/page)
  cache stats               what is stored, what it cost, what it saved
  cache gc --older-than N   drop records older than N seconds (spend ledger kept)
  --no-cache                bypass the store entirely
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
  const live = new ReaderClient(cfg);
  const direct = cfg.reader?.api_key ? new TwitterApiIoReader(cfg.reader) : null;
  const counts = cfg.official?.bearer ? new CountsClient(cfg.official) : null;

  // The store wraps the client rather than living inside it, so `--no-cache`
  // is a genuine bypass: the same code path, one fewer layer.
  const bypass = Boolean(args.flags["no-cache"]);
  const store = bypass ? null : CacheStore.open(args.flags.db as string | undefined);
  // Close on the way out so SQLite checkpoints the WAL: otherwise the store
  // file on its own is not a complete database, and anyone who copies or backs
  // it up gets one that reads as empty.
  if (store) process.on("exit", () => store.close());
  const freshOverride = args.flags["fresh-within"] !== undefined ? Number(args.flags["fresh-within"]) : undefined;
  if (freshOverride !== undefined && !Number.isFinite(freshOverride)) {
    throw new Error("--fresh-within expects a number of seconds");
  }
  const reader: ReadPort = store
    ? new CachedReader(live, store, {
        refresh: Boolean(args.flags.refresh),
        freshWithinTweets: freshOverride,
        freshWithinUsers: freshOverride,
        // A hit avoids the cost of the channel that would serve the retry —
        // without a primary key that retry is the 33x-dearer official one.
        refetchChannel: cfg.reader?.api_key ? "twitterapi.io" : "x-api-v2",
      })
    : live;

  const p = args.positional;
  const n = num(args.flags.n ?? args.flags.limit, 20)!;

  const needDirect = () => {
    if (!direct) throw new Error("this command needs reader.api_key (twitterapi.io) in config.json");
    return direct;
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
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source + (r.fallback ? " ⚠️FALLBACK" : ""), tweetRow);
    }
    case "tweets": {
      const r: any = await reader.getTweets(arg(0, "tweet ids").split(","));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "timeline": {
      const r: any = await reader.getUserTimeline(arg(0, "handle"), n);
      return emit(r.tweets, r, args, 20 * COST.tweet, r.source, tweetRow);
    }
    case "timeline-id": {
      const r: any = await needDirect().getTweetTimelineByUserId(arg(0, "userId"));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "mentions": {
      const r: any = await reader.getUserMentions(arg(0, "handle"));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "replies": {
      const r: any = await reader.getTweetReplies(arg(0, "tweetId"));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "quotes": {
      const r: any = await reader.getTweetQuotes(arg(0, "tweetId"));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "thread": {
      const r: any = await reader.getTweetThread(arg(0, "tweetId"));
      return emit(r.tweets, r, args, r.tweets.length * COST.tweet, r.source, tweetRow);
    }
    case "retweeters": {
      const r: any = await needDirect().getRetweeters(arg(0, "tweetId"));
      const users = r.users ?? [];
      return emit(users, r, args, users.length * COST.profile, "twitterapi.io:tweet/retweeters", userRow);
    }
    case "user": {
      const r: any = await reader.getUserInfo(arg(0, "handle"));
      return emit([r.author], r, args, COST.profile, r.source, userRow);
    }
    case "about": {
      const r: any = await needDirect().getUserAbout(arg(0, "handle"));
      return emit([r.data ?? r], r, args, COST.profile, "twitterapi.io:user_about", (x) => JSON.stringify(x));
    }
    case "batch-users": {
      const ids = arg(0, "user ids").split(",");
      const r: any = await needDirect().batchUserInfo(ids);
      const users = r.users ?? [];
      return emit(users, r, args, users.length * COST.profile, "twitterapi.io:user/batch_info_by_ids", userRow);
    }
    case "usersearch": {
      const r: any = await reader.searchUsers(p.join(" "));
      const users = r.users ?? [];
      return emit(users, r, args, users.length * COST.profile, "twitterapi.io:user/search", userRow);
    }
    case "followers":
    case "followings": {
      const h = arg(0, "handle");
      const r: any = args.cmd === "followers" ? await reader.getUserFollowers(h, n) : await reader.getUserFollowing(h, n);
      const users = r.followers ?? r.followings ?? r.users ?? r.data ?? [];
      return emit(users, r, args, users.length * COST.followerItem, `${args.cmd}${r.fallback ? " ⚠️FALLBACK" : ""}`, userRow);
    }
    case "follower-ids": {
      const r: any = await needDirect().getFollowerIds(arg(0, "handle"), { count: n });
      const ids = r.ids ?? [];
      return emit(ids, r, args, ids.length * 0.45 * CR, "twitterapi.io:user/followers_ids", (x) => String(x));
    }
    case "verified-followers": {
      const r: any = await needDirect().getVerifiedFollowers(arg(0, "handle or userId"));
      const users = r.followers ?? [];
      return emit(users, r, args, (users.length / 1000) * 0.3, "twitterapi.io:user/verifiedFollowers", userRow);
    }
    case "follows": {
      const r: any = await needDirect().checkFollowRelationship(arg(0, "source"), arg(1, "target"));
      return emit([r.data ?? r], r, args, COST.relationship, "twitterapi.io:check_follow_relationship", (x) => JSON.stringify(x));
    }
    case "article": {
      const r: any = await reader.getArticle(arg(0, "tweetId"));
      return emit([r], r, args, COST.article, "twitterapi.io:article", (x) => JSON.stringify(x).slice(0, 400));
    }
    case "bookmarks": {
      if (!cfg.cookie) throw new Error("bookmarks needs cookie.ct0 + cookie.auth_token in config.json");
      const cursor = typeof args.flags.cursor === "string" ? args.flags.cursor : undefined;
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("bookmarks: -n expects 1..100");
      const page = await new CookieClient(cfg.cookie).fetchBookmarks({ count: n, cursor });
      // Account state, not a keyed record: never served from the store, but
      // every tweet and author it carries is filed like any other read.
      const r = store ? recordFeed(store, "getBookmarks", { count: n, cursor }, page) : page;
      emit(page.tweets, r, args, 0, page.source, tweetRow);
      if (!args.flags.quiet && !args.flags.q) console.error(`next_cursor=${page.next_cursor ?? "-"}`);
      return;
    }
    case "trends": {
      const r: any = await reader.getTrends(p[0] ?? "1");
      const t = r.trends ?? r.data ?? [];
      return emit(t, r, args, 0, "trends", (x) => (typeof x === "string" ? x : (x.name ?? x.trend_name ?? JSON.stringify(x))));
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
      if (direct) {
        const a = await direct.getAccountInfo();
        const rc = a.recharge_credits ?? 0;
        const bc = a.total_bonus_credits ?? 0;
        lines.push(
          `twitterapi.io  recharge=${rc.toLocaleString()}cr (${money(rc * CR)})  bonus=${bc.toLocaleString()}cr (${money(bc * CR)}, 30d expiry)` +
            `  ≈${Math.floor((rc + bc) / 15).toLocaleString()} posts or ${Math.floor((rc + bc) / 18).toLocaleString()} profiles`
        );
      }
      if (counts) {
        const u = await counts.getUsage();
        lines.push(
          `x-api-v2       post_reads=${u.used.toLocaleString()}/${u.cap.toLocaleString()} (${u.pct_used}%)  spend≈${money(u.estimated_spend_usd)}  cap resets day ${u.cap_reset_day}` +
            `\n               (counts/trends requests are NOT counted here; user reads are billed but do not fill the cap)`
        );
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
