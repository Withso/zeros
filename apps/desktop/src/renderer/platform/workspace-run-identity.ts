import { parseRemoteWorkspaceKey, parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import {
  runSessionId as nativeRunSessionId,
  isRunSessionId as nativeIsRunSessionId,
} from "@zeros/protocol/run-actions";
import {
  cloudScopedId,
  parseCloudScopedId,
  parseCloudWorkspaceKey,
} from "./bridge/cloud-workspace-key";
export * from "@zeros/protocol/run-actions";

export function runSessionId(folder: string, actionId?: string): string {
  const target = parseCloudWorkspaceKey(folder);
  const id = nativeRunSessionId(folder, actionId);
  const remote = parseRemoteWorkspaceKey(folder);
  if (remote) return remoteScopedId(remote, id);
  return target ? cloudScopedId(target, id) : id;
}
export function isRunSessionId(id: string): boolean {
  return nativeIsRunSessionId(parseRemoteScopedId(id)?.id ?? parseCloudScopedId(id)?.id ?? id);
}
