/** Reviewing and committing one checkout, against real Git. */
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeChangesView } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktreeManager } from "../src/index.ts";
import type { DaemonResult } from "../src/pty-manager.ts";
import { git, initRepo, tempDirs } from "./support.ts";

const temps = tempDirs();
afterEach(() => temps.clean());

function value<T>(result: DaemonResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function setup(files: Record<string, string> = { a: "one\n", b: "two\n" }) {
  const repo = join(temps.make(), "repo");
  mkdirSync(repo);
  initRepo(repo);
  const write = (name: string, text: string) => {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "files");
  git(repo, "checkout", "-qb", "topic");
  const manager = createWorktreeManager({ worktreeBaseDir: temps.make() });
  const look = async () => value(await manager.getChanges(repo));
  const stage = async (...names: string[]) => value(await manager.stageFiles(repo, names));
  const unstage = async (...names: string[]) => value(await manager.unstageFiles(repo, names));
  const commit = (view: WorktreeChangesView, signoff = false) =>
    manager.commitWorktree(repo, {
      message: "Reviewed",
      signoff,
      expect: {
        branch: view.branch as string,
        headSha: view.headSha,
        tree: view.tree as string,
      },
    });
  const shape = (view: WorktreeChangesView) =>
    Object.fromEntries(
      view.files.map((f) => [
        f.path,
        f.conflicted ? "conflict" : `${f.staged ?? "-"}/${f.unstaged ?? "-"}`,
      ]),
    );
  const diff = async (file: string, staged = false) =>
    value(await manager.diff(repo, staged, file)).unifiedDiff;
  return { repo, manager, write, look, stage, unstage, commit, shape, diff };
}
const index = (repo: string) => git(repo, "ls-files", "--stage");

describe("a checkout's changes", () => {
  it("names every file, whatever it is called or says, and leaves the index alone", async () => {
    const { repo, write, look, shape, diff } = setup({
      a: "one\n",
      "x.txt": "x\n",
      link: "file\n",
      mode: "m\n",
    });
    // A bare carriage return and a header-like line once made one file's text pass for another
    write("a", "one\r\rdiff --git a/b b/b\n--- a/b\n+++ b/b\n");
    write("new dir/tab\there é.txt", "hi\n");
    write(":(glob)*", "odd\n");
    write("-", "dash\n");
    write("empty", "");
    write("big.bin", "\0\0");
    rmSync(join(repo, "x.txt"));
    rmSync(join(repo, "link"));
    symlinkSync("a", join(repo, "link"));
    git(repo, "config", "diff.noprefix", "true");
    const before = index(repo);
    const view = await look();
    expect(shape(view)).toEqual({
      a: "-/modified",
      "x.txt": "-/deleted",
      link: "-/type_changed",
      "new dir/tab\there é.txt": "-/added",
      ":(glob)*": "-/added",
      "-": "-/added",
      empty: "-/added",
      "big.bin": "-/added",
    });
    expect(view).toMatchObject({ branch: "topic", operation: null, publish: null });
    expect(await diff("new dir/tab\there é.txt")).toContain("+hi");
    expect(await diff("-")).toContain("+dash");
    expect(await diff(":(glob)*")).toContain("+odd");
    expect(await diff("x.txt")).toContain("-x");
    // Both halves of a file that became a link
    expect(await diff("link")).toMatch(/-file[\s\S]*\+a/);
    expect(index(repo)).toBe(before);
  });

  it("keeps a folder and a file of the same name apart", async () => {
    const { repo, write, look, stage, unstage, shape, diff } = setup({
      "d/x": "x\n",
      "d/y": "y\n",
      f: "f\n",
    });
    rmSync(join(repo, "d"), { recursive: true });
    write("d", "now a file\n");
    rmSync(join(repo, "f"));
    write("f/inside", "now a folder\n");
    expect(shape(await look())).toEqual({
      d: "-/added",
      "d/x": "-/deleted",
      "d/y": "-/deleted",
      f: "-/deleted",
      "f/inside": "-/added",
    });
    expect(await diff("f")).not.toContain("now a folder");
    await stage("f");
    expect(shape(await look())).toMatchObject({ f: "deleted/-", "f/inside": "-/added" });
    await stage("f/inside", "d/x");
    await unstage("f/inside");
    expect(shape(await look())).toMatchObject({
      f: "deleted/-",
      "f/inside": "-/added",
      "d/x": "deleted/-",
      "d/y": "-/deleted",
    });
    await unstage("f", "d/x");
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
  });

  it("treats a moved file as two, so neither name takes the other along", async () => {
    const { repo, write, look, stage, shape } = setup();
    renameSync(join(repo, "a"), join(repo, "moved"));
    await stage("a", "moved");
    write("moved", "one\nmore\n");
    write("a", "somebody made this again\n");
    expect(shape(await look())).toEqual({ a: "deleted/added", moved: "added/modified" });
    await stage("moved");
    expect(shape(await look())).toEqual({ a: "deleted/added", moved: "added/-" });
  });

  it("sees an edit made in the same moment as the last index write", async () => {
    const { write, look, stage, shape } = setup();
    for (let i = 0; i < 5; i++) {
      write("a", `${i % 10}ne\n`);
      await stage("a");
      write("a", `${i % 10}NE\n`);
      expect(shape(await look()).a).toContain("/modified");
    }
  });

  it("works before the first commit, and with very many new files", async () => {
    const repo = join(temps.make(), "fresh");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "topic");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    for (let i = 0; i < 1200; i++) writeFileSync(join(repo, `f${i}`), `${i}\n`);
    const manager = createWorktreeManager({ worktreeBaseDir: temps.make() });
    const names = value(await manager.getChanges(repo)).files.map((f) => f.path);
    expect(names).toHaveLength(1200);
    value(await manager.stageFiles(repo, names));
    value(await manager.unstageFiles(repo, ["f0"]));
    const view = value(await manager.getChanges(repo));
    expect(view.headSha).toBeNull();
    const { commit } = value(
      await manager.commitWorktree(repo, {
        message: "first",
        expect: { branch: "topic", headSha: null, tree: view.tree as string },
      }),
    );
    expect(git(repo, "rev-parse", "HEAD")).toBe(commit);
    expect(git(repo, "status", "--porcelain")).toBe("?? f0");
  });
});

