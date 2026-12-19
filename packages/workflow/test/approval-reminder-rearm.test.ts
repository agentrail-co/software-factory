/**
 * `remind_every` is a repeating reminder, and `policies.ts` lists only the first one when the
 * policy has no `expire_after` (and `MAX_REMINDERS` when it has one) because the engine re-arms
 * past that with `nextReminder`. Nothing called it: a firing reminder only emitted
 * `approval.reminder_sent`, so an approval with no expiry reminded once and then waited silently
 * for as long as it stayed open.
 */
import { approvalPolicies } from "@agentrail/approvals";
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { setup } from "./fixture.ts";

const HOUR = 3_600_000;

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e) => e.type === type);

/** A two-stage run whose review policy reminds on `timeout`. */
const doc = (timeout: Record<string, string>) => ({
  file: ".factory/workflows/remind.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "remind.demo", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      approvals: {
        review: { approvers: { static: ["user:reviewer"] }, binds_to: "change", timeout },
      },
      stages: [
        { id: "implement", kind: "agent", outputs: ["change"] },
        { id: "review", kind: "approval", policy: "review" },
      ],
    },
  },
});

describe("approval reminders", () => {
  it("keeps reminding an approval that has no expiry", async () => {
    const t = await setup({
      docs: [doc({ remind_every: "1h" })],
      approvals: approvalPolicies(),
    });
    const runId = await t.submit({ workflow: "remind.demo" });
    await t.drain();

    t.clock.now += 3 * HOUR + 1;
    await t.drain();

    expect(ofType(await t.events(runId), "approval.reminder_sent")).toHaveLength(3);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  }, 60_000);

  it("stops reminding at the expiry", async () => {
    const t = await setup({
      docs: [doc({ remind_every: "1h", expire_after: "3h" })],
      approvals: approvalPolicies(),
    });
    const runId = await t.submit({ workflow: "remind.demo" });
    await t.drain();

    t.clock.now += 2 * HOUR + 1;
    await t.drain();
    expect(ofType(await t.events(runId), "approval.reminder_sent")).toHaveLength(2);

    t.clock.now += 2 * HOUR;
    await t.drain();
    expect((await t.view(runId)).status).toBe("expired");
  }, 60_000);
});
