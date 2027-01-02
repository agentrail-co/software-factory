import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { askShell, commandPath } from "../src/shell-path.ts";

const finder = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" };
const said = (path: string) => `welcome!\n__AGENTRAIL_PATH__${path}__AGENTRAIL_PATH__`;

describe("the PATH for an app opened from Finder", () => {
  it("is the login shell's, past what its startup files print", async () => {
    const asked: string[] = [];
    const path = await commandPath(
      finder,
      "/Users/me",
      async (shell) => {
        asked.push(shell);
        return said("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:relative");
      },
      "darwin",
    );
    expect(path).toBe("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin");
    expect(asked).toEqual(["/bin/zsh"]);
  });

  it("falls back to the usual places when the shell doesn't answer", async () => {
    for (const answer of [
      async () => "",
      async () => "__AGENTRAIL_PATH__/half",
      async () => {
        throw new Error("no such shell");
      },
    ])
      expect(await commandPath(finder, "/Users/me", answer, "darwin")).toBe(
        "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin:/Users/me/.bun/bin",
      );
  });

  it("leaves a PATH from a terminal alone, and never runs an odd SHELL", async () => {
    const shells: string[] = [];
    const note = async (shell: string) => {
      shells.push(shell);
      return "";
    };
    expect(await commandPath({ ...finder, SHLVL: "1" }, "/h", note, "darwin")).toBeUndefined();
    expect(await commandPath(finder, "/h", note, "win32")).toBeUndefined();
    await commandPath({ ...finder, SHELL: "/bin/sh -c evil" }, "/h", note, "darwin");
    expect(shells).toEqual(["/bin/zsh"]);
  });

  it("gives up on a shell that hangs, even one that ignores being asked to stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mac-shell-"));
    const script = (body: string) => {
      const path = join(dir, `shell${body.length}`);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    try {
      const began = Date.now();
      const stuck = script(`trap '' TERM HUP INT\nsleep 30 & wait\nsleep 30`);
      expect(await askShell(300)(stuck, [])).toBe("");
      // The answer is enough. What the shell does after it is not waited for
      const slow = script(`printf '%s' '${said("/found").split("\n")[1]}'\nsleep 30`);
      expect(await askShell(20_000)(slow, [])).toContain("/found");
      expect(await askShell()("/no/such/shell", [])).toBe("");
      expect(Date.now() - began).toBeLessThan(10_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
