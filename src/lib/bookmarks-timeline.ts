/**
 * Parse one page of the x.com web Bookmarks GraphQL response
 * (`data.bookmark_timeline_v2.timeline.instructions`) into normalized tweets
 * plus the Bottom cursor for the next page.
 *
 * Pure function over the decoded body so it can be pinned with a fixture;
 * the network half lives in `clients/cookie.ts`.
 */

import { normalizeTweet, type NormalizedTweet } from "./normalize-tweet.js";

type AnyObj = Record<string, unknown>;

function asObj(v: unknown): AnyObj | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as AnyObj) : null;
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export interface BookmarksPage {
  tweets: NormalizedTweet[];
  /** Bottom cursor; null when the page carried none. */
  next_cursor: string | null;
}

/** All timeline entries of a page, whichever instruction carried them. */
function entriesOf(body: unknown): AnyObj[] {
  const timeline = asObj(asObj(asObj(asObj(body)?.data)?.bookmark_timeline_v2)?.timeline);
  if (!timeline) {
    throw new Error("Bookmarks: response has no data.bookmark_timeline_v2.timeline (shape changed?)");
  }
  const out: AnyObj[] = [];
  for (const ins of asArr(timeline.instructions)) {
    const i = asObj(ins);
    if (!i) continue;
    for (const e of asArr(i.entries)) {
      const entry = asObj(e);
      if (entry) out.push(entry);
    }
    // Cursors on later pages may arrive as TimelineReplaceEntry.
    const single = asObj(i.entry);
    if (single) out.push(single);
  }
  return out;
}

export function parseBookmarksPage(body: unknown): BookmarksPage {
  const tweets: NormalizedTweet[] = [];
  let nextCursor: string | null = null;

  for (const entry of entriesOf(body)) {
    const content = asObj(entry.content);
    if (!content) continue;

    if (content.cursorType === "Bottom" && typeof content.value === "string") {
      nextCursor = content.value;
      continue;
    }

    const items: unknown[] = content.itemContent
      ? [content.itemContent]
      : asArr(content.items).map((it) => asObj(asObj(it)?.item)?.itemContent);
    for (const item of items) {
      const result = asObj(asObj(asObj(item)?.tweet_results)?.result);
      if (!result) continue;
      const t = normalizeTweet(result);
      if (t) tweets.push(t);
    }
  }

  return { tweets, next_cursor: nextCursor };
}

/**
 * Page through the timeline until `want` tweets are collected, X stops
 * returning tweets, or `maxPages` round-trips are spent.
 *
 * X keeps handing out a Bottom cursor past the end, so an empty page — not a
 * missing cursor — is the end signal, and `next_cursor` is then null. A page
 * that overshoots `want` is returned whole rather than trimmed, so resuming from
 * `next_cursor` never skips a bookmark.
 */
export async function collectBookmarks(
  fetchPage: (count: number, cursor: string | undefined) => Promise<BookmarksPage>,
  want: number,
  startCursor: string | undefined,
  maxPages: number,
): Promise<BookmarksPage> {
  const tweets: NormalizedTweet[] = [];
  let cursor = startCursor;
  for (let page = 0; page < maxPages && tweets.length < want; page++) {
    const parsed = await fetchPage(Math.min(100, want - tweets.length), cursor);
    tweets.push(...parsed.tweets);
    if (parsed.tweets.length === 0 || !parsed.next_cursor) {
      return { tweets, next_cursor: null };
    }
    cursor = parsed.next_cursor;
  }
  return { tweets, next_cursor: cursor ?? null };
}
