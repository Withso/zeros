import { useCallback, useMemo, useSyncExternalStore, type MutableRefObject } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { AgentIcon } from "../agent/agent-icon";
import { AgentSessionOptionPill } from "../agent/agent-session-options";
import { PermissionToggle } from "../agent/composer-pills";
import type { SelectSessionOption } from "../agent/session-config-options";
import { DEFAULT_MODEL } from "./remote-chat-words";

const NOTHING = () => {};

/** The agents of a computer. Undefined: not known, or not asked for. */
export function useRemoteAgents(hostId: string | null): RemoteAgentsList | undefined {
  const lists = activeRemoteHostBridge()?.agentLists;
  return useSyncExternalStore(
    useCallback(listener => hostId && lists ? lists.subscribe(hostId, listener) : NOTHING, [hostId, lists]),
    () => hostId ? lists?.view(hostId) : undefined, () => undefined,
  );
}

/** A host runs a chat nobody chose a mode for in the first one it offers. */
export const currentRemoteMode = (agent: RemoteAgentRow, { modeId }: RemoteChatChoice) => modeId ?? agent.permissionModes?.[0]?.id ?? null;

/** Which agent a new chat is for. It can't change once its computer has the chat. */
export function RemoteAgentPill({ agents, agent, disabled, onChoose, onOpen, onCloseFocus }: {
  agents: readonly RemoteAgentRow[];
  agent: RemoteAgentRow;
  disabled: boolean;
  onChoose: (provider: string) => void;
  onOpen: () => void;
  onCloseFocus: () => void;
}) {
  const option = useMemo((): SelectSessionOption => ({
    type: "select", id: "agent", name: "Agent", currentValue: agent.provider,
    options: agents.map(({ provider }) => ({ value: provider, name: AGENT_PROVIDERS[provider].name })),
  }), [agent.provider, agents]);
  return (
    <AgentSessionOptionPill option={option} label="Agent" logo={<AgentIcon agentId={agent.provider} iconUrl={null} size={12} className="shrink-0" />} pending={disabled}
      onOpen={onOpen} onCloseFocus={onCloseFocus} onChange={(_, value) => onChoose(String(value))} />
  );
}

/** The model and the permission mode the chat's next message runs with on its computer. */
export function RemoteChatControls({ agent, choice, named, disabled, cycleRef, onChoose, onOpen, onCloseFocus }: {
  agent: RemoteAgentRow;
  choice: RemoteChatChoice;
  /** The agent's own button is beside these, with its logo. */
  named?: boolean;
  disabled: boolean;
  cycleRef: MutableRefObject<(() => boolean) | null>;
  onChoose: (change: Partial<RemoteChatChoice>) => void;
  onOpen: () => void;
  onCloseFocus: () => void;
}) {
  const { provider, models, permissionModes } = agent;
  const model = useMemo((): SelectSessionOption => ({
    type: "select", id: "model", name: "Model", currentValue: choice.modelId ?? "",
    options: [{ value: "", name: DEFAULT_MODEL }, ...(models ?? []).map(({ id, name }) => ({ value: id, name }))],
  }), [choice.modelId, models]);
  return (
    <>
      <AgentSessionOptionPill
        option={model} label="Model" logo={named ? undefined : <AgentIcon agentId={provider} iconUrl={null} size={12} className="shrink-0" />} pending={disabled} onOpen={onOpen} onCloseFocus={onCloseFocus}
        onChange={(_, value) => onChoose({ modelId: String(value) || null })}
      />
      {!!permissionModes?.length && (
        <PermissionToggle
          agentId={provider} model={choice.modelId} availableModes={permissionModes} currentModeId={currentRemoteMode(agent, choice)}
          disabled={disabled} onSelectMode={modeId => onChoose({ modeId })} cycleRef={cycleRef}
        />
      )}
    </>
  );
}
