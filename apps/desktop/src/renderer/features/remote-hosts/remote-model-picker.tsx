import { useMemo, useState } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { RemoteAgentProvider, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { Button } from "../../shared/ui/primitives/button";
import { AgentIcon } from "../agent/agent-icon";
import { AgentModelMenu, type OfferedAgent } from "../agent/agent-model-menu";
import { TOOLBAR_PILL } from "../agent/composer-pills";
import { displayModelLabel } from "../agent/model-catalog";
import { DEFAULT_MODEL } from "./remote-chat-words";

const NOTHING = () => {};

const NOT_INSTALLED = "Not installed there", NOT_SIGNED_IN = "Not signed in there";

/** Why an agent can't start there now. Undefined: it can. */
export function agentReason({ allowed, runtime, signIn, unavailable }: RemoteAgentRow): string | undefined {
  if (!allowed || unavailable.includes("not-allowed")) return "Not allowed there";
  if (unavailable.includes("unsupported-platform")) return "Not available there";
  if (unavailable.includes("not-installed") || !runtime) return NOT_INSTALLED;
  if (signIn !== "signed-in" && signIn !== "configured") return NOT_SIGNED_IN;
  return runtime.supported && !unavailable.length ? undefined : "Not available there";
}

/** None of them can start there: what would change it, and who can do that. `manages`: this person may install one there and sign it in. */
export function noAgentReady(agents: readonly RemoteAgentRow[], name: string, manages: boolean): string {
  const reasons = agents.map(agentReason), signIn = reasons.includes(NOT_SIGNED_IN);
  if (!signIn && !reasons.includes(NOT_INSTALLED)) return `No agent can start on ${name} now.`;
  return manages ? `${signIn ? "Sign in" : "Install"} an agent on ${name} first.` : `No agent is ready on ${name}. Ask its administrator.`;
}

/** Create's one agent and model button, with what another computer offers. */
export function RemoteModelPicker({ agents, agent, modelId, disabled, onChoose, onOpen, onManage, onCloseFocus }: {
  agents: readonly RemoteAgentRow[]; agent: RemoteAgentRow | undefined; modelId: string | null; disabled: boolean;
  onChoose(provider: RemoteAgentProvider, modelId: string | null): void; onOpen(): void; onManage?(): void; onCloseFocus(): void;
}) {
  const [open, setOpen] = useState(false);
  const offered = useMemo(() => agents.map((row): OfferedAgent => ({
    id: row.provider, name: AGENT_PROVIDERS[row.provider].name, reason: agentReason(row),
    models: [{ value: "", label: DEFAULT_MODEL }, ...(row.models ?? []).map(({ id, name }) => ({ value: id, label: name }))],
  })), [agents]);
  const chosen = agent?.models?.find(model => model.id === modelId)?.name;
  return (
    <AgentModelMenu
      offered={offered} onManageOffered={onManage} open={open && !disabled} onOpenChange={next => { if (next) onOpen(); setOpen(next); }} onConfigure={NOTHING} onCloseFocus={onCloseFocus}
      value={agent ? { agentId: agent.provider, model: modelId ?? "", effort: "medium", fast: false } : null}
      onSelect={({ agentId, model }) => onChoose(agentId as RemoteAgentProvider, model || null)}
    >
      <Button type="button" variant="ghost" className={TOOLBAR_PILL} aria-label={agent ? `Model: ${AGENT_PROVIDERS[agent.provider].name}, ${chosen ?? DEFAULT_MODEL}` : "Model"} disabled={disabled || !agents.length}>
        <AgentIcon agentId={agent?.provider ?? null} iconUrl={null} size={12} monochrome className="shrink-0" />
        <span data-model-pill-label><span>{agent ? displayModelLabel(agent.provider, chosen ?? DEFAULT_MODEL) : "Model"}</span></span>
      </Button>
    </AgentModelMenu>
  );
}
