import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import type { ValidationReport } from "../src/validate.ts";

/**
 * `factory validate` checks a `builtin.protected_paths` gate's `paths_file` the way the
 * gate reads it, so a missing file or an unreadable glob is reported here instead of
 * erroring on every `factory gate run`.
 */
function validateWith(setup: (factory: string) => void): ValidationReport {
  const repo = mkdtempSync(join(tmpdir(), "sf-protected-paths-"));
  try {
    const factory = join(repo, ".factory");
    cpSync(join(import.meta.dirname, "fixtures/valid-minimal/.factory"), factory, {
      recursive: true,
    });
    writeFileSync(
      join(factory, "gates/protected_paths.yaml"),
      [
        "apiVersion: factory/v1beta1",
        "kind: Gate",
        "metadata: { name: protected_paths }",
        "spec:",
        "  kind: builtin.protected_paths",
        "  paths_file: policy/protected-paths.txt",
        "  enforcement: hard_mandatory",
        "",
      ].join("\n"),
    );
    setup(factory);
    const out = run(["validate", repo, "--json"], { cwd: repo });
    return JSON.parse(out.stdout) as ValidationReport;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function writePaths(factory: string, text: string): void {
  mkdirSync(join(factory, "policy"), { recursive: true });
  writeFileSync(join(factory, "policy/protected-paths.txt"), text);
}

/** Replaces the standalone gate with one whose `paths_file` is the given YAML scalar. */
function rewriteGate(factory: string, pathsFile: string, extra: string[] = []): void {
  writeFileSync(
    join(factory, "gates/protected_paths.yaml"),
    [
      "apiVersion: factory/v1beta1",
      "kind: Gate",
      "metadata: { name: protected_paths }",
      "spec:",
      "  kind: builtin.protected_paths",
      `  paths_file: ${pathsFile}`,
      ...extra,
      "  enforcement: hard_mandatory",
      "",
    ].join("\n"),
  );
}

const codes = (report: ValidationReport) => report.problems.map((p) => p.code);

describe("factory validate protected_paths paths_file", () => {
  it("reports a missing paths_file", () => {
    const report = validateWith(() => {});
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("missing-paths-file");
  });

  it("reports a glob the gate can't read, with its line number", () => {
    const report = validateWith((factory) =>
      writePaths(factory, "# protected\nsecrets/**\nsecret dir/**\n"),
    );
    const problem = report.problems.find((p) => p.code === "invalid-paths-glob");
    expect(problem?.message).toContain("protected-paths.txt:3");
    expect(problem?.message).toContain('"secret dir/**"');
  });

  it("reports a paths_file with no globs", () => {
    const report = validateWith((factory) => writePaths(factory, "# nothing yet\n\n"));
    expect(codes(report)).toContain("empty-paths-file");
  });

  it("reports a symlinked paths_file", () => {
    const report = validateWith((factory) => {
      mkdirSync(join(factory, "policy"), { recursive: true });
      writeFileSync(join(factory, "policy/shared.txt"), "secrets/**\n");
      symlinkSync("shared.txt", join(factory, "policy/protected-paths.txt"));
    });
    expect(codes(report)).toContain("invalid-paths-file");
  });

  it("accepts a regular paths_file with readable globs", () => {
    const report = validateWith((factory) =>
      writePaths(factory, "# protected\nsecrets/**\n.factory/**\n"),
    );
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("checks a paths_file on a gate inline in a workflow", () => {
    const report = validateWith((factory) => {
      writePaths(factory, "secrets/**\n");
      const workflow = join(factory, "workflows/dev.issue-to-pr.yaml");
      writeFileSync(
        workflow,
        [
          "apiVersion: factory/v1beta1",
          "kind: WorkflowTemplate",
          "metadata: { name: dev.issue-to-pr, domain: software, version: 7 }",
          "spec:",
          "  defaults: { permissions: read_only, runner: default }",
          "  artifacts:",
          "    change: { type: git/pull_request }",
          "  stages:",
          "    - id: implement",
          "      kind: agent",
          "      profile: bugfix-small",
          "      outputs: [change]",
          "      gates: [guard]",
          "  gates:",
          "    guard:",
          "      kind: builtin.protected_paths",
          "      paths_file: policy/missing.txt",
          "      enforcement: hard_mandatory",
          "",
        ].join("\n"),
      );
    });
    expect(codes(report)).toContain("missing-paths-file");
  });

  it("checks a paths_file patched by a workflow overlay that inherits the gate kind", () => {
    const report = validateWith((factory) => {
      writePaths(factory, "secrets/**\n");
      writeFileSync(
        join(factory, "workflows/base.flow.yaml"),
        [
          "apiVersion: factory/v1beta1",
          "kind: WorkflowTemplate",
          "metadata: { name: base.flow, domain: software, version: 1 }",
          "spec:",
          "  defaults: { permissions: read_only, runner: default }",
          "  artifacts:",
          "    change: { type: git/pull_request }",
          "  stages:",
          "    - id: implement",
          "      kind: agent",
          "      profile: bugfix-small",
          "      outputs: [change]",
          "      gates: [guard]",
          "  gates:",
          "    guard:",
          "      kind: builtin.protected_paths",
          "      paths_file: policy/protected-paths.txt",
          "      enforcement: hard_mandatory",
          "",
        ].join("\n"),
      );
      // The overlay only patches `paths_file`; `kind` is inherited from the base template.
      writeFileSync(
        join(factory, "workflows/app.flow.yaml"),
        [
          "apiVersion: factory/v1beta1",
          "kind: WorkflowTemplate",
          "metadata: { name: app.flow, version: 1 }",
          "extends: base.flow@1",
          "spec:",
          "  gates:",
          "    guard:",
          "      paths_file: policy/missing.txt",
          "",
        ].join("\n"),
      );
    });
    expect(codes(report)).toContain("missing-paths-file");
  });

  it("rejects a paths_file that traverses out of .factory/", () => {
    for (const pathsFile of ['"../outside.txt"', '"..\\\\outside.txt"', '"/tmp/outside.txt"']) {
      const report = validateWith((factory) => rewriteGate(factory, pathsFile));
      expect(codes(report)).toContain("invalid-paths-file");
    }
  });

  it("accepts an empty paths_file when the gate sets inline paths", () => {
    const report = validateWith((factory) => {
      writePaths(factory, "# nothing yet\n\n");
      rewriteGate(factory, "policy/protected-paths.txt", ["  paths: [secrets/**]"]);
    });
    expect(codes(report)).not.toContain("empty-paths-file");
  });

  it("reports a paths_file under a symlinked parent directory", () => {
    const report = validateWith((factory) => {
      mkdirSync(join(factory, "real-policy"), { recursive: true });
      writeFileSync(join(factory, "real-policy/protected-paths.txt"), "secrets/**\n");
      symlinkSync(join(factory, "real-policy"), join(factory, "policy"));
    });
    expect(codes(report)).toContain("invalid-paths-file");
  });

  it("reports each occurrence of a repeated invalid glob with its own line", () => {
    const report = validateWith((factory) =>
      writePaths(factory, "secret dir/**\nsecrets/**\nsecret dir/**\n"),
    );
    const messages = report.problems
      .filter((p) => p.code === "invalid-paths-glob")
      .map((p) => p.message);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("protected-paths.txt:1");
    expect(messages[1]).toContain("protected-paths.txt:3");
  });
});

/**
 * Inline `paths` on a `builtin.protected_paths` gate go through the same matcher as the paths
 * file (#489): a glob the gate can't read is reported where it is written, with its pointer.
 */
function validateFiles(
  files: Record<string, string>,
  target: (repo: string) => string = (repo) => repo,
): ValidationReport {
  const repo = mkdtempSync(join(tmpdir(), "sf-protected-inline-"));
  try {
    const factory = join(repo, ".factory");
    cpSync(join(import.meta.dirname, "fixtures/valid-minimal/.factory"), factory, {
      recursive: true,
    });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(factory, file), text);
    const out = run(["validate", target(repo), "--json"], { cwd: repo });
    return JSON.parse(out.stdout) as ValidationReport;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function gateFile(lines: string[]): string {
  return [
    "apiVersion: factory/v1beta1",
    "kind: Gate",
    "metadata: { name: protected_paths }",
    "spec:",
    "  kind: builtin.protected_paths",
    ...lines,
    "  enforcement: hard_mandatory",
    "",
  ].join("\n");
}

function flowFile(name: string, gate: string[], extra: string[] = []): string {
  return [
    "apiVersion: factory/v1beta1",
    "kind: WorkflowTemplate",
    `metadata: { name: ${name}, domain: software, version: 1 }`,
    ...extra,
    "spec:",
    "  defaults: { permissions: read_only, runner: default }",
    "  artifacts:",
    "    change: { type: git/pull_request }",
    "  stages:",
    "    - id: implement",
    "      kind: agent",
    "      profile: bugfix-small",
    "      outputs: [change]",
    "      gates: [guard]",
    "  gates:",
    "    guard:",
    ...gate,
    "",
  ].join("\n");
}

const inlineGlobProblems = (report: ValidationReport) =>
  report.problems
    .filter((p) => p.code === "invalid-paths-glob")
    .map((p) => ({ file: p.file, pointer: p.pointer, message: p.message }));

describe("factory validate protected_paths inline paths", () => {
  it("reports each inline glob the gate can't read, at its entry", () => {
    const report = validateFiles({
      "gates/protected_paths.yaml": gateFile(['  paths: [".", "secrets/**", "./"]']),
    });
    expect(report.ok).toBe(false);
    const problems = inlineGlobProblems(report);
    expect(problems.map((p) => p.pointer)).toEqual(["/spec/paths/0", "/spec/paths/2"]);
    expect(problems[0]?.message).toContain('"."');
    expect(problems[0]?.message).toContain("the pattern is empty");
    expect(problems[1]?.message).toContain('"./"');
  });

  it("reports globs over the matcher's length and alternative limits", () => {
    const braces = "{a,b}".repeat(7);
    const long = `${"x".repeat(1025)}/**`;
    const report = validateFiles({
      "gates/protected_paths.yaml": gateFile([`  paths: ["${braces}", "${long}"]`]),
    });
    const problems = inlineGlobProblems(report);
    expect(problems.map((p) => p.pointer)).toEqual(["/spec/paths/0", "/spec/paths/1"]);
    expect(problems[0]?.message).toContain("alternatives");
    expect(problems[1]?.message).toContain("longer than 1024");
  });

  it("checks inline paths next to a paths_file", () => {
    const report = validateWith((factory) => {
      writePaths(factory, "secrets/**\n");
      rewriteGate(factory, "policy/protected-paths.txt", ['  paths: ["."]']);
    });
    expect(inlineGlobProblems(report).map((p) => p.pointer)).toEqual(["/spec/paths/0"]);
    expect(codes(report)).toEqual(["invalid-paths-glob"]);
  });

  it("reports each occurrence of a repeated invalid inline glob", () => {
    const report = validateFiles({
      "gates/protected_paths.yaml": gateFile(['  paths: [".", "secrets/**", "."]']),
    });
    expect(inlineGlobProblems(report).map((p) => p.pointer)).toEqual([
      "/spec/paths/0",
      "/spec/paths/2",
    ]);
  });

  it("accepts inline globs the gate can read", () => {
    const report = validateFiles({
      "gates/protected_paths.yaml": gateFile(['  paths: ["secrets/**", ".factory/**", "*.pem"]']),
    });
    expect(inlineGlobProblems(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("checks a gate inline in a workflow", () => {
    const report = validateFiles({
      "workflows/guard.flow.yaml": flowFile("guard.flow", [
        "      kind: builtin.protected_paths",
        '      paths: ["secrets/**", "."]',
        "      enforcement: hard_mandatory",
      ]),
    });
    expect(inlineGlobProblems(report).map((p) => p.pointer)).toEqual(["/spec/gates/guard/paths/1"]);
  });

  it("reports a base template's inline glob once, not again on an overlay that inherits it", () => {
    const report = validateFiles({
      "workflows/base.flow.yaml": flowFile("base.flow", [
        "      kind: builtin.protected_paths",
        '      paths: ["."]',
        "      enforcement: hard_mandatory",
      ]),
      // The overlay changes the enforcement only; `kind` and `paths` come from the base.
      "workflows/app.flow.yaml": [
        "apiVersion: factory/v1beta1",
        "kind: WorkflowTemplate",
        "metadata: { name: app.flow, version: 1 }",
        "extends: base.flow@1",
        "spec:",
        "  gates:",
        "    guard:",
        "      enforcement: soft_mandatory",
        "",
      ].join("\n"),
    });
    const problems = inlineGlobProblems(report);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.file).toContain("workflows/base.flow.yaml");
    expect(problems[0]?.pointer).toBe("/spec/gates/guard/paths/0");
  });

  it("checks the inline paths an overlay sets, with the gate kind from its base", () => {
    const report = validateFiles({
      "workflows/base.flow.yaml": flowFile("base.flow", [
        "      kind: builtin.protected_paths",
        '      paths: ["secrets/**"]',
        "      enforcement: hard_mandatory",
      ]),
      "workflows/app.flow.yaml": [
        "apiVersion: factory/v1beta1",
        "kind: WorkflowTemplate",
        "metadata: { name: app.flow, version: 1 }",
        "extends: base.flow@1",
        "spec:",
        "  gates:",
        "    guard:",
        '      paths: ["./"]',
        "",
      ].join("\n"),
    });
    const problems = inlineGlobProblems(report);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.file).toContain("workflows/app.flow.yaml");
    expect(problems[0]?.pointer).toBe("/spec/gates/guard/paths/0");
  });

  it("checks inline paths when validating a Gate file alone", () => {
    const report = validateFiles(
      { "gates/protected_paths.yaml": gateFile(['  paths: ["secrets/**", "."]']) },
      (repo) => join(repo, ".factory/gates/protected_paths.yaml"),
    );
    expect(inlineGlobProblems(report).map((p) => p.pointer)).toEqual(["/spec/paths/1"]);
  });

  it("checks inline paths when validating a workflow file alone", () => {
    const report = validateFiles(
      {
        "workflows/guard.flow.yaml": flowFile("guard.flow", [
          "      kind: builtin.protected_paths",
          '      paths: ["."]',
          "      enforcement: hard_mandatory",
        ]),
      },
      (repo) => join(repo, ".factory/workflows/guard.flow.yaml"),
    );
    expect(inlineGlobProblems(report).map((p) => p.pointer)).toEqual(["/spec/gates/guard/paths/0"]);
  });
});
