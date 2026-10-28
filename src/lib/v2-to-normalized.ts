/**
 * Map X API v2 responses into the NormalizedTweet shape that the reader tools
 * (and the cookie client, via normalize-tweet.ts) already emit.
 *
 * Why this file exists: the reader used to hit twitterapi.io, whose response
 * shape (`{ tweets: [{ likeCount, author: { followers } }] }`) is what every
 * downstream tool and skill already expects. The official v2 API returns
 * `{ data, includes, meta }` with snake_case metric names, so the mapping lives
 * here — one boundary, not scattered across the tools.
 */

import type { NormalizedAuthor, NormalizedTweet } from "./normalize-tweet.js";

export interface V2PublicMetrics {
  retweet_count?: number;
  reply_count?: number;
  like_count?: number;
  quote_count?: number;
  bookmark_count?: number;
  impression_count?: number;
}

export interface V2User {
  id: string;
  username: string;
  name: string;
  description?: string;
  location?: string;
  profile_image_url?: string;
  verified?: boolean;
  verified_type?: string;
  public_metrics?: {
    followers_count?: number;
    following_count?: number;
    tweet_count?: number;
    listed_count?: number;
  };
}

export interface V2Tweet {
  id: string;
  text: string;
  created_at?: string;
  lang?: string;
  author_id?: string;
  conversation_id?: string;
  in_reply_to_user_id?: string;
  public_metrics?: V2PublicMetrics;
  referenced_tweets?: Array<{ type: "retweeted" | "quoted" | "replied_to"; id: string }>;
}

export interface V2Envelope {
  data?: V2Tweet | V2Tweet[];
  includes?: { users?: V2User[]; tweets?: V2Tweet[] };
  meta?: { next_token?: string; result_count?: number; newest_id?: string; oldest_id?: string };
  errors?: unknown[];
}

/** Reader responses keep the twitterapi.io envelope so tools stay unchanged. */
export interface NormalizedFeed {
  tweets: NormalizedTweet[];
  /** Pagination cursor — pass back as `cursor` on the next call. */
  next_cursor: string | null;
  result_count: number;
  /** Provenance so a caller can never mistake a degraded read for a full one. */
  source: string;
  /** Set only when a field cannot be served by this endpoint (never silently empty). */
  unavailable_fields?: string[];
  /**
   * Every record this call actually returned **and was billed for**, present only
   * when local filtering dropped some of them.
   *
   * Both providers charge per returned record, so a `max_results: 3` against a
   * 20-record page has already cost 20 records by the time the slice happens.
   * Discarding the other 17 throws away data that is already paid for — they are
   * carried here so the cache can absorb the full page while the caller still
   * gets the narrowed list in `tweets`. Consumers other than the cache should
   * ignore this field.
   */
  billed_tweets?: NormalizedTweet[];
}

const EMPTY_AUTHOR: NormalizedAuthor = {
  type: "user",
  id: "",
  userName: "",
  name: "",
  url: "",
  isVerified: false,
  isBlueVerified: false,
  followers: 0,
  following: 0,
  description: "",
  location: "",
  profilePicture: "",
};

export function normalizeV2User(u: V2User): NormalizedAuthor {
  return {
    type: "user",
    id: u.id,
    userName: u.username,
    name: u.name,
    url: u.username ? `https://x.com/${u.username}` : "",
    isVerified: u.verified ?? false,
    isBlueVerified: u.verified_type === "blue",
    followers: u.public_metrics?.followers_count ?? 0,
    following: u.public_metrics?.following_count ?? 0,
    description: u.description ?? "",
    location: u.location ?? "",
    profilePicture: u.profile_image_url ?? "",
  };
}

export function normalizeV2Tweet(t: V2Tweet, users: Map<string, NormalizedAuthor>): NormalizedTweet {
  const m = t.public_metrics ?? {};
  const repliedTo = t.referenced_tweets?.find((r) => r.type === "replied_to");
  const author = (t.author_id && users.get(t.author_id)) || EMPTY_AUTHOR;

  return {
    type: "tweet",
    id: t.id,
    url: author.userName
      ? `https://x.com/${author.userName}/status/${t.id}`
      : `https://x.com/i/web/status/${t.id}`,
    text: t.text,
    // v2 dropped the `source` field in 2023 — no substitute exists.
    source: "",
    createdAt: t.created_at ?? "",
    lang: t.lang ?? "",
    retweetCount: m.retweet_count ?? 0,
    replyCount: m.reply_count ?? 0,
    likeCount: m.like_count ?? 0,
    quoteCount: m.quote_count ?? 0,
    viewCount: m.impression_count ?? 0,
    bookmarkCount: m.bookmark_count ?? 0,
    isReply: repliedTo !== undefined,
    inReplyToId: repliedTo?.id ?? null,
    inReplyToUserId: t.in_reply_to_user_id ?? null,
    // v2 does not return the replied-to screen name; only the numeric user id.
    inReplyToUsername: null,
    conversationId: t.conversation_id ?? t.id,
    author,
  };
}

export function buildUserMap(env: V2Envelope): Map<string, NormalizedAuthor> {
  const map = new Map<string, NormalizedAuthor>();
  for (const u of env.includes?.users ?? []) map.set(u.id, normalizeV2User(u));
  return map;
}

export function normalizeV2Feed(env: V2Envelope, source: string): NormalizedFeed {
  const users = buildUserMap(env);
  const raw = Array.isArray(env.data) ? env.data : env.data ? [env.data] : [];
  const tweets = raw.map((t) => normalizeV2Tweet(t, users));
  return {
    tweets,
    next_cursor: env.meta?.next_token ?? null,
    result_count: env.meta?.result_count ?? tweets.length,
    source,
  };
}
