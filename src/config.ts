import { readFileSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";

/**
 * twitterapi.io. Primary read provider 26-09-10 … 26-12-19, then permanently
 * discontinued (HTTP 410 on every route). The key is still read so the channel
 * can be re-enabled by naming `twitterapi.io` in `channels.order`.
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

/**
 * SocialData (primary read channel since 26-12-20). The key may live here, in
 * `SOCIALDATA_API_KEY`, or in the local credential store
 * (`cred get socialdata SOCIALDATA_API_KEY`) — first one found wins. No key
 * anywhere is legal: the channel is skipped and reads go to the next channel.
 */
export interface SocialDataConfig {
  api_key?: string;
}

/**
 * Channel routing. `order` maps a read operation (method name, e.g.
 * `searchTweets`) — or `default` for the bulk-read group — to the channels to
 * try, in order. Env overrides: `XDATA_CHANNELS` (bulk group) and
 * `XDATA_CHANNELS_<OP>` (e.g. `XDATA_CHANNELS_SEARCH_TWEETS`), comma-separated.
 * Channel names: socialdata, x-api-v2, cookie, twitterapi.io.
 */
export interface ChannelsConfig {
  order?: Record<string, string[]>;
  /** Cookie-carrying requests allowed per UTC day (env XDATA_COOKIE_DAILY_LIMIT). Default 100. */
  cookie_daily_limit?: number;
}

export interface Config {
  /** twitterapi.io — discontinued 26-12-19; only used if named in a channel order. */
  reader?: ReaderConfig;
  socialdata?: SocialDataConfig;
  official?: OfficialAppConfig;
  writer: WriterConfig;
  cookie?: CookieConfig;
  channels?: ChannelsConfig;
  defaults: DefaultsConfig;
}

export function loadConfig(configPath?: string): Config {
  const path = configPath
    ? resolve(configPath.replace(/^~/, homedir()))
    : resolve(homedir(), ".twitter-mcp", "config.json");

  const raw = readFileSync(path, "utf-8");
  return JSON.parse(raw) as Config;
}
