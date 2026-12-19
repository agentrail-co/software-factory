import { closeSync, fsyncSync, openSync } from "node:fs";

export type SyncDirFs = {
  openSync: typeof openSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
};

const UNSUPPORTED_DIR_FSYNC = new Set(["EPERM", "EINVAL", "EBADF", "EISDIR"]);

/**
 * Flushes a directory entry to disk when supported by the platform and filesystem.
 * Directory fsync is best-effort on Windows and filesystems returning EPERM/EINVAL/EBADF/EISDIR.
 */
export function syncDirectory(
  directory: string,
  fs: SyncDirFs = { openSync, fsyncSync, closeSync },
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && UNSUPPORTED_DIR_FSYNC.has(code)) return;
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}
