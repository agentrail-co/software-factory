/**
 * `factory up --agents --forge forgejo` (#94): the repository, bot, Git credential and effectors
 * of a Forgejo repository, beside GitLab's in up-forge.ts. The token comes from FORGEJO_TOKEN.
 *
 * Merges refuse (`merge_policy`) until the coordinator supplies Forgejo's durable merge journal
 * and a provider-fenced merge permit; reverts refuse until a revert backend is supplied.
 */
import { createForgejoEffectors } from "@agentrail/effectors";
import { createForgejoAdapter, type ForgeBinding, type ForgeIdentity } from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import type { BotIdentity } from "./up-github.ts";

export const FORGEJO_TOKEN_ENV = "FORGEJO_TOKEN";

export type ForgeFetch = (url: URL, init: RequestInit) => Promise<Response>;

export type ForgejoForge = {
  kind: "forgejo";
  origin: string;
  host: string;
  binding: ForgeBinding;
  identity: Extract<ForgeIdentity, { kind: "forgejo" }>;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`not ${what}`);
  return value as Record<string, unknown>;
}

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

async function get(
  forge: Pick<ForgejoForge, "origin" | "token" | "fetch">,
  path: string,
  signal: AbortSignal,
) {
  const response = await forge.fetch(new URL(`/api/v1/${path}`, forge.origin), {
    headers: { authorization: `token ${forge.token}`, accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) throw Error(`Forgejo ${path.split("/")[0]}: HTTP ${response.status}`);
  return (await response.json()) as unknown;
}

/** The repository and the token's user: who the factory acts as on Forgejo. Throws when unreadable. */
export async function connectForgejo(input: {
  origin: string;
  repo: string;
  token: string;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<ForgejoForge> {
  const origin = new URL(input.origin).origin;
  const base = { origin, token: input.token, fetch: input.fetch };
  const user = record(await get(base, "user", input.signal), "a Forgejo user");
  if (!positive(user.id) || typeof user.login !== "string" || !user.login)
    throw Error("not a Forgejo user");
  const repo = record(
    await get(
      base,
      `repos/${input.repo.split("/").map(encodeURIComponent).join("/")}`,
      input.signal,
    ),
    "a Forgejo repository",
  );
  const name = repo.full_name;
  if (typeof name !== "string" || name.toLowerCase() !== input.repo.toLowerCase())
    throw Error(`Forgejo returned a different repository than ${input.repo}`);
  if (!positive(repo.id)) throw Error("Forgejo repository has no id");
  const host = new URL(origin).host;
  const login = user.login;
  return {
    kind: "forgejo",
    origin,
    host,
    binding: {
      origin,
      repoId: String(repo.id),
      repo: name,
      sourceId: "forgejo",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    identity: { kind: "forgejo", origin, userId: String(user.id), login },
    bot: {
      login,
      principal: { kind: "bot", id: login, displayName: login },
      // Forgejo's default no-reply address; an instance may configure another domain.
      git: { name: login, email: `${login}@noreply.${host}` },
    },
    token: input.token,
    fetch: input.fetch,
  };
}

/**
 * The repository's effectors (`forgejo.open_pull_request`, `forgejo.comment`, ...). With no
 * merge journal, permit or revert backend, `forgejo.merge_pull_request` refuses with
 * `merge_policy` and `forgejo.revert` with `revert_unavailable` rather than act unchecked.
 */
export function forgejoEffectors(forge: ForgejoForge): Effector[] {
  const client = createForgejoAdapter({ binding: forge.binding, credential: () => forge.token });
  return createForgejoEffectors(client, { bot: forge.identity });
}

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const FORGEJO_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = forgejoEffectors({
  kind: "forgejo",
  origin: "https://forgejo.example",
  host: "forgejo.example",
  binding: {
    origin: "https://forgejo.example",
    repoId: "1",
    repo: "none/none",
    sourceId: "forgejo",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  identity: { kind: "forgejo", origin: "https://forgejo.example", userId: "1", login: "none" },
  bot: {
    login: "none",
    principal: { kind: "bot", id: "none" },
    git: { name: "none", email: "none" },
  },
  token: "",
  fetch: () => Promise.reject(Error("no requests at compile")),
}).map(({ name, requiresApproval, guarantee }) => ({
  name,
  requiresApproval,
  ...(guarantee === undefined ? {} : { guarantee }),
}));

/** Git over HTTPS to the Forgejo instance only, as the token's user. */
export function forgejoGitAuth(
  forge: Pick<ForgejoForge, "origin" | "token" | "identity">,
): GitAuth {
  return async (url) => {
    if (url.origin !== forge.origin) return undefined;
    return { authorization: `Basic ${btoa(`${forge.identity.login}:${forge.token}`)}` };
  };
}

/** The scheduler's repository lookup: the repository's default branch and its tip. */
export function forgejoRepoResolver(forge: ForgejoForge) {
  return async (
    slug: string,
    signal: AbortSignal,
  ): Promise<
    { ok: true; value: RepoInfo } | { ok: false; error: { code: string; message: string } }
  > => {
    const unreadable = (message: string) => ({
      ok: false as const,
      error: { code: "repo_unreadable", message: `${slug}: ${message}` },
    });
    if (slug.toLowerCase() !== forge.binding.repo.toLowerCase())
      return unreadable(`only ${forge.binding.repo} is configured for Forgejo`);
    try {
      const path = `repos/${forge.binding.repo.split("/").map(encodeURIComponent).join("/")}`;
      const repo = record(await get(forge, path, signal), "a repository");
      const branch = repo.default_branch;
      if (typeof branch !== "string" || !branch) return unreadable("no default branch");
      const tip = record(
        await get(forge, `${path}/branches/${encodeURIComponent(branch)}`, signal),
        "a branch",
      );
      const sha = record(tip.commit, "a commit").id;
      if (typeof sha !== "string" || !SHA.test(sha)) return unreadable("no branch tip");
      return {
        ok: true,
        value: {
          cloneUrl: `${forge.origin}/${forge.binding.repo}.git`,
          baseRef: branch,
          baseSha: sha,
        },
      };
    } catch (error) {
      return unreadable(error instanceof Error ? error.message : String(error));
    }
  };
}
