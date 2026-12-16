/**
 * `factory up --agents --forge gitlab|forgejo` (#94): the repository, bot, Git credential and
 * effectors of a GitLab project (here) or a Forgejo repository (up-forgejo.ts). GitHub stays the default and keeps its own path; with `--forge` there is no
 * GitHub connection at all, so nothing here falls back to GitHub's API.
 *
 * The token comes from GITLAB_TOKEN, never from the command line. Merges and reverts refuse until
 * the coordinator supplies a merge policy and a revert backend (see `gitLabEffectors`).
 */
import { createGitLabEffectors } from "@agentrail/effectors";
import {
  createGitLabClient,
  type ForgeBinding,
  type ForgeIdentity,
  gitLabIdentity,
} from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import {
  connectForgejo,
  FORGEJO_EFFECTOR_SHAPES,
  FORGEJO_TOKEN_ENV,
  type ForgejoForge,
  forgejoEffectors,
  forgejoGitAuth,
  forgejoRepoResolver,
} from "./up-forgejo.ts";
import type { BotIdentity } from "./up-github.ts";

export const DEFAULT_GITLAB_URL = "https://gitlab.com";
export const GITLAB_TOKEN_ENV = "GITLAB_TOKEN";

export type { ForgeFetch } from "./up-forgejo.ts";

type ForgeFetch = (url: URL, init: RequestInit) => Promise<Response>;

export type GitLabForge = {
  kind: "gitlab";
  /** The instance's HTTPS origin, e.g. https://gitlab.com. */
  origin: string;
  host: string;
  binding: ForgeBinding;
  identity: ForgeIdentity;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`not ${what}`);
  return value as Record<string, unknown>;
}

async function get(
  forge: Pick<GitLabForge, "origin" | "token" | "fetch">,
  path: string,
  signal: AbortSignal,
) {
  const response = await forge.fetch(new URL(`/api/v4/${path}`, forge.origin), {
    headers: { "PRIVATE-TOKEN": forge.token, accept: "application/json" },
    signal,
  });
  if (!response.ok) throw Error(`GitLab ${path.split("/")[0]}: HTTP ${response.status}`);
  return (await response.json()) as unknown;
}

/** The project and the token's user: who the factory acts as on GitLab. Throws when unreadable. */
export async function connectGitLab(input: {
  origin: string;
  repo: string;
  token: string;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<GitLabForge> {
  const origin = new URL(input.origin).origin;
  const base = { origin, token: input.token, fetch: input.fetch };
  const user = record(await get(base, "user", input.signal), "a GitLab user");
  const identity = gitLabIdentity(origin, user);
  if (identity.kind !== "gitlab") throw Error("not a GitLab user");
  const project = record(
    await get(base, `projects/${encodeURIComponent(input.repo)}`, input.signal),
    "a GitLab project",
  );
  const path = project.path_with_namespace;
  if (typeof path !== "string" || path.toLowerCase() !== input.repo.toLowerCase())
    throw Error(`GitLab returned a different project than ${input.repo}`);
  if (typeof project.id !== "number" || !Number.isSafeInteger(project.id) || project.id <= 0)
    throw Error("GitLab project has no id");
  const host = new URL(origin).host;
  return {
    kind: "gitlab",
    origin,
    host,
    binding: {
      origin,
      repoId: String(project.id),
      repo: path,
      sourceId: "gitlab",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    identity,
    bot: {
      login: identity.login,
      principal: { kind: "bot", id: identity.login, displayName: identity.login },
      // GitLab's private commit email: <id>-<username>@users.noreply.<host>.
      git: {
        name: identity.login,
        email: `${identity.userId}-${identity.login}@users.noreply.${host}`,
      },
    },
    token: input.token,
    fetch: input.fetch,
  };
}

/**
 * The project's effectors (`gitlab.open_merge_request`, `gitlab.comment`, ...). No merge permit
 * and no revert backend are given yet, so `gitlab.merge_merge_request` refuses with
 * `merge_policy` and `gitlab.revert` with `revert_unavailable` rather than act unchecked.
 */
export function gitLabEffectors(forge: GitLabForge): Effector[] {
  const client = createGitLabClient({
    binding: forge.binding,
    credential: () => forge.token,
    fetch: forge.fetch,
  });
  return createGitLabEffectors(client, { bot: forge.identity });
}

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const GITLAB_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = gitLabEffectors({
  kind: "gitlab",
  origin: "https://gitlab.invalid",
  host: "gitlab.invalid",
  binding: {
    origin: "https://gitlab.invalid",
    repoId: "1",
    repo: "none/none",
    sourceId: "gitlab",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  identity: { kind: "gitlab", origin: "https://gitlab.invalid", userId: "1", login: "none" },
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

/** Git over HTTPS to the GitLab instance only, with the token as an OAuth2 password. */
export function gitLabGitAuth(forge: Pick<GitLabForge, "origin" | "token">): GitAuth {
  return async (url) => {
    if (url.origin !== forge.origin) return undefined;
    return { authorization: `Basic ${btoa(`oauth2:${forge.token}`)}` };
  };
}

/** The scheduler's repository lookup: the project's default branch and its tip. */
export function gitLabRepoResolver(forge: GitLabForge) {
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
      return unreadable(`only ${forge.binding.repo} is configured for GitLab`);
    try {
      const project = record(
        await get(forge, `projects/${forge.binding.repoId}`, signal),
        "a project",
      );
      const branch = project.default_branch;
      if (typeof branch !== "string" || !branch) return unreadable("no default branch");
      const tip = record(
        await get(
          forge,
          `projects/${forge.binding.repoId}/repository/branches/${encodeURIComponent(branch)}`,
          signal,
        ),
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

/** The forge `--forge` names (#94): GitLab's or Forgejo's project, bot and credential. */
export type Forge = GitLabForge | ForgejoForge;

/** Where each forge's token is read from: never the command line. */
export const FORGE_TOKEN_ENV = { gitlab: GITLAB_TOKEN_ENV, forgejo: FORGEJO_TOKEN_ENV } as const;

export function connectForge(
  kind: Forge["kind"],
  input: Parameters<typeof connectGitLab>[0],
): Promise<Forge> {
  return kind === "gitlab" ? connectGitLab(input) : connectForgejo(input);
}

export const forgeEffectorShapes = (kind: Forge["kind"]) =>
  kind === "gitlab" ? GITLAB_EFFECTOR_SHAPES : FORGEJO_EFFECTOR_SHAPES;

export const forgeEffectors = (forge: Forge): Effector[] =>
  forge.kind === "gitlab" ? gitLabEffectors(forge) : forgejoEffectors(forge);

export const forgeGitAuth = (forge: Forge): GitAuth =>
  forge.kind === "gitlab" ? gitLabGitAuth(forge) : forgejoGitAuth(forge);

export const forgeRepoResolver = (forge: Forge) =>
  forge.kind === "gitlab" ? gitLabRepoResolver(forge) : forgejoRepoResolver(forge);
