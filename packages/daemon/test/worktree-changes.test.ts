/** Committing chosen files from one checkout, against real Git. */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  const names = async () => (await look()).files.map((f) => f.path).sort();
  const commit = (names: string[], more: { branch?: string; signoff?: boolean } = {}) =>
    manager.commitWorktree(repo, { message: "Chosen\n\nWhy", files: names, ...more });
  const diff = async (file: string) => value(await manager.diff(repo, false, file)).unifiedDiff;
  const inLast = () =>
    git(repo, "show", "--no-renames", "--name-only", "--format=", "HEAD").split("\n").sort();
  return { repo, manager, write, look, names, commit, diff, inLast };
}

describe("a checkout's changes", () => {
  it("names every file, whatever it is called or says", async () => {
    const { repo, write, names, diff } = setup({ a: "one\n", "x.txt": "x\n", link: "file\n" });
    // A bare carriage return and a header-like line once made one file's text pass for another
    write("a", "one\r\rdiff --git a/b b/b\n--- a/b\n+++ b/b\n");
    write("new dir/tab\there é.txt", "hi\n");
    write(":(glob)*", "odd\n");
    write("-", "dash\n");
    write("empty", "");
    rmSync(join(repo, "x.txt"));
    rmSync(join(repo, "link"));
    symlinkSync("a", join(repo, "link"));
    git(repo, "config", "diff.noprefix", "true");
    expect(await names()).toEqual(
      ["-", ":(glob)*", "a", "empty", "link", "new dir/tab\there é.txt", "x.txt"].sort(),
    );
    expect(await diff("new dir/tab\there é.txt")).toContain("+hi");
    expect(await diff("-")).toContain("+dash");
    expect(await diff(":(glob)*")).toContain("+odd");
    expect(await diff("x.txt")).toContain("-x");
    expect(await diff("link")).toMatch(/-file[\s\S]*\+a/);
    git(repo, "add", "a");
    // Staged or not, it is what a commit of the file would record
    expect(await diff("a")).toContain("-one");
  });
});

