import { createHash } from "node:crypto";
import type * as Engine from "@zeros/design-engine/host/git-index-fingerprint";
import { runGit } from "./git-exec";

export const gitIndexFingerprint: typeof Engine.gitIndexFingerprint = async (cwd, env, head) => {
  const [index, resolvedHead] = await Promise.all([
    runGit(cwd, ["ls-files", "--stage", "-z"], { readOnly: true, maxBufferBytes: 16 * 1024 * 1024, ...(env ? { env } : {}) }),
    head !== undefined ? Promise.resolve(head)
      : runGit(cwd, ["rev-parse", "--verify", "HEAD"], { readOnly: true }).then(({ stdout }) => stdout.trim(), () => null),
  ]);
  return createHash("sha256").update(resolvedHead ?? "unborn").update("\0").update(index.stdout).digest("hex");
};
