/**
 * The few Slack Web API methods the app calls, over an injected `fetch`. Tokens are passed per
 * client and never appear in errors: a failure names the method and Slack's error code only.
 *
 * Methods (https://docs.slack.dev/reference/methods/): `apps.connections.open` with the
 * app-level token (`xapp-…`) as a Bearer header; `chat.postMessage`, `chat.postEphemeral` and
 * `chat.update`, `conversations.open` and `conversations.history` with the bot token.
 */

export type SlackApiResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** Slack's error code (`invalid_auth`, `ratelimited`), or `http_<status>`, or `network`. */
      error: string;
      /** From `Retry-After`, when Slack rate-limited the call. */
      retryAfterMs?: number;
    };

export type MessageRef = { channel: string; ts: string };
const DELIVERY_EVENT = "agentrail_factory_delivery";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface SlackWebApi {
  /** A fresh Socket Mode WebSocket URL. */
  openConnection(): Promise<SlackApiResult<string>>;
  postMessage(message: {
    channel: string;
    text: string;
    blocks?: unknown[];
    deliveryKey?: string;
  }): Promise<SlackApiResult<MessageRef>>;
  openDm(user: string): Promise<SlackApiResult<string>>;
  /** Find a factory delivery in the channel, from `oldest` (Unix milliseconds) onward. */
  findMessage(
    channel: string,
    deliveryKey: string,
    oldest: number,
  ): Promise<SlackApiResult<MessageRef | undefined>>;
  postEphemeral(message: {
    channel: string;
    user: string;
    text: string;
  }): Promise<SlackApiResult<void>>;
  update(message: MessageRef & { text: string; blocks?: unknown[] }): Promise<SlackApiResult<void>>;
}

export type SlackWebApiOptions = {
  /** The app-level token, for `apps.connections.open` only. */
  appToken: string;
  /** The bot token, for messages. */
  botToken: string;
  /** Default `https://slack.com/api/`. Tests point it at a fake on 127.0.0.1. */
  baseUrl?: string;
  fetch?: (url: URL, request: RequestInit) => Promise<Response>;
  /** Per-call timeout. Default 10 s. */
  timeoutMs?: number;
  /** Maximum JSON response body size in bytes (default 8 MiB). */
  maxResponseBytes?: number;
};

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const INITIAL_BUFFER_BYTES = 4096;
const TOO_LARGE = Symbol("too_large");

/**
 * Reads at most `limit` bytes of JSON under `signal`.
 * Invalid JSON returns `undefined`; oversized bodies return `TOO_LARGE`; abort/stream errors throw.
 */
async function readSlackJson(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    // Non-blocking cancel avoids waiting on a sibling branch if fetch returned a cloned Response.
    void response.body?.cancel().catch(() => {});
    return TOO_LARGE;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  let buffer = new Uint8Array(Math.min(limit, INITIAL_BUFFER_BYTES));
  let size = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const nextSize = size + value.byteLength;
      if (nextSize > limit) {
        void reader.cancel().catch(() => {});
        return TOO_LARGE;
      }
      if (nextSize > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(buffer.byteLength * 2, nextSize)));
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(value, size);
      size = nextSize;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  try {
    return JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
  } catch {
    return undefined;
  }
}

/** Error codes for which retrying with the same token can't help. */
export const PERMANENT_AUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_auth",
  "not_authed",
  "not_allowed_token_type",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_args",
]);

