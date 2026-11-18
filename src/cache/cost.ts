/**
 * Prices, counted in twitterapi.io credits — always whole numbers.
 *
 * Why credits and not USD: 1 USD = 100,000 credits, so one credit is $0.00001
 * and *every* price on both channels is an integer multiple of it (a tweet is
 * 15, an official post read is 500). The savings counter is a running sum over
 * thousands of records; accumulating $0.00015 in floating point drifts, whereas
 * summing 15s cannot. USD only appears at the moment of display.
 */
export const CREDITS_PER_USD = 100_000;

/** Per returned record, not per request — both providers bill by record. */
export const CREDITS = {
  /** twitterapi.io: 15 credits/tweet = $0.00015 */
  tweet: 15,
  /** twitterapi.io: 18 credits/profile = $0.00018 */
  profile: 18,
  /** twitterapi.io: 1–3 credits, tiered by page size; 2 is the working average */
  followerItem: 2,
  /** twitterapi.io: 100 credits/article */
  article: 100,
  /** twitterapi.io: 100 credits/call */
  relationship: 100,
  /** official X API v2: $0.005/post = 500 credits (33x the primary channel) */
  officialTweet: 500,
  /** official X API v2: $0.010/user = 1000 credits */
  officialProfile: 1_000,
} as const;

export function creditsToUsd(credits: number): number {
  return credits / CREDITS_PER_USD;
}

export function formatUsd(n: number): string {
  return n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(2)}`;
}

/**
 * `cookie` = the logged-in web session (x.com GraphQL with the account's own
 * cookies). Nobody bills it per record; it is logged at zero so the store still
 * shows what was read through it.
 */
export type Channel = "twitterapi.io" | "x-api-v2" | "cookie" | "cache";

/**
 * Which channel actually served a response, read off the provenance string the
 * adapters stamp (`source`) plus the router's `fallback` marker.
 *
 * This matters for accounting, not curiosity: the same 20 tweets cost 300
 * credits on the primary channel and 10,000 on the fallback. Guessing "primary"
 * would under-report a fallback read by 33x, which is exactly the mistake the
 * dual-channel patch set out to make impossible.
 */
export function channelOf(raw: unknown): Channel {
  const r = raw as { source?: unknown; fallback?: unknown } | null;
  if (r && typeof r === "object" && r.fallback) return "x-api-v2";
  const src = r && typeof r.source === "string" ? r.source : "";
  if (src.includes("twitterapi.io")) return "twitterapi.io";
  if (src.startsWith("cookie:")) return "cookie";
  if (src.includes("x-api-v2") || src.includes("v2")) return "x-api-v2";
  // Unknown provenance is charged at the expensive rate on purpose: an
  // under-estimate is the failure mode that lets spend creep unnoticed.
  return "x-api-v2";
}

export function tweetCredits(channel: Channel, count: number): number {
  if (channel === "cache" || channel === "cookie") return 0;
  return count * (channel === "x-api-v2" ? CREDITS.officialTweet : CREDITS.tweet);
}

export function profileCredits(channel: Channel, count: number): number {
  if (channel === "cache" || channel === "cookie") return 0;
  return count * (channel === "x-api-v2" ? CREDITS.officialProfile : CREDITS.profile);
}
