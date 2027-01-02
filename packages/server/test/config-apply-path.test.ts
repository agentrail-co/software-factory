import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import {
  API_ROUTES,
  type ConfigApplyResponse,
  type ConfigValidateResponse,
} from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { applyYamlEdits, type ConfigStudioOptions } from "../src/config-routes.ts";
import { createApp, LOCAL_OWNER, memorySource } from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const doc = (kind: string, metadata: string, spec: string) =>
  `apiVersion: factory/v1beta1\nkind: ${kind}\nmetadata: { ${metadata} }\n${spec}\n`;
const FACTORY = doc(
  "Factory",
  "name: acme",
  "spec: { pools: { local: { providers: [{ type: docker, isolation: container }] } }, routing: [{ default: local }] }",
);
const GATE = doc(
  "Gate",
  "name: lint",
  "spec: { kind: command, run: bun run lint, enforcement: advisory }",
);
const WORKFLOW = doc(
  "WorkflowTemplate",
  "name: dev.fix, version: 1",
  "extends: dev.issue-to-pr@1\nspec: {}",
);
const ROUTER = doc(
  "ModelRouter",
  "name: coding-tier",
  "spec: { strategy: rules, default: { model: a/small }, rules: [{ id: high, when: \"risk.tier == 'high'\", target: { model: a/large } }] }",
);
const PROFILE = doc("TaskProfile", "name: triager", "spec: { context: { budget_tokens: 8000 } }");
const AGENT =
  "---\nname: reviewer\ndescription: Reviews\nmodel: anthropic/claude-sonnet-4-5\n---\nReview the diff.\n";
const FILES: Record<string, string> = {
  "factory.yaml": FACTORY,
  "gates/lint.yaml": GATE,
  "gates/our-tests.yml": GATE.replace("name: lint", "name: unit"),
  "profiles/triager.yaml": PROFILE,
  "routers/coding-tier.yaml": ROUTER,
  "workflows/dev.fix.yaml": WORKFLOW,
};

const ORIGIN = "http://127.0.0.1:43110";
function studio(options: Pick<ConfigStudioOptions, "proposePr"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sf-studio-path-"));
  temps.push(dir);
  const root = join(dir, ".factory");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const app = createApp({
    source: memorySource(),
    version: "0.0.0",
    me: LOCAL_OWNER,
    port: () => 43110,
    configStudio: { factoryDir: dir, ...options },
  });
  const post = async (route: string, body: object) => {
    const headers = { host: "127.0.0.1:43110", origin: ORIGIN, "content-type": "application/json" };
    const init = { method: "POST", headers, body: JSON.stringify(body) };
    const res = await app.fetch(new Request(`${ORIGIN}${route}`, init));
    return { status: res.status, body: await res.json() };
  };
  const save =
    (mode: "atomic" | "pr") =>
    async (...files: { path: string; content: string }[]) => {
      const { status, body } = await post(API_ROUTES.configApply, { mode, files });
      return { status, body: body as ConfigApplyResponse & { error?: string } };
    };
  return {
    root,
    validate: async (...files: { path: string; content: string }[]) =>
      (await post(API_ROUTES.configValidate, { files })).body as ConfigValidateResponse,
    apply: save("atomic"),
    propose: save("pr"),
    /** Every file in `.factory/` with its text. */
    disk: () =>
      Object.fromEntries(
        (readdirSync(root, { recursive: true }) as string[])
          .map((name) => join(root, name))
          .filter((file) => statSync(file).isFile())
          .map((file) => [relative(root, file).split(sep).join("/"), readFileSync(file, "utf8")]),
      ),
  };
}

