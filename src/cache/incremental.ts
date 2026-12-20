/**
 * Incremental sync — pull only what arrived since last time.
 *
 * The expensive habit this replaces is re-pulling a whole timeline to find the
 * three new posts in it. Both providers bill per returned record, so the only
 * saving that matters is **not having the records returned at all**: filtering
 * locally still pays full price. Every strategy here is therefore a server-side
 * window, and where a server-side window is not reachable the code stops early
 * instead of paging on.
 *
 * Verified 26-09-11 against twitterapi.io `/twitter/tweet/advanced_search`:
 * `since_time:<unix>` and `until_time:<unix>` are honoured server-side and
 * second-precise — `from:arc` returned 20 records unbounded, 7 with
 * `since:2026-09-09`, 2 with `since_time:` one second past a known post, and 9
 * for a closed `since_time:`/`until_time:` window. That is the whole mechanism:
 * the watermark goes into the query, not into an `if` after the response.
 */

import type { ReadPort } from "./read-port.js";
import type { CacheStore } from "./store.js";
import { channelOf, creditsToUsd, tweetCredits } from "./cost.js";

/** advanced_search and the mentions endpoint both page at 20. */
const PAGE_SIZE = 20;

export interface SyncOptions {
  /** Hard cap on pages, i.e. a hard cap on spend per run. */
  maxPages: number;
  /** Records to pull when there is no watermark yet. */
  bootstrapCount: number;
}

export const DEFAULT_SYNC_OPTIONS: SyncOptions = { maxPages: 5, bootstrapCount: 20 };

