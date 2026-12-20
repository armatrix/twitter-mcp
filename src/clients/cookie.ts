/**
 * Cookie-based Twitter client powered by agent-twitter-client (elizaOS).
 *
 * Uses ct0 + auth_token from config, but routes through Scraper which handles:
 *   - TLS cipher randomization (defeats fingerprinting)
 *   - Automatic ct0/CSRF rotation on every response
 *   - Cookie jar management
 *   - Rate limit retry (429 backoff)
 */

import { Scraper } from "agent-twitter-client";
import { ClientTransaction } from "x-client-transaction-id";
import { parseHTML } from "linkedom";
import { normalizeTweetList, type NormalizedTweet } from "../lib/normalize-tweet.js";
import { collectBookmarks, parseBookmarksPage } from "../lib/bookmarks-timeline.js";
import { ChannelError, redact } from "./channel.js";

/** The two fields read off the Scraper's tough-cookie jar (its types are not installed). */
type JarCookie = { key: string; value: string };

/**
 * Called before every request that carries the account's cookies. The read
 * channel installs the daily budget here; throwing aborts the request before
 * anything leaves the machine.
 */
export type RequestGuard = (what: string) => void;

export interface CookieClientOptions {
  /**
   * Run the Scraper's `isLoggedIn()` on construction. That is two
   * verify_credentials calls the budget cannot see (the Scraper retries 429s
   * internally), so read paths turn it off and use `probe()` instead.
   */
  verify?: boolean;
  guard?: RequestGuard;
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

/**
 * The logged-in user out of x.com/home's `window.__INITIAL_STATE__`. A page
 * with no session user id is a logged-out page — the cookies are dead.
 */
export function parseSessionUser(html: string): { handle: string; id: string } {
  // `session` holds nested objects (communitiesActions, ssoInitTokens …), so
  // look for user_id in a bounded window after it rather than matching braces.
  const at = html.indexOf('"session":{');
  const id = at >= 0 ? html.slice(at, at + 6000).match(/"user_id":"(\d+)"/)?.[1] : undefined;
  if (!id) throw new ChannelError("cookie", "auth", `cookie x.com/home: no logged-in session in the page — ${RELOGIN_HINT}`, 401);
  // The viewer's own entity: `"<id>":{… "screen_name":"…"` (first match after the id key).
  const handle = html.match(new RegExp(`"${id}":\\{[^]*?"screen_name":"([A-Za-z0-9_]{1,15})"`))?.[1] ?? "";
  return { handle, id };
}

/** A web-client GraphQL operation as advertised by the current main.js. */
interface WebOp {
  queryId: string;
  features: Record<string, boolean>;
  fieldToggles: Record<string, boolean>;
}

const RELOGIN_HINT =
  "需要重新登录：在浏览器登录 x.com 后，把 ct0 / auth_token 两个 cookie 更新到 config.json 的 cookie 段";

/**
 * 401/403 on the session, or X's own auth error codes inside a 200/4xx body
 * (32 "Could not authenticate you", 89 invalid token, 239 bad guest token,
 * 353 csrf mismatch), mean the login is gone — a channel failure. 404 on a
 * GraphQL path means the queryId rotated; 429 is throttling.
 */
export function cookieFailure(what: string, status: number, body: string): Error {
  const msg = `cookie ${what}: HTTP ${status} ${redact(body).slice(0, 200)}`;
  const codes = [...body.matchAll(/"code"\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
  if (status === 401 || status === 403 || codes.some((c) => [32, 89, 239, 353].includes(c))) {
    return new ChannelError("cookie", "auth", `${msg} — ${RELOGIN_HINT}`, status);
  }
  if (status === 429 || codes.includes(88)) return new ChannelError("cookie", "throttle", msg, status);
  if (status === 404 || status >= 500) return new ChannelError("cookie", "down", msg, status);
  return new Error(msg);
}

/** Public x.com web-client bearer (same one patched into agent-twitter-client dist). */
const WEB_BEARER =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const BROWSER_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  "accept-language": "en-US,en;q=0.9",
  "sec-ch-ua": '"Google Chrome";v="141", "Not?A_Brand";v="8", "Chromium";v="141"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
};

const TX_TTL_MS = 30 * 60 * 1000;

/**
 * CreateTweet operation as shipped by x.com web (main.22feefda9e8e84cca.js,
 * fetched 26-10-13). queryId + featureSwitches come from the bundle's
 * `operationName:"CreateTweet"` module; values from the logged-in /home
 * featureSwitch config (rweb_conversational_replies_downvote_enabled absent
 * there -> false). Rotates with X web deploys; refresh by grepping the
 * current main.<hash>.js (linked from logged-in x.com/home) for
 * `operationName:"CreateTweet"`.
 */
const CREATE_TWEET = {
  queryId: "wR5Z_lEibLvkew3tF9w-Sg",
  features: {
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: false,
    rweb_cashtags_composer_attachment_enabled: true,
    responsive_web_jetfuel_frame: true,
    rweb_sports_post_context_enabled: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    rweb_conversational_replies_downvote_enabled: false,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: false,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    responsive_web_nested_quote_preview_enabled: true,
    articles_preview_enabled: true,
    rweb_cashtags_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
  },
} as const;

/**
 * Bookmarks timeline query as shipped by x.com web (fetched 26-11-18). Same
 * provenance and refresh path as CREATE_TWEET, one hop further: the operation is
 * not in main.<hash>.js but in the lazy chunk
 * `shared~bundle.BookmarkFolders~bundle.Bookmarks.<hash>a.js` (chunk id and
 * hash from the webpack map inlined in logged-in x.com/home) — grep it for
 * `operationName:"Bookmarks"`. featureSwitches are that module's list; values
 * from the logged-in /home featureSwitch config (responsive_web_made_on_x_label_enabled
 * absent there -> false).
 */
const BOOKMARKS = {
  queryId: "fjf5b5Lu82lYMSBRhppK2g",
  features: {
    rweb_video_screen_enabled: false,
    rweb_cashtags_enabled: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: false,
    rweb_cashtags_composer_attachment_enabled: true,
    responsive_web_jetfuel_frame: true,
    rweb_sports_post_context_enabled: true,
    x_elections_post_context_enabled: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    rweb_conversational_replies_downvote_enabled: false,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    responsive_web_nested_quote_preview_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_made_on_x_label_enabled: false,
    responsive_web_grok_community_note_auto_translation_is_enabled: true,
    responsive_web_enhance_cards_enabled: false,
  },
} as const;

/** Upper bound on GraphQL round-trips for one fetchBookmarks call. */
const BOOKMARKS_MAX_PAGES = 10;

export interface CookieConfig {
  ct0: string;
  auth_token: string;
}

export class CookieClient {
  private scraper: Scraper;
  private ready: Promise<void>;
  private guard: RequestGuard | null;
  private doFetch: typeof fetch;
  private ops = new Map<string, WebOp>();

  constructor(config: CookieConfig, opts: CookieClientOptions = {}) {
    this.scraper = new Scraper();
    this.guard = opts.guard ?? null;
    this.doFetch = opts.fetch ?? fetch;
    this.ready = this.initCookies(config, opts.verify ?? true);
  }

  /** Install (or replace) the per-request guard — the daily budget. */
  setGuard(guard: RequestGuard | null): void {
    this.guard = guard;
  }

  /**
   * Inject ct0 + auth_token into Scraper's cookie jar.
   * Scraper handles TLS fingerprint randomization and ct0 rotation from here.
   */
  private async initCookies(config: CookieConfig, verify: boolean): Promise<void> {
    const cookies = [
      `auth_token=${config.auth_token}; Domain=.twitter.com; Path=/; Secure; HttpOnly`,
      `ct0=${config.ct0}; Domain=.twitter.com; Path=/; Secure`,
    ];
    await this.scraper.setCookies(cookies);
    if (!verify) return;

    const loggedIn = await this.scraper.isLoggedIn();
    if (loggedIn) {
      process.stderr.write("Cookie client: session active (via Scraper)\n");
    } else {
      process.stderr.write(
        "Cookie client: warning — session may be expired\n",
      );
    }
  }

  /**
   * Fetch the For You (algorithmic) home timeline.
   * Returns tweets normalized to the twitterapi.io shape (same as ReaderClient
   * downstream tools) so the agent sees consistent fields across all tweet sources.
   */
  async fetchForYouFeed(params: {
    count?: number;
    seen_tweet_ids?: string[];
  }): Promise<{ tweets: NormalizedTweet[] }> {
    await this.ready;
    const count = params.count ?? 20;
    const seen = params.seen_tweet_ids ?? [];
    const raw = await this.scraper.fetchHomeTimeline(count, seen);
    return { tweets: normalizeTweetList(raw) };
  }

  /**
   * Fetch the Following (reverse-chronological) timeline. Normalized to
   * twitterapi.io shape — see fetchForYouFeed.
   */
  async fetchFollowingFeed(params: {
    count?: number;
    seen_tweet_ids?: string[];
  }): Promise<{ tweets: NormalizedTweet[] }> {
    await this.ready;
    const count = params.count ?? 20;
    const seen = params.seen_tweet_ids ?? [];
    const raw = await this.scraper.fetchFollowingTimeline(count, seen);
    return { tweets: normalizeTweetList(raw) };
  }

  /**
   * Read the logged-in account's bookmarks (newest bookmark first) via the web
   * client's Bookmarks GraphQL query. Read-only. Paging and end-of-list rules:
   * see `collectBookmarks`.
   */
  async fetchBookmarks(params: {
    count?: number;
    cursor?: string;
  }): Promise<{ tweets: NormalizedTweet[]; next_cursor: string | null; source: string }> {
    await this.ready;
    const page = await collectBookmarks(
      async (count, cursor) => {
        const variables: Record<string, unknown> = { count, includePromotedContent: true };
        if (cursor) variables.cursor = cursor;
        const body = await this.graphqlGet(
          "Bookmarks",
          BOOKMARKS.queryId,
          variables,
          BOOKMARKS.features,
          "https://x.com/i/bookmarks",
        );
        return parseBookmarksPage(body);
      },
      params.count ?? 20,
      params.cursor,
      BOOKMARKS_MAX_PAGES,
    );
    return { ...page, source: "cookie:bookmarks" };
  }

  /**
   * Post a tweet / reply via the web client's CreateTweet GraphQL mutation.
   *
   * Bypasses `Scraper.sendTweet` (agent-twitter-client@0.0.18), which hardcodes
   * a 2023 queryId (`a1p9RWpkYKBjWv_I3WzS-A`), `x-twitter-auth-type:
   * OAuth2Client`, an Android UA and no `x-client-transaction-id`. Since
   * ~26-10 X answers that request with HTTP 200 and an empty
   * `tweet_results: {}` (silent drop). We send what the current x.com web
   * client sends instead: current queryId + features, OAuth2Session auth type
   * and a freshly generated client transaction id.
   */
  async sendTweet(params: {
    text: string;
    reply_to_tweet_id?: string;
  }): Promise<unknown> {
    await this.ready;

    const op = CREATE_TWEET;
    const path = `/i/api/graphql/${op.queryId}/CreateTweet`;
    const cookieHeader = await this.cookieHeader();
    const ct0 = await this.ct0();
    const transactionId = await this.transactionId("POST", path, cookieHeader);

    const variables: Record<string, unknown> = {
      tweet_text: params.text,
      dark_request: false,
      media: { media_entities: [], possibly_sensitive: false },
      semantic_annotation_ids: [],
      disallowed_reply_options: null,
    };
    if (params.reply_to_tweet_id) {
      variables.reply = {
        in_reply_to_tweet_id: params.reply_to_tweet_id,
        exclude_reply_user_ids: [],
      };
    }

    const response = await fetch(`https://x.com${path}`, {
      method: "POST",
      headers: {
        ...BROWSER_HEADERS,
        accept: "*/*",
        "content-type": "application/json",
        authorization: `Bearer ${WEB_BEARER}`,
        cookie: cookieHeader,
        "x-csrf-token": ct0,
        "x-twitter-auth-type": "OAuth2Session",
        "x-twitter-active-user": "yes",
        "x-twitter-client-language": "en",
        "x-client-transaction-id": transactionId,
        origin: "https://x.com",
        referer: params.reply_to_tweet_id
          ? `https://x.com/i/status/${params.reply_to_tweet_id}`
          : "https://x.com/compose/post",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ variables, features: op.features, queryId: op.queryId }),
    });

    const raw = await response.text();
    let body: {
      data?: { create_tweet?: { tweet_results?: { result?: { rest_id?: string } } } };
      errors?: Array<{ code: number; message: string }>;
    };
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error(`Cookie CreateTweet: HTTP ${response.status}, non-JSON body: ${raw.slice(0, 300)}`);
    }

    if (body.errors && body.errors.length > 0) {
      throw new Error(
        `Cookie CreateTweet error (HTTP ${response.status}): ${body.errors.map((e) => `[${e.code}] ${e.message}`).join("; ")}`,
      );
    }

    const tweetId = body?.data?.create_tweet?.tweet_results?.result?.rest_id;
    if (!tweetId) {
      // HTTP 200 + empty tweet_results = X silently dropped the write.
      throw new Error(
        `Cookie CreateTweet: no tweet ID (HTTP ${response.status}, silently dropped?). Body: ${raw.slice(0, 500)}`,
      );
    }

    return {
      data: { id: tweetId, text: params.text },
      method: "cookie",
    };
  }

