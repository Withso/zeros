// Settings → Models: the Dock (up to five models, in picker order, one with the
// Default stamp) and All models (one narrow column per provider, every model a
// pill). Click a pill to add it; drag a pill onto a spot, a tile sideways, or
// the stamp onto a tile. Empty spots always show, so adding never moves a tile.

import React from "react";
import { Plus, Search, X } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Input } from "@/renderer/shared/ui/primitives/input";
import { Pill } from "@/renderer/shared/ui/primitives/pill";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import { AgentIcon } from "../agent/agent-icon";
import {
  addToDock,
  canBeDefault,
  makeDefault,
  MODEL_DOCK_SIZE,
  moveInDock,
  removeFromDock,
  useModelDock,
  type DockEntry,
} from "../agent/model-dock";
import { displayModelLabel, effortLabel, modelsForAgent, type ModelOption } from "../agent/model-catalog";
import { resolveModelConfiguration, useModelPreferencesVersion } from "../agent/model-preferences";
import { SettingsSection } from "./settings-ui";

export interface ProviderModels {
  agent: Pick<BridgeRegistryAgent, "id" | "name" | "icon">;
  /** Null when the provider isn't connected here. */
  models: readonly ModelOption[] | null;
}

const DRAG_TYPE = "application/x-zeros-dock";
type DragPayload = { kind: "tile"; index: number } | { kind: "stamp" } | { kind: "pill"; entry: DockEntry };

function readDrag(event: React.DragEvent): DragPayload | null {
  try {
    return JSON.parse(event.dataTransfer.getData(DRAG_TYPE)) as DragPayload;
  } catch {
    return null;
  }
}

function startDrag(event: React.DragEvent, payload: DragPayload) {
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload));
  event.dataTransfer.effectAllowed = "move";
}

/** Accepts a drop of our own payload, with a hover state while one is over. */
function useDropTarget(onDrop: (payload: DragPayload) => void) {
  const [over, setOver] = React.useState(false);
  return {
    over,
    props: {
      onDragOver: (event: React.DragEvent) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (event: React.DragEvent) => {
        setOver(false);
        const payload = readDrag(event);
        if (!payload) return;
        event.preventDefault();
        onDrop(payload);
      },
    },
  };
}

/** A docked model keeps its name while its provider is signed out. */
function modelLabel(providers: readonly ProviderModels[], entry: DockEntry): string {
  const listed = providers.find((p) => p.agent.id === entry.agentId)?.models ?? modelsForAgent(entry.agentId, null);
  const option = listed.find((m) => m.value === entry.model);
  return displayModelLabel(entry.agentId, option?.label ?? entry.model);
}

function DockTile({
  entry,
  index,
  label,
  isDefault,
  iconUrl,
  justAdded,
  count,
}: {
  entry: DockEntry;
  index: number;
  count: number;
  label: string;
  isDefault: boolean;
  iconUrl: string | null | undefined;
  justAdded: boolean;
}) {
  useModelPreferencesVersion();
  const { effort } = resolveModelConfiguration(entry.agentId, entry.model);
  const drop = useDropTarget((payload) => {
    if (payload.kind === "tile") moveInDock(payload.index, index);
    else if (payload.kind === "stamp") makeDefault(index);
  });
  return (
    <div className="group/tile relative flex w-24 flex-col items-center gap-1.5" {...drop.props}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            draggable
            onDragStart={(event) => startDrag(event, { kind: "tile", index })}
            aria-label={`${label}${isDefault ? ", default" : ""}`}
            className={cn(
              "flex h-auto w-full flex-col items-center gap-1 rounded-lg px-1 pt-2 pb-1.5 font-normal whitespace-normal",
              drop.over && "bg-selected-bg",
            )}
          >
            <span className="flex size-8 items-center justify-center overflow-hidden">
              <span className={cn("flex", justAdded && "animate-in fade-in-0 slide-in-from-bottom-2 duration-slow ease-standard")}>
                <AgentIcon agentId={entry.agentId} iconUrl={iconUrl} size={28} />
              </span>
            </span>
            <span className="text-fg1 w-full truncate text-center text-xs leading-4.5">{label}</span>
            <span className="text-fg3 text-3xxs leading-4">{effortLabel(entry.agentId, effort)}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center">
          <DropdownMenuItem disabled={isDefault || !canBeDefault(entry)} onSelect={() => makeDefault(index)}>
            Make default
          </DropdownMenuItem>
          <DropdownMenuItem disabled={index === 0} onSelect={() => moveInDock(index, index - 1)}>Move left</DropdownMenuItem>
          <DropdownMenuItem disabled={index === count - 1} onSelect={() => moveInDock(index, index + 1)}>Move right</DropdownMenuItem>
          <DropdownMenuItem disabled={count <= 1} onSelect={() => removeFromDock(index)}>Remove from dock</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {count > 1 && (
        <IconButton
          label={`Remove ${label}`}
          onClick={() => removeFromDock(index)}
          className="bg-bg2 border-border2 absolute top-0 right-1 size-4 rounded-full opacity-0 group-hover/tile:opacity-100 focus-visible:opacity-100 [&_svg]:size-2.5"
        >
          <X aria-hidden />
        </IconButton>
      )}
      {isDefault && (
        <span
          draggable
          onDragStart={(event) => startDrag(event, { kind: "stamp" })}
          title="Drag onto another model to make it the default"
          className="border-accent-text/30 bg-accent-bg text-accent-on-bg cursor-grab rounded-sm border px-1 font-mono text-3xxs leading-4 tracking-wider uppercase"
        >
          Default
        </span>
      )}
    </div>
  );
}

