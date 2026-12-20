import type { ReadOp, ReadPort, SearchFilters, TimeWindow } from "../cache/read-port.js";
import { STATE_LABEL, redact, type ChannelName, type FailureKind, type ReadChannel } from "./channel.js";

/**
 * The read port, routed over ordered channels.
 *
 * Each operation has a channel order (see `channels.ts`; default SocialData →
 * official X API v2). The router tries them in turn:
 *
 * - channel not built (no key / not logged in) or lacks the method → skipped,
 *   no request sent;
 * - channel throws and its `classify()` says channel failure (gone, auth,
 *   quota, throttle, down) → next channel;
 * - channel throws a request error (tweet does not exist, bad parameter) →
 *   rethrown at once: the next channel would answer the same, and the retry
 *   would only cost money.
 *
 * History: on 26-07-20 the single provider ran dry and "reads are dead" poisoned
 * weeks of work; on 26-12-19 twitterapi.io answered 410 and the old fallback
 * check (401/402/429/5xx only) did not recognise it, so every read errored
 * instead of degrading. One provider going dark must degrade cost, not
 * capability — so the router classifies failures by kind, and 410 is one.
 *
 * Every answer served by anything other than the first channel in its order is
 * **labelled** (`fallback`), and every object answer carries `channel`. A silent
 * switch would be worse than the outage: the caller would keep believing it is
 * paying $0.0002/post while actually paying $0.005.
 */

export interface Attempt {
  channel: ChannelName;
  /** Why this channel did not serve: a failure kind, or why it was skipped. */
  outcome: FailureKind | "unconfigured" | "unsupported";
  detail: string;
}

/** Thrown when no channel in the order could serve; carries every attempt. */
export class NoChannelError extends Error {
  readonly op: ReadOp;
  readonly attempts: Attempt[];
  constructor(op: ReadOp, attempts: Attempt[]) {
    const lines = attempts.map((a) => `  - ${a.channel}: ${OUTCOME_LABEL[a.outcome]} — ${a.detail}`);
    super(`${op}: 没有可用通道\n${lines.join("\n")}`);
    this.name = "NoChannelError";
    this.op = op;
    this.attempts = attempts;
  }
}

const OUTCOME_LABEL: Record<Attempt["outcome"], string> = {
  ...STATE_LABEL,
  unconfigured: "不可用",
  unsupported: "不支持此操作",
};

export interface RouterSetup {
  channels: Map<ChannelName, ReadChannel>;
  missing: Map<ChannelName, string>;
  order: Record<ReadOp, ChannelName[]>;
}

export class ReaderClient implements ReadPort {
  private channels: Map<ChannelName, ReadChannel>;
  private missing: Map<ChannelName, string>;
  readonly order: Record<ReadOp, ChannelName[]>;

  constructor(setup: RouterSetup) {
    this.channels = setup.channels;
    this.missing = setup.missing;
    this.order = setup.order;
  }

  /**
   * First channel in `op`'s order that is built and implements it — i.e. where
   * the next request would go. The cache values its hits at this price.
   */
  firstAvailable(op: ReadOp): ChannelName | null {
    for (const name of this.order[op]) {
      const ch = this.channels.get(name);
      if (ch && typeof ch[op] === "function") return name;
    }
    return null;
  }

  private async route<T>(op: ReadOp, call: (c: ReadChannel) => Promise<T>): Promise<T> {
    const attempts: Attempt[] = [];
    for (const name of this.order[op]) {
      const ch = this.channels.get(name);
      if (!ch) {
        attempts.push({ channel: name, outcome: "unconfigured", detail: this.missing.get(name) ?? "未构建" });
        continue;
      }
      if (typeof ch[op] !== "function") {
        attempts.push({ channel: name, outcome: "unsupported", detail: `${name} 没有 ${op}` });
        continue;
      }
      try {
        const value = await call(ch);
        return stamp(value, name, attempts);
      } catch (err) {
        const kind = ch.classify(err);
        if (kind === null) throw err;
        attempts.push({ channel: name, outcome: kind, detail: redact((err as Error).message ?? String(err)).slice(0, 240) });
      }
    }
    throw new NoChannelError(op, attempts);
  }