  // ---------------------------------------------------------------------------
  // Read-channel operations (26-12-20). Each one is a single cookie-carrying
  // request on top of the per-process x.com/home fetch, and every such request
  // passes the guard first — the daily budget sees exactly what X sees.
  // ---------------------------------------------------------------------------

  /**
   * Who the session belongs to, read off the logged-in x.com/home document's
   * initial state (`"session":{… "user_id":"…"}` plus that user's entity).
   *
   * Not `1.1/account/verify_credentials.json`: on api.x.com that route answers
   * 404 code 34 to the web session (verified 26-12-20). The home page is also
   * the one request every other cookie read needs anyway (transaction id,
   * main.js), so the probe costs nothing extra in a process that goes on to
   * read.
   */
  async whoami(): Promise<{ handle: string; id: string }> {
    await this.ready;
    return parseSessionUser(await this.homeHtml(await this.cookieHeader()));
  }

  /**
   * One post by id through `TweetResultByRestId`, with the article field
   * toggles on — the request x.com itself makes when opening an Article. The
   * queryId and feature list are read from the live main.js, because they
   * rotate with web deploys (fetch-articles.ts, 26-12-20, worked this way).
   */
  async fetchTweetResult(tweetId: string): Promise<unknown> {
    await this.ready;
    const op = await this.webOp("TweetResultByRestId");
    return this.graphqlGet(
      "TweetResultByRestId",
      op.queryId,
      { tweetId, withCommunity: false, includePromotedContent: false, withVoice: false },
      op.features,
      `https://x.com/i/status/${tweetId}`,
      { ...op.fieldToggles, withArticleRichContentState: true, withArticlePlainText: true },
    );
  }

