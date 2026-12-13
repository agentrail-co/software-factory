import { describe, expect, it } from "vitest";
import { createAgentrailEvaluator, SIMULATION_KIND, simulationPlan } from "../src/index.ts";
import { decode, evidenceRecorder, gateContext } from "./harness.ts";

const workflowId = "10000000-0000-4000-8000-000000000001";
const scenarioId = "20000000-0000-4000-8000-000000000002";
const agentModelId = "30000000-0000-4000-8000-000000000003";
const id = "40000000-0000-4000-8000-000000000004";
const workspace = {
  quota: { used: 0, limit: null },
  products: [{ key: "demo", isDefault: true }],
  agentModels: [{ id: agentModelId }],
};
const job = "Create a trial";
const workflow = {
  id: workflowId,
  ready: true,
  paused: false,
  goal: { job, outcome: "Trial created" },
  productKey: "demo",
  surface: "web_app",
};
const scenario = {
  browser: true,
  id: scenarioId,
  workflowId,
  kind: "named",
  ask: job,
  paused: false,
  persona: null,
  judgeInstructions: null,
  agentModelIds: [agentModelId],
};
const launch = { executions: [{ id, scenarioId, agentModelId }], skipped: [] };
const execution = {
  id,
  scenarioId,
  workflowId,
  status: "finished",
  currentAttempt: 2,
  usage: { costUsd: "0.0123" },
};
const verdict = {
  attempt: 2,
  askType: "job",
  state: "judged",
  judgingStatus: "judged",
  recordComplete: true,
  runValidity: "valid",
  recordObservability: "complete",
  conclusion: { kind: "done_expected_route", tone: "positive" },
  sections: [],
};
const saved = { scenario_id: scenarioId };
function fixture(replies: unknown[], options: Record<string, unknown> = saved) {
  const { stored, evidence } = evidenceRecorder();
  const ctx = gateContext(
    { kind: SIMULATION_KIND, enforcement: "advisory", with: { target: "deployed", ...options } },
    { evidence },
  );
  const calls: {
    path: string;
    body: unknown;
    headers: Headers;
    redirect?: RequestInit["redirect"];
  }[] = [];
  const evaluator = createAgentrailEvaluator(
    {
      apiKey: "test-token-agentrail",
      pollMs: 0,
      async fetch(url, init) {
        calls.push({
          path: url.href,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
          headers: new Headers(init.headers),
          redirect: init.redirect,
        });
        const r = replies.shift();
        if (r === undefined) throw new Error("Unexpected request");
        if (r instanceof Error) throw r;
        return r instanceof Response ? r : Response.json(r);
      },
    },
    "pass-1",
  );
  return { calls, stored, ctx, run: () => evaluator.evaluate(ctx) };
}
const savedSteps = [workspace, scenario, workflow, launch, execution];

