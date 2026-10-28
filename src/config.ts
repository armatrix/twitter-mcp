import { readFileSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";

/**
 * Primary read provider (twitterapi.io). Cleared 26-07-20 when its credits ran
 * out, re-keyed 26-09-10. Absent or empty `api_key` is legal — `ReaderClient`
 * then serves every read from the official API and labels each response as a
 * fallback, so a missing key degrades cost, never capability.
 */
export interface ReaderConfig {
  provider: string;
  api_key: string;
}

/**
 * OAuth 2.0 App-Only bearer for the v2 endpoints that refuse OAuth 1.0a user
 * context — counts, location trends, usage, filtered stream. Derivable from the
 * writer consumer key/secret via `POST /oauth2/token` (grant_type=client_credentials),
 * so it needs no separate app registration.
 */
export interface OfficialAppConfig {
  bearer: string;
  note?: string;
}

export interface WriterConfig {
  provider: "twitter-official";
  api_key: string;
  api_secret_key: string;
  access_token: string;
  access_token_secret: string;
}

export interface CookieConfig {
  ct0: string;
  auth_token: string;
}

export interface DefaultsConfig {
  timeline_count: number;
  search_count: number;
  dm_count?: number;
}

export interface Config {
  reader?: ReaderConfig;
  official?: OfficialAppConfig;
  writer: WriterConfig;
  cookie?: CookieConfig;
  defaults: DefaultsConfig;
}

export function loadConfig(configPath?: string): Config {
  const path = configPath
    ? resolve(configPath.replace(/^~/, homedir()))
    : resolve(homedir(), ".twitter-mcp", "config.json");

  const raw = readFileSync(path, "utf-8");
  return JSON.parse(raw) as Config;
}
