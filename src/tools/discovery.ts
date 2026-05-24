import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ReaderClient } from "../clients/reader.js";
import type { CookieClient } from "../clients/cookie.js";

const LOCATION_TO_WOEID: Record<string, string> = {
  "": "1",
  Worldwide: "1",
  US: "23424977",
  JP: "23424856",
  GB: "23424975",
  CA: "23424775",
  AU: "23424748",
  DE: "23424829",
  FR: "23424819",
  BR: "23424768",
  IN: "23424848",
  MX: "23424900",
  SG: "23424948",
  KR: "23424868",
  HK: "23424937",
};

export function registerDiscoveryTools(
  server: McpServer,
  reader: ReaderClient,
  cookie: CookieClient | null,
) {
  server.tool(
    "get_trends",
    "Get trending topics on Twitter for a location",
    {
      location: z
        .enum(["", "Worldwide", "US", "JP", "GB", "CA", "AU", "DE", "FR", "BR", "IN", "MX", "SG", "KR", "HK"])
        .optional()
        .describe(
          "Location code (empty or 'Worldwide' for global trends). Supported: US, JP, GB, CA, AU, DE, FR, BR, IN, MX, SG, KR, HK"
        ),
    },
    async ({ location }) => {
      try {
        const woeid = LOCATION_TO_WOEID[location ?? ""] ?? "1";
        const result = await reader.getTrends(woeid);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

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
  }
}
