import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { outboundTransport } from "@agentrail/net/outbound-transport";
import type { ForgeBinding, ForgeIdentity } from "../contract.ts";
import {
  array,
  ForgeHttpError,
  type JsonObject,
  object,
  readForgeJson,
  resolveMaxResponseBytes,
  str,
} from "../http.ts";

export type ForgejoRelayRequest = {
  binding: Readonly<ForgeBinding>;
  path: string;
  method: string;
  redirect: "error";
  body?: JsonObject;
};

export type ForgejoConnection = {
  binding: ForgeBinding;
  /** Forgejo can configure the title prefixes that mark a change as draft. */
  draftPrefixes?: readonly string[];
  /** Resolve immutable provider identities against the configured directory. */
  isLinkedReviewer?: (actor: Extract<ForgeIdentity, { kind: "forgejo" }>) => boolean;
  /** Maximum JSON response body size in bytes (default 8 MiB). */
  maxResponseBytes?: number;
} & (
  | {
      transport?: { kind: "direct" };
      credential: (signal?: AbortSignal) => string | Promise<string>;
    }
  | {
      transport: {
        kind: "byo_worker_relay";
        /** Enrolled worker RPC scoped to this binding. The worker owns its Forgejo
         * credential, checks the binding and refuses redirects before returning. */
        send: (request: ForgejoRelayRequest, signal?: AbortSignal) => Promise<Response>;
      };
    }
);

export function forgejoHttp(options: ForgejoConnection, binding: Readonly<ForgeBinding>) {
  const origin = new URL(binding.origin);
  const transport = options.transport;
  if (transport?.kind !== "byo_worker_relay" && !allowedOutboundUrl(origin))
    throw Error("Forgejo outbound destination refused");
  const parts = binding.repo.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..") ||
    !/^[1-9][0-9]*$/.test(binding.repoId)
  )
    throw Error("Invalid Forgejo repository binding");
  const repoPath = `/api/v1/repos/${binding.repo}`;
  const maxResponseBytes = resolveMaxResponseBytes(options.maxResponseBytes);

  async function openRequest(
    path: string,
    signal?: AbortSignal,
    method = "GET",
    body?: JsonObject,
  ) {
    signal?.throwIfAborted();
    const url = new URL(path ? `${repoPath}/${path}` : repoPath, origin);
    if (
      url.origin !== origin.origin ||
      url.hash ||
      (url.pathname !== repoPath && !url.pathname.startsWith(`${repoPath}/`))
    )
      throw Error("Forgejo request escaped the bound repository");

    let response: Response;
    let effectiveSignal = signal;
    if (transport?.kind === "byo_worker_relay") {
      const relaySignal = AbortSignal.timeout(15_000);
      effectiveSignal = signal ? AbortSignal.any([signal, relaySignal]) : relaySignal;
      response = await transport.send(
        {
          binding,
          path: url.pathname + url.search,
          method,
          redirect: "error",
          ...(body && { body }),
        },
        effectiveSignal,
      );
    } else {
      if (!("credential" in options)) throw Error("Missing Forgejo credential provider");
      const token = str(await options.credential(signal));
      response = await outboundTransport(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `token ${token}`,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
        ...(signal && { signal }),
        redirect: "error",
      });
    }
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      if (response.redirected || (response.status >= 300 && response.status < 400))
        throw Error("Forgejo outbound redirect refused");
      throw new ForgeHttpError(response.status);
    }
    return { response, effectiveSignal };
  }

  async function request(path: string, signal?: AbortSignal, method = "GET", body?: JsonObject) {
    return (await openRequest(path, signal, method, body)).response;
  }

  async function data(path: string, signal?: AbortSignal, method?: string, body?: JsonObject) {
    const { response, effectiveSignal } = await openRequest(path, signal, method, body);
    return object(await readForgeJson(response, maxResponseBytes, effectiveSignal));
  }

  const pageSize = 50;
  async function page(path: string, number: number, signal?: AbortSignal) {
    const sep = path.includes("?") ? "&" : "?";
    const { response, effectiveSignal } = await openRequest(
      `${path}${sep}limit=${pageSize}&page=${number}`,
      signal,
    );
    const items = array(await readForgeJson(response, maxResponseBytes, effectiveSignal)).map(
      object,
    );
    const rawTotal = response.headers.get("x-total-count");
    const total = rawTotal !== null && /^\d+$/.test(rawTotal) ? Number(rawTotal) : undefined;
    // The provider link signals continuation. Build the next request locally.
    const more = /;\s*rel="next"/i.test(response.headers.get("link") ?? "");
    return { items, total, more };
  }

  async function pages(path: string, signal?: AbortSignal) {
    const items: JsonObject[] = [];
    for (let number = 1; number <= 1000; number++) {
      const current = await page(path, number, signal);
      items.push(...current.items);
      if (
        !current.more &&
        (current.total !== undefined
          ? items.length >= current.total
          : current.items.length < pageSize)
      )
        return items;
      if (!current.items.length) break;
    }
    throw Error("Incomplete Forgejo pagination");
  }

  return { request, data, page, pages, webPath: `/${binding.repo}/pulls/` };
}
