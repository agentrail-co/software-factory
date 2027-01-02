import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import type { Problem } from "../src/problems.ts";
import type { ValidationReport } from "../src/validate.ts";

/**
 * A `github.pull_request` source feeds verify-only, and verify reads it from factory.yaml alone.
 * Written in a workflow's own `spec.intake.sources` it would admit no pull request, so
 * `factory validate` refuses it there (#515) and keeps accepting it in factory.yaml.
 */
const CODE = "workflow-pull-request-source";

function workflow(name: string, extra: string[]): string {
  return [
    "apiVersion: factory/v1beta1",
    "kind: WorkflowTemplate",
    `metadata: { name: ${name}, domain: software, version: 1 }`,
    "spec:",
    ...extra,
    "  stages:",
    "    - { id: verify, kind: gate, gates: [lint] }",
    "",
  ].join("\n");
}

const prSource = [
  "      - id: verify_prs",
  "        type: github.pull_request",
  '        filter: { labels: ["factory:verify"] }',
];

function inRepo<T>(setup: (factory: string) => void, check: (repo: string) => T): T {
  const repo = mkdtempSync(join(tmpdir(), "sf-workflow-pr-source-"));
  try {
    const factory = join(repo, ".factory");
    cpSync(join(import.meta.dirname, "fixtures/valid-minimal/.factory"), factory, {
      recursive: true,
    });
    setup(factory);
    return check(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function validate(args: string[], cwd: string): ValidationReport {
  return JSON.parse(run(["validate", ...args, "--json"], { cwd }).stdout) as ValidationReport;
}

const found = (report: ValidationReport): Problem[] =>
  report.problems.filter((p) => p.code === CODE);

describe("factory validate: github.pull_request sources in a workflow", () => {
  it("refuses one in a workflow's own intake sources, at the source's type", () => {
    const report = inRepo(
      (factory) =>
        writeFileSync(
          join(factory, "workflows/verify.prs.yaml"),
          workflow("verify.prs", ["  intake:", "    sources:", ...prSource]),
        ),
      (repo) => validate([repo], repo),
    );
    expect(report.ok).toBe(false);
    const problems = found(report);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      severity: "error",
      file: expect.stringContaining("workflows/verify.prs.yaml"),
      pointer: "/spec/intake/sources/0/type",
    });
    expect(problems[0]?.message).toContain("factory.yaml");
    expect(problems[0]?.message).toContain("github.pull_request_opened");
    expect(problems[0]?.message).toContain("github.pull_request_synchronized");
  });

  it("points at each such source, wherever it sits in the list", () => {
    const report = inRepo(
      (factory) =>
        writeFileSync(
          join(factory, "workflows/verify.prs.yaml"),
          workflow("verify.prs", [
            "  intake:",
            "    sources:",
            "      - { id: opened, type: github.pull_request_opened }",
            ...prSource,
            "      - id: again",
            "        type: github.pull_request",
          ]),
        ),
      (repo) => validate([repo], repo),
    );
    expect(found(report).map((p) => p.pointer)).toEqual([
      "/spec/intake/sources/1/type",
      "/spec/intake/sources/2/type",
    ]);
  });

  it("refuses it when validating the workflow file alone", () => {
    const report = inRepo(
      (factory) =>
        writeFileSync(
          join(factory, "workflows/verify.prs.yaml"),
          workflow("verify.prs", ["  intake:", "    sources:", ...prSource]),
        ),
      (repo) => validate([join(repo, ".factory/workflows/verify.prs.yaml")], repo),
    );
    expect(found(report).map((p) => p.pointer)).toEqual(["/spec/intake/sources/0/type"]);
  });

  it("keeps accepting a github.pull_request source in factory.yaml", () => {
    const report = inRepo(
      (factory) => {
        writeFileSync(join(factory, "workflows/verify.prs.yaml"), workflow("verify.prs", []));
        writeFileSync(
          join(factory, "factory.yaml"),
          [
            "apiVersion: factory/v1beta1",
            "kind: Factory",
            "metadata: { name: demo }",
            "spec:",
            "  intake:",
            "    sources:",
            "      - type: github.issue_labeled",
            "        when: \"work.labels.exists(l, l == 'factory')\"",
            "        workflow: dev.issue-to-pr",
            ...prSource,
            "        workflow: verify.prs",
            "  pools:",
            "    laptop: { providers: [{ type: docker, isolation: container }] }",
            "  routing:",
            "    - { default: laptop }",
            "  defaults: { runner: default }",
            "",
          ].join("\n"),
        );
      },
      (repo) => validate([repo], repo),
    );
    expect(found(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("accepts the pull request work sources in a workflow", () => {
    const report = inRepo(
      (factory) =>
        writeFileSync(
          join(factory, "workflows/verify.prs.yaml"),
          workflow("verify.prs", [
            "  intake:",
            "    sources:",
            "      - { id: opened, type: github.pull_request_opened }",
            "      - { id: synchronized, type: github.pull_request_synchronized }",
          ]),
        ),
      (repo) => validate([repo], repo),
    );
    expect(found(report)).toEqual([]);
  });

  it("reports a base template's source on the base only, not on an overlay of it", () => {
    const report = inRepo(
      (factory) => {
        writeFileSync(
          join(factory, "workflows/verify.prs.yaml"),
          workflow("verify.prs", ["  intake:", "    sources:", ...prSource]),
        );
        writeFileSync(
          join(factory, "workflows/verify.prs.local.yaml"),
          [
            "apiVersion: factory/v1beta1",
            "kind: WorkflowTemplate",
            "metadata: { name: verify.prs.local, domain: software, version: 1 }",
            "extends: verify.prs@1",
            "spec: {}",
            "",
          ].join("\n"),
        );
      },
      (repo) => validate([repo], repo),
    );
    expect(found(report).map((p) => p.file)).toEqual([
      expect.stringContaining("workflows/verify.prs.yaml"),
    ]);
  });
});