  /** x.com's People search tab: `SearchTimeline` with `product: "People"`. */
  async searchPeople(query: string, cursor?: string): Promise<unknown> {
    await this.ready;
    const op = await this.webOp("SearchTimeline");
    const variables: Record<string, unknown> = { rawQuery: query, count: 20, querySource: "typed_query", product: "People" };
    if (cursor) variables.cursor = cursor;
    return this.graphqlGet(
      "SearchTimeline",
      op.queryId,
      variables,
      op.features,
      `https://x.com/search?q=${encodeURIComponent(query)}&f=user`,
      op.fieldToggles,
    );
  }

  /**
   * Trending topics from the Explore guide (`/i/api/2/guide.json`, the endpoint
   * the Scraper's getTrends uses). These are the trends X shows this account —
   * location is whatever the account is set to, not a woeid.
   */
  async fetchTrends(): Promise<unknown> {
    await this.ready;
    const qs = new URLSearchParams({
      count: "20",
      candidate_source: "trends",
      include_page_configuration: "false",
      entity_tokens: "false",
    });
    const res = await this.sessionFetch(`https://x.com/i/api/2/guide.json?${qs}`, "guide.json (trends)", {
      referer: "https://x.com/explore/tabs/trending",
    });
    const text = await res.text();
    if (!res.ok) throw cookieFailure("guide.json", res.status, text);
    return JSON.parse(text);
  }

