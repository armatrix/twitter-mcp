/**
 * Smoke test: fetch For You + Following feed via CookieClient, inspect raw shape.
 * Run: bun scripts/smoke-feed.ts
 */
import { loadConfig } from "../src/config.js";
import { CookieClient } from "../src/clients/cookie.js";

const config = loadConfig(`${process.env.HOME}/.twitter-mcp/config.json`);
if (!config.cookie) {
  console.error("No cookie config — abort");
  process.exit(1);
}

const cookie = new CookieClient(config.cookie);

console.error("--- For You feed (3 tweets, normalized) ---");
const fyp = await cookie.fetchForYouFeed({ count: 3 });
console.log(JSON.stringify(fyp, null, 2));

console.error("\n--- Following feed (3 tweets, normalized) ---");
const fol = await cookie.fetchFollowingFeed({ count: 3 });
console.log(JSON.stringify(fol, null, 2));

console.error(
  `\n--- Summary ---\nFYP tweets: ${fyp.tweets.length}\nFollowing tweets: ${fol.tweets.length}`,
);
if (fyp.tweets.length > 0) {
  const t = fyp.tweets[0];
  console.error(`FYP[0]: @${t.author.userName} (${t.author.followers}f) — ${t.likeCount}L/${t.viewCount}v — "${t.text.slice(0, 80)}..."`);
  console.error(`Top-level keys: ${Object.keys(t).join(", ")}`);
}
