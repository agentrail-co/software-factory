import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyConfig, configTargets } from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-config-documents-"));
  temps.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const gate = (name: string, run = "bun test") =>
  `apiVersion: factory/v1beta1\nkind: Gate\nmetadata: { name: ${name} }\nspec: { kind: command, run: ${run}, enforcement: advisory }\n`;
const workflow = (version: number) =>
  `apiVersion: factory/v1beta1\nkind: WorkflowTemplate\nmetadata: { name: dev.fix, version: ${version} }\nextends: dev.issue-to-pr@1\nspec: {}\n`;

const INSTALLED = {
  ".factory/gates/lint.yaml": gate("lint"),
  ".factory/gates/our-tests.yml": gate("unit"),
  ".factory/gates/broken.yaml": "kind: [\n",
  ".factory/workflows/dev.fix.yaml": workflow(1),
};

describe("configTargets", () => {
  it("names the files that applyConfig writes", async () => {
    const cases: [text: string, path: string][] = [
      [gate("lint", "changed"), "gates/lint.yaml"],
      [gate("unit", "changed"), "gates/our-tests.yml"],
      [gate("broken"), "gates/broken.yaml"],
      [gate("types"), "gates/types.yaml"],
      [`${workflow(1)}# changed\n`, "workflows/dev.fix.yaml"],
      [workflow(2), "workflows/dev.fix.v2.yaml"],
      [workflow(3), "workflows/dev.fix.v3.yaml"],
    ];
    const repo = directory(INSTALLED);
    const texts = cases.map(([text]) => text);
    const paths = cases.map(([, path]) => path);
    expect(configTargets(join(repo, ".factory"), texts)).toEqual(
      paths.map((value) => ({ ok: true, value })),
    );

    // The names of the source files don't matter.
    const source = directory(Object.fromEntries(texts.map((text, i) => [`${i}.yaml`, text])));
    const applied = await applyConfig(repo, source, async () => {});
    expect(applied.ok && applied.value.map((change) => change.path)).toEqual([...paths].sort());
    for (const [text, path] of cases)
      expect(readFileSync(join(repo, ".factory", path), "utf8")).toBe(text);
  });

  it("fails where applyConfig does, and says for which document", async () => {
    const taken = { ...INSTALLED, ".factory/gates/types.yaml": gate("other") };
    for (const [files, texts] of [
      [taken, [gate("lint"), gate("types")]],
      [INSTALLED, [gate("lint"), gate("lint", "again")]],
      [INSTALLED, ["kind: Gate\n"]],
    ] as const) {
      const repo = directory(files);
      const targets = configTargets(join(repo, ".factory"), texts);
      const source = directory(Object.fromEntries(texts.map((text, i) => [`${i}.yaml`, text])));
      const refused = targets.filter((target) => !target.ok);
      expect(refused).toEqual([targets.at(-1)]);
      expect(await applyConfig(repo, source, async () => {})).toEqual(refused[0]);
    }
  });
});
