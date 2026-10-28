import type { OfficialAppConfig } from "../config.js";

const BASE_URL = "https://api.x.com/2";

/**
 * The handful of X API v2 endpoints that reject OAuth 1.0a user context and
 * require OAuth 2.0 App-Only (verified 26-09-10: they answer
 * 403 "Supported authentication types are [OAuth 2.0 Application-Only]").
 *
 * These are worth a separate client because **counts is billed per request,
 * not per record** ($0.005 recent / $0.010 all) and does not consume the
 * project's post-read cap at all — verified by calling it five times across
 * 482,286 matched posts and watching `project_usage` stay at 1737. That makes
 * it the only affordable way to do trend/ranking work: a full daily time
 * series for one query costs the same as reading a single post.
 *
 * The tradeoff is that counts return volume only — no text, no authors. Use it
 * to find *which* query and *which* window deserve attention, then pull the
 * actual posts (via ReaderClient) for just that window.
 */
export class CountsClient {
  private bearer: string;

  constructor(config: OfficialAppConfig) {
    this.bearer = config.bearer;
  }

  private async get<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
    const url = new URL(`${BASE_URL}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    }
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${this.bearer}` } });
    if (!res.ok) {
      throw new Error(`X API v2 (app-only) GET ${path} failed: ${res.status} ${await res.text()}`);
    }
    return res.json() as Promise<T>;
  }

  /**
   * Post volume over time. `archive: "all"` reaches back past the 7-day recent
   * window and costs $0.010/request instead of $0.005.
   */
  async getCounts(opts: {
    query: string;
    granularity?: "minute" | "hour" | "day";
    archive?: "recent" | "all";
    start_time?: string;
    end_time?: string;
    next_token?: string;
  }) {
    const path = opts.archive === "all" ? "/tweets/counts/all" : "/tweets/counts/recent";
    const env = await this.get<{
      data?: Array<{ start: string; end: string; tweet_count: number }>;
      meta?: { total_tweet_count?: number; next_token?: string };
    }>(path, {
      query: opts.query,
      granularity: opts.granularity ?? "day",
      start_time: opts.start_time,
      end_time: opts.end_time,
      next_token: opts.next_token,
    });

    return {
      buckets: env.data ?? [],
      total_tweet_count: env.meta?.total_tweet_count ?? 0,
      next_token: env.meta?.next_token ?? null,
      source: `x-api-v2:${path}`,
      billing: `per request ($${opts.archive === "all" ? "0.010" : "0.005"}), does NOT consume the post-read cap`,
    };
  }

  /** Real location trends — the OAuth 1.0a path can only return personalized ones. */
  async getTrendsByWoeid(woeid: string) {
    const env = await this.get<{ data?: unknown[] }>(`/trends/by/woeid/${woeid}`);
    return { trends: env.data ?? [], source: `x-api-v2:/trends/by/woeid/${woeid}` };
  }

  /** Project-level post-read consumption against the monthly cap. */
  async getUsage() {
    const env = await this.get<{
      data?: { project_id?: string; project_usage?: string; project_cap?: string; cap_reset_day?: number };
    }>("/usage/tweets");
    const d = env.data ?? {};
    const used = Number(d.project_usage ?? 0);
    const cap = Number(d.project_cap ?? 0);
    return {
      project_id: d.project_id,
      used,
      cap,
      remaining: cap - used,
      pct_used: cap ? Number(((used / cap) * 100).toFixed(3)) : null,
      cap_reset_day: d.cap_reset_day,
      // The cap counts post reads only; counts/trends requests never land here.
      estimated_spend_usd: Number((used * 0.005).toFixed(2)),
      source: "x-api-v2:/usage/tweets",
    };
  }
}
