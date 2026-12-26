/**
 * The README demo path runs `npx agentrail-factory@<version>`. That pin has to
 * name a version npm actually publishes. `0.3.0` was documented after the
 * GitHub release moved on, but npm never received that version, so the
 * documented command failed with ETARGET.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** npm `latest` for `agentrail-factory` as of the 0.5.0 GitHub release. */
const NPM_DEMO_PIN = "0.2.1";

const DEMO_DOCS = [
  "README.md",
  "docs/from-symphony.md",
  "packages/npm-dist/agentrail-factory/README.md",
] as const;

describe("documented npx demo pin", () => {
  it("pins the published npm version in every demo command", () => {
    for (const file of DEMO_DOCS) {
      const text = readFileSync(join(root, file), "utf8");
      expect(text, file).toContain(`npx agentrail-factory@${NPM_DEMO_PIN} up --demo`);
      expect(text, file).not.toContain("agentrail-factory@0.3.0");
    }
  });

  it("states the current GitHub release in the README status line", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    expect(readme).toContain("version `0.5.0`");
    expect(readme).not.toContain("version `0.3.0`");
  });
});
