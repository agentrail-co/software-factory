/**
 * `checkScenario`: a scenario's names (approval and agent stage ids, effectors, gates) must be
 * ones the simulated workflow has. A name that matches nothing is never used, so the default
 * applied and a scripted failure simulated as a success (#313).
 */
import { describe, expect, it } from "vitest";
import {
  type CompiledWorkflow,
  checkScenario,
  parseScenario,
  type Scenario,
} from "../src/index.ts";
import { compileWith } from "./fixture.ts";

async function compiled(stages: unknown[]): Promise<CompiledWorkflow> {
  const factory = await compileWith([
    {
      file: ".factory/workflows/demo.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "demo.names", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages,
          approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
          gates: {
            tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
            bench: { kind: "command", run: "bun bench", enforcement: "advisory" },
          },
        },
      },
    },
  ]);
  const w = factory.get("demo.names");
  if (!w) throw new Error("no workflow");
  return w;
}

const LINEAR = [
  { id: "implement", kind: "agent", outputs: ["change"], gates: ["tests"] },
  { id: "review", kind: "approval", policy: "review" },
  { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
];

const scenario = (yaml: string): Scenario => {
  const parsed = parseScenario(yaml);
  if (!parsed.ok) throw new Error(parsed.error.join("; "));
  return parsed.value;
};

describe("checkScenario", () => {
  it("accepts the names the workflow has, and any effector a simulation runs", async () => {
    const w = await compiled(LINEAR);
    expect(
      checkScenario(
        w,
        scenario(`
approvals: { review: [request_changes, approve] }
agents: { implement: [submit, { fail: boom }] }
effects: { github.merge_pull_request: [retryable, ok], github.comment: [ok] }
gates: [failed, { outcome: failed, gate: tests }, satisfied]
`),
      ),
    ).toEqual([]);
    expect(checkScenario(w, {})).toEqual([]);
  });

  it("names each misspelled stage, effector and gate, with the names that exist", async () => {
    const w = await compiled(LINEAR);
    expect(
      checkScenario(
        w,
        scenario(`
approvals: { reviw: [reject] }
agents: { implemnt: [{ fail: boom }] }
effects: { github.merge_pul_request: [fail] }
gates: [failed, { outcome: failed, gate: tsets }]
`),
      ),
    ).toEqual([
      "approvals.reviw: not an approval stage of demo.names@1 (review)",
      "agents.implemnt: not an agent stage of demo.names@1 (implement)",
      "effects.github.merge_pul_request: not an effector a simulation runs (github.open_pull_request, github.comment, github.mark_ready, github.merge_pull_request, github.revert)",
      "gates[1].gate: tsets is not a gate of demo.names@1 (tests)",
    ]);
  });

  it("refuses a stage of another kind under the wrong key", async () => {
    const w = await compiled(LINEAR);
    expect(checkScenario(w, scenario("approvals: { implement: [reject] }"))).toEqual([
      "approvals.implement: not an approval stage of demo.names@1 (review)",
    ]);
    expect(checkScenario(w, scenario("agents: { review: [submit] }"))).toEqual([
      "agents.review: not an agent stage of demo.names@1 (implement)",
    ]);
  });

  it("takes a fanout's id and its branches, as far as its width", async () => {
    const w = await compiled([
      {
        id: "generate",
        kind: "fanout",
        width: 2,
        stage: { kind: "agent", agent: "optimizer", outputs: ["change"] },
        gates: ["tests", "bench"],
        select: { strategy: "human" },
      },
      { id: "review", kind: "approval", policy: "review" },
    ]);
    expect(
      checkScenario(
        w,
        scenario(
          "agents: { generate: [submit], generate.b1: [submit], generate.b2: [{ fail: x }] }",
        ),
      ),
    ).toEqual([]);
    expect(checkScenario(w, scenario("agents: { generate.b3: [submit] }"))).toEqual([
      "agents.generate.b3: not an agent stage of demo.names@1 (generate, generate.b1, generate.b2)",
    ]);
    expect(checkScenario(w, scenario("gates: [{ outcome: failed, gate: bench }]"))).toEqual([]);
  });

  it("says when the workflow has none of a kind", async () => {
    const w = await compiled([{ id: "implement", kind: "agent", outputs: ["change"] }]);
    expect(
      checkScenario(
        w,
        scenario("approvals: { review: [reject] }\ngates: [{ outcome: failed, gate: tests }]"),
      ),
    ).toEqual([
      "approvals.review: not an approval stage of demo.names@1 (it has none)",
      "gates[0].gate: tests is not a gate of demo.names@1 (it has none)",
    ]);
  });
});