function EmptySpot({ index }: { index: number }) {
  const drop = useDropTarget((payload) => {
    if (payload.kind === "pill") addToDock(payload.entry, index);
    else if (payload.kind === "tile") moveInDock(payload.index, index);
  });
  return (
    <div className="flex w-24 flex-col items-center pt-2" {...drop.props}>
      <span
        aria-hidden
        className={cn(
          "border-border3 text-fg3 flex size-8 items-center justify-center rounded-lg border border-dashed transition-colors duration-fast ease-out [&_svg]:size-3.5",
          drop.over && "border-accent text-accent-text",
        )}
      >
        <Plus />
      </span>
    </div>
  );
}

export function ModelDockSection({ providers }: { providers: readonly ProviderModels[] }) {
  const dock = useModelDock();
  // The tile a click or drop just added, for its settle motion.
  const [count, setCount] = React.useState(dock.entries.length);
  const added = dock.entries.length > count ? dock.entries.length - 1 : -1;
  React.useEffect(() => setCount(dock.entries.length), [dock.entries.length]);
  return (
    <SettingsSection
      title="Dock"
      description="The models in your picker. The one with the Default stamp starts new chats."
      action={<span className="text-fg3 text-3xxs leading-4 tabular-nums">{dock.entries.length} of {MODEL_DOCK_SIZE}</span>}
    >
      <div role="list" aria-label="Dock" className="flex items-start gap-2 py-3">
        {Array.from({ length: MODEL_DOCK_SIZE }, (_, index) => {
          const entry = dock.entries[index];
          if (!entry) return <EmptySpot key={`spot-${index}`} index={index} />;
          const provider = providers.find((p) => p.agent.id === entry.agentId);
          return (
            <div role="listitem" key={`${entry.agentId}:${entry.model}`}>
              <DockTile entry={entry} index={index} label={modelLabel(providers, entry)} isDefault={index === dock.defaultIndex}
                iconUrl={provider?.agent.icon} justAdded={index === added} count={dock.entries.length} />
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}

export function AllModelsSection({
  providers,
  onSetUp,
}: {
  providers: readonly ProviderModels[];
  onSetUp?: (agentId: string) => void;
}) {
  const dock = useModelDock();
  const [query, setQuery] = React.useState("");
  const needle = query.trim().toLowerCase();
  const full = dock.entries.length >= MODEL_DOCK_SIZE;
  const docked = (entry: DockEntry) => dock.entries.some((e) => e.agentId === entry.agentId && e.model === entry.model);
  return (
    <SettingsSection
      title="All models"
      action={
        <div className="relative w-60">
          <Search aria-hidden className="text-fg3 pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input size="compact" className="pl-7" placeholder="Search models" aria-label="Search models" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </div>
      }
    >
      <div className="flex gap-2 overflow-x-auto pb-1">
        {providers.map(({ agent, models }) => {
          const shown = (models ?? []).filter((m) =>
            m.selectable !== false && (!needle || `${m.label} ${m.value} ${agent.name}`.toLowerCase().includes(needle)));
          if (needle && shown.length === 0) return null;
          return (
            <section key={agent.id} aria-label={agent.name}
              className="bg-bg1-raised border-border1 flex min-w-37 flex-1 flex-col gap-2 rounded-lg border p-3">
              <h3 className="text-fg1 m-0 flex items-center gap-1.5 text-xs leading-4.5 font-medium">
                <AgentIcon agentId={agent.id} iconUrl={agent.icon ?? null} size={14} />
                <span className="truncate">{agent.name}</span>
              </h3>
              {models === null ? (
                <div className="flex flex-col items-start gap-2">
                  <span className="text-fg3 text-3xxs leading-4">Not set up</span>
                  {onSetUp && <Pill size="control" onClick={() => onSetUp(agent.id)}>Set up</Pill>}
                </div>
              ) : (
                <div className="flex flex-col items-start gap-1.5">
                  {shown.map((model) => {
                    const entry = { agentId: agent.id, model: model.value };
                    const inDock = docked(entry);
                    return (
                      <Pill
                        key={model.value}
                        size="control"
                        tone={inDock ? "gone" : "neutral"}
                        disabled={inDock || full}
                        draggable={!inDock && !full}
                        onDragStart={(event) => startDrag(event, { kind: "pill", entry })}
                        onClick={() => addToDock(entry)}
                        aria-label={inDock ? `${model.label}, in dock` : `Add ${model.label} to dock`}
                      >
                        <span>{displayModelLabel(agent.id, model.label)}</span>
                      </Pill>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </SettingsSection>
  );
}
