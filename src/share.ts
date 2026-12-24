// The shared folder's rule: what a name in it resolves to, and how a file in it is
// opened. SHARE (src/config.ts) says why the folder is the boundary; both functions here
// are about the symlink an agent can plant in a folder it can write, and both refuse it.
import { lstatSync, openSync, closeSync, fstatSync, constants as fsConstants } from "node:fs";
import { resolve } from "node:path";
import { SHARE } from "./config.ts";

/** One file in the shared folder, checked with lstat: one plain basename, never
 * a path, and a symlink is refused (the agent can plant one pointing into the
 * profile). Missing is fine: a new regular file will be created by the caller. */
export function shareTarget(name, shareDir = SHARE) {
  const base = String(name ?? "");
  if (base === "" || base === "." || base === ".." || base.includes("/") || base.includes("\\") || base.includes("\0")) {
    return { ok: false, error: "the shared folder takes one plain file name, not a path" };
  }
  try {
    const dir = lstatSync(shareDir);
    if (dir.isSymbolicLink() || !dir.isDirectory()) return { ok: false, error: "the shared folder is not a directory" };
  } catch (error) {
    return { ok: false, error: `the shared folder could not be read: ${error.message}` };
  }
  const target = resolve(shareDir, base);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return { ok: false, error: `the shared folder holds only regular files; refused the symlink ${base}` };
    if (!st.isFile()) return { ok: false, error: `the shared folder holds only regular files; ${base} is not one` };
  } catch (error) {
    if (error?.code !== "ENOENT") return { ok: false, error: `the shared folder could not be read: ${error.message}` };
  }
  return { ok: true, path: target };
}

/** Open one file in the shared folder for reading or writing with O_NOFOLLOW:
 * a symlink planted between the lstat and the open fails ELOOP instead of
 * following into the profile, and a non-regular target is refused. Downloads
 * and uploads (a later lane, with size and count limits) go through this. */
export function openShareFile(name, flags = fsConstants.O_RDONLY, mode = 0o660, shareDir = SHARE) {
  const target = shareTarget(name, shareDir);
  if (!target.ok) return target;
  const named = { r: fsConstants.O_RDONLY, w: fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC }[flags] ?? flags;
  try {
    // O_NONBLOCK: a FIFO swapped in after the lstat must answer, not hang the driver.
    const fd = openSync(target.path, named | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, mode);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return { ok: false, error: `the shared folder holds only regular files; ${name} is not one` };
    }
    return { ok: true, fd, path: target.path };
  } catch (error) {
    if (error?.code === "ELOOP") return { ok: false, error: `the shared folder holds only regular files; refused the symlink ${name}` };
    return { ok: false, error: `the shared file could not be opened: ${error.message}` };
  }
}