export interface SyncReport {
  key: string;
  handle: string;
  mode: "bootstrap" | "incremental";
  /** The server-side lower bound actually sent, ISO — null on bootstrap. */
  since: string | null;
  pages: number;
  /** Records the provider returned, i.e. records billed. */
  fetched: number;
  /** Of those, ids never seen before. This is the number that should shrink. */
  new_tweets: number;
  spent_usd: number;
  newest_id: string | null;
  newest_at: string | null;
  /** Anything the caller must know to read the numbers correctly. */
  notes: string[];
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function tweetsOf(result: unknown): unknown[] {
  const t = asObj(result)?.tweets;
  return Array.isArray(t) ? t : [];
}

/**
 * Cost and novelty come from the cache decorator's `cache` block. A bare
 * `ReadPort` (no decorator) can still be synced, but then the spend figure is
 * an estimate and says so — an unlabelled estimate in a money column is worse
 * than no figure at all.
 */
function accounting(result: unknown, records: number): { spent: number; fresh: number; estimated: boolean } {
  const c = asObj(asObj(result)?.cache);
  if (c && typeof c.spent_usd === "number") {
    return {
      spent: c.spent_usd,
      fresh: typeof c.stored_new === "number" ? c.stored_new : 0,
      estimated: false,
    };
  }
  return { spent: creditsToUsd(tweetCredits(channelOf(result), records)), fresh: 0, estimated: true };
}

function epochOf(raw: unknown): number | null {
  if (typeof raw !== "string" || raw === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function iso(epoch: number | null): string | null {
  return epoch === null ? null : new Date(epoch * 1000).toISOString();
}

function oldestEpoch(tweets: unknown[]): number | null {
  let lo: number | null = null;
  for (const t of tweets) {
    const e = epochOf(asObj(t)?.createdAt);
    if (e !== null && (lo === null || e < lo)) lo = e;
  }
  return lo;
}

export function timelineKey(handle: string): string {
  return "timeline:" + handle.replace(/^@/, "").toLowerCase();
}

export function mentionsKey(handle: string): string {
  return "mentions:" + handle.replace(/^@/, "").toLowerCase();
}

/**
 * Pull an account's new posts since the last run.
 *
 * Two paths, because the two endpoints have different powers:
 *
 * - **Bootstrap** (no watermark): `/twitter/user/last_tweets` via the port. It
 *   has no time parameters at all, so a first run is simply one page.
 * - **Incremental**: `advanced_search` with `from:<handle> since_time:<watermark>`.
 *   The window is applied by the provider, so a run with nothing new returns
 *   zero records and costs zero credits — the whole point.
 *
 * Deeper pages narrow `until_time` to the oldest record just seen rather than
 * using a cursor: the port does not expose one for search, and the time window
 * is both cheaper and restartable.
 *
 * ⚠️ Semantic seam worth knowing: `from:` search and the timeline endpoint do
 * not return exactly the same set — search de-emphasises replies to other
 * accounts. For "everything this account posted including replies", the
 * incremental query needs `filter:replies` as a second pass; this function
 * tracks original posts.
 */
export async function syncTimeline(
  reader: ReadPort,
  store: CacheStore,
  handle: string,
  opts: SyncOptions = DEFAULT_SYNC_OPTIONS
): Promise<SyncReport> {
  const h = handle.replace(/^@/, "");
  const key = timelineKey(h);
  const state = store.getSyncState(key);
  const stored = store.newestForAuthor(h);
  // Prefer whichever watermark is higher: sync_state can lag if someone ran a
  // plain `xdata search` in between and filled newer rows through write-through.
  const watermark = Math.max(state?.newest_at ?? 0, stored?.at ?? 0) || null;

  const notes: string[] = [];
  let pages = 0;
  let fetched = 0;
  let newTweets = 0;
  let spent = 0;

  if (watermark === null) {
    const result = await reader.getUserTimeline(h, opts.bootstrapCount);
    const tweets = tweetsOf(result);
    const acct = accounting(result, tweets.length);
    pages = 1;
    fetched = tweets.length;
    newTweets = acct.fresh;
    spent = acct.spent;
    if (acct.estimated) notes.push("spend is estimated: reader is not cache-wrapped");
    if (tweets.length === 0) {
      notes.push("timeline returned 0 records — verify the handle exists before reading this as 'no new posts'");
    }
  } else {
    let until: number | null = null;
    for (let page = 0; page < opts.maxPages; page++) {
      const parts = ["from:" + h, "since_time:" + (watermark + 1)];
      if (until !== null) parts.push("until_time:" + until);
      const result = await reader.searchTweets(parts.join(" "), "Latest");
      const tweets = tweetsOf(result);
      const acct = accounting(result, tweets.length);
      pages++;
      fetched += tweets.length;
      newTweets += acct.fresh;
      spent += acct.spent;
      if (acct.estimated && !notes.includes("spend is estimated: reader is not cache-wrapped")) {
        notes.push("spend is estimated: reader is not cache-wrapped");
      }

      if (tweets.length < PAGE_SIZE) break;

      const oldest = oldestEpoch(tweets);
      if (oldest === null) {
        notes.push("stopped early: a full page carried no parseable timestamps, so the next window cannot be computed");
        break;
      }
      if (until !== null && oldest >= until) {
        notes.push("stopped early: window did not advance (identical timestamps at page boundary)");
        break;
      }
      until = oldest;
      if (page === opts.maxPages - 1) {
        notes.push("hit the " + opts.maxPages + "-page cap; more may remain — re-run to continue from the new watermark");
      }
    }
  }

  const after = store.newestForAuthor(h);
  store.setSyncState(key, { newest_id: after?.id ?? null, newest_at: after?.at ?? null, cursor: null });

  return {
    key,
    handle: h,
    mode: watermark === null ? "bootstrap" : "incremental",
    since: iso(watermark === null ? null : watermark + 1),
    pages,
    fetched,
    new_tweets: newTweets,
    spent_usd: spent,
    newest_id: after?.id ?? null,
    newest_at: iso(after?.at ?? null),
    notes,
  };
}

/**
 * Pull new mentions of an account.
 *
 * ⚠️ This one cannot do a server-side window through the current port.
 * `/twitter/user/mentions` *does* accept `sinceTime`/`untilTime` (endpoint
 * index, 26-09-11), which would be strictly better — but `ReaderClient` only
 * forwards `userName` and `cursor`, and widening that signature is a change to
 * `clients/`, deliberately out of scope here. So this pages with the cursor and
 * **stops at the first page that is entirely already-known ids**, which caps
 * waste at one page instead of filtering a whole history locally.
 *
 * Follow-up worth taking: add `sinceTime` to the mentions and quotes methods in
 * `reader-twitterapi.ts` and this function becomes zero-waste like `syncTimeline`.
 */
export async function syncMentions(
  reader: ReadPort,
  store: CacheStore,
  handle: string,
  opts: SyncOptions = DEFAULT_SYNC_OPTIONS
): Promise<SyncReport> {
  const h = handle.replace(/^@/, "");
  const key = mentionsKey(h);
  const state = store.getSyncState(key);

  // `sinceTime` is unix seconds and filters on the provider's side, so an
  // up-to-date sync fetches nothing at all rather than buying a page and
  // discarding it locally. One second of overlap guards against same-second
  // writes arriving after the previous run read the watermark.
  const sinceTime = state?.newest_at ? Math.floor(state.newest_at) - 1 : undefined;
  const notes: string[] = [
    sinceTime
      ? `server-side window: sinceTime=${sinceTime} (unix s, watermark - 1s overlap)`
      : "bootstrap: no watermark yet, paging from newest",
  ];
  let cursor: string | undefined = undefined;
  let pages = 0;
  let fetched = 0;
  let newTweets = 0;
  let spent = 0;
  let newestId: string | null = state?.newest_id ?? null;
  let newestAt: number | null = state?.newest_at ?? null;

  for (let page = 0; page < opts.maxPages; page++) {
    const result: unknown = await reader.getUserMentions(h, cursor, sinceTime ? { sinceTime } : undefined);
    const tweets = tweetsOf(result);
    const acct = accounting(result, tweets.length);
    pages++;
    fetched += tweets.length;
    newTweets += acct.fresh;
    spent += acct.spent;

    for (const t of tweets) {
      const o = asObj(t);
      const at = epochOf(o?.createdAt);
      const id = typeof o?.id === "string" ? o.id : null;
      if (id && at !== null && (newestAt === null || at > newestAt)) {
        newestAt = at;
        newestId = id;
      }
    }

    if (tweets.length === 0) break;
    // Mentions come newest-first, so the *first* already-stored record marks the
    // boundary of the last run — there is nothing older worth paying for. Waiting
    // for a page to be entirely known would buy one more page every single run.
    if (acct.fresh < tweets.length) {
      notes.push(
        "stopped at page " + pages + ": reached already-stored records (" + acct.fresh + " new of " + tweets.length + ")"
      );
      break;
    }

    const next = asObj(result)?.next_cursor;
    if (typeof next !== "string" || next === "") break;
    cursor = next;
    if (page === opts.maxPages - 1) notes.push("hit the " + opts.maxPages + "-page cap; re-run to continue");
  }

  store.setSyncState(key, { newest_id: newestId, newest_at: newestAt, cursor: null });

  return {
    key,
    handle: h,
    mode: state ? "incremental" : "bootstrap",
    since: iso(state?.newest_at ?? null),
    pages,
    fetched,
    new_tweets: newTweets,
    spent_usd: spent,
    newest_id: newestId,
    newest_at: iso(newestAt),
    notes,
  };
}
