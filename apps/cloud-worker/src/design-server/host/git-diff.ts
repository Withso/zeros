import type * as Engine from "@zeros/design-engine/host/git-diff";
import { designHost, unavailable } from "../host-state";

// Design review reads the same comparisons the Git panel shows, from the checkout's own Git service.
function reader() {
  const read = designHost().gitRead;
  if (!read) throw unavailable("Design review");
  return read;
}

export const status: typeof Engine.status = async (workspaceId, options = {}) =>
  await reader()(workspaceId, "git.status", { ...options }) as Awaited<ReturnType<typeof Engine.status>>;
export const diff: typeof Engine.diff = async options =>
  await reader()(options.workspaceId, "git.diff", { ...options }) as Awaited<ReturnType<typeof Engine.diff>>;
