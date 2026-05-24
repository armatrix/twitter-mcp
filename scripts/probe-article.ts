/**
 * Probe: what does twitterapi.io /twitter/article return?
 * Try a known X long-form article tweet ID.
 */
import { loadConfig } from "../src/config.js";
import { ReaderClient } from "../src/clients/reader.js";

const config = loadConfig(`${process.env.HOME}/.twitter-mcp/config.json`);
const reader = new ReaderClient(config.reader);

// Known X Article tweet IDs to try — first one is Karpathy's "How I use LLMs"
// (numeric IDs would be more stable, but try a few candidates)
const candidates = process.argv.slice(2);
if (candidates.length === 0) {
  console.error("Usage: bun scripts/probe-article.ts <tweet_id> [tweet_id ...]");
  process.exit(1);
}

for (const id of candidates) {
  console.error(`\n=== tweet_id ${id} ===`);
  try {
    const article = await reader.getArticle(id);
    console.log(JSON.stringify(article, null, 2));
  } catch (e) {
    console.error(`ERR: ${(e as Error).message}`);
  }
}