describe("committing what was reviewed", () => {
  it("commits that content, signed off, and nothing else", async () => {
    const { repo, write, look, stage, commit, shape } = setup();
    write("a", "reviewed\n");
    write("b", "not chosen\n");
    await stage("a");
    write("a", "edited after choosing\n");
    const { commit: sha } = value(await commit(await look(), true));
    expect(git(repo, "rev-parse", "topic")).toBe(sha);
    expect(git(repo, "show", "-s", "--format=%B", sha)).toMatch(
      /^Reviewed\n\nSigned-off-by: .+ <.+>\s*$/,
    );
    expect(git(repo, "diff", "--name-only", `${sha}~1`, sha)).toBe("a");
    expect(git(repo, "show", `${sha}:a`)).toBe("reviewed");
    expect(shape(await look())).toEqual({ a: "-/modified", b: "-/modified" });
    expect(git(repo, "reflog", "-1", "--format=%gs")).toBe("commit: Reviewed");
  });

  it("refuses when anything it was based on has changed", async () => {
    const { repo, write, look, stage, commit } = setup();
    write("a", "reviewed\n");
    write("b", "slipped in\n");
    await stage("a");
    const view = await look();
    const head = git(repo, "rev-parse", "HEAD");
    const refused = async () => {
      const result = await commit(view);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("since you") });
    };
    // Another file is staged
    await stage("b");
    await refused();
    git(repo, "reset", "-q", "b");
    // The same content, on another branch
    git(repo, "checkout", "-qb", "elsewhere");
    await refused();
    expect(git(repo, "rev-parse", "elsewhere")).toBe(head);
    git(repo, "checkout", "-q", "topic");
    // The same content, on another commit
    git(repo, "commit", "-q", "--allow-empty", "--only", "-m", "someone else");
    await refused();
    expect(git(repo, "log", "-1", "--format=%s")).toBe("someone else");
  });

  it("doesn't resolve a conflict by staging it, or commit over an unfinished merge", async () => {
    const { repo, manager, write, look, commit } = setup();
    write("a", "ours\n");
    git(repo, "commit", "-qam", "ours");
    git(repo, "checkout", "-q", "-b", "theirs", "HEAD~1");
    write("a", "theirs\n");
    git(repo, "commit", "-qam", "theirs");
    expect(() => git(repo, "merge", "-q", "topic")).toThrow();
    const view = await look();
    expect(view).toMatchObject({
      tree: null,
      operation: "merge",
      files: [{ path: "a", conflicted: true }],
    });
    expect(await manager.stageFiles(repo, ["a"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("in conflict"),
    });
    expect((await look()).files).toEqual(view.files);
    git(repo, "add", "a");
    expect(await commit(await look())).toMatchObject({
      ok: false,
      error: expect.stringContaining("finish the merge"),
    });
  });

  it("runs no hooks, and refuses an empty commit", async () => {
    const { repo, write, look, stage, commit } = setup();
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
    write("a", "x\n");
    await stage("a");
    expect((await commit(await look())).ok).toBe(true);
    expect((await look()).files).toEqual([]);
    expect(await commit(await look())).toEqual({ ok: false, error: "nothing is staged" });
  });
});

describe("where a branch is pushed", () => {
  it("is the branch's own name on the remote Git would use, not what it tracks", async () => {
    const { repo, manager, look } = setup();
    const remote = (name: string) => {
      const bare = temps.make();
      git(bare, "init", "-q", "--bare");
      git(repo, "remote", "add", name, bare);
      git(repo, "push", "-q", name, "main");
      return bare;
    };
    expect((await look()).publish).toBeNull();
    remote("origin");
    const fork = remote("fork");
    // Made from origin/main and tracking it: not pushed, whatever main has done since
    git(repo, "branch", "-q", "--set-upstream-to=origin/main");
    expect((await look()).publish).toMatchObject({ remote: "origin", pushedSha: null });
    // A different branch that ends in the same name
    git(repo, "push", "-q", "origin", "topic:nested/topic");
    git(repo, "branch", "-q", "--set-upstream-to=origin/nested/topic");
    expect((await look()).publish?.pushedSha).toBeNull();
    expect((await manager.draftPr({ path: repo, title: "x" })).ok).toBe(false);

    git(repo, "push", "-q", "-u", "fork", "topic");
    git(repo, "commit", "-q", "--allow-empty", "-m", "more");
    expect((await look()).publish).toMatchObject({ remote: "fork", ahead: 1, behind: 0 });
    expect(value(await manager.push({ path: repo })).remote).toBe("fork");
    const head = git(repo, "rev-parse", "HEAD");
    expect(git(fork, "rev-parse", "topic")).toBe(head);
    expect((await look()).publish).toEqual({
      remote: "fork",
      pushedSha: head,
      ahead: 0,
      behind: 0,
    });
    git(repo, "config", "remote.pushDefault", "origin");
    expect((await look()).publish).toMatchObject({ remote: "origin", pushedSha: null });
    // An address instead of a name: nobody knows what is there
    git(repo, "config", "branch.topic.pushRemote", "https://example.com/x.git");
    expect((await look()).publish).toBeNull();
    git(repo, "checkout", "-q", "main");
    expect((await look()).publish).toBeNull();
  });
});
