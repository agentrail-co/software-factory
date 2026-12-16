import { compileFactory, devIssueToPrTemplate } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { EFFECTOR_SHAPES } from "../src/up-agents-effectors.ts";
import { parseUpArgs } from "../src/up-args.ts";
import {
  connectGitLab,
  type ForgeFetch,
  GITLAB_EFFECTOR_SHAPES,
  gitLabEffectors,
  gitLabGitAuth,
  gitLabRepoResolver,
} from "../src/up-forge.ts";

const TOKEN = "test-token-gitlab";
const ORIGIN = "https://gitlab.example";
const TIP = "a".repeat(40);

/** Recorded GitLab API answers by path; every request is kept. */
function fakeGitLab(routes: Record<string, unknown>) {
  const calls: { url: string; token: string | null }[] = [];
  const fetch: ForgeFetch = async (url, init) => {
    calls.push({ url: url.href, token: new Headers(init.headers).get("PRIVATE-TOKEN") });
    const path = url.pathname.replace(/^\/api\/v4\//, "");
    const body = routes[path];
    return body === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

const recorded = {
  user: { id: 7, username: "factory-bot" },
  "projects/acme%2Ftools": { id: 42, path_with_namespace: "acme/tools", default_branch: "main" },
  "projects/42": { id: 42, path_with_namespace: "acme/tools", default_branch: "main" },
  "projects/42/repository/branches/main": { name: "main", commit: { id: TIP } },
};

const connect = (routes: Record<string, unknown> = recorded) => {
  const fake = fakeGitLab(routes);
  return {
    fake,
    forge: connectGitLab({
      origin: ORIGIN,
      repo: "acme/tools",
      token: TOKEN,
      fetch: fake.fetch,
      signal: AbortSignal.timeout(5_000),
    }),
  };
};

describe("factory up --forge gitlab arguments", () => {
  it("parses --forge gitlab with one repository and an optional instance", () => {
    expect(parseUpArgs(["--agents", "--forge", "gitlab", "--repo", "acme/tools"])).toMatchObject({
      ok: true,
      args: { agents: true, forge: "gitlab", repos: ["acme/tools"] },
    });
    expect(
      parseUpArgs([
        "--agents",
        "--forge=gitlab",
        "--forge-url",
        "https://gitlab.example/",
        "--repo",
        "acme/tools",
      ]),
    ).toMatchObject({ ok: true, args: { forge: "gitlab", forgeUrl: "https://gitlab.example" } });
  });

  it("refuses combinations that would mix in GitHub or need more than one project", () => {
    for (const bad of [
      ["--forge", "gitlab", "--repo", "a/b"],
      ["--agents", "--forge", "github", "--repo", "a/b"],
      ["--agents", "--forge", "gitlab"],
      ["--agents", "--forge", "gitlab", "--repo", "a/b", "--repo", "a/c"],
      ["--agents", "--forge", "gitlab", "--repo", "a/b", "--github-token"],
      ["--agents", "--forge", "gitlab", "--repo", "a/b", "--app", "x"],
      ["--agents", "--forge", "gitlab", "--repo", "a/b", "--verify"],
      ["--agents", "--forge", "gitlab", "--local"],
      ["--agents", "--forge-url", "https://gitlab.example", "--repo", "a/b"],
      ["--agents", "--forge", "gitlab", "--forge-url", "http://gitlab.example", "--repo", "a/b"],
      ["--agents", "--forge", "gitlab", "--forge-url", "https://gitlab.example/x", "--repo", "a/b"],
    ])
      expect(parseUpArgs(bad), bad.join(" ")).toMatchObject({ ok: false });
  });
});

describe("connectGitLab", () => {
  it("binds the project and acts as the token's user", async () => {
    const { fake, forge } = connect();
    const gitlab = await forge;
    expect(gitlab.binding).toMatchObject({ origin: ORIGIN, repoId: "42", repo: "acme/tools" });
    expect(gitlab.identity).toEqual({
      kind: "gitlab",
      origin: ORIGIN,
      userId: "7",
      login: "factory-bot",
    });
    expect(gitlab.bot).toMatchObject({
      login: "factory-bot",
      git: { name: "factory-bot", email: "7-factory-bot@users.noreply.gitlab.example" },
    });
    expect(fake.calls.map((c) => c.url)).toEqual([
      `${ORIGIN}/api/v4/user`,
      `${ORIGIN}/api/v4/projects/acme%2Ftools`,
    ]);
    expect(fake.calls.every((c) => c.token === TOKEN)).toBe(true);
  });

  it("refuses a different project or an unreadable API", async () => {
    await expect(
      connect({ ...recorded, "projects/acme%2Ftools": { id: 9, path_with_namespace: "other/x" } })
        .forge,
    ).rejects.toThrow(/different project/);
    await expect(connect({}).forge).rejects.toThrow(/HTTP 404/);
  });
});

describe("GitLab effectors, git and repository", () => {
  it("names GitLab's effectors and keeps the merge behind approval", () => {
    const shapes = Object.fromEntries(GITLAB_EFFECTOR_SHAPES.map((s) => [s.name, s]));
    expect(Object.keys(shapes).sort()).toEqual([
      "gitlab.comment",
      "gitlab.mark_ready",
      "gitlab.merge_merge_request",
      "gitlab.open_merge_request",
      "gitlab.revert",
    ]);
    expect(shapes["gitlab.merge_merge_request"]?.requiresApproval).toBe(true);
    expect(GITLAB_EFFECTOR_SHAPES.every((s) => s.guarantee !== undefined)).toBe(true);
  });

  it("builds the bound project's effectors under the same names", async () => {
    const names = gitLabEffectors(await connect().forge).map((e) => e.name);
    expect(names.sort()).toEqual(GITLAB_EFFECTOR_SHAPES.map((s) => s.name).sort());
  });

  it("compiles a workflow on GitLab's effectors only when they are registered", async () => {
    const template = JSON.parse(
      JSON.stringify(devIssueToPrTemplate())
        .replaceAll("github.open_pull_request", "gitlab.open_merge_request")
        .replaceAll("github.merge_pull_request", "gitlab.merge_merge_request"),
    );
    template.metadata.name = "acme.issue-to-mr";
    const docs = [
      {
        file: ".factory/factory.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Factory",
          metadata: { name: "acme" },
          spec: {
            pools: { local: { providers: [{ type: "docker", isolation: "container" }] } },
            routing: [{ default: "local" }],
            defaults: { runner: "default", harness: "claude-code" },
          },
        },
      },
      {
        file: ".factory/runners/default.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Runner",
          metadata: { name: "default" },
          spec: { environment: { image: "node:24" }, verify_commands: { test: "bun test" } },
        },
      },
      { file: ".factory/workflows/issue-to-mr.yaml", data: template },
    ];
    const loadAgent = (name: string) => ({
      ok: true as const,
      value: {
        meta: { name, description: name },
        instructions: name,
        digest: `sha256:${"0".repeat(64)}`,
      },
    });
    const github = EFFECTOR_SHAPES.map((e) => e.name);
    const gitlab = GITLAB_EFFECTOR_SHAPES.map((e) => e.name);
    const without = await compileFactory(docs, { loadAgent, effectors: github });
    expect(without.ok).toBe(false);
    expect(JSON.stringify(without.ok ? [] : without.error)).toContain("gitlab.open_merge_request");
    expect(
      await compileFactory(docs, { loadAgent, effectors: [...github, ...gitlab] }),
    ).toMatchObject({ ok: true });
  });

  it("authenticates git to the GitLab instance only", async () => {
    const auth = gitLabGitAuth({ origin: ORIGIN, token: TOKEN });
    const signal = AbortSignal.timeout(1_000);
    expect(await auth(new URL(`${ORIGIN}/acme/tools.git`), signal)).toEqual({
      authorization: `Basic ${btoa(`oauth2:${TOKEN}`)}`,
    });
    expect(await auth(new URL("https://github.com/acme/tools.git"), signal)).toBeUndefined();
  });

  it("resolves the configured project's default branch and tip, and nothing else", async () => {
    const resolve = gitLabRepoResolver(await connect().forge);
    const signal = AbortSignal.timeout(5_000);
    expect(await resolve("acme/tools", signal)).toEqual({
      ok: true,
      value: { cloneUrl: `${ORIGIN}/acme/tools.git`, baseRef: "main", baseSha: TIP },
    });
    expect(await resolve("acme/other", signal)).toMatchObject({
      ok: false,
      error: { code: "repo_unreadable" },
    });
  });
});
