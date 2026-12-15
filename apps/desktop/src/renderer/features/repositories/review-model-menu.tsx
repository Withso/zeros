import { ChevronDown } from "lucide-react";
import { Button } from "../../shared/ui/primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { agentSupportsFast, displayModelLabel, effortLabel, effortLevelsFor, type ModelOption } from "../agent/model-catalog";
import type { ChatEffort } from "../../state/store";
import { AgentModelItems, EffortFastItems, type MenuProvider } from "../settings/models-dock";

/** The saved review choice: a model, and its effort and Fast; empty = the chat's. */
export interface ReviewChoice { model: string | null; effort: string | null; fast: boolean }
export type ReviewChanges = { review?: string | null; review_effort?: string | null; review_fast?: boolean | null };

const INHERIT = "Agent default";
const REVIEW_AGENTS = [{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }] as const;

/** Claude applies a review's effort to a running chat, which cannot take Max or Ultracode. */
export function reviewEffortLevels(agentId: string, model: string): string[] {
  const levels = effortLevelsFor(agentId, model);
  return agentId === "claude" ? levels.filter(level => ["low", "medium", "high", "xhigh"].includes(level)) : levels;
}

export function reviewProviders(models: Readonly<Record<string, readonly ModelOption[]>>): MenuProvider[] {
  return REVIEW_AGENTS.map(agent => ({ agent, models: models[agent.id] ?? [] }));
}

/** One dropdown for the review model: Agent, Model, Effort and Fast. */
export function ReviewModelMenu({ providers, value, disabled, onChange }: {
  providers: readonly MenuProvider[];
  value: ReviewChoice;
  disabled: boolean;
  onChange(changes: ReviewChanges): void;
}) {
  const agentId = value.model ? providers.find(p => p.models.some(m => m.value === value.model))?.agent.id
    ?? (value.model.startsWith("claude-") ? "claude" : "codex") : "";
  const model = value.model;
  const option = model ? providers.flatMap(p => p.models).find(m => m.value === model) : undefined;
  const levels = model ? reviewEffortLevels(agentId, model) : [];
  const effort = value.effort && levels.includes(value.effort) ? value.effort : "";
  const fastSupported = !!model && agentSupportsFast(agentId, model);
  // A new model starts at the chat's effort and without Fast.
  const pick = (next: string | null) => onChange({ review: next, review_effort: null, review_fast: null });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={disabled} aria-label="Review model" className="gap-1.5 font-normal">
          <span className="text-fg1">{model ? displayModelLabel(agentId, option?.label ?? model) : INHERIT}</span>
          {effort && <span className="text-fg3">{effortLabel(agentId, effort as ChatEffort)}</span>}
          {value.fast && fastSupported && <span className="text-fg3">Fast</span>}
          <ChevronDown aria-hidden className="text-fg3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-62">
        <AgentModelItems providers={providers} agentId={agentId} model={model} inheritLabel={INHERIT}
          onAgent={next => {
            if (next === agentId) return;
            pick(next ? providers.find(p => p.agent.id === next)?.models.find(m => m.selectable !== false)?.value ?? null : null);
          }}
          onPick={entry => { if (entry.model !== model) pick(entry.model); }} />
        {model && <EffortFastItems agentId={agentId} levels={levels} effort={effort} inheritLabel="Chat's effort"
          onEffort={next => onChange({ review_effort: next || null })}
          fast={fastSupported ? value.fast : undefined}
          onFast={on => onChange({ review_fast: on || null })} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
