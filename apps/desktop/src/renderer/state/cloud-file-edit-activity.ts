import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { pingCloudV2WorkspaceActivity } from "../platform/cloud-v2";
import { cloudWorkspaceDocument, cloudWorkspaceOwnerGeneration } from "./cloud-workspace-catalog";

type Burst = { owner: number; generation: number; latest?: number };
const bursts = new Map<string, Burst>();
const interval = 60_000;

export function recordCloudFileEdit(folder: string): Promise<void> | undefined {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return;
  const document = cloudWorkspaceDocument(target);
  const owner = cloudWorkspaceOwnerGeneration(target);
  if (!document?.capabilities.canWrite || document.sharing?.readOnly || owner === undefined ||
      (document.status !== "ready" && document.status !== "busy")) return;
  const key = target.workspaceId;
  const existing = bursts.get(key);
  if (existing?.owner === owner && existing.generation === document.generation.number) {
    existing.latest = Date.now();
    return;
  }
  const burst: Burst = { owner, generation: document.generation.number };
  bursts.set(key, burst);
  const finish = () => {
    if (bursts.get(key) !== burst) return;
    bursts.delete(key);
    const latest = burst.latest;
    const current = cloudWorkspaceDocument(target);
    if (latest === undefined || owner !== cloudWorkspaceOwnerGeneration(target) || !current?.capabilities.canWrite ||
        current.sharing?.readOnly || current.generation.number !== burst.generation ||
        (current.status !== "ready" && current.status !== "busy")) return;
    const ageMs = Math.max(0, Date.now() - latest);
    if (ageMs > 15 * 60_000) return;
    delete burst.latest;
    bursts.set(key, burst);
    setTimeout(finish, interval);
    void pingCloudV2WorkspaceActivity(target, "file-edit", ageMs).catch(() => {});
  };
  setTimeout(finish, interval);
  return pingCloudV2WorkspaceActivity(target, "file-edit").catch(() => {});
}
