import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { CountsClient } from "./clients/counts.js";
import { WriterClient } from "./clients/writer.js";
import { CookieClient } from "./clients/cookie.js";
import { registerDiscoveryTools } from "./tools/discovery.js";
import { registerWriteTools } from "./tools/write.js";

function parseArgs(): { configPath?: string } {
  const args = process.argv.slice(2);
  const configIdx = args.indexOf("-config");
  if (configIdx !== -1 && args[configIdx + 1]) {
    return { configPath: args[configIdx + 1] };
  }
  return {};
}

async function main() {
  const { configPath } = parseArgs();

  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    process.stderr.write(`Failed to load config: ${(err as Error).message}\n`);
    process.exit(1);
  }

  // This server deliberately exposes no content-read tools. Both providers bill
  // per returned record and an MCP result lands in the model's context in full —
  // one 20-post search is tens of thousands of tokens. Reads therefore go through
  // the `xdata` CLI, where output can be trimmed, piped, or written straight to
  // disk. What stays here is what MCP is actually better at: writes (confirm in
  // the conversation, act immediately) and counts/usage, whose payloads are tiny.
  // Exception: the cookie session's account-scoped reads (For You / Following
  // feeds, bookmarks) — no per-record billing, and no provider behind `xdata`'s
  // other commands can serve them.
  const counts = config.official?.bearer ? new CountsClient(config.official) : null;
  const writer = new WriterClient(config.writer);
  const cookie = config.cookie ? new CookieClient(config.cookie) : null;

  if (cookie) {
    process.stderr.write("Cookie client enabled (reply fallback active)\n");
  }
  process.stderr.write("Content reads are not exposed here — use the `xdata` CLI\n");
  if (!counts) {
    process.stderr.write("No official.bearer — counts/usage tools disabled\n");
  }

  const server = new McpServer({
    name: "twitter-mcp",
    version: "2.0.0",
  });

  registerDiscoveryTools(server, cookie, counts);
  registerWriteTools(server, writer, cookie);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.stderr.write("twitter-mcp started\n");
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err.message}\n`);
  process.exit(1);
});
