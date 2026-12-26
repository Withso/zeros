import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useWorkspaceDispatch } from "../../state/workspace-store";
import { useAdministeredMachines } from "../settings/machine-people-store";
import { requestMachineSettings } from "../settings/settings-navigation";
import { useRemoteAgents } from "./offered-agents";
import { useRemoteMachines } from "./remote-workspaces-sync";

/** Opens a computer's page in Settings, at the row of an agent where one is named. Undefined for anyone it isn't for: it belongs to its owner, or to an organization's administrators. */
export function useMachinePage(hostId: string | null, active: boolean, provider?: string): (() => void) | undefined {
  const machine = useRemoteMachines().find(row => row.hostId === hostId), dispatch = useWorkspaceDispatch();
  const administered = useAdministeredMachines(active && !!machine?.organizationId);
  const allowed = !!hostId && !!machine && (machine.organizationId === null || administered.has(hostId));
  return useMemo(() => allowed ? () => {
    requestMachineSettings(hostId, provider);
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  } : undefined, [allowed, dispatch, hostId, provider]);
}

/** On an organization's computer only its administrators install agents and sign them in. */
export function useManagesAgents(hostId: string | null, active: boolean): boolean {
  const organization = useSyncExternalStore(onRemoteRouterChange, () => !!hostId && !!activeRemoteHostBridge()?.host(hostId)?.organizationId, () => false);
  const administered = useAdministeredMachines(active && organization);
  return !organization || administered.has(hostId!);
}

/** The chat's last turn there ended because it failed. */
function lastTurnFailed(chatId: string): boolean {
  const target = parseRemoteScopedId(chatId), content = target && activeRemoteHostBridge()?.content(target.hostId);
  if (!content) return false;
  const live = Object.values(content.live).filter(turn => turn.chatId === target.id).at(-1);
  if (live) return live.done === "failed";
  const last = content.transcripts[target.id]?.entries.at(-1);
  return last?.kind === "done" && last.stopReason === "failed";
}

/** Where to sign the chat's agent in, once a turn failed and its computer says that agent isn't signed in. */
export function useRemoteAgentSignIn(chatId: string | undefined, agentId: string | null, active: boolean): (() => void) | undefined {
  const target = useMemo(() => { try { return parseRemoteScopedId(chatId); } catch { return null; } }, [chatId]);
  const failed = useSyncExternalStore(onRemoteRouterChange, useCallback(() => !!target && !!chatId && lastTurnFailed(chatId), [chatId, target]), () => false);
  const hostId = active && failed ? target!.hostId : null, open = useMachinePage(hostId, active, agentId ?? undefined);
  const row = useRemoteAgents(open ? hostId : null)?.agents.find(({ provider }) => provider === agentId);
  useEffect(() => {
    const bridge = open && hostId ? activeRemoteHostBridge() : null;
    // The list it last gave can be from before the login ended.
    if (bridge) void bridge.agents(hostId!, { refresh: true }).then(() => bridge.agentLists.refresh(hostId!)).catch(() => undefined);
  }, [open, hostId]);
  return row?.unavailable.includes("signed-out") ? open : undefined;
}
