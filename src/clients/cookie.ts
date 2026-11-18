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
import { Cookie } from "tough-cookie";
import { ClientTransaction } from "x-client-transaction-id";
import { parseHTML } from "linkedom";
import { normalizeTweetList, type NormalizedTweet } from "../lib/normalize-tweet.js";
import { collectBookmarks, parseBookmarksPage } from "../lib/bookmarks-timeline.js";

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

  constructor(config: CookieConfig) {
    this.scraper = new Scraper();
    this.ready = this.initCookies(config);
  }

  /**
   * Inject ct0 + auth_token into Scraper's cookie jar.
   * Scraper handles TLS fingerprint randomization and ct0 rotation from here.
   */
  private async initCookies(config: CookieConfig): Promise<void> {
    const cookies = [
      `auth_token=${config.auth_token}; Domain=.twitter.com; Path=/; Secure; HttpOnly`,
      `ct0=${config.ct0}; Domain=.twitter.com; Path=/; Secure`,
    ];
    await this.scraper.setCookies(cookies);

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
  ): Promise<unknown> {
    const path = `/i/api/graphql/${queryId}/${operationName}`;
    const cookieHeader = await this.cookieHeader();
    const ct0 = await this.ct0();
    const transactionId = await this.transactionId("GET", path, cookieHeader);
    const qs = new URLSearchParams({
      variables: JSON.stringify(variables),
      features: JSON.stringify(features),
    });

    const response = await fetch(`https://x.com${path}?${qs.toString()}`, {
      method: "GET",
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
        referer,
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
      },
    });

    const raw = await response.text();
    let body: { data?: unknown; errors?: Array<{ code?: number; message: string }> };
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error(`Cookie ${operationName}: HTTP ${response.status}, non-JSON body: ${raw.slice(0, 300)}`);
    }
    if (!response.ok || (body.errors?.length && !body.data)) {
      const errs = body.errors?.map((e) => `[${e.code ?? "-"}] ${e.message}`).join("; ") ?? raw.slice(0, 300);
      throw new Error(`Cookie ${operationName} error (HTTP ${response.status}): ${errs}`);
    }
    return body;
  }

  /** Cookie header (auth_token + ct0 + whatever X rotated in) from the Scraper jar. */
  private async cookieHeader(): Promise<string> {
    const cookies: Cookie[] = await this.scraper.getCookies();
    return cookies.map((c) => `${c.key}=${c.value}`).join("; ");
  }

  private async ct0(): Promise<string> {
    const cookies: Cookie[] = await this.scraper.getCookies();
    const ct0 = cookies.find((c) => c.key === "ct0")?.value;
    if (!ct0) throw new Error("Cookie CreateTweet: ct0 missing from cookie jar");
    return ct0;
  }

  /**
   * x-client-transaction-id, derived from the logged-in x.com/home document and
   * its ondemand.s chunk. Cached for TX_TTL_MS; the key material rotates with
   * X web deploys.
   */
  private txCache: { tx: ClientTransaction; at: number } | null = null;
  private async transactionId(method: string, path: string, cookieHeader: string): Promise<string> {
    if (!this.txCache || Date.now() - this.txCache.at > TX_TTL_MS) {
      const res = await fetch("https://x.com/home", {
        headers: { ...BROWSER_HEADERS, cookie: cookieHeader, accept: "text/html" },
      });
      if (!res.ok) throw new Error(`Cookie CreateTweet: x.com/home HTTP ${res.status}`);
      const { document } = parseHTML(await res.text());
      const tx = await ClientTransaction.create(
        document as unknown as Parameters<typeof ClientTransaction.create>[0],
      );
      this.txCache = { tx, at: Date.now() };
    }
    return this.txCache.tx.generateTransactionId(method, path);
  }
}
