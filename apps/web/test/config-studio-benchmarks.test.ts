import { describe, expect, it } from "vitest";
import { createFixtureStudio } from "../src/data/fixture-studio.ts";
import {
  buildParetoPlotLayout,
  formatBenchmarkCost,
  formatBenchmarkLatency,
  variantDeltaVsBaseline,
} from "../src/model/benchmarks.ts";
import {
  buildPromoteConfigPatch,
  defaultRouterDraft,
  freeRouterName,
  groupConfigTree,
  parseRouterDraft,
  serializeRouterDraft,
} from "../src/model/config-studio.ts";

describe("Config Studio pure model & fixture client", () => {
  it("serializes a ModelRouter draft into valid YAML and builds promotion patches", () => {
    const draft = defaultRouterDraft("coding-tier");
    const yaml = serializeRouterDraft(draft);
    expect(yaml).toContain("kind: ModelRouter");
    expect(yaml).toContain("name: coding-tier");
    expect(yaml).toContain("strategy: rules");
    expect(yaml).toContain("anthropic/claude-opus-4-5");

    const promoted = buildPromoteConfigPatch({
      variantId: "opus",
      label: "Claude Opus 4.5",
      model: "anthropic/claude-opus-4-5",
      harness: "claude-code",
    });
    expect(promoted.path).toBe("routers/promoted-opus.yaml");
    expect(promoted.content).toContain("anthropic/claude-opus-4-5");
  });

  // #503: the Router Form must reflect the router that's open, not a stock template.
  it("parses an open ModelRouter into the form draft", () => {
    const open = `# Owned by the platform team.
apiVersion: factory/v1beta1
kind: ModelRouter
metadata:
  name: coding-tier
spec:
  strategy: rules
  default:
    model: anthropic/claude-haiku-4-5
  rules:
    - id: auth_paths
      description: Auth changes always get the strongest model
      when: "work.labels.exists(l, l == 'auth')"
      target: { model: anthropic/claude-opus-4-5, harness: claude-code }
`;
    const draft = parseRouterDraft(open);
    expect(draft).not.toBeNull();
    if (!draft) return;
    // The form shows this router's values, not defaultRouterDraft's template.
    expect(draft.name).toBe("coding-tier");
    expect(draft.defaultModel).toBe("anthropic/claude-haiku-4-5");
    expect(draft.rules).toHaveLength(1);
    expect(draft.rules[0]).toMatchObject({
      id: "auth_paths",
      when: "work.labels.exists(l, l == 'auth')",
      model: "anthropic/claude-opus-4-5",
      harness: "claude-code",
    });
    // Re-serializing keeps this router's own rule rather than the template's.
    const yaml = serializeRouterDraft(draft);
    expect(yaml).toContain("id: auth_paths");
    expect(yaml).toContain("anthropic/claude-haiku-4-5");
    expect(yaml).not.toContain("escalate_high_or_retry");
    // A non-router file leaves the current draft alone.
    expect(parseRouterDraft("kind: BenchmarkSuite\nmetadata:\n  name: x\n")).toBeNull();
    expect(parseRouterDraft(":::not yaml:::\n  - [")).toBeNull();
  });

  // #503 review: the classifier's limits belong to the router, so editing an unrelated field
  // must not reset them to the serializer's old hardcoded 5s/128.
  it("carries an opened router's classifier limits through the form draft", () => {
    const open = `apiVersion: factory/v1beta1
kind: ModelRouter
metadata:
  name: triage
spec:
  strategy: classifier
  default:
    model: anthropic/claude-sonnet-4-5
  classifier:
    model: openai/gpt-4.1-mini
    prompt: "Classify complexity."
    timeout: 30s
    max_tokens: 512
    routes:
      - label: simple
        target: { model: openai/gpt-4.1-mini }
`;
    const draft = parseRouterDraft(open);
    expect(draft).not.toBeNull();
    if (!draft) return;
    expect(draft.classifierTimeout).toBe("30s");
    expect(draft.classifierMaxTokens).toBe(512);
    // Editing an unrelated field (the default model) keeps the router's own limits.
    const edited = serializeRouterDraft({ ...draft, defaultModel: "anthropic/claude-opus-4-5" });
    expect(edited).toContain("timeout: 30s");
    expect(edited).toContain("max_tokens: 512");
    expect(edited).toContain("anthropic/claude-opus-4-5");

    // A router that omits them still gets the documented defaults.
    const bare = parseRouterDraft(
      "kind: ModelRouter\nmetadata:\n  name: b\nspec:\n  strategy: classifier\n",
    );
    expect(bare?.classifierTimeout).toBe("5s");
    expect(bare?.classifierMaxTokens).toBe(128);
  });

  // #503 review: "+ Router" must not start on a path that already exists, or saving would
  // overwrite that router (atomic) / propose updating it (PR) instead of adding the new one.
  it("picks a router name that does not collide with an existing file", () => {
    expect(freeRouterName("tiered-coding", [])).toBe("tiered-coding");
    expect(freeRouterName("tiered-coding", ["routers/other.yaml"])).toBe("tiered-coding");
    expect(freeRouterName("tiered-coding", ["routers/tiered-coding.yaml"])).toBe("tiered-coding-2");
    expect(
      freeRouterName("tiered-coding", [
        "routers/tiered-coding.yaml",
        "routers/tiered-coding-2.yaml",
      ]),
    ).toBe("tiered-coding-3");
    // The suffix only considers router paths, not a same-named file elsewhere.
    expect(freeRouterName("tiered-coding", ["benchmarks/tiered-coding.yaml"])).toBe(
      "tiered-coding",
    );
  });

  it("supports tree grouping, validation, filter/router simulation, atomic apply, and PR proposal", async () => {
    const { configStudio } = createFixtureStudio();
    const tree = await configStudio.tree();
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    const grouped = groupConfigTree(tree.value.entries);
    expect(grouped.map((g) => g.category)).toContain("routers");
    expect(grouped.map((g) => g.category)).toContain("benchmarks");

    const sim = await configStudio.testFilter({
      source: "github.issue",
      payload: { labels: ["bug"] },
      workItem: { riskTier: "high", labels: ["bug"] },
      stage: { id: "implement", attempt: 1, retryCount: 0 },
    });
    expect(sim.ok).toBe(true);
    if (sim.ok) {
      expect(sim.value.matches.find((m) => m.id === "github_bugs")?.matched).toBe(true);
      expect(sim.value.routers[0]?.decision?.resolvedModel).toBe("anthropic/claude-opus-4-5");
    }

    const pr = await configStudio.apply({
      mode: "pr",
      branch: "factory/test-router",
      files: [
        { path: "routers/new.yaml", content: serializeRouterDraft(defaultRouterDraft("new")) },
      ],
    });
    expect(pr.ok).toBe(true);
    if (pr.ok) expect(pr.value.pr?.branch).toBe("factory/test-router");
  });
});

