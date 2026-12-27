import { useCallback, useMemo, useSyncExternalStore } from "react";
import { slashCommandKind } from "@zeros/protocol/builtin-commands";
import type { AvailableCommand } from "../../platform/bridge/agent-events";
import type { RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { ContextGaugeProps } from "../agent/context-gauge";

const NOTHING = () => {}, NONE: AvailableCommand[] = [];
/** The agents that Zeros can compact, as in a chat here. */
const COMPACTS: ReadonlySet<string> = new Set(["claude", "codex", "cursor"]);

/**
 * What the shared message box shows of a chat's agent on another computer: its
 * commands, how full its context is, and "Compact now". An earlier computer
 * says nothing of it: then "/" offers what every one of these agents takes as
 * text, and there is no ring.
 */
export function useRemoteChatAgent({ bridge, chatId, provider, isNew, active, connected, onCompact }: {
  bridge: RemoteHostBridge | null; chatId: string; provider: string; isNew: boolean; active: boolean; connected: boolean; onCompact: () => void;
}): { commands: AvailableCommand[]; offersCommand: (command: AvailableCommand) => boolean; compacts: boolean; canCompact: boolean; context: ContextGaugeProps | undefined } {
  const agents = isNew ? undefined : bridge?.chatAgents;
  const said = useSyncExternalStore(useCallback(listener => active && agents ? agents.subscribe(chatId, listener) : NOTHING, [active, agents, chatId]), () => agents?.view(chatId), () => undefined);
  const commands: AvailableCommand[] = said?.commands ?? NONE, older = said === null, told = said?.context;
  // One from before says that it's over at once, while its agent only began.
  const compacts = said?.compaction !== undefined && COMPACTS.has(provider), canCompact = connected && !!said?.compact;
  // What a chat here does by itself or in a terminal, that computer can't do for it.
  const offersCommand = useCallback((command: AvailableCommand) => command.kind === "skill" ? commands.includes(command)
    : (!command.runsIn && slashCommandKind(provider, command.name) === "text") || (command.name === "compact" && compacts), [commands, compacts, provider]);
  const context = useMemo(() => older ? undefined : { usage: told ? { ...told, autoCompactAt: told.autoCompactAt ?? undefined } : null, planAgentId: null,
    onCompactNow: compacts ? onCompact : undefined, compactDisabled: !canCompact }, [canCompact, compacts, older, onCompact, told]);
  return { commands, offersCommand, compacts, canCompact, context };
}
