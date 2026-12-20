import type { ReadPort } from "../cache/read-port.js";

/**
 * One read channel = one way of getting X data (an HTTP provider, the logged-in
 * web session, …). `ReaderClient` walks the configured channels in order.
 *
 * A channel supports an operation iff it has the method. There are no throwing
 * "not available here" stubs: an absent method is how the router knows to skip
 * the channel without spending a request on it. That is also how the cookie
 * channel is kept off bulk reads — it simply has no `searchTweets`, so no config
 * can route a search onto Aaron's main account.
 *
 * Adding a channel = one reader file implementing this interface + one entry in
 * `channels.ts` (factory) + its name in the configured order.
 */
export interface ReadChannel extends Partial<ReadPort> {
  readonly name: ChannelName;
  /**
   * Map an error this channel threw to a channel-level failure, or null when the
   * error is about the request itself (bad id, tweet deleted, 400/404/422) — the
   * next channel would answer the same, so the router must not retry there.
   */
  classify(err: unknown): FailureKind | null;
  /** The lightest possible liveness check: at most one upstream request. */
  probe(): Promise<ProbeResult>;
}

export const CHANNEL_NAMES = ["socialdata", "x-api-v2", "cookie", "twitterapi.io"] as const;
export type ChannelName = (typeof CHANNEL_NAMES)[number];

export function isChannelName(s: string): s is ChannelName {
  return (CHANNEL_NAMES as readonly string[]).includes(s);
}

/**
 * Why a channel cannot serve right now. Every kind is a reason to try the next
 * channel; they differ only in what the user is told.
 *
 * gone     — provider shut down for good (twitterapi.io, 26-12-19: HTTP 410)
 * auth     — credentials rejected / login session expired
 * quota    — out of credits, monthly cap, or the cookie channel's daily budget
 * throttle — rate limited right now
 * down     — transport failure, 5xx, or a web query id that rotated away
 */
export type FailureKind = "gone" | "auth" | "quota" | "throttle" | "down";

/**
 * `unconfigured` — no key / no cookie in config: the channel was never built and
 * no request is sent. `disabled` — built (a key exists) but not in any order.
 */
export type ProbeState = "ok" | FailureKind | "unconfigured" | "disabled";

export interface ProbeResult {
  state: ProbeState;
  /** Short human detail: account handle, HTTP status, provider message. */
  detail: string;
}

/** Thrown by channel code that already knows what kind of failure it hit. */
export class ChannelError extends Error {
  readonly channel: string;
  readonly kind: FailureKind;
  readonly status?: number;

  constructor(channel: string, kind: FailureKind, message: string, status?: number) {
    super(message);
    this.name = "ChannelError";
    this.channel = channel;
    this.kind = kind;
    this.status = status;
  }
}

/** Human label for a probe/failure state, as `xdata status` prints it. */
export const STATE_LABEL: Record<ProbeState, string> = {
  ok: "可用",
  gone: "停服",
  auth: "未登录 / 凭证失效",
  quota: "额度耗尽",
  throttle: "限流",
  down: "故障",
  unconfigured: "无 key",
  disabled: "未启用",
};

/** Map an HTTP status to a failure kind using the conventions all providers share. */
export function kindFromStatus(status: number): FailureKind | null {
  if (status === 410) return "gone";
  if (status === 401) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "throttle";
  if (status >= 500) return "down";
  return null;
}

/**
 * Body shapes that mean "this channel is dead / out of money" whatever the
 * status code says. Matched before the status so a provider that later answers
 * 403/404 with a shutdown notice still reads as gone — while a plain
 * 404 "tweet not found" stays a request error and does not switch channels.
 */
const GONE_BODY = /service_discontinued|permanently discontinued|service (has been )?(shut ?down|terminated)/i;
const QUOTA_BODY =
  /insufficient (balance|credits|funds)|out of credits|credits? (depleted|exhausted)|CreditsDepleted|UsageCapExceeded|quota exceeded|payment required/i;

/**
 * One classifier for every HTTP provider. Returns a `ChannelError` for channel
 * failures and a plain `Error` for request errors, so `classify()` stays a
 * one-liner per channel.
 */
export function httpFailure(
  channel: ChannelName,
  what: string,
  status: number,
  body: string,
  opts: { forbiddenIsAuth?: boolean } = {}
): Error {
  const message = `${channel} ${what} failed: ${status} ${redact(body).slice(0, 300)}`;
  if (GONE_BODY.test(body)) return new ChannelError(channel, "gone", message, status);
  if (QUOTA_BODY.test(body)) return new ChannelError(channel, "quota", message, status);
  // 403 is per-provider: "key lacks permission" on SocialData, but "you may not
  // see this protected post" on X — only the caller knows which.
  if (status === 403 && opts.forbiddenIsAuth) return new ChannelError(channel, "auth", message, status);
  const kind = kindFromStatus(status);
  return kind ? new ChannelError(channel, kind, message, status) : new Error(message);
}

/** Default `classify`: typed errors carry their kind; fetch() TypeErrors mean unreachable. */
export function classifyDefault(err: unknown): FailureKind | null {
  if (err instanceof ChannelError) return err.kind;
  if (err instanceof TypeError) return "down"; // fetch() never reached the provider
  return null;
}

/** Turn a probe exception into a probe result via the channel's own classifier. */
export function probeFailure(channel: ReadChannel, err: unknown): ProbeResult {
  const kind = channel.classify(err) ?? "down";
  return { state: kind, detail: redact((err as Error)?.message ?? String(err)).slice(0, 160) };
}

/**
 * Strip anything cookie- or token-shaped from text that may end up in a log or
 * on screen. Error bodies echo request headers surprisingly often.
 */
export function redact(text: string): string {
  return text
    .replace(/(auth_token|ct0|twid|kdt|guest_id)=([^;\s"]+)/gi, "$1=***")
    .replace(/(x-csrf-token|authorization|cookie|api[_-]?key)(["']?\s*[:=]\s*["']?)(Bearer\s+)?([^"'\s,;]+)/gi, "$1$2$3***")
    .replace(/Bearer\s+[A-Za-z0-9%._\-|]{16,}/g, "Bearer ***");
}
