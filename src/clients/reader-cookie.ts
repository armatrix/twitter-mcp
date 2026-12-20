import type { CookieClient, RequestGuard } from "./cookie.js";
import { normalizeAuthor, normalizeTweet, type NormalizedAuthor } from "../lib/normalize-tweet.js";
import { ChannelError, classifyDefault, probeFailure, type FailureKind, type ProbeResult, type ReadChannel } from "./channel.js";

/**
 * Default cap on cookie-carrying requests per UTC day. The session is Aaron's
 * main account, which also posts; cookie-scraping accounts were being banned in
 * waves from 26-11-21 (twscrape #384). 100 covers the intended load — a few
 * bookmark pages, the odd article, user search, trends — with room to spare.
 */
export const DEFAULT_COOKIE_DAILY_LIMIT = 100;

/** Where the per-day count lives. `CacheStore` implements this. */
export interface CookieBudgetStore {
  cookieBudgetUsed(day: string): number;
  consumeCookieBudget(day: string, limit: number): { ok: boolean; used: number };
}

export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The daily budget as a request guard. Over the limit it throws a `quota`
 * ChannelError, so the router moves on to the next channel and a direct caller
 * (bookmarks) gets a message that says what happened and how to change it.
 */
export class CookieBudget {
  constructor(
    private store: CookieBudgetStore,
    readonly limit: number,
    private clock: () => Date = () => new Date()
  ) {}

  used(): number {
    return this.store.cookieBudgetUsed(utcDay(this.clock()));
  }

  readonly guard: RequestGuard = (what: string) => {
    const day = utcDay(this.clock());
    const r = this.store.consumeCookieBudget(day, this.limit);
    if (!r.ok) {
      throw new ChannelError(
        "cookie",
        "quota",
        `cookie 通道今日请求已达上限 ${r.used}/${this.limit}（UTC ${day}，UTC 0 点重置），已拒绝发出「${what}」。` +
          `这个上限保护主号不因批量读取被封；确需调整：环境变量 XDATA_COOKIE_DAILY_LIMIT 或 config.json 的 channels.cookie_daily_limit。`
      );
    }
  };
}

type AnyObj = Record<string, unknown>;
const asObj = (v: unknown): AnyObj | null => (v && typeof v === "object" ? (v as AnyObj) : null);

/** Unwrap `TweetWithVisibilityResults` and friends down to the Tweet node. */
function tweetNode(result: unknown): AnyObj | null {
  const r = asObj(result);
  if (!r) return null;
  return r.__typename === "TweetWithVisibilityResults" ? asObj(r.tweet) : r;
}

/** Depth-first walk collecting every `user_results.result` that is a User. */
function collectUsers(node: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) {
    for (const x of node) collectUsers(x, out);
  } else if (node && typeof node === "object") {
    const o = node as AnyObj;
    const ur = asObj(asObj(o.user_results)?.result);
    if (ur && (ur.__typename === "User" || ur.rest_id)) out.push(ur);
    else for (const v of Object.values(o)) collectUsers(v, out);
  }
  return out;
}

function bottomCursor(node: unknown): string | null {
  let found: string | null = null;
  const walk = (n: unknown) => {
    if (found) return;
    if (Array.isArray(n)) return n.forEach(walk);
    const o = asObj(n);
    if (!o) return;
    if (o.cursorType === "Bottom" && typeof o.value === "string") {
      found = o.value;
      return;
    }
    Object.values(o).forEach(walk);
  };
  walk(node);
  return found;
}

/** Trend names out of a guide.json body, wherever this week's layout puts them. */
function collectTrendNames(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const x of node) collectTrendNames(x, out);
  } else if (node && typeof node === "object") {
    const o = node as AnyObj;
    const meta = asObj(o.trendMetadata);
    if (meta && typeof meta.trendName === "string") out.push(meta.trendName);
    else if (asObj(o.trend) && typeof asObj(o.trend)!.name === "string") out.push(asObj(o.trend)!.name as string);
    else for (const v of Object.values(o)) collectTrendNames(v, out);
  }
  return out;
}

