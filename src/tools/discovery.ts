import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CookieClient } from "../clients/cookie.js";
import type { CountsClient } from "../clients/counts.js";

export function registerDiscoveryTools(
  server: McpServer,
  cookie: CookieClient | null,
  counts: CountsClient | null = null,
) {
  if (counts) {
    server.tool(
      "get_tweet_counts",
      "Post volume over time for a query — the cheap way to do trends and ranking. " +
        "Billed PER REQUEST ($0.005 recent / $0.010 full-archive) and does not consume " +
        "the post-read cap, so one call covers any match volume. Returns counts only " +
        "(no text, no authors): use it to find which query and which window matter, " +
        "then pull the posts for just that window with the `xdata search` CLI.",
      {
        query: z.string().describe("Search query (same operator syntax as search_tweets)"),
        granularity: z.enum(["minute", "hour", "day"]).optional().describe("Bucket size (default day)"),
        archive: z
          .enum(["recent", "all"])
          .optional()
          .describe("recent = last 7 days (default, $0.005); all = full archive ($0.010)"),
        start_time: z.string().optional().describe("RFC3339 UTC, e.g. 2026-09-01T00:00:00Z (archive=all only for older ranges)"),
        end_time: z.string().optional().describe("RFC3339 UTC"),
        next_token: z.string().optional().describe("Pagination token from a previous response"),
      },
      async (args) => {
        try {
          const result = await counts.getCounts(args);
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }
    );

    server.tool(
      "get_api_usage",
      "Project-level X API post-read consumption against the monthly cap, with an " +
        "estimated USD spend. Counts/trends requests are not included — the cap only " +
        "tracks post reads.",
      {},
      async () => {
        try {
          const result = await counts.getUsage();
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }
    );
  }


  if (cookie) {
    server.tool(
      "get_for_you_feed",
      "Get the authenticated user's For You (algorithmic) home timeline. Requires cookie client.",
      {
        count: z.number().int().positive().max(100).optional().describe("Tweets to fetch (default 20, max 100)"),
        seen_tweet_ids: z
          .array(z.string())
          .optional()
          .describe("Tweet IDs already seen (passed to the algorithm to avoid duplicates)"),
      },
      async ({ count, seen_tweet_ids }) => {
        try {
          const result = await cookie.fetchForYouFeed({ count, seen_tweet_ids });
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
            isError: true,
          };
        }
      },
    );

    server.tool(
      "get_following_feed",
      "Get the authenticated user's Following (reverse-chronological) timeline. Requires cookie client.",
      {
        count: z.number().int().positive().max(100).optional().describe("Tweets to fetch (default 20, max 100)"),
        seen_tweet_ids: z
          .array(z.string())
          .optional()
          .describe("Tweet IDs already seen (passed to dedupe)"),
      },
      async ({ count, seen_tweet_ids }) => {
        try {
          const result = await cookie.fetchFollowingFeed({ count, seen_tweet_ids });
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
            isError: true,
          };
        }
      },
    );

    server.tool(
      "get_bookmarks",
      "Get the authenticated user's bookmarks (newest bookmark first). Read-only. Requires cookie client. " +
        "Returns { tweets, next_cursor }; pass next_cursor back as `cursor` for the next page (null = no more). " +
        "For bulk pulls prefer the `xdata bookmarks --out FILE` CLI, which keeps the payload out of context.",
      {
        count: z.number().int().positive().max(100).optional().describe("Tweets to fetch (default 20, max 100)"),
        cursor: z.string().optional().describe("next_cursor from a previous get_bookmarks response"),
      },
      async ({ count, cursor }) => {
        try {
          const { source: _source, ...result } = await cookie.fetchBookmarks({ count, cursor });
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
            isError: true,
          };
        }
      },
    );
  }
}