describe("Agentrail simulation gate", () => {
  it("creates a workflow and scenario, waits for readiness and judging, and records just the selected attempt", async () => {
    const f = fixture(
      [
        workspace,
        { items: [{ workflow: { ...workflow, ready: false }, created: true }] },
        workflow,
        { items: [], nextCursor: null },
        scenario,
        launch,
        { ...execution, status: "running" },
        execution,
        { ...verdict, state: "not_judged", judgingStatus: "queued" },
        verdict,
      ],
      { job, surface: "web_app" },
    );
    const result = await f.run();
    expect(result).toMatchObject({ result: "pass", costUsd: 0.0123, metrics: { attempt: 2 } });
    expect(result.evidence?.[0]?.url).toBe(`https://app.agentrail.co/executions/${id}?attempt=2`);
    expect(f.calls.map((c) => c.path)).toEqual(
      [
        "workspace",
        "workflows",
        `workflows/${workflowId}`,
        `scenarios?workflowId=${workflowId}&limit=100`,
        "scenarios",
        "executions",
        `executions/${id}`,
        `executions/${id}`,
        `executions/${id}/result?attempt=2`,
        `executions/${id}/result?attempt=2`,
      ].map((path) => `https://api.agentrail.co/v1/${path}`),
    );
    expect(
      f.calls.every(
        (c) =>
          c.redirect === "error" &&
          c.headers.get("authorization") === "Bearer test-token-agentrail",
      ),
    ).toBe(true);
    expect(f.calls[1]?.body).toEqual({ job, productKey: "demo", surfaces: ["web_app"] });
    expect(f.calls[4]?.body).toEqual({
      kind: "named",
      workflowId,
      ask: job,
      judgeInstructions: null,
    });
    expect(f.calls[5]?.body).toEqual({ scenarioIds: [scenarioId], agentModelIds: [agentModelId] });
    expect(JSON.parse(decode(f.stored[0]?.content ?? ""))).toMatchObject({
      workflowId,
      scenarioId,
      executionId: id,
      agentModelId,
      attempt: 2,
      result: "pass",
    });
    expect(JSON.stringify(f.stored)).not.toContain("test-token");
  });
  it("reuses an exact matching scenario across pages without overwriting a different rubric", async () => {
    const f = fixture(
      [
        workspace,
        workflow,
        { items: [{ ...scenario, judgeInstructions: "other" }], nextCursor: "a+b" },
        { items: [scenario], nextCursor: null },
        launch,
        execution,
        verdict,
      ],
      { workflow_id: workflowId, ask: job },
    );
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toContain("&cursor=a%2Bb");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  it("resumes after a network error without relaunching, and redacts external evidence", async () => {
    const f = fixture([
      ...savedSteps,
      new Error("test-token-private"),
      execution,
      {
        ...verdict,
        conclusion: { kind: "not_reached", tone: "negative", label: "test-token-private" },
        sections: [
          {
            kind: "product_error",
            state: "judged",
            items: [{ faultClass: "product_bug", value: "HTTP 502 test-token-private" }],
          },
        ],
      },
    ]);
    const error = await f.run();
    expect(error.result).toBe("error");
    const final = await f.run();
    expect(final.result).toBe("fail");
    expect(final.findings?.[0]?.message).toContain("HTTP 502");
    expect(JSON.stringify([error, final, f.stored])).not.toContain("test-token-private");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  for (const [name, change] of Object.entries({
    partial: { judgingStatus: "partial" },
    invalid: { runValidity: "excluded_infra" },
    missing: { recordComplete: null },
    observability: { recordObservability: "partial_network" },
    comparison: { askType: "comparison" },
    skipped: { state: "not_judged", judgingStatus: "skipped" },
    assisted: { conclusion: { kind: "done_needed_person", tone: "positive" } },
    alternate: { conclusion: { kind: "done_other_route", tone: "positive" } },
    unknown: { conclusion: { kind: "future", tone: "positive" } },
    expired: {
      conclusion: { kind: "not_reached", tone: "negative" },
      sections: [
        {
          kind: "first_error",
          state: "judged",
          items: [{ faultClass: "stale_credential", value: "expired" }],
        },
      ],
    },
  }))
    it(`does not infer a pass or a product failure for ${name}`, async () => {
      expect((await fixture([...savedSteps, { ...verdict, ...change }]).run()).result).toBe(
        "inconclusive",
      );
    });
  it("selects a single default model for an unassigned scenario", async () => {
    const f = fixture([
      { ...workspace, agentModels: [{ id: workflowId }, { id: agentModelId }] },
      { ...scenario, agentModelIds: [] },
      workflow,
      {
        harnesses: [
          {
            models: [
              { id: workflowId, isDefault: false },
              { id: agentModelId, isDefault: true },
            ],
          },
        ],
      },
      launch,
      execution,
      verdict,
    ]);
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toBe("https://api.agentrail.co/v1/models");
    expect(f.calls[4]?.body).toMatchObject({ agentModelIds: [agentModelId] });
  });
  it("checks quota before creating a workflow", async () => {
    const f = fixture([{ ...workspace, quota: { used: 2, limit: 2 } }], {
      job,
      surface: "web_app",
    });
    expect((await f.run()).summary).toContain("allowance");
    expect(f.calls).toHaveLength(1);
  });
  it("allows an alternate route only by explicit policy", async () => {
    expect(
      (
        await fixture(
          [
            ...savedSteps,
            { ...verdict, conclusion: { kind: "done_other_route", tone: "positive" } },
          ],
          { ...saved, allow_alternate_route: true },
        ).run()
      ).result,
    ).toBe("pass");
  });
  for (const [name, replies] of Object.entries({
    auth: [new Response("test-token-private", { status: 401 })],
    invalid: [{}],
    paused: [workspace, { ...scenario, paused: true }],
    skipped: [workspace, scenario, workflow, { ...launch, skipped: [{}] }],
    mismatched: [workspace, scenario, workflow, launch, { ...execution, scenarioId: id }],
    attempt: [...savedSteps, { ...verdict, attempt: 1 }],
  }))
    it(`rejects ${name} responses`, async () => {
      const r = await fixture([...replies]).run();
      expect(r.result).toBe("error");
      expect(JSON.stringify(r)).not.toContain("test-token-private");
    });
  it("never sends an unconfigured or cancelled request", async () => {
    const f = fixture([]);
    expect(
      (await createAgentrailEvaluator({ apiKey: undefined }, "pass").evaluate(f.ctx)).summary,
    ).toContain("AGENTRAIL_API_KEY");
    f.ctx.signal = AbortSignal.abort();
    expect((await f.run()).result).toBe("error");
    expect(f.calls).toHaveLength(0);
    for (const bad of [
      { job },
      { ...saved, job, surface: "web_app" },
      { ...saved, url: "https://invalid.example" },
      { scenario_id: "garbage" },
    ])
      expect(simulationPlan({ target: "deployed", ...bad }).ok).toBe(false);
  });
});