  // ---------------------------------------------------------------------------

  /**
   * GET a web-client GraphQL query with the same session headers sendTweet
   * uses. GraphQL `errors` without `data` throw: a partial answer that looks
   * complete is the worse failure.
   */
  private async graphqlGet(
    operationName: string,
    queryId: string,
    variables: Record<string, unknown>,
    features: Record<string, boolean>,
    referer: string,
    fieldToggles?: Record<string, boolean>,
  ): Promise<unknown> {
    const path = `/i/api/graphql/${queryId}/${operationName}`;
    const qs = new URLSearchParams({
      variables: JSON.stringify(variables),
      features: JSON.stringify(features),
    });
    if (fieldToggles && Object.keys(fieldToggles).length > 0) qs.set("fieldToggles", JSON.stringify(fieldToggles));

    const response = await this.sessionFetch(`https://x.com${path}?${qs.toString()}`, operationName, {
      referer,
      transactionPath: path,
    });

    const raw = await response.text();
    let body: { data?: unknown; errors?: Array<{ code?: number; message: string }> };
    try {
      body = JSON.parse(raw);
    } catch {
      if (!response.ok) throw cookieFailure(operationName, response.status, raw);
      throw new ChannelError("cookie", "down", `cookie ${operationName}: HTTP ${response.status}, non-JSON body: ${redact(raw).slice(0, 200)}`);
    }
    if (!response.ok || (body.errors?.length && !body.data)) {
      throw cookieFailure(operationName, response.status, raw);
    }
    return body;
  }

