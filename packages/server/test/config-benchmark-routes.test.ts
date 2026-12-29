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

/**
 * Asserts `next` is `original` with exactly one contiguous block inserted: the bytes before the
 * insertion and the bytes after it are identical to the original's. Any reformatting of untouched
 * text (collapsed blank lines, CRLF rewritten to LF, a dropped trailing line) fails this.
 */
function expectSingleInsertion(original: string, next: string): void {
  expect(next.length).toBeGreaterThan(original.length);
  const added = next.length - original.length;
  let at = 0;
  while (at < original.length && next[at] === original[at]) at++;
  expect(next.slice(0, at)).toBe(original.slice(0, at));
  expect(next.slice(at + added)).toBe(original.slice(at));
}

/** A block-style `spec:` with the given `cases` lines (none for a suite with no `cases` key). */
function blockSpec(...caseLines: string[]): string[] {
  return [
    "spec:",
    "  workflow: dev.issue-to-pr",
    "  variants:",
    "    - id: baseline",
    "      baseline: true",
    "      model: anthropic/claude-sonnet-4-5",
    ...caseLines,
  ];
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

  // #501: adding a case edits the file in place, so comments, blank lines, the schema line and
  // commented-out variants survive — a full rewrite from the parsed object would delete them.
  it("preserves comments and formatting when adding a benchmark case", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-preserve-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", "core.yaml");
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    const original = `# yaml-language-server: $schema=../.schemas/benchmark-suite.schema.json
# Owned by the platform team. Ask in #platform before changing the variants.
apiVersion: ${API_VERSION}
kind: BenchmarkSuite
metadata:
  name: core
spec:
  workflow: dev.issue-to-pr
  repetitions: 3 # 5 costs about $40 a run
  variants:
    - id: baseline
      baseline: true
      model: anthropic/claude-sonnet-4-5
    # Dropped 2026-11: gpt-4.1-mini failed the auth cases 3 times out of 3.
    # - id: mini
    #   model: openai/gpt-4.1-mini
  cases:
    # Regression for the November outage. Keep it.
    - id: token-expiry
      title: Fix token expiry edge case
      expected_gates: { unit_tests: pass }


# Keep two blank lines above and this trailing note.
`;
    writeFileSync(suitePath, original, "utf8");
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });

    const res = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/core/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "retry-dedupe",
          title: "Fix retry dedupe",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const text = readFileSync(suitePath, "utf8");
    // Every non-data line is still there.
    expect(text).toContain(
      "# yaml-language-server: $schema=../.schemas/benchmark-suite.schema.json",
    );
    expect(text).toContain("# Owned by the platform team.");
    expect(text).toContain("#   model: openai/gpt-4.1-mini");
    expect(text).toContain("# Regression for the November outage. Keep it.");
    expect(text).toContain("repetitions: 3 # 5 costs about $40 a run");
    // The new case was appended, and the original one kept.
    expect(text).toContain("id: token-expiry");
    expect(text).toContain("id: retry-dedupe");
    // Stronger than substrings: the result is the original with exactly one contiguous block
    // inserted, so every untouched byte — including the two blank lines and the trailing note —
    // is identical. A document re-serialize would collapse those instead.
    expectSingleInsertion(original, text);
    expect(text).toContain("\n\n\n# Keep two blank lines above and this trailing note.\n");
  });

  // #501: the same edit on a CRLF file keeps CRLF, rather than rewriting the file as LF.
  it("keeps CRLF line endings when adding a benchmark case", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-crlf-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", "crlf.yaml");
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    const original = [
      "# windows checkout",
      `apiVersion: ${API_VERSION}`,
      "kind: BenchmarkSuite",
      "metadata:",
      "  name: crlf",
      "spec:",
      "  workflow: dev.issue-to-pr",
      "  variants:",
      "    - id: baseline",
      "      baseline: true",
      "      model: anthropic/claude-sonnet-4-5",
      "  cases:",
      "    - id: first",
      "      title: First",
      "      expected_gates: { unit_tests: pass }",
      "",
    ].join("\r\n");
    writeFileSync(suitePath, original, "utf8");
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });

    const res = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/crlf/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "second",
          title: "Second",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const text = readFileSync(suitePath, "utf8");
    expect(text).toContain("\r\n    - id: second\r\n");
    // No stray LF-only line ends were introduced anywhere.
    expect(text.split("\n").length - 1).toBe(text.split("\r\n").length - 1);
    expectSingleInsertion(original, text);
  });

  // #507 review: the schema allows far more layouts than a plain block sequence. Every one of
  // them must preserve untouched text, not fall back to re-serializing the whole document, and
  // none may be rejected: inserting before a closing bracket used to produce `},, {…}` on a
  // trailing comma, and `]` at the mapping key's own indentation on a multiline flow sequence.
  it.each([
    {
      shape: "a flow sequence",
      specLines: blockSpec("  cases: [{ id: first, title: First, expected_gates: { u: pass } }]"),
    },
    {
      shape: "a flow sequence ending in a comma",
      specLines: blockSpec("  cases: [{ id: first, title: First, expected_gates: { u: pass } },]"),
    },
    {
      shape: "a multiline flow sequence",
      specLines: blockSpec(
        "  cases: [",
        "    { id: first, title: First, expected_gates: { u: pass } }",
        "  ]",
      ),
    },
    {
      shape: "an inline item with a trailing comment",
      specLines: blockSpec(
        "  cases:",
        "    - { id: first, title: First, expected_gates: { u: pass } } # the original case",
      ),
    },
    {
      // The dash is not on the line holding the item's first key here.
      shape: "a bare dash on its own line",
      specLines: blockSpec(
        "  cases:",
        "    -",
        "      id: first",
        "      title: First - with a hyphen in it",
        "      expected_gates: { u: pass }",
      ),
    },
    // `cases: []` is not covered: the schema sets minItems 1, so such a file never loads.
    { shape: "no cases key", specLines: blockSpec() },
    {
      shape: "an inline spec with no cases key",
      specLines: [
        "spec: { workflow: dev.issue-to-pr, variants: [{ id: baseline, baseline: true }] }",
      ],
    },
  ])("preserves untouched text when the suite has $shape", async ({ specLines }) => {
    const name = "flowy";
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-shape-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", `${name}.yaml`);
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    const original = [
      "# keep this schema line",
      `apiVersion: ${API_VERSION}`,
      "kind: BenchmarkSuite",
      "metadata:",
      `  name: ${name}`,
      ...specLines,
      "",
      "",
      "# trailing note kept after two blank lines",
      "",
    ].join("\r\n");
    writeFileSync(suitePath, original, "utf8");
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });

    const res = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/${name}/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "added",
          title: "Added",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const text = readFileSync(suitePath, "utf8");
    expect(text).toContain("added");
    // CRLF, both blank lines and the trailing note survive, and nothing else moved.
    expect(text).toContain("# keep this schema line");
    expect(text).toContain("\r\n\r\n\r\n# trailing note kept after two blank lines");
    expect(text.split("\n").length - 1).toBe(text.split("\r\n").length - 1);
    expectSingleInsertion(original, text);
  });

  // #501: adding a case past the schema's 200-case cap is refused, and the file is untouched.
  it("refuses a case that would make the suite exceed the 200-case cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-cap-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", "full.yaml");
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    const cases = Array.from(
      { length: 200 },
      (_, i) =>
        `    - id: case-${i}\n      title: Case ${i}\n      expected_gates: { unit_tests: pass }`,
    ).join("\n");
    const original = `apiVersion: ${API_VERSION}
kind: BenchmarkSuite
metadata:
  name: full
spec:
  workflow: dev.issue-to-pr
  variants:
    - id: baseline
      baseline: true
      model: anthropic/claude-sonnet-4-5
  cases:
${cases}
`;
    writeFileSync(suitePath, original, "utf8");
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });

    const res = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/full/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "one-too-many",
          title: "One too many",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(res.status).toBe(409);
    // The file is byte-for-byte unchanged: no over-cap suite was written.
    expect(readFileSync(suitePath, "utf8")).toBe(original);
  });

  // #507 review: a `cases` key written as an alias is invisible to `doc.getIn`, so the document
  // edit used to add a second, literal `cases` holding only the new case. That validates and
  // returns 201 while dropping every case the suite already had. The write is now held to the
  // same data check as the splice, and re-serializing the appended suite is the last resort.
  it("keeps existing cases when the suite's cases key is an alias", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-alias-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", "aliased.yaml");
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    writeFileSync(
      suitePath,
      [
        `apiVersion: ${API_VERSION}`,
        "kind: BenchmarkSuite",
        "metadata: { name: aliased, description: &key cases }",
        "spec:",
        "  workflow: dev.issue-to-pr",
        "  variants: [{ id: baseline, baseline: true }]",
        "  *key : [{ id: first, title: First, expected_gates: { u: pass } }]",
        "",
      ].join("\n"),
      "utf8",
    );
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });

    const res = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/aliased/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "added",
          title: "Added",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const written = parseYaml(readFileSync(suitePath, "utf8")) as {
      spec: { cases: { id: string }[] };
    };
    // Both cases survive. Before the fix this was ["added"] alone.
    expect(written.spec.cases.map((x) => x.id)).toEqual(["first", "added"]);
  });

  // #507 review: the suite used to be read before the request body was awaited, so two overlapping
  // adds both built on the same snapshot. Both duplicate-ID checks passed and the file ended up
  // with the same id twice — the schema does not require unique ids, so nothing caught it.
  it("refuses a duplicate id from an add that overlaps another", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-bench-race-"));
    temps.push(dir);
    const suitePath = join(dir, ".factory", "benchmarks", "racy.yaml");
    mkdirSync(join(dir, ".factory", "benchmarks"), { recursive: true });
    writeFileSync(
      suitePath,
      [
        `apiVersion: ${API_VERSION}`,
        "kind: BenchmarkSuite",
        "metadata:",
        "  name: racy",
        "spec:",
        "  workflow: dev.issue-to-pr",
        "  variants:",
        "    - id: baseline",
        "      baseline: true",
        "  cases:",
        "    - id: first",
        "      title: First",
        "      expected_gates: { unit_tests: pass }",
        "",
      ].join("\n"),
      "utf8",
    );
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      benchmarks: { factoryDir: dir },
    });
    const post = () =>
      server.fetch(
        new Request(`${ORIGIN}/api/v0/benchmarks/racy/cases`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: "same-id",
            title: "Same id",
            expectedGates: { unit_tests: "pass" },
          }),
        }),
      );

    // Started together, so the second resumes from its body parse only after the first has written.
    const [a, b] = await Promise.all([post(), post()]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const written = parseYaml(readFileSync(suitePath, "utf8")) as {
      spec: { cases: { id: string }[] };
    };
    expect(written.spec.cases.map((x) => x.id)).toEqual(["first", "same-id"]);
  });
});
