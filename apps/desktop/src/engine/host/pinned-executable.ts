import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

export const hostExecutable = z.strictObject({
  executable: z.string().refine(value => isAbsolute(value) && !value.includes("\0")),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** The host owner supplies a private executable and its independent digest.
 * Reject changed files before each use, including a parent replaced with a symlink. */
export function verifiedExecutable({ executable, sha256 }: z.infer<typeof hostExecutable>) {
  const fd = openSync(executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const initial = fstatSync(fd, { bigint: true });
  try {
    if (!initial.isFile() || initial.size > 1024n * 1024n * 1024n || realpathSync.native(executable) !== executable)
      throw new Error("Untrusted agent executable");
    const buffer = Buffer.alloc(128 * 1024);
    const hash = createHash("sha256");
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) hash.update(buffer.subarray(0, n));
    if (hash.digest("hex") !== sha256) throw new Error("Changed agent executable");
  } finally { closeSync(fd); }
  return () => {
    const now = lstatSync(executable, { bigint: true });
    if (!now.isFile() || now.dev !== initial.dev || now.ino !== initial.ino ||
        now.size !== initial.size || now.ctimeNs !== initial.ctimeNs || now.mtimeNs !== initial.mtimeNs ||
        realpathSync.native(executable) !== executable) throw new Error("Changed agent executable");
    return executable;
  };
}