describe("Benchmarks Pareto layout & fixture client", () => {
  it("computes Pareto plot coordinates, frontier polyline, baseline deltas, and case addition", async () => {
    const { benchmarks } = createFixtureStudio();
    const detail = await benchmarks.get("issue-to-pr-core");
    expect(detail.ok).toBe(true);
    if (!detail.ok || !detail.value.report) return;
    const report = detail.value.report;

    const costPlot = buildParetoPlotLayout(report, "cost_vs_quality");
    expect(costPlot.points).toHaveLength(5);
    expect(costPlot.frontierPolyline.split(" ").length).toBe(3);

    const latencyPlot = buildParetoPlotLayout(report, "latency_vs_quality");
    expect(latencyPlot.xLabel).toContain("latency");

    const baseline = report.variants.find((v) => v.baseline);
    const routerVariant = report.variants.find((v) => v.id === "tiered_router")!;
    const delta = variantDeltaVsBaseline(routerVariant, baseline);
    expect(delta.qualityPts).toBeGreaterThan(0);
    expect(delta.costPct).toBeLessThan(0);
    expect(formatBenchmarkCost(routerVariant.medianCostUsd)).toBe("$1.18");
    expect(formatBenchmarkLatency(routerVariant.medianLatencyMs)).toBe("16.5s");

    const added = await benchmarks.addCase("issue-to-pr-core", {
      title: "Fix preview cleanup leak",
      sourceRunId: "r_999",
      expectedGates: { unit_tests: "pass" },
    });
    expect(added.ok).toBe(true);
    if (added.ok) expect(added.value.cases).toHaveLength(4);
  });
});
