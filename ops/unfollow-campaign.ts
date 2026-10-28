/**
 * Unfollow campaign — fixes following/follower ratio safely.
 *
 * Pulls following + followers via the cookie Scraper, computes non-mutuals
 * (you follow them, they don't follow back), subtracts a keep-list derived
 * from PKM WATCHLIST.md, and unfollows the rest in paced daily batches.
 *
 * agent-twitter-client has followUser but no unfollow, so we implement the
 * mirror endpoint friendships/destroy.json here (same auth path as followUser).
 * We do NOT gate on isLoggedIn() — that probes a removed X endpoint and is a
 * hard false-negative (see ~/.twitter-mcp/PATCH-bearer-token.md).
 *
 * Usage (run from /Users/aaron/ai/twitter-mcp so node_modules resolves):
 *   bun run ops/unfollow-campaign.ts build         # pull lists, compute queue
 *   bun run ops/unfollow-campaign.ts run [N=100]    # unfollow next N (paced)
 *   bun run ops/unfollow-campaign.ts status         # show progress (no network)
 *   bun run ops/unfollow-campaign.ts probe          # non-destructive endpoint check
 */
import { Scraper } from "agent-twitter-client";
import { readFileSync, writeFileSync, existsSync } from "fs";

const ME = "defi88888888";
const CONFIG = "/Users/aaron/.twitter-mcp/config.json";
const WATCHLIST = "/Users/aaron/PKM/40-Publish/social-ops/WATCHLIST.md";
const QUEUE = "/Users/aaron/.twitter-mcp/unfollow-queue.json";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// deterministic-ish jitter without Math.random (varies by call index)
const jitter = (i: number, base: number, span: number) =>
  base + ((i * 7919) % span);

async function makeScraper(): Promise<Scraper> {
  const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
  const { ct0, auth_token } = cfg.cookie;
  const s = new Scraper();
  await s.setCookies([
    `auth_token=${auth_token}; Domain=.twitter.com; Path=/; Secure; HttpOnly`,
    `ct0=${ct0}; Domain=.twitter.com; Path=/; Secure`,
  ]);
  return s;
}

function keepSet(): Set<string> {
  const txt = readFileSync(WATCHLIST, "utf8");
  const handles = (txt.match(/@[A-Za-z0-9_]{2,15}/g) ?? []).map((h) =>
    h.slice(1).toLowerCase(),
  );
  const keep = new Set(handles);
  keep.add(ME.toLowerCase());
  return keep;
}

async function unfollowById(s: Scraper, userId: string): Promise<void> {
  // mirror of relationships.ts followUser, endpoint swapped to destroy
  const auth = (s as any).auth;
  const { Headers } = await import("headers-polyfill");
  const url = "https://api.twitter.com/1.1/friendships/destroy.json";
  const headers = new Headers({
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Twitter-Active-User": "yes",
    "X-Twitter-Auth-Type": "OAuth2Session",
    "X-Twitter-Client-Language": "en",
  });
  await auth.installTo(headers, url); // sets Authorization (patched bearer) + csrf
  const body = new URLSearchParams({
    user_id: userId,
    include_profile_interstitial_type: "1",
    skip_status: "true",
  }).toString();
  const res = await auth.fetch(url, {
    method: "POST",
    headers,
    body,
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`${res.status} ${t.slice(0, 140)}`);
  }
}

