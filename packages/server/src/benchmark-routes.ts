/**
 * Benchmark Suites & Pareto Frontier HTTP routes (ADR-0028).
 *
 * Serves `.factory/benchmarks/*.yaml` suites, executes multi-variant benchmark runs through
 * `@agentrail/evals` (with optional external evaluators such as AgentRail Evaluations), and lets
 * operators append real runs as pinned benchmark cases directly from Run Detail.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { PriceTable } from "@agentrail/budgets";
import {
  type AddBenchmarkCaseRequest,
  API_ROUTES,
  type BenchmarkDetailResponse,
  type BenchmarkListResponse,
  type BenchmarkReportView,
  type BenchmarkSuite,
  type BenchmarkSuiteSummaryView,
  validate,
} from "@agentrail/contracts";
import {
  appendCaseToBenchmarkSuite,
  type BenchmarkExecutionMode,
  type BenchmarkExecutor,
  type ExternalBenchmarkEvaluator,
  runBenchmarkSuite,
} from "@agentrail/evals";
import type { TeamPolicyView } from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import { isMap, isSeq, parseDocument, parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { error as errorFn, jsonBody as jsonBodyFn } from "./app.ts";
import { prepareBenchmarkExecutor } from "./benchmark-executor.ts";
import { isRecord } from "./requests.ts";
import type { ReadModelSource } from "./source.ts";
import { denied, type ServerEnv } from "./team.ts";

export interface BenchmarkRoutesOptions {
  /** Absolute path to repository root or `.factory/` dir holding `benchmarks/*.yaml`. */
  factoryDir?: string;
  /** Optional in-memory seed suites (useful for hosted demo workspaces or tests). */
  suites?: BenchmarkSuite[];
  /** Optional precomputed reports keyed by suite name. */
  initialReports?: Record<string, BenchmarkReportView>;
  /** Executor for each variant, case and repetition. Defaults to in-process workflow simulation. */
  execute?: BenchmarkExecutor;
  /** Mark a configured executor as live. Scripted executors default to simulated. */
  executionMode?: BenchmarkExecutionMode;
  /** Configured list prices for simulated token costs. */
  prices?: PriceTable;
  /** Current policy snapshot, when this factory is part of a team. */
  teamPolicy?: () => Promise<TeamPolicyView | undefined>;
  /** Optional external evaluators (e.g. AgentRail Evaluations). */
  evaluators?: readonly ExternalBenchmarkEvaluator[];
  /** Clock override for deterministic tests. */
  now?: () => string;
}

const SUITE_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

function resolveFactoryRoot(factoryDir: string | undefined): string | undefined {
  if (!factoryDir) return undefined;
  const abs = resolve(factoryDir);
  return abs.endsWith(`${sep}.factory`) || existsSync(join(abs, "factory.yaml"))
    ? abs
    : existsSync(join(abs, ".factory"))
      ? join(abs, ".factory")
      : abs;
}

type NodeRange = { range?: [number, number, number] } | undefined | null;

/** The new case as one block-sequence item, indented to sit under `indent`. */
function blockItem(caseSpec: unknown, indent: string, eol: string): string {
  return stringifyYaml(caseSpec, { lineWidth: 0 })
    .replace(/\r?\n$/, "")
    .split("\n")
    .map((line, i) => (i === 0 ? `${indent}- ${line}` : `${indent}  ${line}`))
    .join(eol);
}

/** The new case as a single-line flow mapping, for splicing into a flow collection. */
function flowItem(caseSpec: unknown): string {
  const flow = stringifyYaml(caseSpec, { collectionStyle: "flow", lineWidth: 0 }).trim();
  // A value holding a line break (a multi-line `success_criteria`) makes the flow serialiser fold
  // onto further lines, which would break the single-line layout. JSON is valid YAML flow, so it
  // is a safe fallback for exactly those values.
  return flow.includes("\n") ? JSON.stringify(caseSpec) : flow;
}

