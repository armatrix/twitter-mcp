/**
 * Composition root for read channels: which channels exist (have credentials),
 * and in what order each read operation tries them.
 *
 * Everything that touches the environment — config file, env vars, the `cred`
 * binary — is resolved here and nowhere else, so the readers and the router
 * stay pure and testable with injected fakes.
 */

import { existsSync } from "node:fs";
import type { Config } from "../config.js";
import type { ReadOp } from "../cache/read-port.js";
import { CHANNEL_NAMES, isChannelName, type ChannelName, type ReadChannel } from "./channel.js";
import { SocialDataReader } from "./reader-socialdata.js";
import { OfficialReader } from "./reader-official.js";
import { TwitterApiIoReader } from "./reader-twitterapi.js";
import { CookieClient } from "./cookie.js";
import { CookieBudget, CookieReader, DEFAULT_COOKIE_DAILY_LIMIT, type CookieBudgetStore } from "./reader-cookie.js";

/** Every routable operation, in help-text order. */
export const READ_OPS: readonly ReadOp[] = [
  "searchTweets",
  "searchTweetsFullArchive",
  "getTweets",
  "getUserInfo",
  "getUserTimeline",
  "getTweetTimelineByUserId",
  "getUserMentions",
  "getTweetReplies",
  "getTweetQuotes",
  "getTweetThread",
  "getRetweeters",
  "getUserFollowers",
  "getUserFollowing",
  "getFollowerIds",
  "getVerifiedFollowers",
  "batchUserInfo",
  "getUserAbout",
  "checkFollowRelationship",
  "getArticle",
  "getArticleMarkdown",
  "searchUsers",
  "getTrends",
] as const;

/** Bulk reads: paid channel first, official as the expensive fallback. `default` in config/env sets this group. */
const BULK: ChannelName[] = ["socialdata", "x-api-v2"];

/**
 * Built-in order per operation. Departures from BULK, and why:
 * - article: v2 has no article endpoint; the cookie session reads it the way
 *   x.com does (verified 26-12-20 with fetch-articles.ts).
 * - usersearch: neither SocialData nor v2 has user search; cookie only.
 * - trends: SocialData has none. Official location trends ($0.010/request) come
 *   first because they honour the woeid; the cookie guide is account-local.
 * Ops a channel does not implement are skipped at run time without a request,
 * so BULK is also correct for ops only SocialData has (follow check, about).
 */
export const DEFAULT_ORDER: Record<ReadOp, ChannelName[]> = Object.fromEntries(
  READ_OPS.map((op) => [op, BULK])
) as Record<ReadOp, ChannelName[]>;
DEFAULT_ORDER.getArticle = ["socialdata", "cookie"];
DEFAULT_ORDER.getArticleMarkdown = ["socialdata", "cookie"];
DEFAULT_ORDER.searchUsers = ["cookie"];
DEFAULT_ORDER.getTrends = ["x-api-v2", "cookie"];

/** `searchTweets` → `SEARCH_TWEETS`, the env-var suffix. */
export function envSuffix(op: string): string {
  return op.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

function parseList(raw: string, where: string): ChannelName[] {
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const n of names) {
    if (!isChannelName(n)) {
      throw new Error(`${where}: unknown channel "${n}" (valid: ${CHANNEL_NAMES.join(", ")})`);
    }
  }
  return names as ChannelName[];
}

/**
 * Precedence, most specific first: env per-op > config per-op > env default >
 * config default > built-in. `default` only rewrites ops whose built-in order
 * is the bulk group — setting it must not silently strip the cookie channel
 * from usersearch or the official one from trends.
 */
export function resolveOrder(cfg: Pick<Config, "channels">, env: Record<string, string | undefined>): Record<ReadOp, ChannelName[]> {
  const cfgOrder = cfg.channels?.order ?? {};
  for (const key of Object.keys(cfgOrder)) {
    if (key !== "default" && !(READ_OPS as readonly string[]).includes(key)) {
      throw new Error(`config channels.order: unknown operation "${key}" (valid: default, ${READ_OPS.join(", ")})`);
    }
  }
  const envDefault = env.XDATA_CHANNELS ? parseList(env.XDATA_CHANNELS, "XDATA_CHANNELS") : null;
  const cfgDefault = cfgOrder.default ? parseList(cfgOrder.default.join(","), "config channels.order.default") : null;

  const out = {} as Record<ReadOp, ChannelName[]>;
  for (const op of READ_OPS) {
    const envOp = env[`XDATA_CHANNELS_${envSuffix(op)}`];
    const cfgOp = cfgOrder[op];
    const isBulk = DEFAULT_ORDER[op] === BULK;
    out[op] = envOp
      ? parseList(envOp, `XDATA_CHANNELS_${envSuffix(op)}`)
      : cfgOp
        ? parseList(cfgOp.join(","), `config channels.order.${op}`)
        : isBulk && envDefault
          ? envDefault
          : isBulk && cfgDefault
            ? cfgDefault
            : [...DEFAULT_ORDER[op]];
  }
  return out;
}

