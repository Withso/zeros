"use strict";

function observeTurn(expected) {
  let current, outcome, sawDelta = false;
  const messages = new Set();
  return {
    update(message) {
      if (outcome || message.chatId !== expected.chatId || message.agentId !== expected.provider) return;
      const { notification } = message;
      const event = notification?.update;
      const execution = message.executionId ?? notification?.executionId ?? notification?.sessionId;
      if (!event || !execution) return;
      if (event.sessionUpdate === "turn_state" && event.state === "running" && event.turnId) {
        current ??= { execution, turnId: event.turnId };
      } else if (current?.execution === execution) {
        if (event.sessionUpdate === "agent_message_chunk" && event.content?.type === "text" && event.messageId &&
            event.textMode !== "replace" && !event.parentToolId && event.content.text?.trim()) {
          // A lone normalized chunk can be a completed provider snapshot.
          if (messages.has(event.messageId)) sawDelta = true;
          else if (messages.size < 16) messages.add(event.messageId);
        }
        if (event.sessionUpdate === "turn_state" && current.turnId === event.turnId)
          outcome = event.state === "completed" && sawDelta ? "streamed" : "missing_delta_or_completion";
      }
    },
    result: () => outcome ?? null,
  };
}

// Only the private acceptance socket loads these adapters from the local Vite origin.
async function probe(action, value, observe) {
  if (action === "active-organization") {
    const { getActiveTeamId } = await import("/apps/desktop/src/renderer/features/team/active-team.ts");
    return getActiveTeamId() === value;
  }
  if (["account", "pro-grant", "create-organization", "organization", "invite"].includes(action)) {
    const { controlPlane } = await import("/apps/desktop/src/renderer/features/team/control-plane.ts");
    const me = action === "organization"
      ? await (await import("/apps/desktop/src/renderer/features/team/team-store.ts")).refreshTeams()
      : await controlPlane.me();
    if (me?.user.email !== value.email) return null;
    if (action === "account") return true;
    if (action === "pro-grant") return me.capabilities?.pro === true && me.capabilities.createOrganization === true;
    if (action === "create-organization") {
      if (me.capabilities?.pro !== true || !me.capabilities.createOrganization ||
          !/^ZD acceptance [a-f0-9]{12} [a-f0-9]{8}$/.test(value.name)) return null;
      const { organization } = await controlPlane.createOrganization(value.name);
      return organization.id;
    }
    const organization = me.organizations.find(org => !org.isPersonal &&
      org.name === value.name && org.role === value.role && (!value.id || org.id === value.id));
    if (!organization?.workspaceCapabilities?.cloud || organization.seat === "hold") return null;
    if (action === "organization") return organization.id;
    if (value.role !== "owner" || !/^zd-test-[1-9][0-9]{0,29}@zeros\.build$/.test(value.invitee)) return null;
    const { invitation } = await controlPlane.createInvitation(organization.id, value.invitee, "member");
    return /^[A-Za-z0-9_-]{20,200}$/.test(invitation?.token) ? invitation.token : null;
  }
  if (action === "workspace" || action === "agent-cost") {
    const { getActiveTeamId } = await import("/apps/desktop/src/renderer/features/team/active-team.ts");
    const { cloudWorkspaceKey } = await import("/apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts");
    const { refreshCloudWorkspace } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
    const { organizationId, workspaceId } = value;
    if (getActiveTeamId() !== organizationId) return null;
    const doc = await refreshCloudWorkspace({ organizationId, workspaceId }, "harness");
    const matches = getActiveTeamId() === organizationId && doc.id === workspaceId && doc.organizationId === organizationId &&
      doc.name === value.title && doc.placement === "cloud" && ["ready", "busy"].includes(doc.status) &&
      !doc.privateOwnerUserId && doc.sharing?.viewerRole === value.viewerRole && doc.capabilities.canWrite &&
      doc.capabilities.promptOutbox === 1 && doc.repository.forge === "github.com" &&
      `${doc.repository.owner}/${doc.repository.name}` === value.repository && !doc.repositories?.length &&
      doc.github?.repositoryId === value.repositoryId && doc.github.branch === value.branch &&
      doc.github.baseBranch === value.baseBranch;
    if (!matches) return null;
    return action === "agent-cost" ? doc.agentCost ?? null : cloudWorkspaceKey(value);
  }
  if (action === "model-selected") {
    const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
    const { getActiveWorkspaceFolder } = await import("/apps/desktop/src/renderer/state/active-workspace-folder.ts");
    const { cloudWorkspaceKey, parseCloudScopedId } = await import("/apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts");
    const folder = cloudWorkspaceKey(value);
    const scoped = parseCloudScopedId(value.chatId);
    if (!scoped || cloudWorkspaceKey(scoped) !== folder || getActiveWorkspaceFolder() !== folder) return false;
    const chat = useWorkspaceStore.getState().chats.find(chat => chat.id === value.chatId && chat.folder === folder);
    return chat?.agentId === value.provider && chat?.model === value.model;
  }
  const observerKey = Symbol.for("zeros.dev.acceptance.turn");
  switch (action) {
    case "arm-turn": {
      const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
      const { getActiveWorkspaceFolder } = await import("/apps/desktop/src/renderer/state/active-workspace-folder.ts");
      const { cloudWorkspaceKey } = await import("/apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts");
      const bridge = getActiveBridge();
      if (!bridge || getActiveWorkspaceFolder() !== cloudWorkspaceKey(value)) return false;
      globalThis[observerKey]?.off();
      const observer = observe(value);
      const off = bridge.on("AGENT_SESSION_UPDATE", message => observer.update(message));
      globalThis[observerKey] = { observer, off };
      return true;
    }
    case "turn-result": return globalThis[observerKey]?.observer.result() ?? null;
    case "disarm-turn":
      globalThis[observerKey]?.off();
      delete globalThis[observerKey];
      return true;
    default: return null;
  }
}

module.exports = { observeTurn, probe };
