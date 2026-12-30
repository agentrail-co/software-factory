import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_ROUTES,
  API_VERSION,
  type BenchmarkDetailResponse,
  type BenchmarkListResponse,
  type BenchmarkReportView,
  type ConfigApplyResponse,
  type ConfigFileResponse,
  type ConfigTestFilterResponse,
  type ConfigTreeResponse,
  type ConfigValidateResponse,
} from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createApp, LOCAL_OWNER, memorySource } from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-studio-test-"));
  temps.push(dir);
  const f = join(dir, ".factory");
  mkdirSync(join(f, "routers"), { recursive: true });
  mkdirSync(join(f, "agents"), { recursive: true });
  mkdirSync(join(f, "benchmarks"), { recursive: true });

  writeFileSync(
    join(f, "factory.yaml"),
    `apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: acme
spec:
  pools:
    local:
      providers:
        - type: docker
          isolation: container
  routing:
    - default: local
  intake:
    sources:
      - id: bug_issues
        type: github.issue
        workflow: dev.issue-to-pr
        filter:
          labels: [bug]
`,
  );

  writeFileSync(
    join(f, "routers", "coding-tier.yaml"),
    `apiVersion: ${API_VERSION}
kind: ModelRouter
metadata:
  name: coding-tier
  description: Escalate high-risk and retried work
spec:
  strategy: rules
  default:
    model: anthropic/claude-sonnet-4-5
    harness: claude-code
  rules:
    - id: high_risk
      when: "risk.tier == 'high' || stage.retry_count > 0"
      target:
        model: anthropic/claude-opus-4-5
        harness: claude-code
`,
  );

  writeFileSync(
    join(f, "agents", "implement.md"),
    `---
name: implement
description: Implement changes
router: coding-tier
---
Write clean code and run tests.
`,
  );

  writeFileSync(
    join(f, "benchmarks", "core-pareto.yaml"),
    `apiVersion: ${API_VERSION}
kind: BenchmarkSuite
metadata:
  name: core-pareto
  description: Compare static models against tiered routing
spec:
  workflow: dev.issue-to-pr
  repetitions: 2
  variants:
    - id: mini
      label: Mini
      model: openai/gpt-4.1-mini
    - id: tiered
      label: Tiered Router
      baseline: true
      router: coding-tier
    - id: opus
      label: Opus
      model: anthropic/claude-opus-4-5
  cases:
    - id: fix-auth
      title: Fix token expiry handling
      split: test
      expected_gates:
        unit_tests: pass
`,
  );
  return dir;
}

const ORIGIN = "http://127.0.0.1:43110";
const headers = {
  host: "127.0.0.1:43110",
  origin: ORIGIN,
  "content-type": "application/json",
};