  /**
   * Every cookie-carrying GET goes through here: guard first (budget), then the
   * session headers. `transactionPath` adds x-client-transaction-id, which the
   * GraphQL endpoints require.
   */
  private async sessionFetch(
    url: string,
    what: string,
    opts: { referer: string; transactionPath?: string },
  ): Promise<Response> {
    this.guard?.(what);
    const cookieHeader = await this.cookieHeader();
    const ct0 = await this.ct0();
    const headers: Record<string, string> = {
      ...BROWSER_HEADERS,
      accept: "*/*",
      "content-type": "application/json",
      authorization: `Bearer ${WEB_BEARER}`,
      cookie: cookieHeader,
      "x-csrf-token": ct0,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
      "x-twitter-client-language": "en",
      referer: opts.referer,
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
    };
    if (opts.transactionPath) {
      headers["x-client-transaction-id"] = await this.transactionId("GET", opts.transactionPath, cookieHeader);
    }
    return this.doFetch(url, { method: "GET", headers });
  }

  /** Cookie header (auth_token + ct0 + whatever X rotated in) from the Scraper jar. */
  private async cookieHeader(): Promise<string> {
    const cookies = (await this.scraper.getCookies()) as JarCookie[];
    return cookies.map((c) => `${c.key}=${c.value}`).join("; ");
  }

  private async ct0(): Promise<string> {
    const cookies = (await this.scraper.getCookies()) as JarCookie[];
    const ct0 = cookies.find((c) => c.key === "ct0")?.value;
    if (!ct0) throw new ChannelError("cookie", "auth", `cookie: ct0 missing from cookie jar — ${RELOGIN_HINT}`);
    return ct0;
  }

