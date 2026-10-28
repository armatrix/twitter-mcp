// Article reads are twitterapi.io-only (X API v2 has no equivalent). Dead 26-07-20
// through 26-09-10 while that provider had no credits; working again since re-keying.
/**
 * Smoke test: render an X Article as Markdown via ReaderClient.getArticleMarkdown.
 * Usage: bun scripts/smoke-article.ts <tweet_id>
 */
import { loadConfig } from "../src/config.js";
import { ReaderClient } from "../src/clients/reader.js";

const config = loadConfig(`${process.env.HOME}/.twitter-mcp/config.json`);
const reader = new ReaderClient(config);

const id = process.argv[2];
if (!id) {
  console.error("Usage: bun scripts/smoke-article.ts <tweet_id>");
  process.exit(1);
}

const md = await reader.getArticleMarkdown(id);
console.log(md);
