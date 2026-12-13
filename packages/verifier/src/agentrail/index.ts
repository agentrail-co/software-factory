import { type CacheAwareEvaluator, digestOfSync, type GateOutcome } from "@agentrail/gates";
import { type AgentrailAccess, type CustomerApi, customerApi, SimulationError } from "./client.ts";
import { resolveSimulation } from "./resolve.ts";
import * as schema from "./schemas.ts";
import { summarize } from "./verdict.ts";

export type { AgentrailAccess } from "./client.ts";
export { SIMULATION_KIND, simulationPlan } from "./schemas.ts";

type Target = Awaited<ReturnType<typeof resolveSimulation>>;
async function launch(api: CustomerApi, target: Target, key: string) {
  const { scenarioId, agentModelId } = target;
  const batch = await api.request(
    "executions",
    schema.launch,
    { scenarioIds: [scenarioId], agentModelIds: [agentModelId] },
    key,
  );
  const row = batch.executions[0];
  if (
    batch.skipped.length ||
    batch.executions.length !== 1 ||
    !row ||
    row.scenarioId !== scenarioId ||
    row.agentModelId !== agentModelId
  )
    throw new SimulationError("Agentrail did not launch the selected scenario and model.");
  return row.id;
}

async function observe(api: CustomerApi, target: Target, id: string, alternate: boolean) {
  for (;;) {
    const row = await api.request(`executions/${id}`, schema.execution);
    if (
      row.id !== id ||
      row.scenarioId !== target.scenarioId ||
      row.workflowId !== target.workflowId
    )
      throw new SimulationError(
        "Agentrail execution did not match the requested workflow and scenario.",
      );
    if (row.status === "waiting" || row.status === "running") {
      await api.wait();
      continue;
    }
    const attempt = row.currentAttempt;
    const cost = Number(row.usage.costUsd);
    const usage = row.usage.costUsd && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {};
    if (row.status !== "finished" || !attempt) {
      const outcome: GateOutcome =
        row.status === "couldnt_start" || row.status === "failed"
          ? { result: "error", summary: "The simulation could not run to completion." }
          : { result: "inconclusive", summary: "The simulation ended without a finished attempt." };
      return { attempt, outcome, usage };
    }
    for (;;) {
      const v: schema.Verdict = await api.request(
        `executions/${id}/result?attempt=${attempt}`,
        schema.verdict,
      );
      if (v.attempt !== attempt)
        throw new SimulationError("Agentrail returned a verdict for another attempt.");
      if (
        (v.state === "judging" || v.state === "not_judged") &&
        (v.judgingStatus === null || v.judgingStatus === "queued" || v.judgingStatus === "judging")
      ) {
        await api.wait();
        continue;
      }
      return { attempt, outcome: summarize(v, alternate), usage };
    }
  }
}

/** Instantiate once per Factory pass. An engine retry resumes the same paid execution. */
export function createAgentrailEvaluator(
  access: AgentrailAccess,
  passId: string,
): CacheAwareEvaluator {
  const runs = new Map<string, { target: Target; id?: string; charged?: boolean }>();
  return {
    kinds: [schema.SIMULATION_KIND],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      const spec = ctx.gate.spec;
      const parsed = schema.simulationPlan("with" in spec ? spec.with : undefined);
      if (!parsed.ok) return { result: "error", summary: parsed.error };
      if (!access.apiKey?.trim())
        return {
          result: "error",
          summary: "Set AGENTRAIL_API_KEY on the Factory coordinator to run simulations.",
        };
      const key = digestOfSync({
        passId,
        artifact: ctx.change.artifactHash,
        gate: ctx.gate.name,
        definition: ctx.gate.definitionDigest,
      }).replace(/^sha256:/, "");
      // Leave time to report an inconclusive result before the engine's hard deadline.
      const deadline = AbortSignal.timeout(
        Math.max(1, ctx.gate.timeoutMs - Math.min(1000, Math.floor(ctx.gate.timeoutMs / 10))),
      );
      const api = customerApi(access, AbortSignal.any([ctx.signal, deadline]));
      try {
        const run = runs.get(key) ?? { target: await resolveSimulation(api, parsed.plan) };
        runs.set(key, run);
        run.id ??= await launch(api, run.target, key);
        const { attempt, outcome, usage } = await observe(
          api,
          run.target,
          run.id,
          parsed.plan.allow_alternate_route === true,
        );
        const url = executionUrl(run.id, attempt);
        const report = await ctx.evidence.put({
          kind: "report",
          mediaType: "application/json",
          label: url,
          content: JSON.stringify({
            target: "deployed",
            artifactHash: ctx.change.artifactHash,
            ...run.target,
            executionId: run.id,
            attempt,
            ...outcome,
            ...usage,
          }),
        });
        const detail = [
          `Execution ${run.id}`,
          attempt && `Attempt ${attempt}`,
          usage.costUsd !== undefined && `Cost $${usage.costUsd}`,
        ]
          .filter(Boolean)
          .join("\n");
        const bill = run.charged ? {} : usage;
        if (usage.costUsd !== undefined) run.charged = true;
        return {
          ...outcome,
          summary: `Agentrail · deployed product · ${outcome.summary}`,
          detail,
          metrics: {
            ...(attempt && { attempt }),
            ...(usage.costUsd !== undefined && { cost_usd: usage.costUsd }),
          },
          ...bill,
          evidence: [{ ...report, url }],
        };
      } catch (error) {
        const id = runs.get(key)?.id;
        const summary = deadline.aborted
          ? "Agentrail did not finish before the gate deadline."
          : error instanceof SimulationError
            ? error.message
            : "Unable to retrieve the Agentrail simulation. Check connectivity.";
        const result = deadline.aborted ? ("inconclusive" as const) : ("error" as const);
        if (!id || ctx.signal.aborted) return { result, summary };
        const url = executionUrl(id, null);
        const report = await ctx.evidence.put({
          kind: "report",
          mediaType: "application/json",
          label: url,
          content: JSON.stringify({ executionId: id, result, summary }),
        });
        return { result, summary, evidence: [{ ...report, url }] };
      }
    },
  };
}

function executionUrl(id: string, attempt: number | null) {
  return `https://app.agentrail.co/executions/${id}${attempt ? `?attempt=${attempt}` : ""}`;
}
