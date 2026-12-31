import type { AgentInstallProgress } from "@zeros/protocol/messages";
import { create } from "zustand";
import type { RuntimeClient } from "../../platform/bridge/ws-client";

type Agent = "antigravity" | "opencode";
type Wait = { agentId: Agent; cancelled?: () => boolean };
interface Installs {
  opencode: AgentInstallProgress;
  antigravity: AgentInstallProgress;
  native: AgentInstallProgress;
  waiting: Map<string, Wait>;
}

const installs = create<Installs>(() => ({ opencode: null, antigravity: null, native: null, waiting: new Map() }));

export function setInstallProgress(source: Agent | "native", progress: AgentInstallProgress) {
  installs.setState({ [source]: progress });
}

export function observeEngineInstalls(bridge: RuntimeClient) {
  if (bridge.executionIdentity?.kind !== "local") return () => {};
  const off = bridge.on("AGENT_INSTALL_PROGRESS", message => {
    if (message.type === "AGENT_INSTALL_PROGRESS" && (message.agentId === "opencode" || message.agentId === "antigravity"))
      setInstallProgress(message.agentId, message.progress);
  });
  const clear = () => installs.setState({ opencode: null, antigravity: null });
  const status = bridge.onStatusChange(next => { if (next !== "connected") clear(); });
  return () => { off(); status(); clear(); };
}

export function waitForInstall(chatId: string, agentId: Agent, cancelled?: () => boolean) {
  const wait = { agentId, cancelled };
  installs.setState(state => ({ waiting: new Map(state.waiting).set(chatId, wait) }));
  return () => {
    if (installs.getState().waiting.get(chatId) !== wait) return;
    const waiting = new Map(installs.getState().waiting);
    waiting.delete(chatId);
    installs.setState({ waiting });
  };
}

function label(state: Installs, agentId?: Agent) {
  if (!agentId) return;
  const name = agentId === "opencode" ? "OpenCode" : "Antigravity";
  // The process waiting on the file lock has no count. Prefer the one receiving bytes.
  const progress = agentId === "antigravity" && state.native !== null && state.native !== "downloading"
    ? state.native : state[agentId] ?? (agentId === "antigravity" ? state.native : null);
  if (progress === null) return;
  if (progress === "installing") return `Installing ${name}…`;
  return `Downloading ${name}…` + (typeof progress === "number" ? ` ${progress}%` : "");
}

export function useChatInstallLabel(chatId?: string | null) {
  return installs(state => {
    const wait = chatId ? state.waiting.get(chatId) : undefined;
    return wait && !wait.cancelled?.() ? label(state, wait.agentId) : undefined;
  });
}

export function useInstallLabel(agentId: Agent) {
  return installs(state => label(state, agentId));
}
