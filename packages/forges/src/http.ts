import { createHash } from "node:crypto";
import { createOutboundTransport } from "@agentrail/net/outbound-transport";
import type { ForgeBinding, ForgeCommit, ForgeIdentity } from "./contract.ts";

export type JsonObject = Record<string, unknown>;
export type ForgeConnection = {
  binding: ForgeBinding;
  credential: (signal?: AbortSignal) => string | Promise<string>;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  /** Maximum JSON response body size in bytes (default 8 MiB). */
  maxResponseBytes?: number;
};

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const INITIAL_BUFFER_BYTES = 4096;

export function resolveMaxResponseBytes(limit = DEFAULT_MAX_RESPONSE_BYTES): number {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw Error("maxResponseBytes must be a positive integer");
  }
  return limit;
}

/** Reads and parses at most `limit` bytes of JSON, cancelling stalled or oversized streams promptly. */
export async function readForgeJson(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    // Start cancellation without awaiting so cloned responses never hang waiting on sibling branches.
    void response.body?.cancel().catch(() => {});
    throw Error(`Forge response exceeded ${limit} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) return JSON.parse("");
  let buffer = new Uint8Array(Math.min(limit, INITIAL_BUFFER_BYTES));
  let size = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const nextSize = size + value.byteLength;
      if (nextSize > limit) {
        void reader.cancel().catch(() => {});
        throw Error(`Forge response exceeded ${limit} bytes`);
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
    signal?.removeEventListener("abort", onAbort);
  }
  return JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
}

export class ForgeHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Forge request failed (HTTP ${status})`);
    this.status = status;
  }
}

export function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid forge object");
  return value as JsonObject;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw Error("Invalid forge list");
  return value;
}
export function str(value: unknown): string {
  if (typeof value !== "string" || !value) throw Error("Invalid forge string");
  return value;
}
export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
export function positiveId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw Error("Invalid forge object number");
  return value;
}
export function sha(value: unknown): string {
  const parsed = str(value);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed)) throw Error("Invalid forge commit SHA");
  return parsed;
}
export function uuid(value: unknown): string {
  const parsed = str(value).toLowerCase();
  if (!/^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/.test(parsed))
    throw Error("Invalid Bitbucket UUID");
  return parsed;
}
export function digest(...parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export const statusKey = (run: string, stage: string) => `ar-${digest(run, stage).slice(0, 37)}`;
export const effectMarker = (run: string, key: string) =>
  `<!-- factory:effect ${digest(run, key)} -->`;
export function identityKey(identity: ForgeIdentity): string {
  switch (identity.kind) {
    case "gitlab":
      return `user:gitlab/${encodeURIComponent(identity.origin)}/${identity.userId}`;
    case "bitbucket":
      return `user:bitbucket/${identity.accountUuid.replace(/^\{|\}$/g, "").toLowerCase()}`;
    case "azure_devops":
      return `user:azure_devops/${encodeURIComponent(identity.origin)}/${identity.userId}`;
    case "forgejo":
      return `user:forgejo/${encodeURIComponent(identity.origin)}/${identity.userId}`;
  }
}
export function unresolvedCommitters(
  commits: readonly ForgeCommit[],
  isMapped: (actor: ForgeIdentity) => boolean = () => false,
) {
  return commits
    .filter((commit) => !commit.committer || !isMapped(commit.committer))
    .map((commit) => ({
      commit: commit.sha,
      kind: "unresolved" as const,
      excluding: true as const,
    }));
}
export function normalizedTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value.replace(/ UTC$/, "Z").replace(" ", "T"));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export function bind(binding: ForgeBinding): Readonly<ForgeBinding> {
  const url = new URL(binding.origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== url.href.replace(/\/$/, "") ||
    !binding.repoId ||
    !binding.repo ||
    !binding.sourceId ||
    !binding.tenantId ||
    !binding.teamId ||
    !binding.projectId
  )
    throw Error("Invalid forge binding");
  return Object.freeze({ ...binding, origin: url.origin });
}

type RequestOptions = {
  method?: string;
  body?: JsonObject;
  signal?: AbortSignal | undefined;
  etag?: string | undefined;
};
export type ForgePage = { items: JsonObject[]; next?: string; etag?: string; unchanged?: true };
export function http(
  options: ForgeConnection,
  urlRoot: string,
  auth: "PRIVATE-TOKEN" | "Authorization",
) {
  const root = new URL(urlRoot);
  const fetcher = options.fetch ?? createOutboundTransport();
  const maxResponseBytes = resolveMaxResponseBytes(options.maxResponseBytes);
  async function request(path: string, params: RequestOptions = {}, pinnedPath?: string) {
    const url = new URL(path, root);
    if (
      url.origin !== root.origin ||
      url.username ||
      url.password ||
      url.hash ||
      (url.pathname !== root.pathname.slice(0, -1) && !url.pathname.startsWith(root.pathname)) ||
      (pinnedPath !== undefined && url.pathname !== pinnedPath)
    )
      throw Error("Forge request escaped its bound repository or collection");
    const token = await options.credential(params.signal);
    if (!token) throw Error("Missing forge credential");
    const response = await fetcher(url, {
      method: params.method ?? "GET",
      headers: {
        accept: "application/json",
        [auth]: auth === "Authorization" ? `Bearer ${token}` : token,
        ...(params.body && { "content-type": "application/json" }),
        ...(params.etag && { "if-none-match": params.etag }),
      },
      ...(params.signal && { signal: params.signal }),
      ...(params.body && { body: JSON.stringify(params.body) }),
      redirect: "error",
    });
    if (!response.ok && !(response.status === 304 && params.etag)) {
      void response.body?.cancel().catch(() => {});
      throw new ForgeHttpError(response.status);
    }
    return { response, url };
  }
  async function data(path: string, params?: RequestOptions) {
    const { response } = await request(path, params);
    return object(await readForgeJson(response, maxResponseBytes, params?.signal));
  }
  async function page(
    path: string,
    params: RequestOptions = {},
    pinnedPath?: string,
  ): Promise<ForgePage> {
    const { response, url } = await request(path, params, pinnedPath);
    if (response.status === 304) {
      void response.body?.cancel().catch(() => {});
      return { items: [], unchanged: true };
    }
    const payload: unknown = await readForgeJson(response, maxResponseBytes, params.signal);
    const etag = response.headers.get("etag");
    let next: string | undefined;
    if (auth === "PRIVATE-TOKEN") {
      const nextPage = response.headers.get("x-next-page");
      if (nextPage) {
        if (!/^[1-9][0-9]*$/.test(nextPage)) throw Error("Invalid GitLab next page");
        url.searchParams.set("page", nextPage);
        next = url.href;
      } else {
        next = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      }
    } else {
      const value = object(payload).next;
      if (value != null) next = str(value);
    }
    return {
      items: array(auth === "PRIVATE-TOKEN" ? payload : object(payload).values).map(object),
      ...(next && { next: new URL(next, url).href }),
      ...(etag && { etag }),
    };
  }
  async function pages(path: string, signal?: AbortSignal) {
    const first = new URL(path, root);
    const seen = new Set<string>();
    const items: JsonObject[] = [];
    for (let next: string | undefined = first.href; next; ) {
      if (seen.has(next) || seen.size >= 1000) throw Error("Incomplete forge pagination");
      seen.add(next);
      const response = await page(next, { signal }, first.pathname);
      items.push(...response.items);
      next = response.next;
    }
    return items;
  }
  return { data, page, pages, pathname: (path: string) => new URL(path, root).pathname };
}