/**
 * The logged-in web session as a read channel — deliberately narrow.
 *
 * It implements only what no paid channel can serve, or serves as a last-ditch
 * fallback: Article bodies, user search, trends. It has no search / timeline /
 * followers methods at all, so no channel order can route bulk reads onto the
 * main account: the router skips a channel that lacks the method. Bookmarks are
 * also cookie-only but are account state, not a routed read; the CLI calls the
 * client directly with the same budget guard installed.
 */
export class CookieReader implements ReadChannel {
  readonly name = "cookie" as const;

  constructor(
    private client: CookieClient,
    readonly budget: CookieBudget
  ) {
    client.setGuard(budget.guard);
  }

  classify(err: unknown): FailureKind | null {
    return classifyDefault(err);
  }

  /** One x.com/home fetch — unless the budget is already spent, then none. */
  async probe(): Promise<ProbeResult> {
    if (this.budget.used() >= this.budget.limit) {
      return { state: "quota", detail: `today ${this.budget.used()}/${this.budget.limit}` };
    }
    try {
      const me = await this.client.whoami();
      return { state: "ok", detail: me.handle ? `@${me.handle}` : `user_id ${me.id}` };
    } catch (err) {
      return probeFailure(this, err);
    }
  }

  /**
   * Article via `TweetResultByRestId`. When the id is an ordinary post (no
   * article attached) the post's own text is returned with `is_article: false`
   * — the same contract as SocialData's `markdown_source: "tweet_text"`.
   */
  async getArticle(tweetId: string): Promise<unknown> {
    const body = asObj(await this.client.fetchTweetResult(tweetId));
    const t = tweetNode(asObj(asObj(body?.data)?.tweetResult)?.result);
    if (!t) throw new Error(`cookie: tweet ${tweetId} not found`);
    const art = asObj(asObj(asObj(t.article)?.article_results)?.result);
    const tweet = normalizeTweet(t);
    const title = typeof art?.title === "string" ? art.title : null;
    const plain = typeof art?.plain_text === "string" ? art.plain_text : typeof art?.preview_text === "string" ? art.preview_text : "";
    const markdown = art ? `# ${title ?? ""}\n\n${plain}`.trim() + "\n" : (tweet?.text ?? "");
    return {
      id: tweetId,
      is_article: Boolean(art),
      markdown_source: art ? "article" : "tweet_text",
      title,
      article: art
        ? { id_str: art.rest_id ?? art.id, title, preview_text: art.preview_text ?? null }
        : null,
      markdown,
      tweet,
      source: "cookie:TweetResultByRestId",
    };
  }

  async getArticleMarkdown(tweetId: string): Promise<string> {
    return ((await this.getArticle(tweetId)) as { markdown: string }).markdown;
  }

  async searchUsers(query: string, cursor?: string): Promise<unknown> {
    const body = await this.client.searchPeople(query, cursor);
    const seen = new Set<string>();
    const users: NormalizedAuthor[] = [];
    for (const raw of collectUsers(body)) {
      const u = normalizeAuthor(raw);
      if (!u.id || seen.has(u.id)) continue;
      seen.add(u.id);
      users.push(u);
    }
    return { users, next_cursor: bottomCursor(body), source: "cookie:SearchTimeline(People)" };
  }

  /** Account-local trends; `woeid` cannot be honoured here and the response says so. */
  async getTrends(woeid: string): Promise<unknown> {
    const body = await this.client.fetchTrends();
    const names = [...new Set(collectTrendNames(body))];
    if (names.length === 0) {
      // An empty list would read as "nothing is trending"; it means the layout moved.
      throw new ChannelError("cookie", "down", "cookie guide.json: no trend entries recognised (layout changed?)");
    }
    return {
      trends: names.map((name) => ({ name })),
      requested_woeid: woeid,
      degraded: true,
      note: "cookie session trends: what X shows the logged-in account, not the requested woeid",
      source: "cookie:guide.json",
    };
  }
}
