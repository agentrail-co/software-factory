import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { intakeCursor } from "../src/up-intake-cursor.ts";
import { privateState } from "../src/up-people-state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-cli-up-state-"));
  dirs.push(dir);
  return dir;
}

describe("up-intake-cursor and up-people-state", () => {
  it("persists intake cursors and rejects corrupt cursor files", () => {
    const dir = makeDir();
    const path = join(dir, "intake-cursor.json");

    const cursor = intakeCursor(path);
    expect(cursor.value).toBeUndefined();
    cursor.save(42);
    expect(cursor.value).toBe(42);
    expect(intakeCursor(path).value).toBe(42);
    expect(readdirSync(dir)).toEqual(["intake-cursor.json"]);

    writeFileSync(path, JSON.stringify(-1));
    expect(() => intakeCursor(path)).toThrow("Cannot load intake cursor");
  });

  it("persists private state cleanly without leaving temporary files behind", () => {
    const dir = makeDir();
    const path = join(dir, "people-state.json");

    const state = privateState(path, () => ({ count: 0 }));
    expect(state.read()).toEqual({ count: 0 });

    state.write({ count: 7 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ count: 7 });
    expect(privateState(path, () => ({ count: 0 })).read()).toEqual({ count: 7 });
    expect(readdirSync(dir)).toEqual(["people-state.json"]);
  });
});