describe("the file that Config Studio applies an edit to", () => {
  it("doesn't overwrite the original when a copy keeps its name", async () => {
    const copies: [path: string, content: string, original: string][] = [
      ["gates/lint_strict.yaml", GATE, "gates/lint.yaml"],
      ["gates/unit.yaml", FILES["gates/our-tests.yml"] as string, "gates/our-tests.yml"],
      ["workflows/dev.hotfix.yaml", WORKFLOW, "workflows/dev.fix.yaml"],
      ["routers/cheap.yaml", ROUTER, "routers/coding-tier.yaml"],
      ["profiles/on-call.yaml", PROFILE, "profiles/triager.yaml"],
      ["staging.yaml", FACTORY, "factory.yaml"],
    ];
    const { validate, apply, disk } = studio();
    for (const [path, content, original] of copies) {
      const file = { path, content: `${content}# the copy\n` };
      const checked = await validate(file);
      expect(checked.ok).toBe(false);
      expect(checked.diagnostics).toMatchObject([{ severity: "error", path, code: "wrong-file" }]);
      expect(checked.diagnostics[0]?.message).toContain(`This would overwrite ${original}`);

      const refused = await apply(file);
      expect(refused.status).toBe(422);
      expect(refused.body.error).toBe(`${path}: ${checked.diagnostics[0]?.message}`);
      expect(disk()).toEqual(FILES);
    }
  });

  it("names the right file when a document would go somewhere else", async () => {
    const edits: [path: string, content: string, target: string][] = [
      ["gates/lint.yaml", GATE.replace("name: lint", "name: lint2"), "gates/lint2.yaml"],
      ["gates/custom.yaml", GATE.replace("name: lint", "name: other"), "gates/other.yaml"],
      ["workflows/types.yaml", GATE.replace("name: lint", "name: types"), "gates/types.yaml"],
      [
        "workflows/dev.fix.yaml",
        WORKFLOW.replace("version: 1", "version: 2"),
        "workflows/dev.fix.v2.yaml",
      ],
    ];
    for (const [path, content, target] of edits) {
      const { validate, apply, disk } = studio();
      const checked = await validate({ path, content });
      expect(checked.diagnostics.map((d) => d.code)).toEqual(["wrong-file"]);
      expect(checked.diagnostics[0]?.message).toContain(`belongs in ${target}.`);
      expect((await apply({ path, content })).status).toBe(422);
      expect(disk()).toEqual(FILES);

      // The path it names works, and creates exactly that file.
      expect((await validate({ path: target, content })).ok).toBe(true);
      const applied = await apply({ path: target, content });
      expect(applied.status).toBe(200);
      expect(applied.body.changes).toMatchObject([{ path: target, action: "create" }]);
      expect(disk()).toEqual({ ...FILES, [target]: content });
    }
  });

  it("edits a file in place, whatever it's called", async () => {
    const { validate, apply, disk } = studio();
    const files = Object.entries(FILES).map(([path, text]) => ({ path, content: `${text}# ok\n` }));
    expect(await validate(...files)).toMatchObject({ ok: true, diagnostics: [] });
    expect((await apply(...files)).status).toBe(200);
    expect(disk()).toEqual(Object.fromEntries(files.map((f) => [f.path, f.content])));
  });

  it("writes none of the files when one is refused", async () => {
    const { apply, disk } = studio();
    const agent = { path: "agents/reviewer.md", content: AGENT };
    const gate = { path: "gates/types.yaml", content: GATE.replace("name: lint", "name: types") };
    expect((await apply(agent, gate, { path: "gates/copy.yaml", content: GATE })).status).toBe(422);
    expect(disk()).toEqual(FILES);
    expect((await apply(agent, gate)).status).toBe(200);
    expect(Object.keys(disk())).toEqual(expect.arrayContaining([agent.path, gate.path]));
  });

  it("refuses a file that another program renames while it's being saved", async () => {
    const { root, disk } = studio();
    const content = `${GATE}# edited\n`;
    let reads = 0;
    const edit = {
      path: "gates/lint.yaml",
      // Read once to check where it goes, and again to stage it.
      get content() {
        if (++reads === 2) renameSync(join(root, "gates/lint.yaml"), join(root, "gates/moved.yml"));
        return content;
      },
    };
    expect(await applyYamlEdits(root, [edit])).toEqual({
      ok: false,
      status: 422,
      error: ".factory changed during the save. Retry the operation.",
    });
    const { "gates/lint.yaml": moved, ...others } = FILES;
    expect(disk()).toEqual({ ...others, "gates/moved.yml": moved });
  });

  it("only warns when a pull request could take the path as it is", async () => {
    const proposed: string[] = [];
    const { validate, apply, propose, disk } = studio({
      proposePr: async ({ files, branch, title }) => {
        proposed.push(...files.map((f) => f.path));
        return { branch, title, status: "prepared" };
      },
    });
    const gate = { path: "gates/types.yml", content: GATE.replace("name: lint", "name: types") };
    const checked = await validate(gate);
    expect(checked.ok).toBe(true);
    expect(checked.diagnostics).toMatchObject([
      { severity: "warning", path: gate.path, code: "wrong-file" },
    ]);
    expect((await apply(gate)).status).toBe(422);
    expect(disk()).toEqual(FILES);
    expect((await propose(gate)).status).toBe(200);
    expect(proposed).toEqual([gate.path]);
  });

  it("refuses a new path that opens an existing file", async () => {
    const { root, validate, apply, propose, disk } = studio({
      proposePr: async ({ branch, title }) => ({ branch, title, status: "prepared" }),
    });
    const old = `${AGENT}Be brief.\n`;
    mkdirSync(join(root, "agents"));
    writeFileSync(join(root, "agents/Reviewer.md"), old);
    const file = { path: "agents/reviewer.md", content: AGENT };
    // A disk that ignores case has one file here. Any other has room for both, so link them.
    if (!existsSync(join(root, file.path))) {
      const both = { ...FILES, "agents/Reviewer.md": old, [file.path]: AGENT };
      expect((await validate(file)).ok).toBe(true);
      expect((await apply(file)).status).toBe(200);
      expect(disk()).toEqual(both);
      rmSync(join(root, file.path));
      symlinkSync("Reviewer.md", join(root, file.path));
    }
    const before = disk();
    const checked = await validate(file);
    expect(checked.ok).toBe(false);
    expect(checked.diagnostics).toMatchObject([{ path: file.path, code: "same-file" }]);
    expect(checked.diagnostics[0]?.message).toContain("agents/Reviewer.md");
    expect((await apply(file)).status).toBe(422);
    expect((await propose(file)).status).toBe(422);
    expect(disk()).toEqual(before);
  });

  it("refuses a path that isn't spelled like the files in the tree", async () => {
    const { apply, disk } = studio();
    for (const path of ["agents/reviewer.md ", "agents\\reviewer.md", "/agents/reviewer.md"])
      expect((await apply({ path, content: AGENT })).status).toBe(400);
    const content = GATE.replace("name: lint", "name: types");
    for (const path of ["gates/types.yaml ", "gates\\types.yaml", "/gates/types.yaml"])
      expect((await apply({ path, content })).status).toBe(400);
    expect(disk()).toEqual(FILES);
  });

  it("refuses two edits that declare the same document", async () => {
    const { validate, apply, disk } = studio();
    const content = GATE.replace("name: lint", "name: types");
    const gates = ["gates/types.yaml", "gates/more-types.yaml"].map((path) => ({ path, content }));
    const files = [{ path: "factory.yaml", content: FACTORY }, ...gates];
    const checked = await validate(...files);
    expect(checked.ok).toBe(false);
    expect(checked.diagnostics).toMatchObject([
      {
        path: "gates/more-types.yaml",
        code: "wrong-file",
        message: "Duplicate target: gates/types.yaml",
      },
    ]);
    expect((await apply(...files)).status).toBe(422);
    expect(disk()).toEqual(FILES);
  });
});
