/**
 * Normalize raw Twitter GraphQL tweet (as returned by agent-twitter-client's
 * fetchHomeTimeline / fetchFollowingTimeline) into the twitterapi.io shape
 * already used by ReaderClient downstream tools.
 *
 * This keeps the agent's mental model consistent: a tweet from get_for_you_feed
 * has the same fields as a tweet from search_tweets / get_user_timeline.
 */

export interface NormalizedAuthor {
  type: "user";
  id: string;
  userName: string;
  name: string;
  url: string;
  isVerified: boolean;
  isBlueVerified: boolean;
  followers: number;
  following: number;
  description: string;
  location: string;
  profilePicture: string;
}

export interface NormalizedTweet {
  type: "tweet";
  id: string;
  url: string;
  text: string;
  source: string;
  createdAt: string;
  lang: string;
  retweetCount: number;
  replyCount: number;
  likeCount: number;
  quoteCount: number;
  viewCount: number;
  bookmarkCount: number;
  isReply: boolean;
  inReplyToId: string | null;
  inReplyToUserId: string | null;
  inReplyToUsername: string | null;
  conversationId: string;
  author: NormalizedAuthor;
  // Pass-through for RT / quote — keep raw nested when present, normalized
  retweetedTweet?: NormalizedTweet;
  quotedTweet?: NormalizedTweet;
}

type AnyObj = Record<string, unknown>;

function asObj(v: unknown): AnyObj | null {
  return v && typeof v === "object" ? (v as AnyObj) : null;
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function asBool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/**
 * Strip the <a href="..." rel="...">Twitter Web App</a> wrapper Twitter sends
 * for the `source` field — keep just the human label.
 */
function cleanSource(raw: string): string {
  const m = raw.match(/>([^<]+)<\/a>/);
  return m ? m[1] : raw;
}

/**
 * Extract the User node from a raw GraphQL `user_results.result` object.
 */
export function normalizeAuthor(userResult: unknown): NormalizedAuthor {
  const u = asObj(userResult);
  const legacy = asObj(u?.legacy) ?? {};
  // Newer GraphQL user payloads moved screen_name / name / created_at out of
  // `legacy` into `core`; read both so old and new shapes normalize alike.
  const core = asObj(u?.core) ?? {};
  const screenName = asStr(legacy.screen_name) || asStr(core.screen_name);
  return {
    type: "user",
    id: asStr(u?.rest_id) || asStr(u?.id_str),
    userName: screenName,
    name: asStr(legacy.name) || asStr(core.name),
    url: screenName ? `https://x.com/${screenName}` : "",
    isVerified: asBool(legacy.verified) || asBool(asObj(u?.verification)?.verified),
    isBlueVerified: asBool(u?.is_blue_verified),
    followers: asNum(legacy.followers_count ?? asObj(u?.relationship_counts)?.followers),
    following: asNum(legacy.friends_count ?? asObj(u?.relationship_counts)?.following),
    description: asStr(legacy.description) || asStr(asObj(u?.profile_bio)?.description),
    location: asStr(legacy.location) || asStr(asObj(u?.location)?.location),
    profilePicture: asStr(legacy.profile_image_url_https) || asStr(asObj(u?.avatar)?.image_url),
  };
}

/**
 * Normalize a single raw Twitter GraphQL tweet node into NormalizedTweet.
 * Handles regular tweets, retweets (nested), and quote tweets (nested).
 */
export function normalizeTweet(raw: unknown): NormalizedTweet | null {
  const t = asObj(raw);
  if (!t) return null;

  // Some GraphQL wrappers nest the actual tweet under .result or .tweet_results.result
  const inner =
    asObj(asObj(t.tweet_results)?.result) ?? asObj(t.result) ?? t;
  // `TweetWithVisibilityResults` wraps the real tweet one level down.
  const tw = inner.__typename === "TweetWithVisibilityResults" ? (asObj(inner.tweet) ?? inner) : inner;

  const restId = asStr(tw.rest_id);
  if (!restId) return null;

  const legacy = asObj(tw.legacy) ?? {};
  const views = asObj(tw.views) ?? {};
  const core = asObj(tw.core) ?? {};
  const userResults = asObj(core.user_results) ?? {};
  const author = normalizeAuthor(userResults.result);

  const inReplyToId = asStr(legacy.in_reply_to_status_id_str) || null;
  const inReplyToUserId = asStr(legacy.in_reply_to_user_id_str) || null;
  const inReplyToUsername = asStr(legacy.in_reply_to_screen_name) || null;

  const normalized: NormalizedTweet = {
    type: "tweet",
    id: restId,
    url: author.userName
      ? `https://x.com/${author.userName}/status/${restId}`
      : `https://x.com/i/web/status/${restId}`,
    // Long posts: legacy.full_text is the truncated preview, the whole body is in note_tweet.
    text:
      asStr(asObj(asObj(asObj(tw.note_tweet)?.note_tweet_results)?.result)?.text) ||
      asStr(legacy.full_text),
    source: cleanSource(asStr(tw.source)),
    createdAt: asStr(legacy.created_at),
    lang: asStr(legacy.lang),
    retweetCount: asNum(legacy.retweet_count),
    replyCount: asNum(legacy.reply_count),
    likeCount: asNum(legacy.favorite_count),
    quoteCount: asNum(legacy.quote_count),
    viewCount: asNum(views.count),
    bookmarkCount: asNum(legacy.bookmark_count),
    isReply: inReplyToId !== null,
    inReplyToId,
    inReplyToUserId,
    inReplyToUsername,
    conversationId: asStr(legacy.conversation_id_str) || restId,
    author,
  };

  // Retweet: nested original tweet
  const rt = asObj(legacy.retweeted_status_result);
  if (rt) {
    const nested = normalizeTweet(rt);
    if (nested) normalized.retweetedTweet = nested;
  }

  // Quote tweet: nested quoted tweet
  const qt = asObj(tw.quoted_status_result);
  if (qt) {
    const nested = normalizeTweet(qt);
    if (nested) normalized.quotedTweet = nested;
  }

  return normalized;
}

/**
 * Normalize a list of raw tweets; drops items that fail to parse.
 */
export function normalizeTweetList(raw: unknown[]): NormalizedTweet[] {
  return raw
    .map((t) => normalizeTweet(t))
    .filter((t): t is NormalizedTweet => t !== null);
}
