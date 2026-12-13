import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SimulationError } from "./client.ts";
import { type LaunchRecord, launchRecord } from "./schemas.ts";

// The pass log reconstructs the key. Save the exact request before POST so recovery
// never needs to pick a new model, re-create a scenario, or pass a quota preflight.
export async function readLaunch(dir: string, key: string): Promise<LaunchRecord | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(join(dir, `${key}.json`), "utf8"));
    if (launchRecord(data) && data.key === key) return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  throw new SimulationError(
    "Cannot recover the Agentrail launch record. Check the Factory state directory.",
  );
}

export async function saveLaunch(dir: string, record: LaunchRecord) {
  const temp = join(dir, `${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    await rename(temp, join(dir, `${record.key}.json`));
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    throw new SimulationError(
      "Cannot save the Agentrail launch record. Check the Factory state directory.",
    );
  }
}
