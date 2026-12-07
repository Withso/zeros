// The Dock at the top of the model picker: up to five buttons in the user's
// order, numbered for ⌃⌘1–5. A docked model that can't run here stays in its
// place, dimmed, with the reason on hover.

import { Plus } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { MENU_ITEM_RADIUS } from "../../shared/ui/menu-surface";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { AgentIcon } from "./agent-icon";
import { MODEL_DOCK_SIZE } from "./model-dock";

export interface DockButton {
  key: string;
  agentId: string;
  iconUrl: string | null;
  label: string;
  /** Why it can't be picked here; null when it can. */
  unavailable: string | null;
  active: boolean;
}

export function ModelDockRow({
  buttons,
  onPick,
  onAdd,
}: {
  buttons: readonly DockButton[];
  onPick: (index: number) => void;
  /** Opens where models are added; shown in the first empty spot. */
  onAdd: () => void;
}) {
  return (
    <div role="group" aria-label="Dock" data-model-dock className="border-border2 flex gap-0.5 border-b p-1.5">
      {Array.from({ length: MODEL_DOCK_SIZE }, (_, index) => {
        const button = buttons[index];
        if (!button) {
          if (index !== buttons.length) return <span key={`spot-${index}`} aria-hidden className="flex-1" />;
          return (
            <Button key="add" variant="ghost" onClick={onAdd} className={cn(DOCK_BUTTON, "text-fg3 hover:text-fg2")}>
              <span className="border-border3 flex size-5 items-center justify-center rounded-md border border-dashed [&_svg]:size-3">
                <Plus aria-hidden />
              </span>
              <span>Add</span>
            </Button>
          );
        }
        return (
          <Tooltip key={button.key} label={button.unavailable ?? ""} disabled={!button.unavailable}>
            <Button
              variant="ghost"
              aria-label={`${button.label}${button.active ? ", current" : ""}`}
              aria-current={button.active || undefined}
              aria-disabled={button.unavailable ? true : undefined}
              data-dock-model={button.key}
              onClick={() => {
                if (!button.unavailable) onPick(index);
              }}
              className={cn(
                DOCK_BUTTON,
                button.active ? "bg-selected-bg text-fg1" : "text-fg2",
                button.unavailable
                  ? "text-fg3 hover:text-fg3 aria-disabled:cursor-default aria-disabled:opacity-100 hover:bg-transparent [&_[data-dock-icon]]:opacity-40"
                  : "hover:text-fg1",
              )}
            >
              <span data-dock-icon className="flex">
                <AgentIcon agentId={button.agentId} iconUrl={button.iconUrl} size={18} />
              </span>
              <span className="max-w-full truncate px-1">{button.label}</span>
              <span aria-hidden className="text-fg3 absolute top-1 right-1.5 text-3xxs leading-3 tabular-nums">{index + 1}</span>
            </Button>
          </Tooltip>
        );
      })}
    </div>
  );
}

const DOCK_BUTTON = cn(
  "relative flex h-13.5 w-auto min-w-0 flex-1 flex-col items-center justify-center gap-1.5 p-0 text-3xxs leading-4 font-normal whitespace-nowrap",
  MENU_ITEM_RADIUS,
);