describe("Config Studio & Benchmark Pareto HTTP routes", () => {
  it("lists, reads, validates, tests filters/routers, and applies atomically or as PR", async () => {
    const dir = makeWorkspace();
    let proposedBranch = "";
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      configStudio: {
        factoryDir: dir,
        proposePr: ({ branch, title }) => {
          proposedBranch = branch;
          return {
            branch,
            title,
            number: 99,
            url: "https://github.com/acme/app/pull/99",
            status: "opened",
          };
        },
      },
      benchmarks: {
        factoryDir: dir,
        execute: () => ({ gateResults: { unit_tests: "pass" }, costUsd: 1, latencyMs: 10 }),
      },
    });

    // 1. Tree & File read
    const treeRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }),
    );
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as ConfigTreeResponse;
    expect(tree.writable).toBe(true);
    expect(tree.entries.map((e) => e.path)).toEqual([
      "agents/implement.md",
      "benchmarks/core-pareto.yaml",
      "factory.yaml",
      "routers/coding-tier.yaml",
    ]);

    const fileRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configFile}?path=routers/coding-tier.yaml`, { headers }),
    );
    expect(fileRes.status).toBe(200);
    const file = (await fileRes.json()) as ConfigFileResponse;
    expect(file.kind).toBe("ModelRouter");

    // Reject path traversal
    const badPath = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configFile}?path=../package.json`, { headers }),
    );
    expect(badPath.status).toBe(400);

    // 2. Test Filter & Router Simulator (zero silent drops)
    const testRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTestFilter}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          source: "github.issue",
          payload: { title: "Urgent auth issue", labels: ["bug"] },
          workItem: { riskTier: "high", labels: ["bug"] },
          stage: { id: "implement", attempt: 1, retryCount: 0 },
        }),
      }),
    );
    expect(testRes.status).toBe(200);
    const sim = (await testRes.json()) as ConfigTestFilterResponse;
    expect(sim.matches).toHaveLength(1);
    expect(sim.matches[0]?.matched).toBe(true);
    expect(sim.routers[0]?.decision?.resolvedModel).toBe("anthropic/claude-opus-4-5");

    // 3. Validate invalid router fails with diagnostics
    const invalidRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configValidate}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          files: [
            {
              path: "routers/bad.yaml",
              content:
                "apiVersion: factory/v1beta1\nkind: ModelRouter\nmetadata:\n  name: bad\nspec:\n  strategy: rules\n  default:\n    model: openai/*\n",
            },
          ],
        }),
      }),
    );
    expect(invalidRes.status).toBe(200);
    const invalid = (await invalidRes.json()) as ConfigValidateResponse;
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics.length).toBeGreaterThan(0);

    // 4. Propose as PR mode
    const newRouterYaml = `apiVersion: ${API_VERSION}
kind: ModelRouter
metadata:
  name: fast-triage
spec:
  strategy: rules
  default:
    model: openai/gpt-4.1-mini
  rules:
    - id: security_opus
      when: "'security' in work.labels"
      target:
        model: anthropic/claude-opus-4-5
`;
    const prRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configApply}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "pr",
          branch: "factory/add-fast-triage",
          prTitle: "Add fast-triage router",
          files: [{ path: "routers/fast-triage.yaml", content: newRouterYaml }],
        }),
      }),
    );
    expect(prRes.status).toBe(200);
    const prBody = (await prRes.json()) as ConfigApplyResponse;
    expect(prBody.mode).toBe("pr");
    expect(prBody.pr?.number).toBe(99);
    expect(proposedBranch).toBe("factory/add-fast-triage");

    // 5. Atomic apply writes cleanly to .factory/
    const atomicRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configApply}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "atomic",
          files: [{ path: "routers/fast-triage.yaml", content: newRouterYaml }],
        }),
      }),
    );
    expect(atomicRes.status).toBe(200);
    const atomic = (await atomicRes.json()) as ConfigApplyResponse;
    expect(atomic.changed).toBe(true);
    expect(readFileSync(join(dir, ".factory", "routers", "fast-triage.yaml"), "utf8")).toContain(
      "fast-triage",
    );

    // 6. Benchmarks: list, run, add case, and read Pareto report
    const listRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.benchmarks}`, { headers }),
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as BenchmarkListResponse;
    expect(list.suites.map((s) => s.name)).toEqual(["core-pareto"]);

    const addCaseRes = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/core-pareto/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Fix webhook retry dedupe",
          sourceRunId: "r_555",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(addCaseRes.status).toBe(201);
    const detailAfterAdd = (await addCaseRes.json()) as BenchmarkDetailResponse;
    expect(detailAfterAdd.cases).toHaveLength(2);

    const runRes = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/core-pareto/run`, {
        method: "POST",
        headers,
      }),
    );
    expect(runRes.status).toBe(200);
    const report = (await runRes.json()) as BenchmarkReportView;
    expect(report.totalCases).toBe(2);
    expect(report.frontiers.costVsQuality.length).toBeGreaterThan(0);
    expect(report.recommendations.bestQuality).not.toBeNull();
  });

  describe("adding a case to a suite file", () => {
    async function addCase(suite: string) {
      const dir = makeWorkspace();
      const file = join(dir, ".factory", "benchmarks", "notes.yaml");
      writeFileSync(file, suite);
      const server = createApp({
        source: memorySource(),
        version: "0.2.0",
        me: LOCAL_OWNER,
        port: () => 43110,
        benchmarks: { factoryDir: dir },
      });
      const res = await server.fetch(
        new Request(`${ORIGIN}/api/v0/benchmarks/notes/cases`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Fix webhook retry dedupe",
            sourceRunId: "r_555",
            expectedGates: { unit_tests: "pass" },
          }),
        }),
      );
      const list = await server.fetch(
        new Request(`${ORIGIN}${API_ROUTES.benchmarks}`, { headers }),
      );
      const { suites } = (await list.json()) as BenchmarkListResponse;
      return { res, text: readFileSync(file, "utf8"), names: suites.map((s) => s.name) };
    }
    const head = `# yaml-language-server: $schema=../.schemas/benchmark-suite.schema.json
# Owned by the platform team.
apiVersion: factory/v1beta1
kind: BenchmarkSuite
metadata: { name: notes }
spec:
  workflow: dev.issue-to-pr
  repetitions: 3 # 5 costs about $40 a run

  variants:
    - id: sonnet
      model: anthropic/claude-sonnet-4-5
    # - id: mini
    #   model: openai/gpt-4.1-mini
`;
    const added = `    - id: fix-webhook-retry-dedupe
      title: Fix webhook retry dedupe
      source_run_id: r_555
      split: test
      expected_gates:
        unit_tests: pass
`;

    it("keeps the file's comments, blank lines and style", async () => {
      const suite = `${head}  cases:
    # Regression for the November outage.
    - id: token-expiry
      title: Fix token expiry
      expected_gates: { unit_tests: pass }
`;
      const { res, text } = await addCase(suite);
      expect(res.status).toBe(201);
      expect(text).toBe(suite + added);
    });

    it("starts the list in a suite without cases", async () => {
      const { res, text } = await addCase(head);
      expect(res.status).toBe(201);
      expect(text).toBe(`${head}  cases:\n${added}`);
    });

    it.each([
      ["an alias", "&spec", "spec: *spec\n"],
      ["a merge key", "", ""],
    ])("adds to a spec supplied by %s", async (_, anchor, spec) => {
      const { res, text, names } = await addCase(`%YAML 1.1
---
# Owned by the platform team.
apiVersion: factory/v1beta1
kind: BenchmarkSuite
metadata: { name: notes }
<<:
  spec: ${anchor}
    workflow: dev.issue-to-pr
    variants: [{ id: sonnet }]
    cases:
      - { id: first, title: First, expected_gates: { unit_tests: pass } }
${spec}`);
      expect(res.status).toBe(201);
      const { cases } = (await res.json()) as BenchmarkDetailResponse;
      expect(cases.map((c) => c.id)).toEqual(["first", "fix-webhook-retry-dedupe"]);
      expect(names).toContain("notes");
      expect(text).toContain("# Owned by the platform team.");
    });

    it.each(["a file", "memory"])("keeps both of two overlapping cases in %s", async (where) => {
      const dir = makeWorkspace();
      const file = join(dir, ".factory", "benchmarks", "notes.yaml");
      if (where === "a file") writeFileSync(file, head);
      const server = createApp({
        source: memorySource(),
        version: "0.2.0",
        me: LOCAL_OWNER,
        port: () => 43110,
        benchmarks: where === "a file" ? { factoryDir: dir } : { suites: [parseYaml(head)] },
      });
      const add = (title: string, before?: () => Promise<unknown>) =>
        server.fetch(
          new Request(`${ORIGIN}/api/v0/benchmarks/notes/cases`, {
            method: "POST",
            headers,
            // The body arrives once `before` is done, which starts when the server reads it.
            body: new ReadableStream(
              {
                async pull(controller) {
                  await before?.();
                  const body = JSON.stringify({ title, expectedGates: { unit_tests: "pass" } });
                  controller.enqueue(new TextEncoder().encode(body));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
            duplex: "half",
          } as RequestInit),
        );
      let second: Response | undefined;
      const first = await add("Slow", async () => {
        second = await add("Fast");
      });
      expect([first.status, second?.status]).toEqual([201, 201]);
      const { cases } = (await first.json()) as BenchmarkDetailResponse;
      expect(cases.map((c) => c.id)).toEqual(["fast", "slow"]);
      if (where === "a file")
        expect(parseYaml(readFileSync(file, "utf8")).spec.cases).toHaveLength(2);
    });

    it("refuses a case that would stop the suite from loading, and leaves the file alone", async () => {
      const cases = Array.from(
        { length: 200 },
        (_, i) =>
          `    - { id: case-${i}, title: Case ${i}, expected_gates: { unit_tests: pass } }\n`,
      );
      const suite = `${head}  cases:\n${cases.join("")}`;
      const { res, text, names } = await addCase(suite);
      expect(res.status).toBe(409);
      expect(text).toBe(suite);
      expect(names).toContain("notes");
    });
  });

  it("returns 404 (not 405) when optional studio/benchmark/resource routes are omitted, and 200 when mounted empty", async () => {
    const bare = createApp({
      source: memorySource([]),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 7347,
    });
    const headers = { host: "127.0.0.1:7347", origin: ORIGIN };
    for (const route of [
      API_ROUTES.benchmarks,
      API_ROUTES.configTree,
      API_ROUTES.resources,
      API_ROUTES.quickCommands,
    ]) {
      const res = await bare.fetch(new Request(`${ORIGIN}${route}`, { headers }));
      expect(res.status).toBe(404);
    }

    const empty = createApp({
      source: memorySource([]),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 7347,
      configStudio: { writable: false },
      benchmarks: {},
      resources: {},
    });
    const benchRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.benchmarks}`, { headers }),
    );
    expect(benchRes.status).toBe(200);
    expect((await benchRes.json()) as BenchmarkListResponse).toEqual({ suites: [] });

    const treeRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }),
    );
    expect(treeRes.status).toBe(200);
    expect((await treeRes.json()) as ConfigTreeResponse).toMatchObject({
      writable: false,
      entries: [],
    });

    const resourcesRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.resources}`, { headers }),
    );
    expect(resourcesRes.status).toBe(200);
    const qcRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.quickCommands}`, { headers }),
    );
    expect(qcRes.status).toBe(200);
  });
});
