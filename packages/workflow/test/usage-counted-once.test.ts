/**
 * A log can hold the same fact twice: a commit replayed into another node, or an event exported and
 * merged back. Every `stage.completed` pushed its usage onto the run's spend, so a completion
 * delivered twice charged the run for the same attempt twice. Spend is what the run's budget is
 * measured against (`decide/status.ts` sums it, `decide/budget.ts` slices it), so a duplicate could
 * stop a run for money it never spent.
 */
import type { EventEnvelope } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { foldLog } from "../src/index.ts";
import { reviewer, setup } from "./fixture.ts";

/** The envelope fields a redelivered event needs to look like a later event of the same stream. */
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

const spent = (usage: readonly { costUsd: number }[]) =>
  usage.reduce((total, u) => total + u.costUsd, 0);

describe("stage.completed delivered twice", () => {
  it("charges the run for its usage once", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
    await t.drain();

    const events = (await t.events(runId)) as EventEnvelope[];
    const completed = events.find(
      (e) => e.type === "stage.completed" && (e.payload as { usage?: unknown }).usage !== undefined,
    );
    if (!completed) throw new Error("missing a completion with usage in the log");

    const once = foldLog(events).get(runId);

    if (!once) throw new Error("no state for the run");
    const charged = once.usage.length;
    expect(charged).toBeGreaterThan(0);

    const twice = foldLog([...events, redelivered(events, completed)]).get(runId);

    if (!twice) throw new Error("no state for the run");
    expect(twice.usage.length).toBe(charged);
    expect(spent(twice.usage)).toBe(spent(once.usage));
  }, 60_000);
});
