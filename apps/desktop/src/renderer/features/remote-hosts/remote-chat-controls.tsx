import { useCallback, useMemo, useSyncExternalStore, type MutableRefObject } from "react";
import type { RemoteAgentRow } from "@zeros/protocol/remote-agents";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { AgentIcon } from "../agent/agent-icon";
import { AgentSessionOptionPill } from "../agent/agent-session-options";
import { PermissionToggle } from "../agent/composer-pills";
import type { SelectSessionOption } from "../agent/session-config-options";
import { DEFAULT_MODEL } from "./remote-chat-words";

const NOTHING = () => {};

/** What the chat's agent offers on its computer. Null: not known, or not asked for. */
export function useRemoteAgent(hostId: string | null, agentId: string | null): RemoteAgentRow | null {
  const lists = activeRemoteHostBridge()?.agentLists;
  const list = useSyncExternalStore(
    useCallback(listener => hostId && lists ? lists.subscribe(hostId, listener) : NOTHING, [hostId, lists]),
    () => hostId ? lists?.view(hostId) : undefined, () => undefined,
  );
  return list?.agents.find(row => row.provider === agentId) ?? null;
}

/** A host runs a chat nobody chose a mode for in the first one it offers. */
export const currentRemoteMode = (agent: RemoteAgentRow, { modeId }: RemoteChatChoice) => modeId ?? agent.permissionModes?.[0]?.id ?? null;

/** The model and the permission mode the chat's next message runs with on its computer. */
export function RemoteChatControls({ agent, choice, disabled, cycleRef, onChoose, onOpen, onCloseFocus }: {
  agent: RemoteAgentRow;
  choice: RemoteChatChoice;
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
        option={model} label="Model" logo={<AgentIcon agentId={provider} iconUrl={null} size={12} className="shrink-0" />} pending={disabled} onOpen={onOpen} onCloseFocus={onCloseFocus}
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