/** Inserts `insert` at `at`, adding a line end first when `at` does not start a line. */
function spliceAt(text: string, at: number, insert: string, eol: string): string {
  const lead = at > 0 && text[at - 1] !== "\n" ? eol : "";
  return `${text.slice(0, at)}${lead}${insert}${text.slice(at)}`;
}

/** `at`, advanced past the rest of its line when it does not already start one. */
function lineStartAfter(text: string, at: number): number {
  if (at === 0 || text[at - 1] === "\n") return at;
  const nl = text.indexOf("\n", at);
  return nl < 0 ? text.length : nl + 1;
}

/**
 * True when `candidate` parses to exactly the original data with `caseSpec` appended to
 * `spec.cases`. A splice that lands in the wrong place for a layout this code did not foresee
 * fails here, so a wrong guess is downgraded to a reformat instead of reaching the file.
 */
function sameDataPlusCase(original: string, candidate: string, caseSpec: unknown): boolean {
  try {
    const expected = parseYaml(original);
    const actual = parseYaml(candidate);
    if (!isRecord(expected) || !isRecord(expected.spec)) return false;
    const cases = Array.isArray(expected.spec.cases) ? expected.spec.cases : [];
    (expected.spec as Record<string, unknown>).cases = [...cases, caseSpec];
    return JSON.stringify(actual) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

/**
 * Appends one case to a suite's `spec.cases` by splicing the text, so every byte outside the
 * inserted item survives exactly: repeated blank lines, CRLF line ends, trailing lines and
 * flow-mapping spacing that re-serializing the whole document would normalise away (#501).
 *
 * Covers the shapes the schema allows: a block sequence, a flow sequence, no `cases` key under a
 * block `spec`, and no `cases` key under a flow `spec`. Every insert lands just past the last
 * item rather than just before a closing bracket, so an existing trailing comma and a closing
 * bracket sitting at the mapping key's own indentation both stay valid. The result is checked
 * against the parsed data before it is returned, and undefined means the caller should fall back
 * to editing the parsed document.
 */
function spliceCaseIntoText(text: string, caseSpec: unknown): string | undefined {
  const candidate = spliceCandidate(text, caseSpec);
  if (candidate === undefined) return undefined;
  return sameDataPlusCase(text, candidate, caseSpec) ? candidate : undefined;
}

function spliceCandidate(text: string, caseSpec: unknown): string | undefined {
  const doc = parseDocument(text);
  if (doc.errors.length) return undefined;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const spec = doc.get("spec", true);
  if (!isMap(spec)) return undefined;
  const seq = doc.getIn(["spec", "cases"], true);

  // `cases: [...]` — splice straight after the last item, so an existing trailing comma becomes
  // the separator and a `]` on its own line keeps its indentation.
  if (isSeq(seq) && seq.flow === true) {
    const end = (seq.items[seq.items.length - 1] as NodeRange)?.range?.[1];
    if (end !== undefined) {
      return `${text.slice(0, end)}, ${flowItem(caseSpec)}${text.slice(end)}`;
    }
    const open = (seq as NodeRange)?.range?.[0];
    if (open === undefined || text[open] !== "[") return undefined;
    return `${text.slice(0, open + 1)}${flowItem(caseSpec)}${text.slice(open + 1)}`;
  }

  // A block sequence — insert after the last item, at that item's own indentation.
  if (isSeq(seq) && seq.items.length > 0) {
    const range = (seq.items[seq.items.length - 1] as NodeRange)?.range;
    if (!range) return undefined;
    // The item's indentation is the column of the `-` that introduces it. That dash is not always
    // on the line holding the item's first key: `-` may sit alone on the line above it. Take the
    // last dash that starts a line before the item, so both spellings give the same indent, and a
    // hyphen inside a title cannot be mistaken for one.
    const dashes = [...text.slice(0, range[0]).matchAll(/^( *)-/gm)];
    const indent = dashes[dashes.length - 1]?.[1];
    if (indent === undefined) return undefined;
    // An inline item can carry a trailing comment (`- {id: a} # note`), so step past the rest of
    // the line; the insert then lands between that item and whatever follows (blank lines,
    // trailing comments) without touching either.
    return spliceAt(
      text,
      lineStartAfter(text, range[1]),
      `${blockItem(caseSpec, indent, eol)}${eol}`,
      eol,
    );
  }

  if (seq === undefined || seq === null) {
    // `spec: { workflow: …, variants: [...] }` — add `cases` as one more flow pair.
    if (spec.flow === true) {
      const end = (spec.items[spec.items.length - 1]?.value as NodeRange)?.range?.[1];
      if (end === undefined) return undefined;
      return `${text.slice(0, end)}, cases: [${flowItem(caseSpec)}]${text.slice(end)}`;
    }
    // A block `spec` — add the block at its end, indented like spec's other keys.
    const specRange = (spec as NodeRange)?.range;
    const keyRange = (spec.items[0]?.key as NodeRange)?.range;
    if (!specRange || !keyRange) return undefined;
    const keyLineStart = text.lastIndexOf("\n", keyRange[0] - 1) + 1;
    const indent = text.slice(keyLineStart, keyRange[0]);
    // Bail on tab indentation rather than guess how wide a tab is meant to be here.
    if (indent.length === 0 || /[^ ]/.test(indent)) return undefined;
    const block = `${indent}cases:${eol}${blockItem(caseSpec, `${indent}  `, eol)}${eol}`;
    return spliceAt(text, specRange[1], block, eol);
  }
  return undefined;
}

function mayMutateBenchmarks(c: Context<ServerEnv>, replica: boolean): Response | undefined {
  if (replica) return denied(c, "read_only_replica");
  const who = c.get("caller");
  if (!who) return undefined;
  if (
    !who.view.can(who.actor, "team_policy.manage") &&
    !who.view.can(who.actor, "work_items.create")
  ) {
    return denied(c, "role_required", "work_items.create");
  }
  return undefined;
}

export function benchmarkRoutes(
  app: Hono<ServerEnv>,
  opts: BenchmarkRoutesOptions | undefined,
  helpers: {
    error: typeof errorFn;
    jsonBody: typeof jsonBodyFn;
    replica: boolean;
    loadRun?: ReadModelSource["getRun"];
  },
) {
  if (!opts) return;
  const { error, jsonBody, replica } = helpers;
  const factoryRoot = resolveFactoryRoot(opts.factoryDir);
  const benchDir = factoryRoot && join(factoryRoot, "benchmarks");
  const reports = new Map<string, BenchmarkReportView>(Object.entries(opts.initialReports ?? {}));
  const memorySuites = new Map<string, BenchmarkSuite>(
    (opts.suites ?? []).map((s) => [s.metadata.name, s]),
  );

  function loadSuites(): Map<string, { suite: BenchmarkSuite; filePath?: string }> {
    const out = new Map<string, { suite: BenchmarkSuite; filePath?: string }>();
    for (const [name, suite] of memorySuites.entries()) out.set(name, { suite });
    if (benchDir && existsSync(benchDir) && statSync(benchDir).isDirectory()) {
      for (const file of readdirSync(benchDir).sort()) {
        if (!/\.ya?ml$/i.test(file)) continue;
        const abs = join(benchDir, file);
        if (!statSync(abs).isFile()) continue;
        try {
          const parsed = parseYaml(readFileSync(abs, "utf8"));
          const checked = validate("BenchmarkSuite", parsed);
          if (checked.ok) {
            out.set(checked.value.metadata.name, { suite: checked.value, filePath: abs });
          }
        } catch {
          // Ignore malformed files; Config Studio surfaces diagnostics.
        }
      }
    }
    return out;
  }

  function toDetail(suite: BenchmarkSuite): BenchmarkDetailResponse {
    return {
      name: suite.metadata.name,
      ...(suite.metadata.description ? { description: suite.metadata.description } : {}),
      workflow: suite.spec.workflow,
      repetitions: suite.spec.repetitions ?? 1,
      cases: (suite.spec.cases ?? []).map((c) => ({
        id: c.id,
        title: c.title,
        ...(c.source_run_id ? { sourceRunId: c.source_run_id } : {}),
        split: c.split ?? "test",
        ...(c.risk_tier ? { riskTier: c.risk_tier } : {}),
        expectedGates: c.expected_gates,
      })),
      variants: suite.spec.variants.map((v) => ({
        id: v.id,
        label: v.label ?? v.id,
        baseline: v.baseline === true,
        ...(v.harness ? { harness: v.harness } : {}),
        ...(v.model ? { model: v.model } : {}),
        ...(v.router ? { router: v.router } : {}),
        ...(v.agent ? { agent: v.agent } : {}),
        ...(v.profile ? { profile: v.profile } : {}),
      })),
      report: reports.get(suite.metadata.name) ?? null,
    };
  }

  app.get(API_ROUTES.benchmarks, (c) => {
    const all = loadSuites();
    const suites: BenchmarkSuiteSummaryView[] = [...all.values()]
      .sort((a, b) => a.suite.metadata.name.localeCompare(b.suite.metadata.name))
      .map(({ suite }) => {
        const latest = reports.get(suite.metadata.name);
        return {
          name: suite.metadata.name,
          ...(suite.metadata.description ? { description: suite.metadata.description } : {}),
          workflow: suite.spec.workflow,
          variantCount: suite.spec.variants.length,
          caseCount: suite.spec.cases?.length ?? 0,
          repetitions: suite.spec.repetitions ?? 1,
          ...(latest
            ? {
                latestReport: {
                  generatedAt: latest.generatedAt,
                  reportDigest: latest.reportDigest,
                  recommendations: latest.recommendations,
                  frontiers: latest.frontiers,
                },
              }
            : {}),
        };
      });
    const response: BenchmarkListResponse = { suites };
    return c.json(response);
  });

  app.get(API_ROUTES.benchmarkSuite, (c) => {
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    return c.json(toDetail(entry.suite));
  });

  app.post(API_ROUTES.benchmarkRun, async (c) => {
    const authErr = mayMutateBenchmarks(c, replica);
    if (authErr) return authErr;
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    const teamPolicy = opts.execute ? undefined : await opts.teamPolicy?.();
    const prepared = opts.execute
      ? { ok: true as const, value: opts.execute }
      : await prepareBenchmarkExecutor({
          suite: entry.suite,
          ...(factoryRoot ? { factoryRoot } : {}),
          ...(opts.prices ? { prices: opts.prices } : {}),
          ...(teamPolicy ? { teamPolicy } : {}),
          loadRun: helpers.loadRun ?? (async () => undefined),
        });
    if (!prepared.ok) return error(c, 422, prepared.error.message);
    const report = await runBenchmarkSuite({
      suite: entry.suite,
      execute: prepared.value,
      executionMode: opts.execute ? (opts.executionMode ?? "simulated") : "simulated",
      ...(opts.evaluators ? { evaluators: opts.evaluators } : {}),
      ...(opts.now ? { now: opts.now() } : {}),
    });
    reports.set(name, report);
    return c.json(report);
  });

  app.post(API_ROUTES.benchmarkCases, async (c) => {
    const authErr = mayMutateBenchmarks(c, replica);
    if (authErr) return authErr;
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const parsed = await jsonBody(c, 64 * 1024);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value as Partial<AddBenchmarkCaseRequest>;
    if (!isRecord(b) || typeof b.title !== "string" || !isRecord(b.expectedGates)) {
      return error(c, 400, "title and expectedGates are required");
    }
    // Read the suite *after* the last await: two overlapping adds would otherwise both build on
    // the same snapshot, so both duplicate-ID checks pass and the file ends up with the id twice
    // (the schema does not require unique ids), or the second memory write drops the first case.
    // Everything from here to the write runs without yielding, so each add sees the previous one.
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    const expectedGates: Record<string, "pass" | "fail"> = {};
    for (const [k, v] of Object.entries(b.expectedGates)) {
      if (v === "pass" || v === "fail") expectedGates[k] = v;
    }
    const added = appendCaseToBenchmarkSuite(entry.suite, {
      ...(typeof b.id === "string" ? { id: b.id } : {}),
      title: b.title,
      ...(typeof b.sourceRunId === "string" ? { sourceRunId: b.sourceRunId } : {}),
      ...(typeof b.repo === "string" ? { repo: b.repo } : {}),
      ...(typeof b.baseSha === "string" ? { baseSha: b.baseSha } : {}),
      ...(b.riskTier === "low" || b.riskTier === "medium" || b.riskTier === "high"
        ? { riskTier: b.riskTier }
        : {}),
      ...(b.split === "test" || b.split === "holdout" ? { split: b.split } : {}),
      expectedGates,
      ...(typeof b.successCriteria === "string" ? { successCriteria: b.successCriteria } : {}),
    });
    if (!added.ok) return error(c, 409, added.error);

    // Refuse a case that would make the suite invalid (e.g. exceeding the schema's 200-case cap)
    // rather than storing a suite the loader then skips, making it vanish from the Benchmarks
    // screen. Nothing is written when this fails.
    const rejected = (errors: readonly { pointer: string; message: string }[]): Response => {
      const first = errors[0];
      const detail = first ? `${first.pointer} ${first.message}` : "schema validation failed";
      return error(c, 409, `benchmark case rejected: ${detail}`);
    };

    if (entry.filePath) {
      // Edit the existing file in place so comments, blank lines, the `# yaml-language-server`
      // schema line and commented-out variants survive — a full rewrite from the parsed object
      // would silently delete everything that isn't data (#501).
      const originalText = readFileSync(entry.filePath, "utf8");
      let nextText = spliceCaseIntoText(originalText, added.caseSpec);
      if (nextText === undefined) {
        // A layout the splice does not cover, or one where it did not reproduce the data exactly:
        // edit the parsed document, the way `editDocument` in mcp-setup-routes.ts does for
        // factory.yaml and the profiles. Spacing may be normalised, but comments survive.
        const doc = parseDocument(originalText);
        if (doc.errors.length) {
          return error(c, 422, `benchmark suite is not valid YAML: ${doc.errors[0]?.message}`);
        }
        const cases = doc.getIn(["spec", "cases"]);
        if (isSeq(cases)) cases.add(doc.createNode(added.caseSpec));
        else doc.setIn(["spec", "cases"], doc.createNode([added.caseSpec]));
        const edited = doc.toString({ lineWidth: 0 });
        // Hold the document edit to the same standard as the splice. `getIn` misses a `cases` key
        // written as an alias (`*key : [...]`), and `setIn` then adds a second, literal `cases`
        // holding only the new case, which drops every existing case while still validating.
        // Re-serializing the appended suite cannot lose data, so it is the last resort: comments
        // go, which is what this route did before #501, but the cases are right.
        nextText = sameDataPlusCase(originalText, edited, added.caseSpec)
          ? edited
          : stringifyYaml(added.suite, { lineWidth: 0 });
      }
      // Validate the document that will actually be written rather than the appended object, so a
      // splice that produced valid YAML but an invalid suite (one case past the schema's cap, say)
      // is refused before the file is touched.
      let onDisk: unknown;
      try {
        onDisk = parseYaml(nextText);
      } catch {
        return error(c, 422, "benchmark suite would not be valid YAML after adding the case");
      }
      const written = validate("BenchmarkSuite", onDisk);
      if (!written.ok) return rejected(written.errors);
      writeFileSync(entry.filePath, nextText, "utf8");
      return c.json(toDetail(written.value), 201);
    }

    const stored = validate("BenchmarkSuite", added.suite);
    if (!stored.ok) return rejected(stored.errors);
    memorySuites.set(name, added.suite);
    return c.json(toDetail(added.suite), 201);
  });
}
