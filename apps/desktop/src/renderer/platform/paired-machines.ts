// Computers paired with `zeros connect zc-…`: agents in Cloud chats may ask to run commands on them.
import { DeviceMachinesReplySchema, MACHINE_PRESENCE_FEATURE, WorkspaceMachinesReplySchema, type DeviceMachine, type WorkspaceMachine } from "@zeros/protocol/device-commands";
import { z } from "zod";
import type { DevicePairingAnswer, DevicePairingView } from "../../../shared/device-pairing";
import { ControlPlaneError } from "../features/team/control-plane";
import { refuseRemoteValues } from "./bridge/cloud-runtime-wire";
import { cloudAccountRequest } from "./cloud-workspaces";
import { nativeInvoke } from "./runtime";

export type { DeviceMachine, WorkspaceMachine };
const uuid = z.uuid();
const none = <T>(value: T) => (error: unknown): T => {
  if (error instanceof ControlPlaneError && error.status === 404) return value;
  throw error;
};
const removal = () => ({ body: {}, idempotencyKey: crypto.randomUUID(), method: "DELETE" as const });

/** Null: Zeros pairs none here, for a teammate's workspace or while it has no pairing. */
export async function listWorkspaceMachines(workspaceId: string): Promise<readonly WorkspaceMachine[] | null> {
  refuseRemoteValues(workspaceId);
  const reply = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(workspaceId)}/machines`, WorkspaceMachinesReplySchema).catch(none(null));
  return reply && reply.machines;
}
export async function disconnectWorkspaceMachine(workspaceId: string, machineId: string): Promise<void> {
  refuseRemoteValues(workspaceId);
  await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(workspaceId)}/machines/${uuid.parse(machineId)}`, z.unknown(), removal());
}

export async function listPairedMachines(): Promise<readonly DeviceMachine[]> {
  return (await cloudAccountRequest("/v1/cloud-v2/machines", DeviceMachinesReplySchema, undefined, { clientFeatures: [MACHINE_PRESENCE_FEATURE] })
    .catch(none({ machines: [] }))).machines;
}
export async function removePairedMachine(machineId: string): Promise<void> {
  await cloudAccountRequest(`/v1/cloud-v2/machines/${uuid.parse(machineId)}`, z.unknown(), removal()).catch(none(undefined));
}

type Issued = DevicePairingAnswer<{ pairingId: string; code: string; expiresAt: string }>;
type Read = DevicePairingAnswer<DevicePairingView>;
/** Main holds the key and makes each signature; the window shows codes and says what the person chose. */
export const issueDevicePairing = (workspaceId: string, chatId: string) => nativeInvoke<Issued>("device_pairing_issue", { workspaceId, chatId });
export const readDevicePairing = (workspaceId: string, pairingId: string) => nativeInvoke<Read>("device_pairing_read", { workspaceId, pairingId });
export const confirmDevicePairing = (workspaceId: string, pairingId: string, comparisonCode: string) =>
  nativeInvoke<Read>("device_pairing_confirm", { workspaceId, pairingId, comparisonCode });
export const cancelDevicePairing = (workspaceId: string, pairingId: string) => nativeInvoke("device_pairing_cancel", { workspaceId, pairingId });