export function slackWebApi(options: SlackWebApiOptions): SlackWebApi {
  const base = new URL(options.baseUrl ?? "https://slack.com/api/");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const call = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw Error("maxResponseBytes must be a positive integer");
  }

  async function request(
    method: string,
    token: string,
    input: { body?: Record<string, unknown>; query?: Record<string, string> } = {},
  ): Promise<SlackApiResult<Record<string, unknown>>> {
    const { body, query } = input;
    const url = new URL(method, base);
    if (query) url.search = new URLSearchParams(query).toString();
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await call(url, {
        method: query ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": body
            ? "application/json; charset=utf-8"
            : "application/x-www-form-urlencoded",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal,
      });
    } catch {
      return { ok: false, error: "network" };
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const retryAfterMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 3600) * 1000 : undefined;
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, error: "ratelimited", ...(retryAfterMs ? { retryAfterMs } : {}) };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: `http_${response.status}`,
        ...(retryAfterMs ? { retryAfterMs } : {}),
      };
    }
    let json: unknown;
    try {
      json = await readSlackJson(response, maxResponseBytes, signal);
    } catch {
      return { ok: false, error: "network" };
    }
    if (json === TOO_LARGE) return { ok: false, error: "invalid_response" };
    const data = object(json);
    if (!data) return { ok: false, error: "invalid_response" };
    if (data.ok !== true)
      return {
        ok: false,
        error:
          typeof data.error === "string" && /^[a-z_]{1,64}$/.test(data.error)
            ? data.error
            : "unknown",
      };
    return { ok: true, value: data };
  }

  return {
    async openConnection() {
      const result = await request("apps.connections.open", options.appToken);
      if (!result.ok) return result;
      const url = result.value.url;
      return typeof url === "string" ? { ok: true, value: url } : { ok: false, error: "no_url" };
    },
    async postMessage({ deliveryKey = crypto.randomUUID(), ...message }) {
      const result = await request("chat.postMessage", options.botToken, {
        body: {
          ...message,
          metadata: { event_type: DELIVERY_EVENT, event_payload: { delivery_key: deliveryKey } },
        },
      });
      if (!result.ok) return result;
      const { channel, ts } = result.value;
      return typeof channel === "string" && typeof ts === "string"
        ? { ok: true, value: { channel, ts } }
        : { ok: false, error: "no_ts" };
    },
    async openDm(user) {
      const result = await request("conversations.open", options.botToken, {
        body: { users: user },
      });
      if (!result.ok) return result;
      const channel = object(result.value.channel)?.id;
      return typeof channel === "string" && /^D[A-Z0-9]+$/.test(channel)
        ? { ok: true, value: channel }
        : { ok: false, error: "no_dm_channel" };
    },
    async findMessage(channel, deliveryKey, oldest) {
      const query = {
        channel,
        oldest: (oldest / 1000).toFixed(3),
        include_all_metadata: "true",
      };
      let boundary: { cursor?: string; latest?: string } = {};
      // Never treat a partial history as proof of absence.
      for (let page = 0; page < 100; page++) {
        const result = await request("conversations.history", options.botToken, {
          query: { ...query, ...boundary, inclusive: boundary.latest ? "false" : "true" },
        });
        if (!result.ok) return result;
        const { messages, has_more } = result.value;
        if (!Array.isArray(messages)) break;
        let last: string | undefined;
        for (const raw of messages) {
          const message = object(raw);
          const ts = message?.ts;
          if (typeof ts !== "string" || !/^\d+(?:\.\d+)?$/.test(ts))
            return { ok: false, error: "incomplete_history" };
          last = ts;
          const metadata = object(message?.metadata);
          if (metadata?.event_type !== DELIVERY_EVENT) continue;
          const key = object(metadata.event_payload)?.delivery_key;
          if (key === deliveryKey) return { ok: true, value: { channel, ts } };
          if (typeof key !== "string") return { ok: false, error: "incomplete_history" };
        }
        const cursor = object(result.value.response_metadata)?.next_cursor;
        if (typeof cursor === "string" && cursor) {
          if (cursor === boundary.cursor) break;
          boundary = { ...boundary, cursor };
        } else if (has_more === true) {
          if (!last || (boundary.latest && Number(last) >= Number(boundary.latest))) break;
          boundary = { latest: last };
        } else {
          return { ok: true, value: undefined };
        }
      }
      return { ok: false, error: "incomplete_history" };
    },
    async postEphemeral(message) {
      const result = await request("chat.postEphemeral", options.botToken, { body: message });
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async update(message) {
      const result = await request("chat.update", options.botToken, { body: message });
      return result.ok ? { ok: true, value: undefined } : result;
    },
  };
}
