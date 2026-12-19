import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileMobileDeviceTokenStore } from "../src/device-tokens.ts";
import { type SyncDirFs, syncDirectory } from "../src/fs-sync.ts";
import { createFilePushSubscriptions } from "../src/push-subscriptions.ts";
import { receiver } from "./push-fixture.ts";

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-notify-sync-"));
  dirs.push(dir);
  return dir;
}

describe("notify directory sync and file stores", () => {
  for (const code of ["EPERM", "EINVAL", "EBADF", "EISDIR"]) {
    it(`ignores unsupported directory fsync ${code} and closes the fd`, () => {
      const openSync = vi.fn(() => 9) as unknown as SyncDirFs["openSync"];
      const fsyncSync = vi.fn(() => {
        throw errnoError(code);
      }) as unknown as SyncDirFs["fsyncSync"];
      const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

      expect(() =>
        syncDirectory("/notify/dir", { openSync, fsyncSync, closeSync }, "linux"),
      ).not.toThrow();
      expect(closeSync).toHaveBeenCalledWith(9);
    });
  }

  it("rethrows EIO from directory fsync and closes the fd", () => {
    const openSync = vi.fn(() => 9) as unknown as SyncDirFs["openSync"];
    const fsyncSync = vi.fn(() => {
      throw errnoError("EIO");
    }) as unknown as SyncDirFs["fsyncSync"];
    const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

    expect(() => syncDirectory("/notify/dir", { openSync, fsyncSync, closeSync }, "linux")).toThrow(
      "EIO",
    );
    expect(closeSync).toHaveBeenCalledWith(9);
  });

  it("skips directory fsync on Windows", () => {
    const openSync = vi.fn() as unknown as SyncDirFs["openSync"];
    const fsyncSync = vi.fn() as unknown as SyncDirFs["fsyncSync"];
    const closeSync = vi.fn() as unknown as SyncDirFs["closeSync"];

    syncDirectory("C:\\notify\\dir", { openSync, fsyncSync, closeSync }, "win32");
    expect(openSync).not.toHaveBeenCalled();
    expect(fsyncSync).not.toHaveBeenCalled();
    expect(closeSync).not.toHaveBeenCalled();
  });

  it("persists mobile device tokens and web push subscriptions cleanly on disk", async () => {
    const dir = makeDir();
    const tokensPath = join(dir, "device-tokens.json");
    const tokens = createFileMobileDeviceTokenStore(tokensPath);
    const savedDevice = tokens.register({
      userId: "alice.user",
      workspaceId: "ws-1",
      deviceSessionId: "sess-1",
      deviceId: "phone-1",
      platform: "ios",
      environment: "production",
      token: "test-token-apns-1",
    });
    expect(
      createFileMobileDeviceTokenStore(tokensPath)
        .listForUser("alice.user")
        .map((row) => row.registrationId),
    ).toEqual([savedDevice.registrationId]);
    tokens.removeByDevice("alice.user", "ws-1", "phone-1");
    expect(createFileMobileDeviceTokenStore(tokensPath).listForUser("alice.user")).toEqual([]);

    const subsPath = join(dir, "push-subscriptions.json");
    const subs = createFilePushSubscriptions(subsPath);
    const reg = await subs.put("alice.user", {
      endpoint: "https://push.example.test/sub-1",
      keys: receiver,
    });
    expect(
      createFilePushSubscriptions(subsPath)
        .list("alice.user")
        .map((row) => row.registrationId),
    ).toEqual([reg.registrationId]);
    subs.remove("alice.user", reg.registrationId);
    expect(createFilePushSubscriptions(subsPath).list("alice.user")).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["device-tokens.json", "push-subscriptions.json"]);
  });
});
