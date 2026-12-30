import { describe, expect, it } from "vitest";
import {
  GITLEAKS_EXECUTABLE_DIGESTS,
  GITLEAKS_VERSION,
  isPinnedGitleaksDigest,
} from "../src/gitleaks.ts";

const expectedDigests = {
  "linux/x64": "88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509",
  "linux/arm64": "00e91bbe655bd7c47753e8cfe61cb76ea1a5d7e7702fe161ee40102b46b3823b",
  "darwin/x64": "cee01fea7173f1b779dff188e1c26ecbcb4027d394acc573b23aaf0be260e291",
  "darwin/arm64": "ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f",
} as const;

describe("pinned gitleaks executable digests", () => {
  it("pins exactly the four release platforms", () => {
    expect(Object.keys(GITLEAKS_EXECUTABLE_DIGESTS).sort()).toEqual(
      Object.keys(expectedDigests).sort(),
    );
    expect(GITLEAKS_EXECUTABLE_DIGESTS).toEqual(expectedDigests);
  });

  it("uses unique 64-character lowercase hex digests", () => {
    const digests = Object.values(GITLEAKS_EXECUTABLE_DIGESTS);
    expect(new Set(digests).size).toBe(digests.length);
    for (const digest of digests) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("accepts every pinned release and OCI digest", () => {
    for (const digest of Object.values(expectedDigests)) {
      expect(isPinnedGitleaksDigest(digest)).toBe(true);
    }
    expect(
      isPinnedGitleaksDigest("db4d43dd4ab54f047a2d18d210a8d2294e2e5cc26d1e26a299a9675916f5647d"),
    ).toBe(true);
    expect(
      isPinnedGitleaksDigest("09d435057df51b800201bc3bbe0820554b1cac3cd98162e9e02b20c8b441b5bd"),
    ).toBe(true);
  });

  it("rejects unknown, empty, and case-mutated digests", () => {
    expect(isPinnedGitleaksDigest("0".repeat(64))).toBe(false);
    expect(isPinnedGitleaksDigest("")).toBe(false);
    expect(isPinnedGitleaksDigest(expectedDigests["linux/x64"].toUpperCase())).toBe(false);
  });

  it("keeps the pinned gitleaks version", () => {
    expect(GITLEAKS_VERSION).toBe("8.30.1");
  });
});