  searchTweets(query: string, queryType = "Latest", filters?: SearchFilters) {
    return this.route("searchTweets", (c) => c.searchTweets!(query, queryType, filters));
  }
  searchTweetsFullArchive(query: string, maxResults = 20) {
    return this.route("searchTweetsFullArchive", (c) => c.searchTweetsFullArchive!(query, maxResults));
  }
  getTweets(tweetIds: string[]) {
    return this.route("getTweets", (c) => c.getTweets!(tweetIds));
  }
  getUserInfo(userName: string) {
    return this.route("getUserInfo", (c) => c.getUserInfo!(userName));
  }
  getUserTimeline(userName: string, count: number) {
    return this.route("getUserTimeline", (c) => c.getUserTimeline!(userName, count));
  }
  getTweetTimelineByUserId(userId: string, opts?: { cursor?: string; includeReplies?: boolean }) {
    return this.route("getTweetTimelineByUserId", (c) => c.getTweetTimelineByUserId!(userId, opts));
  }
  getUserFollowers(userName: string, pageSize: number) {
    return this.route("getUserFollowers", (c) => c.getUserFollowers!(userName, pageSize));
  }
  getUserFollowing(userName: string, count: number) {
    return this.route("getUserFollowing", (c) => c.getUserFollowing!(userName, count));
  }
  getUserMentions(userName: string, cursor?: string, window?: TimeWindow) {
    return this.route("getUserMentions", (c) => c.getUserMentions!(userName, cursor, window));
  }
  getTweetReplies(tweetId: string, cursor?: string) {
    return this.route("getTweetReplies", (c) => c.getTweetReplies!(tweetId, cursor));
  }
  getTweetQuotes(tweetId: string, cursor?: string, window?: TimeWindow) {
    return this.route("getTweetQuotes", (c) => c.getTweetQuotes!(tweetId, cursor, window));
  }
  getTweetThread(tweetId: string, cursor?: string) {
    return this.route("getTweetThread", (c) => c.getTweetThread!(tweetId, cursor));
  }
  getTrends(woeid: string) {
    return this.route("getTrends", (c) => c.getTrends!(woeid));
  }
  searchUsers(query: string, cursor?: string) {
    return this.route("searchUsers", (c) => c.searchUsers!(query, cursor));
  }
  getArticle(tweetId: string) {
    return this.route("getArticle", (c) => c.getArticle!(tweetId));
  }
  getArticleMarkdown(tweetId: string) {
    return this.route("getArticleMarkdown", (c) => c.getArticleMarkdown!(tweetId));
  }
  getRetweeters(tweetId: string, cursor?: string) {
    return this.route("getRetweeters", (c) => c.getRetweeters!(tweetId, cursor));
  }
  getVerifiedFollowers(userIdOrName: string, cursor?: string) {
    return this.route("getVerifiedFollowers", (c) => c.getVerifiedFollowers!(userIdOrName, cursor));
  }
  batchUserInfo(userIds: string[]) {
    return this.route("batchUserInfo", (c) => c.batchUserInfo!(userIds));
  }
  getUserAbout(userName: string) {
    return this.route("getUserAbout", (c) => c.getUserAbout!(userName));
  }
  checkFollowRelationship(sourceUserName: string, targetUserName: string) {
    return this.route("checkFollowRelationship", (c) => c.checkFollowRelationship!(sourceUserName, targetUserName));
  }
  getFollowerIds(userName: string, opts?: { count?: number; cursor?: string }) {
    return this.route("getFollowerIds", (c) => c.getFollowerIds!(userName, opts));
  }
}

/**
 * Attach provenance without changing the payload's shape: `channel` always,
 * `fallback` when an earlier channel in the order was skipped or failed.
 */
function stamp<T>(value: T, channel: ChannelName, attempts: Attempt[]): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = { ...(value as object), channel };
  if (attempts.length > 0) {
    out.fallback = {
      from: attempts[0]!.channel,
      to: channel,
      // For a skipped channel the short reason ("无 key", "未登录") is the useful part.
      reason: attempts
        .map((a) => `${a.channel}: ${a.outcome === "unconfigured" ? a.detail.split("（")[0] : OUTCOME_LABEL[a.outcome]}`)
        .join("; "),
    };
  }
  return out as T;
}
