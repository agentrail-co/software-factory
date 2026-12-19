import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFileReplayCache,
  createFileRunStore,
  type SyncDirFs,
  syncDirectory,
  writePrivateFile,
} from "../src/files.ts";

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-broker-files-"));
  dirs.push(dir);
  return dir;
}

describe("broker private file durability", () => {
  for (const code of ["EPERM", "EINVAL", "EBADF", "EISDIR"]) {
    it(`ignores unsupported directory fsync ${code} and closes the fd`, () => {
      const openSync = vi.fn(() => 7) as unknown as SyncDirFs["openSync"];
      const fsyncSync = vi.fn(() => {
        throw errnoError(code);
      }) as unknown as SyncDirFs["fsyncSync"];
      const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

      expect(() =>
        syncDirectory("/broker/dir", { openSync, fsyncSync, closeSync }, "linux"),
      ).not.toThrow();
      expect(closeSync).toHaveBeenCalledWith(7);
    });
  }

  it("rethrows EIO from directory fsync and closes the fd", () => {
    const openSync = vi.fn(() => 7) as unknown as SyncDirFs["openSync"];
    const fsyncSync = vi.fn(() => {
      throw errnoError("EIO");
    }) as unknown as SyncDirFs["fsyncSync"];
    const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

    expect(() => syncDirectory("/broker/dir", { openSync, fsyncSync, closeSync }, "linux")).toThrow(
      "EIO",
    );
    expect(closeSync).toHaveBeenCalledWith(7);
  });

  it("skips directory fsync on Windows", () => {
    const openSync = vi.fn() as unknown as SyncDirFs["openSync"];
    const fsyncSync = vi.fn() as unknown as SyncDirFs["fsyncSync"];
    const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

    syncDirectory("C:\\broker\\dir", { openSync, fsyncSync, closeSync }, "win32");
    expect(openSync).not.toHaveBeenCalled();
    expect(fsyncSync).not.toHaveBeenCalled();
    expect(closeSync).not.toHaveBeenCalled();
  });

  it("writes, replaces, and exclusively creates private files on disk", () => {
    const dir = makeDir();
    const target = join(dir, "secret.bin");
    writePrivateFile(target, Buffer.from("first"));
    expect(readFileSync(target, "utf8")).toBe("first");

    writePrivateFile(target, Buffer.from("second"));
    expect(readFileSync(target, "utf8")).toBe("second");

    const once = join(dir, "once.bin");
    writePrivateFile(once, Buffer.from("initial"), true);
    expect(() => writePrivateFile(once, Buffer.from("duplicate"), true)).toThrow();
    expect(readFileSync(once, "utf8")).toBe("initial");
    expect(readdirSync(dir).sort()).toEqual(["once.bin", "secret.bin"]);
  });

  it("persists file run stores and replay caches across reopens", () => {
    const dir = makeDir();
    const runsPath = join(dir, "runs.json");
    const runs = createFileRunStore(runsPath, () => 100);
    runs.set("run-1", {
      ended: false,
      leases: [{ cap: 200, expiresAt: 180, id: "lease-1", revoked: false, tokenIds: ["tok-1"] }],
      tokens: new Map([["tok-1", { exp: 180 }]]),
    });
    expect(
      createFileRunStore(runsPath, () => 100)
        .get("run-1")
        ?.tokens.get("tok-1"),
    ).toEqual({
      exp: 180,
    });

    const replayPath = join(dir, "replay.json");
    const cache = createFileReplayCache(replayPath);
    expect(cache.claim("jti-1", 200, 100)).toBe(true);
    expect(createFileReplayCache(replayPath).claim("jti-1", 200, 150)).toBe(false);
    expect(createFileReplayCache(replayPath).claim("jti-1", 300, 250)).toBe(true);
  });
});
