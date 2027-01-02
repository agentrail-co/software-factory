import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { type DocumentKind, validate } from "@agentrail/contracts";
import { parse, parseAllDocuments } from "yaml";
import { record, verifyPinsIfPresent } from "./lock.ts";
import {
  attempt,
  type Change,
  put,
  type Result,
  regular,
  safePath,
  stat,
  transaction,
  type Validator,
} from "./transaction.ts";

export const dirs = {
  Gate: "gates",
  ApprovalPolicy: "approvals",
  Runner: "runners",
  Pool: "pools",
  WorkflowTemplate: "workflows",
  TaskProfile: "profiles",
  ModelRouter: "routers",
  BenchmarkSuite: "benchmarks",
} as const;
export function targetDocument(data: unknown): string {
  if (!data || typeof data !== "object" || !("kind" in data) || typeof data.kind !== "string")
    throw new Error("Expected a factory/v1beta1 document with kind");
  const kind = data.kind;
  if (kind !== "Factory" && kind !== "TeamPolicy" && !Object.hasOwn(dirs, kind))
    throw new Error(`Unknown config kind: ${kind}`);
  const checked = validate(kind as DocumentKind | "TeamPolicy", data);
  if (!checked.ok) throw new Error(`${kind}: ${checked.errors.map((e) => e.message).join(", ")}`);
  if (kind === "Factory") return "factory.yaml";
  if (kind === "TeamPolicy") return "team-policy.json";
  const name = (checked.value as { metadata: { name: string } }).metadata.name;
  return safePath(`${dirs[kind as keyof typeof dirs]}/${name}.yaml`);
}
function inputs(source: string): string[] {
  if (!regular(source).isDirectory()) return [source];
  const workspace = basename(source) === ".factory" || !!stat(join(source, "factory.yaml"));
  return readdirSync(source)
    .sort()
    .flatMap((name) => {
      if (name === ".schemas" || name === ".git") return [];
      if (workspace && ["resources", "skills", "rubrics", "agents"].includes(name)) return [];
      const path = join(source, name);
      if (regular(path).isDirectory()) return inputs(path);
      return /\.(ya?ml|json)$/i.test(name) ? [path] : [];
    });
}
type Definition = ReturnType<typeof definition>;
function definition(data: unknown) {
  const path = targetDocument(data);
  const version =
    record(data) && data.kind === "WorkflowTemplate" && record(data.metadata)
      ? data.metadata.version
      : undefined;
  const key = version === undefined ? path : `${path}@${version}`;
  return { path, version, key };
}

/** Index declared identities: existing repositories can use .yml or a nonconventional filename. */
function installed(stage: string) {
  const names = new Map<string, string>();
  for (const dir of Object.values(dirs)) {
    const root = join(stage, dir);
    if (!stat(root)) continue;
    for (const file of inputs(root)) {
      if (!/\.ya?ml$/i.test(file)) continue;
      try {
        const doc = definition(parse(readFileSync(file, "utf8")));
        names.set(doc.key, relative(stage, file).split(sep).join("/"));
      } catch {
        // A proposal may repair the invalid file at its conventional path. The combined
        // tree validator reports anything still invalid after the proposal is staged.
      }
    }
  }
  return names;
}

const failure = (error: unknown) => ({
  ok: false as const,
  error: error instanceof Error ? error.message : String(error),
});

/**
 * The file each document goes to, by its key: the one that already declares it, or a new one named
 * after it. A new version of a workflow gets a file of its own.
 */
function destinations(factoryDir: string, entries: ReadonlyMap<string, Definition>) {
  const existing = installed(factoryDir);
  const owners = new Map([...existing].map(([key, path]) => [path, key]));
  const targets = new Map<string, Result<string>>();
  for (const [key, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let path = existing.get(key) ?? entry.path;
    if (owners.has(path) && owners.get(path) !== key && entry.version !== undefined)
      path = entry.path.replace(/\.yaml$/, `.v${entry.version}.yaml`);
    if (owners.has(path) && owners.get(path) !== key) {
      targets.set(key, failure(`Config target collision: ${path}`));
      continue;
    }
    targets.set(key, { ok: true, value: path });
    owners.set(path, key);
  }
  return targets;
}

/**
 * For each document, the file in `factoryDir` that `applyConfig` would write it to, or why it would
 * refuse them all. It goes by what a document declares, not by where it comes from, so a caller
 * that has a file in mind can check that it's the same one.
 */
export function configTargets(factoryDir: string, documents: readonly string[]): Result<string>[] {
  const entries = new Map<string, Definition>();
  const keys = documents.map((text): Result<string> => {
    try {
      const entry = definition(parse(text));
      if (entries.has(entry.key)) return failure(`Duplicate target: ${entry.key}`);
      entries.set(entry.key, entry);
      return { ok: true, value: entry.key };
    } catch (error) {
      return failure(error);
    }
  });
  try {
    const targets = destinations(factoryDir, entries);
    return keys.map((key) =>
      key.ok ? (targets.get(key.value) ?? failure("Missing planned document")) : key,
    );
  } catch (error) {
    return keys.map((key) => (key.ok ? failure(error) : key));
  }
}

export function applyConfig(repo: string, source: string, validateTree: Validator, dryRun = false) {
  return attempt(async () => {
    const files = new Map<string, Definition & { bytes: Buffer }>();
    for (const file of inputs(source)) {
      const text = readFileSync(file, "utf8");
      const docs = parseAllDocuments(text);
      if (!docs.length) throw new Error(`Empty config file: ${file}`);
      for (const doc of docs) {
        if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0]?.message}`);
        const data: unknown = doc.toJS();
        const entry = definition(data);
        const { path, key } = entry;
        if (files.has(key)) throw new Error(`Duplicate target: ${key}`);
        const output =
          path === "team-policy.json"
            ? `${JSON.stringify(data, null, 2)}\n`
            : docs.length === 1
              ? text
              : doc.toString();
        files.set(key, { ...entry, bytes: Buffer.from(output) });
      }
    }
    if (!files.size) throw new Error("No configuration documents found");
    return transaction(repo, async (stage) => {
      const changes: Change[] = [];
      for (const [key, target] of destinations(stage, files)) {
        const entry = files.get(key);
        if (!entry) throw new Error("Missing planned document");
        if (!target.ok) throw new Error(target.error);
        changes.push(put(stage, target.value, entry.bytes));
      }
      changes.sort((a, b) => (a.path < b.path ? -1 : 1));
      verifyPinsIfPresent(stage);
      await validateTree(stage);
      return { value: changes, changed: !dryRun && changes.some((c) => c.action !== "unchanged") };
    });
  });
}
