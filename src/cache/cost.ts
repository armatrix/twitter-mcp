/**
 * Prices, counted in credits of $0.00001 — always whole numbers.
 *
 * Why credits and not USD: every price on every channel is an integer multiple
 * of $0.00001 (a SocialData tweet is 20, an official post read is 500). The
 * savings counter is a running sum over thousands of records; accumulating
 * $0.0002 in floating point drifts, whereas summing 20s cannot. USD only
 * appears at the moment of display.
 *
 * (The unit was originally twitterapi.io's own credit, 100,000 per USD; that
 * provider is gone since 26-12-19 but the unit is kept so the existing
 * fetch_log ledger stays summable.)
 */
export const CREDITS_PER_USD = 100_000;

/**
 * `cookie` = the logged-in web session (x.com GraphQL with the account's own
 * cookies). Nobody bills it per record; it is logged at zero so the store still
 * shows what was read through it.
 */
export type Channel = "socialdata" | "x-api-v2" | "cookie" | "twitterapi.io" | "cache";

/** What a call is billed for. Per returned record unless the name says request. */
export type PriceItem =
  | "tweet"
  | "profile"
  | "followerItem"
  | "articleRequest"
  | "relationshipRequest"
  | "aboutRequest"
  | "trendsRequest";

type PriceTable = Record<PriceItem, number>;

/**
 * Sources:
 * - socialdata: socialdata.tools/pricing.md (checked 26-12-20). $0.0002 per item
 *   for tweets, profiles and follower entries. Article: the pricing table says
 *   $0.0002/request while the endpoint docs say $0.002 — the dearer figure is
 *   used, because under-reporting spend is the failure that lets it creep.
 *   Extended bio $0.001/request, follow check $0.004/request.
 * - x-api-v2: docs.x.com pay-per-use. Post $0.005, user $0.010 (follower list
 *   entries are users), trends $0.010/request. No article or follow-check
 *   endpoint, priced at the user rate if ever reached.
 * - twitterapi.io: 15/18/2 credits, article and relationship 100 (retired).
 */
export const PRICES: Record<Exclude<Channel, "cache" | "cookie">, PriceTable> = {
  socialdata: {
    tweet: 20,
    profile: 20,
    followerItem: 20,
    articleRequest: 200,
    relationshipRequest: 400,
    aboutRequest: 100,
    trendsRequest: 0,
  },
  "x-api-v2": {
    tweet: 500,
    profile: 1_000,
    followerItem: 1_000,
    articleRequest: 1_000,
    relationshipRequest: 1_000,
    aboutRequest: 1_000,
    trendsRequest: 1_000,
  },
  "twitterapi.io": {
    tweet: 15,
    profile: 18,
    followerItem: 2,
    articleRequest: 100,
    relationshipRequest: 100,
    aboutRequest: 18,
    trendsRequest: 0,
  },
};

/** Legacy names kept for callers that only ever meant "the twitterapi.io price". */
export const CREDITS = {
  tweet: PRICES["twitterapi.io"].tweet,
  profile: PRICES["twitterapi.io"].profile,
  followerItem: PRICES["twitterapi.io"].followerItem,
  article: PRICES["twitterapi.io"].articleRequest,
  relationship: PRICES["twitterapi.io"].relationshipRequest,
  officialTweet: PRICES["x-api-v2"].tweet,
  officialProfile: PRICES["x-api-v2"].profile,
} as const;

export function creditsToUsd(credits: number): number {
  return credits / CREDITS_PER_USD;
}

export function formatUsd(n: number): string {
  return n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(2)}`;
}

const KNOWN: readonly Channel[] = ["socialdata", "x-api-v2", "cookie", "twitterapi.io", "cache"];

/**
 * Which channel actually served a response. The router stamps `channel` on
 * every object it returns; older payloads only carry a `source` string, which
 * is read as a fallback.
 *
 * This matters for accounting, not curiosity: the same 20 tweets cost 400
 * credits on SocialData and 10,000 on the official fallback. Guessing the cheap
 * channel would under-report a fallback read by 25x.
 */
export function channelOf(raw: unknown): Channel {
  const r = raw as { source?: unknown; channel?: unknown; fallback?: unknown } | null;
  if (r && typeof r === "object" && typeof r.channel === "string" && (KNOWN as readonly string[]).includes(r.channel)) {
    return r.channel as Channel;
  }
  // Pre-router payloads: a `fallback` marker without a stamped channel always
  // meant the official API served it.
  if (r && typeof r === "object" && r.fallback) return "x-api-v2";
  const src = r && typeof r.source === "string" ? r.source : "";
  if (src.startsWith("socialdata:")) return "socialdata";
  if (src.includes("twitterapi.io")) return "twitterapi.io";
  if (src.startsWith("cookie:")) return "cookie";
  if (src.startsWith("cache")) return "cache";
  // Unknown provenance is charged at the expensive rate on purpose: an
  // under-estimate is the failure mode that lets spend creep unnoticed.
  return "x-api-v2";
}

/** Credits for `count` units of `item` on `channel`. Cache and cookie are free. */
export function priceOf(channel: Channel, item: PriceItem, count = 1): number {
  if (channel === "cache" || channel === "cookie") return 0;
  return count * PRICES[channel][item];
}

export function tweetCredits(channel: Channel, count: number): number {
  return priceOf(channel, "tweet", count);
}

export function profileCredits(channel: Channel, count: number): number {
  return priceOf(channel, "profile", count);
}

export function followerCredits(channel: Channel, count: number): number {
  return priceOf(channel, "followerItem", count);
}
