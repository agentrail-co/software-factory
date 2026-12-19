import { describe, expect, it } from "vitest";
import { azureHttp } from "../src/azure-devops/http.ts";
import { forgejoHttp } from "../src/forgejo/transport.ts";
import { ForgeHttpError, http, readForgeJson } from "../src/http.ts";
import { azureFixture } from "./azure-devops/fixture.ts";
import { gitlabBinding } from "./fixture.ts";

describe("readForgeJson and forge HTTP transports", () => {
  it("rejects invalid maxResponseBytes values", () => {
    for (const bad of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() =>
        http(
          { binding: gitlabBinding, credential: () => "test-token-gl", maxResponseBytes: bad },
          `${gitlabBinding.origin}/api/v4/projects/42/`,
          "PRIVATE-TOKEN",
        ),
      ).toThrow("maxResponseBytes must be a positive integer");
    }
  });

  it("cancels unread bodies on HTTP errors and 304 responses without hanging on clones", async () => {
    let directErrorCancelled = false;
    let clonedErrorCancelled = false;
    let notModifiedCancelled = false;
    const siblings: Array<{ cancel(): Promise<unknown> }> = [];
    let callCount = 0;

    const client = http(
      {
        binding: gitlabBinding,
        credential: () => "test-token-gl",
        fetch: async () => {
          callCount++;
          if (callCount === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  directErrorCancelled = true;
                },
              }),
              { status: 502 },
            );
          }
          if (callCount === 2) {
            const res = new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  clonedErrorCancelled = true;
                },
              }),
              { status: 502 },
            );
            const sibling = res.clone().body;
            if (sibling) siblings.push(sibling);
            return res;
          }
          if (callCount === 3) {
            return new Response(null, { status: 304 });
          }
          return {
            ok: false,
            status: 304,
            headers: new Headers(),
            body: new ReadableStream<Uint8Array>({
              cancel() {
                notModifiedCancelled = true;
              },
            }),
          } as unknown as Response;
        },
      },
      `${gitlabBinding.origin}/api/v4/projects/42/`,
      "PRIVATE-TOKEN",
    );

    await expect(client.data("merge_requests/1")).rejects.toThrow(ForgeHttpError);
    await expect(client.data("merge_requests/1")).rejects.toThrow(ForgeHttpError);
    await expect(client.page("merge_requests/1/notes", { etag: '"v1"' })).resolves.toEqual({
      items: [],
      unchanged: true,
    });
    await expect(client.page("merge_requests/1/notes", { etag: '"v2"' })).resolves.toEqual({
      items: [],
      unchanged: true,
    });
    await Promise.resolve();
    expect(directErrorCancelled).toBe(true);
    expect(clonedErrorCancelled).toBe(false);
    expect(notModifiedCancelled).toBe(true);
    await Promise.allSettled(siblings.map((body) => body.cancel()));
  });

  it("rejects oversized JSON responses by content-length or streamed bytes, including clones", async () => {
    const siblings: Array<{ cancel(): Promise<unknown> }> = [];

    const declaredClient = http(
      {
        binding: gitlabBinding,
        credential: () => "test-token-gl",
        maxResponseBytes: 64,
        fetch: async () => {
          const res = new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                return new Promise(() => {});
              },
            }),
            { status: 200, headers: { "content-length": "256" } },
          );
          const sibling = res.clone().body;
          if (sibling) siblings.push(sibling);
          return res;
        },
      },
      `${gitlabBinding.origin}/api/v4/projects/42/`,
      "PRIVATE-TOKEN",
    );
    await expect(declaredClient.data("merge_requests/1")).rejects.toThrow(
      "Forge response exceeded 64 bytes",
    );

    const streamedClient = http(
      {
        binding: gitlabBinding,
        credential: () => "test-token-gl",
        maxResponseBytes: 32,
        fetch: async () => {
          const res = new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                stream.enqueue(new Uint8Array(20).fill(97));
                stream.enqueue(new Uint8Array(20).fill(97));
              },
            }),
            { status: 200 },
          );
          const sibling = res.clone().body;
          if (sibling) siblings.push(sibling);
          return res;
        },
      },
      `${gitlabBinding.origin}/api/v4/projects/42/`,
      "PRIVATE-TOKEN",
    );
    await expect(streamedClient.data("merge_requests/1")).rejects.toThrow(
      "Forge response exceeded 32 bytes",
    );

    await Promise.allSettled(siblings.map((body) => body.cancel()));
  });

  it("cancels a stalled mid-body read when AbortSignal aborts and reassembles tiny chunks", async () => {
    const controller = new AbortController();
    const stalledClient = http(
      {
        binding: gitlabBinding,
        credential: () => "test-token-gl",
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull() {
                  controller.abort(new DOMException("Aborted", "AbortError"));
                  return new Promise(() => {});
                },
              },
              { highWaterMark: 0 },
            ),
            { status: 200 },
          ),
      },
      `${gitlabBinding.origin}/api/v4/projects/42/`,
      "PRIVATE-TOKEN",
    );
    await expect(
      stalledClient.data("merge_requests/1", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const payload = new TextEncoder().encode(JSON.stringify({ id: 1, title: "ok" }));
    const tinyChunkRes = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          for (let i = 0; i < payload.byteLength; i++) {
            stream.enqueue(payload.subarray(i, i + 1));
          }
          stream.close();
        },
      }),
      { status: 200 },
    );
    await expect(readForgeJson(tinyChunkRes, payload.byteLength)).resolves.toEqual({
      id: 1,
      title: "ok",
    });
  });

  it("enforces maxResponseBytes and non-blocking error cancel in Azure DevOps and Forgejo transports", async () => {
    const fake = azureFixture(() => ({
      status: 200,
      body: { id: "large", filler: "x".repeat(200) },
    }));
    const azure = azureHttp({ ...fake.options, maxResponseBytes: 64 }, fake.transport);
    await expect(azure.data("git/repositories/r/pullRequests/7")).rejects.toThrow(
      "Forge response exceeded 64 bytes",
    );

    const siblings: Array<{ cancel(): Promise<unknown> }> = [];
    const fj = forgejoHttp(
      {
        binding: { ...gitlabBinding, origin: "https://10.42.0.5", sourceId: "forgejo" },
        maxResponseBytes: 32,
        transport: {
          kind: "byo_worker_relay",
          send: async (req) => {
            if (req.path.includes("oversized")) {
              const res = new Response(
                new ReadableStream<Uint8Array>({
                  start(stream) {
                    stream.enqueue(new Uint8Array(40).fill(97));
                  },
                }),
                { status: 200 },
              );
              const sibling = res.clone().body;
              if (sibling) siblings.push(sibling);
              return res;
            }
            const res = new Response(
              new ReadableStream<Uint8Array>({
                pull() {
                  return new Promise(() => {});
                },
              }),
              { status: 500 },
            );
            const sibling = res.clone().body;
            if (sibling) siblings.push(sibling);
            return res;
          },
        },
      },
      { ...gitlabBinding, origin: "https://10.42.0.5", sourceId: "forgejo" },
    );

    await expect(fj.data("pulls/1")).rejects.toThrow(ForgeHttpError);
    await expect(fj.data("pulls/oversized")).rejects.toThrow("Forge response exceeded 32 bytes");
    await Promise.allSettled(siblings.map((body) => body.cancel()));
  });
});
