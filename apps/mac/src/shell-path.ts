/**
 * The PATH the person's terminal has. macOS starts an app from Finder or the Dock with only the
 * system's directories, so a coding CLI or `gh` from Homebrew, npm or ~/.local/bin is not found.
 */
import { spawn } from "node:child_process";

const MARK = "__AGENTRAIL_PATH__";
const TIMEOUT_MS = 5_000;
/** Where installers put things, for when the shell can't be asked. */
const usual = (home: string) => [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  `${home}/.local/bin`,
  `${home}/.bun/bin`,
];

type Ask = (shell: string, args: string[]) => Promise<string>;

/** What the shell prints up to the second mark. Startup files that hang are killed, not waited for. */
export const askShell =
  (timeoutMs = TIMEOUT_MS): Ask =>
  (shell, args) =>
    new Promise((resolve) => {
      let said = "";
      // Its own process group, so whatever the startup files started ends with it
      const child = spawn(shell, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const finish = () => {
        clearTimeout(timer);
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
        child.stdout.destroy();
        resolve(said);
      };
      const timer = setTimeout(finish, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        said += text;
        if (said.split(MARK).length > 2) finish();
      });
      child.on("error", finish);
      child.on("close", finish);
    });

/** Undefined when the environment came from a shell already, which has set its own PATH. */
export async function commandPath(
  env: Record<string, string | undefined>,
  home: string,
  ask: Ask = askShell(),
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (platform === "win32" || env.SHLVL) return undefined;
  const shell = env.SHELL && /^\/[\w./-]+$/.test(env.SHELL) ? env.SHELL : "/bin/zsh";
  // Interactive too: many people set PATH in .zshrc, which a login shell alone doesn't read.
  // The marks set it apart from whatever else the startup files print.
  const said = await ask(shell, ["-ilc", `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`]).catch(
    () => "",
  );
  const marked = said.split(MARK);
  const found = marked.length > 2 ? marked[1]?.trim() : undefined;
  const parts = [
    ...(found ? found.split(":") : []),
    ...(env.PATH ?? "").split(":"),
    ...(found ? [] : usual(home)),
  ];
  return [...new Set(parts.filter((part) => part.startsWith("/")))].join(":");
}