  /**
   * The logged-in x.com/home document, fetched at most once per TX_TTL_MS. It
   * seeds x-client-transaction-id and names the current main.<hash>.js. This is
   * a cookie-carrying request, so it passes the guard like any other.
   */
  private homeCache: { html: string; at: number } | null = null;
  private async homeHtml(cookieHeader: string): Promise<string> {
    if (this.homeCache && Date.now() - this.homeCache.at <= TX_TTL_MS) return this.homeCache.html;
    this.guard?.("x.com/home");
    const res = await this.doFetch("https://x.com/home", {
      headers: { ...BROWSER_HEADERS, cookie: cookieHeader, accept: "text/html" },
    });
    if (!res.ok) throw cookieFailure("x.com/home", res.status, "");
    // A dead session is redirected to the login flow instead of erroring.
    if (/\/(i\/flow\/)?login\b/.test(res.url)) {
      throw new ChannelError("cookie", "auth", `cookie x.com/home redirected to login — ${RELOGIN_HINT}`, 401);
    }
    const html = await res.text();
    this.homeCache = { html, at: Date.now() };
    return html;
  }

  /**
   * queryId + featureSwitches + fieldToggles for a GraphQL operation, parsed
   * from the main.<hash>.js named by the logged-in /home page. main.js is a
   * static CDN asset fetched without cookies, so it does not touch the budget.
   * Every advertised feature is sent as `true` (what fetch-articles.ts did).
   */
  private async webOp(name: string): Promise<WebOp> {
    const cached = this.ops.get(name);
    if (cached) return cached;
    const home = await this.homeHtml(await this.cookieHeader());
    const mainUrl = home.match(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/main\.[a-z0-9]+\.js/)?.[0];
    if (!mainUrl) throw new ChannelError("cookie", "down", "cookie: main.js not found in x.com/home");
    const res = await this.doFetch(mainUrl, { headers: { "user-agent": BROWSER_HEADERS["user-agent"]! } });
    if (!res.ok) throw new ChannelError("cookie", "down", `cookie: main.js HTTP ${res.status}`, res.status);
    const js = await res.text();
    const list = (s: string | undefined) =>
      Object.fromEntries(
        (s ?? "")
          .split(",")
          .map((x) => x.replace(/"/g, "").trim())
          .filter(Boolean)
          .map((k) => [k, true]),
      ) as Record<string, boolean>;
    const re = /queryId:"([^"]+)",operationName:"([A-Za-z]+)",operationType:"query",metadata:\{featureSwitches:\[([^\]]*)\],fieldToggles:\[([^\]]*)\]/g;
    for (const m of js.matchAll(re)) {
      this.ops.set(m[2]!, { queryId: m[1]!, features: list(m[3]), fieldToggles: list(m[4]) });
    }
    const op = this.ops.get(name);
    // Absent = the operation moved to a lazy chunk or was renamed: the channel
    // cannot serve it right now, which is a channel failure, not a bad request.
    if (!op) throw new ChannelError("cookie", "down", `cookie: ${name} not found in ${mainUrl.split("/").pop()}`);
    return op;
  }

  /**
   * x-client-transaction-id, derived from the logged-in x.com/home document and
   * its ondemand.s chunk. Cached for TX_TTL_MS; the key material rotates with
   * X web deploys.
   */
  private txCache: { tx: ClientTransaction; at: number } | null = null;
  private async transactionId(method: string, path: string, cookieHeader: string): Promise<string> {
    if (!this.txCache || Date.now() - this.txCache.at > TX_TTL_MS) {
      const { document } = parseHTML(await this.homeHtml(cookieHeader));
      const tx = await ClientTransaction.create(
        document as unknown as Parameters<typeof ClientTransaction.create>[0],
      );
      this.txCache = { tx, at: Date.now() };
    }
    return this.txCache.tx.generateTransactionId(method, path);
  }
}
