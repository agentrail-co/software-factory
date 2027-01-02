/**
 * The run projection's row on a store written before `RUN_VIEW_VERSION` 2. That row's `usage`
 * entries carry no attempt, so a completion delivered again after the upgrade charged the run a
 * second time, and a fold of the log (which does key them) disagreed with the stored row, so
 * `factory replay` failed on a store nobody had touched. A per-stream projection is folded per
 * stream when its marker is below its version, which recovers the keys once and keeps `replay`
 * honest.
 */
import type { EventEnvelope } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { memoryBlobStore, memoryStore } from "../src/index.ts";
import { attemptKey } from "../src/state.ts";
import { reviewer, START, setup } from "./fixture.ts";

const runRow = (bucket: string, key: string) => {
  if (bucket !== "projection") return false;
  const parsed = JSON.parse(key) as [string, string?];
  return parsed[0] === "run";
};
const runMarker = (bucket: string, key: string) =>
  bucket === "clock" && key.startsWith("projection-version:run");

/**
 * The store as an engine from before version 2 wrote it: the run row carries no `usageKeys` and no
 * marker says which version built it. Everything else is this store.
 */
function beforeUsageKeys(store: EventStore): EventStore {
  const strip = (value: string) => {
    const row = JSON.parse(value) as Record<string, unknown> | null;
    if (row && typeof row === "object" && "usageKeys" in row) delete row.usageKeys;
    return JSON.stringify(row);
  };
  return {
    transaction: (work) =>
      store.transaction((tx) => {
        const old: StoreTransaction = {
          ...tx,
          get: async (bucket, key) => {
            if (runMarker(bucket, key)) return undefined;
            const value = await tx.get(bucket, key);
            return value !== undefined && runRow(bucket, key) ? strip(value) : value;
          },
          put: async (bucket, key, value) => {
            if (runMarker(bucket, key)) return;
            await tx.put(bucket, key, runRow(bucket, key) ? strip(value) : value);
          },
          projectionRows: async () =>
            (await tx.projectionRows()).filter((row) => !runMarker("clock", row.key)),
        };
        return work(old);
      }),
    close: () => store.close(),
  };
}

/** A redelivered event: the same fact, as a later event of the same stream. */
function redelivered(events: readonly EventEnvelope[], event: EventEnvelope): EventEnvelope {
  const last = events.at(-1);
  if (!last) throw new Error("the run wrote no events");
  const at = Date.parse(last.occurredAt) + 1000;
  return {
    ...event,
    id: `${last.node}:${last.seq + 1}` as EventEnvelope["id"],
    seq: last.seq + 1,
    hlc: `${String(at).padStart(16, "0")}-0000000000-${last.node}`,
    occurredAt: new Date(at).toISOString(),
  };
}

describe("a run row stored before usageKeys (RUN_VIEW_VERSION 2)", () => {
  it("is folded once on upgrade, so replay agrees and a redelivered attempt is not charged twice", async () => {
    const store = memoryStore();
    const blobs = memoryBlobStore();
    const clock = { now: START };

    const old = await setup({ store: beforeUsageKeys(store), blobs, clock });
    const runId = await old.submit();
    await old.drain();
    expect((await old.decide(runId, "approve", reviewer)).ok).toBe(true);
    await old.drain();

    const rowKey = JSON.stringify(["run", `run:${runId}`]);
    const markerKey = `projection-version:run:run:${runId}`;
    const stored = JSON.parse(
      (await store.transaction((tx) => tx.get("projection", rowKey))) ?? "null",
    ) as { usage: unknown[]; usageKeys?: string[] };
    expect(stored.usage.length).toBeGreaterThan(0);
    expect(stored.usageKeys).toBeUndefined();
    expect(await store.transaction((tx) => tx.get("clock", markerKey))).toBeUndefined();

    // This version, on the same store: its first transaction folds the stream from the log.
    const now = await setup({ store, blobs, clock });
    expect(await now.checkLog()).toMatchObject({ matches: true });

    const folded = JSON.parse(
      (await store.transaction((tx) => tx.get("projection", rowKey))) ?? "null",
    ) as { usage: unknown[]; usageKeys: string[] };
    expect(folded.usageKeys.length).toBe(folded.usage.length);
    expect(folded.usageKeys.every((key) => key !== "")).toBe(true);
    expect(await store.transaction((tx) => tx.get("clock", markerKey))).toBe("2");

    // The pre-upgrade attempt is keyed now, so a delivery of it after the upgrade finds its key
    // and charges nothing: the row grows by no entry, and the log's fold agrees.
    const events = (await now.events(runId)) as EventEnvelope[];
    const completed = events.find(
      (e) => e.type === "stage.completed" && (e.payload as { usage?: unknown }).usage !== undefined,
    );
    if (!completed) throw new Error("missing a completion with usage in the log");
    const stage = (completed.payload as { stage: Parameters<typeof attemptKey>[0] }).stage;
    expect(folded.usageKeys).toContain(attemptKey(stage));

    const again = redelivered(events, completed);
    expect(await now.checkLog()).toMatchObject({ matches: true });
    expect((await now.view(runId)).usage.length).toBe(folded.usage.length);
    expect(again.payload).toEqual(completed.payload);
  }, 60_000);
});
