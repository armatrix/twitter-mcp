/**
 * Local store for X data — SQLite via `bun:sqlite` (built in; no new dependency).
 *
 * The problem it solves is narrow and measurable: both read channels bill per
 * *returned record*, so re-reading a tweet or a profile is re-paying for it.
 * A single Arc competitor scan on 26-09-10 pulled 1,540 posts + 130 profiles
 * ($9.14 on the official channel, ~$0.25 on the primary one); a second pass
 * over the same subject was ~90% identical records. This file is where that
 * 90% stops being billable.
 *
 * Two invariants everything else here depends on:
 *
 * 1. **Tweet ids are TEXT, never INTEGER.** SQLite integers are 64-bit but
 *    `bun:sqlite` hands them back as JS numbers, and a snowflake id
 *    (2098075137996452026) is past 2^53 — it comes back as ...452000, a
 *    *different tweet*. Verified 26-09-11.
 * 2. **Money is integer credits** (see cost.ts). No float ever accumulates.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import type { Channel } from "./cost.js";

/**
 * 2 (26-12-20): `cookie_budget`. Every statement in SCHEMA_SQL is
 * `IF NOT EXISTS`, so a v1 file upgrades by re-running it.
 */
const SCHEMA_VERSION = 2;

/**
 * `TWITTER_MCP_CACHE` wins; otherwise the store sits next to the credentials
 * that filled it.
 *
 * The second rule is not cosmetic: on this machine `$HOME` differs per Claude
 * Code worker while `~/.twitter-mcp/config.json` is shared via
 * `TWITTER_MCP_CONFIG`. Keying the cache off `homedir()` alone would give each
 * worker its own empty store and each would pay full price for the same tweets,
 * which is precisely the cost this file exists to remove.
 */
export function defaultCachePath(): string {
  const override = process.env.TWITTER_MCP_CACHE;
  if (override) return resolve(override.replace(/^~/, homedir()));
  const configPath = process.env.TWITTER_MCP_CONFIG;
  if (configPath) return resolve(dirname(resolve(configPath.replace(/^~/, homedir()))), "cache.sqlite");
  return resolve(homedir(), ".twitter-mcp", "cache.sqlite");
}

/** What a cached record looks like coming back out: the payload plus its age. */
export interface CachedRecord {
  id: string;
  /** The exact object the adapter returned, so callers cannot tell the source apart. */
  value: unknown;
  fetched_at: number;
}

export interface TweetLookup {
  hits: CachedRecord[];
  /** Ids that are absent or past their freshness window — these must hit the API. */
  needFetch: string[];
}

export interface UpsertResult {
  written: number;
  /** Records with no usable id. Reported, never silently dropped. */
  skipped: number;
}

export type FetchKind = "api" | "cache_hit";

export interface FetchLogEntry {
  op: string;
  params: unknown;
  records: number;
  credits: number;
  channel: Channel;
  kind: FetchKind;
}

export interface SyncState {
  key: string;
  newest_id: string | null;
  newest_at: number | null;
  cursor: string | null;
  updated_at: number;
  runs: number;
}

