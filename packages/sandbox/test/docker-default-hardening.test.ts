import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const dockerModule = resolve(import.meta.dirname, "../src/docker.ts");

/** The arguments of the `docker run` that a default provider issues for this spec. */
async function dockerRunArgs(spec: object): Promise<string[]> {
  const binDir = await mkdtemp(join(tmpdir(), "sf-docker-args-"));
  const logFile = join(binDir, "docker-run-args.txt");
  const shim = join(binDir, "docker");
  const probe = join(binDir, "probe.ts");
  try {
    await writeFile(
      shim,
      [
        "#!/bin/sh",
        'if [ "$1" = "run" ]; then',
        `  printf "%s\\n" "$@" > ${JSON.stringify(logFile)}`,
        "  exit 1",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    await chmod(shim, 0o755);
    await writeFile(
      probe,
      [
        `import { createDockerProvider } from ${JSON.stringify(dockerModule)};`,
        `const provider = createDockerProvider({ image: "python:3.12-alpine" });`,
        `await provider.create(${JSON.stringify(spec)}).catch(() => {});`,
      ].join("\n"),
    );

    // A subprocess, so transport.ts reads the shimmed PATH when it loads.
    await exec(process.execPath, [probe], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      timeout: 10_000,
    });

    return (await readFile(logFile, "utf8")).trim().split("\n");
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }
}

describe("Docker provider default hardening", () => {
  const specs = {
    "no network setting": { ttlMs: 60_000 },
    "deny-all": { ttlMs: 60_000, network: { mode: "deny-all" } },
    "allow-all": { ttlMs: 60_000, network: { mode: "allow-all" } },
  };

  for (const [name, spec] of Object.entries(specs)) {
    it(`drops capabilities and blocks privilege escalation with ${name}`, async () => {
      const args = await dockerRunArgs(spec);

      expect(args).toContain("--cap-drop=ALL");
      expect(args).toContain("--security-opt=no-new-privileges");
      // Forcing a non-root user stays opt-in through `untrusted`.
      expect(args).not.toContain("--user");
    });
  }
});
