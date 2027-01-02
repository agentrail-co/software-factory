import { describe, expect, it } from "vitest";
import { commandPath } from "../src/shell-path.ts";

const finder = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" };
const said = (path: string) => `welcome!\n__AGENTRAIL_PATH__${path}__AGENTRAIL_PATH__`;

describe("the PATH for an app opened from Finder", () => {
  it("is the login shell's, past what its startup files print", () => {
    const asked: [string, string[]][] = [];
    const path = commandPath(
      finder,
      "/Users/me",
      (shell, args) => {
        asked.push([shell, args]);
        return said("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:relative");
      },
      "darwin",
    );
    expect(path).toBe("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin");
    expect(asked[0]?.[0]).toBe("/bin/zsh");
  });

  it("falls back to the usual places when the shell doesn't answer", () => {
    for (const run of [
      () => "",
      () => {
        throw new Error("no such shell");
      },
    ])
      expect(commandPath(finder, "/Users/me", run, "darwin")).toBe(
        "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin:/Users/me/.bun/bin",
      );
  });

  it("leaves a PATH from a terminal alone, and never runs an odd SHELL", () => {
    const never = () => {
      throw new Error("asked");
    };
    expect(commandPath({ ...finder, SHLVL: "1" }, "/h", never, "darwin")).toBeUndefined();
    expect(commandPath(finder, "/h", never, "win32")).toBeUndefined();
    const shells: string[] = [];
    commandPath(
      { ...finder, SHELL: "/bin/sh -c evil" },
      "/h",
      (shell) => {
        shells.push(shell);
        return "";
      },
      "darwin",
    );
    expect(shells).toEqual(["/bin/zsh"]);
  });
});
