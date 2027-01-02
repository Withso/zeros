import { useSyncExternalStore } from "react";
import { z } from "zod";
import { LocalCommandConnectReplySchema, LocalCommandDisconnectReplySchema, LocalCommandMacsReplySchema, MAC_MACHINES_FEATURE,
  type LocalCommandMac } from "@zeros/protocol/local-commands";
import { LOCAL_COMMAND_APPROVALS_EVENT, LOCAL_COMMAND_ELSEWHERE_EVENT, LOCAL_COMMAND_OPEN_EVENT, type LocalCommandApprovalView, type LocalCommandDecision, type LocalCommandElsewhere } from "../../../shared/local-commands";
import { cloudAccountRequest } from "./cloud-workspaces";
import { isElectron, nativeInvoke, nativeListen } from "./runtime";
import { refuseRemoteValues } from "./bridge/cloud-runtime-wire";

export type { LocalCommandApprovalView, LocalCommandDecision };

// Use this Mac's registered device headers as a set; never infer missing identity.
type LocalCommandDeviceInfo = { deviceId: string; headers: Record<string, string> } | null;
export async function localCommandDevice(): Promise<LocalCommandDeviceInfo> {
  if (!isElectron()) return null;
  try { return await nativeInvoke<LocalCommandDeviceInfo>("local_commands_device"); }
  catch { return null; }
}

let approvals: readonly LocalCommandApprovalView[] = [];
let elsewhere: readonly LocalCommandElsewhere[] = [];
/** Questions for another workspace that this window saw answered: only after one can that workspace be waking for it. */
let answered: readonly LocalCommandApprovalView[] = [];
const ANSWERED_KEPT = 20;
const keepAnswered = (next: readonly LocalCommandApprovalView[]) => {
  const gone = approvals.filter(approval => approval.target && !next.some(item => item.requestId === approval.requestId));
  if (gone.length) answered = [...answered, ...gone].slice(-ANSWERED_KEPT);
};
let opened: string | null = null;
let deciding: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let started: Promise<() => void> | undefined;

// Subscribe to main before hydrating approvals; main owns their state.
export function startLocalCommandApprovals(): void {
  if (started || !isElectron()) return;
  const accept = (next: readonly LocalCommandApprovalView[]) => {
    keepAnswered(next); approvals = next;
    deciding = new Set([...deciding].filter(id => next.some(approval => approval.requestId === id)));
    if (opened && !next.some(approval => approval.requestId === opened)) opened = null;
    changed();
  };
  const away = (next: readonly LocalCommandElsewhere[]) => { elsewhere = next; changed(); };
  started = Promise.all([
    nativeListen<readonly LocalCommandApprovalView[]>(LOCAL_COMMAND_APPROVALS_EVENT, accept),
    nativeListen<{ requestId: string }>(LOCAL_COMMAND_OPEN_EVENT, ({ requestId }) => { opened = requestId; changed(); }),
    nativeListen<readonly LocalCommandElsewhere[]>(LOCAL_COMMAND_ELSEWHERE_EVENT, away),
  ]).then(stops => {
    void nativeInvoke<LocalCommandApprovalView[]>("local_commands_approvals").then(accept, () => {});
    void nativeInvoke<LocalCommandElsewhere[]>("local_commands_elsewhere").then(away, () => {});
    return () => { for (const stop of stops) stop(); };
  });
}
export function resetLocalCommandApprovalsForTests(next: readonly LocalCommandApprovalView[] = []): void { approvals = next; elsewhere = []; answered = []; opened = null; deciding = new Set(); started = undefined; changed(); }
export function acceptLocalCommandApprovalsForTests(next: readonly LocalCommandApprovalView[]): void { keepAnswered(next); approvals = next; changed(); }

const approvalsSnapshot = () => approvals;
export function useLocalCommandApprovals(): readonly LocalCommandApprovalView[] { return useSyncExternalStore(subscribe, approvalsSnapshot, approvalsSnapshot); }
const answeredSnapshot = () => answered;
export function useAnsweredWorkspaceCommands(): readonly LocalCommandApprovalView[] { return useSyncExternalStore(subscribe, answeredSnapshot, answeredSnapshot); }
const elsewhereSnapshot = () => elsewhere;
/** Commands that wait on a paired computer where this app may not answer. */
export function useLocalCommandsElsewhere(): readonly LocalCommandElsewhere[] { return useSyncExternalStore(subscribe, elsewhereSnapshot, elsewhereSnapshot); }
export function acceptLocalCommandsElsewhereForTests(next: readonly LocalCommandElsewhere[]): void { elsewhere = next; changed(); }
const openedSnapshot = () => opened;
export function useOpenedLocalCommand(): string | null { return useSyncExternalStore(subscribe, openedSnapshot, openedSnapshot); }
export function isDecidingLocalCommand(requestId: string): boolean { return deciding.has(requestId); }
const decidingSnapshot = () => deciding;
/** The approvals whose answer is on its way to main. */
export function useDecidingLocalCommands(): ReadonlySet<string> { return useSyncExternalStore(subscribe, decidingSnapshot, decidingSnapshot); }

// Main can accept a decision only for a pending request it owns.
export async function decideLocalCommand(requestId: string, decision: LocalCommandDecision): Promise<void> {
  refuseRemoteValues(requestId);
  if (deciding.has(requestId)) return;
  deciding = new Set(deciding).add(requestId); changed();
  try { await nativeInvoke("local_commands_decide", { requestId, decision }); }
  catch (error) { deciding = new Set([...deciding].filter(id => id !== requestId)); changed(); throw error; }
}
// Use an OS notification when the approval's workspace is not open here.
export function notifyLocalCommand(requestId: string): void { void nativeInvoke("local_commands_notify", { requestId }).catch(() => {}); }

// Always-allow is device-local, not a workspace setting.
export const getAlwaysAllowLocalCommands = () => nativeInvoke<boolean>("local_commands_always_get");
export const setAlwaysAllowLocalCommands = (enabled: boolean) => nativeInvoke<boolean>("local_commands_always_set", { enabled });

// List connected Macs without waking the workspace.
export async function listWorkspaceMacs(workspaceId: string): Promise<readonly LocalCommandMac[]> {
  refuseRemoteValues(workspaceId);
  const { macs } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${z.string().uuid().parse(workspaceId)}/macs`, LocalCommandMacsReplySchema, undefined,
    { syncField: true, clientFeatures: [MAC_MACHINES_FEATURE] });
  return macs;
}
// Connect only this Mac; main supplies its registered credentials. A remote
// value is never a Cloud workspace, so it grants no Connect authority.
export async function connectThisMac(workspaceId: string) { refuseRemoteValues(workspaceId); return LocalCommandConnectReplySchema.parse(await nativeInvoke("local_commands_connect", { workspaceId })); }
export async function disconnectMac(workspaceId: string, deviceId: string) {
  refuseRemoteValues(workspaceId, deviceId);
  return LocalCommandDisconnectReplySchema.parse(await nativeInvoke("local_commands_disconnect", { workspaceId, deviceId }));
}