export interface StoreStats {
  path: string;
  size_bytes: number;
  tweets: number;
  users: number;
  oldest_fetch: number | null;
  newest_fetch: number | null;
  api_calls: number;
  api_records: number;
  api_credits: number;
  cache_hits: number;
  cache_records: number;
  saved_credits: number;
  by_op: Array<{ op: string; kind: FetchKind; calls: number; records: number; credits: number }>;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Both channels' timestamp formats parse: twitterapi.io sends
 * "Thu Sep 10 15:44:27 +0000 2026", the official v2 adapter sends ISO 8601.
 * An unparseable value stores NULL rather than 0 — epoch 0 would sort as
 * "January 1970" and quietly poison every "newest first" query.
 */
function epochOf(raw: unknown): number | null {
  const s = asStr(raw);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function fingerprint(op: string, params: unknown): string {
  return createHash("sha256").update(op + " " + JSON.stringify(params ?? null)).digest("hex").slice(0, 16);
}

export class CacheStore {
  readonly path: string;
  private db: Database;

  private constructor(db: Database, path: string) {
    this.db = db;
    this.path = path;
  }

  /**
   * Open (creating if needed) and verify the file really is our database.
   *
   * Nothing here is caught-and-defaulted. A permission error, a truncated file,
   * or a schema from a future version all throw, because the alternative —
   * degrading to "cache returned nothing" — is indistinguishable from "the API
   * returned nothing", which is the single worst failure mode this layer could
   * have.
   */
  static open(pathOverride?: string): CacheStore {
    const path = pathOverride ? resolve(pathOverride.replace(/^~/, homedir())) : defaultCachePath();
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (err) {
      throw new Error("cache: cannot create directory for " + path + ": " + (err as Error).message);
    }

    let db: Database;
    try {
      db = new Database(path, { create: true });
      // Touch the header before doing anything else: `new Database` is lazy, so
      // a corrupt or unreadable file only surfaces on first read.
      db.query("PRAGMA user_version").get();
    } catch (err) {
      throw new Error(
        "cache: " + path + " is not a usable SQLite database (" + (err as Error).message + "). " +
          "Fix or delete the file, or pass --no-cache to bypass the cache entirely."
      );
    }

    const store = new CacheStore(db, path);
    store.migrate();
    return store;
  }

  private migrate(): void {
    const row = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    const version = row?.user_version ?? 0;
    if (version > SCHEMA_VERSION) {
      throw new Error(
        "cache: " + this.path + " has schema version " + version + ", this build understands " +
          SCHEMA_VERSION + ". Refusing to touch it — an older binary writing a newer schema loses data silently."
      );
    }

    this.db.run("PRAGMA journal_mode = WAL");
    // The MCP server process and the CLI share this file; wait instead of
    // failing the read when the other one is mid-write.
    this.db.run("PRAGMA busy_timeout = 5000");

    if (version === SCHEMA_VERSION) return;

    this.db.run(SCHEMA_SQL);
    this.db.run("PRAGMA user_version = " + SCHEMA_VERSION);
  }

  close(): void {
    this.db.close();
  }

  // --- tweets --------------------------------------------------------------

  /**
   * Metrics move (likes and views only ever go up), text does not. So a row is
   * "fresh" for `freshWithin` seconds and then becomes re-fetchable — the cache
   * is a spend optimiser, not a snapshot archive, and a caller asking for
   * engagement numbers must be able to get current ones.
   */
  lookupTweets(ids: string[], freshWithin: number): TweetLookup {
    const hits: CachedRecord[] = [];
    const needFetch: string[] = [];
    if (ids.length === 0) return { hits, needFetch };

    const cutoff = now() - freshWithin;
    const stmt = this.db.query<{ id: string; json: string; fetched_at: number }, [string]>(
      "SELECT id, json, fetched_at FROM tweets WHERE id = ?"
    );

    for (const id of ids) {
      const row = stmt.get(id);
      if (!row || row.fetched_at < cutoff) {
        needFetch.push(id);
        continue;
      }
      hits.push({ id: row.id, value: this.parseRow(row.json, "tweet " + id), fetched_at: row.fetched_at });
    }
    return { hits, needFetch };
  }

  /**
   * Which of these ids are already stored, at any age.
   *
   * Distinct from `lookupTweets`: that answers "can I serve this without
   * paying", this answers "have I seen it before" — which is what makes
   * "new records this run" a real number instead of a guess.
   */
  existingIds(ids: string[]): Set<string> {
    const found = new Set<string>();
    if (ids.length === 0) return found;
    const stmt = this.db.query<{ id: string }, [string]>("SELECT id FROM tweets WHERE id = ?");
    for (const id of ids) {
      if (stmt.get(id)) found.add(id);
    }
    return found;
  }

  /**
   * A row whose JSON will not parse is a corrupted store, not an empty result.
   * Returning `null` here would hand the caller a tweet-shaped hole.
   */
  private parseRow(json: string, what: string): unknown {
    try {
      return JSON.parse(json);
    } catch (err) {
      throw new Error(
        "cache: " + what + " is corrupt in " + this.path + " (" + (err as Error).message + "). " +
          "Delete the file to rebuild, or pass --no-cache to bypass."
      );
    }
  }

  /** Idempotent: re-writing the same tweet refreshes metrics and `fetched_at`. */
  upsertTweets(tweets: unknown[], source: string): UpsertResult {
    const stmt = this.db.prepare(UPSERT_TWEET_SQL);
    const ts = now();
    let written = 0;
    let skipped = 0;

    const run = this.db.transaction((rows: unknown[]) => {
      for (const raw of rows) {
        const t = asObj(raw);
        const id = t ? asStr(t.id) : null;
        if (!t || !id) {
          skipped++;
          continue;
        }
        const author = asObj(t.author);
        const handle = author ? asStr(author.userName) : null;
        stmt.run(
          id,
          author ? asStr(author.id) : null,
          handle ? handle.toLowerCase() : null,
          asStr(t.createdAt),
          epochOf(t.createdAt),
          asNum(t.likeCount),
          asNum(t.retweetCount),
          asNum(t.replyCount),
          asNum(t.quoteCount),
          asNum(t.viewCount),
          asNum(t.bookmarkCount),
          asStr(t.lang),
          t.isReply === true ? 1 : 0,
          asStr(t.conversationId),
          asStr(t.text),
          JSON.stringify(t),
          source,
          ts
        );
        written++;
      }
    });

    run(tweets);
    return { written, skipped };
  }

  /** Newest tweet already stored for an author — the incremental watermark. */
  newestForAuthor(username: string): { id: string; at: number } | null {
    const row = this.db
      .query<{ id: string; created_at_epoch: number }, [string]>(
        "SELECT id, created_at_epoch FROM tweets WHERE author_username = ? AND created_at_epoch IS NOT NULL ORDER BY created_at_epoch DESC LIMIT 1"
      )
      .get(username.replace(/^@/, "").toLowerCase());
    return row ? { id: row.id, at: row.created_at_epoch } : null;
  }

  countTweetsForAuthor(username: string): number {
    const row = this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tweets WHERE author_username = ?")
      .get(username.replace(/^@/, "").toLowerCase());
    return row?.n ?? 0;
  }

  // --- users ---------------------------------------------------------------

  lookupUser(handle: string, freshWithin: number): CachedRecord | null {
    const key = handle.replace(/^@/, "").toLowerCase();
    const row = this.db
      .query<{ id: string; json: string; fetched_at: number }, [string]>(
        "SELECT id, json, fetched_at FROM users WHERE username = ?"
      )
      .get(key);
    if (!row || row.fetched_at < now() - freshWithin) return null;
    return { id: row.id, value: this.parseRow(row.json, "user @" + key), fetched_at: row.fetched_at };
  }

  /**
   * Numeric id for a handle, at any age. Ids never change for an account, so
   * freshness does not apply — this is what saves SocialData's id-addressed
   * endpoints (followers, timeline) a paid profile lookup per call.
   */
  userIdFor(handle: string): string | null {
    const key = handle.replace(/^@/, "").toLowerCase();
    return this.db.query<{ id: string }, [string]>("SELECT id FROM users WHERE username = ?").get(key)?.id ?? null;
  }

  upsertUsers(users: unknown[], source: string): UpsertResult {
    const stmt = this.db.prepare(UPSERT_USER_SQL);
    const ts = now();
    let written = 0;
    let skipped = 0;

    const run = this.db.transaction((rows: unknown[]) => {
      for (const raw of rows) {
        const u = asObj(raw);
        const id = u ? asStr(u.id) : null;
        const username = u ? asStr(u.userName) ?? asStr(u.screen_name) : null;
        // Both keys are load-bearing: `id` is the primary key and `username` is
        // the unique lookup path, so a record missing either cannot be stored
        // without risking a collision on the other.
        if (!u || !id || !username) {
          skipped++;
          continue;
        }
        stmt.run(
          id,
          username.toLowerCase(),
          asStr(u.name),
          asNum(u.followers),
          asNum(u.following),
          u.isVerified === true ? 1 : 0,
          u.isBlueVerified === true ? 1 : 0,
          asStr(u.description),
          JSON.stringify(u),
          source,
          ts
        );
        written++;
      }
    });

    run(users);
    return { written, skipped };
  }

  // --- accounting ----------------------------------------------------------

  /**
   * Append-only spend ledger. `kind='api'` rows are money spent; `kind='cache_hit'`
   * rows are money *not* spent, valued at what re-fetching those records would
   * cost **right now** (i.e. on whichever channel would serve the retry — not
   * on whichever one originally filled the row). Valuing at the original
   * channel would let a single fallback read inflate the savings figure 33x.
   * `xdata cache stats` reads both kinds.
   */
  logFetch(entry: FetchLogEntry): void {
    this.db.run(
      "INSERT INTO fetch_log (at, op, fingerprint, records, credits, channel, kind) VALUES (?,?,?,?,?,?,?)",
      [now(), entry.op, fingerprint(entry.op, entry.params), entry.records, entry.credits, entry.channel, entry.kind]
    );
  }

  stats(): StoreStats {
    const one = <T>(sql: string): T | null => this.db.query<T, []>(sql).get();

    const tweets = one<{ n: number }>("SELECT COUNT(*) AS n FROM tweets")?.n ?? 0;
    const users = one<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n ?? 0;
    const span = one<{ lo: number | null; hi: number | null }>(
      "SELECT MIN(fetched_at) AS lo, MAX(fetched_at) AS hi FROM (SELECT fetched_at FROM tweets UNION ALL SELECT fetched_at FROM users)"
    );

    const agg = (kind: FetchKind) =>
      this.db
        .query<{ calls: number; records: number; credits: number }, [string]>(
          "SELECT COUNT(*) AS calls, COALESCE(SUM(records),0) AS records, COALESCE(SUM(credits),0) AS credits FROM fetch_log WHERE kind = ?"
        )
        .get(kind) ?? { calls: 0, records: 0, credits: 0 };

    const api = agg("api");
    const cached = agg("cache_hit");

    const by_op = this.db
      .query<{ op: string; kind: FetchKind; calls: number; records: number; credits: number }, []>(
        "SELECT op, kind, COUNT(*) AS calls, SUM(records) AS records, SUM(credits) AS credits FROM fetch_log GROUP BY op, kind ORDER BY credits DESC"
      )
      .all();

    let size_bytes = 0;
    const page = one<{ page_count: number }>("PRAGMA page_count");
    const psize = one<{ page_size: number }>("PRAGMA page_size");
    if (page && psize) size_bytes = page.page_count * psize.page_size;

    return {
      path: this.path,
      size_bytes,
      tweets,
      users,
      oldest_fetch: span?.lo ?? null,
      newest_fetch: span?.hi ?? null,
      api_calls: api.calls,
      api_records: api.records,
      api_credits: api.credits,
      cache_hits: cached.calls,
      cache_records: cached.records,
      saved_credits: cached.credits,
      by_op,
    };
  }

  /**
   * Drop cached *records* older than `olderThan` seconds. The fetch_log is left
   * alone on purpose: it is the spend ledger, and pruning it would silently
   * reset the "how much has this saved" answer to zero.
   */
  gc(olderThan: number): { tweets: number; users: number } {
    const cutoff = now() - olderThan;
    // Inclusive bound so `--older-than 0` really means "all of it". With a
    // strict `<`, rows written in the current second survive and the command
    // reports a partial delete as if it had finished the job.
    const t = this.db.run("DELETE FROM tweets WHERE fetched_at <= ?", [cutoff]);
    const u = this.db.run("DELETE FROM users WHERE fetched_at <= ?", [cutoff]);
    return { tweets: t.changes, users: u.changes };
  }

  // --- cookie channel daily budget ----------------------------------------

  /**
   * Requests the cookie channel has sent on `day` (UTC, YYYY-MM-DD).
   *
   * Lives here rather than in memory because each `xdata` run is its own
   * process: an in-memory counter would reset on every command and the cap
   * would cap nothing. The MCP server and the CLI share this file, so the
   * count is per account per day across both.
   */
  cookieBudgetUsed(day: string): number {
    return this.db.query<{ used: number }, [string]>("SELECT used FROM cookie_budget WHERE day = ?").get(day)?.used ?? 0;
  }

  /**
   * Take one request from the budget, atomically. Returns false — and changes
   * nothing — when `limit` is already reached, so two processes racing for the
   * last slot cannot both get it.
   */
  consumeCookieBudget(day: string, limit: number): { ok: boolean; used: number } {
    if (limit <= 0) return { ok: false, used: this.cookieBudgetUsed(day) };
    const r = this.db.run(
      "INSERT INTO cookie_budget (day, used) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET used = used + 1 WHERE used < ?",
      [day, limit]
    );
    return { ok: r.changes === 1, used: this.cookieBudgetUsed(day) };
  }

  // --- incremental sync state ---------------------------------------------

  getSyncState(key: string): SyncState | null {
    return (
      this.db
        .query<SyncState, [string]>(
          "SELECT key, newest_id, newest_at, cursor, updated_at, runs FROM sync_state WHERE key = ?"
        )
        .get(key) ?? null
    );
  }

  setSyncState(
    key: string,
    patch: { newest_id?: string | null; newest_at?: number | null; cursor?: string | null }
  ): void {
    const prev = this.getSyncState(key);
    this.db.run(
      "INSERT INTO sync_state (key, newest_id, newest_at, cursor, updated_at, runs) VALUES (?,?,?,?,?,?) " +
        "ON CONFLICT(key) DO UPDATE SET newest_id = excluded.newest_id, newest_at = excluded.newest_at, " +
        "cursor = excluded.cursor, updated_at = excluded.updated_at, runs = excluded.runs",
      [
        key,
        patch.newest_id !== undefined ? patch.newest_id : prev?.newest_id ?? null,
        patch.newest_at !== undefined ? patch.newest_at : prev?.newest_at ?? null,
        patch.cursor !== undefined ? patch.cursor : prev?.cursor ?? null,
        now(),
        (prev?.runs ?? 0) + 1,
      ]
    );
  }

  listSyncState(): SyncState[] {
    return this.db
      .query<SyncState, []>(
        "SELECT key, newest_id, newest_at, cursor, updated_at, runs FROM sync_state ORDER BY updated_at DESC"
      )
      .all();
  }
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS tweets (
    id               TEXT PRIMARY KEY,
    author_id        TEXT,
    author_username  TEXT,
    created_at       TEXT,
    created_at_epoch INTEGER,
    like_count       INTEGER,
    retweet_count    INTEGER,
    reply_count      INTEGER,
    quote_count      INTEGER,
    view_count       INTEGER,
    bookmark_count   INTEGER,
    lang             TEXT,
    is_reply         INTEGER,
    conversation_id  TEXT,
    text             TEXT,
    json             TEXT NOT NULL,
    source           TEXT,
    fetched_at       INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tweets_author  ON tweets(author_username);
  CREATE INDEX IF NOT EXISTS tweets_created ON tweets(created_at_epoch DESC);
  CREATE INDEX IF NOT EXISTS tweets_fetched ON tweets(fetched_at);

  CREATE TABLE IF NOT EXISTS users (
    id                TEXT PRIMARY KEY,
    username          TEXT NOT NULL,
    name              TEXT,
    followers         INTEGER,
    following         INTEGER,
    is_verified       INTEGER,
    is_blue_verified  INTEGER,
    description       TEXT,
    json              TEXT NOT NULL,
    source            TEXT,
    fetched_at        INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(username);
  CREATE INDEX IF NOT EXISTS users_fetched ON users(fetched_at);

  CREATE TABLE IF NOT EXISTS fetch_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER NOT NULL,
    op          TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    records     INTEGER NOT NULL,
    credits     INTEGER NOT NULL,
    channel     TEXT NOT NULL,
    kind        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS fetch_log_at   ON fetch_log(at);
  CREATE INDEX IF NOT EXISTS fetch_log_kind ON fetch_log(kind);

  CREATE TABLE IF NOT EXISTS cookie_budget (
    day  TEXT PRIMARY KEY,
    used INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    key        TEXT PRIMARY KEY,
    newest_id  TEXT,
    newest_at  INTEGER,
    cursor     TEXT,
    updated_at INTEGER NOT NULL,
    runs       INTEGER NOT NULL DEFAULT 0
  );
`;

const UPSERT_TWEET_SQL = `
  INSERT INTO tweets (
    id, author_id, author_username, created_at, created_at_epoch,
    like_count, retweet_count, reply_count, quote_count, view_count, bookmark_count,
    lang, is_reply, conversation_id, text, json, source, fetched_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    author_id        = excluded.author_id,
    author_username  = excluded.author_username,
    created_at       = excluded.created_at,
    created_at_epoch = excluded.created_at_epoch,
    like_count       = excluded.like_count,
    retweet_count    = excluded.retweet_count,
    reply_count      = excluded.reply_count,
    quote_count      = excluded.quote_count,
    view_count       = excluded.view_count,
    bookmark_count   = excluded.bookmark_count,
    lang             = excluded.lang,
    is_reply         = excluded.is_reply,
    conversation_id  = excluded.conversation_id,
    text             = excluded.text,
    json             = excluded.json,
    source           = excluded.source,
    fetched_at       = excluded.fetched_at
`;

const UPSERT_USER_SQL = `
  INSERT INTO users (
    id, username, name, followers, following,
    is_verified, is_blue_verified, description, json, source, fetched_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    username         = excluded.username,
    name             = excluded.name,
    followers        = excluded.followers,
    following        = excluded.following,
    is_verified      = excluded.is_verified,
    is_blue_verified = excluded.is_blue_verified,
    description      = excluded.description,
    json             = excluded.json,
    source           = excluded.source,
    fetched_at       = excluded.fetched_at
`;
