import { useCallback, useMemo, useSyncExternalStore } from "react";
import { slashCommandKind } from "@zeros/protocol/builtin-commands";
import type { AvailableCommand } from "../../platform/bridge/agent-events";
import type { RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { ContextGaugeProps } from "../agent/context-gauge";

const NOTHING = () => {}, NONE: AvailableCommand[] = [];

/**
 * What the shared message box shows of a chat's agent on another computer: its
 * commands, and how full its context is. An earlier computer says nothing of
 * it: then "/" offers what every one of these agents takes as text, and there
 * is no ring.
 */
export function useRemoteChatAgent({ bridge, chatId, provider, isNew, active }: { bridge: RemoteHostBridge | null; chatId: string; provider: string; isNew: boolean; active: boolean }): {
  commands: AvailableCommand[]; offersCommand: (command: AvailableCommand) => boolean; context: ContextGaugeProps | undefined;
} {
  const agents = isNew ? undefined : bridge?.chatAgents;
  const said = useSyncExternalStore(useCallback(listener => active && agents ? agents.subscribe(chatId, listener) : NOTHING, [active, agents, chatId]), () => agents?.view(chatId), () => undefined);
  const commands: AvailableCommand[] = said?.commands ?? NONE, older = said === null, told = said?.context;
  // What a chat here does by itself or in a terminal, that computer can't do for it.
  const offersCommand = useCallback((command: AvailableCommand) => command.kind === "skill" ? commands.includes(command) : slashCommandKind(provider, command.name) === "text", [commands, provider]);
  const context = useMemo(() => older ? undefined : { usage: told ? { ...told, autoCompactAt: told.autoCompactAt ?? undefined } : null, planAgentId: null }, [older, told]);
  return { commands, offersCommand, context };
}
