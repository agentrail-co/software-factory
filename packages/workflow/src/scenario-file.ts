/**
 * The inputs `simulate` reads besides a compiled workflow, as people write them: a scenario file
 * (YAML, snake_case keys) and the factory.yaml defaults for which workflow and repository a
 * simulated issue lands in. `factory simulate` and Config Studio's draft rehearsal share these,
 * so a scenario one accepts the other accepts too.
 */
import { parse } from "yaml";
import type { CompiledWorkflow } from "./compile.ts";
import type { TriageResult } from "./contract.ts";
import { branchName, widthOf } from "./fanout.ts";
import { executionStages } from "./loop.ts";
import { isRec } from "./overlay.ts";
import {
  type AgentScript,
  type EffectScript,
  type GateScript,
  SIMULATED_EFFECTORS,
} from "./scripted.ts";
import type { Scenario, ScriptedDecision } from "./simulate.ts";

const GATE_OUTCOMES = ["satisfied", "failed", "error", "inconclusive"] as const;
const DECISIONS = ["approve", "request_changes", "reject"] as const;
const EFFECTS = ["ok", "fail", "retryable"] as const;
const RISKS = ["low", "medium", "high"] as const;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string[] };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);
const list = (l: readonly string[]) => l.join(", ");

/** Reads a scenario (YAML, snake_case keys) into the engine's `Scenario`. */
export function parseScenario(text: string): Parsed<Scenario> {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    return { ok: false, error: [`YAML: ${(error as Error).message.split("\n")[0]}`] };
  }
  if (data === null || data === undefined) return { ok: true, value: {} };
  if (!isRec(data)) return { ok: false, error: ["the scenario must be a YAML mapping"] };
  const errors: string[] = [];
  const out: Scenario = {};
  const known = ["triage", "gates", "approvals", "agents", "answers", "effects", "change"];
  for (const key of Object.keys(data))
    if (!known.includes(key)) errors.push(`${key}: not a scenario field (${list(known)})`);

  if (data.triage !== undefined) {
    const t = data.triage;
    if (!isRec(t)) errors.push("triage: must be a mapping");
    else {
      const triage: Partial<TriageResult> = {};
      for (const [k, v] of Object.entries(t)) {
        if (k === "risk") {
          if (oneOf(RISKS, v)) triage.risk = v;
          else errors.push(`triage.risk: must be one of ${list(RISKS)}`);
        } else if (["class", "summary", "profile", "question", "duplicate_of"].includes(k)) {
          if (typeof v !== "string" || v === "") errors.push(`triage.${k}: must be a text`);
          else if (k === "duplicate_of") triage.duplicateOf = v;
          else triage[k as "class" | "summary" | "profile" | "question"] = v;
        } else errors.push(`triage.${k}: not a triage field`);
      }
      out.triage = triage;
    }
  }

  if (data.gates !== undefined) {
    if (!Array.isArray(data.gates)) errors.push("gates: must be a list, one entry per gate pass");
    else {
      out.gates = [];
      data.gates.forEach((g, i) => {
        const at = `gates[${i}]`;
        if (oneOf([...GATE_OUTCOMES, "broken"], g)) out.gates?.push(g as GateScript);
        else if (isRec(g) && oneOf(GATE_OUTCOMES, g.outcome)) {
          const extra = Object.keys(g).filter(
            (k) => !["outcome", "gate", "fingerprint", "advisory_fail"].includes(k),
          );
          if (extra.length > 0) errors.push(`${at}: unknown fields ${list(extra)}`);
          const step: Exclude<GateScript, string> = { outcome: g.outcome };
          if (typeof g.gate === "string") step.gate = g.gate;
          if (typeof g.fingerprint === "string") step.fingerprint = g.fingerprint;
          if (typeof g.advisory_fail === "string") step.advisoryFail = g.advisory_fail;
          out.gates?.push(step);
        } else
          errors.push(
            `${at}: must be one of ${list([...GATE_OUTCOMES, "broken"])}, or { outcome, gate, fingerprint }`,
          );
      });
    }
  }

  const perId = <T>(
    field: string,
    value: unknown,
    item: (v: unknown, at: string) => T | undefined,
  ): Record<string, T[]> | undefined => {
    if (value === undefined) return undefined;
    if (!isRec(value)) {
      errors.push(`${field}: must be a mapping of id to a list`);
      return undefined;
    }
    const result: Record<string, T[]> = {};
    for (const [id, entries] of Object.entries(value)) {
      if (!Array.isArray(entries)) {
        errors.push(`${field}.${id}: must be a list`);
        continue;
      }
      result[id] = entries.flatMap((v, i) => {
        const r = item(v, `${field}.${id}[${i}]`);
        return r === undefined ? [] : [r];
      });
    }
    return result;
  };

  const approvals = perId<ScriptedDecision>("approvals", data.approvals, (v, at) => {
    if (oneOf(DECISIONS, v)) return v;
    if (isRec(v) && oneOf(DECISIONS, v.decision)) {
      if (v.comment !== undefined && typeof v.comment !== "string") {
        errors.push(`${at}.comment: must be a text`);
        return undefined;
      }
      return {
        decision: v.decision,
        ...(typeof v.comment === "string" ? { comment: v.comment } : {}),
      };
    }
    errors.push(`${at}: must be one of ${list(DECISIONS)}, or { decision, comment }`);
    return undefined;
  });
  if (approvals) out.approvals = approvals;

  const agents = perId<AgentScript>("agents", data.agents, (v, at) => {
    if (v === "submit" || v === "budget_exceeded") return v;
    if (isRec(v) && typeof v.question === "string") {
      const options = Array.isArray(v.options) ? v.options.map(String) : undefined;
      return { question: v.question, ...(options ? { options } : {}) };
    }
    if (isRec(v) && typeof v.no_op === "string") return { no_op: v.no_op };
    if (isRec(v) && typeof v.fail === "string")
      return { fail: v.fail, ...(v.retryable === true ? { retryable: true } : {}) };
    errors.push(
      `${at}: must be submit, budget_exceeded, { question: "…" }, { no_op: "…" } or { fail: "…" }`,
    );
    return undefined;
  });
  if (agents) out.agents = agents;

  const effects = perId<EffectScript>("effects", data.effects, (v, at) => {
    if (oneOf(EFFECTS, v)) return v;
    errors.push(`${at}: must be one of ${list(EFFECTS)}`);
    return undefined;
  });
  if (effects) out.effects = effects;

  if (data.answers !== undefined) {
    if (!Array.isArray(data.answers) || data.answers.some((a) => typeof a !== "string"))
      errors.push("answers: must be a list of texts");
    else out.answers = data.answers as string[];
  }

  if (data.change !== undefined) {
    const c = data.change;
    const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (
      !isRec(c) ||
      (c.paths !== undefined &&
        (!Array.isArray(c.paths) || c.paths.some((p) => typeof p !== "string"))) ||
      (c.lines_changed !== undefined && !count(c.lines_changed)) ||
      (c.files_changed !== undefined && !count(c.files_changed))
    )
      errors.push(
        "change: must be { paths: [texts], lines_changed: a whole number, files_changed: a whole number }",
      );
    else {
      const paths = (c.paths as string[] | undefined) ?? [];
      out.change = {
        paths,
        linesChanged: (c.lines_changed as number | undefined) ?? 0,
        filesChanged: (c.files_changed as number | undefined) ?? paths.length,
      };
    }
  }

  return errors.length > 0 ? { ok: false, error: errors } : { ok: true, value: out };
}

