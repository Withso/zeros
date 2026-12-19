import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  COUNTED_SESSION_INVENTORY_OP,
  sessionToolGroups,
  sessionToolsInventorySnapshotSchema,
  type SessionToolQuery,
} from "@zeros/protocol/agent-extensions";
import type { CloudMcpFailure } from "@zeros/protocol/cloud-v2-relay";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { mcpGatewayServerKey, mcpScriptCallFailures } from "../../../../shared/mcp-tool-identity";
import { useBridge } from "../../platform/bridge/use-bridge";
import { workspaceOp } from "../../platform/bridge/workspace-bridge";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { shellOpenUrl } from "../../platform/app";
import { toast } from "../../shared/ui/primitives/elements";
import { getActiveCloudOrganizationIdSnapshot, getTeamStoreState } from "../team/team-store";
import { cloudOrganizationFor } from "../team/cloud-owner";
import { desktopOrganizationChoices } from "../team/personal-organization";
import { cloudMcpCache, cloudMcpKey, readCloudMcpRemoval } from "../agent-extensions/mcp-cloud-api";
import { claimMcpSignInForChat, mcpSignInToastId } from "../agent-extensions/mcp-sign-in-alerts";
import { forgetRemovedCloudMcp, removedCloudMcpNamed } from "../agent-extensions/mcp-removed-servers";
import { restoreCloudServer, restoreLocalServer } from "../agent-extensions/customize/mcp-view-sources";
import { McpChatToastList } from "./mcp-chat-toast-list";
import {
  cloudMcpAddBackAllowed,
  cloudMcpChatToasts,
  cloudMcpToastMarker,
  cloudMcpToastShown,
  dismissMcpChatToast,
  forgetCloudMcpToastsShown,
  localMcpChatToasts,
  markCloudMcpToastsShown,
  mcpChatToastsSnapshot,
  retiredCloudMcpWaits,
  retryLocalMcpChatServerOrCustomize,
  showMcpChatToasts,
  subscribeMcpChatToasts,
  type McpChatToast,
} from "./mcp-chat-toasts-model";

const failureMessage = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;

/** The Zeros servers of the active organization a Local chat's toast names:
 * by id for one the chat runs under a generated name (D49, B9). */
function organizationServers(serverKey: string, serverId?: string): { organizationId: string; ids: string[] } | null {
  const organizationId = getActiveCloudOrganizationIdSnapshot();
  if (!organizationId) return null;
  if (serverId) return { organizationId, ids: [serverId] };
  const listed = cloudMcpCache.getSnapshot(cloudMcpKey(organizationId)).data ?? [];
  const ids = listed.filter((extension) => typeof extension.config.name === "string" && mcpGatewayServerKey(extension.config.name) === serverKey)
    .map((extension) => extension.id);
  return { organizationId, ids };
}

/** One expiry is one notice: the chat's sign-in toast replaces the app-wide one (#2256). */
function claimSignIn(notice: McpChatToast, folder: string | null): void {
  if (notice.reason !== "sign-in-needed" && notice.reason !== "sign-in-expired") return;
  const organizationId = notice.source === "cloud" ? parseCloudWorkspaceKey(folder)?.organizationId : null;
  const servers = notice.source === "cloud"
    ? organizationId ? { organizationId, ids: [notice.serverKey] } : null
    : organizationServers(notice.serverKey, notice.serverId);
  for (const id of servers?.ids ?? []) {
    claimMcpSignInForChat(servers!.organizationId, id);
    toast.dismiss(mcpSignInToastId(servers!.organizationId, id));
  }
}

/** D39: whether this person may add back a Zeros server removed from the
 * cloud chat's organization: an admin may, a member only one they removed. */
async function cloudAddBack(organizationId: string, serverId: string): Promise<boolean> {
  const role = desktopOrganizationChoices(getTeamStoreState().me ?? null)
    .find((candidate) => cloudOrganizationFor(candidate)?.id === organizationId)?.role ?? null;
  if (cloudMcpAddBackAllowed({ role, removedBy: null })) return true;
  // A control plane that can no longer restore it answers 404: no Add back.
  const removal = await readCloudMcpRemoval(cloudMcpKey(organizationId), serverId).catch(() => null);
  return cloudMcpAddBackAllowed({ role, removedBy: removal?.removedBy ?? null });
}

