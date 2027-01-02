/**
 * The PATH the person's terminal has. macOS starts an app from Finder or the Dock with only the
 * system's directories, so a coding CLI or `gh` from Homebrew, npm or ~/.local/bin is not found.
 */
import { spawnSync } from "node:child_process";

const MARK = "__AGENTRAIL_PATH__";
/** Where installers put things, for when the shell can't be asked. */
const usual = (home: string) => [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  `${home}/.local/bin`,
  `${home}/.bun/bin`,
];

type Ask = (shell: string, args: string[]) => string;
const ask: Ask = (shell, args) =>
  spawnSync(shell, args, {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  }).stdout ?? "";

/** Undefined when the environment came from a shell already, which has set its own PATH. */
export function commandPath(
  env: Record<string, string | undefined>,
  home: string,
  run: Ask = ask,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "win32" || env.SHLVL) return undefined;
  const shell = env.SHELL && /^\/[\w./-]+$/.test(env.SHELL) ? env.SHELL : "/bin/zsh";
  let said = "";
  try {
    // Interactive too: many people set PATH in .zshrc, which a login shell alone doesn't read.
    // The marks set it apart from whatever else the startup files print.
    said = run(shell, ["-ilc", `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`]);
  } catch {
    // Fall back to the usual places.
  }
  const found = said.split(MARK)[1]?.trim();
  const parts = [
    ...(found ? found.split(":") : []),
    ...(env.PATH ?? "").split(":"),
    ...(found ? [] : usual(home)),
  ];
  return [...new Set(parts.filter((part) => part.startsWith("/")))].join(":");
}