async function build() {
  const s = await makeScraper();
  const myId = await s.getUserIdByScreenName(ME);
  console.error(`me id=${myId}`);

  const following: { userId: string; username: string }[] = [];
  try {
    for await (const p of s.getFollowing(myId, 6000)) {
      if (p.userId && p.username)
        following.push({ userId: p.userId, username: p.username });
      if (following.length % 200 === 0)
        console.error(`  following pulled: ${following.length}`);
    }
  } catch (e) {
    console.error(`following pull stopped at ${following.length}: ${String(e).slice(0, 120)}`);
  }
  console.error(`following total: ${following.length}`);

  const followers = new Set<string>();
  try {
    for await (const p of s.getFollowers(myId, 2000)) {
      if (p.username) followers.add(p.username.toLowerCase());
      if (followers.size % 200 === 0)
        console.error(`  followers pulled: ${followers.size}`);
    }
  } catch (e) {
    console.error(`followers pull stopped at ${followers.size}: ${String(e).slice(0, 120)}`);
  }
  console.error(`followers total: ${followers.size}`);

  const keep = keepSet();
  const queue = following.filter(
    (f) =>
      !followers.has(f.username.toLowerCase()) &&
      !keep.has(f.username.toLowerCase()),
  );

  const state = {
    built_at_note: "stamp externally",
    following_count: following.length,
    followers_count: followers.size,
    keep_count: keep.size,
    mutual_or_keep_kept: following.length - queue.length,
    remaining: queue,
    done: [] as { userId: string; username: string }[],
    failed: [] as { username: string; err: string }[],
  };
  writeFileSync(QUEUE, JSON.stringify(state, null, 2));
  console.error(
    `\nQUEUE BUILT: following=${following.length} followers=${followers.size} ` +
      `keep=${keep.size} -> unfollow_queue=${queue.length}`,
  );
}

function loadQueue() {
  if (!existsSync(QUEUE)) throw new Error("no queue — run build first");
  return JSON.parse(readFileSync(QUEUE, "utf8"));
}

async function run(n: number) {
  const s = await makeScraper();
  const q = loadQueue();
  const batch = q.remaining.slice(0, n);
  console.error(`running unfollow batch: ${batch.length} (remaining ${q.remaining.length})`);
  let ok = 0;
  for (let i = 0; i < batch.length; i++) {
    const t = batch[i];
    try {
      await unfollowById(s, t.userId);
      q.done.push(t);
      ok++;
      console.error(`  [${i + 1}/${batch.length}] unfollowed @${t.username}`);
    } catch (e) {
      q.failed.push({ username: t.username, err: String(e).slice(0, 120) });
      console.error(`  [${i + 1}/${batch.length}] FAIL @${t.username}: ${String(e).slice(0, 100)}`);
    }
    // remove from remaining regardless (failed go to failed[])
    q.remaining = q.remaining.filter((x: any) => x.userId !== t.userId);
    writeFileSync(QUEUE, JSON.stringify(q, null, 2));
    if (i < batch.length - 1) await sleep(jitter(i, 22000, 26000)); // 22-48s
  }
  console.error(`\nbatch done: ok=${ok} failed=${batch.length - ok} remaining=${q.remaining.length}`);
}

function status() {
  const q = loadQueue();
  console.error(
    `following=${q.following_count} followers=${q.followers_count} keep=${q.keep_count}\n` +
      `unfollow done=${q.done.length} remaining=${q.remaining.length} failed=${q.failed.length}`,
  );
}

async function probe() {
  // non-destructive: hit destroy.json with an invalid user_id; auth-OK if we do
  // NOT get code 32 (we expect a 'not found'/'cannot' style error instead).
  const s = await makeScraper();
  try {
    await unfollowById(s, "1");
    console.error("probe: unexpected success on user_id=1");
  } catch (e) {
    const msg = String(e);
    if (msg.includes("code\":32") || msg.includes(" 401"))
      console.error(`probe: AUTH STILL BROKEN -> ${msg.slice(0, 160)}`);
    else console.error(`probe: endpoint+auth OK (non-32 error as expected) -> ${msg.slice(0, 160)}`);
  }
}

const cmd = process.argv[2];
const arg = parseInt(process.argv[3] ?? "100", 10);
if (cmd === "build") await build();
else if (cmd === "run") await run(isNaN(arg) ? 100 : arg);
else if (cmd === "status") status();
else if (cmd === "probe") await probe();
else console.error("usage: build | run [N] | status | probe");
process.exit(0);