describe("committing chosen files", () => {
  it("commits them as they are in the folder, and leaves everything else", async () => {
    const { repo, write, names, commit, inLast } = setup({ a: "1\n", b: "1\n", gone: "1\n" });
    write("a", "2\n");
    write("b", "2\n");
    write("new é\tfile", "1\n");
    write("other", "1\n");
    rmSync(join(repo, "gone"));
    // An agent staged this meanwhile
    git(repo, "add", "b");
    const { commit: sha } = value(
      await commit(["a", "gone", "new é\tfile"], { branch: "topic", signoff: true }),
    );
    expect(git(repo, "rev-parse", "topic")).toBe(sha);
    git(repo, "config", "core.quotePath", "false");
    expect(inLast()).toEqual(['"new é\\tfile"', "a", "gone"].sort());
    expect(git(repo, "show", "-s", "--format=%B", sha)).toMatch(
      /^Chosen\n\nWhy\n\nSigned-off-by: .+ <.+>/,
    );
    expect(await names()).toEqual(["b", "other"]);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("b");
  });

  it("refuses another branch, a file without changes, and a conflict", async () => {
    const { repo, write, look, commit } = setup();
    write("a", "x\n");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-qb", "elsewhere");
    expect(await commit(["a"], { branch: "topic" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer checked out"),
    });
    expect((await commit(["b"])).ok).toBe(false);
    git(repo, "commit", "-qam", "mine");
    git(repo, "checkout", "-q", "topic");
    write("a", "y\n");
    git(repo, "commit", "-qam", "theirs");
    expect(() => git(repo, "merge", "-q", "elsewhere")).toThrow();
    write("b", "x\n");
    expect((await look()).files).toContainEqual({ path: "a", conflicted: true });
    expect(await commit(["b"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("conflicts"),
    });
    expect(git(repo, "log", "--format=%s", `${head}..topic`)).toBe("theirs");
  });

  it("leaves new files unknown to Git when the commit fails, without touching existing intent-to-add", async () => {
    const { repo, write, commit } = setup();
    write("new", "x\n");
    write("pre-ita", "y\n");
    git(repo, "add", "-N", "pre-ita");
    git(repo, "config", "commit.gpgSign", "true");
    git(repo, "config", "gpg.program", "/usr/bin/false");
    expect((await commit(["new", "pre-ita"])).ok).toBe(false);
    const status = git(repo, "status", "--porcelain=v2");
    expect(status).toContain("? new");
    expect(status).toMatch(/^1 \.A .* pre-ita$/m);
  });

  it("shows replacement text in fileDiff after staged deletion and on unborn branches", async () => {
    const { repo, write, manager } = setup();
    git(repo, "rm", "-q", "a");
    write("a", "replacement\n");
    const recreated = value(await manager.diff(repo, false, "a"));
    expect(recreated.unifiedDiff).toContain("-one");
    expect(recreated.unifiedDiff).toContain("+replacement");

    const fresh = join(temps.make(), "unborn");
    mkdirSync(fresh);
    git(fresh, "init", "-q", "-b", "topic");
    git(fresh, "config", "user.name", "Test");
    git(fresh, "config", "user.email", "test@example.com");
    writeFileSync(join(fresh, "f"), "staged\n");
    git(fresh, "add", "f");
    writeFileSync(join(fresh, "f"), "edited-after-stage\n");
    const unborn = value(await manager.diff(fresh, false, "f"));
    expect(unborn.unifiedDiff).toContain("+edited-after-stage");
  });

  it("refuses stale file digests and enforces branch guard on legacy staged commits", async () => {
    const { repo, write, look, manager } = setup();
    write("a", "v1\n");
    const snap = await look();
    const digest = snap.files.find((f) => f.path === "a")?.digest;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    write("a", "v2\n");
    expect(
      await manager.commitWorktree(repo, {
        message: "m",
        files: ["a"],
        branch: "topic",
        digests: { a: digest as string },
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("changed since you reviewed it") });

    git(repo, "add", "a");
    expect(
      await manager.commitWorktree(repo, { message: "legacy", branch: "other-branch" }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("no longer checked out") });
  });

  it("runs no hooks, and works in a linked worktree and before the first commit", async () => {
    const { repo, write, commit, manager } = setup();
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
    write("a", "x\n");
    value(await commit(["a"]));
    expect(git(repo, "status", "--porcelain")).toBe("");
    const tree = join(temps.make(), "tree");
    git(repo, "worktree", "add", "-q", "-b", "side", tree);
    writeFileSync(join(tree, "n"), "n\n");
    value(await manager.commitWorktree(tree, { message: "m", files: ["n"] }));
    expect(git(tree, "status", "--porcelain")).toBe("");
    const fresh = join(temps.make(), "fresh");
    mkdirSync(fresh);
    git(fresh, "init", "-q", "-b", "topic");
    git(fresh, "config", "user.name", "Test");
    git(fresh, "config", "user.email", "test@example.com");
    for (const name of ["a", "b"]) writeFileSync(join(fresh, name), "1\n");
    value(await manager.commitWorktree(fresh, { message: "first", files: ["a"] }));
    expect(git(fresh, "status", "--porcelain")).toBe("?? b");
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
    git(repo, "push", "-q", "-u", "fork", "topic");
    git(repo, "commit", "-q", "--allow-empty", "-m", "more");
    expect((await look()).publish).toMatchObject({ remote: "fork", ahead: 1, behind: 0 });
    // The checkout moved on while someone was looking at topic
    git(repo, "checkout", "-qb", "later");
    expect(await manager.push({ path: repo, remote: "fork", branch: "topic" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer checked out"),
    });
    git(repo, "checkout", "-q", "topic");
    expect(value(await manager.push({ path: repo, branch: "topic" })).remote).toBe("fork");
    const head = git(repo, "rev-parse", "HEAD");
    expect(git(fork, "rev-parse", "topic")).toBe(head);
    expect((await look()).publish).toEqual({
      remote: "fork",
      pushedSha: head,
      ahead: 0,
      behind: 0,
    });
    // Refuses stale headSha on push and remembers pushedSha even under narrow fetch refspecs
    const staleSha = git(repo, "rev-parse", "HEAD~1");
    expect(
      await manager.push({ path: repo, remote: "fork", branch: "topic", headSha: staleSha }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("new commits were added") });

    const narrow = remote("narrow");
    git(repo, "config", "remote.narrow.fetch", "+refs/heads/main:refs/remotes/narrow/main");
    git(repo, "config", "branch.topic.pushRemote", "narrow");
    expect(
      value(await manager.push({ path: repo, remote: "narrow", branch: "topic", headSha: head }))
        .headSha,
    ).toBe(head);
    expect(git(narrow, "rev-parse", "topic")).toBe(head);
    // Survives a fresh manager instance and updates an existing stale remote-tracking ref
    const freshManager = createWorktreeManager({ worktreeBaseDir: temps.make() });
    expect(value(await freshManager.getChanges(repo)).publish).toEqual({
      remote: "narrow",
      pushedSha: head,
      ahead: 0,
      behind: 0,
    });
    git(repo, "commit", "-q", "--allow-empty", "-m", "after narrow");
    const head2 = git(repo, "rev-parse", "HEAD");
    expect(
      value(
        await freshManager.push({ path: repo, remote: "narrow", branch: "topic", headSha: head2 }),
      ).headSha,
    ).toBe(head2);
    expect(value(await freshManager.getChanges(repo)).publish).toEqual({
      remote: "narrow",
      pushedSha: head2,
      ahead: 0,
      behind: 0,
    });
    // Reset HEAD back to `head`? No, use `head2` for the draftPr checks below.
    const latest = head2;

    // draftPr rejects branch, commit, and remote mismatches before calling gh
    expect(await manager.draftPr({ path: repo, title: "t", branch: "other" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer checked out"),
    });
    expect(
      await manager.draftPr({ path: repo, title: "t", branch: "topic", headSha: staleSha }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("new commits were added") });
    expect(
      await manager.draftPr({
        path: repo,
        title: "t",
        branch: "topic",
        headSha: latest,
        remote: "fork",
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("publish remote changed") });

    // This repository itself, or an address instead of a name
    for (const odd of [".", "https://example.com/x.git"]) {
      git(repo, "config", "branch.topic.pushRemote", odd);
      expect((await look()).publish).toBeNull();
    }
  });
});
