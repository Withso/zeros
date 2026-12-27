// The Bot's model in one compact menu: Agent, Model and Effort rows show
// their values and open checked submenus; Fast is a switch. Only what the
// organization offers can be picked, and a row that does not apply stays
// in place, disabled, with the reason as its description.

import { useId, type ReactNode } from "react";

import type { BotOptions } from "../../platform/cloud-bots";
import { cn } from "../../shared/ui/cn";
import { MENU_ITEM_RADIUS } from "../../shared/ui/menu-surface";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { Switch } from "../../shared/ui/primitives/switch";
import {
  AGENT_LABEL,
  botEffortLabel,
  changeAgent,
  changeModel,
  fastHint,
  modelLabel,
  modelOf,
  type ModelChoice,
} from "./bots-model";

export function BotModelMenu({
  options,
  choice,
  onChange,
  disabled,
  children,
  triggerClassName,
  triggerLabel,
}: {
  options: BotOptions;
  choice: ModelChoice;
  onChange: (choice: ModelChoice) => void;
  disabled?: boolean;
  /** The trigger's content; the caller's row shows the current summary. */
  children: ReactNode;
  triggerClassName?: string;
  triggerLabel: string;
}) {
  const ids = useId();
  const agent = options.agents.find((entry) => entry.id === choice.agent);
  const model = modelOf(options, choice.agent, choice.model);
  const label = modelLabel(options, choice.agent, choice.model);
  const effortLevels = model?.effortLevels ?? [];
  const effortWhy = effortLevels.length === 0 ? `${label} chooses its own effort.` : null;
  const fastModels = options.agents.flatMap((entry) => entry.models.filter((item) => item.supportsFast).map((item) => item.label));
  const fastWhy = model?.supportsFast ? null
    : fastModels.length ? `Fast is available on ${fastModels.join(", ")} only.` : "Fast isn’t available in this organization.";
  const fastFor = fastWhy ? fastHint(options, choice.agent) : null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger disabled={disabled} aria-label={triggerLabel} data-bot-model-trigger="" className={triggerClassName}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-62" aria-label="Model settings" data-bot-model-menu="">
        <>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-bot-model-row="agent">
              <span className="min-w-0 flex-1">Agent</span>
              <span className="text-fg3 truncate">{AGENT_LABEL[choice.agent]}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-46" aria-label="Agent">
              <DropdownMenuRadioGroup
                aria-label="Agent"
                value={choice.agent}
                onValueChange={(next) => onChange(changeAgent(options, choice, next as ModelChoice["agent"]))}
              >
                {options.agents.map((entry) => (
                  <DropdownMenuRadioItem key={entry.id} value={entry.id} data-bot-agent={entry.id}>
                    {AGENT_LABEL[entry.id]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-bot-model-row="model" disabled={!agent || agent.models.length === 0}>
              <span className="min-w-0 flex-1">Model</span>
              <span className="text-fg3 truncate">{label}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-46" aria-label="Model">
              <DropdownMenuRadioGroup
                aria-label="Model"
                value={choice.model}
                onValueChange={(next) => onChange(changeModel(options, choice, next))}
              >
                {agent?.models.map((entry) => (
                  <DropdownMenuRadioItem key={entry.id} value={entry.id} data-bot-model={entry.id}>
                    {entry.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              data-bot-model-row="effort"
              disabled={!!effortWhy}
              aria-describedby={effortWhy ? `${ids}-effort` : undefined}
            >
              <span className="min-w-0 flex-1">Effort</span>
              <span className="text-fg3 truncate">{choice.effort ? botEffortLabel(choice.agent, choice.effort) : "Auto"}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-36" aria-label="Effort">
              <DropdownMenuRadioGroup
                aria-label="Effort"
                value={choice.effort ?? ""}
                onValueChange={(effort) => onChange({ ...choice, effort })}
              >
                {effortLevels.map((level) => (
                  <DropdownMenuRadioItem key={level} value={level} data-bot-effort={level}>
                    {botEffortLabel(choice.agent, level)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <label
            className={cn(
              "text-fg1 flex min-h-7 items-center gap-2 px-2 py-1 text-xs",
              MENU_ITEM_RADIUS,
              fastWhy ? "text-fg3" : "cursor-pointer",
            )}
          >
            <span className="min-w-0 flex-1">Fast</span>
            {/* The switch's description says it in full. */}
            {fastFor && <span className="text-fg3 truncate" aria-hidden="true" data-bot-fast-hint="">{fastFor}</span>}
            <Switch
              aria-label="Fast"
              aria-describedby={fastWhy ? `${ids}-fast` : undefined}
              data-bot-fast=""
              disabled={!!fastWhy}
              checked={choice.fast}
              onCheckedChange={(fast) => onChange({ ...choice, fast })}
            />
          </label>
          {effortWhy && <span id={`${ids}-effort`} className="sr-only">{effortWhy}</span>}
          {fastWhy && <span id={`${ids}-fast`} className="sr-only">{fastWhy}</span>}
        </>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