function removedZerosServer(toast: McpChatToast) {
  const organizationId = getActiveCloudOrganizationIdSnapshot();
  return organizationId && toast.reason === "removed" && toast.source === "local" && !toast.restoreId
    ? removedCloudMcpNamed(organizationId, (saved) => saved.id === toast.serverId || mcpGatewayServerKey(saved.name) === toast.serverKey)
    : null;
}

/** MCP toasts above the composer (B17): only after the agent called that
 * server in this chat, at most once per server per chat. A Local chat's
 * notices come from the engine, which records them as calls fail, so one that
 * failed while you were away waits for you here; a cloud chat's come from its
 * worker's notes. Nothing shows for a chat you aren't looking at. */
export function McpChatToasts({ chatId, active, cloud, running = true, folder, messages, sessionQuery, openMcpConnection, openCustomize, className }: {
  chatId: string | null;
  active: boolean;
  cloud: boolean;
  /** Whether the chat's turn is running: a cloud wait for sign-in lasts no longer (D36). */
  running?: boolean;
  folder: string | null;
  messages: readonly AgentMessage[];
  sessionQuery: SessionToolQuery | null;
  openMcpConnection?: (failure: CloudMcpFailure) => void;
  openCustomize: () => void;
  className?: string;
}) {
  const bridge = useBridge();
  const subscribe = useCallback((listener: () => void) => subscribeMcpChatToasts(listener), []);
  const toasts = useSyncExternalStore(subscribe, () => mcpChatToastsSnapshot(chatId), () => mcpChatToastsSnapshot(chatId));
  // A failed MCP row, or a script's failed MCP call, is when the engine may
  // have recorded a notice.
  const failedCalls = useMemo(() => cloud ? 0 : messages.reduce((count, message) =>
    message.kind !== "tool" ? count
      : message.toolKind === "mcp" ? count + (message.status === "failed" ? 1 : 0)
        : message.status === "failed" || message.status === "completed" ? count + mcpScriptCallFailures(message).length : count, 0), [cloud, messages]);
  const cloudToasts = useMemo(() => cloud ? cloudMcpChatToasts(messages, { running }) : [], [cloud, messages, running]);
  const current = useRef(chatId);
  current.current = chatId;
  // Whether this chat's toasts are still the ones shown, for actions that finish later.
  const shownNow = useRef({ active, folder, mounted: false });
  shownNow.current = { ...shownNow.current, active, folder };
  useEffect(() => {
    shownNow.current = { ...shownNow.current, mounted: true };
    return () => { shownNow.current = { ...shownNow.current, mounted: false }; };
  }, []);

  useEffect(() => {
    if (!active || !chatId || cloud || !bridge) return;
    let live = true;
    void (async () => {
      const listed = localMcpChatToasts(await workspaceOp(bridge, "mcp.chatNotices.list", { chatId }));
      if (!live || current.current !== chatId || !listed.length) return;
      for (const shown of showMcpChatToasts(chatId, listed)) claimSignIn(shown, folder);
      await workspaceOp(bridge, "mcp.chatNotices.ack", { chatId, keys: listed.map(({ serverKey, reason }) => ({ serverKey, reason })) });
    })().catch(() => {
      // Notices are best-effort: the failed call's own row stays in the chat.
    });
    return () => { live = false; };
  }, [active, chatId, cloud, bridge, folder, failedCalls]);

  // A wait for sign-in that ended goes with it (D36).
  useEffect(() => {
    if (!chatId || !cloud) return;
    const retired = retiredCloudMcpWaits(mcpChatToastsSnapshot(chatId), cloudToasts);
    for (const toast of retired) dismissMcpChatToast(chatId, toast.key);
    // A Stop that was refused makes the wait current again: show it again then.
    forgetCloudMcpToastsShown(chatId, retired.map(cloudMcpToastMarker));
  }, [chatId, cloud, cloudToasts]);

  useEffect(() => {
    if (!active || !chatId || !cloud) return;
    const fresh = cloudToasts.filter((candidate) => !cloudMcpToastShown(chatId, cloudMcpToastMarker(candidate)));
    if (!fresh.length) return;
    markCloudMcpToastsShown(chatId, fresh.map(cloudMcpToastMarker));
    for (const shown of showMcpChatToasts(chatId, fresh.filter((candidate) => candidate.reason !== "removed"))) claimSignIn(shown, folder);
    // A removed server's toast shows once Zeros knows whether this person may add it back.
    const removed = fresh.filter((candidate) => candidate.reason === "removed");
    const organizationId = parseCloudWorkspaceKey(folder)?.organizationId;
    if (!removed.length) return;
    void Promise.all(removed.map(async (candidate) => ({
      ...candidate, canAddBack: organizationId ? await cloudAddBack(organizationId, candidate.serverKey) : false,
    }))).then((toasts) => { showMcpChatToasts(chatId, toasts); });
  }, [active, chatId, cloud, cloudToasts, folder]);

  const signInLocally = useCallback(async (target: McpChatToast) => {
    if (!bridge || !sessionQuery) { openCustomize(); return; }
    const inventory = sessionToolsInventorySnapshotSchema.parse(await workspaceOp(bridge, COUNTED_SESSION_INVENTORY_OP, sessionQuery));
    const entry = sessionToolGroups(inventory).find((group) => group.kind === "mcp")?.entries
      .find((candidate) => candidate.canAuthenticate && mcpGatewayServerKey(candidate.name) === target.serverKey);
    if (!entry) { openCustomize(); return; }
    const result = await workspaceOp(bridge, "tools.session.authenticate", { ...sessionQuery, toolId: entry.id }, 20_000) as { authorizationUrl?: unknown };
    const url = normalizeExternalHttpUrl(result.authorizationUrl);
    if (!url) throw new Error("Could not open sign-in. Try again from Tools.");
    await shellOpenUrl(url);
  }, [bridge, sessionQuery, openCustomize]);

  const act = useCallback((target: McpChatToast) => {
    if (!chatId) return;
    dismissMcpChatToast(chatId, target.key);
    if (target.source === "cloud" && target.reason === "removed") {
      const organizationId = parseCloudWorkspaceKey(folder)?.organizationId;
      if (!organizationId || !target.canAddBack) return;
      void (async () => {
        await restoreCloudServer(cloudMcpKey(organizationId), target.serverKey);
        forgetRemovedCloudMcp(target.serverKey);
        cloudMcpCache.invalidate(cloudMcpKey(organizationId));
        toast.success(`${target.serverName} added back`, { description: "New turns can use it." });
      })().catch((error: unknown) => toast.error(failureMessage(error, `Couldn’t add ${target.serverName} back.`)));
      return;
    }
    if (target.source === "cloud") {
      if (target.cloud) openMcpConnection?.(target.cloud);
      return;
    }
    const run = async () => {
      if (target.reason === "account-changed") return;
      if (target.reason === "sign-in-needed" || target.reason === "sign-in-expired") return signInLocally(target);
      // Its key is edited in Customize, where the server reads "API key rejected" (B8).
      if (target.reason === "key-rejected") { openCustomize(); return; }
      if (target.reason === "failed") {
        if (!bridge) throw new Error("Connect to the local engine to retry.");
        // Nothing runs it now (a server the agent starts itself): check it in
        // Customize, unless you have left this chat meanwhile.
        const origin = { chatId, folder, organization: getActiveCloudOrganizationIdSnapshot() };
        await retryLocalMcpChatServerOrCustomize((name, params) => workspaceOp(bridge, name, params, 120_000), target.serverKey, openCustomize,
          () => shownNow.current.mounted && shownNow.current.active && current.current === origin.chatId && shownNow.current.folder === origin.folder
            && getActiveCloudOrganizationIdSnapshot() === origin.organization);
        return;
      }
      if (target.restoreId) {
        if (!bridge) throw new Error("Connect to the local engine to add it back.");
        await restoreLocalServer(bridge, { id: target.restoreId, ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}) });
      } else {
        const saved = removedZerosServer(target);
        if (!saved) return;
        await restoreCloudServer(saved.key, saved.id);
        forgetRemovedCloudMcp(saved.id);
        cloudMcpCache.invalidate(saved.key);
      }
      toast.success(`${target.serverName} added back`, { description: "New turns can use it." });
    };
    void run().catch((error: unknown) => toast.error(failureMessage(error, `Couldn’t finish that for ${target.serverName}.`)));
  }, [chatId, bridge, folder, openMcpConnection, openCustomize, signInLocally]);

  const canAct = useCallback((target: McpChatToast) => {
    if (target.reason === "account-changed") return false;
    if (target.source === "cloud" && target.reason === "removed") return target.canAddBack === true;
    if (target.source === "cloud") return !!openMcpConnection && !!target.cloud;
    if (target.reason === "removed") return !!target.restoreId || !!removedZerosServer(target);
    return true;
  }, [openMcpConnection]);

  if (!active || !chatId || !toasts.length) return null;
  return <McpChatToastList toasts={toasts} canAct={canAct} onAction={act}
    onDismiss={(target) => dismissMcpChatToast(chatId, target.key)} className={className} />;
}