/**
 * What a scenario names that the simulated workflow doesn't have, as `parseScenario` words its
 * problems: an `approvals` key that isn't an approval stage, an `agents` key that isn't an agent
 * stage (or a fanout's `<stage>.<branch>`), an `effects` key that isn't an effector the simulation
 * runs, a `gates` entry's `gate` that isn't one of the workflow's gates. A name that matches
 * nothing is never used, so the default would apply (approve, submit, succeed, pass) and a
 * scripted failure would simulate as a success. Empty when every name is one the run can use.
 */
export function checkScenario(workflow: CompiledWorkflow, scenario: Scenario): string[] {
  const problems: string[] = [];
  const named = `${workflow.pin.name}@${workflow.pin.version}`;
  const stages = executionStages(workflow.definition.spec.stages);
  const ids = (kind: string) => stages.filter((s) => s.kind === kind).map((s) => s.id);
  const approvals = ids("approval");
  const agents = [
    ...ids("agent"),
    ...stages.flatMap((s) =>
      s.kind === "fanout"
        ? [s.id, ...Array.from({ length: widthOf(s) }, (_, i) => `${s.id}.${branchName(i)}`)]
        : [],
    ),
  ];
  const gates = Object.keys(workflow.gates);
  const known = (names: readonly string[]) => (names.length > 0 ? list(names) : "it has none");

  for (const key of Object.keys(scenario.approvals ?? {}))
    if (!approvals.includes(key))
      problems.push(`approvals.${key}: not an approval stage of ${named} (${known(approvals)})`);
  for (const key of Object.keys(scenario.agents ?? {}))
    if (!agents.includes(key))
      problems.push(`agents.${key}: not an agent stage of ${named} (${known(agents)})`);
  for (const key of Object.keys(scenario.effects ?? {}))
    if (!SIMULATED_EFFECTORS.includes(key))
      problems.push(
        `effects.${key}: not an effector a simulation runs (${list(SIMULATED_EFFECTORS)})`,
      );
  (scenario.gates ?? []).forEach((g, i) => {
    if (typeof g === "object" && g.gate !== undefined && !gates.includes(g.gate))
      problems.push(`gates[${i}].gate: ${g.gate} is not a gate of ${named} (${known(gates)})`);
  });
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Defaults from factory.yaml

/** factory.yaml's intake sources (`spec.intake.sources`), from its parsed document. */
function intakeSources(factory: unknown): unknown[] {
  const intake = isRec(factory) && isRec(factory.spec) ? factory.spec.intake : undefined;
  return isRec(intake) && Array.isArray(intake.sources) ? intake.sources : [];
}

/** The workflow intake starts for an issue (`github.issue*`), else `dev.issue-to-pr`. */
export function defaultSimulationWorkflow(factory: unknown): string {
  const issue = intakeSources(factory).find(
    (s) => isRec(s) && typeof s.type === "string" && s.type.startsWith("github.issue"),
  );
  return isRec(issue) && typeof issue.workflow === "string" ? issue.workflow : "dev.issue-to-pr";
}

/**
 * The first repository an issue source (`github.issue*`) for the selected workflow names
 * (`filter.repos`), if any. The source must start that workflow: its name, and its version when
 * the source pins one. A pull-request source for the same workflow name is not an issue's intake.
 */
export function defaultSimulationRepo(
  factory: unknown,
  workflow: { name: string; version: number },
): string | undefined {
  for (const source of intakeSources(factory)) {
    if (!isRec(source) || typeof source.workflow !== "string") continue;
    if (typeof source.type !== "string" || !source.type.startsWith("github.issue")) continue;
    const [name, version] = source.workflow.split("@");
    if (name !== workflow.name) continue;
    if (version !== undefined && Number(version) !== workflow.version) continue;
    const repos = isRec(source.filter) ? source.filter.repos : undefined;
    const first = Array.isArray(repos) ? repos.find((r) => typeof r === "string") : undefined;
    if (typeof first === "string" && /^[^/\s]+\/[^/\s]+$/.test(first)) return first;
  }
  return undefined;
}
