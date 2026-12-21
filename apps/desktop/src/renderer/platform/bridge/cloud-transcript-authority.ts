import { WorkspaceScopeSchema } from "@zeros/protocol/workspace-client";
import { getOrganizationStoreGeneration, getTeamStoreState } from "../../features/team/team-store";
import { cloudWorkspaceDocument, cloudWorkspaceOwnerGeneration } from "../../state/cloud-workspace-catalog";
import { keepHistorySenders } from "../chat-senders";
import { nativeCloudChatCache } from "../cloud-chat-cache";
import { readCloudV2History, type CloudHistoryReadOptions } from "../cloud-v2";
import { localCommandDevice } from "../local-commands";
import { workspaceAccessEnded } from "../team-sharing-registry";
import { record } from "./cloud-runtime-wire";
import type { CloudWorkspaceTarget } from "./cloud-workspace-key";

function membership(target: CloudWorkspaceTarget) {
  const { me } = getTeamStoreState();
  const org = (me?.organizations ?? me?.teams)?.find(row => row.id === target.organizationId);
  const doc = cloudWorkspaceDocument(target);
  const incarnation = cloudWorkspaceOwnerGeneration(target);
  if (!me || !org || org.seat === "hold" || !doc?.project || doc.repositories || doc.root ||
      incarnation === undefined || workspaceAccessEnded(target)) return null;
  return {
    accountId: me.user.id, owner: org.isPersonal ? "personal" : "organization",
    projectId: doc.project.id, repositoryId: doc.github?.repositoryId,
    observation: JSON.stringify([getOrganizationStoreGeneration(), nativeCloudChatCache.epoch, incarnation,
      doc.generation.number, doc.ownerUserId, doc.privateOwnerUserId, doc.sharing?.ownership?.creatorRevision,
      doc.sharing?.viewerRole, doc.sharing?.readOnly, org.role, org.seat]),
  };
}

function current(target: CloudWorkspaceTarget, owner: Record<string, unknown>) {
  const member = membership(target);
  return !!member && member.accountId === owner.accountId && member.owner === owner.owner &&
    target.workspaceId === owner.workspaceId && target.organizationId === owner.ownerId &&
    member.projectId === owner.projectId && (!member.repositoryId || member.repositoryId === owner.repositoryId) &&
    member.observation === owner.observation;
}

// Only the authenticated mirror list can supply this binding. An active
// worker can serve its pages but cannot claim the desktop's account or device.
export const desktopCloudHistory = {
  readHistory: keepHistorySenders(async (target, op, params, options?: CloudHistoryReadOptions) => {
    if (op !== "chats.list") {
      const result = await readCloudV2History(target, op, params, options);
      // Attribution is published before the page reaches the shared reader.
      options?.beforePublish?.();
      return result;
    }
    const member = membership(target);
    const device = member && await localCommandDevice();
    if (device && membership(target)?.observation !== member.observation) throw new Error("Cloud history access changed");
    const { transcriptOwner, ...list } = await readCloudV2History(target, op, params,
      device ? { ...options, deviceHeaders: device.headers } : options);
    if (!device || !member || transcriptOwner === undefined) return list;
    const owner = { ...record(transcriptOwner), observation: member.observation };
    if (record(transcriptOwner).deviceId !== device.deviceId || !current(target, owner))
      throw new Error("Cloud transcript owner changed");
    return { ...list, transcriptOwner: owner };
  }),
  cloudTranscriptScope(target: CloudWorkspaceTarget & { id: string }, binding: unknown) {
    const owner = record(binding);
    if (!current(target, owner)) return null;
    const { observation: _observation, ...fields } = owner;
    return WorkspaceScopeSchema.safeParse({ ...fields, placement: "cloud", chatId: target.id }).data ?? null;
  },
};
