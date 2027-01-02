/** `.factory/worktree.yaml` is the workspace daemon's. Everything that reads the folder agrees. */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConfig } from "@agentrail/config";
import { readFactoryDir } from "@agentrail/workflow";
import { afterEach, expect, it } from "vitest";
import { diffOtherFiles } from "../src/plan-files.ts";
import { loadWorkspace } from "../src/workspace.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function factory(name?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-worktree-config-"));
  dirs.push(dir);
  const root = join(dir, ".factory");
  mkdirSync(root);
  writeFileSync(
    join(root, "factory.yaml"),
    "apiVersion: factory/v1beta1\nkind: Factory\nmetadata: { name: acme }\nspec: {}\n",
  );
  if (name) writeFileSync(join(root, name), '{ "envCopy": [".env"] }\n');
  return root;
}

it("is no factory document to any reader, however its name is spelled", async () => {
  const plain = factory();
  for (const name of ["worktree.yaml", "WorkTree.YAML"]) {
    const root = factory(name);
    expect(readdirSync(root)).toContain(name);
    const read = readFactoryDir(root);
    expect(read.ok && read.value.map((d) => d.file)).toEqual([".factory/factory.yaml"]);
    const apply = (source: string) =>
      applyConfig(join(factory(), ".."), source, async () => ({ ok: true }) as never, true);
    expect(await apply(root)).toEqual(await apply(plain));
    expect(diffOtherFiles(loadWorkspace(plain), loadWorkspace(root))).toEqual([]);
    // The daemon reads one spelling, so the other is worth a warning
    expect(loadWorkspace(root).problems.map((p) => p.message)).toEqual(
      name === "worktree.yaml" ? [] : [expect.stringContaining("no effect")],
    );
  }
});

it("keeps nested gates named worktree.yaml even alongside gates/factory.yaml", async () => {
  const root = factory("worktree.yaml");
  rmSync(join(root, "factory.yaml"));
  const gatesDir = join(root, "gates");
  mkdirSync(gatesDir);
  const gate = (name: string) =>
    `apiVersion: factory/v1beta1\nkind: Gate\nmetadata: { name: ${name} }\nspec:\n  kind: builtin.diff_limits\n  max_files: 40\n  max_lines: 1500\n  enforcement: soft_mandatory\n`;
  writeFileSync(join(gatesDir, "factory.yaml"), gate("factory"));
  writeFileSync(join(gatesDir, "worktree.yaml"), gate("worktree"));
  const result = await applyConfig(
    join(factory(), ".."),
    root,
    async () => ({ ok: true }) as never,
    true,
  );
  expect(result).toMatchObject({ ok: true });
  if (result.ok) {
    const paths = result.value.map((c) => c.path);
    expect(paths).toContain("gates/factory.yaml");
    expect(paths).toContain("gates/worktree.yaml");
  }
});