export function resolveCookieLimit(cfg: Pick<Config, "channels">, env: Record<string, string | undefined>): number {
  const raw = env.XDATA_COOKIE_DAILY_LIMIT ?? cfg.channels?.cookie_daily_limit;
  if (raw === undefined || raw === "") return DEFAULT_COOKIE_DAILY_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`cookie daily limit must be a non-negative integer, got "${raw}"`);
  return n;
}

/** `cred get socialdata SOCIALDATA_API_KEY`, or null. Never prints the value; stderr is discarded. */
export function credLookup(service: string, key: string): string | null {
  const bin = Bun.which("cred") ?? (existsSync("/Users/aaron/.local/bin/cred") ? "/Users/aaron/.local/bin/cred" : null);
  if (!bin) return null;
  const r = Bun.spawnSync([bin, "get", service, key], { stdout: "pipe", stderr: "ignore" });
  if (r.exitCode !== 0) return null;
  const v = r.stdout.toString().trim();
  return v || null;
}

export function resolveSocialDataKey(
  cfg: Pick<Config, "socialdata">,
  env: Record<string, string | undefined>,
  cred: (service: string, key: string) => string | null
): { key: string; from: string } | null {
  if (cfg.socialdata?.api_key) return { key: cfg.socialdata.api_key, from: "config socialdata.api_key" };
  if (env.SOCIALDATA_API_KEY) return { key: env.SOCIALDATA_API_KEY, from: "env SOCIALDATA_API_KEY" };
  const v = cred("socialdata", "SOCIALDATA_API_KEY");
  return v ? { key: v, from: "cred socialdata" } : null;
}

export interface ChannelSet {
  channels: Map<ChannelName, ReadChannel>;
  /** Channels that could not be built, with the reason shown to the user. */
  missing: Map<ChannelName, string>;
  order: Record<ReadOp, ChannelName[]>;
  cookieClient: CookieClient | null;
  cookieBudget: CookieBudget | null;
}

export interface ChannelDeps {
  env?: Record<string, string | undefined>;
  cred?: (service: string, key: string) => string | null;
  /** Persists the cookie budget. Without it the cookie channel is not built. */
  budgetStore?: CookieBudgetStore | null;
  /** Free handle→id lookups for SocialData (the local store). */
  lookupUserId?: (handle: string) => string | null;
  fetch?: typeof fetch;
}

/**
 * Build every channel that has credentials. Construction sends no request: the
 * cookie client is created with `verify: false`, and SocialData's key lookup is
 * local. twitterapi.io is only built if it appears in some order.
 */
export function buildChannels(cfg: Config, deps: ChannelDeps = {}): ChannelSet {
  const env = deps.env ?? process.env;
  const order = resolveOrder(cfg, env);
  const used = new Set(Object.values(order).flat());
  const channels = new Map<ChannelName, ReadChannel>();
  const missing = new Map<ChannelName, string>();

  const sd = resolveSocialDataKey(cfg, env, deps.cred ?? credLookup);
  if (sd) channels.set("socialdata", new SocialDataReader({ apiKey: sd.key, lookupUserId: deps.lookupUserId, fetch: deps.fetch }));
  else missing.set("socialdata", "无 key（config socialdata.api_key / env SOCIALDATA_API_KEY / cred get socialdata SOCIALDATA_API_KEY）");

  const w = cfg.writer;
  if (w?.api_key && w.api_secret_key && w.access_token && w.access_token_secret) {
    channels.set("x-api-v2", new OfficialReader(w, { bearer: cfg.official?.bearer, fetch: deps.fetch }));
  } else {
    missing.set("x-api-v2", "无 key（config writer.* OAuth 1.0a 凭证）");
  }

  let cookieClient: CookieClient | null = null;
  let cookieBudget: CookieBudget | null = null;
  if (!cfg.cookie?.ct0 || !cfg.cookie.auth_token) {
    missing.set("cookie", "未登录（config cookie.ct0 / cookie.auth_token 缺失）");
  } else if (!deps.budgetStore) {
    missing.set("cookie", "无预算存储（cookie 通道必须有本地库记录每日用量）");
  } else {
    cookieClient = new CookieClient(cfg.cookie, { verify: false, fetch: deps.fetch });
    cookieBudget = new CookieBudget(deps.budgetStore, resolveCookieLimit(cfg, env));
    channels.set("cookie", new CookieReader(cookieClient, cookieBudget));
  }

  if (cfg.reader?.api_key) {
    const t = new TwitterApiIoReader(cfg.reader);
    if (used.has("twitterapi.io")) channels.set("twitterapi.io", t);
    else missing.set("twitterapi.io", "未启用（26-12-19 停服；要启用就把 twitterapi.io 写进 channels.order）");
  } else {
    missing.set("twitterapi.io", "无 key（26-12-19 停服）");
  }

  return { channels, missing, order, cookieClient, cookieBudget };
}
